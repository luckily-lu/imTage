use crate::import::pack_path;
use crate::store::{Host, bump, set};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{self, BufReader, BufWriter, ErrorKind, Read, Seek, SeekFrom, Write},
    path::Path,
    time::UNIX_EPOCH,
};

#[derive(Clone, Debug, Default)]
pub struct CleanupProgress {
    pub running: bool,
    pub phase: &'static str,
    pub processed_packs: usize,
    pub total_packs: usize,
    pub cleared_thumbs: usize,
    pub cleared_previews: usize,
    pub reclaimed_bytes: u64,
}

impl CleanupProgress {
    pub fn to_json(&self) -> Value {
        json!({
            "running": self.running,
            "phase": self.phase,
            "processedPacks": self.processed_packs,
            "totalPacks": self.total_packs,
            "clearedThumbs": self.cleared_thumbs,
            "clearedPreviews": self.cleared_previews,
            "reclaimedBytes": self.reclaimed_bytes,
        })
    }
}

struct ProgressGuard<'a> {
    host: &'a Host,
}

impl<'a> ProgressGuard<'a> {
    fn start(host: &'a Host) -> Self {
        if let Ok(mut p) = host.missing_cleanup.lock() {
            *p = CleanupProgress {
                running: true,
                phase: "scanning",
                ..CleanupProgress::default()
            };
        }
        Self { host }
    }

    fn update(&self, f: impl FnOnce(&mut CleanupProgress)) {
        if let Ok(mut p) = self.host.missing_cleanup.lock() {
            f(&mut p);
        }
    }
}

impl Drop for ProgressGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut p) = self.host.missing_cleanup.lock() {
            p.running = false;
            p.phase = "idle";
        }
    }
}

pub fn reclaimable_summary(host: &Host, db: &Connection) -> Result<(i64, u64)> {
    let (mut count, thumb_bytes): (i64, i64) = db.query_row(
        "select count(*), coalesce(sum(coalesce(p.len, 0)), 0)
         from photos p join folders f on f.id=p.folder join sources s on s.id=f.source
         where p.archived=0 and p.missing=1
           and (p.pack is not null or p.thumb_version<>0 or p.off is not null or p.len is not null)
           and s.removed=0",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let mut bytes = u64::try_from(thumb_bytes.max(0)).unwrap_or(0);
    let preview_sizes = host.preview_cache.cached_photo_sizes();
    if !preview_sizes.is_empty() {
        let mut stmt = db.prepare_cached(
            "select (p.pack is not null or p.thumb_version<>0 or p.off is not null or p.len is not null)
             from photos p join folders f on f.id=p.folder join sources s on s.id=f.source
             where p.id=? and p.archived=0 and p.missing=1 and s.removed=0",
        )?;
        for (photo_id, size) in preview_sizes {
            if let Some(has_thumb) = stmt.query_row([photo_id], |r| r.get::<_, bool>(0)).optional()? {
                bytes = bytes.saturating_add(size);
                if !has_thumb {
                    count += 1;
                }
            }
        }
    }
    Ok((count, bytes))
}

pub fn reclaimable_by_source(host: &Host, db: &Connection) -> Result<HashMap<i64, i64>> {
    let mut counts: HashMap<i64, i64> = db
        .prepare(
            "select f.source, count(*)
             from photos p join folders f on f.id=p.folder join sources s on s.id=f.source
             where p.archived=0 and p.missing=1
               and (p.pack is not null or p.thumb_version<>0 or p.off is not null or p.len is not null)
               and s.removed=0
             group by f.source",
        )?
        .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?
        .collect::<rusqlite::Result<HashMap<_, _>>>()?;
    let preview_sizes = host.preview_cache.cached_photo_sizes();
    if !preview_sizes.is_empty() {
        let mut stmt = db.prepare_cached(
            "select f.source, (p.pack is not null or p.thumb_version<>0 or p.off is not null or p.len is not null)
             from photos p join folders f on f.id=p.folder join sources s on s.id=f.source
             where p.id=? and p.archived=0 and p.missing=1 and s.removed=0",
        )?;
        for photo_id in preview_sizes.into_keys() {
            if let Some((source_id, has_thumb)) = stmt
                .query_row([photo_id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, bool>(1)?)))
                .optional()?
            {
                if !has_thumb {
                    *counts.entry(source_id).or_insert(0) += 1;
                }
            }
        }
    }
    Ok(counts)
}

