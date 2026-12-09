use crate::store::Host;
use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::{HashMap, HashSet};

#[inline]
pub fn score_to_q(score: f64) -> i64 {
    (score.clamp(0.0, 1.0) * 10000.0).round() as i64
}

#[inline]
pub fn q_to_score(q: i64) -> f64 {
    (q as f64) / 10000.0
}

#[derive(Clone, Debug)]
pub struct PhotoState {
    pub id: i64,
    pub folder: i64,
    pub archived: i64,
    pub missing: i64,
    pub recycled: i64,
    pub favorite: i64,
    pub cl_done: i64,
    pub imported: i64,
    pub thumb_version: i64,
}

impl PhotoState {
    #[inline]
    pub fn is_visible(&self) -> bool {
        self.archived == 0 && self.missing == 0 && self.recycled == 0
    }

    pub(crate) fn counts(&self) -> FolderDelta {
        let vis = self.is_visible();
        FolderDelta {
            active: i64::from(vis),
            trash: i64::from(self.archived == 0 && self.missing == 0 && self.recycled > 0),
            missing: i64::from(self.archived == 0 && self.missing == 1),
            archived: i64::from(self.archived == 1),
            archived_tagged: i64::from(self.archived == 1 && self.cl_done == 1),
            archived_fav: i64::from(self.archived == 1 && self.favorite == 1),
            tagged: i64::from(vis && self.cl_done == 1),
            pending: i64::from(vis && self.cl_done == 0),
            failed: i64::from(vis && self.cl_done == -1),
        }
    }
}

#[derive(Clone, Copy, Default)]
pub(crate) struct FolderDelta {
    pub active: i64,
    pub trash: i64,
    pub missing: i64,
    pub archived: i64,
    pub archived_tagged: i64,
    pub archived_fav: i64,
    pub tagged: i64,
    pub pending: i64,
    pub failed: i64,
}

impl FolderDelta {
    pub(crate) fn add_assign(&mut self, rhs: FolderDelta, sign: i64) {
        self.active += sign * rhs.active;
        self.trash += sign * rhs.trash;
        self.missing += sign * rhs.missing;
        self.archived += sign * rhs.archived;
        self.archived_tagged += sign * rhs.archived_tagged;
        self.archived_fav += sign * rhs.archived_fav;
        self.tagged += sign * rhs.tagged;
        self.pending += sign * rhs.pending;
        self.failed += sign * rhs.failed;
    }

    pub(crate) fn is_zero(&self) -> bool {
        self.active == 0
            && self.trash == 0
            && self.missing == 0
            && self.archived == 0
            && self.archived_tagged == 0
            && self.archived_fav == 0
            && self.tagged == 0
            && self.pending == 0
            && self.failed == 0
    }
}

pub fn load_photo_state(tx: &Connection, id: i64) -> Result<Option<PhotoState>> {
    Ok(tx
        .prepare_cached(
            "select id, folder, archived, missing, recycled, favorite, cl_done, imported, thumb_version
             from photos where id=?",
        )?
        .query_row([id], |r| {
            Ok(PhotoState {
                id: r.get(0)?,
                folder: r.get(1)?,
                archived: r.get(2)?,
                missing: r.get(3)?,
                recycled: r.get(4)?,
                favorite: r.get(5)?,
                cl_done: r.get(6)?,
                imported: r.get(7)?,
                thumb_version: r.get(8)?,
            })
        })
        .optional()?)
}

pub fn ensure_folder_stats_row(tx: &Connection, folder: i64) -> Result<()> {
    tx.prepare_cached("insert or ignore into folder_stats(folder) values(?)")?
        .execute([folder])?;
    Ok(())
}

fn update_folder_delta_row(tx: &Connection, folder: i64, d: FolderDelta) -> Result<()> {
    ensure_folder_stats_row(tx, folder)?;
    if !d.is_zero() {
        tx.prepare_cached(
            "update folder_stats set
                active_count = max(0, active_count + ?1),
                trash_count = max(0, trash_count + ?2),
                missing_count = max(0, missing_count + ?3),
                archived_count = max(0, archived_count + ?4),
                archived_tagged = max(0, archived_tagged + ?5),
                archived_fav = max(0, archived_fav + ?6),
                tagged_count = max(0, tagged_count + ?7),
                pending_count = max(0, pending_count + ?8),
                failed_count = max(0, failed_count + ?9)
             where folder = ?10",
        )?
        .execute(params![
            d.active,
            d.trash,
            d.missing,
            d.archived,
            d.archived_tagged,
            d.archived_fav,
            d.tagged,
            d.pending,
            d.failed,
            folder,
        ])?;
    }
    Ok(())
}

