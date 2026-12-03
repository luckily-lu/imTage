//! Restore an ordered reader at a photo, retaining keyset navigation in both directions.
use super::*;

pub(super) fn page(
    db: &Connection,
    spec: &ScopeSpec,
    q: &Query,
    limit: usize,
    sig: &str,
    rev: i64,
) -> Result<Value> {
    let previous = !field(q, "previous").is_empty();
    if previous {
        ensure!(
            field(q, "atRevision").parse::<i64>().ok() == Some(rev),
            "CURSOR_EXPIRED"
        );
    }
    let id: i64 = field(q, if previous { "previous" } else { "anchor" })
        .parse()
        .context("无效图片 ID")?;
    let current = if spec.include_empty {
        None
    } else {
        fetch_photos_by_ids(db, spec, &[id], true)?.remove(&id)
    };
    let Some(current) = current else {
        return Ok(json!({"anchored":false,"revision":rev,"items":[]}));
    };
    let time_col = if spec.trash {
        "p.recycled"
    } else {
        "p.imported"
    };
    let time: i64 = db.query_row(
        &format!("select {time_col} from photos p where id=?"),
        [id],
        |r| r.get(0),
    )?;
    let fit = !spec.include.is_empty() && !matches!(field(q, "sort"), "latest" | "recycled");
    // Manual tags have weight 10001, just above the model's maximum of 10000.
    let weight = (current["score"].as_f64().unwrap_or(0.0) * 10000.0).round() as i64;
    let cursor = json!({"time":time,"id":id,"wq":weight,"revision":rev,"scope":sig});

    // The unfiltered single-tag fit query orders ties by photo ID. Other fit queries
    // also use import time. Match the forward path exactly when walking backwards.
    let pure_tag = fit
        && spec.include.len() == 1
        && !spec.trash
        && spec.search.is_empty()
        && !spec.favorites
        && spec.folder_ids.is_none()
        && spec.exclude_tids.is_empty();
    let mut args = Vec::new();
    let mut where_sql = Vec::new();
    let from = if let Some(&(tid, _)) = spec.include.first() {
        where_sql.push("a0.tid=? and a0.weight_q is not null".to_owned());
        args.push(Sql::Integer(tid));
        if fit {
            where_sql.push("a0.weight_q>=?".into());
            args.push(Sql::Integer(weight));
        }
        for &(tid, _) in &spec.include[1..] {
            where_sql.push("exists(select 1 from assignments a where a.photo=p.id and a.tid=? and a.weight_q is not null)".into());
            args.push(Sql::Integer(tid));
        }
        "assignments a0 join photos p on p.id=a0.photo"
    } else {
        "photos p"
    };
    let mut score_args = Vec::new();
    let score = spec.fit_expr("a0", &mut score_args);
    spec.append_photo_predicates(&mut where_sql, &mut args);
    let (keys, placeholders, values) = if pure_tag {
        ("score_q,id", "?,?", vec![weight, id])
    } else if fit {
        ("score_q,stamp,id", "?,?,?", vec![weight, time, id])
    } else {
        ("stamp,id", "?,?", vec![time, id])
    };
    score_args.extend(args);
    score_args.extend(values.into_iter().map(Sql::Integer));
    let width = if previous {
        limit
    } else {
        limit.saturating_sub(1) / 2
    };
    score_args.push(Sql::Integer(width as i64 + 1));
    let sql = format!(
        "select id from (select p.id,{time_col} as stamp,{score} as score_q from {from}
        where {}) where ({keys}) > ({placeholders}) order by {keys} limit ?",
        where_sql.join(" and ")
    );
    let mut ids = db
        .prepare(&sql)?
        .query_map(params_from_iter(score_args), |r| r.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let has_previous = ids.len() > width;
    ids.truncate(width);
    let mut fetched = fetch_photos_by_ids(db, spec, &ids, true)?;
    let mut items: Vec<_> = ids
        .iter()
        .rev()
        .filter_map(|id| fetched.remove(id))
        .collect();
    let mut next = None;
    if !previous {
        items.push(current);
        let remaining = limit - items.len();
        let (mut more, last) =
            query_ordered_photos(db, spec, fit, remaining.max(1), &cursor, true, sig, rev)?;
        if more.len() > remaining {
            more.truncate(remaining);
            next = Some(
                URL_SAFE_NO_PAD.encode(serde_json::to_vec(if remaining == 0 {
                    &cursor
                } else {
                    &last
                })?),
            );
        }
        items.extend(more);
    }
    Ok(
        json!({"anchored":true,"items":items,"hasPrevious":has_previous,"nextCursor":next,"revision":rev}),
    )
}
