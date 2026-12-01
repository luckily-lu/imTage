use crate::{
    import::{self, CURRENT_THUMB_SPEC, pack_path, thumb_worker_count},
    store::{Host, Shared, bump, setting},
};
use anyhow::{Result, bail};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, RecvTimeoutError},
    },
    time::{Duration, Instant},
};

const FETCH_CHUNK: i64 = 512;
const COMMIT_BATCH: usize = 128;

#[derive(Clone, Copy, PartialEq, Eq)]
enum State {
    Idle,
    Running,
    Pausing,
    Paused,
    Cleaning,
    Done,
    Error,
}

impl State {
    fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Running => "running",
            Self::Pausing => "pausing",
            Self::Paused => "paused",
            Self::Cleaning => "cleaning",
            Self::Done => "done",
            Self::Error => "error",
        }
    }

    fn is_active(self) -> bool {
        matches!(self, Self::Running | Self::Pausing | Self::Cleaning)
    }
}

struct Inner {
    state: State,
    workers: usize,
    session_processed: u64,
    session_succeeded: u64,
    session_failed: u64,
    session_skipped: u64,
    started_at: Option<Instant>,
    pruned_packs: u64,
    reclaimed_bytes: u64,
    error: String,
    pause_flag: Option<Arc<AtomicBool>>,
}

impl Default for Inner {
    fn default() -> Self {
        Self {
            state: State::Idle,
            workers: thumb_worker_count(),
            session_processed: 0,
            session_succeeded: 0,
            session_failed: 0,
            session_skipped: 0,
            started_at: None,
            pruned_packs: 0,
            reclaimed_bytes: 0,
            error: String::new(),
            pause_flag: None,
        }
    }
}

pub struct ThumbRebuilder {
    inner: Mutex<Inner>,
}

struct RebuildJob {
    id: i64,
    path: PathBuf,
    bytes: i64,
    mtime: i64,
}

enum RebuildOutcome {
    Ready {
        id: i64,
        bytes: i64,
        mtime: i64,
        webp: Vec<u8>,
    },
    Skipped,
    Failed,
}

fn parse_pack_index(file_name: &str) -> Option<i64> {
    let rest = file_name.strip_prefix("thumb-")?.strip_suffix(".pack")?;
    rest.parse::<i64>().ok().filter(|&n| n >= 0)
}

pub fn count_orphan_packs(db: &Connection, data_dir: &Path) -> Result<(u64, u64)> {
    let packs_dir = data_dir.join("packs");
    let Ok(entries) = std::fs::read_dir(&packs_dir) else {
        return Ok((0, 0));
    };
    let next_pack = setting(db, "next_pack")
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    let active: HashSet<i64> = db
        .prepare("select distinct pack from photos where pack is not null")?
        .query_map([], |r| r.get::<_, i64>(0))?
        .collect::<rusqlite::Result<HashSet<_>>>()?;
    let mut count = 0u64;
    let mut bytes = 0u64;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        let Some(idx) = parse_pack_index(name_str) else {
            continue;
        };
        if idx < next_pack && !active.contains(&idx) {
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    count += 1;
                    bytes = bytes.saturating_add(meta.len());
                }
            }
        }
    }
    Ok((count, bytes))
}

pub fn prune_unused_packs_with_db(db: &mut Connection, data_dir: &Path) -> Result<(u64, u64)> {
    let packs_dir = data_dir.join("packs");
    let Ok(entries) = std::fs::read_dir(&packs_dir) else {
        return Ok((0, 0));
    };
    let next_pack = setting(db, "next_pack")
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    let active: HashSet<i64> = db
        .prepare("select distinct pack from photos where pack is not null")?
        .query_map([], |r| r.get::<_, i64>(0))?
        .collect::<rusqlite::Result<HashSet<_>>>()?;

    let mut removed_packs = Vec::new();
    let mut reclaimed = 0u64;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        let Some(idx) = parse_pack_index(name_str) else {
            continue;
        };
        if idx < next_pack && !active.contains(&idx) {
            let path = pack_path(data_dir, idx);
            let len = path.metadata().map(|m| m.len()).unwrap_or(0);
            if std::fs::remove_file(&path).is_ok() {
                removed_packs.push(idx);
                reclaimed = reclaimed.saturating_add(len);
            }
        }
    }
    if !removed_packs.is_empty() {
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        {
            let mut stmt = tx.prepare("delete from pack_meta where pack=?")?;
            for idx in &removed_packs {
                stmt.execute([idx])?;
            }
        }
        tx.commit()?;
    }
    Ok((removed_packs.len() as u64, reclaimed))
}

