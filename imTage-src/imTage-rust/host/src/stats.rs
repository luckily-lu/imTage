use crate::store::Host;
use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::HashMap;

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
    pub fn from_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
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
    }

    #[inline]
    pub fn is_visible(&self) -> bool {
        self.archived == 0 && self.missing == 0 && self.recycled == 0
    }

    fn folder_cover(&self) -> Option<(i64, i64, i64, i64)> {
        self.is_visible().then_some((self.folder, self.imported, self.id, self.thumb_version))
    }
}

#[derive(Default, PartialEq)]
struct FolderDelta {
    active: i64,
    trash: i64,
    missing: i64,
    archived: i64,
    archived_tagged: i64,
    archived_fav: i64,
    tagged: i64,
    pending: i64,
    failed: i64,
    ignored: i64,
    cover_changed: bool,
}

impl FolderDelta {
    fn adjust(&mut self, p: &PhotoState, sign: i64) {
        if p.archived == 1 {
            self.archived += sign;
            self.archived_tagged += sign * i64::from(p.cl_done == 1);
            self.archived_fav += sign * i64::from(p.favorite == 1);
        } else if p.missing == 1 {
            self.missing += sign;
        } else if p.recycled > 0 {
            self.trash += sign;
        } else if p.is_visible() {
            self.active += sign;
            self.tagged += sign * i64::from(p.cl_done == 1);
            self.pending += sign * i64::from(p.cl_done == 0);
            self.failed += sign * i64::from(p.cl_done == -1);
            self.ignored += sign * i64::from(p.cl_done == -2);
        }
    }
}

pub fn load_photo_state(tx: &Connection, id: i64) -> Result<Option<PhotoState>> {
    Ok(tx
        .prepare_cached(
            "select id, folder, archived, missing, recycled, favorite, cl_done, imported, thumb_version
             from photos where id=?",
        )?
        .query_row([id], PhotoState::from_row)
        .optional()?)
}

pub fn ensure_folder_stats_row(tx: &Connection, folder: i64) -> Result<()> {
    tx.prepare_cached("insert or ignore into folder_stats(folder) values(?)")?
        .execute([folder])?;
    Ok(())
}

fn update_folder_delta_row(tx: &Connection, folder: i64, d: FolderDelta) -> Result<()> {
    if d != FolderDelta::default() {
        ensure_folder_stats_row(tx, folder)?;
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
                failed_count = max(0, failed_count + ?9),
                ignored_count = max(0, ignored_count + ?10)
             where folder = ?11",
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
            d.ignored,
            folder,
        ])?;
        if d.cover_changed {
            recompute_folder_cover(tx, folder)?;
        }
    }
    Ok(())
}

