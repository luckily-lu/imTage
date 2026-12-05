use crate::stats::{q_to_score, score_to_q};
use crate::store::*;
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rusqlite::{Connection, OptionalExtension, Row, params_from_iter, types::Value as Sql};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::cmp::Reverse;
use std::collections::{BTreeMap, HashMap, HashSet};

pub type Query = BTreeMap<String, String>;

fn field<'a>(q: &'a Query, k: &str) -> &'a str {
    q.get(k).map(String::as_str).unwrap_or_default()
}

const PHOTO_COLS: &str = "p.id,p.name,f.rel,s.label,p.folder,p.width,p.height,p.bytes,p.format,p.favorite,p.recycled,p.version,p.imported,p.thumb_version";
const JOINS: &str = "photos p join folders f on f.id=p.folder join sources s on s.id=f.source";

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
                "select {PHOTO_COLS},null from {JOINS} where p.id=? and p.archived=0 and p.missing=0"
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
    if search.chars().count() < 3 {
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
            db.prepare_cached(
                "select t.tid, coalesce(ts.photo_count, 0)
                 from tags t join tag_stats ts on ts.tid=t.tid
                 where t.hidden=0 and ts.photo_count>0
                   and (instr(lower(t.id),lower(?1))>0 or instr(lower(t.name),lower(?1))>0 or instr(lower(t.aliases),lower(?1))>0)",
            )?
            .query_map([&search], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?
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
    let time_col = if spec.trash { "p.recycled" } else { "p.imported" };
    let mut selected = Vec::new();
    let mut last = Value::Null;

    // Case 1: Single include tag ordered by fit (100% pure index scan on assignments_active_fit)
    if by_fit && spec.include.len() == 1 && !spec.trash && spec.search.is_empty() && !spec.favorites
        && spec.folder_ids.is_none() && spec.exclude_tids.is_empty()
    {
        let (tid, _) = spec.include[0];
        let mut args = vec![Sql::Integer(tid)];
        let keyset = if has_cursor {
            let wq = cursor["wq"]
                .as_i64()
                .unwrap_or_else(|| score_to_q(cursor["fit"].as_f64().unwrap_or(0.0)));
            let id = cursor["id"].as_i64().context("无效 ID")?;
            args.extend([Sql::Integer(wq), Sql::Integer(id)]);
            "and (a.weight_q, a.photo) < (?, ?)"
        } else {
            ""
        };
        args.push(Sql::Integer(limit as i64 + 1));
        let sql = format!(
            "select {PHOTO_COLS}, a.weight_q, {time_col}
             from assignments a indexed by assignments_active_fit
             join photos p on p.id=a.photo
             join folders f on f.id=p.folder
             join sources s on s.id=f.source
             where a.tid=? and a.weight_q is not null and p.archived=0 and p.missing=0 and p.recycled=0 {keyset}
             order by a.weight_q desc, a.photo desc
             limit ?"
        );
        let mut stmt = db.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(args))?;
        while let Some(r) = rows.next()? {
            let wq: i64 = r.get(14)?;
            let time_val: i64 = r.get(15)?;
            let id_val: i64 = r.get(0)?;
            let score = Some(q_to_score(wq));
            selected.push(photo_row(r, score)?);
            if selected.len() == limit {
                last = json!({
                    "scope": sig,
                    "revision": rev,
                    "wq": wq,
                    "fit": q_to_score(wq),
                    "time": time_val,
                    "id": id_val,
                });
            }
        }
        return Ok((selected, last));
    }

    // Case 2: No include, no search -> direct index scan on photos
    if spec.include.is_empty() && spec.search.is_empty() {
        let mut args = Vec::new();
        let mut conds = Vec::new();
        spec.append_photo_predicates(&mut conds, &mut args);
        if has_cursor {
            let time = cursor["time"].as_i64().context("无效时间")?;
            let id = cursor["id"].as_i64().context("无效 ID")?;
            conds.push(format!("({time_col}, p.id) < (?, ?)"));
            args.push(Sql::Integer(time));
            args.push(Sql::Integer(id));
        }
        args.push(Sql::Integer(limit as i64 + 1));
        let index = if spec.trash { "by_active_trash" }
            else if spec.favorites { "by_active_fav" }
            else if spec.folder_ids.as_ref().is_some_and(|ids| ids.len() == 1) { "by_active_folder_import" }
            else { "by_active_import" };
        let sql = format!(
            "select {PHOTO_COLS}, null, {time_col}
             from photos p indexed by {index} join folders f on f.id=p.folder join sources s on s.id=f.source
             where {}
             order by {time_col} desc, p.id desc
             limit ?",
            conds.join(" and ")
        );
        let mut stmt = db.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(args))?;
        while let Some(r) = rows.next()? {
            let time_val: i64 = r.get(15)?;
            let id_val: i64 = r.get(0)?;
            selected.push(photo_row(r, None)?);
            if selected.len() == limit {
                last = json!({
                    "scope": sig,
                    "revision": rev,
                    "time": time_val,
                    "fit": 0.0,
                    "id": id_val,
                });
            }
        }
        return Ok((selected, last));
    }

    // Case 3: Include tags (single with filters or multi) OR search query
    let mut args = Vec::new();
    let mut conds = Vec::new();

    if !spec.include.is_empty() {
        let (rarest_tid, rarest_count) = spec.include[0];
        let drive_from_assignments = by_fit || rarest_count < 200_000;
        if drive_from_assignments {
            let fit_expr = if by_fit {
                spec.fit_expr("a0", &mut args)
            } else if spec.include.len() == 1 {
                "a0.weight_q".into()
            } else {
                spec.fit_expr("a0", &mut args)
            };
            conds.push("a0.tid=?".into());
            args.push(Sql::Integer(rarest_tid));
            conds.push("a0.weight_q is not null".into());
            if floor > 0 {
                conds.push("a0.weight_q>=?".into());
                args.push(Sql::Integer(floor));
            }
            for &(tid, _) in &spec.include[1..] {
                conds.push(
                    "exists(select 1 from assignments ak where ak.photo=a0.photo and ak.tid=? and ak.weight_q>=?)".into(),
                );
                args.push(Sql::Integer(tid));
                args.push(Sql::Integer(floor));
            }
            spec.append_photo_predicates(&mut conds, &mut args);

            let keyset_sql = if has_cursor {
                let time = cursor["time"].as_i64().context("无效时间")?;
                let id = cursor["id"].as_i64().context("无效 ID")?;
                if by_fit {
                    let wq = cursor["wq"]
                        .as_i64()
                        .unwrap_or_else(|| score_to_q(cursor["fit"].as_f64().unwrap_or(0.0)));
                    let fit_cmp = spec.fit_expr("a0", &mut args);
                    args.extend([Sql::Integer(wq), Sql::Integer(time), Sql::Integer(id)]);
                    format!("and ({fit_cmp}, {time_col}, p.id) < (?, ?, ?)")
                } else {
                    args.extend([Sql::Integer(time), Sql::Integer(id)]);
                    format!("and ({time_col}, p.id) < (?, ?)")
                }
            } else {
                String::new()
            };
            args.push(Sql::Integer(limit as i64 + 1));
            let order_by = if by_fit {
                format!("15 desc, {time_col} desc, p.id desc")
            } else {
                format!("{time_col} desc, p.id desc")
            };
            let sql = format!(
                "select {PHOTO_COLS}, {fit_expr} as fit_q, {time_col}
                 from assignments a0 indexed by assignments_active_fit
                 cross join photos p on p.id=a0.photo
                 join folders f on f.id=p.folder
                 join sources s on s.id=f.source
                 where {} {keyset_sql}
                 order by {order_by}
                 limit ?",
                conds.join(" and ")
            );
            let mut stmt = db.prepare(&sql)?;
            let mut rows = stmt.query(params_from_iter(args))?;
            while let Some(r) = rows.next()? {
                let wq: i64 = r.get(14)?;
                let time_val: i64 = r.get(15)?;
                let id_val: i64 = r.get(0)?;
                selected.push(photo_row(r, Some(q_to_score(wq)))?);
                if selected.len() == limit {
                    last = json!({
                        "scope": sig,
                        "revision": rev,
                        "wq": wq,
                        "fit": q_to_score(wq),
                        "time": time_val,
                        "id": id_val,
                    });
                }
            }
            return Ok((selected, last));
        }

        // Large tag with sort=latest: drive from photos time index and probe PKs!
        let mut select_args: Vec<Sql> = Vec::new();
        let fit_expr = if spec.include.len() == 1 {
            select_args.push(Sql::Integer(spec.include[0].0));
            "(select a0.weight_q from assignments a0 where a0.photo=p.id and a0.tid=?)".to_owned()
        } else {
            let mut parts = Vec::with_capacity(spec.include.len());
            for &(tid, _) in &spec.include {
                parts.push("?");
                select_args.push(Sql::Integer(tid));
            }
            format!(
                "(select min(ak.weight_q) from assignments ak where ak.photo=p.id and ak.tid in ({}) and ak.weight_q is not null)",
                parts.join(",")
            )
        };
        for &(tid, _) in &spec.include {
            conds.push(
                "exists(select 1 from assignments ak where ak.photo=p.id and ak.tid=? and ak.weight_q is not null)".into(),
            );
            args.push(Sql::Integer(tid));
        }
        spec.append_photo_predicates(&mut conds, &mut args);
        if has_cursor {
            let time = cursor["time"].as_i64().context("无效时间")?;
            let id = cursor["id"].as_i64().context("无效 ID")?;
            conds.push(format!("({time_col}, p.id) < (?, ?)"));
            args.push(Sql::Integer(time));
            args.push(Sql::Integer(id));
        }
        args.push(Sql::Integer(limit as i64 + 1));
        select_args.extend(args);
        let sql = format!(
            "select {PHOTO_COLS}, {fit_expr}, {time_col}
             from {JOINS}
             where {}
             order by {time_col} desc, p.id desc
             limit ?",
            conds.join(" and ")
        );
        let mut stmt = db.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(select_args))?;
        while let Some(r) = rows.next()? {
            let wq: Option<i64> = r.get(14)?;
            let time_val: i64 = r.get(15)?;
            let id_val: i64 = r.get(0)?;
            selected.push(photo_row(r, wq.map(q_to_score))?);
            if selected.len() == limit {
                last = json!({
                    "scope": sig,
                    "revision": rev,
                    "time": time_val,
                    "fit": 0.0,
                    "id": id_val,
                });
            }
        }
        return Ok((selected, last));
    }

    // Pure search (spec.include is empty, spec.search is non-empty)
    if let Some(cand_sql) = spec.indexed_search_candidates(db, &mut args)? {
        let mut pconds = Vec::new();
        spec.append_base_predicates(&mut pconds, &mut args);
        if has_cursor {
            let time = cursor["time"].as_i64().context("无效时间")?;
            let id = cursor["id"].as_i64().context("无效 ID")?;
            pconds.push(format!("({time_col}, p.id) < (?, ?)"));
            args.push(Sql::Integer(time));
            args.push(Sql::Integer(id));
        }
        args.push(Sql::Integer(limit as i64 + 1));
        let sql = format!(
            "with cand as materialized ({cand_sql})
             select {PHOTO_COLS}, null, {time_col}
             from cand
             cross join photos p on p.id=cand.id
             join folders f on f.id=p.folder
             join sources s on s.id=f.source
             where {}
             order by {time_col} desc, p.id desc
             limit ?",
            pconds.join(" and ")
        );
        let mut stmt = db.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(args))?;
        while let Some(r) = rows.next()? {
            let time_val: i64 = r.get(15)?;
            let id_val: i64 = r.get(0)?;
            selected.push(photo_row(r, None)?);
            if selected.len() == limit {
                last = json!({
                    "scope": sig,
                    "revision": rev,
                    "time": time_val,
                    "fit": 0.0,
                    "id": id_val,
                });
            }
        }
        return Ok((selected, last));
    }

    // Fallback search (<3 chars or broad tag hit): stream photos in time order and stop at limit+1
    spec.append_photo_predicates(&mut conds, &mut args);
    if has_cursor {
        let time = cursor["time"].as_i64().context("无效时间")?;
        let id = cursor["id"].as_i64().context("无效 ID")?;
        conds.push(format!("({time_col}, p.id) < (?, ?)"));
        args.push(Sql::Integer(time));
        args.push(Sql::Integer(id));
    }
    args.push(Sql::Integer(limit as i64 + 1));
    let sql = format!(
        "select {PHOTO_COLS}, null, {time_col}
         from {JOINS}
         where {}
         order by {time_col} desc, p.id desc
         limit ?",
        conds.join(" and ")
    );
    let mut stmt = db.prepare(&sql)?;
    let mut rows = stmt.query(params_from_iter(args))?;
    while let Some(r) = rows.next()? {
        let time_val: i64 = r.get(15)?;
        let id_val: i64 = r.get(0)?;
        selected.push(photo_row(r, None)?);
        if selected.len() == limit {
            last = json!({
                "scope": sig,
                "revision": rev,
                "time": time_val,
                "fit": 0.0,
                "id": id_val,
            });
        }
    }
    Ok((selected, last))
}

