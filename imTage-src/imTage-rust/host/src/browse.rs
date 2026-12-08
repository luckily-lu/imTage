use crate::stats::{q_to_score, score_to_q};
use crate::store::*;
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rusqlite::{Connection, OptionalExtension, Row, params_from_iter, types::Value as Sql};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::cmp::Reverse;
use std::collections::{BTreeMap, BinaryHeap, HashMap};
use std::sync::{Arc, Mutex, OnceLock};

pub type Query = BTreeMap<String, String>;

fn field<'a>(q: &'a Query, k: &str) -> &'a str {
    q.get(k).map(String::as_str).unwrap_or_default()
}

const PHOTO_COLS: &str = "p.id,p.name,f.rel,s.label,p.folder,p.width,p.height,p.bytes,p.format,p.favorite,p.recycled,p.version,p.imported,p.thumb_version";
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
        "score": score,
    }))
}

fn photo(r: &Row<'_>) -> rusqlite::Result<Value> {
    let score: Option<f64> = r.get(14)?;
    photo_row(r, score)
}

pub fn detail(host: &Host, id: i64) -> Result<Value> {
    let db = host.read_db()?;
    let mut item = db
        .query_row(
            &format!(
                "select {PHOTO_COLS},null from photos p {FOLDER_JOINS} where p.id=? and p.archived=0 and p.missing=0"
            ),
            [id],
            photo,
        )
        .optional()?
        .context("PHOTO_NOT_FOUND")?;
    let tags = db
        .prepare(
            "select t.tid,t.id,t.name,a.manual,a.score_q,t.bookmark,t.version
             from assignments a join tags t on t.tid=a.tid
             where a.photo=? and a.weight_q is not null and t.hidden=0
             order by a.manual desc,t.bookmark>0 desc,a.weight_q desc,t.name,t.id",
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
    item["tags"] = json!(tag_items);
    item["categoryOrder"] = json!(host.taxonomy.category_order);
    Ok(item)
}

fn resolve_folder_ids(db: &Connection, folder_str: &str) -> Result<Option<Vec<i64>>> {
    if folder_str.is_empty() {
        return Ok(None);
    }
    let fid = folder_str.parse::<i64>().context("无效文件夹")?;
    let mut stmt = db.prepare_cached(
        "select f2.id
         from folders chosen
         join folders f2 on f2.source=chosen.source
         where chosen.id=?
           and (f2.id=chosen.id or chosen.rel='' or substr(f2.rel,1,length(chosen.rel)+1)=chosen.rel||'/')",
    )?;
    let ids = stmt
        .query_map([fid], |r| r.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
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
    (0..n).map(|_| "?").collect::<Vec<_>>().join(",")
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
    let mut copy = q.clone();
    for k in ["cursor", "limit", "seed", "anchor", "previous", "atRevision"] {
        copy.remove(k);
    }
    digest(&serde_json::to_string(&copy).unwrap())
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
    trash: bool,
    favorites: bool,
    folder_ids: Option<Vec<i64>>,
    include: Vec<(i64, i64)>, // sorted by ascending photo_count: (tid, count)
    include_empty: bool,
    exclude_tids: Vec<i64>,
    search: String,
    matched_tags: Vec<(i64, i64)>,
}

impl ScopeSpec {
    fn from_query(db: &Connection, q: &Query) -> Result<Self> {
        let include_names = tag_values(q, "include");
        let exclude_names = tag_values(q, "exclude");
        ensure!(include_names.len() + exclude_names.len() <= 100, "筛选项过多");

        let folder_ids = resolve_folder_ids(db, field(q, "folder"))?;
        let mut include = Vec::with_capacity(include_names.len());
        let mut include_empty = folder_ids.as_ref().is_some_and(Vec::is_empty);

        if !include_empty {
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
        let matched_tags = if !include_empty && !search.is_empty() {
            let term = fts5_trigram_query(&search);
            let from = if term.is_some() {
                "tags_text_fts(?2) as hits cross join tags t on t.tid=hits.rowid"
            } else {
                "tags t"
            };
            let sql = format!("select t.tid, ts.photo_count
                 from {from} join tag_stats ts on ts.tid=t.tid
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
        conds.push("p.archived=0".into());
        conds.push("p.missing=0".into());
        conds.push(if self.trash {
            "p.recycled>0".into()
        } else {
            "p.recycled=0".into()
        });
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
        if self.search.is_empty() || self.matched_tags.len() > 200
            || self.matched_tags.iter().map(|(_, count)| count).sum::<i64>() > 100_000 {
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
            sql.push_str(&format!(" union select photo as id from assignments where weight_q is not null and tid in ({})", holes(self.matched_tags.len())));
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
                let mut sub = Vec::new();
                for &(tid, _) in &self.matched_tags {
                    sub.push("?");
                    args.push(Sql::Integer(tid));
                }
                parts.push(format!(
                    "exists(select 1 from assignments st where st.photo=p.id and st.weight_q is not null and st.tid in ({}))",
                    sub.join(",")
                ));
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

    fn matching_ids(&self, db: &Connection, random: bool) -> Result<(String, Vec<Sql>)> {
        let mut args = Vec::new();
        let mut conds = Vec::new();
        let mut prefix = String::new();
        let from = if let Some((&(tid, _), rest)) = self.include.split_first() {
            conds.push("a0.tid=? and a0.weight_q is not null".into());
            args.push(Sql::Integer(tid));
            require_tags(rest, &mut conds, &mut args);
            "assignments a0 join photos p on p.id=a0.photo"
        } else if let Some(candidates) = self.indexed_search_candidates(db, &mut args)? {
            prefix = format!("with cand as materialized ({candidates}) ");
            "cand cross join photos p on p.id=cand.id"
        } else {
            "photos p"
        };
        // Random search historically compares literal filenames with SQLite lower().
        // The trigram tokenizer also folds some non-ASCII letters, so verify its hits.
        if prefix.is_empty() || random {
            self.append_photo_predicates(&mut conds, &mut args);
        } else {
            self.append_base_predicates(&mut conds, &mut args);
        }
        Ok((
            format!(
                "{prefix}select p.id from {from} where {}",
                conds.join(" and ")
            ),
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
    let sum = format!("select coalesce(sum({column}),0) from folder_stats");
    let Some(folders) = folders else {
        return Ok(db.prepare_cached(&sum)?.query_row([], |row| row.get(0))?);
    };
    let mut total = 0;
    for chunk in folders.chunks(500) {
        let sql = format!("{sum} where folder in ({})", holes(chunk.len()));
        total += db
            .prepare_cached(&sql)?
            .query_row(params_from_iter(chunk), |row| row.get::<_, i64>(0))?;
    }
    Ok(total)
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
        let weight: Option<i64> = row.get(14)?;
        selected.push(photo_row(row, weight.map(q_to_score))?);
        if selected.len() == limit {
            last = json!({"scope":sig,"revision":rev,"time":row.get::<_, i64>(15)?,
                "id":row.get::<_, i64>(0)?,"fit":0.0});
            if weighted_cursor {
                let weight = row.get::<_, i64>(14)?;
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
    if by_fit && spec.include.len() > 1 && spec.folder_ids.is_none()
        && spec.search.is_empty() && !spec.favorites && !spec.trash && spec.exclude_tids.is_empty() {
        let (tid, count) = spec.include[0];
        let mut threshold = db.prepare_cached(
            "select weight_q from assignments where tid=? and weight_q is not null
             order by weight_q desc, photo desc limit 1 offset ?")?;
        let mut previous = None;
        while sample < count {
            let floor = threshold.query_row([tid, sample], |r| r.get::<_, i64>(0)).optional()?;
            let Some(floor) = floor.filter(|&v| v > 0) else { break };
            if previous != Some(floor) {
                // Every omitted intersection has a minimum score below this band.
                let page = ordered_page_at_floor(db, spec, by_fit, limit, cursor, has_cursor, sig, rev, floor)?;
                if page.0.len() > limit { return Ok(page); }
                previous = Some(floor);
            }
            sample = sample.saturating_mul(8);
        }
    }
    ordered_page_at_floor(db, spec, by_fit, limit, cursor, has_cursor, sig, rev, 0)
}

fn ordered_page_at_floor(
    db: &Connection, spec: &ScopeSpec, by_fit: bool, limit: usize, cursor: &Value,
    has_cursor: bool, sig: &str, rev: i64, floor: i64,
) -> Result<(Vec<Value>, Value)> {
    let time_col = if spec.trash {
        "p.recycled"
    } else {
        "p.imported"
    };
    let cursor_weight = || {
        cursor["wq"]
            .as_i64()
            .unwrap_or_else(|| score_to_q(cursor["fit"].as_f64().unwrap_or(0.0)))
    };
    let mut args = Vec::new();

    // This index orders equal weights by photo ID, including on subsequent pages.
    if by_fit && spec.include.len() == 1 && !spec.trash && spec.search.is_empty() && !spec.favorites
        && spec.folder_ids.is_none() && spec.exclude_tids.is_empty()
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

    // A common filename fragment can match the whole library. Intersect the FTS
    // postings with a bounded prefix of the actual sort order before sorting all hits.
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
                where archived=0 and recycled=0 and missing=0 {keyset} order by imported desc,id desc limit ?),
            bounds as (select min(id) lo,max(id) hi from recent),
            hits(id) as materialized (select ft.rowid from bounds b cross join photos_name_fts(?) ft
                where b.hi-b.lo<8192 and ft.rowid between b.lo and b.hi)
            select {PHOTO_COLS},null,p.imported from hits join recent using(id)
            cross join photos p on p.id=hits.id {FOLDER_JOINS} order by p.imported desc,p.id desc limit ?");
        let page = ordered_rows(db, &sql, probe, limit, sig, rev, false)?;
        if page.0.len() > limit {
            return Ok(page);
        }
    }

    // SQLite can merge these individually ordered index ranges and stop after one page.
    // Bound the compound statement when a source contains many nested folders.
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
                where folder=? and archived=0 and missing=0 and recycled=0 {keyset}"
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
    let mut from = "photos p".to_owned();
    let mut score = "null".to_owned();
    let drive_from_tags = spec
        .include
        .first()
        .is_some_and(|&(_, count)| by_fit || count < 200_000);
    if drive_from_tags {
        score = spec.fit_expr("a0", &mut args);
        from =
            "assignments a0 indexed by assignments_active_fit cross join photos p on p.id=a0.photo"
                .into();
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
        let index = if spec.trash {
            "by_active_trash"
        } else if spec.favorites {
            "by_active_fav"
        } else if spec.folder_ids.as_ref().is_some_and(|ids| ids.len() == 1) {
            "by_active_folder_import"
        } else {
            "by_active_import"
        };
        from = format!("photos p indexed by {index}");
        spec.append_base_predicates(&mut conds, &mut args);
    } else if let Some(candidates) = spec.indexed_search_candidates(db, &mut args)? {
        prefix = format!("with cand as materialized ({candidates}) ");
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
    // The caller has a small list of rowids. Force primary-key probes even on unanalyzed libraries.
    let sql = format!(
        "select {PHOTO_COLS}, {fit_expr} from photos p not indexed {FOLDER_JOINS} where {}",
        conds.join(" and ")
    );
    let mut stmt = db.prepare_cached(&sql)?;
    let mut rows = stmt.query(params_from_iter(args))?;
    let mut map = HashMap::with_capacity(ids.len());
    while let Some(r) = rows.next()? {
        let id: i64 = r.get(0)?;
        let wq: Option<i64> = r.get(14)?;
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
    if spec.trash || spec.favorites || spec.folder_ids.is_some() || !spec.include.is_empty()
        || !spec.exclude_tids.is_empty() || !spec.matched_tags.is_empty()
    {
        return Ok(Vec::new());
    }
    let Some(term) = fts5_trigram_query(&spec.search) else {
        return Ok(Vec::new());
    };
    let common: bool = db.prepare_cached(
        "select exists(select 1 from photos_name_fts(?) limit 1 offset 4095)",
    )?.query_row([term], |r| r.get(0))?;
    if !common {
        return Ok(Vec::new());
    }
    let (first, last): (i64, i64) = db.query_row(
        "select (select min(id) from photos), (select max(id) from photos)",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if last.saturating_sub(first) > 2_000_000 {
        return Ok(Vec::new());
    }
    // Rank the whole ID interval in memory. Missing IDs and nonmatching photos can
    // only remove entries, so a full page among the smallest keys is already exact.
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
        db.query_row("select coalesce(max(id), 0) from photos", [], |r| r.get(0))?
    };
    if max_id <= 0 {
        return Ok((Vec::new(), Value::Null));
    }

    // Decide Feistel vs Narrow Hash strictly from scope on page 1, and honor cursor["mode"] afterwards.
    // For dense multi-tag intersections (rarest tag >= 10% of library), run a 1-batch (256-ID) Feistel probe first:
    // if hit rate >= ~4% (or domain exhausted), stay in fast Feistel mode; otherwise fall back to exact narrow hash.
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
        let domain: u64 = if half_bits == 32 {
            u64::MAX
        } else {
            1u64 << (2 * half_bits)
        };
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

    let cache_key = serde_json::to_string(&(rev, sig, seed))?;
    let cached = host.random_ranks.lock().unwrap().as_ref()
        .filter(|(key, _)| key == &cache_key).map(|(_, ranks)| ranks.clone());
    let ranks = if let Some(ranks) = cached { ranks } else {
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
            if cacheable || cursor_key.is_none_or(|cursor| key > cursor) { ranked.push(key); }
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
        let ranks = std::sync::Arc::new(ranked);
        if cacheable { *host.random_ranks.lock().unwrap() = Some((cache_key, ranks.clone())); }
        ranks
    };
    let start = cursor_key.map_or(0, |cursor| ranks.partition_point(|key| *key <= cursor));
    hash_page(db, spec, &ranks[start..ranks.len().min(start + limit + 1)], limit, sig, seed, max_id)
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
        ensure!(
            raw.is_empty() || cursor["revision"] == rev,
            "CURSOR_EXPIRED"
        );
    }

    let spec = ScopeSpec::from_query(&db, q)?;
    if !random && field(q, "cursor").is_empty()
        && (!field(q, "anchor").is_empty() || !field(q, "previous").is_empty())
    {
        return reader_anchor::page(&db, &spec, q, limit, &sig, rev);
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
        let by_fit =
            !spec.include.is_empty() && !matches!(field(q, "sort"), "latest" | "recycled");
        query_ordered_photos(
            &db,
            &spec,
            by_fit,
            limit,
            &cursor,
            !raw.is_empty(),
            &sig,
            rev,
        )?
    };

    let next = if selected.len() > limit {
        selected.truncate(limit);
        Some(URL_SAFE_NO_PAD.encode(serde_json::to_vec(&last)?))
    } else {
        None
    };
    Ok(json!({"items": selected, "nextCursor": next, "revision": rev, "seed": seed}))
}

pub fn photo_count_from_db(db: &Connection, q: &Query) -> Result<Value> {
    let rev = revision(db)?;
    let spec = ScopeSpec::from_query(db, q)?;
    if spec.include_empty {
        return Ok(json!({ "count": 0, "exact": true, "revision": rev }));
    }
    let plain = !spec.favorites && spec.exclude_tids.is_empty() && spec.search.is_empty();
    let global = spec.folder_ids.is_none() && !spec.trash;
    let raw: i64 = if plain && spec.include.is_empty() {
        folder_total(db, spec.folder_ids.as_deref(), spec.trash)?
    } else if plain && global && spec.include.len() == 1 {
        spec.include[0].1
    } else if spec.favorites
        && global
        && spec.include.is_empty()
        && spec.exclude_tids.is_empty()
        && spec.search.is_empty()
    {
        db.query_row(
            "select count(*) from photos where archived=0 and recycled=0 and missing=0 and favorite=1",
            [],
            |r| r.get(0),
        )?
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

pub fn folders(host: &Host) -> Result<Value> {
    struct Folder {
        id: i64,
        source: i64,
        rel: String,
        root: String,
        parent: Option<usize>,
        count: i64,
        cover: Option<(i64, i64, i64)>,
    }
    let db = host.read_db()?;
    let mut stmt = db.prepare(
        "SELECT f.id, f.source, f.rel, s.label,
                coalesce(fs.active_count, 0),
                fs.cover_imported, fs.cover_photo, coalesce(cp.thumb_version, fs.cover_thumb, 0)
         FROM folders f
         JOIN sources s ON s.id=f.source
         LEFT JOIN folder_stats fs ON fs.folder=f.id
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
    let mut indices = HashMap::new();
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
    Ok(json!({"items": items, "revision": revision(&db)?}))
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
        json!({"id":id,"name":name,"count":self.count,"coverId":self.cover.map(|c| c.to_string()),
            "thumbnailVersion":if self.cover.is_some() {self.thumb} else {0},
            "bookmarked":bookmark>0,"version":version})
    }
}

fn category_rank<'a>(cat: &'a str, taxonomy: Option<&Taxonomy>) -> (usize, &'a str) {
    if let Some(tax) = taxonomy {
        if !tax.category_order.is_empty() {
            return tax.category_rank(cat);
        }
    }
    const FALLBACK_ORDER: [&str; 17] = [
        "裸露",
        "性行为",
        "性交体位",
        "调教与束缚",
        "配对与关系",
        "性癖与题材",
        "贴身与制服",
        "日常服装",
        "身体部位",
        "人物属性",
        "外貌与神态",
        "姿态与动作",
        "构图与画面",
        "场景与物品",
        "元信息",
        "角色与作品",
        "其他",
    ];
    if let Some(idx) = FALLBACK_ORDER.iter().position(|&c| c == cat) {
        return (idx, cat);
    }
    if cat == "其他" {
        return (usize::MAX, cat);
    }
    (FALLBACK_ORDER.len(), cat)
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
        grouped
            .entry(cat.as_str())
            .or_default()
            .push((sub.as_str(), meta));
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

struct CatalogTag {
    id: String,
    name: String,
    folded: [String; 3], // id, name, aliases
    bookmark: i64,
    version: i64,
    stats: CardStats,
    cats: Vec<(String, String)>,
}

impl CatalogTag {
    fn card(&self) -> Value {
        let mut card = self
            .stats
            .card(&self.id, &self.name, self.bookmark, self.version);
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

#[derive(PartialEq, Eq)]
struct TagFilter {
    category: String,
    subs: Vec<String>,
    needle: String,
    bookmarked: bool,
    by_name: bool,
}

impl TagFilter {
    fn matches(&self, tag: &CatalogTag, scoped: bool) -> bool {
        if self.bookmarked && tag.bookmark <= 0 {
            return false;
        }
        if self.needle.is_empty() {
            if tag.stats.count <= 0 && tag.bookmark <= 0 {
                return false;
            }
            // Folder bookmark views without a text search include every bookmark.
            if scoped && self.bookmarked {
                return true;
            }
        } else if !tag.folded.iter().any(|s| s.contains(&self.needle)) {
            return false;
        }
        (self.category.is_empty() && self.subs.is_empty())
            || tag.cats.iter().any(|(c, s)| {
                (self.category.is_empty() || c == &self.category)
                    && (self.subs.is_empty() || self.subs.contains(s))
            })
    }
}

pub struct TagCatalog {
    revision: i64,
    folder: Option<i64>,
    tags: Vec<CatalogTag>,
    by_count: Vec<usize>,
    by_name: OnceLock<Vec<usize>>,
    bookmarks: Vec<usize>,
    categories: BTreeMap<String, Vec<Value>>,
    header: Value,
    last_filter: Mutex<Option<(TagFilter, Arc<Vec<usize>>)>>,
}

impl TagCatalog {
    fn load(
        db: &Connection,
        revision: i64,
        folder: Option<i64>,
        fids: Option<&[i64]>,
        taxonomy: Option<&Taxonomy>,
    ) -> Result<Self> {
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
            let node = TreeNodeMeta {
                stats,
                ..Default::default()
            };
            if sub.is_empty() {
                top.insert(cat, node);
            } else {
                branches.insert((cat, sub), node);
            }
        };

        let (scoped, columns, joins) = if let Some(fids) = fids {
            let summary = crate::folder_summary::Summary::scope(db, fids)?;
            for (cat, subs) in summary.categories {
                for (sub, tally) in subs {
                    group(cat.clone(), sub, tally.into());
                }
            }
            (Some(summary.tags), "0,null,0", "")
        } else {
            let mut stmt = db.prepare(
                "select cs.cat,cs.sub,cs.photo_count,cs.cover_photo,coalesce(cp.thumb_version,0)
                from category_stats cs left join photos cp on cp.id=cs.cover_photo
                where cs.photo_count>0 order by cs.cat,cs.sub",
            )?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                group(
                    row.get(0)?,
                    row.get(1)?,
                    CardStats {
                        count: row.get(2)?,
                        cover: row.get(3)?,
                        thumb: row.get(4)?,
                    },
                );
            }
            (
                None,
                "coalesce(ts.photo_count,0),ts.cover_photo,coalesce(cp.thumb_version,0)",
                "left join tag_stats ts on ts.tid=t.tid left join photos cp on cp.id=ts.cover_photo",
            )
        };

        let mut tags: Vec<CatalogTag> = Vec::new();
        let mut bookmarks = Vec::new();
        let mut total_active = 0;
        if fids != Some(&[]) {
            let sql = format!(
                "select t.tid,t.id,t.name,t.aliases,t.bookmark,t.version,{columns},
                    coalesce(c.cat,'其他'),coalesce(c.sub,'未分类')
                from tags t {joins} left join categories c on c.tid=t.tid where t.hidden=0
                order by t.tid,c.cat,c.sub"
            );
            let mut stmt = db.prepare(&sql)?;
            let mut rows = stmt.query([])?;
            let mut last_tid = None;
            while let Some(r) = rows.next()? {
                let tid: i64 = r.get(0)?;
                if last_tid != Some(tid) {
                    let id: String = r.get(1)?;
                    let name: String = r.get(2)?;
                    let bookmark = r.get(4)?;
                    let stats = match &scoped {
                        Some(tags) => tags.get(&tid).copied().unwrap_or_default().into(),
                        None => CardStats {
                            count: r.get(6)?,
                            cover: r.get(7)?,
                            thumb: r.get(8)?,
                        },
                    };
                    if bookmark > 0 {
                        bookmarks.push(tags.len());
                    }
                    if stats.count > 0 {
                        total_active += 1;
                    }
                    tags.push(CatalogTag {
                        folded: [
                            id.to_lowercase(),
                            name.to_lowercase(),
                            r.get_ref(3)?.as_str()?.to_lowercase(),
                        ],
                        id,
                        name,
                        bookmark,
                        version: r.get(5)?,
                        stats,
                        cats: Vec::new(),
                    });
                    last_tid = Some(tid);
                }
                let tag = tags.last_mut().unwrap();
                let membership: (String, String) = (r.get(9)?, r.get(10)?);
                if tag.stats.count > 0 {
                    let parent = top
                        .entry(membership.0.clone())
                        .or_insert_with(|| TreeNodeMeta {
                            stats: if scoped.is_none() {
                                tag.stats
                            } else {
                                CardStats::default()
                            },
                            ..Default::default()
                        });
                    parent.observe(tid);
                    branches
                        .entry(membership.clone())
                        .or_insert_with(|| TreeNodeMeta {
                            stats: if scoped.is_none() {
                                parent.stats
                            } else {
                                CardStats::default()
                            },
                            ..Default::default()
                        })
                        .observe(tid);
                }
                tag.cats.push(membership);
            }
        }
        bookmarks.sort_unstable_by_key(|&i| (Reverse(tags[i].bookmark), &tags[i].id));
        let header = json!({"revision":revision,"totalTags":total_active,
            "tree":build_tree_json(&top, &branches, taxonomy),
            "bookmarks":bookmarks.iter().map(|&i| tags[i].card()).collect::<Vec<_>>()});
        let mut by_count: Vec<_> = (0..tags.len()).collect();
        by_count
            .sort_unstable_by_key(|&i| (Reverse(tags[i].stats.count), &tags[i].name, &tags[i].id));
        Ok(Self {
            revision,
            folder,
            tags,
            by_count,
            by_name: Default::default(),
            bookmarks,
            categories,
            header,
            last_filter: Default::default(),
        })
    }

    fn indices(&self, filter: TagFilter) -> Arc<Vec<usize>> {
        if let Some((_, rows)) = self
            .last_filter
            .lock()
            .unwrap()
            .as_ref()
            .filter(|(key, _)| key == &filter)
        {
            return rows.clone();
        }
        let tags = &self.tags;
        let name_key = |i: usize| {
            (
                &tags[i].folded[1],
                &tags[i].name,
                Reverse(tags[i].stats.count),
                self.folder.map(|_| &tags[i].id),
                i,
            )
        };
        let count_key = |i: usize| (Reverse(tags[i].stats.count), &tags[i].name, &tags[i].id);
        let matches = |&i: &usize| filter.matches(&tags[i], self.folder.is_some());
        let rows = if filter.bookmarked {
            let mut rows: Vec<_> = self.bookmarks.iter().copied().filter(matches).collect();
            if filter.by_name {
                rows.sort_unstable_by_key(|&i| name_key(i));
            } else {
                rows.sort_unstable_by_key(|&i| count_key(i));
            }
            rows
        } else {
            let ordered = if filter.by_name {
                self.by_name.get_or_init(|| {
                    let mut rows = self.by_count.clone();
                    rows.sort_unstable_by_key(|&i| name_key(i));
                    rows
                })
            } else {
                &self.by_count
            };
            ordered.iter().copied().filter(matches).collect()
        };
        let rows = Arc::new(rows);
        *self.last_filter.lock().unwrap() = Some((filter, rows.clone()));
        rows
    }

    fn page(&self, q: &Query) -> Value {
        let filter = TagFilter {
            category: field(q, "category").to_owned(),
            subs: tag_values(q, "subcategory"),
            needle: field(q, "q").trim().to_lowercase(),
            bookmarked: field(q, "bookmarked") == "true",
            by_name: field(q, "sort") == "name",
        };
        let categories = filter
            .subs
            .is_empty()
            .then(|| self.categories.get(&filter.category))
            .flatten();
        let rows = self.indices(filter);
        let start = field(q, "offset")
            .parse::<usize>()
            .unwrap_or(0)
            .min(rows.len());
        let limit = field(q, "limit")
            .parse::<usize>()
            .ok()
            .map_or(usize::MAX, |n| n.clamp(1, 2000));
        let end = start.saturating_add(limit).min(rows.len());
        let mut page = self.header.clone();
        page["categories"] = Value::Array(categories.cloned().unwrap_or_default());
        page["total"] = json!(rows.len());
        page["hasMore"] = json!(end < rows.len());
        page["items"] = Value::Array(
            rows[start..end]
                .iter()
                .map(|&i| self.tags[i].card())
                .collect(),
        );
        page
    }
}

pub fn tags_from_db(db: &Connection, q: &Query, host: Option<&Host>) -> Result<Value> {
    let rev = revision(db)?;
    let scope = field(q, "folder");
    let mut folders = resolve_folder_ids(db, scope)?;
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
    let page_key = if folder.is_some() && host.is_some() {
        Some(serde_json::to_string(&(
            rev,
            scope,
            field(q, "category"),
            field(q, "subcategory"),
            field(q, "q"),
            field(q, "bookmarked"),
            field(q, "sort"),
            field(q, "limit"),
            field(q, "offset"),
        ))?)
    } else {
        None
    };
    if let Some(page) = host
        .zip(page_key.as_deref())
        .and_then(|(h, key)| h.cached_folder_tags(key))
    {
        return Ok(page);
    }
    let cached = host.and_then(|h| {
        h.tag_catalogs.lock().unwrap()[slot]
            .as_ref()
            .filter(|c| c.revision == rev && c.folder == folder)
            .cloned()
    });
    let catalog = match cached {
        Some(catalog) => catalog,
        None => {
            let catalog = Arc::new(TagCatalog::load(
                db,
                rev,
                folder,
                folders.as_deref(),
                host.map(|h| &h.taxonomy),
            )?);
            if let Some(h) = host {
                let mut catalogs = h.tag_catalogs.lock().unwrap();
                if catalogs[slot].as_ref().is_none_or(|c| c.revision <= rev) {
                    catalogs[slot] = Some(catalog.clone());
                }
            }
            catalog
        }
    };
    let page = catalog.page(q);
    if let Some((h, key)) = host.zip(page_key) {
        h.put_folder_tags(key, page.clone());
    }
    Ok(page)
}

pub fn tags(host: &Host, db: &Connection, q: &Query) -> Result<Value> {
    let snapshot = db.unchecked_transaction()?;
    tags_from_db(&snapshot, q, Some(host))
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
        tx.execute(
            "insert into sources(id,path,label,auto_tag,auto_vector) values(1,'d:/src','src',1,0)",
            [],
        )?;
        tx.execute(
            "insert into folders(id,source,rel) values(1,1,'sub')",
            [],
        )?;
        tx.execute(
            "insert into photos(id,folder,path,name,width,height,bytes,format,mtime,imported,version,thumb_version,cl_done)
             values
             (1,1,'d:/src/sub/1.jpg','1.jpg',100,100,10,'jpg',1,100,1,1,1),
             (2,1,'d:/src/sub/2.jpg','2.jpg',100,100,10,'jpg',1,101,1,1,1),
             (3,1,'d:/src/sub/3.jpg','3.jpg',100,100,10,'jpg',1,102,1,1,1)",
            [],
        )?;
        tx.execute(
            "insert into tags(tid,id,name,bookmark) values
             (1,'1girl','女孩',1),
             (2,'long_hair','长发',0),
             (3,'smile','微笑',0),
             (4,'indoor','室内',0)",
            [],
        )?;
        tx.execute(
            "insert into categories(tid,cat,sub) values
             (1,'人物属性','人数'),
             (2,'外貌与神态','发型'),
             (3,'外貌与神态','情绪表情'),
             (4,'场景与物品','私室与床铺')",
            [],
        )?;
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
        assert_eq!(tree[1]["id"], "外貌与神态");
        assert_eq!(tree[2]["id"], "场景与物品");
        assert_eq!(tree[0]["tagCount"], 1);
        assert!(tree[0]["coverId"].as_str().is_some());
        assert_eq!(tree[0]["thumbnailVersion"], 1);
        assert_eq!(tree[1]["subcategories"].as_array().unwrap().len(), 2);
        assert!(tree[1]["subcategories"][0]["coverId"].as_str().is_some());
        assert_eq!(tree[1]["subcategories"][0]["thumbnailVersion"], 1);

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
        let multi_ids: Vec<&str> = multi["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v["id"].as_str().unwrap())
            .collect();
        assert!(multi_ids.contains(&"long_hair"));
        assert!(multi_ids.contains(&"smile"));

        let mut q_book = Query::new();
        q_book.insert("bookmarked".into(), "true".into());
        let books = tags_from_db(&db, &q_book, None)?;
        assert_eq!(books["total"], 1);
        assert_eq!(books["items"][0]["id"], "1girl");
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
            Ok(ScopeSpec::from_query(db, &q)?
                .matched_tags
                .into_iter()
                .map(|(tid, _)| tid)
                .collect())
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
            let spec = ScopeSpec::from_query(&db, &q)?;
            let mut cursor = Value::Null;
            for (i, id) in expected.iter().enumerate() {
                let (page, next) =
                    query_ordered_photos(&db, &spec, false, 1, &cursor, i > 0, "q", 1)?;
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
        let spec = ScopeSpec::from_query(&db, &q)?;
        let seed = seed_to_u64("names");
        let mut expected = db.prepare(
            "select id from photos where missing=0 and instr(lower(name),'.jpg')>0",
        )?.query_map([], |r| r.get::<_, i64>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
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
        db.execute("insert into folder_tag_summaries values(1,'test',?)", [serde_json::to_vec(&folder)?])?;
        db.execute("insert into folder_tag_parts values(1,0,?)", [serde_json::to_vec(&folder)?])?;
        db.execute("insert into folder_tag_parts values(1,1,?)", [serde_json::to_vec(&crate::folder_summary::Summary::default())?])?;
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
        let mut query = Query::from([("include".into(),"1girl".into()),("anchor".into(),"2".into())]);
        let scope = ScopeSpec::from_query(&db,&query)?;
        let rev = revision(&db)?;
        let page = reader_anchor::page(&db,&scope,&query,1,"scope",rev)?;
        assert_eq!(page["items"].as_array().unwrap().len(),1);
        let cursor: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(page["nextCursor"].as_str().unwrap())?)?;
        assert_eq!(cursor["wq"],10001);
        assert_eq!(query_ordered_photos(&db,&scope,true,1,&cursor,true,"scope",rev)?.0[0]["id"],"1");
        query.remove("anchor");
        query.insert("previous".into(),"1".into());
        query.insert("atRevision".into(),rev.to_string());
        let before = reader_anchor::page(&db,&scope,&query,1,"scope",rev)?;
        assert_eq!(before["items"][0]["id"],"2");
        assert_eq!(before["hasPrevious"],false);
        assert!(reader_anchor::page(&db,&scope,&query,1,"scope",rev+1).is_err());
        Ok(())
    }

    #[test]
    fn fit_score_bands_keep_ties_and_pagination_exact() -> Result<()> {
        let db = setup_browse_db()?;
        let mut query = Query::new();
        query.insert("include".into(), "1girl,long_hair".into());
        let mut spec = ScopeSpec::from_query(&db, &query)?;
        for (_, count) in &mut spec.include { *count = 20_000; }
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
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)?
                .as_nanos()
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
        // 600 photos: 350 have both tag_a & tag_b (dense); only 4 have both tag_a & tag_c (sparse despite 250+ each)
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

        // Dense intersection (tag_a + tag_b = 350/600): takes Feistel mode and paginates uniquely across all 350 items
        let q_dense = Query::from([("include".into(), "tag_a,tag_b".into())]);
        let spec_dense = ScopeSpec::from_query(&db, &q_dense)?;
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

        // Sparse intersection (tag_a + tag_c = 4/600): probe falls back to exact narrow hash and returns all 4 items
        let q_sparse = Query::from([("include".into(), "tag_a,tag_c".into())]);
        let spec_sparse = ScopeSpec::from_query(&db, &q_sparse)?;
        let (sparse_rows, sparse_cur) = query_random_photos(&db, &host, 1, &spec_sparse, 64, &Value::Null, false, "sparse", "seed123")?;
        assert!(sparse_cur.is_null());
        let sparse_ids: std::collections::HashSet<i64> = sparse_rows.iter().map(|r| r["id"].as_str().unwrap().parse().unwrap()).collect();
        assert_eq!(sparse_ids, std::collections::HashSet::from([1, 2, 3, 4]));

        drop(db);
        drop(host);
        let _ = std::fs::remove_dir_all(&dir);
        Ok(())
    }
}