/// A replacement volume is journaled before writing it. The transaction that publishes
/// its offsets transfers that journal entry to the old volume. After a crash only an
/// unreferenced volume can be removed, whichever side of the commit survived.
pub fn reap_unused_packs(db: &Connection, dir: &Path) -> Result<u64> {
    let packs = db
        .prepare(
            "select g.pack from thumbnail_pack_gc g
         where not exists(select 1 from photos p where p.pack=g.pack)",
        )?
        .query_map([], |r| r.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut freed = 0;
    for pack in packs {
        let path = pack_path(dir, pack);
        match fs::metadata(&path) {
            Ok(meta) => {
                fs::remove_file(&path)
                    .with_context(|| format!("无法释放缩略图卷 {}", path.display()))?;
                freed += meta.len();
            }
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
        db.execute("delete from thumbnail_pack_gc where pack=?", [pack])?;
    }
    Ok(freed)
}

struct Selection {
    ids: HashSet<i64>,
    packs: BTreeSet<i64>,
    stale: Vec<i64>,
    skipped: usize,
}

fn select_missing(
    db: &Connection,
    source: Option<i64>,
    preview_ids: &HashSet<i64>,
) -> Result<Selection> {
    if let Some(id) = source {
        let exists: bool = db.query_row(
            "select exists(select 1 from sources where id=? and removed=0)",
            [id],
            |r| r.get(0),
        )?;
        ensure!(exists, "来源不存在或已移出图库");
    }
    let mut stmt = db.prepare(
        "select p.id,p.path,p.pack,(p.thumb_version<>0 or p.off is not null or p.len is not null)
         from photos p join folders f on f.id=p.folder
         join sources s on s.id=f.source where p.missing=1 and p.archived=0
         and s.removed=0 and (?1 is null or s.id=?1)",
    )?;
    let mut rows = stmt.query([source])?;
    let mut result = Selection {
        ids: HashSet::new(),
        packs: BTreeSet::new(),
        stale: Vec::new(),
        skipped: 0,
    };
    while let Some(row) = rows.next()? {
        let id: i64 = row.get(0)?;
        let pack = row.get::<_, Option<i64>>(2)?;
        let stale = row.get::<_, bool>(3)?;
        if pack.is_none() && !stale && !preview_ids.contains(&id) {
            continue;
        }
        let path: String = row.get(1)?;
        // A file can return after the rescan. An access error is not evidence of absence.
        if !matches!(Path::new(&path).try_exists(), Ok(false)) {
            result.skipped += 1;
            continue;
        }
        result.ids.insert(id);
        if let Some(pack) = pack {
            result.packs.insert(pack);
        } else if stale {
            result.stale.push(id);
        }
    }
    Ok(result)
}

fn next_pack_id(db: &Connection, dir: &Path) -> Result<i64> {
    let high: i64 = db.query_row(
        "select max(coalesce((select max(pack) from photos where pack is not null),-1),
                    coalesce((select max(pack) from pack_meta),-1),
                    coalesce((select max(pack) from thumbnail_pack_gc),-1),
                    coalesce((select cast(val as integer) from settings where key='next_pack'),0))",
        [],
        |r| r.get(0),
    )?;
    let mut next = high.checked_add(1).context("缩略图卷号溢出")?;
    while pack_path(dir, next).try_exists()? {
        next = next.checked_add(1).context("缩略图卷号溢出")?;
    }
    Ok(next)
}

fn compact_pack(
    db: &mut Connection,
    dir: &Path,
    pack: i64,
    missing: &HashSet<i64>,
) -> Result<(usize, u64)> {
    let rows = db
        .prepare("select id,off,len from photos where pack=? order by off,len,id")?
        .query_map([pack], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, Option<i64>>(1)?,
                r.get::<_, Option<i64>>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut to_reset = Vec::new();
    let mut to_keep = Vec::new();
    for (id, offset, len) in rows {
        if missing.contains(&id) {
            to_reset.push(id);
        } else {
            to_keep.push((id, offset, len));
        }
    }
    let keep = to_keep.len();
    let mut written = 0u64;
    let mut replacement_meta: Option<(i64, u64, i64, Vec<(i64, u64)>)> = None;
    if keep > 0 {
        let number = next_pack_id(db, dir)?;
        db.execute("insert into thumbnail_pack_gc(pack) values(?)", [number])?;
        let mut src = BufReader::new(File::open(pack_path(dir, pack)).context("读取共用的缩略图卷失败")?);
        let mut dst = BufWriter::new(
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(pack_path(dir, number))?,
        );
        let mut relocations = Vec::with_capacity(keep);
        for (id, offset, len) in to_keep {
            let offset = u64::try_from(offset.context("缩略图偏移缺失")?)?;
            let len = u64::try_from(len.context("缩略图长度缺失")?)?;
            ensure!(len >= 12, "缩略图记录不完整");
            if src.stream_position()? != offset {
                src.seek(SeekFrom::Start(offset))?;
            }
            let copied = io::copy(&mut src.by_ref().take(len), &mut dst)?;
            ensure!(copied == len, "缩略图卷已截断");
            relocations.push((id, written));
            written += copied;
        }
        dst.flush()?;
        dst.get_ref().sync_all()?;
        #[cfg(unix)]
        File::open(dir.join("packs"))?.sync_all()?;
        let meta = dst.get_ref().metadata()?;
        let mtime = meta.modified()?.duration_since(UNIX_EPOCH)?.as_nanos() as i64;
        replacement_meta = Some((number, meta.len(), mtime, relocations));
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut cleared = 0;
    {
        let mut reset = tx.prepare("update photos set pack=null,off=null,len=null,thumb_version=0,version=version+1 where id=?")?;
        for id in to_reset {
            cleared += reset.execute([id])?;
        }
    }
    if let Some((number, file_len, mtime, relocations)) = replacement_meta {
        {
            let mut relocate = tx.prepare("update photos set pack=?,off=? where id=?")?;
            for (id, off) in relocations {
                relocate.execute(params![number, off, id])?;
            }
        }
        tx.execute(
            "insert into pack_meta(pack,file_len,file_mtime,record_count,audited_at) values(?,?,?,?,?)",
            params![number, file_len, mtime, keep, crate::store::now()],
        )?;
        set(&tx, "next_pack", &number.to_string())?;
        tx.execute("delete from thumbnail_pack_gc where pack=?", [number])?;
    }
    tx.execute("delete from pack_meta where pack=?", [pack])?;
    tx.execute("insert or ignore into thumbnail_pack_gc(pack) values(?)", [pack])?;
    bump(&tx)?;
    tx.commit()?;
    let removed = reap_unused_packs(db, dir)?;
    Ok((cleared, removed.saturating_sub(written)))
}

fn clean(host: &Host, db: &mut Connection, source: Option<i64>) -> Result<Value> {
    let scanning: bool = db.query_row(
        "select exists(select 1 from tasks where state in ('queued','counting','running'))",
        [],
        |r| r.get(0),
    )?;
    ensure!(!scanning, "请等待重新扫描完成后再清理");
    let progress = ProgressGuard::start(host);
    let preview_ids: HashSet<i64> = host.preview_cache.cached_photo_sizes().into_keys().collect();
    let selection = select_missing(db, source, &preview_ids)?;
    let mut reclaimed = reap_unused_packs(db, &host.data)?;
    let mut thumbs = 0;
    let total_packs = selection.packs.len();
    progress.update(|p| {
        p.phase = if total_packs > 0 { "compacting" } else { "cleaning" };
        p.total_packs = total_packs;
        p.reclaimed_bytes = reclaimed;
    });
    if !selection.packs.is_empty() {
        // Stop appending to any volume being retired, including one containing only missing photos.
        let next = next_pack_id(db, &host.data)?;
        host.pack_writer.lock().unwrap().reset(next);
        set(db, "next_pack", &next.to_string())?;
        for (idx, pack) in selection.packs.into_iter().enumerate() {
            let (cleared, bytes) = compact_pack(db, &host.data, pack, &selection.ids)?;
            thumbs += cleared;
            reclaimed += bytes;
            progress.update(|p| {
                p.processed_packs = idx + 1;
                p.cleared_thumbs = thumbs;
                p.reclaimed_bytes = reclaimed;
            });
        }
    }
    if !selection.stale.is_empty() {
        // Startup audit can have already removed an invalid pack pointer.
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut leftovers = 0;
        {
            let mut stmt = tx.prepare(
                "update photos set off=null,len=null,thumb_version=0,version=version+1
                 where id=? and pack is null and (thumb_version<>0 or off is not null or len is not null)",
            )?;
            for &id in &selection.stale {
                leftovers += stmt.execute([id])?;
            }
        }
        if leftovers > 0 {
            bump(&tx)?;
        }
        tx.commit()?;
        thumbs += leftovers;
    }
    progress.update(|p| {
        p.phase = "previews";
        p.cleared_thumbs = thumbs;
        p.reclaimed_bytes = reclaimed;
    });
    let (previews, preview_bytes) = host.preview_cache.clear_photos(&selection.ids)?;
    progress.update(|p| {
        p.cleared_previews = previews;
        p.reclaimed_bytes = reclaimed + preview_bytes;
    });
    Ok(
        json!({"ok":true,"clearedThumbs":thumbs,"clearedPreviews":previews,
              "reclaimedBytes":reclaimed + preview_bytes,"skipped":selection.skipped}),
    )
}

pub fn clear(host: &Host, source: Option<i64>) -> Result<Value> {
    // The shared write connection serializes rescans, lazy repairs and concurrent cleanups.
    let mut db = host.db()?;
    let original_sync: i64 = db.pragma_query_value(None, "synchronous", |r| r.get(0))?;
    db.pragma_update(None, "synchronous", "FULL")?;
    let result = clean(host, &mut db, source);
    if result.is_err() {
        let _ = reap_unused_packs(&db, &host.data);
    }
    db.pragma_update(None, "synchronous", original_sync)?;
    result
}