fn fetch_photos_by_ids(
    db: &Connection,
    spec: &ScopeSpec,
    ids: &[i64],
    include_fit: bool,
) -> Result<HashMap<i64, Value>> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let mut args = Vec::new();
    let fit_expr = if include_fit && !spec.include.is_empty() {
        let mut placeholders = Vec::with_capacity(spec.include.len());
        for &(tid, _) in &spec.include {
            placeholders.push("?");
            args.push(Sql::Integer(tid));
        }
        format!(
            "(select min(ak.weight_q) from assignments ak where ak.photo=p.id and ak.tid in ({}) and ak.weight_q is not null)",
            placeholders.join(",")
        )
    } else {
        "null".into()
    };
    let mut conds = vec![format!("p.id in ({})", holes(ids.len()))];
    args.extend(ids.iter().copied().map(Sql::Integer));
    spec.append_photo_predicates(&mut conds, &mut args);
    for &(tid, _) in &spec.include {
        conds.push(
            "exists(select 1 from assignments ak where ak.photo=p.id and ak.tid=? and ak.weight_q is not null)".into(),
        );
        args.push(Sql::Integer(tid));
    }
    let sql = format!(
        "select {PHOTO_COLS}, {fit_expr} from {JOINS} where {}",
        conds.join(" and ")
    );
    let mut stmt = db.prepare(&sql)?;
    let mut rows = stmt.query(params_from_iter(args))?;
    let mut map = HashMap::with_capacity(ids.len());
    while let Some(r) = rows.next()? {
        let id: i64 = r.get(0)?;
        let wq: Option<i64> = r.get(14)?;
        map.insert(id, photo_row(r, wq.map(q_to_score))?);
    }
    Ok(map)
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
    } else if let Some(ref fids) = spec.folder_ids {
        let mut folder_active: i64 = 0;
        let mut stmt =
            db.prepare_cached("select coalesce(active_count, 0) from folder_stats where folder=?")?;
        for &fid in fids {
            folder_active += stmt
                .query_row([fid], |r| r.get::<_, i64>(0))
                .optional()?
                .unwrap_or(0);
        }
        folder_active >= (max_id / 20).max(100)
    } else {
        let total_active: i64 = db.query_row(
            "select coalesce(sum(active_count), 0) from folder_stats",
            [],
            |r| r.get(0),
        )?;
        total_active >= (max_id / 20).max(100)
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
            let mut found = fetch_photos_by_ids(db, spec, &batch_ids, !spec.include.is_empty())?;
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

    // Narrow Deterministic Hash Mode: fetch all matching IDs (guaranteed small scope, NO SQLite write!)
    let mut args = Vec::new();
    let mut conds = Vec::new();
    let from_clause = if !spec.include.is_empty() {
        let (rarest_tid, _) = spec.include[0];
        conds.push("a0.tid=?".into());
        args.push(Sql::Integer(rarest_tid));
        conds.push("a0.weight_q is not null".into());
        for &(tid, _) in &spec.include[1..] {
            conds.push(
                "exists(select 1 from assignments ak where ak.photo=a0.photo and ak.tid=? and ak.weight_q is not null)".into(),
            );
            args.push(Sql::Integer(tid));
        }
        spec.append_photo_predicates(&mut conds, &mut args);
        "assignments a0 join photos p on p.id=a0.photo"
    } else {
        spec.append_photo_predicates(&mut conds, &mut args);
        "photos p"
    };

    let sql = format!(
        "select p.id from {from_clause} where {}",
        conds.join(" and ")
    );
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
        let mut stmt = db.prepare(&sql)?;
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
    let ranked = &ranks[start..ranks.len().min(start + limit + 1)];

    let ids: Vec<i64> = ranked.iter().map(|&(_, id)| id).collect();
    let mut fetched = fetch_photos_by_ids(db, spec, &ids, !spec.include.is_empty())?;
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

const PHOTO_COUNT_CAP: i64 = 100_000;

pub fn photo_count_from_db(db: &Connection, q: &Query) -> Result<Value> {
    let rev = revision(db)?;
    let spec = ScopeSpec::from_query(db, q)?;
    if spec.include_empty {
        return Ok(json!({ "count": 0, "exact": true, "revision": rev }));
    }
    if !spec.trash
        && !spec.favorites
        && spec.folder_ids.is_none()
        && spec.include.is_empty()
        && spec.exclude_tids.is_empty()
        && spec.search.is_empty()
    {
        let total: i64 = db.query_row(
            "select coalesce(sum(active_count), 0) from folder_stats",
            [],
            |r| r.get(0),
        )?;
        return Ok(json!({ "count": total, "exact": true, "revision": rev }));
    }
    if spec.include.len() == 1
        && !spec.trash
        && !spec.favorites
        && spec.folder_ids.is_none()
        && spec.exclude_tids.is_empty()
        && spec.search.is_empty()
    {
        return Ok(json!({ "count": spec.include[0].1, "exact": true, "revision": rev }));
    }

    let mut args = Vec::new();
    let mut conds = Vec::new();
    if spec.include.is_empty() {
        if let Some(candidates) = spec.indexed_search_candidates(&db, &mut args)? {
            spec.append_base_predicates(&mut conds, &mut args);
            args.push(Sql::Integer(PHOTO_COUNT_CAP + 1));
            let sql = format!("with cand as materialized ({candidates})
                select count(*) from (select 1 from cand cross join photos p on p.id=cand.id where {} limit ?)", conds.join(" and "));
            let raw: i64 = db.query_row(&sql, params_from_iter(args), |r| r.get(0))?;
            return Ok(json!({"count":raw.min(PHOTO_COUNT_CAP), "exact":raw<=PHOTO_COUNT_CAP, "revision":rev}));
        }
    }
    let from_clause = if !spec.include.is_empty() {
        conds.push("a0.tid=?".into());
        args.push(Sql::Integer(spec.include[0].0));
        conds.push("a0.weight_q is not null".into());
        for &(tid, _) in &spec.include[1..] {
            conds.push(
                "exists(select 1 from assignments ak where ak.photo=a0.photo and ak.tid=? and ak.weight_q is not null)".into(),
            );
            args.push(Sql::Integer(tid));
        }
        spec.append_photo_predicates(&mut conds, &mut args);
        "assignments a0 join photos p on p.id=a0.photo"
    } else {
        spec.append_photo_predicates(&mut conds, &mut args);
        "photos p"
    };
    let sql = format!(
        "select count(*) from (select 1 from {from_clause} where {} limit ?)",
        conds.join(" and ")
    );
    args.push(Sql::Integer(PHOTO_COUNT_CAP + 1));
    let raw: i64 = db.query_row(&sql, params_from_iter(args), |r| r.get(0))?;
    let exact = raw <= PHOTO_COUNT_CAP;
    Ok(json!({
        "count": raw.min(PHOTO_COUNT_CAP),
        "exact": exact,
        "revision": rev,
    }))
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

#[derive(Default)]
struct ScopedCard {
    count: usize,
    best: Option<(i64, i64, i64, i64)>, // (photo_id, weight_q, imported, thumb_version)
    name: String,
    bookmark: i64,
    version: i64,
    category: String,
    subcategory: String,
}

impl ScopedCard {
    fn set_tally(&mut self, tally: crate::folder_summary::Tally) {
        self.count = tally.count;
        self.best = tally.cover.map(|(weight, imported, id, thumb)| (id, weight, imported, thumb));
    }

    fn json(&self, id: &str) -> Value {
        json!({
            "id": id,
            "name": self.name,
            "count": self.count,
            "coverId": self.best.map(|x| x.0.to_string()),
            "thumbnailVersion": self.best.map(|x| x.3).unwrap_or(0),
            "bookmarked": self.bookmark > 0,
            "version": self.version,
            "category": self.category,
            "subcategory": self.subcategory,
        })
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
    count: i64,
    cover_id: Option<i64>,
    thumb_version: i64,
    tids: HashSet<i64>,
}

fn build_tree_json(
    cat_meta: &HashMap<String, TreeNodeMeta>,
    sub_meta: &HashMap<(String, String), TreeNodeMeta>,
    taxonomy: Option<&Taxonomy>,
) -> Vec<Value> {
    let mut grouped: HashMap<&str, Vec<(&str, &TreeNodeMeta)>> = HashMap::new();
    for ((cat, sub), meta) in sub_meta {
        if meta.count <= 0 || meta.tids.is_empty() {
            continue;
        }
        grouped
            .entry(cat.as_str())
            .or_default()
            .push((sub.as_str(), meta));
    }
    let mut top: Vec<(&str, &TreeNodeMeta)> = cat_meta
        .iter()
        .filter(|(_, meta)| meta.count > 0 && !meta.tids.is_empty())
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
                    .then_with(|| Reverse(a.1.count).cmp(&Reverse(b.1.count)))
                    .then_with(|| a.0.cmp(b.0))
            });
            let sub_json: Vec<Value> = subs
                .into_iter()
                .map(|(sub, sm)| {
                    json!({
                        "id": sub,
                        "name": sub,
                        "count": sm.count,
                        "tagCount": sm.tids.len(),
                        "coverId": sm.cover_id.map(|c| c.to_string()),
                        "thumbnailVersion": if sm.cover_id.is_some() { sm.thumb_version } else { 0 },
                    })
                })
                .collect();
            json!({
                "id": cat,
                "name": cat,
                "count": meta.count,
                "tagCount": meta.tids.len(),
                "coverId": meta.cover_id.map(|c| c.to_string()),
                "thumbnailVersion": if meta.cover_id.is_some() { meta.thumb_version } else { 0 },
                "subcategories": sub_json,
            })
        })
        .collect()
}