fn query_spec_counts(db: &Connection) -> Result<(i64, i64)> {
    let pending: i64 = db.query_row(
        "select count(*) from photos where archived=0 and missing=0 and thumb_spec < ?",
        [CURRENT_THUMB_SPEC],
        |r| r.get(0),
    )?;
    let upgraded: i64 = db.query_row(
        "select count(*) from photos where archived=0 and missing=0 and thumb_spec >= ?",
        [CURRENT_THUMB_SPEC],
        |r| r.get(0),
    )?;
    Ok((pending, upgraded))
}

impl ThumbRebuilder {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(Inner::default()),
        }
    }

    pub fn brief(&self, db: &Connection, data_dir: &Path) -> Result<Value> {
        let (pending, upgraded) = query_spec_counts(db)?;
        let (orphan_packs, orphan_bytes) = count_orphan_packs(db, data_dir)?;
        let st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let (rate, eta) = compute_rate_eta(&st, pending);
        Ok(json!({
            "state": st.state.as_str(),
            "spec": CURRENT_THUMB_SPEC,
            "pending": pending,
            "upgraded": upgraded,
            "workers": st.workers,
            "sessionProcessed": st.session_processed,
            "sessionSucceeded": st.session_succeeded,
            "sessionFailed": st.session_failed,
            "sessionSkipped": st.session_skipped,
            "ratePerSec": rate,
            "etaSeconds": eta,
            "prunedPacks": st.pruned_packs,
            "reclaimedBytes": st.reclaimed_bytes,
            "orphanPacks": orphan_packs,
            "orphanBytes": orphan_bytes,
            "error": st.error,
        }))
    }

    pub fn status(&self, host: &Host) -> Result<Value> {
        let db = host.read_db()?;
        self.brief(&db, &host.data)
    }

    pub fn start(&self, host: Shared, workers: Option<usize>) -> Result<Value> {
        let pause_flag = {
            let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if st.state.is_active() {
                drop(st);
                return self.status(&host);
            }
            let flag = Arc::new(AtomicBool::new(false));
            st.state = State::Running;
            st.workers = workers
                .map(|w| w.clamp(1, 16))
                .unwrap_or_else(thumb_worker_count);
            st.session_processed = 0;
            st.session_succeeded = 0;
            st.session_failed = 0;
            st.session_skipped = 0;
            st.started_at = Some(Instant::now());
            st.error.clear();
            st.pause_flag = Some(flag.clone());
            flag
        };

        let workers_num = self
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .workers;
        let host_bg = host.clone();
        std::thread::Builder::new()
            .name("thumb-rebuild".into())
            .spawn(move || {
                run_rebuild(host_bg, workers_num, pause_flag);
            })?;

        self.status(&host)
    }

    pub fn pause(&self, host: &Host) -> Result<Value> {
        {
            let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if st.state == State::Running {
                st.state = State::Pausing;
                if let Some(flag) = &st.pause_flag {
                    flag.store(true, Ordering::Release);
                }
            }
        }
        self.status(host)
    }

    pub fn prune(&self, host: &Host) -> Result<Value> {
        {
            let st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if st.state.is_active() {
                bail!("缩略图重建进行中，请先暂停后再清理旧数据卷");
            }
        }
        let (pruned, reclaimed) = {
            // Keep lock order consistent with import.rs: db first, then pack_writer.
            let mut db = host.db()?;
            let _pw = host.pack_writer.lock().unwrap();
            prune_unused_packs_with_db(&mut db, &host.data)?
        };
        {
            let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.pruned_packs = st.pruned_packs.saturating_add(pruned);
            st.reclaimed_bytes = st.reclaimed_bytes.saturating_add(reclaimed);
        }
        let mut out = self.status(host)?;
        out["lastPrunedPacks"] = json!(pruned);
        out["lastReclaimedBytes"] = json!(reclaimed);
        Ok(out)
    }
}

fn compute_rate_eta(st: &Inner, pending: i64) -> (f64, Option<u64>) {
    if !st.state.is_active() || st.session_processed == 0 {
        return (0.0, None);
    }
    let Some(started) = st.started_at else {
        return (0.0, None);
    };
    let elapsed = started.elapsed().as_secs_f64();
    if elapsed < 0.2 {
        return (0.0, None);
    }
    let rate = (st.session_processed as f64 / elapsed * 10.0).round() / 10.0;
    let eta = if rate > 0.1 && pending > 0 {
        Some((pending as f64 / rate).ceil() as u64)
    } else {
        None
    };
    (rate, eta)
}

