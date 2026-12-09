use crate::import::{file_stamp, verified_source};
use crate::{stats, store::*};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension, params, params_from_iter, types::Value as Sql};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    io::{BufRead, BufReader, BufWriter, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, RecvTimeoutError},
    },
    time::{Duration, Instant, UNIX_EPOCH},
};

const MAX_BATCH: usize = 8;
const RECYCLE_AFTER: u64 = 2500;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TagScope {
    AutoSources,
    AllSources,
    SingleSource(i64),
}

impl TagScope {
    fn key(self) -> String {
        match self {
            Self::AutoSources => "auto".into(),
            Self::AllSources => "all".into(),
            Self::SingleSource(id) => format!("source:{id}"),
        }
    }
}

#[derive(Clone)]
struct CurrentItem {
    id: String,
    name: String,
    folder: String,
    source_id: String,
}

#[derive(Clone)]
struct TagError {
    id: String,
    name: String,
    path: String,
    error: String,
    at: i64,
}

struct TaggerState {
    state: &'static str,
    user_paused: bool,
    thread_active: bool,
    worker_running: bool,
    scope: TagScope,
    session_started_at: Option<i64>,
    session_done: u64,
    session_failed: u64,
    recent_durations: VecDeque<f64>,
    current: Option<CurrentItem>,
    last_error: String,
    recent_errors: VecDeque<TagError>,
}

impl Default for TaggerState {
    fn default() -> Self {
        Self {
            state: "idle",
            user_paused: false,
            thread_active: false,
            worker_running: false,
            scope: TagScope::AutoSources,
            session_started_at: None,
            session_done: 0,
            session_failed: 0,
            recent_durations: VecDeque::with_capacity(40),
            current: None,
            last_error: String::new(),
            recent_errors: VecDeque::with_capacity(50),
        }
    }
}

pub struct Tagger {
    state: Mutex<TaggerState>,
    stop_requested: Arc<AtomicBool>,
}

impl Tagger {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(TaggerState::default()),
            stop_requested: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn is_running(&self) -> bool {
        self.state.lock().unwrap().thread_active
    }

    pub fn stop_for_shutdown(&self) {
        self.stop_requested.store(true, Ordering::SeqCst);
        let mut s = self.state.lock().unwrap();
        if s.thread_active {
            s.state = "stopping";
        }
    }

    pub fn notify_new_work(self: &Arc<Self>, host: Shared) {
        if *host.shutdown.borrow() || !host.cl_ready() {
            return;
        }
        {
            let s = self.state.lock().unwrap();
            if s.user_paused || s.thread_active {
                return;
            }
        }
        let _ = self.launch(host, TagScope::AutoSources, false);
    }

    pub fn start(self: &Arc<Self>, host: Shared, scope: TagScope) -> Result<Value> {
        ensure!(!*host.shutdown.borrow(), "主机正在关闭");
        ensure!(host.cl_ready(), "缺少 CL Tagger v2 模型或 GPU 运行时");
        self.launch(host.clone(), scope, true)?;
        self.status(&host)
    }

    fn launch(self: &Arc<Self>, host: Shared, scope: TagScope, reset_pause: bool) -> Result<()> {
        let mut s = self.state.lock().unwrap();
        if reset_pause {
            s.user_paused = false;
        }
        self.stop_requested.store(false, Ordering::SeqCst);
        s.scope = scope;
        s.last_error.clear();
        if !s.thread_active {
            s.session_started_at = Some(now());
            s.session_done = 0;
            s.session_failed = 0;
            s.recent_durations.clear();
            s.current = None;
            s.state = "loading_model";
            s.thread_active = true;
            let tagger = Arc::clone(self);
            std::thread::Builder::new()
                .name("imtage-tagger".into())
                .spawn(move || run_loop(host, tagger))
                .context("无法启动标签标注线程")?;
        }
        Ok(())
    }

    pub fn pause(&self, host: &Host) -> Result<Value> {
        self.stop_requested.store(true, Ordering::SeqCst);
        {
            let mut s = self.state.lock().unwrap();
            s.user_paused = true;
            s.state = if s.thread_active { "stopping" } else { "paused" };
        }
        self.status(host)
    }