struct TagAcc {
    tid: i64,
    id: String,
    name: String,
    name_lower: String,
    aliases: String,
    bookmark: i64,
    version: i64,
    count: i64,
    cover: Option<i64>,
    thumb: i64,
    cats: Vec<(String, String)>,
}

pub struct TagCatalog {
    tags_vec: Vec<TagAcc>,
    matched: Vec<usize>,
    header: Value,
}

impl TagCatalog {
    fn page(&self, offset: usize, limit: Option<usize>) -> Value {
        let tags_vec = &self.tags_vec;
        let matched = &self.matched;
        let total = matched.len();
        let start = offset.min(total);
        let end = match limit {
            Some(lim) => start.saturating_add(lim).min(total),
            None => total,
        };
        let has_more = end < total;
        let items: Vec<Value> = matched[start..end]
            .iter()
            .map(|&idx| {
                let t = &tags_vec[idx];
                let primary = t
                    .cats
                    .iter()
                    .find(|(c, _)| c != "其他")
                    .or_else(|| t.cats.first())
                    .unwrap();
                json!({
                    "id": t.id,
                    "name": t.name,
                    "count": t.count,
                    "coverId": t.cover.map(|c| c.to_string()),
                    "thumbnailVersion": if t.cover.is_some() { t.thumb } else { 0 },
                    "bookmarked": t.bookmark > 0,
                    "version": t.version,
                    "category": primary.0,
                    "subcategory": primary.1,
                })
            })
            .collect();

        let mut page = self.header.clone();
        page["total"] = json!(total);
        page["items"] = Value::Array(items);
        page["hasMore"] = json!(has_more);
        page
    }
}