pub fn recompute_folder_cover(tx: &Connection, folder: i64) -> Result<()> {
    ensure_folder_stats_row(tx, folder)?;
    let cover: Option<(i64, i64, i64)> = tx
        .prepare_cached(
            "select id, imported, thumb_version
             from photos
             where folder=? and archived=0 and recycled=0 and missing=0 and thumb_version>0
             order by imported desc, id desc limit 1",
        )?
        .query_row([folder], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .optional()?;
    match cover {
        Some((pid, imported, thumb)) => {
            tx.prepare_cached(
                "update folder_stats set cover_photo=?, cover_imported=?, cover_thumb=? where folder=?",
            )?
            .execute(params![pid, imported, thumb, folder])?;
        }
        None => {
            tx.prepare_cached(
                "update folder_stats set cover_photo=null, cover_imported=0, cover_thumb=0 where folder=?",
            )?
            .execute([folder])?;
        }
    }
    Ok(())
}

#[derive(Default)]
pub struct DeferredCovers {
    pub tids: HashSet<i64>,
    pub cats: HashSet<(String, String)>,
    pub folders: HashSet<i64>,
}

impl DeferredCovers {
    pub fn flush(&mut self, tx: &Connection) -> Result<()> {
        for folder in self.folders.drain() {
            recompute_folder_cover(tx, folder)?;
        }
        for tid in self.tids.drain() {
            recompute_tag_cover(tx, tid)?;
        }
        for (cat, sub) in self.cats.drain() {
            recompute_category_cover(tx, &cat, &sub)?;
        }
        Ok(())
    }
}

pub fn apply_folder_delta(
    tx: &Connection,
    old: Option<&PhotoState>,
    new: Option<&PhotoState>,
) -> Result<()> {
    apply_folder_delta_deferred(tx, old, new, None)
}

pub fn apply_folder_delta_deferred(
    tx: &Connection,
    old: Option<&PhotoState>,
    new: Option<&PhotoState>,
    defer: Option<&mut DeferredCovers>,
) -> Result<()> {
    match (old, new) {
        (Some(o), Some(n)) if o.folder == n.folder => {
            let mut d = FolderDelta::default();
            d.add_assign(o.counts(), -1);
            d.add_assign(n.counts(), 1);
            update_folder_delta_row(tx, o.folder, d)?;
        }
        _ => {
            if let Some(o) = old {
                let mut d = FolderDelta::default();
                d.add_assign(o.counts(), -1);
                update_folder_delta_row(tx, o.folder, d)?;
            }
            if let Some(n) = new {
                update_folder_delta_row(tx, n.folder, n.counts())?;
            }
        }
    }

    let cover_unchanged = matches!(
        (old, new),
        (Some(o), Some(n))
            if o.folder == n.folder
                && o.is_visible() == n.is_visible()
                && o.thumb_version == n.thumb_version
                && o.imported == n.imported
    );
    if cover_unchanged {
        return Ok(());
    }

    if let Some(o) = old {
        let need_recompute = match new {
            None => true,
            Some(n) => !n.is_visible() || n.folder != o.folder || n.thumb_version <= 0,
        };
        if need_recompute {
            let cur_cover: Option<i64> = tx
                .prepare_cached("select cover_photo from folder_stats where folder=?")?
                .query_row([o.folder], |r| r.get(0))
                .optional()?
                .flatten();
            if cur_cover == Some(o.id) {
                if let Some(d) = defer {
                    d.folders.insert(o.folder);
                } else {
                    recompute_folder_cover(tx, o.folder)?;
                }
            }
        }
    }

    if let Some(n) = new.filter(|p| p.is_visible() && p.thumb_version > 0) {
        tx.prepare_cached(
            "update folder_stats set cover_photo=?1, cover_imported=?2, cover_thumb=?3 where folder=?4
             and (cover_photo is null or cover_photo=?1 or (cover_imported,cover_photo)<(?2,?1))",
        )?
        .execute(params![n.id, n.imported, n.thumb_version, n.folder])?;
    }
    Ok(())
}

/// Applies aggregated folder count deltas and cover updates for a batch of newly inserted visible photos.
pub fn apply_fresh_folder_batch(
    tx: &Connection,
    counts: &HashMap<i64, (i64, (i64, i64, i64))>, // folder -> (count, (imported, id, thumb_ver))
) -> Result<()> {
    for (&folder, &(cnt, (imported, id, thumb))) in counts {
        let d = FolderDelta { active: cnt, pending: cnt, ..Default::default() };
        update_folder_delta_row(tx, folder, d)?;
        if thumb > 0 {
            tx.prepare_cached(
                "update folder_stats set cover_photo=?1, cover_imported=?2, cover_thumb=?3 where folder=?4
                 and (cover_photo is null or cover_photo=?1 or (cover_imported,cover_photo)<(?2,?1))",
            )?
            .execute(params![id, imported, thumb, folder])?;
        }
    }
    Ok(())
}

pub fn load_effective_photo_tags(tx: &Connection, photo_id: i64) -> Result<Vec<(i64, i64)>> {
    let mut stmt = tx.prepare_cached(
        "select a.tid, a.weight_q
         from assignments a join tags t on t.tid=a.tid
         where a.photo=? and a.weight_q is not null and t.hidden=0",
    )?;
    let rows = stmt
        .query_map([photo_id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

pub fn recompute_tag_cover(tx: &Connection, tid: i64) -> Result<()> {
    let best: Option<(i64, i64, i64)> = tx
        .prepare_cached(
            "select a.photo, a.weight_q, p.imported
             from assignments a cross join photos p on p.id=a.photo
             where a.tid=? and a.weight_q is not null
               and p.archived=0 and p.missing=0 and p.recycled=0 and p.thumb_version>0
             order by a.weight_q desc, p.imported desc, a.photo desc limit 1",
        )?
        .query_row([tid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .optional()?;
    match best {
        Some((pid, wq, imp)) => {
            tx.prepare_cached(
                "update tag_stats set cover_photo=?, cover_weight_q=?, cover_imported=? where tid=?",
            )?
            .execute(params![pid, wq, imp, tid])?;
        }
        None => {
            tx.prepare_cached(
                "update tag_stats set cover_photo=null, cover_weight_q=0, cover_imported=0 where tid=?",
            )?
            .execute([tid])?;
        }
    }
    Ok(())
}

pub fn recompute_category_cover(tx: &Connection, cat: &str, sub: &str) -> Result<()> {
    let best: Option<(i64, i64, i64)> = if sub.is_empty() {
        tx.prepare_cached(
            "select ts.cover_photo, ts.cover_weight_q, ts.cover_imported
             from tag_stats ts
             cross join tags t on t.tid=ts.tid
             cross join categories c on c.tid=ts.tid
             where ts.cover_photo is not null and t.hidden=0 and c.cat=?
             order by ts.cover_weight_q desc, ts.cover_imported desc, ts.cover_photo desc limit 1",
        )?
        .query_row([cat], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .optional()?
    } else {
        tx.prepare_cached(
            "select ts.cover_photo, ts.cover_weight_q, ts.cover_imported
             from tag_stats ts
             cross join tags t on t.tid=ts.tid
             cross join categories c on c.tid=ts.tid
             where ts.cover_photo is not null and t.hidden=0 and c.cat=? and c.sub=?
             order by ts.cover_weight_q desc, ts.cover_imported desc, ts.cover_photo desc limit 1",
        )?
        .query_row(params![cat, sub], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .optional()?
    };
    match best {
        Some((pid, wq, imp)) => {
            tx.prepare_cached(
                "update category_stats set cover_photo=?, cover_weight_q=?, cover_imported=? where cat=? and sub=?",
            )?
            .execute(params![pid, wq, imp, cat, sub])?;
        }
        None => {
            tx.prepare_cached(
                "update category_stats set cover_photo=null, cover_weight_q=0, cover_imported=0 where cat=? and sub=?",
            )?
            .execute(params![cat, sub])?;
        }
    }
    Ok(())
}

fn category_weights(
    host: &Host,
    tx: &Connection,
    tags: &[(i64, i64)],
) -> Result<HashMap<(String, String), i64>> {
    let mut weights: HashMap<_, i64> = HashMap::with_capacity(tags.len().min(64));
    let mut misses: Vec<(i64, i64)> = Vec::new();
    {
        let cache = host.tid_cats.read().unwrap();
        for &(tid, weight) in tags {
            if let Some(cats) = cache.get(&tid) {
                for (cat, sub) in cats.iter() {
                    for key in [(cat.clone(), String::new()), (cat.clone(), sub.clone())] {
                        weights
                            .entry(key)
                            .and_modify(|w| *w = (*w).max(weight))
                            .or_insert(weight);
                    }
                }
            } else {
                misses.push((tid, weight));
            }
        }
    }
    for (tid, weight) in misses {
        for (cat, sub) in host.categories_for_tid(tx, tid)?.iter() {
            for key in [(cat.clone(), String::new()), (cat.clone(), sub.clone())] {
                weights
                    .entry(key)
                    .and_modify(|w| *w = (*w).max(weight))
                    .or_insert(weight);
            }
        }
    }
    Ok(weights)
}

enum CoverOp {
    Keep,
    Recompute,
    UpdateWeight(i64),
    Replace,
}

fn decide_cover_op(
    photo: &PhotoState,
    cur: (Option<i64>, i64, i64),
    old_wq: Option<i64>,
    new_wq: Option<i64>,
) -> CoverOp {
    match new_wq {
        None => if cur.0 == Some(photo.id) { CoverOp::Recompute } else { CoverOp::Keep },
        Some(_) if photo.thumb_version <= 0 => {
            if cur.0 == Some(photo.id) { CoverOp::Recompute } else { CoverOp::Keep }
        }
        Some(nwq) if cur.0 == Some(photo.id) => {
            if nwq < old_wq.unwrap_or(0) {
                CoverOp::Recompute
            } else if nwq != cur.1 {
                CoverOp::UpdateWeight(nwq)
            } else {
                CoverOp::Keep
            }
        }
        Some(nwq)
            if cur.0.is_none()
                || (nwq, photo.imported, photo.id) > (cur.1, cur.2, cur.0.unwrap_or(0)) =>
        {
            CoverOp::Replace
        }
        Some(_) => CoverOp::Keep,
    }
}

fn apply_tag_stat_change(
    tx: &Connection,
    photo: &PhotoState,
    tid: i64,
    old_wq: Option<i64>,
    new_wq: Option<i64>,
    defer: Option<&mut DeferredCovers>,
) -> Result<()> {
    if old_wq == new_wq {
        return Ok(());
    }
    let delta = i64::from(new_wq.is_some()) - i64::from(old_wq.is_some());
    let cur: (Option<i64>, i64, i64) = tx
        .prepare_cached(
            "insert into tag_stats(tid,photo_count) values(?1,max(0,?2))
             on conflict(tid) do update set photo_count=max(0,photo_count+?2)
             returning cover_photo,cover_weight_q,cover_imported",
        )?
        .query_row(params![tid, delta], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
    match decide_cover_op(photo, cur, old_wq, new_wq) {
        CoverOp::Keep => {}
        CoverOp::Recompute => match defer {
            Some(d) => { d.tids.insert(tid); }
            None => recompute_tag_cover(tx, tid)?,
        },
        CoverOp::UpdateWeight(nwq) => {
            tx.prepare_cached("update tag_stats set cover_weight_q=? where tid=?")?
                .execute(params![nwq, tid])?;
        }
        CoverOp::Replace => {
            tx.prepare_cached(
                "update tag_stats set cover_photo=?, cover_weight_q=?, cover_imported=? where tid=?",
            )?
            .execute(params![photo.id, new_wq.unwrap(), photo.imported, tid])?;
        }
    }
    Ok(())
}

fn apply_cat_stat_change(
    tx: &Connection,
    photo: &PhotoState,
    cat: &str,
    sub: &str,
    old_wq: Option<i64>,
    new_wq: Option<i64>,
    defer: Option<&mut DeferredCovers>,
) -> Result<()> {
    if old_wq == new_wq {
        return Ok(());
    }
    let delta = i64::from(new_wq.is_some()) - i64::from(old_wq.is_some());
    let cur: (Option<i64>, i64, i64) = tx
        .prepare_cached(
            "insert into category_stats(cat,sub,photo_count) values(?1,?2,max(0,?3))
             on conflict(cat,sub) do update set photo_count=max(0,photo_count+?3)
             returning cover_photo,cover_weight_q,cover_imported",
        )?
        .query_row(params![cat, sub, delta], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
    match decide_cover_op(photo, cur, old_wq, new_wq) {
        CoverOp::Keep => {}
        CoverOp::Recompute => match defer {
            Some(d) => { d.cats.insert((cat.to_owned(), sub.to_owned())); }
            None => recompute_category_cover(tx, cat, sub)?,
        },
        CoverOp::UpdateWeight(nwq) => {
            tx.prepare_cached("update category_stats set cover_weight_q=? where cat=? and sub=?")?
                .execute(params![nwq, cat, sub])?;
        }
        CoverOp::Replace => {
            tx.prepare_cached(
                "update category_stats set cover_photo=?, cover_weight_q=?, cover_imported=? where cat=? and sub=?",
            )?
            .execute(params![photo.id, new_wq.unwrap(), photo.imported, cat, sub])?;
        }
    }
    Ok(())
}

/// Fast O(1)-tag path for single-tag edits (`tag_add`, `tag_block`, `tag_clear`) without scanning
/// or diffing all 40-60 tags on the photo.
pub fn apply_single_tag_diff(
    host: &Host,
    tx: &Connection,
    photo: &PhotoState,
    tid: i64,
    old_wq: Option<i64>,
    new_wq: Option<i64>,
    mut defer: Option<&mut DeferredCovers>,
) -> Result<()> {
    if old_wq == new_wq || !photo.is_visible() {
        return Ok(());
    }
    let hidden: bool = tx
        .prepare_cached("select hidden!=0 from tags where tid=?")?
        .query_row([tid], |r| r.get(0))
        .optional()?
        .unwrap_or(false);
    if hidden {
        return Ok(());
    }
    apply_tag_stat_change(tx, photo, tid, old_wq, new_wq, defer.as_deref_mut())?;

    let cats = host.categories_for_tid(tx, tid)?;
    let mut keys: Vec<(&str, &str)> = Vec::with_capacity(cats.len() * 2);
    for (cat, sub) in cats.iter() {
        if !keys.contains(&(cat.as_str(), "")) {
            keys.push((cat.as_str(), ""));
        }
        if !keys.contains(&(cat.as_str(), sub.as_str())) {
            keys.push((cat.as_str(), sub.as_str()));
        }
    }
    for (cat, sub) in keys {
        // Drive from assignments(photo=?) (~15 rows) via CROSS JOIN instead of categories(cat=?) (up to 71k rows!).
        let other_max: Option<i64> = if sub.is_empty() {
            tx.prepare_cached(
                "select max(a.weight_q)
                 from assignments a cross join tags t on t.tid=a.tid cross join categories c on c.tid=a.tid
                 where a.photo=? and a.tid!=? and a.weight_q is not null and t.hidden=0 and c.cat=?",
            )?
            .query_row(params![photo.id, tid, cat], |r| r.get(0))?
        } else {
            tx.prepare_cached(
                "select max(a.weight_q)
                 from assignments a cross join tags t on t.tid=a.tid cross join categories c on c.tid=a.tid
                 where a.photo=? and a.tid!=? and a.weight_q is not null and t.hidden=0 and c.cat=? and c.sub=?",
            )?
            .query_row(params![photo.id, tid, cat, sub], |r| r.get(0))?
        };
        let old_cat_wq = match (other_max, old_wq) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        };
        let new_cat_wq = match (other_max, new_wq) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        };
        apply_cat_stat_change(tx, photo, cat, sub, old_cat_wq, new_cat_wq, defer.as_deref_mut())?;
    }
    Ok(())
}

pub fn apply_photo_tag_diff(
    host: &Host,
    tx: &Connection,
    photo: &PhotoState,
    old_tags: &[(i64, i64)],
    new_tags: &[(i64, i64)],
) -> Result<()> {
    apply_photo_tag_diff_deferred(host, tx, photo, old_tags, new_tags, None)
}

pub fn apply_photo_tag_diff_deferred(
    host: &Host,
    tx: &Connection,
    photo: &PhotoState,
    old_tags: &[(i64, i64)],
    new_tags: &[(i64, i64)],
    mut defer: Option<&mut DeferredCovers>,
) -> Result<()> {
    if old_tags == new_tags {
        return Ok(());
    }
    let old_map: HashMap<i64, i64> = old_tags.iter().copied().collect();
    let new_map: HashMap<i64, i64> = new_tags.iter().copied().collect();
    let mut all_tids: HashSet<i64> = old_map.keys().copied().collect();
    all_tids.extend(new_map.keys().copied());

    let old_cats = category_weights(host, tx, old_tags)?;
    let new_cats = category_weights(host, tx, new_tags)?;

    for tid in all_tids {
        apply_tag_stat_change(
            tx,
            photo,
            tid,
            old_map.get(&tid).copied(),
            new_map.get(&tid).copied(),
            defer.as_deref_mut(),
        )?;
    }

    let mut all_cat_keys: HashSet<(String, String)> = old_cats.keys().cloned().collect();
    all_cat_keys.extend(new_cats.keys().cloned());
    for key in all_cat_keys {
        apply_cat_stat_change(
            tx,
            photo,
            &key.0,
            &key.1,
            old_cats.get(&key).copied(),
            new_cats.get(&key).copied(),
            defer.as_deref_mut(),
        )?;
    }
    Ok(())
}

fn populate_folder_stats(tx: &Connection, source_id: Option<i64>) -> Result<()> {
    const SELECT_BASE: &str = "insert into folder_stats(
            folder, active_count, trash_count, missing_count,
            archived_count, archived_tagged, archived_fav,
            tagged_count, pending_count, failed_count,
            cover_photo, cover_imported, cover_thumb
         )
         select f.id,
                count(case when p.archived=0 and p.missing=0 and p.recycled=0 then 1 end),
                count(case when p.archived=0 and p.missing=0 and p.recycled>0 then 1 end),
                count(case when p.archived=0 and p.missing=1 then 1 end),
                count(case when p.archived=1 then 1 end),
                count(case when p.archived=1 and p.cl_done=1 then 1 end),
                count(case when p.archived=1 and p.favorite=1 then 1 end),
                count(case when p.archived=0 and p.missing=0 and p.recycled=0 and p.cl_done=1 then 1 end),
                count(case when p.archived=0 and p.missing=0 and p.recycled=0 and p.cl_done=0 then 1 end),
                count(case when p.archived=0 and p.missing=0 and p.recycled=0 and p.cl_done=-1 then 1 end),
                null, 0, 0
         from folders f left join photos p on p.folder=f.id";
    let folders: Vec<i64> = if let Some(sid) = source_id {
        tx.execute("delete from folder_stats where folder in (select id from folders where source=?)", [sid])?;
        tx.execute(&format!("{SELECT_BASE} where f.source=? group by f.id"), [sid])?;
        tx.prepare("select id from folders where source=?")?
            .query_map([sid], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?
    } else {
        tx.execute("delete from folder_stats", [])?;
        tx.execute(&format!("{SELECT_BASE} group by f.id"), [])?;
        tx.prepare("select folder from folder_stats where active_count>0")?
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    for fid in folders {
        recompute_folder_cover(tx, fid)?;
    }
    Ok(())
}

pub fn refresh_folder_stats_for_source(tx: &Connection, source_id: i64) -> Result<()> {
    populate_folder_stats(tx, Some(source_id))
}

pub fn apply_source_remove_stats(tx: &Connection, source_id: i64) -> Result<()> {
    let tag_deltas: Vec<(i64, i64)> = tx
        .prepare(
            "select a.tid, count(*)
             from photos p join folders f on f.id=p.folder join assignments a on a.photo=p.id join tags t on t.tid=a.tid
             where f.source=? and p.archived=0 and p.missing=0 and p.recycled=0 and a.weight_q is not null and t.hidden=0
             group by a.tid",
        )?
        .query_map([source_id], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let sub_deltas: Vec<(String, String, i64)> = tx
        .prepare(
            "select c.cat, c.sub, count(distinct a.photo)
             from photos p join folders f on f.id=p.folder join assignments a on a.photo=p.id join tags t on t.tid=a.tid join categories c on c.tid=t.tid
             where f.source=? and p.archived=0 and p.missing=0 and p.recycled=0 and a.weight_q is not null and t.hidden=0
             group by c.cat, c.sub",
        )?
        .query_map([source_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let cat_deltas: Vec<(String, i64)> = tx
        .prepare(
            "select c.cat, count(distinct a.photo)
             from photos p join folders f on f.id=p.folder join assignments a on a.photo=p.id join tags t on t.tid=a.tid join categories c on c.tid=t.tid
             where f.source=? and p.archived=0 and p.missing=0 and p.recycled=0 and a.weight_q is not null and t.hidden=0
             group by c.cat",
        )?
        .query_map([source_id], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut upd_cat = tx.prepare_cached("update category_stats set photo_count = max(0, photo_count - ?) where cat=? and sub=?")?;
    for (cat, sub, dec) in &sub_deltas {
        upd_cat.execute(params![dec, cat, sub])?;
    }
    for (cat, dec) in &cat_deltas {
        upd_cat.execute(params![dec, cat, ""])?;
    }
    let mut upd_tag = tx.prepare_cached("update tag_stats set photo_count = max(0, photo_count - ?) where tid=?")?;
    for (tid, dec) in &tag_deltas {
        upd_tag.execute(params![dec, tid])?;
    }
    Ok(())
}

pub fn refresh_tag_covers_for_photo(host: &Host, tx: &Connection, photo: &PhotoState) -> Result<()> {
    if !photo.is_visible() || photo.thumb_version <= 0 {
        return Ok(());
    }
    let tags = load_effective_photo_tags(tx, photo.id)?;
    let cats = category_weights(host, tx, &tags)?;
    let mut tag_upd = tx.prepare_cached(
        "insert into tag_stats(tid,cover_photo,cover_weight_q,cover_imported) values(?1,?2,?3,?4)
         on conflict(tid) do update set cover_photo=excluded.cover_photo, cover_weight_q=excluded.cover_weight_q, cover_imported=excluded.cover_imported
         where cover_photo is null or (excluded.cover_weight_q,excluded.cover_imported,excluded.cover_photo) > (cover_weight_q,cover_imported,cover_photo)",
    )?;
    for (tid, wq) in tags {
        tag_upd.execute(params![tid, photo.id, wq, photo.imported])?;
    }
    let mut cat_upd = tx.prepare_cached(
        "insert into category_stats(cat,sub,cover_photo,cover_weight_q,cover_imported) values(?1,?2,?3,?4,?5)
         on conflict(cat,sub) do update set cover_photo=excluded.cover_photo, cover_weight_q=excluded.cover_weight_q, cover_imported=excluded.cover_imported
         where cover_photo is null or (excluded.cover_weight_q,excluded.cover_imported,excluded.cover_photo) > (cover_weight_q,cover_imported,cover_photo)",
    )?;
    for ((cat, sub), wq) in cats {
        cat_upd.execute(params![cat, sub, photo.id, wq, photo.imported])?;
    }
    Ok(())
}

pub fn finish_source_remove_covers(tx: &Connection, source_id: i64) -> Result<()> {
    let broken_tags: Vec<i64> = tx
        .prepare(
            "select ts.tid from tag_stats ts join photos p on p.id=ts.cover_photo join folders f on f.id=p.folder where f.source=?",
        )?
        .query_map([source_id], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for tid in broken_tags {
        recompute_tag_cover(tx, tid)?;
    }
    let broken_cats: Vec<(String, String)> = tx
        .prepare(
            "select cs.cat, cs.sub from category_stats cs join photos p on p.id=cs.cover_photo join folders f on f.id=p.folder where f.source=?",
        )?
        .query_map([source_id], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (cat, sub) in broken_cats {
        recompute_category_cover(tx, &cat, &sub)?;
    }
    refresh_folder_stats_for_source(tx, source_id)?;
    Ok(())
}

pub fn rebuild_category_stats(tx: &Connection) -> Result<()> {
    tx.execute("delete from category_stats", [])?;
    tx.execute(
        "insert into category_stats(cat, sub, photo_count)
         select c.cat, '', count(distinct a.photo)
         from categories c join tags t on t.tid=c.tid join assignments a on a.tid=c.tid join photos p on p.id=a.photo
         where t.hidden=0 and a.weight_q is not null and p.archived=0 and p.missing=0 and p.recycled=0
         group by c.cat",
        [],
    )?;
    tx.execute(
        "insert into category_stats(cat, sub, photo_count)
         select c.cat, c.sub, count(distinct a.photo)
         from categories c join tags t on t.tid=c.tid join assignments a on a.tid=c.tid join photos p on p.id=a.photo
         where t.hidden=0 and a.weight_q is not null and p.archived=0 and p.missing=0 and p.recycled=0
         group by c.cat, c.sub",
        [],
    )?;
    let cat_keys: Vec<(String, String)> = tx
        .prepare("select cat, sub from category_stats where photo_count>0")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (cat, sub) in cat_keys {
        recompute_category_cover(tx, &cat, &sub)?;
    }
    Ok(())
}

pub fn rebuild_all_stats(tx: &Connection) -> Result<()> {
    populate_folder_stats(tx, None)?;
    tx.execute("delete from tag_stats", [])?;
    tx.execute(
        "insert into tag_stats(tid, photo_count)
         select t.tid, coalesce(agg.cnt, 0)
         from tags t
         left join (
            select a.tid as tid, count(*) as cnt
            from assignments a join photos p on p.id=a.photo
            where a.weight_q is not null and p.archived=0 and p.missing=0 and p.recycled=0
            group by a.tid
         ) agg on agg.tid=t.tid",
        [],
    )?;
    let non_zero_tids: Vec<i64> = tx
        .prepare("select ts.tid from tag_stats ts join tags t on t.tid=ts.tid where ts.photo_count>0 and t.hidden=0")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for tid in non_zero_tids {
        recompute_tag_cover(tx, tid)?;
    }
    rebuild_category_stats(tx)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{CURRENT_SCHEMA_VERSION, configure_write_db, migrate_if_needed};

    #[test]
    fn v0_to_v2_migration_preserves_all_data_and_stats() {
        let mut db = Connection::open_in_memory().unwrap();
        configure_write_db(&db).unwrap();
        db.execute_batch(
            "create table settings(key text primary key, val text not null);
             insert into settings values('revision','5'),('sharing','0'),('keepRunning','0');
             create table identity(id integer primary key, cert blob not null, key blob not null);
             create table devices(id text primary key, name text not null, token_digest text not null unique);
             create table sources(id integer primary key, path text collate nocase unique not null, label text not null, auto_tag integer not null, auto_vector integer not null);
             create table folders(id integer primary key, source integer not null references sources(id), rel text not null, unique(source,rel));
             create table photos(
               id integer primary key autoincrement, folder integer not null references folders(id),
               path text collate nocase not null unique, name text not null, width integer not null, height integer not null,
               bytes integer not null, format text not null, mtime integer not null, imported integer not null,
               version integer not null default 1, favorite integer not null default 0, recycled integer not null default 0,
               missing integer not null default 0, pack integer, off integer, len integer, thumb_version integer not null default 0,
               cl_done integer not null default 0, vector blob
             );
             create table tags(id text primary key, name text not null, aliases text not null default '', hidden integer not null default 0, bookmark integer not null default 0, version integer not null default 1);
             create table categories(tag text not null references tags(id), cat text not null, sub text not null, primary key(tag,cat,sub));
             create table assignments(photo integer not null references photos(id) on delete cascade, tag text not null references tags(id), score real, manual integer not null default 0, primary key(photo,tag));
             create view effective as select a.photo,a.tag,a.score,a.manual,case when a.manual=1 then 1.0 else a.score end weight from assignments a join tags t on t.id=a.tag where t.hidden=0 and a.manual>=0 and (a.manual=1 or a.score is not null);
             create table tasks(id integer primary key, source integer not null references sources(id), state text not null, scanned integer not null default 0, imported integer not null default 0, skipped integer not null default 0, thumbs integer not null default 0, tags integer not null default 0, vectors integer not null default 0, failed integer not null default 0, error text not null default '');
             create table requests(client text not null, key text not null, hash text not null, result text not null, primary key(client,key));
             create table covers(scope text not null, kind text not null, id text not null, photo integer not null, primary key(scope,kind,id));
             create table random_sessions(seed text primary key, scope text not null, created integer not null);
             create table random_items(seed text not null references random_sessions(seed) on delete cascade, position integer not null, photo integer not null references photos(id) on delete cascade, score real, primary key(seed,position));
             create table tombstones(photo integer primary key, revision integer not null);
             create table task_errors(id integer primary key autoincrement, task integer not null references tasks(id) on delete cascade, path text not null, message text not null, created_at integer not null);",
        )
        .unwrap();

        db.execute("insert into sources(id,path,label,auto_tag,auto_vector) values(1,'C:\\pics','Pics',1,0)", []).unwrap();
        db.execute("insert into folders(id,source,rel) values(10,1,'')", []).unwrap();
        db.execute(
            "insert into photos(id,folder,path,name,width,height,bytes,format,mtime,imported,favorite,recycled,pack,off,len,thumb_version,cl_done)
             values(101,10,'C:\\pics\\a.jpg','a.jpg',800,600,1234,'jpeg',1,1000,1,0,0,0,100,1,1),
                   (102,10,'C:\\pics\\b.png','b.png',800,600,1234,'png',1,2000,0,999,0,100,100,1,1)",
            [],
        ).unwrap();
        db.execute("insert into tags(id,name,hidden,bookmark) values('cat','猫',0,555),('rating:s','安全',1,0),('sky','天空',0,0)", []).unwrap();
        db.execute("insert into categories(tag,cat,sub) values('cat','物体','动植物'),('sky','场景','天空'),('rating:s','构图','质量')", []).unwrap();
        db.execute("insert or ignore into assignments(photo,tag,score,manual) values(101,'cat',0.85,0),(101,'sky',null,1),(101,'rating:s',0.99,0),(102,'cat',0.95,0)", []).unwrap();

        migrate_if_needed(&mut db).unwrap();

        let ver: i64 = db.query_row("pragma user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(ver, CURRENT_SCHEMA_VERSION);
        let spec: i64 = db.query_row("select thumb_spec from photos where id=101", [], |r| r.get(0)).unwrap();
        assert_eq!(spec, 1);

        let (active, trash, tagged): (i64, i64, i64) = db
            .query_row("select active_count, trash_count, tagged_count from folder_stats where folder=10", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap();
        assert_eq!((active, trash, tagged), (1, 1, 1));

        let (cat_cnt, cat_cov): (i64, Option<i64>) = db
            .query_row("select ts.photo_count, ts.cover_photo from tag_stats ts join tags t on t.tid=ts.tid where t.id='cat'", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!((cat_cnt, cat_cov), (1, Some(101)));

        let sky_wq: Option<i64> = db
            .query_row("select a.weight_q from assignments a join tags t on t.tid=a.tid where a.photo=101 and t.id='sky'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(sky_wq, Some(10001));

        let fts_hits: i64 = db
            .query_row("select count(*) from photos_name_fts where photos_name_fts match '\"a.j\"'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(fts_hits, 1);
    }

    #[test]
    fn stats_invariants_across_mutations() {
        let mut db = Connection::open_in_memory().unwrap();
        configure_write_db(&db).unwrap();
        migrate_if_needed(&mut db).unwrap();
        db.execute("insert into sources(id,path,label,auto_tag,auto_vector) values(1,'/s','S',1,0)", []).unwrap();
        db.execute("insert into folders(id,source,rel) values(1,1,'')", []).unwrap();
        ensure_folder_stats_row(&db, 1).unwrap();
        db.execute(
            "insert into photos(id,folder,path,name,width,height,bytes,format,mtime,imported,thumb_version,cl_done)
             values(1,1,'/s/1.jpg','1.jpg',100,100,50,'jpeg',1,100,1,1),
                   (2,1,'/s/2.jpg','2.jpg',100,100,50,'jpeg',1,200,1,1)",
            [],
        ).unwrap();
        db.execute("insert into tags(tid,id,name,hidden) values(1,'t1','T1',0),(2,'t2','T2',0)", []).unwrap();
        db.execute("insert into categories(tid,cat,sub) values(1,'C','S1'),(2,'C','S1')", []).unwrap();
        db.execute("insert into assignments(photo,tid,score_q,manual,weight_q) values(1,1,9000,0,9000),(1,2,8000,0,8000),(2,1,7000,0,7000)", []).unwrap();
        rebuild_all_stats(&db).unwrap();

        let cat_cnt: i64 = db.query_row("select photo_count from category_stats where cat='C' and sub='S1'", [], |r| r.get(0)).unwrap();
        assert_eq!(cat_cnt, 2);
        let t1_cov: i64 = db.query_row("select cover_photo from tag_stats where tid=1", [], |r| r.get(0)).unwrap();
        assert_eq!(t1_cov, 1);

        let p1 = load_photo_state(&db, 1).unwrap().unwrap();
        apply_folder_delta(&db, Some(&p1), None).unwrap();
        let active_cnt: i64 = db.query_row("select active_count from folder_stats where folder=1", [], |r| r.get(0)).unwrap();
        assert_eq!(active_cnt, 1);
    }
}