    fn reset_and_start(
        self: &Arc<Self>,
        host: Shared,
        source_id: Option<i64>,
        retag_all: bool,
    ) -> Result<Value> {
        ensure!(!*host.shutdown.borrow(), "主机正在关闭");
        ensure!(host.cl_ready(), "缺少 CL Tagger v2 模型或 GPU 运行时");
        let new_rev = {
            let mut db = host.db()?;
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            match (retag_all, source_id) {
                (false, Some(sid)) => {
                    tx.prepare_cached(
                        "update photos set cl_done=0, cl_error='' where archived=0 and missing=0 and recycled=0 and cl_done=-1 and folder in (select id from folders where source=?)",
                    )?.execute([sid])?;
                    tx.prepare_cached(
                        "update folder_stats set pending_count = pending_count + failed_count, failed_count = 0 where failed_count > 0 and folder in (select id from folders where source=?)",
                    )?.execute([sid])?;
                }
                (false, None) => {
                    tx.prepare_cached(
                        "update photos set cl_done=0, cl_error='' where archived=0 and missing=0 and recycled=0 and cl_done=-1",
                    )?.execute([])?;
                    tx.prepare_cached(
                        "update folder_stats set pending_count = pending_count + failed_count, failed_count = 0 where failed_count > 0",
                    )?.execute([])?;
                }
                (true, Some(sid)) => {
                    tx.prepare_cached(
                        "update photos set cl_done=0, cl_error='', version=version+1 where archived=0 and missing=0 and recycled=0 and folder in (select id from folders where source=?)",
                    )?.execute([sid])?;
                    tx.prepare_cached(
                        "update folder_stats set pending_count = active_count, tagged_count = 0, failed_count = 0 where folder in (select id from folders where source=?)",
                    )?.execute([sid])?;
                }
                (true, None) => {
                    tx.prepare_cached(
                        "update photos set cl_done=0, cl_error='', version=version+1 where archived=0 and missing=0 and recycled=0",
                    )?.execute([])?;
                    tx.prepare_cached(
                        "update folder_stats set pending_count = active_count, tagged_count = 0, failed_count = 0",
                    )?.execute([])?;
                }
            }
            let rev = if retag_all { Some(bump(&tx)?) } else { None };
            tx.commit()?;
            rev
        };
        if let Some(rev) = new_rev {
            host.note_change(rev, false, false);
        }
        if source_id.is_none() {
            self.state.lock().unwrap().recent_errors.clear();
        }
        let scope = source_id.map_or(TagScope::AllSources, TagScope::SingleSource);
        self.start(host, scope)
    }

    pub fn retry_failed(self: &Arc<Self>, host: Shared, source_id: Option<i64>) -> Result<Value> {
        self.reset_and_start(host, source_id, false)
    }

    pub fn retag(self: &Arc<Self>, host: Shared, source_id: Option<i64>) -> Result<Value> {
        self.reset_and_start(host, source_id, true)
    }