fn run_rebuild(host: Shared, workers: usize, pause_flag: Arc<AtomicBool>) {
    let result = run_rebuild_inner(&host, workers, &pause_flag);
    let paused = pause_flag.load(Ordering::Acquire) || *host.shutdown.borrow();

    match result {
        Ok(completed_all) => {
            if paused {
                let mut st = host.thumb_rebuilder.inner.lock().unwrap_or_else(|e| e.into_inner());
                st.state = State::Paused;
                st.pause_flag = None;
                return;
            }
            if completed_all {
                {
                    let mut st = host.thumb_rebuilder.inner.lock().unwrap_or_else(|e| e.into_inner());
                    st.state = State::Cleaning;
                }
                let prune_res = {
                    let db_res = host.db();
                    match db_res {
                        Ok(mut db) => {
                            let _pw = host.pack_writer.lock().unwrap();
                            prune_unused_packs_with_db(&mut db, &host.data)
                        }
                        Err(e) => Err(e),
                    }
                };
                let mut st = host.thumb_rebuilder.inner.lock().unwrap_or_else(|e| e.into_inner());
                match prune_res {
                    Ok((pruned, reclaimed)) => {
                        st.pruned_packs = st.pruned_packs.saturating_add(pruned);
                        st.reclaimed_bytes = st.reclaimed_bytes.saturating_add(reclaimed);
                        st.state = State::Done;
                    }
                    Err(e) => {
                        st.state = State::Error;
                        st.error = format!("旧数据卷清理失败: {e}");
                    }
                }
                st.pause_flag = None;
            } else {
                let mut st = host.thumb_rebuilder.inner.lock().unwrap_or_else(|e| e.into_inner());
                st.state = State::Paused;
                st.pause_flag = None;
            }
        }
        Err(e) => {
            let mut st = host.thumb_rebuilder.inner.lock().unwrap_or_else(|e| e.into_inner());
            st.state = State::Error;
            st.error = format!("{e:#}");
            st.pause_flag = None;
        }
    }
}