fn recompute_folder_cover(tx: &Connection, folder: i64) -> Result<()> {
    let (id, imported, thumb): (Option<i64>, i64, i64) = tx
        .prepare_cached(
            "select id, imported, thumb_version from photos
             where folder=? and archived=0 and recycled=0 and missing=0 and thumb_version>0
             order by imported desc, id desc limit 1",
        )?
        .query_row([folder], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .optional()?.unwrap_or_default();
    tx.prepare_cached("update folder_stats set cover_photo=?, cover_imported=?, cover_thumb=? where folder=?")?
        .execute(params![id, imported, thumb, folder])?;
    Ok(())
}

type Cover = (i64, i64, i64); // weight, imported, photo

#[derive(Default)]
struct TagDelta {
    count: i64,
    best: Option<Cover>,
    demoted: Vec<i64>,
}

impl TagDelta {
    fn observe(&mut self, p: &PhotoState, old: Option<i64>, new: Option<i64>) {
        self.count += i64::from(new.is_some()) - i64::from(old.is_some());
        let eligible = new.filter(|_| p.thumb_version > 0);
        if eligible < old {
            self.demoted.push(p.id);
        }
        if let Some(weight) = eligible {
            self.best = self.best.max(Some((weight, p.imported, p.id)));
        }
    }

    fn cover(&self, current: Option<Cover>) -> CoverOp {
        if let Some(best) = self.best.filter(|&b| Some(b) > current)
            && !self.demoted.contains(&best.2)
        {
            return CoverOp::Replace(best);
        }
        if current.is_some_and(|c| self.demoted.contains(&c.2))
            || self.best.is_some_and(|b| self.demoted.contains(&b.2))
        {
            return CoverOp::Recompute;
        }
        CoverOp::Keep
    }
}

enum CoverOp {
    Keep,
    Recompute,
    Replace(Cover),
}

fn current_cover(row: &rusqlite::Row<'_>) -> rusqlite::Result<Option<Cover>> {
    let photo: Option<i64> = row.get(2)?;
    photo.map(|id| Ok((row.get(0)?, row.get(1)?, id))).transpose()
}

#[derive(Default)]
pub struct StatsBatch {
    tags: HashMap<i64, TagDelta>,
    categories: HashMap<(String, String), TagDelta>,
    folders: HashMap<i64, FolderDelta>,
}

impl StatsBatch {
    // Only the final counts and covers are visible when the surrounding transaction commits.
    pub fn flush(self, tx: &Connection) -> Result<()> {
        for (folder, delta) in self.folders {
            update_folder_delta_row(tx, folder, delta)?;
        }
        if !self.tags.is_empty() {
            let mut update = tx.prepare_cached(
                "insert into tag_stats(tid,photo_count) values(?1,max(0,?2))
                 on conflict(tid) do update set photo_count=max(0,photo_count+?2)
                 returning cover_weight_q,cover_imported,cover_photo",
            )?;
            for (tid, delta) in self.tags {
                let current = update.query_row(params![tid, delta.count], current_cover)?;
                match delta.cover(current) {
                    CoverOp::Keep => {}
                    CoverOp::Recompute => recompute_tag_cover(tx, tid)?,
                    CoverOp::Replace((weight, imported, id)) => {
                        tx.prepare_cached("update tag_stats set cover_photo=?, cover_weight_q=?, cover_imported=? where tid=?")?
                            .execute(params![id, weight, imported, tid])?;
                    }
                }
            }
        }
        // A category's best photo is derived from its tags, so finish all tags first.
        if !self.categories.is_empty() {
            let mut update = tx.prepare_cached(
                "insert into category_stats(cat,sub,photo_count) values(?1,?2,max(0,?3))
                 on conflict(cat,sub) do update set photo_count=max(0,photo_count+?3)
                 returning cover_weight_q,cover_imported,cover_photo",
            )?;
            for ((cat, sub), delta) in self.categories {
                let current = update.query_row(params![cat, sub, delta.count], current_cover)?;
                match delta.cover(current) {
                    CoverOp::Keep => {}
                    CoverOp::Recompute => recompute_category_cover(tx, &cat, &sub)?,
                    CoverOp::Replace((weight, imported, id)) => {
                        tx.prepare_cached(
                            "update category_stats set cover_photo=?, cover_weight_q=?, cover_imported=? where cat=? and sub=?",
                        )?.execute(params![id, weight, imported, cat, sub])?;
                    }
                }
            }
        }
        Ok(())
    }

    // The partial by_active_folder_cover index gives the final cover in one seek per folder.
    pub fn edit_folder(&mut self, old: Option<&PhotoState>, new: Option<&PhotoState>) {
        let changed = old.and_then(PhotoState::folder_cover) != new.and_then(PhotoState::folder_cover);
        for (photo, sign) in [(old, -1), (new, 1)] {
            if let Some(p) = photo {
                let d = self.folders.entry(p.folder).or_default();
                d.adjust(p, sign);
                d.cover_changed |= changed;
            }
        }
    }

    pub fn add_fresh(&mut self, folder: i64) {
        let d = self.folders.entry(folder).or_default();
        d.active += 1;
        d.pending += 1;
        d.cover_changed = true;
    }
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
    let (id, weight, imported): (Option<i64>, i64, i64) = tx
        .prepare_cached(
            "select a.photo, a.weight_q, p.imported
             from assignments a cross join photos p on p.id=a.photo
             where a.tid=? and a.weight_q is not null
               and p.archived=0 and p.missing=0 and p.recycled=0 and p.thumb_version>0
             order by a.weight_q desc, p.imported desc, a.photo desc limit 1",
        )?
        .query_row([tid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .optional()?.unwrap_or_default();
    tx.prepare_cached("update tag_stats set cover_photo=?, cover_weight_q=?, cover_imported=? where tid=?")?
        .execute(params![id, weight, imported, tid])?;
    Ok(())
}

pub fn recompute_category_cover(tx: &Connection, cat: &str, sub: &str) -> Result<()> {
    let (id, weight, imported): (Option<i64>, i64, i64) = tx
        .prepare_cached(
            "select ts.cover_photo, ts.cover_weight_q, ts.cover_imported
             from tag_stats ts
             cross join tags t on t.tid=ts.tid
             cross join categories c on c.tid=ts.tid
             where ts.cover_photo is not null and t.hidden=0 and c.cat=?1 and (?2='' or c.sub=?2)
             order by ts.cover_weight_q desc, ts.cover_imported desc, ts.cover_photo desc limit 1",
        )?
        .query_row(params![cat, sub], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .optional()?.unwrap_or_default();
    tx.prepare_cached(
        "update category_stats set cover_photo=?, cover_weight_q=?, cover_imported=? where cat=? and sub=?",
    )?.execute(params![id, weight, imported, cat, sub])?;
    Ok(())
}

fn category_weights(
    host: &Host,
    tx: &Connection,
    tags: &[(i64, i64)],
) -> Result<HashMap<(String, String), i64>> {
    let mut weights: HashMap<_, i64> = HashMap::with_capacity(tags.len().min(64));
    let mut observe = |cats: &[(String, String)], weight: i64| {
        for (cat, sub) in cats {
            weights
                .entry((cat.clone(), String::new()))
                .and_modify(|w| *w = (*w).max(weight))
                .or_insert(weight);
            if !sub.is_empty() {
                weights
                    .entry((cat.clone(), sub.clone()))
                    .and_modify(|w| *w = (*w).max(weight))
                    .or_insert(weight);
            }
        }
    };
    let mut misses = Vec::new();
    {
        let cache = host.tid_cats.read().unwrap();
        for &(tid, weight) in tags {
            if let Some(cats) = cache.get(&tid) {
                observe(cats, weight);
            } else {
                misses.push((tid, weight));
            }
        }
    }
    for (tid, weight) in misses {
        observe(&host.categories_for_tid(tx, tid)?, weight);
    }
    Ok(weights)
}

impl StatsBatch {
    // Single-tag edits need only the maximum weight among the other tags on this photo
    // in each affected category. Resolve all SQL before recording a savepoint's changes.
    pub fn edit_tag(
        &mut self, host: &Host, tx: &Connection, photo: &PhotoState,
        tid: i64, old: Option<i64>, new: Option<i64>,
    ) -> Result<()> {
        if old == new || !photo.is_visible() {
            return Ok(());
        }
        let hidden: bool = tx.prepare_cached("select hidden!=0 from tags where tid=?")?
            .query_row([tid], |r| r.get(0))?;
        if hidden {
            return Ok(());
        }
        let cats = host.categories_for_tid(tx, tid)?;
        let mut others = HashMap::with_capacity(cats.len() * 2);
        let mut stmt = tx.prepare_cached(
            "select max(a.weight_q)
             from assignments a cross join tags t on t.tid=a.tid cross join categories c on c.tid=a.tid
             where a.photo=?1 and a.tid!=?2 and a.weight_q is not null and t.hidden=0
               and c.cat=?3 and (?4='' or c.sub=?4)",
        )?;
        for (cat, sub) in cats.iter() {
            let branches: &[&str] = if sub.is_empty() { &[""] } else { &["", sub.as_str()] };
            for &branch in branches {
                if let std::collections::hash_map::Entry::Vacant(e) = others.entry((cat.as_str(), branch)) {
                    let weight: Option<i64> = stmt.query_row(params![photo.id, tid, cat, branch], |r| r.get(0))?;
                    e.insert(weight);
                }
            }
        }
        self.tags.entry(tid).or_default().observe(photo, old, new);
        for ((cat, sub), weight) in others {
            let (before, after) = (weight.max(old), weight.max(new));
            if before != after {
                self.categories.entry((cat.to_owned(), sub.to_owned())).or_default().observe(photo, before, after);
            }
        }
        Ok(())
    }

    pub fn edit_photo(
        &mut self, host: &Host, tx: &Connection, photo: &PhotoState,
        old: &[(i64, i64)], new: &[(i64, i64)],
    ) -> Result<()> {
        if old == new {
            return Ok(());
        }
        let before = category_weights(host, tx, old)?;
        let after = category_weights(host, tx, new)?;
        record_changes(&mut self.categories, photo, before, after);
        record_changes(&mut self.tags, photo, old.iter().copied().collect(), new.iter().copied());
        Ok(())
    }

    pub fn refresh_covers(&mut self, host: &Host, tx: &Connection, photo: &PhotoState) -> Result<()> {
        if photo.is_visible() && photo.thumb_version > 0 {
            let tags = load_effective_photo_tags(tx, photo.id)?;
            for (key, w) in category_weights(host, tx, &tags)? {
                self.categories.entry(key).or_default().observe(photo, Some(w), Some(w));
            }
            for (tid, w) in tags {
                self.tags.entry(tid).or_default().observe(photo, Some(w), Some(w));
            }
        }
        Ok(())
    }
}

fn record_changes<K: std::hash::Hash + Eq>(
    changes: &mut HashMap<K, TagDelta>, photo: &PhotoState,
    mut before: HashMap<K, i64>, after: impl IntoIterator<Item = (K, i64)>,
) {
    for (key, weight) in after {
        let old = before.remove(&key);
        if old != Some(weight) {
            changes.entry(key).or_default().observe(photo, old, Some(weight));
        }
    }
    for (key, old) in before {
        changes.entry(key).or_default().observe(photo, Some(old), None);
    }
}

fn populate_folder_stats(tx: &Connection, source_id: Option<i64>) -> Result<()> {
    const SELECT_BASE: &str = "insert into folder_stats(
            folder, active_count, trash_count, missing_count,
            archived_count, archived_tagged, archived_fav,
            tagged_count, pending_count, failed_count, ignored_count,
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
                count(case when p.archived=0 and p.missing=0 and p.recycled=0 and p.cl_done=-2 then 1 end),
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
             where f.source=? and p.archived=0 and p.missing=0 and p.recycled=0 and a.weight_q is not null and t.hidden=0 and c.sub!=''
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
         where t.hidden=0 and a.weight_q is not null and p.archived=0 and p.missing=0 and p.recycled=0 and c.sub!=''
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

        // Demote the leading tag while its photo still leads the category via another tag.
        // A later equal weight from a newer photo must win the category tie.
        let p1 = load_photo_state(&db, 1).unwrap().unwrap();
        let p2 = load_photo_state(&db, 2).unwrap().unwrap();
        let cat = ("C".to_owned(), "S1".to_owned());
        let mut batch = StatsBatch::default();
        batch.tags.entry(1).or_default().observe(&p1, Some(9000), Some(6000));
        batch.tags.entry(1).or_default().observe(&p2, Some(7000), Some(8000));
        let delta = batch.categories.entry(cat).or_default();
        delta.observe(&p1, Some(9000), Some(8000));
        delta.observe(&p2, Some(7000), Some(8000));
        db.execute("update assignments set weight_q=case photo when 1 then 6000 else 8000 end where tid=1", []).unwrap();
        batch.flush(&db).unwrap();
        let covers = || db.query_row(
            "select t.photo_count,t.cover_photo,c.photo_count,c.cover_photo,c.cover_weight_q
             from tag_stats t,category_stats c where t.tid=1 and c.cat='C' and c.sub='S1'",
            [], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?, r.get::<_, i64>(4)?)),
        ).unwrap();
        let incremental = covers();
        assert_eq!(incremental, (2, 2, 2, 2, 8000));
        rebuild_all_stats(&db).unwrap();
        assert_eq!(incremental, covers());
        db.execute("update photos set recycled=1 where id=1", []).unwrap();
        let mut batch = StatsBatch::default();
        let trashed = load_photo_state(&db, 1).unwrap().unwrap();
        batch.edit_folder(Some(&p1), Some(&trashed));
        batch.flush(&db).unwrap();
        let active_cnt: i64 = db.query_row("select active_count from folder_stats where folder=1", [], |r| r.get(0)).unwrap();
        assert_eq!(active_cnt, 1);
    }
}
