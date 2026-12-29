use crate::stats::{q_to_score, score_to_q};
use crate::store::*;
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use bytes::Bytes;
use rusqlite::{Connection, OptionalExtension, Row, params_from_iter, types::Value as Sql};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::cmp::Reverse;
use std::collections::{BTreeMap, BinaryHeap, HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock, atomic::Ordering};

pub type Query = BTreeMap<String, String>;

fn field<'a>(q: &'a Query, k: &str) -> &'a str {
    q.get(k).map(String::as_str).unwrap_or_default()
}

const PHOTO_COLS: &str = "p.id,p.name,f.rel,s.label,p.folder,p.width,p.height,p.bytes,p.format,p.favorite,p.recycled,p.version,p.imported,p.thumb_version,p.animated";
const FOLDER_JOINS: &str = "join folders f on f.id=p.folder join sources s on s.id=f.source";

fn photo_row(r: &Row<'_>, score: Option<f64>) -> rusqlite::Result<Value> {
    let folder: String = r.get(2)?;
    let label: String = r.get(3)?;
    Ok(json!({
        "id": r.get::<_, i64>(0)?.to_string(),
        "name": r.get::<_, String>(1)?,
        "folder": if folder.is_empty() { label } else { format!("{label}/{folder}") },
        "folderId": r.get::<_, i64>(4)?.to_string(),
        "width": r.get::<_, i64>(5)?,
        "height": r.get::<_, i64>(6)?,
        "bytes": r.get::<_, i64>(7)?,
        "format": r.get::<_, String>(8)?,
        "favorite": r.get::<_, bool>(9)?,
        "trashed": r.get::<_, i64>(10)? > 0,
        "version": r.get::<_, i64>(11)?,
        "importedAt": r.get::<_, i64>(12)?,
        "thumbnailVersion": r.get::<_, i64>(13)?,
        "animated": r.get::<_, bool>(14)?,
        "score": score,
    }))
}

fn photo(r: &Row<'_>) -> rusqlite::Result<Value> {
    let score: Option<f64> = r.get(15)?;
    photo_row(r, score)
}

pub fn detail(host: &Host, id: i64) -> Result<Value> { detail_scope(host,id,false) }