    pub fn brief(&self, db: &Connection) -> Result<Value> {
        let (total, tagged, pending, failed): (i64, i64, i64, i64) = db
            .prepare_cached(
                "select coalesce(sum(fs.active_count), 0),
                        coalesce(sum(fs.tagged_count), 0),
                        coalesce(sum(fs.pending_count), 0),
                        coalesce(sum(fs.failed_count), 0)
                 from folder_stats fs
                 join folders f on f.id=fs.folder
                 join sources s on s.id=f.source
                 where s.removed=0",
            )?
            .query_row([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?;
        let s = self.state.lock().unwrap();
        Ok(json!({
            "state": s.state,
            "userPaused": s.user_paused,
            "workerRunning": s.worker_running,
            "total": total,
            "tagged": tagged,
            "pending": pending,
            "failed": failed,
        }))
    }

    pub fn status(&self, host: &Host) -> Result<Value> {
        let db = host.read_db()?;
        let mut total = 0_i64;
        let mut tagged = 0_i64;
        let mut pending = 0_i64;
        let mut failed = 0_i64;
        let mut auto_pending = 0_i64;
        let mut source_meta: Vec<(i64, String, i64)> = Vec::new();

        // Single aggregation query derives both per-source breakdown and global/scope totals.
        let sources = db
            .prepare_cached(
                "select s.id, s.label, s.path, s.auto_tag,
                        coalesce(sum(fs.active_count), 0),
                        coalesce(sum(fs.tagged_count), 0),
                        coalesce(sum(fs.pending_count), 0),
                        coalesce(sum(fs.failed_count), 0)
                 from sources s
                 left join folders f on f.source=s.id
                 left join folder_stats fs on fs.folder=f.id
                 where s.removed=0
                 group by s.id
                 order by s.id",
            )?
            .query_map([], |r| {
                let id = r.get::<_, i64>(0)?;
                let label = r.get::<_, String>(1)?;
                let path = r.get::<_, String>(2)?;
                let auto_tag = r.get::<_, bool>(3)?;
                let s_total = r.get::<_, i64>(4)?;
                let s_tagged = r.get::<_, i64>(5)?;
                let s_pending = r.get::<_, i64>(6)?;
                let s_failed = r.get::<_, i64>(7)?;
                total += s_total;
                tagged += s_tagged;
                pending += s_pending;
                failed += s_failed;
                if auto_tag {
                    auto_pending += s_pending;
                }
                source_meta.push((id, label.clone(), s_pending));
                Ok(json!({
                    "id": id.to_string(),
                    "label": label,
                    "path": path,
                    "autoTag": auto_tag,
                    "total": s_total,
                    "tagged": s_tagged,
                    "pending": s_pending,
                    "failed": s_failed,
                }))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        let need_db_errors = failed > 0 && self.state.lock().unwrap().recent_errors.is_empty();
        let db_errors = if need_db_errors {
            db.prepare_cached(
                "select p.id, p.name, p.path, p.cl_error
                 from photos p indexed by by_cl_failed join folders f on f.id=p.folder join sources s on s.id=f.source
                 where p.archived=0 and p.missing=0 and p.recycled=0 and p.cl_done=-1 and s.removed=0
                 order by p.id desc limit 30",
            )?
            .query_map([], |r| {
                Ok(json!({
                    "id": r.get::<_, i64>(0)?.to_string(),
                    "name": r.get::<_, String>(1)?,
                    "path": r.get::<_, String>(2)?,
                    "error": r.get::<_, String>(3)?,
                }))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
        } else {
            Vec::new()
        };

        let s = self.state.lock().unwrap();
        let (scope_label, scope_pending) = match s.scope {
            TagScope::AutoSources => ("自动标注文件夹".to_owned(), auto_pending),
            TagScope::AllSources => ("全部文件夹".to_owned(), pending),
            TagScope::SingleSource(sid) => source_meta
                .iter()
                .find(|(id, _, _)| *id == sid)
                .map(|(_, label, p)| (label.clone(), *p))
                .unwrap_or_else(|| ("指定文件夹".to_owned(), 0)),
        };
        let elapsed_seconds = s
            .session_started_at
            .map(|started| ((now() - started).max(0) as f64) / 1000.0)
            .unwrap_or(0.0);
        let rate_per_sec = if !s.recent_durations.is_empty() {
            let avg = s.recent_durations.iter().sum::<f64>() / s.recent_durations.len() as f64;
            (avg > 0.0001).then(|| (1.0 / avg * 100.0).round() / 100.0)
        } else if s.session_done > 0 && elapsed_seconds > 0.5 {
            Some(((s.session_done as f64 / elapsed_seconds) * 100.0).round() / 100.0)
        } else {
            None
        };
        let eta_seconds = rate_per_sec
            .filter(|r| *r > 0.0 && scope_pending > 0 && s.thread_active)
            .map(|r| (scope_pending as f64 / r).ceil() as u64);

        let errors: Vec<Value> = if !s.recent_errors.is_empty() {
            s.recent_errors
                .iter()
                .rev()
                .take(30)
                .map(|e| {
                    json!({
                        "id": e.id,
                        "name": e.name,
                        "path": e.path,
                        "error": e.error,
                        "at": e.at,
                    })
                })
                .collect()
        } else {
            db_errors
        };

        let (model_ready, runtime_ready, worker_ready) = host.cl_details();
        Ok(json!({
            "state": s.state,
            "userPaused": s.user_paused,
            "workerRunning": s.worker_running,
            "scope": s.scope.key(),
            "scopeLabel": scope_label,
            "clReady": model_ready && runtime_ready && worker_ready,
            "clDetails": {
                "backend": host.tag_backend.key(),
                "model": model_ready,
                "runtime": runtime_ready,
                "worker": worker_ready,
            },
            "lastError": s.last_error,
            "totals": {
                "total": total,
                "tagged": tagged,
                "pending": pending,
                "failed": failed,
                "autoPending": auto_pending,
                "scopePending": scope_pending,
            },
            "session": {
                "done": s.session_done,
                "failed": s.session_failed,
                "startedAt": s.session_started_at,
                "elapsedSeconds": elapsed_seconds.round() as u64,
                "ratePerSec": rate_per_sec,
                "etaSeconds": eta_seconds,
            },
            "current": s.current.as_ref().map(|c| json!({
                "id": c.id,
                "name": c.name,
                "folder": c.folder,
                "sourceId": c.source_id,
            })),
            "sources": sources,
            "recentErrors": errors,
        }))
    }
}

type QueueRow = (i64, String, String, String, i64);

struct PreparedItem {
    id: i64,
    path: PathBuf,
    name: String,
    stamp: (i64, i64),
}

#[derive(Deserialize)]
struct BatchReply {
    error: Option<String>,
    results: Option<Vec<ItemReply>>,
}

#[derive(Deserialize)]
struct ItemReply {
    error: Option<String>,
    tags: Option<Vec<TagReply>>,
}

#[derive(Deserialize)]
struct TagReply {
    name: String,
    #[serde(default)]
    category: String,
    score: f64,
    #[serde(default)]
    selected: bool,
}

fn next_batch(host: &Host, scope: TagScope, after_id: i64) -> Result<Vec<QueueRow>> {
    let db = host.read_db()?;
    let folder_ids: Vec<i64> = match scope {
        TagScope::AutoSources => db
            .prepare_cached("select f.id from folders f join sources s on s.id=f.source where s.removed=0 and s.auto_tag=1")?
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?,
        TagScope::AllSources => db
            .prepare_cached("select f.id from folders f join sources s on s.id=f.source where s.removed=0")?
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?,
        TagScope::SingleSource(sid) => db
            .prepare_cached("select f.id from folders f join sources s on s.id=f.source where s.removed=0 and s.id=?")?
            .query_map([sid], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?,
    };
    if folder_ids.is_empty() {
        return Ok(Vec::new());
    }
    let holes = (0..folder_ids.len()).map(|_| "?").collect::<Vec<_>>().join(",");
    let sql = format!(
        "select p.id, p.path, p.name,
                case when f.rel='' then s.label else s.label||'/'||f.rel end,
                s.id
         from photos p
         join folders f on f.id=p.folder
         join sources s on s.id=f.source
         where p.archived=0 and p.missing=0 and p.recycled=0 and p.cl_done=0
           and p.id > ? and p.folder in ({holes})
         order by p.id asc limit 64"
    );
    let query_once = |min_id: i64| -> Result<Vec<QueueRow>> {
        let mut args = Vec::with_capacity(folder_ids.len() + 1);
        args.push(Sql::Integer(min_id));
        args.extend(folder_ids.iter().copied().map(Sql::Integer));
        let mut stmt = db.prepare(&sql)?;
        let rows = stmt
            .query_map(params_from_iter(args), |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, i64>(4)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    };
    let rows = query_once(after_id)?;
    if rows.is_empty() && after_id > 0 {
        query_once(0)
    } else {
        Ok(rows)
    }
}

fn push_error(tagger: &Tagger, id: i64, name: &str, path: &Path, msg: &str) {
    let mut s = tagger.state.lock().unwrap();
    s.session_failed += 1;
    if s.recent_errors.len() >= 50 {
        s.recent_errors.pop_front();
    }
    s.recent_errors.push_back(TagError {
        id: id.to_string(),
        name: name.to_owned(),
        path: path.display().to_string(),
        error: msg.to_owned(),
        at: now(),
    });
}

fn mark_photo_failed(host: &Host, id: i64, err: &str) {
    if let Ok(mut db) = host.db() {
        if let Ok(tx) = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate) {
            let old_s = stats::load_photo_state(&tx, id).ok().flatten();
            let truncated: String = err.chars().take(400).collect();
            let updated = tx
                .prepare_cached("update photos set cl_done=-1, cl_error=? where id=? and cl_done=0")
                .and_then(|mut s| s.execute(params![truncated, id]))
                .unwrap_or(0);
            if updated > 0 {
                if let Some(o) = old_s {
                    let mut n = o.clone();
                    n.cl_done = -1;
                    let _ = stats::apply_folder_delta(&tx, Some(&o), Some(&n));
                }
            }
            let _ = tx.commit();
        }
    }
}

fn model_data_stamp(host: &Host) -> Option<(u64, i64)> {
    let meta = host.model.join("model.onnx.data").metadata().ok()?;
    let mtime = meta
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_nanos() as i64;
    Some((meta.len(), mtime))
}

fn filter_needed_ids(host: &Host, ids: &[i64]) -> HashSet<i64> {
    if ids.is_empty() {
        return HashSet::new();
    }
    let Ok(db) = host.read_db() else {
        return HashSet::new();
    };
    let holes = (0..ids.len()).map(|_| "?").collect::<Vec<_>>().join(",");
    let sql = format!(
        "select id from photos where id in ({holes}) and cl_done=0 and archived=0 and recycled=0 and missing=0"
    );
    let args: Vec<Sql> = ids.iter().copied().map(Sql::Integer).collect();
    db.prepare(&sql)
        .and_then(|mut stmt| {
            stmt.query_map(params_from_iter(args), |r| r.get::<_, i64>(0))?
                .collect::<rusqlite::Result<HashSet<_>>>()
        })
        .unwrap_or_default()
}

fn prepare_slice(
    host: &Host,
    tagger: &Tagger,
    slice: &[QueueRow],
    need_recheck: bool,
    last_id: &mut i64,
) -> (Vec<PreparedItem>, Option<CurrentItem>) {
    let needed = if need_recheck {
        let ids: Vec<i64> = slice.iter().map(|r| r.0).collect();
        Some(filter_needed_ids(host, &ids))
    } else {
        None
    };
    let mut valid = Vec::with_capacity(slice.len());
    let mut first_current = None;
    for (id, path_str, name, folder_label, source_id) in slice {
        *last_id = (*id).max(*last_id);
        if needed.as_ref().is_some_and(|set| !set.contains(id)) {
            continue;
        }
        let path = PathBuf::from(path_str);
        match file_stamp(&path) {
            Ok(stamp) if verified_source(&path) => {
                if first_current.is_none() {
                    first_current = Some(CurrentItem {
                        id: id.to_string(),
                        name: name.clone(),
                        folder: folder_label.clone(),
                        source_id: source_id.to_string(),
                    });
                }
                valid.push(PreparedItem {
                    id: *id,
                    path,
                    name: name.clone(),
                    stamp,
                });
            }
            _ => {
                let msg = format!("推理前原图不可用或已变更：{}", path.display());
                mark_photo_failed(host, *id, &msg);
                push_error(tagger, *id, name, &path, &msg);
            }
        }
    }
    (valid, first_current)
}

fn run_loop(host: Shared, tagger: Arc<Tagger>) {
    let mut worker: Option<Worker> = None;
    let mut worker_verified_stamp: Option<(u64, i64)> = None;
    let mut cold_start = true;
    let mut had_fatal = false;
    let mut batch_cap = MAX_BATCH;
    let mut worker_processed: u64 = 0;
    let mut steady_since_scale: u64 = 0;
    let mut consecutive_crashes: u32 = 0;
    let mut last_id: i64 = 0;

    'outer: loop {
        if tagger.stop_requested.load(Ordering::SeqCst) || *host.shutdown.borrow() {
            break;
        }
        let scope = tagger.state.lock().unwrap().scope;
        let batch_rev = host.current_revision();
        let batch = match next_batch(&host, scope, last_id) {
            Ok(b) => b,
            Err(e) => {
                let mut s = tagger.state.lock().unwrap();
                s.last_error = format!("{e:#}");
                s.state = "error";
                had_fatal = true;
                break;
            }
        };
        if batch.is_empty() {
            last_id = 0;
            if worker.is_some()
                && scope == TagScope::AutoSources
                && crate::import::active(&host).unwrap_or(false)
            {
                for _ in 0..8 {
                    if tagger.stop_requested.load(Ordering::SeqCst) || *host.shutdown.borrow() {
                        break 'outer;
                    }
                    std::thread::sleep(Duration::from_millis(120));
                    if !next_batch(&host, scope, 0)
                        .unwrap_or_default()
                        .is_empty()
                    {
                        continue 'outer;
                    }
                }
            }
            break;
        }

        // 2-deep pipeline slot: while the host commits batch N to SQLite, batch N+1 is already
        // in flight on the GPU worker.
        let mut in_flight: Option<(Vec<PreparedItem>, usize, Instant)> = None;
        let mut offset = 0usize;
        while offset < batch.len() {
            if tagger.stop_requested.load(Ordering::SeqCst) || *host.shutdown.borrow() {
                break 'outer;
            }
            if tagger.state.lock().unwrap().scope != scope {
                // Drain/drop worker if an orphaned pipelined request was already sent.
                if in_flight.take().is_some() {
                    drop(worker.take());
                    tagger.state.lock().unwrap().worker_running = false;
                }
                last_id = 0;
                continue 'outer;
            }

            let (valid, take, started) = if let Some(pending) = in_flight.take() {
                pending
            } else {
                let take = batch_cap.min(batch.len() - offset);
                let need_recheck = offset > 0 && host.current_revision() != batch_rev;
                let (valid, first_current) = prepare_slice(
                    &host,
                    &tagger,
                    &batch[offset..offset + take],
                    need_recheck,
                    &mut last_id,
                );
                if valid.is_empty() {
                    offset += take;
                    continue;
                }
                if let Some(cur) = first_current {
                    let mut s = tagger.state.lock().unwrap();
                    s.state = "running";
                    s.current = Some(cur);
                }
                if worker.is_none() {
                    {
                        let mut s = tagger.state.lock().unwrap();
                        s.state = "loading_model";
                        s.worker_running = false;
                    }
                    let stamp = model_data_stamp(&host);
                    let skip_hash =
                        stamp.is_some() && *host.verified_model_stamp.lock().unwrap() == stamp;
                    match Worker::start(&host, skip_hash) {
                        Ok(child) => {
                            worker = Some(child);
                            worker_verified_stamp = if !skip_hash { stamp } else { None };
                            cold_start = true;
                            worker_processed = 0;
                            let mut s = tagger.state.lock().unwrap();
                            s.worker_running = true;
                            if !tagger.stop_requested.load(Ordering::SeqCst) {
                                s.state = "running";
                            }
                        }
                        Err(e) => {
                            let mut s = tagger.state.lock().unwrap();
                            s.last_error = format!("{e:#}");
                            s.state = "error";
                            had_fatal = true;
                            break 'outer;
                        }
                    }
                }
                let req_paths: Vec<&Path> = valid.iter().map(|v| v.path.as_path()).collect();
                let started = Instant::now();
                if let Err(e) = worker.as_mut().unwrap().send_batch(&req_paths) {
                    // Treat write failure identically to worker crash below.
                    if tagger.stop_requested.load(Ordering::SeqCst) || *host.shutdown.borrow() {
                        break 'outer;
                    }
                    let msg = format!("{e:#}");
                    drop(worker.take());
                    tagger.state.lock().unwrap().worker_running = false;
                    worker_processed = 0;
                    steady_since_scale = 0;
                    if valid.len() > 1 {
                        batch_cap = (valid.len() / 2).max(1);
                        continue;
                    }
                    consecutive_crashes += 1;
                    if consecutive_crashes == 1 {
                        continue;
                    }
                    let poison = &valid[0];
                    mark_photo_failed(&host, poison.id, &msg);
                    push_error(&tagger, poison.id, &poison.name, &poison.path, &msg);
                    offset += take;
                    if consecutive_crashes >= 4 {
                        let mut s = tagger.state.lock().unwrap();
                        s.last_error = msg;
                        s.state = "error";
                        had_fatal = true;
                        break 'outer;
                    }
                    continue;
                }
                (valid, take, started)
            };

            // Pre-stat the next chunk on CPU while the GPU worker processes the current batch.
            let next_offset = offset + take;
            let can_pipeline = !cold_start
                && batch_cap == MAX_BATCH
                && worker_processed + valid.len() as u64 + MAX_BATCH as u64 <= RECYCLE_AFTER
                && next_offset < batch.len()
                && !tagger.stop_requested.load(Ordering::SeqCst)
                && !*host.shutdown.borrow();
            let prefetched = if can_pipeline {
                let next_take = batch_cap.min(batch.len() - next_offset);
                let need_recheck = host.current_revision() != batch_rev;
                let (next_valid, next_cur) = prepare_slice(
                    &host,
                    &tagger,
                    &batch[next_offset..next_offset + next_take],
                    need_recheck,
                    &mut last_id,
                );
                Some((next_valid, next_take, next_cur))
            } else {
                None
            };

            let reply = worker
                .as_mut()
                .unwrap()
                .recv_batch(&host, &tagger.stop_requested);
            let elapsed = started.elapsed().as_secs_f64();

            let err_msg: String = match reply {
                Ok(BatchReply {
                    error: None,
                    results: Some(results),
                }) => {
                    consecutive_crashes = 0;
                    if let Some(stamp) = worker_verified_stamp.take() {
                        *host.verified_model_stamp.lock().unwrap() = Some(stamp);
                    }
                    // Immediately dispatch the prefetched batch N+1 before writing batch N to SQLite,
                    // hiding DB transaction latency behind GPU execution.
                    if let Some((next_valid, next_take, next_cur)) = prefetched {
                        if !next_valid.is_empty()
                            && !tagger.stop_requested.load(Ordering::SeqCst)
                            && !*host.shutdown.borrow()
                            && tagger.state.lock().unwrap().scope == scope
                        {
                            let req_paths: Vec<&Path> =
                                next_valid.iter().map(|v| v.path.as_path()).collect();
                            let next_started = Instant::now();
                            if worker
                                .as_mut()
                                .unwrap()
                                .send_batch(&req_paths)
                                .is_ok()
                            {
                                if let Some(cur) = next_cur {
                                    let mut s = tagger.state.lock().unwrap();
                                    s.state = "running";
                                    s.current = Some(cur);
                                }
                                in_flight = Some((next_valid, next_take, next_started));
                            }
                        }
                    }

                    let mut to_commit: Vec<(PreparedItem, Vec<TagReply>)> =
                        Vec::with_capacity(valid.len());
                    for (item, res) in valid.into_iter().zip(results.into_iter()) {
                        if let Some(err) = res.error {
                            let msg = format!("CL 推理失败：{err}");
                            mark_photo_failed(&host, item.id, &msg);
                            push_error(&tagger, item.id, &item.name, &item.path, &msg);
                        } else if let Some(tags) = res.tags {
                            to_commit.push((item, tags));
                        } else {
                            let msg = "CL 返回缺少 tags";
                            mark_photo_failed(&host, item.id, msg);
                            push_error(&tagger, item.id, &item.name, &item.path, msg);
                        }
                    }

                    if !to_commit.is_empty() {
                        match store_batch_results(&host, &to_commit) {
                            Ok((committed, errs)) => {
                                for (eid, ename, epath, emsg) in errs {
                                    mark_photo_failed(&host, eid, &emsg);
                                    push_error(&tagger, eid, &ename, &epath, &emsg);
                                }
                                if committed > 0 {
                                    let mut s = tagger.state.lock().unwrap();
                                    s.session_done += committed as u64;
                                    if cold_start {
                                        cold_start = false;
                                    } else {
                                        let per_item = elapsed / committed as f64;
                                        for _ in 0..committed {
                                            if s.recent_durations.len() >= 40 {
                                                s.recent_durations.pop_front();
                                            }
                                            s.recent_durations.push_back(per_item);
                                        }
                                    }
                                    worker_processed += committed as u64;
                                    steady_since_scale += committed as u64;
                                }
                            }
                            Err(e) => {
                                let msg = format!("{e:#}");
                                for (item, _) in to_commit {
                                    mark_photo_failed(&host, item.id, &msg);
                                    push_error(&tagger, item.id, &item.name, &item.path, &msg);
                                }
                            }
                        }
                    }

                    if batch_cap < MAX_BATCH && steady_since_scale >= 64 {
                        batch_cap = (batch_cap * 2).min(MAX_BATCH);
                        steady_since_scale = 0;
                    }
                    if in_flight.is_none() && worker_processed >= RECYCLE_AFTER {
                        drop(worker.take());
                        tagger.state.lock().unwrap().worker_running = false;
                        worker_processed = 0;
                        host.checkpoint_passive();
                    }
                    offset += take;
                    continue;
                }
                Ok(other) => format!(
                    "CL 推理失败：{}",
                    other.error.as_deref().unwrap_or("CL 推理批次返回异常")
                ),
                Err(e) => {
                    if tagger.stop_requested.load(Ordering::SeqCst) || *host.shutdown.borrow() {
                        break 'outer;
                    }
                    format!("{e:#}")
                }
            };

            in_flight = None;
            drop(worker.take());
            tagger.state.lock().unwrap().worker_running = false;
            worker_processed = 0;
            steady_since_scale = 0;
            if valid.len() > 1 {
                batch_cap = (valid.len() / 2).max(1);
                continue;
            }
            consecutive_crashes += 1;
            if consecutive_crashes == 1 {
                continue;
            }
            let poison = &valid[0];
            mark_photo_failed(&host, poison.id, &err_msg);
            push_error(&tagger, poison.id, &poison.name, &poison.path, &err_msg);
            offset += take;
            if consecutive_crashes >= 4 {
                let mut s = tagger.state.lock().unwrap();
                s.last_error = err_msg;
                s.state = "error";
                had_fatal = true;
                break 'outer;
            }
        }
    }

    drop(worker);
    let mut s = tagger.state.lock().unwrap();
    s.worker_running = false;
    s.current = None;
    s.thread_active = false;
    if !had_fatal {
        s.state = if s.user_paused { "paused" } else { "idle" };
    }
}

struct Worker {
    child: Child,
    stdin: Option<BufWriter<ChildStdin>>,
    responses: Receiver<std::io::Result<String>>,
    errors: Arc<Mutex<String>>,
}

impl Worker {
    fn start(host: &Host, skip_data_hash: bool) -> Result<Self> {
        let mut cmd = Command::new(&host.worker);
        cmd.arg("--serve")
            .arg("--model-root")
            .arg(&host.model)
            .arg("--runtime-dir")
            .arg(&host.runtime);
        if host.tag_backend != TagBackend::Cuda {
            cmd.args(["--backend", host.tag_backend.key()]);
        }
        if skip_data_hash {
            cmd.arg("--skip-data-hash");
        }
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        let mut child = cmd.spawn().context("启动 CL 推理进程失败")?;
        let stdin = BufWriter::new(child.stdin.take().context("缺少推理进程输入")?);
        let stdout = child.stdout.take().context("缺少推理进程输出")?;
        let stderr = child.stderr.take().context("缺少推理进程诊断")?;
        let (send, responses) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                if send.send(line).is_err() {
                    break;
                }
            }
        });
        let errors = Arc::new(Mutex::new(String::new()));
        let log = errors.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                if let Ok(mut message) = log.lock() {
                    *message = line.chars().take(1500).collect();
                }
            }
        });
        Ok(Self {
            child,
            stdin: Some(stdin),
            responses,
            errors,
        })
    }