pub fn tags_from_db(db: &Connection, q: &Query, host: Option<&Host>) -> Result<Value> {
    let rev = revision(db)?;
    let scope = field(q, "folder");
    let category = field(q, "category");
    let subs = tag_values(q, "subcategory");
    let needle = field(q, "q").trim().to_lowercase();
    let bookmarked_only = field(q, "bookmarked") == "true";
    let sort_by = if field(q, "sort") == "name" { "name" } else { "count" };
    let limit = field(q, "limit")
        .parse::<usize>()
        .ok()
        .map(|n| n.clamp(1, 2000));
    let offset = field(q, "offset").parse::<usize>().unwrap_or(0);

    let folder_ids = resolve_folder_ids(db, scope)?;
    let use_global_fast_path = match &folder_ids {
        None => true,
        Some(fids) if fids.is_empty() => false,
        Some(fids) => {
            let global_active: i64 = db.query_row(
                "select coalesce(sum(active_count), 0) from folder_stats",
                [],
                |r| r.get(0),
            )?;
            let mut scope_active: i64 = 0;
            let mut stmt = db.prepare_cached(
                "select coalesce(active_count, 0) from folder_stats where folder=?",
            )?;
            for &fid in fids {
                scope_active += stmt
                    .query_row([fid], |r| r.get::<_, i64>(0))
                    .optional()?
                    .unwrap_or(0);
            }
            global_active > 0 && scope_active == global_active
        }
    };

    if use_global_fast_path {
        let catalog_key = serde_json::to_string(&(rev, category, &subs, &needle, bookmarked_only, sort_by))?;
        if let Some(h) = host {
            let cached = h.global_tags.lock().unwrap().as_ref()
                .filter(|(key, _)| key == &catalog_key).map(|(_, v)| v.clone());
            if let Some(catalog) = cached { return Ok(catalog.page(offset, limit)); }
        }
        let mut cat_photo_stats: HashMap<String, (i64, Option<i64>, i64)> = HashMap::new();
        let mut sub_photo_stats: HashMap<(String, String), (i64, Option<i64>, i64)> =
            HashMap::new();
        let mut categories_out = Vec::new();
        {
            let mut stmt = db.prepare(
                "select cs.cat, cs.sub, cs.photo_count, cs.cover_photo, coalesce(cp.thumb_version, 0)
                 from category_stats cs
                 left join photos cp on cp.id=cs.cover_photo
                 where cs.photo_count>0
                 order by cs.cat, cs.sub",
            )?;
            let mut rows = stmt.query([])?;
            while let Some(r) = rows.next()? {
                let c_name: String = r.get(0)?;
                let s_name: String = r.get(1)?;
                let p_count: i64 = r.get(2)?;
                let cover: Option<i64> = r.get(3)?;
                let thumb: i64 = r.get(4)?;
                if s_name.is_empty() {
                    cat_photo_stats.insert(c_name.clone(), (p_count, cover, thumb));
                    if category.is_empty() && subs.is_empty() {
                        categories_out.push(json!({
                            "id": c_name,
                            "name": c_name,
                            "count": p_count,
                            "coverId": cover.map(|c| c.to_string()),
                            "thumbnailVersion": if cover.is_some() { thumb } else { 0 },
                            "bookmarked": false,
                            "version": 0,
                        }));
                    }
                } else {
                    sub_photo_stats
                        .insert((c_name.clone(), s_name.clone()), (p_count, cover, thumb));
                    if !category.is_empty() && subs.is_empty() && c_name == category {
                        categories_out.push(json!({
                            "id": s_name,
                            "name": s_name,
                            "count": p_count,
                            "coverId": cover.map(|c| c.to_string()),
                            "thumbnailVersion": if cover.is_some() { thumb } else { 0 },
                            "bookmarked": false,
                            "version": 0,
                        }));
                    }
                }
            }
        }

        let mut tags_vec: Vec<TagAcc> = Vec::new();
        let mut by_tid: HashMap<i64, usize> = HashMap::new();
        {
            let mut stmt = db.prepare(
                "select t.tid, t.id, t.name, t.aliases, t.bookmark, t.version,
                        coalesce(ts.photo_count,0), ts.cover_photo, coalesce(cp.thumb_version,0),
                        c.cat, c.sub
                 from tags t
                 left join tag_stats ts on ts.tid=t.tid
                 left join photos cp on cp.id=ts.cover_photo
                 left join categories c on c.tid=t.tid
                 where t.hidden=0",
            )?;
            let mut rows = stmt.query([])?;
            while let Some(r) = rows.next()? {
                let tid: i64 = r.get(0)?;
                let cat: Option<String> = r.get(9)?;
                let sub_cat: Option<String> = r.get(10)?;
                let idx = if let Some(&existing) = by_tid.get(&tid) {
                    existing
                } else {
                    let name: String = r.get(2)?;
                    let acc = TagAcc {
                        tid,
                        id: r.get(1)?,
                        name_lower: name.to_lowercase(),
                        name,
                        aliases: r.get(3)?,
                        bookmark: r.get(4)?,
                        version: r.get(5)?,
                        count: r.get(6)?,
                        cover: r.get(7)?,
                        thumb: r.get(8)?,
                        cats: Vec::new(),
                    };
                    let idx = tags_vec.len();
                    by_tid.insert(tid, idx);
                    tags_vec.push(acc);
                    idx
                };
                if let (Some(c), Some(s)) = (cat, sub_cat) {
                    tags_vec[idx].cats.push((c, s));
                }
            }
        }

        let mut tree_cats: HashMap<String, TreeNodeMeta> = HashMap::new();
        let mut tree_subs: HashMap<(String, String), TreeNodeMeta> = HashMap::new();
        let mut total_active_tags: usize = 0;
        let mut books_raw: Vec<(i64, String, Value)> = Vec::new();
        let mut matched: Vec<usize> = Vec::new();

        for (idx, t) in tags_vec.iter_mut().enumerate() {
            if t.cats.is_empty() {
                t.cats.push(("其他".into(), "未分类".into()));
            }
            if t.count > 0 {
                total_active_tags += 1;
                for (c, s) in &t.cats {
                    let (c_cnt, c_cov, c_tv) =
                        cat_photo_stats.get(c).copied().unwrap_or((t.count, t.cover, t.thumb));
                    let entry = tree_cats.entry(c.clone()).or_insert_with(|| TreeNodeMeta {
                        count: c_cnt,
                        cover_id: c_cov,
                        thumb_version: c_tv,
                        tids: HashSet::new(),
                    });
                    entry.tids.insert(t.tid);
                    let (s_cnt, s_cov, s_tv) = sub_photo_stats
                        .get(&(c.clone(), s.clone()))
                        .copied()
                        .unwrap_or((c_cnt, c_cov, c_tv));
                    let sub_entry =
                        tree_subs
                            .entry((c.clone(), s.clone()))
                            .or_insert_with(|| TreeNodeMeta {
                                count: s_cnt,
                                cover_id: s_cov,
                                thumb_version: s_tv,
                                tids: HashSet::new(),
                            });
                    sub_entry.tids.insert(t.tid);
                }
            }

            let primary = t
                .cats
                .iter()
                .find(|(c, _)| c != "其他")
                .or_else(|| t.cats.first())
                .unwrap();

            if t.bookmark > 0 {
                books_raw.push((
                    t.bookmark,
                    t.id.clone(),
                    json!({
                        "id": t.id,
                        "name": t.name,
                        "count": t.count,
                        "coverId": t.cover.map(|c| c.to_string()),
                        "thumbnailVersion": if t.cover.is_some() { t.thumb } else { 0 },
                        "bookmarked": true,
                        "version": t.version,
                        "category": primary.0,
                        "subcategory": primary.1,
                    }),
                ));
            }

            if bookmarked_only && t.bookmark <= 0 {
                continue;
            }
            if !bookmarked_only && !(t.count > 0 || t.bookmark > 0 || !needle.is_empty()) {
                continue;
            }
            if !category.is_empty() || !subs.is_empty() {
                let in_cat = t.cats.iter().any(|(c, s)| {
                    (category.is_empty() || c == category)
                        && (subs.is_empty() || subs.iter().any(|want| want == s))
                });
                if !in_cat {
                    continue;
                }
            }
            if !needle.is_empty()
                && ![t.id.as_str(), t.name.as_str(), t.aliases.as_str()]
                    .iter()
                    .any(|s| s.to_lowercase().contains(&needle))
            {
                continue;
            }
            matched.push(idx);
        }

        books_raw.sort_by(|a, b| Reverse(a.0).cmp(&Reverse(b.0)).then_with(|| a.1.cmp(&b.1)));
        let bookmarks: Vec<Value> = books_raw.into_iter().map(|x| x.2).collect();

        if sort_by == "name" {
            matched.sort_by(|&a, &b| {
                tags_vec[a]
                    .name_lower
                    .cmp(&tags_vec[b].name_lower)
                    .then_with(|| tags_vec[a].name.cmp(&tags_vec[b].name))
                    .then_with(|| Reverse(tags_vec[a].count).cmp(&Reverse(tags_vec[b].count)))
            });
        } else {
            matched.sort_by(|&a, &b| {
                Reverse(tags_vec[a].count)
                    .cmp(&Reverse(tags_vec[b].count))
                    .then_with(|| tags_vec[a].name.cmp(&tags_vec[b].name))
                    .then_with(|| tags_vec[a].id.cmp(&tags_vec[b].id))
            });
        }

        let tree = build_tree_json(&tree_cats, &tree_subs, host.map(|h| &h.taxonomy));

        let catalog = std::sync::Arc::new(TagCatalog {
            tags_vec, matched, header: json!({
                "totalTags": total_active_tags, "tree": tree, "categories": categories_out,
                "bookmarks": bookmarks, "revision": rev
            }),
        });
        if let Some(h) = host {
            *h.global_tags.lock().unwrap() = Some((catalog_key, catalog.clone()));
        }
        return Ok(catalog.page(offset, limit));
    }

    // Folder-scoped path (strict subset): cache by query parameters
    let cache_key = serde_json::to_string(&(rev,scope,category,&subs,&needle,bookmarked_only,sort_by,limit,offset))?;
    if let Some(cached) = host.and_then(|h| h.cached_folder_tags(&cache_key)) {
        return Ok(cached);
    }

    let fids = folder_ids.unwrap_or_default();
    let mut leaves: BTreeMap<String, ScopedCard> = BTreeMap::new();
    let mut cats: BTreeMap<String, ScopedCard> = BTreeMap::new();
    let mut tree_cats_acc: HashMap<String, (ScopedCard, HashSet<i64>)> = HashMap::new();
    let mut tree_subs_acc: HashMap<(String, String), (ScopedCard, HashSet<i64>)> = HashMap::new();
    let mut visible = HashSet::new();

    if !fids.is_empty() {
        let summary = crate::folder_summary::Summary::scope(db, &fids)?;
        let mut stmt = db.prepare(
            "select t.tid,t.id,t.name,t.aliases,t.bookmark,t.version,
                    coalesce(c.cat,'其他'),coalesce(c.sub,'未分类')
             from tags t left join categories c on c.tid=t.tid where t.hidden=0")?;
        let mut rows = stmt.query([])?;
        while let Some(r) = rows.next()? {
            let tid: i64 = r.get(0)?;
            let id: String = r.get(1)?;
            let name: String = r.get(2)?;
            let aliases: String = r.get(3)?;
            let cat: String = r.get(6)?;
            let branch: String = r.get(7)?;
            let c = leaves.entry(id.clone()).or_insert_with(|| ScopedCard {
                name: name.clone(),
                category: cat.clone(),
                subcategory: branch.clone(),
                ..Default::default()
            });
            if c.category == "其他" && cat != "其他" {
                c.category = cat.clone();
                c.subcategory = branch.clone();
            }
            c.bookmark = r.get(4)?;
            c.version = r.get(5)?;
            let groups = summary.categories.get(&cat);
            let top = groups.and_then(|g| g.get("")).copied().unwrap_or_default();
            let sub = groups.and_then(|g| g.get(&branch)).copied().unwrap_or_default();
            if let Some(&tally) = summary.tags.get(&tid) {
                c.set_tally(tally);
                let tc = tree_cats_acc.entry(cat.clone()).or_default();
                tc.0.set_tally(top);
                tc.1.insert(tid);
                let ts = tree_subs_acc.entry((cat.clone(),branch.clone())).or_default();
                ts.0.set_tally(sub);
                ts.1.insert(tid);
            }
            if !category.is_empty() && category != cat {
                continue;
            }
            if !subs.is_empty() && !subs.iter().any(|want| want == &branch) {
                continue;
            }
            let group = if category.is_empty() { cat } else { branch };
            let cc = cats.entry(group.clone()).or_insert_with(|| ScopedCard {
                name: group,
                ..Default::default()
            });
            cc.set_tally(if category.is_empty() { top } else { sub });
            if needle.is_empty()
                || [id.as_str(), name.as_str(), aliases.as_str()]
                    .iter()
                    .any(|s| s.to_lowercase().contains(&needle))
            {
                visible.insert(id);
            }
        }
    }

    let tree_cat_counts: HashMap<String, TreeNodeMeta> = tree_cats_acc
        .into_iter()
        .map(|(k, (card, ts))| {
            (
                k,
                TreeNodeMeta {
                    count: card.count as i64,
                    cover_id: card.best.map(|x| x.0),
                    thumb_version: card.best.map(|x| x.3).unwrap_or(0),
                    tids: ts,
                },
            )
        })
        .collect();
    let tree_sub_counts: HashMap<(String, String), TreeNodeMeta> = tree_subs_acc
        .into_iter()
        .map(|(k, (card, ts))| {
            (
                k,
                TreeNodeMeta {
                    count: card.count as i64,
                    cover_id: card.best.map(|x| x.0),
                    thumb_version: card.best.map(|x| x.3).unwrap_or(0),
                    tids: ts,
                },
            )
        })
        .collect();
    let tree = build_tree_json(&tree_cat_counts, &tree_sub_counts, host.map(|h| &h.taxonomy));
    let total_active_tags = leaves.values().filter(|c| c.count > 0).count();

    let mut matched_cards: Vec<(&String, &ScopedCard)> = leaves
        .iter()
        .filter(|(id, c)| {
            if bookmarked_only {
                c.bookmark > 0
                    && (!category.is_empty() || !subs.is_empty() || needle.is_empty() || visible.contains(*id))
                    && (needle.is_empty() || visible.contains(*id))
            } else {
                visible.contains(*id) && (c.count > 0 || c.bookmark > 0 || !needle.is_empty())
            }
        })
        .collect();
    let mut books = leaves
        .iter()
        .filter(|(_, c)| c.bookmark > 0)
        .collect::<Vec<_>>();
    books.sort_by_key(|(id, c)| (Reverse(c.bookmark), *id));
    if sort_by == "name" {
        matched_cards.sort_by(|a, b| {
            a.1.name
                .to_lowercase()
                .cmp(&b.1.name.to_lowercase())
                .then_with(|| a.1.name.cmp(&b.1.name))
                .then_with(|| Reverse(a.1.count).cmp(&Reverse(b.1.count)))
        });
    } else {
        matched_cards.sort_by(|a, b| {
            Reverse(a.1.count)
                .cmp(&Reverse(b.1.count))
                .then_with(|| a.1.name.cmp(&b.1.name))
                .then_with(|| a.0.cmp(b.0))
        });
    }
    let total = matched_cards.len();
    let start = offset.min(total);
    let end = match limit {
        Some(lim) => start.saturating_add(lim).min(total),
        None => total,
    };
    let has_more = end < total;
    let items: Vec<Value> = matched_cards[start..end]
        .iter()
        .map(|(id, c)| c.json(id))
        .collect();
    let out = json!({
        "items": items,
        "total": total,
        "totalTags": total_active_tags,
        "hasMore": has_more,
        "tree": tree,
        "categories": cats.iter().filter(|(_, c)| subs.is_empty() && c.count > 0).map(|(id, c)| c.json(id)).collect::<Vec<_>>(),
        "bookmarks": books.into_iter().map(|(id, c)| c.json(id)).collect::<Vec<_>>(),
        "revision": rev,
    });
    if let Some(h) = host {
        h.put_folder_tags(cache_key, out.clone());
    }
    Ok(out)
}

pub fn tags(host: &Host, db: &Connection, q: &Query) -> Result<Value> {
    let snapshot = db.unchecked_transaction()?;
    tags_from_db(&snapshot, q, Some(host))
}

#[cfg(test)]
mod tests {
    use super::*;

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