pub fn detail_scope(host: &Host, id: i64, page:bool) -> Result<Value> {
    let conn = host.read_db()?;
    let db = conn.unchecked_transaction()?;
    let mut item = db
        .prepare_cached(&format!(
            "select {PHOTO_COLS},null from photos p {FOLDER_JOINS} where p.id=? and p.archived=0 and p.missing=0"
        ))?
        .query_row([id], photo)
        .optional()?
        .context("PHOTO_NOT_FOUND")?;
    let tags = db
        .prepare_cached(
            if page {"select t.tid,t.id,t.name,a.manual,a.score_q,t.bookmark,t.version
              from assignments a join tags t on t.tid=a.tid where a.photo=? and t.hidden=0
              and (a.manual=1 or (a.manual=0 and a.score_q is not null))
              order by a.manual desc,a.score_q desc,t.bookmark>0 desc,t.name,t.id"}
            else {"select t.tid,t.id,t.name,a.weight_q=10001,a.weight_q,t.bookmark,t.version
             from assignments a join tags t on t.tid=a.tid
             where a.photo=? and a.weight_q is not null and t.hidden=0
             order by a.manual desc,a.weight_q desc,t.bookmark>0 desc,t.name,t.id"},
        )?
        .query_map([id], |r| {
            let tid: i64 = r.get(0)?;
            let manual = r.get::<_, i64>(3)? == 1;
            let score = if manual {
                None
            } else {
                r.get::<_, Option<i64>>(4)?.map(q_to_score)
            };
            Ok((
                tid,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                manual,
                score,
                r.get::<_, i64>(5)? > 0,
                r.get::<_, i64>(6)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut tag_items = Vec::with_capacity(tags.len());
    for (tid, tag_id, name, manual, score, bookmarked, version) in tags {
        let cats = host.categories_for_tid(&db, tid)?;
        let primary_cat = host.taxonomy.primary_category(&cats);
        tag_items.push(json!({
            "id": tag_id,
            "name": name,
            "source": if manual { "manual" } else { "ai" },
            "score": score,
            "bookmarked": bookmarked,
            "version": version,
            "category": primary_cat,
        }));
    }
    item["tags"] = Value::Array(tag_items);
    item["categoryOrder"] = json!(host.taxonomy.category_order);
    if let Some(work) = crate::artworks::membership(&db, id)? {
        item["workId"] = json!(work);
    }
    Ok(item)
}

fn resolve_folder_ids(db: &Connection, host: Option<&Host>, folder_str: &str) -> Result<Option<Arc<[i64]>>> {
    if folder_str.is_empty() {
        return Ok(None);
    }
    let fid = folder_str.parse::<i64>().context("无效文件夹")?;
    let frev = host.map_or(0, |h| h.folder_rev.load(Ordering::Acquire));
    let host = match host {
        Some(h) if revision(db)? != h.current_revision() => None,
        h => h,
    };
    if let Some(h) = host {
        let guard = h.folder_subtrees.lock().unwrap();
        if guard.0 == frev {
            if let Some(ids) = guard.1.get(&fid) {
                return Ok(Some(ids.clone()));
            }
        }
    }
    let mut stmt = db.prepare_cached(
        "select f2.id
         from folders chosen
         join folders f2 on f2.source=chosen.source
         where chosen.id=?
           and (f2.id=chosen.id or chosen.rel='' or substr(f2.rel,1,length(chosen.rel)+1)=chosen.rel||'/')",
    )?;
    let ids: Arc<[i64]> = stmt
        .query_map([fid], |r| r.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?
        .into();
    if let Some(h) = host.filter(|h| h.folder_rev.load(Ordering::Acquire) == frev) {
        let mut guard = h.folder_subtrees.lock().unwrap();
        if guard.0 != frev {
            guard.0 = frev;
            guard.1.clear();
        }
        guard.1.insert(fid, ids.clone());
    }
    Ok(Some(ids))
}

fn tag_values(q: &Query, key: &str) -> Vec<String> {
    field(q, key)
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect()
}

fn holes(n: usize) -> String {
    let mut placeholders = "?,".repeat(n);
    placeholders.pop();
    placeholders
}

fn fts5_trigram_query(search: &str) -> Option<String> {
    if search.contains('\0') || search.chars().nth(2).is_none() {
        return None;
    }
    Some(format!("\"{}\"", search.replace('"', "\"\"")))
}

#[path = "reader_anchor.rs"]
mod reader_anchor;

fn signature(q: &Query) -> String {
    let mut hasher = Sha256::new();
    for (k, v) in q {
        if matches!(
            k.as_str(),
            "cursor" | "limit" | "seed" | "anchor" | "previous" | "atRevision"
        ) {
            continue;
        }
        hasher.update(k.as_bytes());
        hasher.update([0]);
        hasher.update(v.as_bytes());
        hasher.update([1]);
    }
    hex::encode(hasher.finalize())
}

pub fn photo_query(mut q: Query) -> Result<Query> {
    if let Some(order) = q.remove("order") {
        let sort = match order.as_str() {
            "import_desc" => "latest",
            "tag_fit_desc" => "fit",
            "recycled_desc" => {
                q.insert("trash".into(), "true".into());
                "recycled"
            }
            "random" => "random",
            _ => anyhow::bail!("无效排序"),
        };
        ensure!(q.get("sort").is_none_or(|v| v == sort), "排序参数冲突");
        q.insert("sort".into(), sort.into());
    }
    Ok(q)
}

#[inline]
pub fn splitmix64(mut x: u64) -> u64 {
    x = x.wrapping_add(0x9E37_79B9_7F4A_7C15);
    x = (x ^ (x >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    x ^ (x >> 31)
}

#[inline]
pub fn feistel_permute(x: u64, half_bits: u32, key: u64) -> u64 {
    let mask = if half_bits >= 32 {
        0xFFFF_FFFFu64
    } else {
        (1u64 << half_bits) - 1
    };
    let mut l = (x >> half_bits) & mask;
    let mut r = x & mask;
    for round in 0..4u64 {
        let f = splitmix64(r ^ key.wrapping_add(round.wrapping_mul(0x9E37_79B9_7F4A_7C15))) & mask;
        let next_r = l ^ f;
        l = r;
        r = next_r;
    }
    (l << half_bits) | r
}

fn seed_to_u64(seed: &str) -> u64 {
    let d = Sha256::digest(seed.as_bytes());
    u64::from_le_bytes(d[..8].try_into().unwrap())
}

struct ScopeSpec {
    grouped: bool,
    trash: bool,
    favorites: bool,
    folder_ids: Option<Arc<[i64]>>,
    include: Vec<(i64, i64)>, // sorted by ascending photo_count: (tid, count)
    include_empty: bool,
    exclude_tids: Vec<i64>,
    search: String,
    matched_tags: Vec<(i64, i64)>,
}

impl ScopeSpec {
    fn from_query(db: &Connection, host: Option<&Host>, q: &Query) -> Result<Self> {
        let include_names = tag_values(q, "include");
        let exclude_names = tag_values(q, "exclude");
        ensure!(include_names.len() + exclude_names.len() <= 100, "筛选项过多");

        let folder_ids = resolve_folder_ids(db, host, field(q, "folder"))?;
        let mut include = Vec::with_capacity(include_names.len());
        let mut include_empty = folder_ids.as_ref().is_some_and(|v| v.is_empty());

        if !include_empty && !include_names.is_empty() {
            let mut stmt = db.prepare_cached(
                "select t.tid, t.hidden, coalesce(ts.photo_count, 0)
                 from tags t left join tag_stats ts on ts.tid=t.tid
                 where t.id=?",
            )?;
            for name in &include_names {
                match stmt
                    .query_row([name], |r| {
                        Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))
                    })
                    .optional()?
                {
                    Some((tid, 0, cnt)) if cnt > 0 => include.push((tid, cnt)),
                    _ => {
                        include_empty = true;
                        break;
                    }
                }
            }
            include.sort_by_key(|&(_, cnt)| cnt);
        }

        let mut exclude_tids = Vec::with_capacity(exclude_names.len());
        if !include_empty && !exclude_names.is_empty() {
            let mut stmt = db.prepare_cached("select tid from tags where id=? and hidden=0")?;
            for name in &exclude_names {
                if let Some(tid) = stmt.query_row([name], |r| r.get::<_, i64>(0)).optional()? {
                    exclude_tids.push(tid);
                }
            }
        }

        let search = field(q, "q").trim().to_owned();
        let name_only = field(q, "nameOnly") == "true";
        let matched_tags = if !include_empty && !search.is_empty() && !name_only {
            let term = fts5_trigram_query(&search);
            let from = if term.is_some() {
                "tags_text_fts(?2) as hits cross join tags t on t.tid=hits.rowid join tag_stats ts on ts.tid=t.tid"
            } else {
                "tag_stats ts cross join tags t on t.tid=ts.tid"
            };
            let sql = format!("select t.tid, ts.photo_count
                 from {from}
                 where t.hidden=0 and ts.photo_count>0
                   and (instr(lower(t.id),lower(?1))>0 or instr(lower(t.name),lower(?1))>0 or instr(lower(t.aliases),lower(?1))>0)");
            let args = std::iter::once(search.as_str()).chain(term.as_deref());
            db.prepare_cached(&sql)?
                .query_map(params_from_iter(args), |r| {
                    Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?
        } else {
            Vec::new()
        };

        Ok(Self {
            grouped: crate::artworks::enabled(db)?,
            trash: field(q, "trash") == "true",
            favorites: field(q, "favorites") == "true",
            folder_ids,
            include,
            include_empty,
            exclude_tids,
            search,
            matched_tags,
        })
    }

    fn append_base_predicates(&self, conds: &mut Vec<String>, args: &mut Vec<Sql>) {
        if self.grouped { conds.push("p.id not in (select photo from art_pages where hidden=1)".into()); }
        conds.push("p.archived=0".into());
        conds.push("p.missing=0".into());
        conds.push(if self.trash { "p.recycled>0".into() } else { "p.recycled=0".into() });
        if self.favorites {
            conds.push("p.favorite=1".into());
        }
        if let Some(ref fids) = self.folder_ids {
            if fids.len() == 1 {
                conds.push("p.folder=?".into());
                args.push(Sql::Integer(fids[0]));
            } else {
                conds.push(format!("p.folder in ({})", holes(fids.len())));
                args.extend(fids.iter().copied().map(Sql::Integer));
            }
        }
        for &tid in &self.exclude_tids {
            conds.push(
                "not exists(select 1 from assignments ex where ex.photo=p.id and ex.tid=? and ex.weight_q is not null)".into(),
            );
            args.push(Sql::Integer(tid));
        }
    }

    fn indexed_search_candidates(&self, db: &Connection, args: &mut Vec<Sql>) -> Result<Option<String>> {
        if self.search.is_empty()
            || self.matched_tags.len() > 200
            || self.matched_tags.iter().map(|(_, count)| count).sum::<i64>() > 100_000
        {
            return Ok(None);
        }
        let mut sql = if let Some(term) = fts5_trigram_query(&self.search) {
            args.push(Sql::Text(term));
            "select rowid as id from photos_name_fts where photos_name_fts match ?".to_owned()
        } else if let Some(ranges) = crate::short_search::candidates(db, &self.search)? {
            let mut parts = Vec::new();
            for (low, high) in ranges {
                args.extend([Sql::Integer(low), Sql::Integer(high), Sql::Text(self.search.clone())]);
                parts.push("select id from photos where id between ? and ? and instr(lower(name),lower(?))>0");
            }
            if parts.is_empty() { "select id from photos where 0".into() } else { parts.join(" union all ") }
        } else {
            return Ok(None);
        };
        if !self.matched_tags.is_empty() {
            sql.push_str(&format!(
                " union select photo as id from assignments where weight_q is not null and tid in ({})",
                holes(self.matched_tags.len())
            ));
            args.extend(self.matched_tags.iter().map(|&(tid, _)| Sql::Integer(tid)));
        }
        Ok(Some(sql))
    }

    fn append_photo_predicates(&self, conds: &mut Vec<String>, args: &mut Vec<Sql>) {
        self.append_base_predicates(conds, args);
        if !self.search.is_empty() {
            let mut parts = vec!["instr(lower(p.name),lower(?))>0".to_owned()];
            args.push(Sql::Text(self.search.clone()));
            if !self.matched_tags.is_empty() {
                parts.push(format!(
                    "exists(select 1 from assignments st where st.photo=p.id and st.weight_q is not null and st.tid in ({}))",
                    holes(self.matched_tags.len())
                ));
                args.extend(self.matched_tags.iter().map(|&(tid, _)| Sql::Integer(tid)));
            }
            conds.push(format!("({})", parts.join(" or ")));
        }
    }

    fn fit_expr(&self, a0_alias: &str, args: &mut Vec<Sql>) -> String {
        if self.include.is_empty() {
            return "null".into();
        }
        if self.include.len() == 1 {
            return format!("{a0_alias}.weight_q");
        }
        let mut expr = format!("{a0_alias}.weight_q");
        for &(tid, _) in &self.include[1..] {
            expr = format!(
                "min({expr}, coalesce((select ai.weight_q from assignments ai where ai.photo=p.id and ai.tid=? and ai.weight_q is not null), 0))"
            );
            args.push(Sql::Integer(tid));
        }
        expr
    }

    fn photo_weight(&self, args: &mut Vec<Sql>) -> String {
        args.extend(self.include.iter().map(|&(tid, _)| Sql::Integer(tid)));
        match self.include.len() {
            0 => "null".into(),
            1 => "(select weight_q from assignments where photo=p.id and tid=?)".into(),
            n => format!(
                "(select min(weight_q) from assignments where photo=p.id and tid in ({}) and weight_q is not null)",
                holes(n)
            ),
        }
    }

    fn photo_scan(&self) -> &'static str {
        if self.trash {
            "photos p indexed by by_active_trash"
        } else if self.favorites {
            "photos p indexed by by_active_fav"
        } else if self.folder_ids.as_ref().is_some_and(|ids| ids.len() == 1) {
            "photos p indexed by by_active_folder_import"
        } else {
            "photos p indexed by by_active_import"
        }
    }

    fn matching_ids(&self, db: &Connection, random: bool) -> Result<(String, Vec<Sql>)> {
        let mut args = Vec::new();
        let mut conds = Vec::new();
        let mut prefix = String::new();
        let from = if let Some((&(tid, _), rest)) = self.include.split_first() {
            conds.push("a0.tid=? and a0.weight_q is not null".into());
            args.push(Sql::Integer(tid));
            require_tags(rest, &mut conds, &mut args);
            "assignments a0 indexed by assignments_active_fit cross join photos p on p.id=a0.photo"
        } else if let Some(candidates) = self.indexed_search_candidates(db, &mut args)? {
            prefix = format!("with cand as ({candidates}) ");
            "cand cross join photos p on p.id=cand.id"
        } else {
            self.photo_scan()
        };
        if prefix.is_empty() || random {
            self.append_photo_predicates(&mut conds, &mut args);
        } else {
            self.append_base_predicates(&mut conds, &mut args);
        }
        Ok((
            format!("{prefix}select p.id from {from} where {}", conds.join(" and ")),
            args,
        ))
    }
}

fn require_tags(tags: &[(i64, i64)], conds: &mut Vec<String>, args: &mut Vec<Sql>) {
    for &(tid, _) in tags {
        conds.push("exists(select 1 from assignments a where a.photo=p.id and a.tid=? and a.weight_q is not null)".into());
        args.push(Sql::Integer(tid));
    }
}

fn folder_total(db: &Connection, folders: Option<&[i64]>, trash: bool) -> Result<i64> {
    let column = if trash { "trash_count" } else { "active_count" };
    let hidden=crate::artworks::hidden_count(db, folders, trash)?;
    let sum = format!("select coalesce(sum({column}),0) from folder_stats");
    let Some(folders) = folders else {
        return Ok(db.prepare_cached(&sum)?.query_row([], |row| row.get::<_,i64>(0))? - hidden);
    };
    let mut total = 0;
    for chunk in folders.chunks(500) {
        let sql = format!("{sum} where folder in ({})", holes(chunk.len()));
        total += db
            .prepare_cached(&sql)?
            .query_row(params_from_iter(chunk), |row| row.get::<_, i64>(0))?;
    }
    Ok(total-hidden)
}

fn ordered_rows(
    db: &Connection,
    sql: &str,
    args: Vec<Sql>,
    limit: usize,
    sig: &str,
    rev: i64,
    weighted_cursor: bool,
) -> Result<(Vec<Value>, Value)> {
    let mut stmt = db.prepare_cached(sql)?;
    let mut rows = stmt.query(params_from_iter(args))?;
    let mut selected = Vec::with_capacity(limit + 1);
    let mut last = Value::Null;
    while let Some(row) = rows.next()? {
        let weight: Option<i64> = row.get(15)?;
        selected.push(photo_row(row, weight.map(q_to_score))?);
        if selected.len() == limit {
            last = json!({"scope": sig, "revision": rev, "time": row.get::<_, i64>(16)?,
                "id": row.get::<_, i64>(0)?, "fit": 0.0});
            if weighted_cursor {
                let weight = row.get::<_, i64>(15)?;
                last["wq"] = json!(weight);
                last["fit"] = json!(q_to_score(weight));
            }
        }
    }
    Ok((selected, last))
}

fn query_ordered_photos(
    db: &Connection,
    spec: &ScopeSpec,
    by_fit: bool,
    limit: usize,
    cursor: &Value,
    has_cursor: bool,
    sig: &str,
    rev: i64,
) -> Result<(Vec<Value>, Value)> {
    let mut sample = (limit as i64 + 1) * 8;
    if by_fit
        && spec.include.len() > 1
        && spec.folder_ids.is_none()
        && spec.search.is_empty()
        && !spec.favorites
        && !spec.trash
        && spec.exclude_tids.is_empty()
    {
        let (tid, count) = spec.include[0];
        let mut threshold = db.prepare_cached(
            "select weight_q from assignments where tid=? and weight_q is not null
             order by weight_q desc, photo desc limit 1 offset ?",
        )?;
        let mut previous = None;
        while sample < count {
            let floor = threshold.query_row([tid, sample], |r| r.get::<_, i64>(0)).optional()?;
            let Some(floor) = floor.filter(|&v| v > 0) else { break };
            if previous != Some(floor) {
                let page = ordered_page_at_floor(db, spec, by_fit, limit, cursor, has_cursor, sig, rev, floor)?;
                if page.0.len() > limit {
                    return Ok(page);
                }
                previous = Some(floor);
            }
            sample = sample.saturating_mul(8);
        }
    }
    ordered_page_at_floor(db, spec, by_fit, limit, cursor, has_cursor, sig, rev, 0)
}

fn ordered_page_at_floor(
    db: &Connection,
    spec: &ScopeSpec,
    by_fit: bool,
    limit: usize,
    cursor: &Value,
    has_cursor: bool,
    sig: &str,
    rev: i64,
    floor: i64,
) -> Result<(Vec<Value>, Value)> {
    let time_col = if spec.trash { "p.recycled" } else { "p.imported" };
    let cursor_weight = || {
        cursor["wq"]
            .as_i64()
            .unwrap_or_else(|| score_to_q(cursor["fit"].as_f64().unwrap_or(0.0)))
    };
    let mut args = Vec::new();

    if by_fit
        && spec.include.len() == 1
        && !spec.trash
        && spec.search.is_empty()
        && !spec.favorites
        && spec.folder_ids.is_none()
        && spec.exclude_tids.is_empty()
    {
        args.push(Sql::Integer(spec.include[0].0));
        let keyset = if has_cursor {
            args.extend([
                Sql::Integer(cursor_weight()),
                Sql::Integer(cursor["id"].as_i64().context("无效 ID")?),
            ]);
            "and (a.weight_q, a.photo) < (?, ?)"
        } else {
            ""
        };
        args.push(Sql::Integer(limit as i64 + 1));
        let sql = format!(
            "select {PHOTO_COLS}, a.weight_q, {time_col}
             from assignments a indexed by assignments_active_fit
             join photos p on p.id=a.photo {FOLDER_JOINS}
             where a.tid=? and a.weight_q is not null and p.archived=0 and p.missing=0 and p.recycled=0 {keyset}
             order by a.weight_q desc, a.photo desc limit ?"
        );
        return ordered_rows(db, &sql, args, limit, sig, rev, true);
    }
    let after = if has_cursor {
        Some((
            cursor["time"].as_i64().context("无效时间")?,
            cursor["id"].as_i64().context("无效 ID")?,
        ))
    } else {
        None
    };

    // Search disjoint ID ranges so imports with gaps need not materialize every filename hit.
    let visible = if spec.grouped {
        "and id not in (select photo from art_pages where hidden=1)"
    } else { "" };
    if !spec.trash
        && !spec.favorites
        && spec.folder_ids.is_none()
        && spec.include.is_empty()
        && spec.exclude_tids.is_empty()
        && spec.matched_tags.is_empty()
        && let Some(term) = fts5_trigram_query(&spec.search)
    {
        let mut probe = Vec::new();
        let keyset = if let Some((time, id)) = after {
            probe.extend([Sql::Integer(time), Sql::Integer(id)]);
            "and (imported,id) < (?,?)"
        } else {
            ""
        };
        probe.extend([
            Sql::Integer(4 * (limit as i64 + 1)),
            Sql::Text(term),
            Sql::Integer(limit as i64 + 1),
        ]);
        let sql = format!("with recent(id) as materialized (
                select id from photos indexed by by_active_import
                where archived=0 and recycled=0 and missing=0 {visible} {keyset} order by imported desc,id desc limit ?),
            bounds as materialized (select min(id) lo,max(id) hi from recent group by id >> 12),
            hits(id) as materialized (select ft.rowid from bounds b cross join photos_name_fts(?) ft
                where (select count(*) from bounds)<=16 and ft.rowid between b.lo and b.hi)
            select {PHOTO_COLS},null,p.imported from hits join recent using(id)
            cross join photos p on p.id=hits.id {FOLDER_JOINS} order by p.imported desc,p.id desc limit ?");
        let page = ordered_rows(db, &sql, probe, limit, sig, rev, false)?;
        if page.0.len() > limit {
            return Ok(page);
        }
    }

    if let Some(folders) = spec
        .folder_ids
        .as_deref()
        .filter(|ids| (2..=32).contains(&ids.len()))
        && !spec.trash
        && !spec.favorites
        && spec.include.is_empty()
        && spec.exclude_tids.is_empty()
        && spec.search.is_empty()
    {
        let mut scans = Vec::with_capacity(folders.len());
        for &folder in folders {
            args.push(Sql::Integer(folder));
            let keyset = if let Some((time, id)) = after {
                args.extend([Sql::Integer(time), Sql::Integer(id)]);
                "and (imported,id) < (?,?)"
            } else {
                ""
            };
            scans.push(format!(
                "select id,imported from photos indexed by by_active_folder_import
                where folder=? and archived=0 and missing=0 and recycled=0 {visible} {keyset}"
            ));
        }
        args.push(Sql::Integer(limit as i64 + 1));
        let scans = scans.join(" union all ");
        let sql = format!("select {PHOTO_COLS},null,p.imported from
            ({scans} order by imported desc,id desc limit ?) page
            cross join photos p on p.id=page.id {FOLDER_JOINS} order by page.imported desc,page.id desc");
        return ordered_rows(db, &sql, args, limit, sig, rev, false);
    }

    let mut conds = Vec::new();
    let mut prefix = String::new();
    let mut from = spec.photo_scan().to_owned();
    let mut score = "null".to_owned();
    let drive_from_tags = spec
        .include
        .first()
        .is_some_and(|&(_, count)| by_fit || count < 200_000);
    if drive_from_tags {
        score = spec.fit_expr("a0", &mut args);
        from = "assignments a0 indexed by assignments_active_fit cross join photos p on p.id=a0.photo".into();
        conds.push("a0.tid=? and a0.weight_q is not null".into());
        args.push(Sql::Integer(spec.include[0].0));
        if floor > 0 {
            conds.push("a0.weight_q>=?".into());
            args.push(Sql::Integer(floor));
        }
        for &(tid, _) in &spec.include[1..] {
            conds.push("exists(select 1 from assignments a where a.photo=a0.photo and a.tid=? and a.weight_q>=?)".into());
            args.extend([Sql::Integer(tid), Sql::Integer(floor)]);
        }
        spec.append_photo_predicates(&mut conds, &mut args);
    } else if !spec.include.is_empty() {
        score = spec.photo_weight(&mut args);
        require_tags(&spec.include, &mut conds, &mut args);
        spec.append_photo_predicates(&mut conds, &mut args);
    } else if spec.search.is_empty() {
        spec.append_base_predicates(&mut conds, &mut args);
    } else if let Some(candidates) = spec.indexed_search_candidates(db, &mut args)? {
        prefix = format!("with cand as ({candidates}) ");
        from = "cand cross join photos p on p.id=cand.id".into();
        spec.append_base_predicates(&mut conds, &mut args);
    } else {
        spec.append_photo_predicates(&mut conds, &mut args);
    }

    if let Some((time, id)) = after {
        if by_fit {
            let weight = spec.fit_expr("a0", &mut args);
            conds.push(format!("({weight}, {time_col}, p.id) < (?, ?, ?)"));
            args.push(Sql::Integer(cursor_weight()));
        } else {
            conds.push(format!("({time_col}, p.id) < (?, ?)"));
        }
        args.extend([Sql::Integer(time), Sql::Integer(id)]);
    }
    args.push(Sql::Integer(limit as i64 + 1));
    let score_order = if by_fit { "fit_q desc," } else { "" };
    let sql = format!(
        "{prefix}select {PHOTO_COLS}, {score} as fit_q, {time_col} from {from} {FOLDER_JOINS}
         where {} order by {score_order}{time_col} desc, p.id desc limit ?",
        conds.join(" and ")
    );
    ordered_rows(db, &sql, args, limit, sig, rev, drive_from_tags)
}

fn fetch_photos_by_ids(
    db: &Connection,
    spec: &ScopeSpec,
    ids: &[i64],
) -> Result<HashMap<i64, Value>> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let mut args = Vec::new();
    let fit_expr = spec.photo_weight(&mut args);
    let mut conds = vec![format!("p.id in ({})", holes(ids.len()))];
    args.extend(ids.iter().copied().map(Sql::Integer));
    spec.append_photo_predicates(&mut conds, &mut args);
    require_tags(&spec.include, &mut conds, &mut args);
    let sql = format!(
        "select {PHOTO_COLS}, {fit_expr} from photos p not indexed {FOLDER_JOINS} where {}",
        conds.join(" and ")
    );
    let mut stmt = db.prepare_cached(&sql)?;
    let mut rows = stmt.query(params_from_iter(args))?;
    let mut map = HashMap::with_capacity(ids.len());
    while let Some(r) = rows.next()? {
        let id: i64 = r.get(0)?;
        let wq: Option<i64> = r.get(15)?;
        map.insert(id, photo_row(r, wq.map(q_to_score))?);
    }
    Ok(map)
}

fn common_name_ranks(
    db: &Connection,
    spec: &ScopeSpec,
    seed: u64,
    after: Option<(u64, i64)>,
    size: usize,
) -> Result<Vec<(u64, i64)>> {
    if spec.trash
        || spec.favorites
        || spec.folder_ids.is_some()
        || !spec.include.is_empty()
        || !spec.exclude_tids.is_empty()
        || !spec.matched_tags.is_empty()
    {
        return Ok(Vec::new());
    }
    let Some(term) = fts5_trigram_query(&spec.search) else {
        return Ok(Vec::new());
    };
    let common: bool = db
        .prepare_cached("select exists(select 1 from photos_name_fts(?) limit 1 offset 4095)")?
        .query_row([term], |r| r.get(0))?;
    if !common {
        return Ok(Vec::new());
    }
    let (first, last): (i64, i64) = db
        .prepare_cached("select (select min(id) from photos), (select max(id) from photos)")?
        .query_row([], |r| Ok((r.get(0)?, r.get(1)?)))?;
    if last.saturating_sub(first) > 2_000_000 {
        return Ok(Vec::new());
    }
    let mut smallest = BinaryHeap::with_capacity(size);
    for id in first..=last {
        let key = (splitmix64(id as u64 ^ seed), id);
        if after.is_some_and(|cursor| key <= cursor) {
            continue;
        }
        if smallest.len() < size {
            smallest.push(key);
        } else if key < *smallest.peek().unwrap() {
            *smallest.peek_mut().unwrap() = key;
        }
    }
    Ok(smallest.into_sorted_vec())
}

fn query_random_photos(
    db: &Connection,
    host: &Host,
    rev: i64,
    spec: &ScopeSpec,
    limit: usize,
    cursor: &Value,
    has_cursor: bool,
    sig: &str,
    seed: &str,
) -> Result<(Vec<Value>, Value)> {
    let seed_key = seed_to_u64(seed);
    let max_id: i64 = if has_cursor {
        cursor["maxId"].as_i64().unwrap_or(0)
    } else {
        db.prepare_cached("select coalesce(max(id), 0) from photos")?
            .query_row([], |r| r.get(0))?
    };
    if max_id <= 0 {
        return Ok((Vec::new(), Value::Null));
    }

    let probe_multi_feistel = !has_cursor
        && spec.include.len() > 1
        && spec.search.is_empty()
        && !spec.favorites
        && !spec.trash
        && spec.folder_ids.is_none()
        && spec.include[0].1 >= (max_id / 10).max(200);

    let mut use_feistel = if has_cursor {
        cursor["mode"].as_str() == Some("feistel")
    } else if probe_multi_feistel {
        true
    } else if !spec.search.is_empty() || spec.favorites || spec.trash || spec.include.len() > 1 {
        false
    } else if spec.include.len() == 1 {
        spec.folder_ids.is_none() && spec.include[0].1 >= (max_id / 20).max(100)
    } else {
        folder_total(db, spec.folder_ids.as_deref(), false)? >= (max_id / 20).max(100)
    };

    if use_feistel {
        let bits_needed = 64 - (max_id as u64).saturating_sub(1).leading_zeros();
        let half_bits = ((bits_needed + 1) / 2).clamp(2, 32);
        let domain: u64 = if half_bits == 32 { u64::MAX } else { 1u64 << (2 * half_bits) };
        let mut pos = cursor["pos"].as_u64().unwrap_or(0);
        let mut selected = Vec::with_capacity(limit + 1);
        let mut last = Value::Null;
        let max_probes = domain.min(4_000_000);
        let start_pos = pos;
        let mut probed = !probe_multi_feistel;

        while selected.len() <= limit && pos < domain && pos.saturating_sub(start_pos) < max_probes {
            let mut batch_ids = Vec::with_capacity(256);
            let mut batch_pos = Vec::with_capacity(256);
            while batch_ids.len() < 256 && pos < domain {
                let candidate = (feistel_permute(pos, half_bits, seed_key) as i64).saturating_add(1);
                if candidate <= max_id {
                    batch_ids.push(candidate);
                    batch_pos.push(pos);
                }
                pos = pos.saturating_add(1);
            }
            if batch_ids.is_empty() {
                continue;
            }
            let mut found = fetch_photos_by_ids(db, spec, &batch_ids)?;
            if !probed {
                probed = true;
                if pos < domain && found.len() < 10 {
                    use_feistel = false;
                    break;
                }
            }
            for (cid, cpos) in batch_ids.into_iter().zip(batch_pos.into_iter()) {
                if let Some(item) = found.remove(&cid) {
                    selected.push(item);
                    if selected.len() == limit {
                        last = json!({
                            "scope": sig,
                            "seed": seed,
                            "mode": "feistel",
                            "pos": cpos.saturating_add(1),
                            "maxId": max_id,
                        });
                    }
                    if selected.len() > limit {
                        break;
                    }
                }
            }
        }
        if use_feistel {
            return Ok((selected, last));
        }
    }

    let cursor_key: Option<(u64, i64)> = if has_cursor {
        let r = cursor["rank"]
            .as_str()
            .and_then(|s| s.parse::<u64>().ok())
            .context("无效随机游标")?;
        let id = cursor["id"].as_i64().context("无效 ID")?;
        Some((r, id))
    } else {
        None
    };

    let cache_key = format!("{rev}:{sig}:{seed}");
    let cached = host
        .random_ranks
        .lock()
        .unwrap()
        .as_ref()
        .filter(|(key, _)| key == &cache_key)
        .map(|(_, ranks)| ranks.clone());
    let ranks = if let Some(ranks) = cached {
        ranks
    } else {
        const CACHE_LIMIT: usize = 131_072;
        let prefix = common_name_ranks(db, spec, seed_key, cursor_key, 2 * (limit + 1))?;
        if !prefix.is_empty() {
            let page = hash_page(db, spec, &prefix, limit, sig, seed, max_id)?;
            if page.0.len() > limit {
                return Ok(page);
            }
        }
        let (sql, args) = spec.matching_ids(db, true)?;
        let mut stmt = db.prepare_cached(&sql)?;
        let mut rows = stmt.query(params_from_iter(args))?;
        let mut ranked = Vec::new();
        let mut cacheable = true;
        while let Some(r) = rows.next()? {
            let id: i64 = r.get(0)?;
            let key = (splitmix64((id as u64) ^ seed_key), id);
            if cacheable || cursor_key.is_none_or(|cursor| key > cursor) {
                ranked.push(key);
            }
            if cacheable && ranked.len() > CACHE_LIMIT {
                cacheable = false;
                ranked.retain(|key| cursor_key.is_none_or(|cursor| *key > cursor));
            }
            if !cacheable && ranked.len() > (limit + 1) * 4 {
                ranked.select_nth_unstable(limit + 1);
                ranked.truncate(limit + 1);
            }
        }
        ranked.sort_unstable();
        let ranks = Arc::new(ranked);
        if cacheable {
            *host.random_ranks.lock().unwrap() = Some((cache_key, ranks.clone()));
        }
        ranks
    };
    let start = cursor_key.map_or(0, |cursor| ranks.partition_point(|key| *key <= cursor));
    hash_page(
        db,
        spec,
        &ranks[start..ranks.len().min(start + limit + 1)],
        limit,
        sig,
        seed,
        max_id,
    )
}

fn hash_page(
    db: &Connection,
    spec: &ScopeSpec,
    ranked: &[(u64, i64)],
    limit: usize,
    sig: &str,
    seed: &str,
    max_id: i64,
) -> Result<(Vec<Value>, Value)> {
    let ids: Vec<i64> = ranked.iter().map(|&(_, id)| id).collect();
    let mut fetched = fetch_photos_by_ids(db, spec, &ids)?;
    let mut selected = Vec::with_capacity(ranked.len());
    let mut last = Value::Null;
    for &(rank, id) in ranked {
        if let Some(item) = fetched.remove(&id) {
            selected.push(item);
            if selected.len() == limit {
                last = json!({
                    "scope": sig,
                    "seed": seed,
                    "mode": "hash",
                    "rank": rank.to_string(),
                    "id": id,
                    "maxId": max_id,
                });
            } else if selected.len() > limit {
                break;
            }
        }
    }
    Ok((selected, last))
}

pub fn photos(host: &Host, reader: &Connection, q: &Query) -> Result<Value> {
    let db = reader.unchecked_transaction()?;
    let rev = revision(&db)?;
    let limit = field(q, "limit")
        .parse::<usize>()
        .unwrap_or(80)
        .clamp(1, 250);
    let sig = signature(q);
    let raw = field(q, "cursor");
    let cursor: Value = if raw.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(raw).context("无效游标")?)?
    };
    if !raw.is_empty() {
        ensure!(cursor["scope"] == sig, "CURSOR_SCOPE_MISMATCH");
    }

    let random = field(q, "sort") == "random";
    let mut seed = field(q, "seed").to_string();
    if random {
        if seed.is_empty() {
            seed = cursor["seed"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| secret()[..32].to_owned());
        }
        ensure!(
            seed.len() <= 128 && (raw.is_empty() || cursor["seed"] == seed),
            "无效随机会话"
        );
    } else {
        ensure!(raw.is_empty() || cursor["revision"] == rev, "CURSOR_EXPIRED");
    }

    let spec = ScopeSpec::from_query(&db, Some(host), q)?;
    if !random
        && field(q, "cursor").is_empty()
        && (!field(q, "anchor").is_empty() || !field(q, "previous").is_empty())
    {
        let mut result=reader_anchor::page(&db, &spec, q, limit, &sig, rev)?;
        if spec.grouped {crate::artworks::decorate(&db,&mut result)?;}
        return Ok(result);
    }
    if spec.include_empty {
        return Ok(json!({
            "items": [],
            "nextCursor": Value::Null,
            "revision": rev,
            "seed": seed,
        }));
    }

    let (mut selected, last) = if random {
        query_random_photos(&db, host, rev, &spec, limit, &cursor, !raw.is_empty(), &sig, &seed)?
    } else {
        let by_fit = !spec.include.is_empty() && !matches!(field(q, "sort"), "latest" | "recycled");
        query_ordered_photos(&db, &spec, by_fit, limit, &cursor, !raw.is_empty(), &sig, rev)?
    };

    let next = if selected.len() > limit {
        selected.truncate(limit);
        Some(URL_SAFE_NO_PAD.encode(serde_json::to_vec(&last)?))
    } else {
        None
    };
    let mut page = json!({"nextCursor": next, "revision": rev, "seed": seed});
    page["items"] = Value::Array(selected);
    if spec.grouped {crate::artworks::decorate(&db,&mut page)?;}
    Ok(page)
}

// A nested primary-key probe per hit on two popular tags can read millions
// of unrelated assignment pages. Read both covering index ranges sequentially
// instead. The weight index contains just one row per visible work and tag.
fn popular_pair_count(db: &Connection, first: i64, second: i64) -> Result<Option<i64>> {
    let (lo,hi):(i64,i64)=db.prepare_cached(
        "select coalesce((select min(id) from photos),0),coalesce((select max(id) from photos),0)"
    )?.query_row([],|r|Ok((r.get(0)?,r.get(1)?)))?;
    // Bound transient memory to 8 MiB even for sparse historical ids.
    if lo < 0 || hi > 67_108_863 {return Ok(None)}
    let mut present=vec![0u64;hi as usize/64+1];
    let mut hits=db.prepare_cached(
        "select photo from assignments indexed by assignments_active_fit where tid=? and weight_q is not null"
    )?;
    {
        let mut rows=hits.query([first])?;
        while let Some(r)=rows.next()? {
            let id=r.get::<_,usize>(0)?;
            if let Some(word)=present.get_mut(id/64){*word |= 1 << (id%64);}
        }
    }
    // Archived, missing and recycled photos may still retain tag weights.
    for sign in ["<",">"] {
        let mut inactive=db.prepare_cached(&format!(
            "select id from photos indexed by by_active_import where (archived,recycled,missing){sign}(0,0,0)"
        ))?;
        let mut rows=inactive.query([])?;
        while let Some(r)=rows.next()? {
            let id=r.get::<_,usize>(0)?;
            present[id/64] &= !(1 << (id%64));
        }
    }
    let mut count=0;
    let mut rows=hits.query([second])?;
    while let Some(r)=rows.next()?{
        let id=r.get::<_,usize>(0)?;
        if present.get(id/64).is_some_and(|w|w & (1 << (id%64)) != 0){count+=1;}
    }
    Ok(Some(count))
}

pub fn photo_count_from_db(db: &Connection, q: &Query) -> Result<Value> {
    let rev = revision(db)?;
    let spec = ScopeSpec::from_query(db, None, q)?;
    if spec.include_empty {
        return Ok(json!({ "count": 0, "exact": true, "revision": rev }));
    }
    let plain = !spec.favorites && spec.exclude_tids.is_empty() && spec.search.is_empty();
    let global = spec.folder_ids.is_none() && !spec.trash;
    let raw: i64 = if plain && spec.include.is_empty() {
        folder_total(db, spec.folder_ids.as_deref(), spec.trash)?
    } else if plain && global && spec.include.len() == 1 {
        spec.include[0].1
    } else if plain && global && spec.include.len()==2 && spec.include[0].1>=50_000
        && let Some(n)=popular_pair_count(db,spec.include[0].0,spec.include[1].0)? {
        n
    } else if !spec.grouped && global && spec.include.is_empty() && spec.exclude_tids.is_empty()
        && spec.matched_tags.is_empty() && !spec.favorites
        && let Some(term) = fts5_trigram_query(&spec.search)
        // Both existence checks are seeks on the visibility prefix of by_active_import.
        && db.prepare_cached(
            "select not exists(select 1 from photos where (archived,recycled,missing)>(0,0,0))
                and not exists(select 1 from photos where (archived,recycled,missing)<(0,0,0))",
        )?.query_row([], |r| r.get::<_, bool>(0))?
    {
        db.prepare_cached("select count(*) from photos_name_fts(?)")?
            .query_row([term], |r| r.get(0))?
    } else if spec.favorites && global && spec.include.is_empty()
        && spec.exclude_tids.is_empty() && spec.search.is_empty() {
        db.prepare_cached(
            "select count(*) from photos indexed by by_active_fav where archived=0 and recycled=0 and missing=0 and favorite=1",
        )?
        .query_row([], |r| r.get(0))?
    } else {
        let (ids, args) = spec.matching_ids(db, false)?;
        db.prepare_cached(&format!("select count(*) from ({ids})"))?
            .query_row(params_from_iter(args), |r| r.get(0))?
    };
    Ok(json!({"count": raw, "exact": true, "revision": rev}))
}

pub fn photo_count(db: &Connection, q: &Query) -> Result<Value> {
    let snapshot = db.unchecked_transaction()?;
    photo_count_from_db(&snapshot, q)
}

fn folder_page(rev: i64, items: &str) -> Bytes {
    Bytes::from(format!("{{\"items\":{items},\"revision\":{rev}}}"))
}

pub fn folders_cached(host: &Host) -> Option<Bytes> {
    let rev = host.current_revision();
    let frev = host.folder_rev.load(Ordering::Acquire);
    let (cached_frev, items) = host.folders_cache.lock().unwrap().clone()?;
    (cached_frev == frev && rev == host.current_revision()).then(|| folder_page(rev, &items))
}

pub fn folders_bytes(host: &Host) -> Result<Bytes> {
    struct Folder {
        id: i64,
        source: i64,
        rel: String,
        root: String,
        parent: Option<usize>,
        count: i64,
        cover: Option<(i64, i64, i64)>,
    }
    let frev = host.folder_rev.load(Ordering::Acquire);
    let conn = host.read_db()?;
    let db = conn.unchecked_transaction()?;
    let rev = revision(&db)?;
    let mut stmt = db.prepare_cached(
        "SELECT f.id, f.source, f.rel, s.label,
                coalesce(fs.active_count, 0)-coalesce(h.n,0),
                fs.cover_imported, fs.cover_photo, coalesce(cp.thumb_version, fs.cover_thumb, 0)
         FROM folders f
         JOIN sources s ON s.id=f.source
         LEFT JOIN folder_stats fs ON fs.folder=f.id
         LEFT JOIN (select p.folder,count(*) n from art_pages a indexed by art_hidden cross join photos p on p.id=a.photo where a.hidden=1 and p.archived=0 and p.missing=0 and p.recycled=0 group by p.folder) h on h.folder=f.id
         LEFT JOIN photos cp ON cp.id=fs.cover_photo
         WHERE s.removed=0
         ORDER BY f.source, f.rel COLLATE BINARY",
    )?;
    let mut folders = stmt
        .query_map([], |r| {
            let cover = match r.get::<_, Option<i64>>(6)? {
                Some(id) => Some((r.get::<_, Option<i64>>(5)?.unwrap_or(0), id, r.get(7)?)),
                None => None,
            };
            Ok(Folder {
                id: r.get(0)?,
                source: r.get(1)?,
                rel: r.get(2)?,
                root: r.get(3)?,
                parent: None,
                count: r.get(4)?,
                cover,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);
    drop(db);
    let mut indices = HashMap::with_capacity(folders.len());
    for (i, f) in folders.iter_mut().enumerate() {
        if !f.rel.is_empty() {
            let parent = f.rel.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
            f.parent = indices.get(&(f.source, parent.to_owned())).copied();
        }
        indices.insert((f.source, f.rel.clone()), i);
    }
    for i in (0..folders.len()).rev() {
        if let Some(p) = folders[i].parent {
            let (count, cover) = (folders[i].count, folders[i].cover);
            folders[p].count += count;
            folders[p].cover = folders[p].cover.max(cover);
        }
    }
    let items: Vec<_> = folders
        .iter()
        .map(|f| {
            let (name, label) = if f.rel.is_empty() {
                (f.root.clone(), f.root.as_str())
            } else {
                (
                    format!("{}/{}", f.root, f.rel),
                    f.rel.rsplit('/').next().unwrap_or(&f.rel),
                )
            };
            json!({
                "id": f.id.to_string(),
                "parentId": f.parent.map(|p| folders[p].id.to_string()),
                "name": name,
                "label": label,
                "count": f.count,
                "coverId": f.cover.map(|c| c.1.to_string()),
                "thumbnailVersion": f.cover.map_or(0, |c| c.2),
            })
        })
        .collect();
    let items: Arc<str> = serde_json::to_string(&items)?.into();
    let out = folder_page(rev, &items);
    *host.folders_cache.lock().unwrap() = Some((frev, items));
    Ok(out)
}

#[derive(Clone, Copy, Default)]
struct CardStats {
    count: i64,
    cover: Option<i64>,
    thumb: i64,
}

impl From<crate::folder_summary::Tally> for CardStats {
    fn from(tally: crate::folder_summary::Tally) -> Self {
        Self {
            count: tally.count as i64,
            cover: tally.cover.map(|c| c.2),
            thumb: tally.cover.map_or(0, |c| c.3),
        }
    }
}

impl CardStats {
    fn card(self, id: &str, name: &str, bookmark: i64, version: i64) -> Value {
        json!({
            "id": id,
            "name": name,
            "count": self.count,
            "coverId": self.cover.map(|c| c.to_string()),
            "thumbnailVersion": if self.cover.is_some() { self.thumb } else { 0 },
            "bookmarked": bookmark > 0,
            "version": version,
        })
    }
}

fn category_rank<'a>(cat: &'a str, taxonomy: Option<&Taxonomy>) -> (usize, &'a str) {
    if cat == "人工标签" {
        return (0, cat);
    }
    if let Some(tax) = taxonomy {
        if !tax.category_order.is_empty() {
            let (rank, name) = tax.category_rank(cat);
            return (rank.saturating_add(1), name);
        }
    }
    if cat == "其他" { (usize::MAX, cat) } else { (1, cat) }
}

#[derive(Default)]
struct TreeNodeMeta {
    stats: CardStats,
    tag_count: usize,
    last_tid: Option<i64>,
}

impl TreeNodeMeta {
    fn observe(&mut self, tid: i64) {
        if self.last_tid != Some(tid) {
            self.tag_count += 1;
            self.last_tid = Some(tid);
        }
    }
}

fn build_tree_json(
    cat_meta: &HashMap<String, TreeNodeMeta>,
    sub_meta: &HashMap<(String, String), TreeNodeMeta>,
    taxonomy: Option<&Taxonomy>,
) -> Vec<Value> {
    let mut grouped: HashMap<&str, Vec<(&str, &TreeNodeMeta)>> = HashMap::new();
    for ((cat, sub), meta) in sub_meta {
        if meta.stats.count <= 0 || meta.tag_count == 0 {
            continue;
        }
        grouped.entry(cat.as_str()).or_default().push((sub.as_str(), meta));
    }
    let mut top: Vec<(&str, &TreeNodeMeta)> = cat_meta
        .iter()
        .filter(|(_, meta)| meta.stats.count > 0 && meta.tag_count > 0)
        .map(|(cat, meta)| (cat.as_str(), meta))
        .collect();
    top.sort_by(|a, b| category_rank(a.0, taxonomy).cmp(&category_rank(b.0, taxonomy)));
    top.into_iter()
        .map(|(cat, meta)| {
            let mut subs = grouped.remove(cat).unwrap_or_default();
            subs.sort_by(|a, b| {
                let ra = taxonomy.map(|t| t.subcategory_rank(cat, a.0)).unwrap_or((usize::MAX, a.0));
                let rb = taxonomy.map(|t| t.subcategory_rank(cat, b.0)).unwrap_or((usize::MAX, b.0));
                ra.0.cmp(&rb.0)
                    .then_with(|| Reverse(a.1.stats.count).cmp(&Reverse(b.1.stats.count)))
                    .then_with(|| a.0.cmp(b.0))
            });
            let sub_json: Vec<Value> = subs
                .into_iter()
                .map(|(sub, sm)| {
                    json!({
                        "id": sub,
                        "name": sub,
                        "count": sm.stats.count,
                        "tagCount": sm.tag_count,
                        "coverId": sm.stats.cover.map(|c| c.to_string()),
                        "thumbnailVersion": if sm.stats.cover.is_some() { sm.stats.thumb } else { 0 },
                    })
                })
                .collect();
            json!({
                "id": cat,
                "name": cat,
                "count": meta.stats.count,
                "tagCount": meta.tag_count,
                "coverId": meta.stats.cover.map(|c| c.to_string()),
                "thumbnailVersion": if meta.stats.cover.is_some() { meta.stats.thumb } else { 0 },
                "subcategories": sub_json,
            })
        })
        .collect()
}

struct TagMeta {
    tid: i64,
    id: String,
    name: String,
    folded: [String; 3], // id, name, aliases
    cats: Vec<(String, String)>,
}

impl TagMeta {
    fn card(&self, stats: CardStats, bookmark: i64, version: i64) -> Value {
        let mut card = stats.card(&self.id, &self.name, bookmark, version);
        let primary = self
            .cats
            .iter()
            .find(|(c, _)| c != "其他")
            .unwrap_or(&self.cats[0]);
        card["category"] = json!(primary.0);
        card["subcategory"] = json!(primary.1);
        card
    }
}

// Load metadata once per tag, retaining SQL category order for the primary label.
fn load_tag_meta(db: &Connection, predicate: &str, args: impl rusqlite::Params, tags: &mut Vec<TagMeta>) -> Result<()> {
    let mut stmt = db.prepare_cached(&format!(
        "select t.tid,t.id,t.name,t.aliases,coalesce(c.cat,'其他'),coalesce(c.sub,'')
         from tags t left join categories c on c.tid=t.tid
         where t.hidden=0 and {predicate} order by t.tid,c.cat,c.sub"
    ))?;
    let mut rows = stmt.query(args)?;
    while let Some(r) = rows.next()? {
        let tid = r.get(0)?;
        if tags.last().is_none_or(|t| t.tid != tid) {
            let id: String = r.get(1)?;
            let name: String = r.get(2)?;
            tags.push(TagMeta {
                tid,
                folded: [id.to_lowercase(), name.to_lowercase(), r.get_ref(3)?.as_str()?.to_lowercase()],
                id,
                name,
                cats: Vec::with_capacity(1),
            });
        }
        tags.last_mut().unwrap().cats.push((r.get(4)?, r.get(5)?));
    }
    Ok(())
}

// Short strings cannot use the trigram index. Scan a single contiguous buffer
// instead of doing up to three independent substring searches per dictionary row.
#[derive(Default)]
pub struct TagIndex {
    tags: Vec<TagMeta>,
    text: String,
    ends: Vec<usize>,
}

impl TagIndex {
    fn load(db: &Connection) -> Result<Self> {
        let mut index = Self::default();
        load_tag_meta(db, "1", [], &mut index.tags)?;
        index.index_new_tags();
        Ok(index)
    }

    fn index_new_tags(&mut self) {
        let from = self.ends.len();
        self.ends.reserve(self.tags.len() - from);
        for tag in &self.tags[from..] {
            for field in &tag.folded {
                self.text.push_str(field);
                self.text.push('\0');
            }
            self.ends.push(self.text.len());
        }
    }

    fn candidates<'a>(&'a self, needle: &'a str) -> impl Iterator<Item = &'a TagMeta> {
        let mut next = 0;
        memchr::memmem::find_iter(self.text.as_bytes(), needle.as_bytes()).filter_map(move |pos| {
            if next > 0 && pos < self.ends[next - 1] {
                return None;
            }
            while self.ends[next] <= pos {
                next += 1;
            }
            next += 1;
            Some(&self.tags[next - 1])
        })
    }
}

// Start only when the tag browser opens. Acquire a reader before taking the cache lock,
// matching the order used by foreground queries.
pub fn warm_tag_index(host: &Shared) {
    if !host.tag_meta_cache.try_lock().is_ok_and(|slot| slot.is_none()) {
        return;
    }
    let host = host.clone();
    tokio::task::spawn_blocking(move || {
        if let Ok(db) = host.read_db()
            && let Ok(mut slot) = host.tag_meta_cache.try_lock()
            && slot.is_none()
            && let Ok(index) = TagIndex::load(&db)
        {
            *slot = Some(Arc::new(index));
        }
    });
}

fn search_tag_meta(db: &Connection, host: Option<&Host>, needle: &str) -> Result<(Arc<TagIndex>, Vec<TagMeta>)> {
    // Use an indexable literal fragment, then verify the entire Unicode lowercase match in Rust.
    // SQLite's Unicode tables differ for some letters, including U+0130 which expands to i + dot.
    let fragment = needle
        .split(|c: char| !(c.is_ascii() || ('一'..='鿿').contains(&c)))
        // An internal ASCII i cannot originate from İ because the next character
        // in the fragment cannot be the combining dot.
        .map(|s| s.strip_suffix('i').unwrap_or(s))
        .max_by_key(|s| s.chars().count())
        .unwrap_or_default();
    let mut extra = Vec::new();
    if needle.contains('\0') {
        load_tag_meta(db, "1", [], &mut extra)?;
        return Ok((Arc::default(), extra));
    }
    if let Some(term) = fts5_trigram_query(fragment) {
        load_tag_meta(db, "t.tid in (select rowid from tags_text_fts(?))", [term], &mut extra)?;
        return Ok((Arc::default(), extra));
    }

    // New tag IDs are appended, but concurrent read transactions can see different tails.
    let Some(host) = host else {
        return Ok((Arc::new(TagIndex::load(db)?), extra));
    };
    let mut slot = host.tag_meta_cache.lock().unwrap();
    if let Some(base) = slot.as_mut() {
        let last = base.tags.last().map_or(i64::MIN, |t| t.tid);
        let visible = db.prepare_cached("select max(tid) from tags where hidden=0")?
            .query_row([], |r| r.get::<_, Option<i64>>(0))?.unwrap_or(i64::MIN);
        if last > visible {
            load_tag_meta(db, "1", [], &mut extra)?;
            return Ok((Arc::default(), extra));
        }
        if last < visible {
            load_tag_meta(db, "t.tid>?", [last], &mut extra)?;
            if let Some(index) = Arc::get_mut(base) {
                index.tags.append(&mut extra);
                index.index_new_tags();
            }
        }
        return Ok((base.clone(), extra));
    }
    let base = Arc::new(TagIndex::load(db)?);
    *slot = Some(base.clone());
    Ok((base, extra))
}

#[derive(PartialEq, Eq)]
struct TagFilter {
    category: String,
    subs: Vec<String>,
    needle: String,
    bookmarked: bool,
    by_name: bool,
}

impl TagFilter {
    fn matches_meta(
        &self,
        meta: &TagMeta,
        bookmark: i64,
        scoped: bool,
        manual_tids: &HashSet<i64>,
    ) -> bool {
        if self.bookmarked && bookmark <= 0 {
            return false;
        }
        if self.needle.is_empty() {
            if scoped && self.bookmarked {
                return true;
            }
        } else if !meta.folded.iter().any(|s| s.contains(&self.needle)) {
            return false;
        }
        if self.category == "人工标签" {
            return manual_tids.contains(&meta.tid);
        }
        (self.category.is_empty() && self.subs.is_empty())
            || meta.cats.iter().any(|(c, s)| {
                (self.category.is_empty() || c == &self.category)
                    && (self.subs.is_empty() || self.subs.contains(s))
            })
    }
}

struct ActiveTag {
    meta: TagMeta,
    stats: CardStats,
    bookmark: i64,
    version: i64,
}

#[derive(Default)]
struct CoverAlloc {
    cursor: usize,
    assigned: HashMap<i64, Option<(i64, i64)>>,
    used_photos: HashSet<i64>,
}

fn mix64(mut x: u64) -> u64 {
    x = x.wrapping_add(0x9e37_79b9_7f4a_7c15);
    x = (x ^ (x >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    x ^ (x >> 31)
}

fn str_hash64(s: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in s.as_bytes() {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

fn query_top_tag_candidates(
    db: &Connection,
    tid: i64,
    fids: Option<&[i64]>,
    limit: i64,
) -> Result<Vec<(i64, i64)>> {
    let mut out = Vec::new();
    if let Some(fids) = fids {
        if fids.is_empty() {
            return Ok(out);
        }
        let fid_set: HashSet<i64> = fids.iter().copied().collect();
        let scan_limit = (limit * 6).clamp(64, 1500);
        let mut stmt = db.prepare_cached(
            "select a.photo, p.folder, coalesce(p.thumb_version, 0)
             from assignments a
             join photos p on p.id = a.photo
             where a.tid = ?1 and a.weight_q is not null
               and p.archived = 0 and p.recycled = 0 and p.missing = 0
             order by a.weight_q desc, a.photo desc
             limit ?2",
        )?;
        let mut rows = stmt.query(rusqlite::params![tid, scan_limit])?;
        while let Some(r) = rows.next()? {
            let folder: i64 = r.get(1)?;
            if fid_set.contains(&folder) {
                out.push((r.get(0)?, r.get(2)?));
                if out.len() as i64 >= limit {
                    break;
                }
            }
        }
    } else {
        let mut stmt = db.prepare_cached(
            "select a.photo, coalesce(p.thumb_version, 0)
             from assignments a
             join photos p on p.id = a.photo
             where a.tid = ?1 and a.weight_q is not null
               and p.archived = 0 and p.recycled = 0 and p.missing = 0
             order by a.weight_q desc, a.photo desc
             limit ?2",
        )?;
        let mut rows = stmt.query(rusqlite::params![tid, limit])?;
        while let Some(r) = rows.next()? {
            out.push((r.get(0)?, r.get(1)?));
        }
    }
    Ok(out)
}

fn query_random_tag_photo(
    db: &Connection,
    tid: i64,
    fids: Option<&[i64]>,
    offset: i64,
) -> Result<Option<(i64, i64)>> {
    if let Some(fids) = fids {
        if fids.is_empty() {
            return Ok(None);
        }
        let cands = query_top_tag_candidates(db, tid, Some(fids), 64)?;
        if cands.is_empty() {
            return Ok(None);
        }
        return Ok(Some(cands[(offset as usize) % cands.len()]));
    }
    let mut stmt = db.prepare_cached(
        "select a.photo, coalesce(p.thumb_version, 0)
         from assignments a
         join photos p on p.id = a.photo
         where a.tid = ?1 and a.weight_q is not null
           and p.archived = 0 and p.recycled = 0 and p.missing = 0
         order by a.weight_q desc, a.photo desc
         limit 1 offset ?2",
    )?;
    let mut rows = stmt.query(rusqlite::params![tid, offset])?;
    if let Some(r) = rows.next()? {
        return Ok(Some((r.get(0)?, r.get(1)?)));
    }
    Ok(None)
}

fn pick_random_category_cover(
    db: &Connection,
    cat: &str,
    cat_tids: &[(i64, i64)],
    fids: Option<&[i64]>,
    seed: u64,
    used_cat_photos: &mut HashSet<i64>,
) -> Result<Option<(i64, i64)>> {
    if cat_tids.is_empty() {
        return Ok(None);
    }
    let base = seed ^ str_hash64(cat);
    let mut fallback: Option<(i64, i64)> = None;
    for attempt in 0u64..12 {
        let h1 = mix64(base ^ attempt.wrapping_mul(0x517c_c1b7_2722_0a95));
        let (tid, count) = cat_tids[(h1 as usize) % cat_tids.len()];
        let span = count.clamp(1, 400) as u64;
        let off = (mix64(h1 ^ (tid as u64)) % span) as i64;
        if let Some((pid, tv)) = query_random_tag_photo(db, tid, fids, off)? {
            if !used_cat_photos.contains(&pid) {
                used_cat_photos.insert(pid);
                return Ok(Some((pid, tv)));
            }
            if fallback.is_none() {
                fallback = Some((pid, tv));
            }
        }
    }
    Ok(fallback)
}

pub struct TagCatalog {
    tag_rev: i64,
    folder: Option<i64>,
    fids: Option<Vec<i64>>,
    active: Vec<ActiveTag>,
    stats_by_tid: HashMap<i64, CardStats>,
    bv_by_tid: HashMap<i64, (i64, i64)>,
    manual_tids: HashSet<i64>,
    active_by_count: Vec<usize>,
    rank_by_tid: HashMap<i64, usize>,
    by_name_active: OnceLock<Vec<usize>>,
    categories: BTreeMap<String, Vec<Value>>,
    tree: Value,
    bookmarks_json: Value,
    total_active: usize,
    last_filter: Mutex<Option<(TagFilter, Arc<Vec<usize>>)>>,
    cover_alloc: Mutex<CoverAlloc>,
}

// A one-letter search can match most of the dictionary. Only order the requested page.
fn sort_page<T, K: Ord>(rows: &mut [T], start: usize, end: usize, key: impl Fn(&T) -> K) {
    if start == end {
        return;
    }
    if end < rows.len() {
        rows.select_nth_unstable_by_key(end, &key);
    }
    if start > 0 {
        rows[..end].select_nth_unstable_by_key(start, &key);
    }
    rows[start..end].sort_unstable_by_key(key);
}

impl TagCatalog {
    fn load(
        db: &Connection,
        tag_rev: i64,
        folder: Option<i64>,
        fids: Option<&[i64]>,
        host: Option<&Host>,
    ) -> Result<Self> {
        let taxonomy = host.map(|h| &h.taxonomy);
        let mut top = HashMap::new();
        let mut branches = HashMap::new();
        let mut categories: BTreeMap<String, Vec<Value>> = BTreeMap::new();
        let mut group = |cat: String, sub: String, stats: CardStats| {
            if stats.count > 0 {
                let (parent, id) = if sub.is_empty() {
                    ("", cat.as_str())
                } else {
                    (cat.as_str(), sub.as_str())
                };
                let mut card = stats.card(id, id, 0, 0);
                if folder.is_some() {
                    card["category"] = json!("");
                    card["subcategory"] = json!("");
                }
                categories.entry(parent.to_owned()).or_default().push(card);
            }
            let node = TreeNodeMeta { stats, ..Default::default() };
            if sub.is_empty() {
                top.insert(cat, node);
            } else {
                branches.insert((cat, sub), node);
            }
        };

        let mut stats_by_tid: HashMap<i64, CardStats> = HashMap::new();
        let mut bv_by_tid: HashMap<i64, (i64, i64)> = HashMap::new();
        let mut manual_tids: HashSet<i64> = HashSet::new();
        let mut manual_photos: HashMap<i64, i64> = HashMap::new();
        let mut manual_cover: Option<(i64, i64)> = None;
        let mut bookmarks: Vec<usize> = Vec::new();
        let mut total_active = 0usize;

        if fids != Some(&[]) {
            if let Some(fids) = fids {
                let summary = crate::folder_summary::Summary::scope(db, fids)?;
                for (cat, subs) in summary.categories {
                    for (sub, tally) in subs {
                        group(cat.clone(), sub, tally.into());
                    }
                }
                stats_by_tid.extend(summary.tags.into_iter()
                    .filter(|(_, tally)| tally.count > 0)
                    .map(|(tid, tally)| (tid, tally.into())));
                for chunk in fids.chunks(500) {
                    let sql = format!(
                        "select a.tid, a.photo, coalesce(p.thumb_version, 0)
                         from assignments a
                         join photos p on p.id = a.photo
                         where a.manual = 1 and p.recycled = 0 and p.missing = 0
                           and p.folder in ({})",
                        holes(chunk.len())
                    );
                    let mut mstmt = db.prepare_cached(&sql)?;
                    let mut mrows = mstmt.query(params_from_iter(chunk))?;
                    while let Some(r) = mrows.next()? {
                        let tid: i64 = r.get(0)?;
                        let pid: i64 = r.get(1)?;
                        let tv: i64 = r.get(2)?;
                        manual_tids.insert(tid);
                        manual_photos.entry(pid).or_insert(tv);
                        if manual_cover.is_none_or(|(prev_pid, _)| pid > prev_pid) {
                            manual_cover = Some((pid, tv));
                        }
                    }
                }
            } else {
                let mut cstmt = db.prepare_cached(
                    "select cs.cat,cs.sub,cs.photo_count,cs.cover_photo,coalesce(cp.thumb_version,0)
                     from category_stats cs left join photos cp on cp.id=cs.cover_photo
                     where cs.photo_count>0 order by cs.cat,cs.sub",
                )?;
                let mut crows = cstmt.query([])?;
                while let Some(row) = crows.next()? {
                    group(
                        row.get(0)?,
                        row.get(1)?,
                        CardStats { count: row.get(2)?, cover: row.get(3)?, thumb: row.get(4)? },
                    );
                }

                let mut stats = db.prepare_cached(
                    "select ts.tid,ts.photo_count,ts.cover_photo,coalesce(cp.thumb_version,0)
                     from tag_stats ts left join photos cp on cp.id=ts.cover_photo where ts.photo_count>0",
                )?;
                let mut rows = stats.query([])?;
                while let Some(r) = rows.next()? {
                    stats_by_tid.insert(r.get(0)?, CardStats { count: r.get(1)?, cover: r.get(2)?, thumb: r.get(3)? });
                }

                let mut mstmt = db.prepare_cached(
                    "select a.tid, a.photo, coalesce(p.thumb_version, 0)
                     from assignments a
                     join photos p on p.id = a.photo
                     where a.manual = 1 and p.recycled = 0 and p.missing = 0",
                )?;
                let mut mrows = mstmt.query([])?;
                while let Some(r) = mrows.next()? {
                    let tid: i64 = r.get(0)?;
                    let pid: i64 = r.get(1)?;
                    let tv: i64 = r.get(2)?;
                    manual_tids.insert(tid);
                    manual_photos.entry(pid).or_insert(tv);
                    if manual_cover.is_none_or(|(prev_pid, _)| pid > prev_pid) {
                        manual_cover = Some((pid, tv));
                    }
                }
            }
            if !manual_photos.is_empty() {
                group(
                    "人工标签".to_owned(),
                    String::new(),
                    CardStats {
                        count: manual_photos.len() as i64,
                        cover: manual_cover.map(|(p, _)| p),
                        thumb: manual_cover.map_or(0, |(_, tv)| tv),
                    },
                );
            }
        }

        let mut wanted: Vec<_> = stats_by_tid.keys().copied().collect();
        let mut versions = db.prepare_cached(
            "select tid,bookmark,version from tags where hidden=0 and (bookmark>0 or version>1)",
        )?;
        let mut rows = versions.query([])?;
        while let Some(r) = rows.next()? {
            let tid = r.get(0)?;
            let bookmark = r.get(1)?;
            bv_by_tid.insert(tid, (bookmark, r.get(2)?));
            if bookmark > 0 && fids != Some(&[]) && !stats_by_tid.contains_key(&tid) {
                wanted.push(tid);
            }
        }
        wanted.sort_unstable();
        let mut tags = Vec::with_capacity(wanted.len());
        for ids in wanted.chunks(500) {
            let predicate = format!("t.tid in ({})", holes(ids.len()));
            load_tag_meta(db, &predicate, params_from_iter(ids), &mut tags)?;
        }
        let mut active = Vec::with_capacity(tags.len());
        for meta in tags {
            let (bookmark, version) = bv_by_tid.get(&meta.tid).copied().unwrap_or((0, 1));
            let stats = stats_by_tid.get(&meta.tid).copied().unwrap_or_default();
            active.push(ActiveTag { meta, stats, bookmark, version });
        }

        {
            let scoped = fids.is_some();
            for (idx, item) in active.iter().enumerate() {
                if item.bookmark > 0 {
                    bookmarks.push(idx);
                }
                if item.stats.count <= 0 {
                    continue;
                }
                total_active += 1;
                for membership in &item.meta.cats {
                    let parent = top
                        .entry(membership.0.clone())
                        .or_insert_with(|| TreeNodeMeta {
                            stats: if !scoped { item.stats } else { CardStats::default() },
                            ..Default::default()
                        });
                    parent.observe(item.meta.tid);
                    branches
                        .entry(membership.clone())
                        .or_insert_with(|| TreeNodeMeta {
                            stats: if !scoped { parent.stats } else { CardStats::default() },
                            ..Default::default()
                        })
                        .observe(item.meta.tid);
                }
            }
        }

        bookmarks.sort_unstable_by_key(|&i| (Reverse(active[i].stats.count), Reverse(active[i].bookmark), &active[i].meta.id));

        if let Some(top_cats) = categories.get_mut("") {
            top_cats.sort_by(|a, b| {
                let ca = a["id"].as_str().unwrap_or_default();
                let cb = b["id"].as_str().unwrap_or_default();
                category_rank(ca, taxonomy).cmp(&category_rank(cb, taxonomy))
            });

            // Assign a fresh random photo cover per category on every app restart (deduplicated across categories)
            let seed = host.map_or_else(rand::random::<u64>, |h| h.session_cover_seed);
            let mut cat_tids: HashMap<String, Vec<(i64, i64)>> = HashMap::new();
            for item in &active {
                if item.stats.count <= 0 {
                    continue;
                }
                for (cat, _) in &item.meta.cats {
                    cat_tids
                        .entry(cat.clone())
                        .or_default()
                        .push((item.meta.tid, item.stats.count));
                }
            }
            let mut manual_photo_list: Vec<(i64, i64)> = manual_photos.into_iter().collect();
            manual_photo_list.sort_unstable_by_key(|&(pid, _)| pid);
            let mut used_cat_photos: HashSet<i64> = HashSet::new();
            for card in top_cats.iter_mut() {
                let cat = card["id"].as_str().unwrap_or_default();
                let chosen = if cat == "人工标签" {
                    if manual_photo_list.is_empty() {
                        None
                    } else {
                        let base = seed ^ str_hash64(cat);
                        let mut picked = None;
                        for attempt in 0u64..8 {
                            let idx = (mix64(base ^ attempt.wrapping_mul(0x9e37_79b9_7f4a_7c15)) as usize)
                                % manual_photo_list.len();
                            let cand = manual_photo_list[idx];
                            if !used_cat_photos.contains(&cand.0) {
                                used_cat_photos.insert(cand.0);
                                picked = Some(cand);
                                break;
                            }
                            if picked.is_none() {
                                picked = Some(cand);
                            }
                        }
                        picked
                    }
                } else if let Some(tids) = cat_tids.get(cat) {
                    pick_random_category_cover(db, cat, tids, fids, seed, &mut used_cat_photos)?
                } else {
                    None
                };
                if let Some((pid, tv)) = chosen {
                    card["coverId"] = json!(pid.to_string());
                    card["thumbnailVersion"] = json!(tv);
                }
            }
        }

        let mut active_by_count: Vec<usize> = (0..active.len()).collect();
        active_by_count.sort_unstable_by_key(|&i| {
            let a = &active[i];
            (a.bookmark == 0, Reverse(a.stats.count), Reverse(a.bookmark), &a.meta.name, &a.meta.id)
        });
        let rank_by_tid: HashMap<i64, usize> = active_by_count
            .iter()
            .enumerate()
            .map(|(rank, &idx)| (active[idx].meta.tid, rank))
            .collect();

        let tree = Value::Array(build_tree_json(&top, &branches, taxonomy));
        let bookmarks_json = Value::Array(bookmarks.into_iter().map(|i| {
            let a = &active[i];
            a.meta.card(a.stats, a.bookmark, a.version)
        }).collect());

        Ok(Self {
            tag_rev,
            folder,
            fids: fids.map(|slice| slice.to_vec()),
            active,
            stats_by_tid,
            bv_by_tid,
            manual_tids,
            active_by_count,
            rank_by_tid,
            by_name_active: OnceLock::new(),
            categories,
            tree,
            bookmarks_json,
            total_active,
            last_filter: Default::default(),
            cover_alloc: Mutex::new(CoverAlloc::default()),
        })
    }

    fn assign_one_cover(
        db: &Connection,
        fids: Option<&[i64]>,
        alloc: &mut CoverAlloc,
        tid: i64,
        st: CardStats,
    ) -> Result<Option<(i64, i64)>> {
        if let Some(&cached) = alloc.assigned.get(&tid) {
            return Ok(cached);
        }
        if st.count <= 0 {
            alloc.assigned.insert(tid, None);
            return Ok(None);
        }
        if let Some(pid) = st.cover {
            if !alloc.used_photos.contains(&pid) {
                alloc.used_photos.insert(pid);
                let val = Some((pid, st.thumb));
                alloc.assigned.insert(tid, val);
                return Ok(val);
            }
        }
        let mut chosen: Option<(i64, i64)> = None;
        for &limit in &[32i64, 256i64] {
            let cands = query_top_tag_candidates(db, tid, fids, limit)?;
            for (pid, tv) in &cands {
                if !alloc.used_photos.contains(pid) {
                    chosen = Some((*pid, *tv));
                    break;
                }
            }
            if chosen.is_some() || (cands.len() as i64) < limit {
                break;
            }
        }
        if let Some((pid, tv)) = chosen {
            alloc.used_photos.insert(pid);
            let val = Some((pid, tv));
            alloc.assigned.insert(tid, val);
            Ok(val)
        } else {
            alloc.assigned.insert(tid, None);
            Ok(None)
        }
    }

    /// Resolve highest-match unique cover per tag: deterministic canonical allocation for
    /// top tags + strict zero-duplicate cover photo guarantee across all tags.
    fn resolve_unique_stats(&self, db: &Connection, tid: i64, mut st: CardStats) -> Result<CardStats> {
        if st.count <= 0 {
            st.cover = None;
            st.thumb = 0;
            return Ok(st);
        }
        let fids = self.fids.as_deref();
        let mut alloc = self.cover_alloc.lock().unwrap();
        if let Some(&cached) = alloc.assigned.get(&tid) {
            st.cover = cached.map(|(pid, _)| pid);
            st.thumb = cached.map_or(0, |(_, tv)| tv);
            return Ok(st);
        }
        let upto = self
            .rank_by_tid
            .get(&tid)
            .copied()
            .map_or(0, |r| r.saturating_add(1).min(512))
            .min(self.active_by_count.len());
        while alloc.cursor < upto {
            let idx = self.active_by_count[alloc.cursor];
            alloc.cursor += 1;
            let a = &self.active[idx];
            Self::assign_one_cover(db, fids, &mut alloc, a.meta.tid, a.stats)?;
        }
        let chosen = Self::assign_one_cover(db, fids, &mut alloc, tid, st)?;
        st.cover = chosen.map(|(pid, _)| pid);
        st.thumb = chosen.map_or(0, |(_, tv)| tv);
        Ok(st)
    }

    fn active_indices(&self, filter: TagFilter) -> Arc<Vec<usize>> {
        if let Some((_, rows)) = self
            .last_filter
            .lock()
            .unwrap()
            .as_ref()
            .filter(|(key, _)| key == &filter)
        {
            return rows.clone();
        }
        let scoped = self.folder.is_some();
        let matches = |&i: &usize| {
            let a = &self.active[i];
            if !filter.bookmarked && filter.needle.is_empty() && a.stats.count <= 0 {
                return false;
            }
            filter.matches_meta(&a.meta, a.bookmark, scoped, &self.manual_tids)
        };
        let ordered = if filter.by_name {
            self.by_name_active.get_or_init(|| {
                let mut rows = self.active_by_count.clone();
                rows.sort_unstable_by_key(|&i| {
                    let a = &self.active[i];
                    (&a.meta.folded[1], &a.meta.name, Reverse(a.stats.count), self.folder.map(|_| &a.meta.id), i)
                });
                rows
            })
        } else {
            &self.active_by_count
        };
        let rows = Arc::new(ordered.iter().copied().filter(matches).collect::<Vec<_>>());
        *self.last_filter.lock().unwrap() = Some((filter, rows.clone()));
        rows
    }

    fn page_rest(&self, db: &Connection, host: Option<&Host>, q: &Query) -> Result<Value> {
        let filter = TagFilter {
            category: field(q, "category").to_owned(),
            subs: tag_values(q, "subcategory"),
            needle: field(q, "q").trim().to_lowercase(),
            bookmarked: field(q, "bookmarked") == "true",
            by_name: field(q, "sort") == "name",
        };
        let categories = if filter.subs.is_empty() {
            self.categories.get("")
        } else {
            self.categories.get(&filter.category)
        };
        let limit = field(q, "limit")
            .parse::<usize>()
            .ok()
            .map_or(usize::MAX, |n| n.clamp(1, 2000));
        let offset = field(q, "offset").parse::<usize>().unwrap_or(0);

        let (total, has_more, items) = if filter.needle.is_empty() || filter.bookmarked {
            let rows = self.active_indices(filter);
            let start = offset.min(rows.len());
            let end = start.saturating_add(limit).min(rows.len());
            let mut items = Vec::with_capacity(end - start);
            for &i in &rows[start..end] {
                let a = &self.active[i];
                let st = self.resolve_unique_stats(db, a.meta.tid, a.stats)?;
                items.push(a.meta.card(st, a.bookmark, a.version));
            }
            (rows.len(), end < rows.len(), items)
        } else {
            // Text search also includes dictionary tags without photos in this scope.
            let (base, extra) = search_tag_meta(db, host, &filter.needle)?;
            let mut matched = Vec::new();
            for meta in base.candidates(&filter.needle).chain(&extra) {
                if filter.matches_meta(meta, 0, self.folder.is_some(), &self.manual_tids) {
                    let st = self.stats_by_tid.get(&meta.tid).copied().unwrap_or_default();
                    matched.push((meta, st));
                }
            }
            let total = matched.len();
            let start = offset.min(total);
            let end = start.saturating_add(limit).min(total);
            if filter.by_name {
                sort_page(&mut matched, start, end, |&(m, st)| {
                    (&m.folded[1], &m.name, Reverse(st.count), self.folder.map(|_| &m.id), m.tid)
                });
            } else {
                sort_page(&mut matched, start, end, |&(m, st)| {
                    let bm = self.bv_by_tid.get(&m.tid).map_or(0, |&(b, _)| b);
                    (bm == 0, Reverse(st.count), Reverse(bm), &m.name, &m.id)
                });
            }
            let mut items = Vec::with_capacity(end - start);
            for &(m, st) in &matched[start..end] {
                let (bm, ver) = self.bv_by_tid.get(&m.tid).copied().unwrap_or((0, 1));
                let unique_st = self.resolve_unique_stats(db, m.tid, st)?;
                items.push(m.card(unique_st, bm, ver));
            }
            (total, end < total, items)
        };

        let mut page = json!({
            "totalTags": self.total_active,
            "tree": self.tree,
            "bookmarks": self.bookmarks_json,
            "categories": categories.map(Vec::as_slice).unwrap_or_default(),
            "total": total,
            "hasMore": has_more,
        });
        page["items"] = Value::Array(items);
        Ok(page)
    }
}

fn has_photo_scope_filters(q: &Query) -> bool {
    !field(q, "include").trim().is_empty()
        || !field(q, "exclude").trim().is_empty()
        || !field(q, "scopeQ").trim().is_empty()
        || field(q, "favorites") == "true"
        || field(q, "trash") == "true"
}

fn scoped_tags_rest(db: &Connection, host: Option<&Host>, q: &Query) -> Result<Value> {
    let mut photo_q = Query::new();
    for k in ["folder", "include", "exclude", "favorites", "trash"] {
        let v = field(q, k);
        if !v.is_empty() {
            photo_q.insert(k.to_owned(), v.to_owned());
        }
    }
    let scope_q = field(q, "scopeQ").trim();
    if !scope_q.is_empty() {
        photo_q.insert("q".to_owned(), scope_q.to_owned());
    }

    let filter = TagFilter {
        category: field(q, "category").to_owned(),
        subs: tag_values(q, "subcategory"),
        needle: field(q, "q").trim().to_lowercase(),
        bookmarked: field(q, "bookmarked") == "true",
        by_name: field(q, "sort") == "name",
    };
    let limit = field(q, "limit")
        .parse::<usize>()
        .ok()
        .map_or(usize::MAX, |n| n.clamp(1, 2000));
    let offset = field(q, "offset").parse::<usize>().unwrap_or(0);

    let spec = ScopeSpec::from_query(db, host, &photo_q)?;
    let mut stats_by_tid: HashMap<i64, CardStats> = HashMap::new();
    let mut cands_by_tid: HashMap<i64, Vec<(i64, i64, i64)>> = HashMap::new();
    let mut manual_tids: HashSet<i64> = HashSet::new();
    let mut manual_photos: HashMap<i64, i64> = HashMap::new();

    if !spec.include_empty {
        let (ids_sql, args) = spec.matching_ids(db, false)?;
        let capped_sql = format!("{ids_sql} limit 12000");
        let photo_ids: Vec<i64> = db
            .prepare_cached(&capped_sql)?
            .query_map(params_from_iter(args), |r| r.get::<_, i64>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        if !photo_ids.is_empty() {
            let mut thumb_by_photo: HashMap<i64, i64> = HashMap::with_capacity(photo_ids.len());
            for chunk in photo_ids.chunks(500) {
                let sql = format!(
                    "select id, thumb_version from photos where id in ({})",
                    holes(chunk.len())
                );
                let mut stmt = db.prepare_cached(&sql)?;
                let mut rows = stmt.query(params_from_iter(chunk))?;
                while let Some(r) = rows.next()? {
                    thumb_by_photo.insert(r.get(0)?, r.get(1)?);
                }
            }
            for chunk in photo_ids.chunks(500) {
                let sql = format!(
                    "select a.tid, a.photo, a.weight_q, a.manual
                     from assignments a
                     where a.photo in ({}) and a.weight_q is not null",
                    holes(chunk.len())
                );
                let mut stmt = db.prepare_cached(&sql)?;
                let mut rows = stmt.query(params_from_iter(chunk))?;
                while let Some(r) = rows.next()? {
                    let tid: i64 = r.get(0)?;
                    let pid: i64 = r.get(1)?;
                    let wq: i64 = r.get(2)?;
                    let is_manual: i64 = r.get(3)?;
                    let entry = stats_by_tid.entry(tid).or_default();
                    entry.count += 1;
                    let tv = thumb_by_photo.get(&pid).copied().unwrap_or(0);
                    if is_manual != 0 {
                        manual_tids.insert(tid);
                        manual_photos.entry(pid).or_insert(tv);
                    }
                    let cands = cands_by_tid.entry(tid).or_default();
                    cands.push((wq, pid, tv));
                    if cands.len() >= 192 {
                        cands.sort_unstable_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
                        cands.truncate(64);
                    }
                }
            }
            for (&tid, cands) in cands_by_tid.iter_mut() {
                cands.sort_unstable_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
                cands.truncate(64);
                if let Some(&(_, pid, tv)) = cands.first() {
                    if let Some(st) = stats_by_tid.get_mut(&tid) {
                        st.cover = Some(pid);
                        st.thumb = tv;
                    }
                }
            }
        }
    }

    let mut bv_by_tid: HashMap<i64, (i64, i64)> = HashMap::new();
    {
        let mut versions = db.prepare_cached(
            "select tid, bookmark, version from tags where hidden=0 and (bookmark>0 or version>1)",
        )?;
        let mut rows = versions.query([])?;
        while let Some(r) = rows.next()? {
            bv_by_tid.insert(r.get(0)?, (r.get(1)?, r.get(2)?));
        }
    }

    let taxonomy = host.map(|h| &h.taxonomy);
    let seed = host.map_or_else(rand::random::<u64>, |h| h.session_cover_seed);
    let total_active = stats_by_tid.len();

    // Load metadata for all active scoped tags so we can build scoped flat categories + bookmarks accurately.
    let mut active_tids: Vec<i64> = stats_by_tid.keys().copied().collect();
    if filter.bookmarked {
        for (&tid, &(bm, _)) in &bv_by_tid {
            if bm > 0 && !stats_by_tid.contains_key(&tid) {
                active_tids.push(tid);
            }
        }
    }
    active_tids.sort_unstable();
    let mut all_scoped_metas = Vec::with_capacity(active_tids.len());
    for ids in active_tids.chunks(500) {
        let predicate = format!("t.tid in ({})", holes(ids.len()));
        load_tag_meta(db, &predicate, params_from_iter(ids), &mut all_scoped_metas)?;
    }

    let mut cat_tally: HashMap<String, (i64, Vec<(i64, i64)>)> = HashMap::new();
    let mut scoped_bookmarks: Vec<(&TagMeta, CardStats, i64, i64)> = Vec::new();
    for m in &all_scoped_metas {
        let st = stats_by_tid.get(&m.tid).copied().unwrap_or_default();
        let (bm, ver) = bv_by_tid.get(&m.tid).copied().unwrap_or((0, 1));
        if bm > 0 && st.count > 0 {
            scoped_bookmarks.push((m, st, bm, ver));
        }
        if st.count <= 0 {
            continue;
        }
        let primary_cat = m
            .cats
            .iter()
            .find(|(c, _)| c != "其他")
            .map(|(c, _)| c.as_str())
            .unwrap_or("其他");
        let entry = cat_tally
            .entry(primary_cat.to_owned())
            .or_insert_with(|| (0, Vec::new()));
        entry.0 += st.count;
        if entry.1.len() < 256 {
            if let Some(cands) = cands_by_tid.get(&m.tid) {
                for &(_, pid, tv) in cands.iter().take(6) {
                    if entry.1.len() < 256 {
                        entry.1.push((pid, tv));
                    }
                }
            }
        }
    }
    let mut cat_keys: Vec<String> = cat_tally
        .iter()
        .filter(|(_, (cnt, _))| *cnt > 0)
        .map(|(c, _)| c.clone())
        .collect();
    if !manual_photos.is_empty() {
        cat_keys.push("人工标签".to_owned());
    }
    cat_keys.sort_by(|a, b| category_rank(a, taxonomy).cmp(&category_rank(b, taxonomy)));

    let mut used_cat_photos: HashSet<i64> = HashSet::new();
    let mut manual_photo_list: Vec<(i64, i64)> = manual_photos.into_iter().collect();
    manual_photo_list.sort_unstable_by_key(|&(pid, _)| pid);
    let mut categories_json: Vec<Value> = Vec::with_capacity(cat_keys.len());
    for cat in cat_keys {
        let (count, mut pool) = if cat == "人工标签" {
            (manual_photo_list.len() as i64, manual_photo_list.clone())
        } else if let Some((cnt, p)) = cat_tally.remove(&cat) {
            (cnt, p)
        } else {
            continue;
        };
        pool.sort_unstable_by_key(|&(pid, _)| pid);
        pool.dedup_by_key(|x| x.0);
        let mut chosen: Option<(i64, i64)> = None;
        if !pool.is_empty() {
            let base = seed ^ str_hash64(&cat);
            for attempt in 0u64..10 {
                let idx = (mix64(base ^ attempt.wrapping_mul(0x9e37_79b9_7f4a_7c15)) as usize) % pool.len();
                let cand = pool[idx];
                if !used_cat_photos.contains(&cand.0) {
                    used_cat_photos.insert(cand.0);
                    chosen = Some(cand);
                    break;
                }
                if chosen.is_none() {
                    chosen = Some(cand);
                }
            }
        }
        let st = CardStats {
            count,
            cover: chosen.map(|(p, _)| p),
            thumb: chosen.map_or(0, |(_, tv)| tv),
        };
        categories_json.push(st.card(&cat, &cat, 0, 0));
    }

    scoped_bookmarks.sort_unstable_by(|a, b| {
        b.1.count
            .cmp(&a.1.count)
            .then_with(|| b.2.cmp(&a.2))
            .then_with(|| a.0.id.cmp(&b.0.id))
    });
    let bookmarks_json: Vec<Value> = scoped_bookmarks
        .into_iter()
        .map(|(m, st, bm, ver)| m.card(st, bm, ver))
        .collect();

    // Assign highest-match strictly non-duplicate covers across a page of tags
    // (rarest tags pick first so constrained tags are never starved by broad tags).
    let dedup_page_cards = |page_rows: &[(&TagMeta, CardStats, i64, i64)]| -> Vec<Value> {
        let mut order: Vec<usize> = (0..page_rows.len()).collect();
        order.sort_unstable_by_key(|&idx| {
            let tid = page_rows[idx].0.tid;
            let n = cands_by_tid.get(&tid).map_or(0, Vec::len);
            (n, idx)
        });
        let mut used_photos: HashSet<i64> = HashSet::new();
        let mut assigned: Vec<Option<(i64, i64)>> = vec![None; page_rows.len()];
        for idx in order {
            let (m, st, _, _) = page_rows[idx];
            if st.count <= 0 {
                continue;
            }
            if let Some(cands) = cands_by_tid.get(&m.tid) {
                for &(_, pid, tv) in cands {
                    if !used_photos.contains(&pid) {
                        used_photos.insert(pid);
                        assigned[idx] = Some((pid, tv));
                        break;
                    }
                }
            }
        }
        page_rows
            .iter()
            .enumerate()
            .map(|(idx, &(m, mut st, bm, ver))| {
                st.cover = assigned[idx].map(|(p, _)| p);
                st.thumb = assigned[idx].map_or(0, |(_, tv)| tv);
                m.card(st, bm, ver)
            })
            .collect()
    };

    let (total, has_more, items) = if filter.needle.is_empty() || filter.bookmarked {
        let mut matched: Vec<(&TagMeta, CardStats, i64, i64)> = all_scoped_metas
            .iter()
            .filter_map(|m| {
                let (bm, ver) = bv_by_tid.get(&m.tid).copied().unwrap_or((0, 1));
                let st = stats_by_tid.get(&m.tid).copied().unwrap_or_default();
                if !filter.matches_meta(m, bm, true, &manual_tids) {
                    return None;
                }
                if !filter.bookmarked && st.count <= 0 {
                    return None;
                }
                Some((m, st, bm, ver))
            })
            .collect();
        let total = matched.len();
        let start = offset.min(total);
        let end = start.saturating_add(limit).min(total);
        if filter.by_name {
            matched.sort_unstable_by(|a, b| {
                a.0.folded[1]
                    .cmp(&b.0.folded[1])
                    .then_with(|| a.0.name.cmp(&b.0.name))
                    .then_with(|| b.1.count.cmp(&a.1.count))
                    .then_with(|| a.0.id.cmp(&b.0.id))
            });
        } else {
            matched.sort_unstable_by(|a, b| {
                (a.2 == 0)
                    .cmp(&(b.2 == 0))
                    .then_with(|| b.1.count.cmp(&a.1.count))
                    .then_with(|| b.2.cmp(&a.2))
                    .then_with(|| a.0.name.cmp(&b.0.name))
                    .then_with(|| a.0.id.cmp(&b.0.id))
            });
        }
        let items = dedup_page_cards(&matched[start..end]);
        (total, end < total, items)
    } else {
        let (base, extra) = search_tag_meta(db, host, &filter.needle)?;
        let mut matched = Vec::new();
        for meta in base.candidates(&filter.needle).chain(&extra) {
            if filter.matches_meta(meta, 0, true, &manual_tids) {
                let st = stats_by_tid.get(&meta.tid).copied().unwrap_or_default();
                matched.push((meta, st));
            }
        }
        let total = matched.len();
        let start = offset.min(total);
        let end = start.saturating_add(limit).min(total);
        if filter.by_name {
            sort_page(&mut matched, start, end, |&(m, st)| {
                (&m.folded[1], &m.name, Reverse(st.count), &m.id, m.tid)
            });
        } else {
            sort_page(&mut matched, start, end, |&(m, st)| {
                let bm = bv_by_tid.get(&m.tid).map_or(0, |&(b, _)| b);
                (bm == 0, Reverse(st.count), Reverse(bm), &m.name, &m.id)
            });
        }
        let slice_rows: Vec<(&TagMeta, CardStats, i64, i64)> = matched[start..end]
            .iter()
            .map(|&(m, st)| {
                let (bm, ver) = bv_by_tid.get(&m.tid).copied().unwrap_or((0, 1));
                (m, st, bm, ver)
            })
            .collect();
        let items = dedup_page_cards(&slice_rows);
        (total, end < total, items)
    };

    Ok(json!({
        "totalTags": total_active,
        "tree": [],
        "bookmarks": bookmarks_json,
        "categories": categories_json,
        "total": total,
        "hasMore": has_more,
        "scoped": true,
        "items": items,
    }))
}

fn tags_cache_key(host: &Host, q: &Query) -> String {
    let tag_rev = host.tag_rev.load(Ordering::Acquire);
    let scope = field(q, "folder");
    let frev = if scope.is_empty() {
        0
    } else {
        host.folder_rev.load(Ordering::Acquire)
    };
    let rev = if has_photo_scope_filters(q) {
        host.current_revision()
    } else {
        0
    };
    format!("{tag_rev}:{frev}:{rev}:{q:?}")
}

fn stitch_revision(rev: i64, suffix: &str) -> Bytes {
    let mut out = String::with_capacity(suffix.len() + 32);
    out.push_str("{\"revision\":");
    out.push_str(&rev.to_string());
    out.push(',');
    out.push_str(suffix);
    Bytes::from(out)
}

/// Cached `/v1/tags` response when tag_rev (and folder_rev for scoped) matches.
pub fn tags_cached_bytes(host: &Host, q: &Query) -> Option<Bytes> {
    let rev = host.current_revision();
    let key = tags_cache_key(host, q);
    let suffix = host.tags_page_cache.get(&key)?;
    (rev == host.current_revision()).then(|| stitch_revision(rev, &suffix))
}

fn load_tag_catalog(
    db: &Connection,
    q: &Query,
    host: Option<&Host>,
) -> Result<(i64, Arc<TagCatalog>)> {
    // Capture the cache generation before establishing the SQLite snapshot.
    let tag_rev = host.map_or(0, |h| h.tag_rev.load(Ordering::Acquire));
    let rev = revision(db)?;
    let cache_host = host.filter(|h| h.current_revision() == rev);
    let scope = field(q, "folder");
    let mut folders = resolve_folder_ids(db, cache_host, scope)?;
    if let Some(ids) = &folders
        && !ids.is_empty()
    {
        let total = folder_total(db, None, false)?;
        if total > 0 && folder_total(db, Some(ids), false)? == total {
            folders = None;
        }
    }
    let folder = folders.as_ref().map(|_| scope.parse::<i64>()).transpose()?;
    let slot = usize::from(folder.is_some());
    let cached = cache_host.and_then(|h| {
        h.tag_catalogs.lock().unwrap()[slot]
            .as_ref()
            .filter(|c| c.tag_rev == tag_rev && c.folder == folder)
            .cloned()
    });
    let catalog = match cached {
        Some(catalog) => catalog,
        None => {
            let catalog = Arc::new(TagCatalog::load(db, tag_rev, folder, folders.as_deref(), host)?);
            if let Some(h) = cache_host {
                let mut catalogs = h.tag_catalogs.lock().unwrap();
                if catalogs[slot].as_ref().is_none_or(|c| c.tag_rev <= tag_rev) {
                    catalogs[slot] = Some(catalog.clone());
                }
            }
            catalog
        }
    };
    Ok((rev, catalog))
}

#[cfg(test)]
pub fn tags_from_db(db: &Connection, q: &Query, host: Option<&Host>) -> Result<Value> {
    if has_photo_scope_filters(q) {
        let rev = revision(db)?;
        let mut page = scoped_tags_rest(db, host, q)?;
        page["revision"] = json!(rev);
        return Ok(page);
    }
    let (rev, catalog) = load_tag_catalog(db, q, host)?;
    let mut page = catalog.page_rest(db, host, q)?;
    page["revision"] = json!(rev);
    Ok(page)
}

pub fn tags_bytes(host: &Host, db: &Connection, q: &Query) -> Result<Bytes> {
    let key = tags_cache_key(host, q);
    let snapshot = db.unchecked_transaction()?;
    let (rev, rest) = if has_photo_scope_filters(q) {
        let rev = revision(&snapshot)?;
        let rest = scoped_tags_rest(&snapshot, Some(host), q)?;
        (rev, rest)
    } else {
        let (rev, catalog) = load_tag_catalog(&snapshot, q, Some(host))?;
        let rest = catalog.page_rest(&snapshot, Some(host), q)?;
        (rev, rest)
    };
    let raw = rest.to_string();
    let suffix: Arc<str> = Arc::from(&raw[1..]);
    let out = stitch_revision(rev, &suffix);
    host.tags_page_cache.put(key, suffix);
    Ok(out)
}

pub fn taste_profile(host: &Host) -> Result<Value> {
    let db = host.read_db()?;
    let total_active: i64 = db
        .prepare_cached("select coalesce(sum(active_count), 0) from folder_stats")?
        .query_row([], |r| r.get(0))?;
    let total_f = (total_active.max(1)) as f64;
    let mut weights: HashMap<String, f64> = HashMap::new();

    // 1. User-bookmarked local tags carry explicit high interest.
    {
        let mut stmt = db.prepare_cached(
            "select id from tags where hidden=0 and bookmark>0 order by bookmark desc limit 100",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for id in rows.flatten() {
            if !id.is_empty() {
                *weights.entry(id).or_insert(0.0) += 4.5;
            }
        }
    }

    // 2. Tags over-represented in favorited local photos (TF-IDF + lift).
    let fav_total: i64 = db
        .prepare_cached(
            "select count(*) from (
               select id from photos
               where archived=0 and recycled=0 and missing=0 and favorite=1
               order by imported desc, id desc
               limit 1500
             )",
        )?
        .query_row([], |r| r.get(0))?;
    if fav_total > 0 {
        let fav_total_f = fav_total as f64;
        let mut stmt = db.prepare_cached(
            "select t.id, count(*) as fav_cnt, coalesce(ts.photo_count, 1) as all_cnt
             from (
               select id from photos
               where archived=0 and recycled=0 and missing=0 and favorite=1
               order by imported desc, id desc
               limit 1500
             ) fp
             join assignments a on a.photo = fp.id and a.weight_q is not null
             join tags t on t.tid = a.tid and t.hidden = 0
             left join tag_stats ts on ts.tid = t.tid
             group by t.tid
             order by fav_cnt desc
             limit 400",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(r) = rows.next()? {
            let id: String = r.get(0)?;
            let fav_cnt = r.get::<_, i64>(1)?.max(1) as f64;
            let all_cnt = r.get::<_, i64>(2)?.max(1) as f64;
            if id.is_empty() {
                continue;
            }
            let tf = (1.0 + fav_cnt).ln();
            let idf = ((total_f + 10.0) / (all_cnt + 10.0)).ln().clamp(0.25, 4.0);
            let p_fav = fav_cnt / fav_total_f;
            let p_all = (all_cnt / total_f).max(0.0001);
            let lift = (p_fav / p_all).clamp(0.4, 3.0);
            let score = (tf * idf * lift.sqrt()).min(8.0);
            *weights.entry(id).or_insert(0.0) += score;
        }
    }

    // 3. General library top tags (IDF-damped so generic tags don't drown distinctive tastes).
    {
        let mut stmt = db.prepare_cached(
            "select t.id, ts.photo_count
             from tag_stats ts
             join tags t on t.tid = ts.tid
             where t.hidden = 0 and ts.photo_count > 0
             order by ts.photo_count desc
             limit 160",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(r) = rows.next()? {
            let id: String = r.get(0)?;
            let cnt = r.get::<_, i64>(1)?.max(1) as f64;
            if id.is_empty() {
                continue;
            }
            let ratio = cnt / total_f;
            let spec = if total_f >= 50.0 && ratio > 0.45 {
                0.2
            } else {
                ((total_f + 10.0) / (cnt + 10.0)).ln().clamp(0.3, 3.0)
            };
            let score = (0.55 * (1.0 + cnt).ln() * spec).min(3.5);
            *weights.entry(id).or_insert(0.0) += score;
        }
    }

    let mut ranked: Vec<(String, f64)> = weights
        .into_iter()
        .filter(|(_, w)| *w > 0.05)
        .collect();
    ranked.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    ranked.truncate(160);
    let tags: Vec<Value> = ranked
        .into_iter()
        .map(|(id, w)| json!({"id": id, "weight": (w * 1000.0).round() / 1000.0}))
        .collect();
    Ok(json!({"tags": tags}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn feistel_random_covers_all_ids_without_duplicates() {
        for max_id in [1i64, 7, 16, 100, 1000] {
            let bits = 64 - (max_id as u64).saturating_sub(1).leading_zeros();
            let half_bits = ((bits + 1) / 2).clamp(2, 32);
            let domain = 1u64 << (2 * half_bits);
            let key = seed_to_u64("test-seed-123");
            let mut seen = HashSet::new();
            for pos in 0..domain {
                let candidate = (feistel_permute(pos, half_bits, key) as i64) + 1;
                if candidate <= max_id {
                    assert!(seen.insert(candidate), "duplicate candidate {candidate}");
                }
            }
            assert_eq!(seen.len(), max_id as usize);
        }
    }

    fn setup_browse_db() -> Result<Connection> {
        let mut db = Connection::open_in_memory()?;
        db.execute_batch(include_str!("schema.sql"))?;
        let tx = db.transaction()?;
        tx.execute("insert into sources(id,path,label,auto_tag,auto_vector) values(1,'d:/src','src',1,0)", [])?;
        tx.execute("insert into folders(id,source,rel) values(1,1,'sub')", [])?;
        tx.execute(
            "insert into photos(id,folder,path,name,width,height,bytes,format,mtime,imported,version,thumb_version,cl_done)
             values
             (1,1,'d:/src/sub/1.jpg','1.jpg',100,100,10,'jpg',1,100,1,1,1),
             (2,1,'d:/src/sub/2.jpg','2.jpg',100,100,10,'jpg',1,101,1,1,1),
             (3,1,'d:/src/sub/3.jpg','3.jpg',100,100,10,'jpg',1,102,1,1,1)",
            [],
        )?;
        tx.execute("insert into tags(tid,id,name,bookmark) values(1,'1girl','女孩',1),(2,'long_hair','长发',0),(3,'smile','微笑',0),(4,'indoor','室内',0)", [])?;
        tx.execute("insert into categories(tid,cat,sub) values(1,'人物属性','人数'),(2,'外貌与神态','发型'),(3,'外貌与神态','情绪表情'),(4,'场景与物品','私室与床铺')", [])?;
        tx.execute(
            "insert into assignments(photo,tid,score_q,manual,weight_q) values
             (1,1,9000,0,9000),(1,2,8500,0,8500),
             (2,1,9200,0,9200),(2,2,8800,0,8800),(2,3,8000,0,8000),
             (3,1,9100,0,9100),(3,4,8200,0,8200)",
            [],
        )?;
        crate::stats::rebuild_all_stats(&tx)?;
        tx.commit()?;
        Ok(db)
    }

    #[test]
    fn tags_tree_pagination_and_filters() -> Result<()> {
        let db = setup_browse_db()?;
        let mut q = Query::new();
        q.insert("limit".into(), "2".into());
        q.insert("offset".into(), "0".into());
        let page1 = tags_from_db(&db, &q, None)?;
        assert_eq!(page1["total"], 4);
        assert_eq!(page1["totalTags"], 4);
        assert_eq!(page1["hasMore"], true);
        assert_eq!(page1["items"].as_array().unwrap().len(), 2);
        let tree = page1["tree"].as_array().unwrap();
        assert_eq!(tree.len(), 3);
        assert_eq!(tree[0]["id"], "人物属性");
        assert_eq!(tree[1]["id"], "场景与物品");
        assert_eq!(tree[2]["id"], "外貌与神态");

        let mut q_cat = Query::new();
        q_cat.insert("category".into(), "外貌与神态".into());
        q_cat.insert("subcategory".into(), "发型".into());
        let hair = tags_from_db(&db, &q_cat, None)?;
        assert_eq!(hair["total"], 1);
        assert_eq!(hair["items"][0]["id"], "long_hair");
        assert_eq!(hair["items"][0]["category"], "外貌与神态");
        assert_eq!(hair["items"][0]["subcategory"], "发型");

        let mut q_multi = Query::new();
        q_multi.insert("category".into(), "外貌与神态".into());
        q_multi.insert("subcategory".into(), "发型,情绪表情".into());
        let multi = tags_from_db(&db, &q_multi, None)?;
        assert_eq!(multi["total"], 2);
        let multi_ids: Vec<&str> = multi["items"].as_array().unwrap().iter().map(|v| v["id"].as_str().unwrap()).collect();
        assert!(multi_ids.contains(&"long_hair"));
        assert!(multi_ids.contains(&"smile"));

        let mut q_book = Query::new();
        q_book.insert("bookmarked".into(), "true".into());
        let books = tags_from_db(&db, &q_book, None)?;
        assert_eq!(books["total"], 1);
        assert_eq!(books["items"][0]["id"], "1girl");

        // Scoped co-occurring tags: narrowing by include=long_hair drops indoor (0 matches)
        // and updates counts accurately to the narrowed subset (1girl=2, long_hair=2, smile=1).
        let q_scoped = Query::from([("include".into(), "long_hair".into())]);
        let scoped = tags_from_db(&db, &q_scoped, None)?;
        assert_eq!(scoped["scoped"], true);
        let scoped_items = scoped["items"].as_array().unwrap();
        let count_of = |id: &str| {
            scoped_items
                .iter()
                .find(|v| v["id"] == id)
                .and_then(|v| v["count"].as_i64())
                .unwrap_or(0)
        };
        assert_eq!(count_of("1girl"), 2);
        assert_eq!(count_of("long_hair"), 2);
        assert_eq!(count_of("smile"), 1);
        assert_eq!(count_of("indoor"), 0);

        // Favorites-scoped tags only reflect favorited photos.
        db.execute("update photos set favorite=1 where id=3", [])?;
        let q_fav = Query::from([("favorites".into(), "true".into())]);
        let fav_tags = tags_from_db(&db, &q_fav, None)?;
        let fav_items = fav_tags["items"].as_array().unwrap();
        assert_eq!(fav_items.len(), 2);
        assert!(fav_items.iter().any(|v| v["id"] == "indoor" && v["count"] == 1));
        assert!(!fav_items.iter().any(|v| v["id"] == "smile"));
        Ok(())
    }

    #[test]
    fn tag_search_keeps_literal_aliases_and_inactive_bookmarks() -> Result<()> {
        let db = setup_browse_db()?;
        db.execute_batch(
            "insert into tags(tid,id,name,aliases,bookmark,version,hidden) values
             (5,'unused','空标签','ÄBC İ %_''X',20,4,0),(6,'hidden','空标签','ÄBC',30,3,1);
             insert into folders(id,source,rel) values(2,1,'empty');",
        )?;
        for needle in ["空标签", "äbc", "i", "İ", "%_'x"] {
            let mut q = Query::from([("q".into(), needle.into())]);
            for folder in ["", "2"] {
                q.insert("folder".into(), folder.into());
                let page = tags_from_db(&db, &q, None)?;
                let items = page["items"].as_array().unwrap();
                assert!(!items.iter().any(|v| v["id"] == "hidden"));
                let item = items.iter().find(|v| v["id"] == "unused").unwrap();
                assert_eq!(item["count"], 0);
                assert_eq!(item["version"], 4);
                assert_eq!(item["bookmarked"], true);
            }
        }
        Ok(())
    }

    #[test]
    fn short_search_returns_each_tag_once_in_the_correct_slice() -> Result<()> {
        let db = setup_browse_db()?;
        db.execute_batch(
            "update tags set aliases='same same';
             insert into tags(tid,id,name,aliases) values(5,'zero','同名','same'),(6,'extra','同名','same');",
        )?;
        for sort in ["name", "count"] {
            let mut q = Query::from([("q".into(), "sa".into()), ("sort".into(), sort.into())]);
            let all = tags_from_db(&db, &q, None)?;
            let items = all["items"].as_array().unwrap();
            assert_eq!(items.len(), 6);
            q.insert("limit".into(), "2".into());
            for offset in 0..=items.len() {
                q.insert("offset".into(), offset.to_string());
                let page = tags_from_db(&db, &q, None)?;
                assert_eq!(page["items"].as_array().unwrap(), &items[offset..(offset + 2).min(items.len())]);
            }
        }
        Ok(())
    }

    #[test]
    fn indexed_filename_counts_respect_visibility_and_tag_matches() -> Result<()> {
        let db = setup_browse_db()?;
        let mut q = Query::from([("q".into(), ".jpg".into())]);
        assert_eq!(photo_count(&db, &q)?["count"], 3);
        db.execute_batch("update photos set archived=1 where id=1;
                          update photos set missing=1 where id=2;
                          update photos set recycled=9 where id=3;")?;
        assert_eq!(photo_count(&db, &q)?["count"], 0);
        q.insert("trash".into(), "true".into());
        assert_eq!(photo_count(&db, &q)?["count"], 1);
        db.execute_batch("update photos set archived=0,missing=0,recycled=0;
                          update photos set name='other' where id=2;
                          update tags set aliases='.jpg' where tid=2;")?;
        q.remove("trash");
        assert_eq!(photo_count(&db, &q)?["count"], 3);
        q.insert("exclude".into(), "indoor".into());
        assert_eq!(photo_count(&db, &q)?["count"], 2);
        // nameOnly=true must strictly match photo filename and ignore tag alias hits.
        let q_name = Query::from([("q".into(), ".jpg".into()), ("nameOnly".into(), "true".into())]);
        assert_eq!(photo_count(&db, &q_name)?["count"], 2);
        Ok(())
    }

    #[test]
    fn text_index_backfills_legacy_tags_and_preserves_literal_matches() -> Result<()> {
        let mut db = setup_browse_db()?;
        db.execute_batch(
            "drop trigger tags_text_ai; drop trigger tags_text_ad; drop trigger tags_text_au;
            drop table tags_text_fts; pragma user_version=3;",
        )?;
        db.execute("update tags set aliases=? where tid=1", ["Ref %_\" ÄBC"])?;
        migrate_if_needed(&mut db)?;
        let matches = |db: &Connection, needle: &str| -> Result<Vec<i64>> {
            let q = Query::from([("q".into(), needle.into())]);
            Ok(ScopeSpec::from_query(db, None, &q)?.matched_tags.into_iter().map(|(tid, _)| tid).collect())
        };
        assert_eq!(matches(&db, "REF")?, [1]);
        assert_eq!(matches(&db, "%_\"")?, [1]);
        assert_eq!(matches(&db, "Äbc")?, [1]);
        assert!(matches(&db, "äbc")?.is_empty());
        let tx = db.transaction()?;
        tx.execute("update tags set aliases='replaced' where tid=1", [])?;
        assert!(matches(&tx, "REF")?.is_empty());
        assert_eq!(matches(&tx, "place")?, [1]);
        tx.rollback()?;
        assert_eq!(matches(&db, "REF")?, [1]);
        assert!(matches(&db, "place")?.is_empty());
        Ok(())
    }

    #[test]
    fn subtree_and_filename_pages_keep_keysets_across_ties_and_id_gaps() -> Result<()> {
        let db = setup_browse_db()?;
        db.execute_batch(
            "insert into folders(id,source,rel) values(2,1,'sub/leaf'),(3,1,'sub-other');
            update photos set imported=7;
            insert into photos(id,folder,path,name,width,height,bytes,format,mtime,imported)
            values(100000,2,'new.jpg','new.jpg',100,100,10,'jpg',1,7);
            update photos set archived=1 where id=2;
            update photos set folder=3 where id=3;",
        )?;
        for (params, expected) in [
            (("folder", "1"), vec!["100000", "1"]),
            (("q", ".jpg"), vec!["100000", "3", "1"]),
        ] {
            let q = Query::from([(params.0.into(), params.1.into())]);
            let spec = ScopeSpec::from_query(&db, None, &q)?;
            let mut cursor = Value::Null;
            for (i, id) in expected.iter().enumerate() {
                let (page, next) = query_ordered_photos(&db, &spec, false, 1, &cursor, i > 0, "q", 1)?;
                assert_eq!(page[0]["id"], *id);
                assert_eq!(page.len() > 1, i + 1 < expected.len());
                cursor = next;
            }
        }
        Ok(())
    }

    #[test]
    fn common_filename_hash_pages_match_full_order_after_filtering() -> Result<()> {
        let db = setup_browse_db()?;
        db.execute_batch(
            "with recursive ids(i) as (select 4 union all select i+1 from ids where i<6000)
             insert into photos(id,folder,path,name,width,height,bytes,format,mtime,imported,missing)
             select i,1,'path'||i,case when i%8=0 then 'file.png' else 'file.JPG' end,
                    1,1,1,'test',0,0,i%13=0 from ids where i%10<>0;",
        )?;
        let q = Query::from([("q".into(), ".jpg".into())]);
        let spec = ScopeSpec::from_query(&db, None, &q)?;
        let seed = seed_to_u64("names");
        let mut expected = db
            .prepare("select id from photos where missing=0 and instr(lower(name),'.jpg')>0")?
            .query_map([], |r| r.get::<_, i64>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        expected.sort_unstable_by_key(|&id| (splitmix64(id as u64 ^ seed), id));
        let mut after = None;
        for chunk in expected.chunks(96).take(3) {
            let ranks = common_name_ranks(&db, &spec, seed, after, 194)?;
            let (page, cursor) = hash_page(&db, &spec, &ranks, 96, "q", "names", 6000)?;
            assert_eq!(page.len(), 97);
            for (item, &id) in page.iter().zip(chunk) {
                assert_eq!(item["id"], id.to_string());
            }
            let last = *chunk.last().unwrap();
            let rank = splitmix64(last as u64 ^ seed);
            assert_eq!(cursor["rank"], rank.to_string());
            after = Some((rank, last));
        }
        Ok(())
    }

    #[test]
    fn photo_count_intersection_and_exclusion() -> Result<()> {
        let db = setup_browse_db()?;
        let empty = photo_count_from_db(&db, &Query::new())?;
        assert_eq!(empty["count"], 3);
        assert_eq!(empty["exact"], true);

        let mut q1 = Query::new();
        q1.insert("include".into(), "1girl,long_hair".into());
        let c1 = photo_count_from_db(&db, &q1)?;
        assert_eq!(c1["count"], 2);
        assert_eq!(c1["exact"], true);

        q1.insert("exclude".into(), "smile".into());
        let c2 = photo_count_from_db(&db, &q1)?;
        assert_eq!(c2["count"], 1);

        let mut q_empty = Query::new();
        q_empty.insert("include".into(), "long_hair,indoor".into());
        let c3 = photo_count_from_db(&db, &q_empty)?;
        assert_eq!(c3["count"], 0);
        assert_eq!(popular_pair_count(&db,1,2)?,Some(2));
        db.execute("update photos set recycled=1 where id=2",[])?;
        assert_eq!(popular_pair_count(&db,1,2)?,Some(1));
        db.execute("update photos set missing=1 where id=1",[])?;
        assert_eq!(popular_pair_count(&db,2,1)?,Some(0));
        Ok(())
    }

    #[test]
    fn folder_summary_deduplicates_branches_and_invalidates_on_edit() -> Result<()> {
        let db = setup_browse_db()?;
        let folder = crate::folder_summary::Summary::scope(&db, &[1])?;
        let (category, _) = db.query_row("select cat,sub from categories where tid=1", [], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        assert_eq!(folder.tags[&1].count, 3);
        assert_eq!(folder.categories[&category][""].count, 3);
        db.execute("insert into folder_tag_summaries values(1,'test',?)", [folder.to_blob()])?;
        db.execute("insert into folder_tag_parts values(1,0,?)", [folder.to_blob()])?;
        db.execute("insert into folder_tag_parts values(1,1,?)", [crate::folder_summary::Summary::default().to_blob()])?;
        assert_eq!(crate::folder_summary::Summary::scope(&db, &[1])?.tags[&2].count, 2);
        db.execute("update assignments set manual=-1,weight_q=null where photo=1 and tid=2", [])?;
        assert_eq!(db.query_row("select count(*) from folder_tag_summaries", [], |r| r.get::<_, i64>(0))?, 0);
        assert_eq!(db.query_row("select block from folder_tag_parts", [], |r| r.get::<_, i64>(0))?, 1);
        let summary = crate::folder_summary::Summary::scope(&db, &[1])?;
        assert_eq!(summary.tags[&2].count, 1);
        assert_eq!(summary.tags[&2].cover.unwrap().2, 2);
        assert_eq!(summary.tags[&1].count, 3);
        Ok(())
    }

    #[test]
    fn reader_anchor_preserves_manual_weights_and_single_item_limits() -> Result<()> {
        let db = setup_browse_db()?;
        db.execute("update assignments set weight_q=10001,manual=1 where tid=1 and photo in (1,2)", [])?;
        let mut query = Query::from([("include".into(), "1girl".into()), ("anchor".into(), "2".into())]);
        let scope = ScopeSpec::from_query(&db, None, &query)?;
        let rev = revision(&db)?;
        let page = reader_anchor::page(&db, &scope, &query, 1, "scope", rev)?;
        assert_eq!(page["items"].as_array().unwrap().len(), 1);
        let cursor: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(page["nextCursor"].as_str().unwrap())?)?;
        assert_eq!(cursor["wq"], 10001);
        assert_eq!(query_ordered_photos(&db, &scope, true, 1, &cursor, true, "scope", rev)?.0[0]["id"], "1");
        query.remove("anchor");
        query.insert("previous".into(), "1".into());
        query.insert("atRevision".into(), rev.to_string());
        let before = reader_anchor::page(&db, &scope, &query, 1, "scope", rev)?;
        assert_eq!(before["items"][0]["id"], "2");
        assert_eq!(before["hasPrevious"], false);
        assert!(reader_anchor::page(&db, &scope, &query, 1, "scope", rev + 1).is_err());
        Ok(())
    }

    #[test]
    fn fit_score_bands_keep_ties_and_pagination_exact() -> Result<()> {
        let db = setup_browse_db()?;
        let mut query = Query::new();
        query.insert("include".into(), "1girl,long_hair".into());
        let mut spec = ScopeSpec::from_query(&db, None, &query)?;
        for (_, count) in &mut spec.include {
            *count = 20_000;
        }
        let (first, cursor) = query_ordered_photos(&db, &spec, true, 1, &Value::Null, false, "scope", 1)?;
        assert_eq!(first[0]["id"], "2");
        let second = query_ordered_photos(&db, &spec, true, 1, &cursor, true, "scope", 1)?.0;
        assert_eq!(second[0]["id"], "1");
        let (band, _) = ordered_page_at_floor(&db, &spec, true, 1, &Value::Null, false, "scope", 1, 8600)?;
        assert_eq!(band.len(), 1);
        assert_eq!(band[0]["id"], "2");
        Ok(())
    }

    #[test]
    fn multi_tag_random_adaptive_feistel_and_sparse_fallback() -> Result<()> {
        let dir = std::env::temp_dir().join(format!(
            "imtage_multi_feistel_{}",
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_nanos()
        ));
        let lock = Host::lock_data_dir(&dir)?;
        let host = Host::open_with_lock(
            lock,
            dir.clone(),
            dir.join("worker.exe"),
            dir.join("model"),
            dir.join("runtime"),
            crate::store::TagBackend::DirectMl,
            0,
            0,
        )?;
        let db = host.db()?;
        db.execute("insert into sources(id,path,label,auto_tag,auto_vector) values(1,'/lib','Lib',1,0)", [])?;
        db.execute("insert into folders(id,source,rel) values(1,1,'')", [])?;
        db.execute("insert into tags(tid,id,name) values(1,'tag_a','A'),(2,'tag_b','B'),(3,'tag_c','C')", [])?;
        for id in 1..=600_i64 {
            db.execute(
                "insert into photos(id,folder,path,name,width,height,bytes,format,mtime,imported,thumb_version)
                 values(?,1,?,?,100,100,1000,'jpeg',1,?,1)",
                rusqlite::params![id, format!("/lib/p{id}.jpg"), format!("p{id}.jpg"), id],
            )?;
            if id <= 400 {
                db.execute("insert into assignments(photo,tid,score_q,manual,weight_q) values(?,1,9000,0,9000)", [id])?;
            }
            if id <= 350 {
                db.execute("insert into assignments(photo,tid,score_q,manual,weight_q) values(?,2,9000,0,9000)", [id])?;
            }
            if id <= 4 || id > 400 {
                db.execute("insert into assignments(photo,tid,score_q,manual,weight_q) values(?,3,9000,0,9000)", [id])?;
            }
        }
        db.execute("insert into tag_stats(tid,photo_count) values(1,400),(2,350),(3,204)", [])?;

        let q_dense = Query::from([("include".into(), "tag_a,tag_b".into())]);
        let spec_dense = ScopeSpec::from_query(&db, Some(&host), &q_dense)?;
        let mut seen = std::collections::HashSet::new();
        let mut cursor = Value::Null;
        let mut has_cursor = false;
        let mut first_mode = String::new();
        loop {
            let (rows, next_cur) = query_random_photos(&db, &host, 1, &spec_dense, 64, &cursor, has_cursor, "dense", "seed123")?;
            if !has_cursor && !next_cur.is_null() {
                first_mode = next_cur["mode"].as_str().unwrap_or("").to_owned();
            }
            let take = rows.len().min(64);
            for item in &rows[..take] {
                let id: i64 = item["id"].as_str().unwrap().parse()?;
                assert!(id <= 350, "dense item {id} must match both tag_a & tag_b");
                assert!(seen.insert(id), "duplicate id {id}");
            }
            if rows.len() <= 64 { break; }
            cursor = next_cur;
            has_cursor = true;
        }
        assert_eq!(first_mode, "feistel");
        assert_eq!(seen.len(), 350);

        let q_sparse = Query::from([("include".into(), "tag_a,tag_c".into())]);
        let spec_sparse = ScopeSpec::from_query(&db, Some(&host), &q_sparse)?;
        let (sparse_rows, sparse_cur) = query_random_photos(&db, &host, 1, &spec_sparse, 64, &Value::Null, false, "sparse", "seed123")?;
        assert!(sparse_cur.is_null());
        let sparse_ids: std::collections::HashSet<i64> = sparse_rows.iter().map(|r| r["id"].as_str().unwrap().parse().unwrap()).collect();
        assert_eq!(sparse_ids, std::collections::HashSet::from([1, 2, 3, 4]));

        drop(db);
        drop(host);
        let _ = std::fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn taste_profile_and_pixiv_sync_hooks_work() -> Result<()> {
        let dir = std::env::temp_dir().join(format!(
            "imtage_taste_pixiv_{}",
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_nanos()
        ));
        let ol_root = dir.join("imTageOL");
        std::fs::create_dir_all(ol_root.join(".imtage"))?;
        std::fs::create_dir_all(ol_root.join("pixiv"))?;
        let ol_root_canon = ol_root.canonicalize()?;

        let lock = Host::lock_data_dir(&dir)?;
        let host = Host::open_with_lock(
            lock,
            dir.clone(),
            dir.join("worker.exe"),
            dir.join("model"),
            dir.join("runtime"),
            crate::store::TagBackend::DirectMl,
            0,
            0,
        )?;
        {
            let db = host.db()?;
            db.execute(
                "insert into sources(id,path,label,auto_tag,auto_vector) values(1,?,'imTageOL',0,0)",
                [ol_root_canon.to_str().unwrap()],
            )?;
            db.execute("insert into folders(id,source,rel) values(1,1,'pixiv')", [])?;
            db.execute("insert into folder_stats(folder,active_count) values(1,100)", [])?;
            db.execute(
                "insert into tags(tid,id,name,bookmark) values(1,'cyberpunk','赛博朋克',10),(2,'1girl','1女孩',0),(3,'blue archive','碧蓝档案',0)",
                [],
            )?;
            db.execute(
                "insert into photos(id,folder,path,name,width,height,bytes,format,mtime,imported,favorite,version)
                 values(10,1,'/ol/10.jpg','10.jpg',100,100,1000,'jpeg',1,10,1,1),
                       (11,1,'/ol/11.jpg','11.jpg',100,100,1000,'jpeg',1,11,0,1)",
                [],
            )?;
            db.execute(
                "insert into assignments(photo,tid,score_q,manual,weight_q)
                 values(10,3,9500,0,9500),(10,2,9000,0,9000),(11,2,9000,0,9000)",
                [],
            )?;
            db.execute(
                "insert into tag_stats(tid,photo_count) values(1,5),(2,95),(3,8)",
                [],
            )?;
            db.execute(
                "insert into artworks(id,source,site,remote,total,title,author,tags,last,heart,dirty)
                 values(100,1,'pixiv','123456',1,'T','A','[]',0,0,0)",
                [],
            )?;
            db.execute(
                "insert into art_pages(photo,work,page,sha,fav,hidden) values(11,100,0,'abc',0,0)",
                [],
            )?;
        }

        // 1. Taste profile promotes bookmarked & favorite-lifted tags over ultra-common tags.
        let taste = taste_profile(&host)?;
        let tags = taste["tags"].as_array().unwrap();
        let weight_of = |id: &str| {
            tags.iter()
                .find(|t| t["id"] == id)
                .and_then(|t| t["weight"].as_f64())
                .unwrap_or(0.0)
        };
        assert!(weight_of("cyberpunk") > 4.0);
        assert!(weight_of("blue archive") > weight_of("1girl"));

        // 2. actions::apply on a local Pixiv artwork emits pixivSync.
        let act = crate::actions::apply(
            &host,
            "local",
            true,
            "k1",
            &json!({"action": "favorite", "ids": ["11"], "value": true, "versions": {"11": 1}}),
        )?;
        assert_eq!(act["pixivSync"], json!([{"remote": "123456", "value": true}]));

        // 3. pixiv_sync_state reports favorite=true and savedPages=[0].
        let state = crate::artworks::api(&host, &json!({"op": "pixiv_sync_state"}))?;
        assert_eq!(state["items"][0]["remote"], "123456");
        assert_eq!(state["items"][0]["favorite"], true);
        assert_eq!(state["items"][0]["savedPages"], json!([0]));

        // 4. sync_favorite toggles local Pixiv favorite off without touching disk files.
        let synced = crate::artworks::api(
            &host,
            &json!({"op": "sync_favorite", "site": "pixiv", "remote": "123456", "value": false}),
        )?;
        assert_eq!(synced["ok"], true);
        assert_eq!(synced["changed"], true);
        let state2 = crate::artworks::api(&host, &json!({"op": "pixiv_sync_state"}))?;
        assert_eq!(state2["items"][0]["favorite"], false);

        drop(host);
        let _ = std::fs::remove_dir_all(&dir);
        Ok(())
    }
}