    fn send_batch(&mut self, paths: &[&Path]) -> Result<()> {
        let stdin = self.stdin.as_mut().context("推理进程输入已关闭")?;
        serde_json::to_writer(&mut *stdin, &json!({"images": paths, "selectedOnly": true}))?;
        stdin.write_all(b"\n")?;
        stdin.flush()?;
        Ok(())
    }

    fn recv_batch(&mut self, host: &Host, stop: &AtomicBool) -> Result<BatchReply> {
        loop {
            ensure!(
                !stop.load(Ordering::SeqCst) && !*host.shutdown.borrow(),
                "正在停止推理进程"
            );
            match self.responses.recv_timeout(Duration::from_millis(120)) {
                Ok(line) => return Ok(serde_json::from_str(&line?)?),
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => bail!(
                    "CL 推理进程退出：{}",
                    self.errors.lock().map(|s| s.clone()).unwrap_or_default()
                ),
            }
        }
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        drop(self.stdin.take());
        for _ in 0..12 {
            if self.child.try_wait().ok().flatten().is_some() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn store_batch_results(
    host: &Host,
    items: &[(PreparedItem, Vec<TagReply>)],
) -> Result<(usize, Vec<(i64, String, PathBuf, String)>)> {
    let mut db = host.db()?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let mut batch_tids: HashMap<String, i64> = HashMap::new();
    let mut newly_seen: Vec<String> = Vec::new();
    let mut any_tag_meta_new = false;
    let mut committed = 0usize;
    let mut item_errors = Vec::new();
    let mut resolved: Vec<(i64, i64)> = Vec::with_capacity(64);

    for (item, tags) in items {
        if file_stamp(&item.path).ok() != Some(item.stamp) {
            item_errors.push((
                item.id,
                item.name.clone(),
                item.path.clone(),
                "推理期间原图已更改".into(),
            ));
            continue;
        }
        // Single PK lookup fetches mtime + full PhotoState in one shot.
        let loaded: Option<(i64, stats::PhotoState)> = tx
            .prepare_cached(
                "select mtime, folder, archived, missing, recycled, favorite, cl_done, imported, thumb_version from photos where id=?",
            )?
            .query_row([item.id], |r| {
                Ok((
                    r.get(0)?,
                    stats::PhotoState {
                        id: item.id,
                        folder: r.get(1)?,
                        archived: r.get(2)?,
                        missing: r.get(3)?,
                        recycled: r.get(4)?,
                        favorite: r.get(5)?,
                        cl_done: r.get(6)?,
                        imported: r.get(7)?,
                        thumb_version: r.get(8)?,
                    },
                ))
            })
            .optional()?;
        let Some((mtime, old_state)) = loaded else {
            continue;
        };
        if mtime != item.stamp.1 || old_state.archived != 0 {
            continue;
        }
        let old_eff = if old_state.is_visible() {
            stats::load_effective_photo_tags(&tx, item.id)?
        } else {
            Vec::new()
        };

        tx.prepare_cached(
            "update assignments set score_q=null, weight_q=case when manual=1 then 10001 else null end where photo=? and score_q is not null",
        )?
        .execute([item.id])?;

        // Resolve cached tag IDs in a single tag_cache read lock before registering any misses.
        resolved.clear();
        let mut misses: Vec<(&str, &str, i64)> = Vec::new();
        {
            let cache = host.tag_cache.read().unwrap();
            for tag in tags.iter().filter(|t| t.selected) {
                let sq = stats::score_to_q(tag.score);
                if let Some(&tid) = batch_tids.get(tag.name.as_str()) {
                    resolved.push((tid, sq));
                } else if let Some(&tid) = cache.get(tag.name.as_str()) {
                    resolved.push((tid, sq));
                } else {
                    misses.push((tag.name.as_str(), tag.category.as_str(), sq));
                }
            }
        }
        for (tname, category, sq) in misses {
            let tid = if let Some(&tid) = batch_tids.get(tname) {
                tid
            } else {
                let (tid, inserted) = host.register_tag_tracked(&tx, tname, category)?;
                batch_tids.insert(tname.to_owned(), tid);
                newly_seen.push(tname.to_owned());
                any_tag_meta_new |= inserted;
                tid
            };
            resolved.push((tid, sq));
        }

        {
            let mut upsert = tx.prepare_cached(
                "insert into assignments(photo,tid,score_q,manual,weight_q) values(?1,?2,?3,0,?3)
                 on conflict(photo,tid) do update set
                   score_q=excluded.score_q,
                   weight_q=case when assignments.manual=1 then 10001 when assignments.manual=0 then excluded.score_q else null end",
            )?;
            for &(tid, sq) in &resolved {
                upsert.execute(params![item.id, tid, sq])?;
            }
        }

        tx.prepare_cached("update photos set cl_done=1, cl_error='', version=version+1 where id=?")?
            .execute([item.id])?;

        let mut new_state = old_state.clone();
        new_state.cl_done = 1;
        stats::apply_folder_delta(&tx, Some(&old_state), Some(&new_state))?;
        if new_state.is_visible() {
            let new_eff = stats::load_effective_photo_tags(&tx, item.id)?;
            stats::apply_photo_tag_diff(host, &tx, &new_state, &old_eff, &new_eff)?;
        }
        committed += 1;
    }

    let new_rev = if committed > 0 {
        Some(bump(&tx)?)
    } else {
        None
    };
    tx.commit()?;
    if !newly_seen.is_empty() {
        let _ = host.cache_tags_from_db(&db, &newly_seen);
    }
    drop(db);
    if let Some(rev) = new_rev {
        host.note_change(rev, true, false);
    }
    if any_tag_meta_new {
        host.note_tag_meta_change();
    }
    Ok((committed, item_errors))
}