fn run_rebuild_inner(host: &Shared, workers: usize, pause_flag: &AtomicBool) -> Result<bool> {
    let should_stop = || pause_flag.load(Ordering::Acquire) || *host.shutdown.borrow();
    let (job_tx, job_rx) = mpsc::sync_channel::<RebuildJob>(workers * 8);
    let (res_tx, res_rx) = mpsc::sync_channel::<RebuildOutcome>(COMMIT_BATCH * 2);
    let job_rx = Arc::new(Mutex::new(job_rx));

    let mut feeder_err: Option<anyhow::Error> = None;
    let mut commit_err: Option<anyhow::Error> = None;

    std::thread::scope(|s| {
        // Stage 1: DB feeder (streams pending photo rows by id)
        let host_f = host.clone();
        let feeder = s.spawn(move || -> Result<()> {
            let mut last_id = 0i64;
            loop {
                if should_stop() {
                    break;
                }
                let rows: Vec<RebuildJob> = {
                    let db = host_f.read_db()?;
                    let mut stmt = db.prepare_cached(
                        "select id, path, bytes, mtime from photos
                         where archived=0 and missing=0 and thumb_spec < ?1 and id > ?2
                         order by id limit ?3",
                    )?;
                    stmt.query_map(params![CURRENT_THUMB_SPEC, last_id, FETCH_CHUNK], |r| {
                        Ok(RebuildJob {
                            id: r.get(0)?,
                            path: PathBuf::from(r.get::<_, String>(1)?),
                            bytes: r.get(2)?,
                            mtime: r.get(3)?,
                        })
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?
                };
                if rows.is_empty() {
                    break;
                }
                for row in rows {
                    last_id = row.id;
                    if should_stop() {
                        return Ok(());
                    }
                    if job_tx.send(row).is_err() {
                        return Ok(());
                    }
                }
            }
            Ok(())
        });

        // Stage 2: Parallel decode + CatmullRom resize + WebP method=2 workers
        for _ in 0..workers {
            let rx = job_rx.clone();
            let tx = res_tx.clone();
            s.spawn(move || loop {
                if should_stop() {
                    break;
                }
                let job = {
                    let Ok(guard) = rx.lock() else { break };
                    guard.recv()
                };
                let Ok(job) = job else { break };
                if should_stop() {
                    break;
                }
                let outcome = match import::file_stamp(&job.path) {
                    Ok((b, m)) if b == job.bytes && m == job.mtime => {
                        match import::decode_and_thumb_only(&job.path) {
                            Ok(webp) => match import::file_stamp(&job.path) {
                                Ok((b2, m2)) if b2 == job.bytes && m2 == job.mtime => {
                                    RebuildOutcome::Ready {
                                        id: job.id,
                                        bytes: job.bytes,
                                        mtime: job.mtime,
                                        webp,
                                    }
                                }
                                _ => RebuildOutcome::Skipped,
                            },
                            Err(_) => RebuildOutcome::Failed,
                        }
                    }
                    Ok(_) => RebuildOutcome::Skipped,
                    Err(_) => RebuildOutcome::Failed,
                };
                if tx.send(outcome).is_err() {
                    break;
                }
            });
        }
        drop(res_tx);

        // Stage 3: Single-writer batched pack + SQLite committer
        let flush_batch = |batch: &mut Vec<(i64, i64, i64, Vec<u8>)>,
                           d_skipped: &mut u64,
                           d_failed: &mut u64|
         -> Result<()> {
            if batch.is_empty() && *d_skipped == 0 && *d_failed == 0 {
                return Ok(());
            }
            let mut succeeded = 0u64;
            if !batch.is_empty() {
                let blobs: Vec<&[u8]> = batch.iter().map(|x| x.3.as_slice()).collect();
                let mut db = host.db()?;
                let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                let ptrs = host
                    .pack_writer
                    .lock()
                    .unwrap()
                    .append_batch(&tx, &host.data, &blobs)?;
                {
                    let mut upd = tx.prepare_cached(
                        "update photos
                         set pack=?1, off=?2, len=?3, thumb_spec=?4,
                             thumb_version=thumb_version+1, version=version+1
                         where id=?5 and bytes=?6 and mtime=?7",
                    )?;
                    let mut upd_cover = tx.prepare_cached(
                        "update folder_stats
                         set cover_thumb=(select thumb_version from photos where id=?1)
                         where cover_photo=?1",
                    )?;
                    for ((id, bytes, mtime, _), (pack, off, len)) in batch.iter().zip(ptrs.iter()) {
                        let changed = upd.execute(params![
                            pack,
                            off,
                            len,
                            CURRENT_THUMB_SPEC,
                            id,
                            bytes,
                            mtime,
                        ])?;
                        if changed > 0 {
                            upd_cover.execute([id])?;
                            succeeded += 1;
                        } else {
                            *d_skipped += 1;
                        }
                    }
                }
                if succeeded > 0 {
                    bump(&tx)?;
                }
                tx.commit()?;
                batch.clear();
            }

            let sk = std::mem::take(d_skipped);
            let fl = std::mem::take(d_failed);
            let mut st = host
                .thumb_rebuilder
                .inner
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            st.session_succeeded += succeeded;
            st.session_skipped += sk;
            st.session_failed += fl;
            st.session_processed += succeeded + sk + fl;
            Ok(())
        };

        let mut ready_batch: Vec<(i64, i64, i64, Vec<u8>)> = Vec::with_capacity(COMMIT_BATCH);
        let mut d_skipped = 0u64;
        let mut d_failed = 0u64;
        let mut last_flush = Instant::now();

        loop {
            match res_rx.recv_timeout(Duration::from_millis(250)) {
                Ok(RebuildOutcome::Ready {
                    id,
                    bytes,
                    mtime,
                    webp,
                }) => {
                    ready_batch.push((id, bytes, mtime, webp));
                    if ready_batch.len() >= COMMIT_BATCH
                        || last_flush.elapsed() >= Duration::from_millis(1200)
                    {
                        if let Err(e) = flush_batch(&mut ready_batch, &mut d_skipped, &mut d_failed)
                        {
                            commit_err = Some(e);
                            break;
                        }
                        last_flush = Instant::now();
                    }
                }
                Ok(RebuildOutcome::Skipped) => {
                    d_skipped += 1;
                    if d_skipped + d_failed >= 64
                        || last_flush.elapsed() >= Duration::from_millis(1200)
                    {
                        if let Err(e) = flush_batch(&mut ready_batch, &mut d_skipped, &mut d_failed)
                        {
                            commit_err = Some(e);
                            break;
                        }
                        last_flush = Instant::now();
                    }
                }
                Ok(RebuildOutcome::Failed) => {
                    d_failed += 1;
                    if d_skipped + d_failed >= 64
                        || last_flush.elapsed() >= Duration::from_millis(1200)
                    {
                        if let Err(e) = flush_batch(&mut ready_batch, &mut d_skipped, &mut d_failed)
                        {
                            commit_err = Some(e);
                            break;
                        }
                        last_flush = Instant::now();
                    }
                }
                Err(RecvTimeoutError::Timeout) => {
                    if !ready_batch.is_empty() || d_skipped > 0 || d_failed > 0 {
                        if let Err(e) = flush_batch(&mut ready_batch, &mut d_skipped, &mut d_failed)
                        {
                            commit_err = Some(e);
                            break;
                        }
                        last_flush = Instant::now();
                    }
                }
                Err(RecvTimeoutError::Disconnected) => {
                    if let Err(e) = flush_batch(&mut ready_batch, &mut d_skipped, &mut d_failed) {
                        commit_err = Some(e);
                    }
                    break;
                }
            }
        }

        match feeder.join() {
            Ok(Err(e)) => feeder_err = Some(e),
            Err(_) => feeder_err = Some(anyhow::anyhow!("缩略图重建读取线程异常退出")),
            Ok(Ok(())) => {}
        }
    });

    if let Some(e) = commit_err {
        return Err(e);
    }
    if let Some(e) = feeder_err {
        return Err(e);
    }
    host.checkpoint_passive();
    Ok(!should_stop())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::import::calc_waterfall_thumb_dims;
    use crate::store::set;
    use std::sync::atomic::AtomicU64;

    static SEQ: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn waterfall_thumb_dims_match_plan_a() {
        // 1:1 square -> 480x480
        assert_eq!(calc_waterfall_thumb_dims(1000, 1000), (480, 480));
        // 3:4 portrait -> 480x640
        assert_eq!(calc_waterfall_thumb_dims(1200, 1600), (480, 640));
        // 9:16 portrait -> 480x853
        assert_eq!(calc_waterfall_thumb_dims(1080, 1920), (480, 853));
        // 16:9 landscape -> 480x270 (exact cover fit, no wasted pixels)
        assert_eq!(calc_waterfall_thumb_dims(2560, 1440), (480, 270));
        // 21:9 ultrawide -> min_h=270 keeps cover sharp
        assert_eq!(calc_waterfall_thumb_dims(3440, 1440), (645, 270));
        // 32:9 superwide -> capped at max_w=960
        assert_eq!(calc_waterfall_thumb_dims(5120, 1440), (960, 270));
        // 1:4 tall strip -> capped at max_h=1440
        assert_eq!(calc_waterfall_thumb_dims(1000, 4000), (360, 1440));
        // Small image -> never upscaled
        assert_eq!(calc_waterfall_thumb_dims(300, 400), (300, 400));
    }

    #[test]
    fn prune_unused_packs_reclaims_only_unreferenced_old_packs() {
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "imtage-thumb-prune-test-{}-{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(dir.join("packs")).unwrap();
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!("schema.sql")).unwrap();

        db.execute(
            "insert into sources(id,path,label,auto_tag,auto_vector) values(1,'/s','s',0,0)",
            [],
        )
        .unwrap();
        db.execute("insert into folders(id,source,rel) values(1,1,'')", [])
            .unwrap();
        // Pack 0: unreferenced (orphan), Pack 1: referenced, Pack 2: active next_pack
        std::fs::write(pack_path(&dir, 0), vec![1u8; 4096]).unwrap();
        std::fs::write(pack_path(&dir, 1), vec![2u8; 2048]).unwrap();
        std::fs::write(pack_path(&dir, 2), vec![3u8; 1024]).unwrap();
        set(&db, "next_pack", "2").unwrap();

        db.execute(
            "insert into photos(folder,path,name,width,height,bytes,format,mtime,imported,pack,off,len,thumb_spec,thumb_version)
             values(1,'/s/a.jpg','a.jpg',100,100,100,'jpeg',1,1,1,0,2048,2,1)",
            [],
        )
        .unwrap();

        assert_eq!(count_orphan_packs(&db, &dir).unwrap(), (1, 4096));
        let (pruned, reclaimed) = prune_unused_packs_with_db(&mut db, &dir).unwrap();
        assert_eq!((pruned, reclaimed), (1, 4096));
        assert!(!pack_path(&dir, 0).exists());
        assert!(pack_path(&dir, 1).exists());
        assert!(pack_path(&dir, 2).exists());
        assert_eq!(count_orphan_packs(&db, &dir).unwrap(), (0, 0));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
