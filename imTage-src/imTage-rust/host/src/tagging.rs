use crate::import::{file_stamp, verified_source};
use crate::{stats, store::*};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension, params, params_from_iter, types::Value as Sql};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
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
    fn label(self, db: &Connection) -> String {
        match self {
            Self::AutoSources => "自动标注文件夹".into(),
            Self::AllSources => "全部文件夹".into(),
            Self::SingleSource(id) => db
                .query_row("select label from sources where id=?", [id], |r| {
                    r.get::<_, String>(0)
                })
                .unwrap_or_else(|_| "指定文件夹".into()),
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
        let s = self.state.lock().unwrap();
        if s.user_paused || s.thread_active {
            return;
        }
        drop(s);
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

    pub fn retry_failed(self: &Arc<Self>, host: Shared, source_id: Option<i64>) -> Result<Value> {
        ensure!(!*host.shutdown.borrow(), "主机正在关闭");
        ensure!(host.cl_ready(), "缺少 CL Tagger v2 模型或 GPU 运行时");
        {
            let mut db = host.db()?;
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            if let Some(sid) = source_id {
                tx.execute(
                    "update photos set cl_done=0, cl_error='' where archived=0 and missing=0 and recycled=0 and cl_done=-1 and folder in (select id from folders where source=?)",
                    [sid],
                )?;
                tx.execute(
                    "update folder_stats set pending_count = pending_count + failed_count, failed_count = 0 where failed_count > 0 and folder in (select id from folders where source=?)",
                    [sid],
                )?;
            } else {
                tx.execute(
                    "update photos set cl_done=0, cl_error='' where archived=0 and missing=0 and recycled=0 and cl_done=-1",
                    [],
                )?;
                tx.execute(
                    "update folder_stats set pending_count = pending_count + failed_count, failed_count = 0 where failed_count > 0",
                    [],
                )?;
            }
            tx.commit()?;
        }
        {
            let mut s = self.state.lock().unwrap();
            if source_id.is_none() {
                s.recent_errors.clear();
            }
        }
        let scope = source_id.map_or(TagScope::AllSources, TagScope::SingleSource);
        self.start(host, scope)
    }

    pub fn retag(self: &Arc<Self>, host: Shared, source_id: Option<i64>) -> Result<Value> {
        ensure!(!*host.shutdown.borrow(), "主机正在关闭");
        ensure!(host.cl_ready(), "缺少 CL Tagger v2 模型或 GPU 运行时");
        {
            let mut db = host.db()?;
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            if let Some(sid) = source_id {
                tx.execute(
                    "update photos set cl_done=0, cl_error='', version=version+1 where archived=0 and missing=0 and recycled=0 and folder in (select id from folders where source=?)",
                    [sid],
                )?;
                tx.execute(
                    "update folder_stats set pending_count = active_count, tagged_count = 0, failed_count = 0 where folder in (select id from folders where source=?)",
                    [sid],
                )?;
            } else {
                tx.execute(
                    "update photos set cl_done=0, cl_error='', version=version+1 where archived=0 and missing=0 and recycled=0",
                    [],
                )?;
                tx.execute(
                    "update folder_stats set pending_count = active_count, tagged_count = 0, failed_count = 0",
                    [],
                )?;
            }
            bump(&tx)?;
            tx.commit()?;
        }
        {
            let mut s = self.state.lock().unwrap();
            if source_id.is_none() {
                s.recent_errors.clear();
            }
        }
        let scope = source_id.map_or(TagScope::AllSources, TagScope::SingleSource);
        self.start(host, scope)
    }

    pub fn brief(&self, db: &Connection) -> Result<Value> {
        let (total, tagged, pending, failed): (i64, i64, i64, i64) = db.query_row(
            "select coalesce(sum(fs.active_count), 0),
                    coalesce(sum(fs.tagged_count), 0),
                    coalesce(sum(fs.pending_count), 0),
                    coalesce(sum(fs.failed_count), 0)
             from folder_stats fs
             join folders f on f.id=fs.folder
             join sources s on s.id=f.source
             where s.removed=0",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;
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
        let (total, tagged, pending, failed, auto_pending): (i64, i64, i64, i64, i64) = db.query_row(
            "select coalesce(sum(fs.active_count), 0),
                    coalesce(sum(fs.tagged_count), 0),
                    coalesce(sum(fs.pending_count), 0),
                    coalesce(sum(fs.failed_count), 0),
                    coalesce(sum(case when s.auto_tag=1 then fs.pending_count else 0 end), 0)
             from folder_stats fs
             join folders f on f.id=fs.folder
             join sources s on s.id=f.source
             where s.removed=0",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )?;
        let sources = db
            .prepare(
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
                let path = r.get::<_, String>(2)?;
                Ok(json!({
                    "id": r.get::<_, i64>(0)?.to_string(),
                    "label": r.get::<_, String>(1)?,
                    "path": path,
                    "online": Path::new(&path).is_dir(),
                    "autoTag": r.get::<_, bool>(3)?,
                    "total": r.get::<_, i64>(4)?,
                    "tagged": r.get::<_, i64>(5)?,
                    "pending": r.get::<_, i64>(6)?,
                    "failed": r.get::<_, i64>(7)?,
                }))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        let db_errors = db
            .prepare(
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
            .collect::<rusqlite::Result<Vec<_>>>()?;

        let s = self.state.lock().unwrap();
        let scope_label = s.scope.label(&db);
        let scope_pending: i64 = match s.scope {
            TagScope::AutoSources => auto_pending,
            TagScope::AllSources => pending,
            TagScope::SingleSource(sid) => db
                .query_row(
                    "select coalesce(sum(fs.pending_count), 0)
                     from folder_stats fs join folders f on f.id=fs.folder
                     where f.source=?",
                    [sid],
                    |r| r.get(0),
                )
                .unwrap_or(0),
        };
        let elapsed_seconds = s
            .session_started_at
            .map(|started| ((now() - started).max(0) as f64) / 1000.0)
            .unwrap_or(0.0);
        let rate_per_sec = if !s.recent_durations.is_empty() {
            let avg =
                s.recent_durations.iter().sum::<f64>() / s.recent_durations.len() as f64;
            if avg > 0.0001 {
                Some((1.0 / avg * 100.0).round() / 100.0)
            } else {
                None
            }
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

fn next_batch(host: &Host, scope: TagScope, after_id: i64) -> Result<Vec<QueueRow>> {
    let db = host.read_db()?;
    let (extra_where, extra_param): (&str, Option<i64>) = match scope {
        TagScope::AutoSources => ("and s.auto_tag=1", None),
        TagScope::AllSources => ("", None),
        TagScope::SingleSource(sid) => ("and s.id=?", Some(sid)),
    };
    let folder_sql = format!(
        "select f.id from folders f join sources s on s.id=f.source where s.removed=0 {extra_where}"
    );
    let folder_ids: Vec<i64> = {
        let mut stmt = db.prepare(&folder_sql)?;
        if let Some(sid) = extra_param {
            stmt.query_map([sid], |r| r.get(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?
        } else {
            stmt.query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?
        }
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
        let mut args = vec![Sql::Integer(min_id)];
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
            let updated = tx
                .execute(
                    "update photos set cl_done=-1, cl_error=? where id=? and cl_done=0",
                    params![err.chars().take(400).collect::<String>(), id],
                )
                .unwrap_or(0);
            if updated > 0 {
                if let (Some(o), Some(n)) = (old_s, stats::load_photo_state(&tx, id).ok().flatten())
                {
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

fn run_loop(host: Shared, tagger: Arc<Tagger>) {
    let mut worker: Option<Worker> = None;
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

        let mut offset = 0usize;
        while offset < batch.len() {
            if tagger.stop_requested.load(Ordering::SeqCst) || *host.shutdown.borrow() {
                break 'outer;
            }
            let current_scope = tagger.state.lock().unwrap().scope;
            if current_scope != scope {
                last_id = 0;
                continue 'outer;
            }

            let take = batch_cap.min(batch.len() - offset);
            let slice = &batch[offset..offset + take];
            let chunk_ids: Vec<i64> = slice.iter().map(|r| r.0).collect();
            let needed = filter_needed_ids(&host, &chunk_ids);

            struct PreparedItem {
                id: i64,
                path: PathBuf,
                name: String,
                stamp: (i64, i64),
            }
            let mut valid: Vec<PreparedItem> = Vec::with_capacity(take);
            for (id, path_str, name, folder_label, source_id) in slice {
                last_id = (*id).max(last_id);
                if !needed.contains(id) {
                    continue;
                }
                {
                    let mut s = tagger.state.lock().unwrap();
                    s.state = "running";
                    s.current = Some(CurrentItem {
                        id: id.to_string(),
                        name: name.clone(),
                        folder: folder_label.clone(),
                        source_id: source_id.to_string(),
                    });
                }
                let path = PathBuf::from(path_str);
                match file_stamp(&path) {
                    Ok(stamp) if verified_source(&path) => valid.push(PreparedItem {
                        id: *id,
                        path,
                        name: name.clone(),
                        stamp,
                    }),
                    _ => {
                        let msg = format!("推理前原图不可用或已变更：{}", path.display());
                        mark_photo_failed(&host, *id, &msg);
                        push_error(&tagger, *id, name, &path, &msg);
                    }
                }
            }

            if valid.is_empty() {
                offset += take;
                continue;
            }

            if worker.is_none() {
                {
                    let mut s = tagger.state.lock().unwrap();
                    s.state = "loading_model";
                    s.worker_running = false;
                }
                let stamp = model_data_stamp(&host);
                let skip_hash = stamp.is_some()
                    && *host.verified_model_stamp.lock().unwrap() == stamp;
                match Worker::start(&host, skip_hash) {
                    Ok(child) => {
                        worker = Some(child);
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

            let req_paths: Vec<PathBuf> = valid.iter().map(|v| v.path.clone()).collect();
            let started = Instant::now();
            let reply = worker
                .as_mut()
                .unwrap()
                .request_batch(&host, &tagger.stop_requested, &req_paths);
            let elapsed = started.elapsed().as_secs_f64();

            match reply {
                Ok(val) if val.get("error").is_none() && val["results"].is_array() => {
                    consecutive_crashes = 0;
                    if host.verified_model_stamp.lock().unwrap().is_none() {
                        *host.verified_model_stamp.lock().unwrap() = model_data_stamp(&host);
                    }
                    let results = val["results"].as_array().unwrap();
                    let mut to_commit: Vec<(i64, PathBuf, String, (i64, i64), Value)> =
                        Vec::with_capacity(valid.len());
                    for (item, res) in valid.into_iter().zip(results.iter()) {
                        if let Some(err) = res["error"].as_str() {
                            let msg = format!("CL 推理失败：{err}");
                            mark_photo_failed(&host, item.id, &msg);
                            push_error(&tagger, item.id, &item.name, &item.path, &msg);
                        } else {
                            to_commit.push((
                                item.id,
                                item.path,
                                item.name,
                                item.stamp,
                                res.clone(),
                            ));
                        }
                    }

                    let ok_count = to_commit.len();
                    if ok_count > 0 {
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
                                for (id, path, name, _, _) in to_commit {
                                    mark_photo_failed(&host, id, &msg);
                                    push_error(&tagger, id, &name, &path, &msg);
                                }
                            }
                        }
                    }

                    if batch_cap < MAX_BATCH && steady_since_scale >= 64 {
                        batch_cap = (batch_cap * 2).min(MAX_BATCH);
                        steady_since_scale = 0;
                    }
                    if worker_processed >= RECYCLE_AFTER {
                        drop(worker.take());
                        tagger.state.lock().unwrap().worker_running = false;
                        worker_processed = 0;
                        host.checkpoint_passive();
                    }
                    offset += take;
                }
                Ok(val) => {
                    // Top-level inference error returned in JSON.
                    let msg = val["error"]
                        .as_str()
                        .unwrap_or("CL 推理批次返回异常")
                        .to_owned();
                    drop(worker.take());
                    tagger.state.lock().unwrap().worker_running = false;
                    worker_processed = 0;
                    steady_since_scale = 0;
                    if valid.len() > 1 || batch_cap > 1 {
                        batch_cap = (batch_cap / 2).max(1);
                        continue;
                    }
                    consecutive_crashes += 1;
                    if consecutive_crashes == 1 {
                        // Retry once on fresh worker
                        continue;
                    }
                    let poison = &valid[0];
                    let err_msg = format!("CL 推理失败：{msg}");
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
                Err(e) => {
                    if tagger.stop_requested.load(Ordering::SeqCst) || *host.shutdown.borrow() {
                        break 'outer;
                    }
                    let msg = format!("{e:#}");
                    drop(worker.take());
                    tagger.state.lock().unwrap().worker_running = false;
                    worker_processed = 0;
                    steady_since_scale = 0;
                    if valid.len() > 1 || batch_cap > 1 {
                        batch_cap = (batch_cap / 2).max(1);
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
                }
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
            responses,
            errors,
        })
    }

    fn request_batch(
        &mut self,
        host: &Host,
        stop: &AtomicBool,
        paths: &[PathBuf],
    ) -> Result<Value> {
        let stdin = self.child.stdin.as_mut().context("推理进程输入已关闭")?;
        serde_json::to_writer(&mut *stdin, &json!({"images": paths, "selectedOnly": true}))?;
        stdin.write_all(b"\n")?;
        stdin.flush()?;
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
        drop(self.child.stdin.take());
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

#[allow(clippy::type_complexity)]
fn store_batch_results(
    host: &Host,
    items: &[(i64, PathBuf, String, (i64, i64), Value)],
) -> Result<(usize, Vec<(i64, String, PathBuf, String)>)> {
    let mut db = host.db()?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let mut batch_tids: HashMap<String, i64> = HashMap::new();
    let mut newly_seen: Vec<String> = Vec::new();
    let mut committed = 0usize;
    let mut item_errors = Vec::new();

    for (id, path, name, stamp, result) in items {
        let Some(tags) = result["tags"].as_array() else {
            item_errors.push((*id, name.clone(), path.clone(), "CL 返回缺少 tags".into()));
            continue;
        };
        if file_stamp(path).ok() != Some(*stamp) {
            item_errors.push((*id, name.clone(), path.clone(), "推理期间原图已更改".into()));
            continue;
        }
        let active: Option<(i64, i64)> = tx
            .query_row(
                "select mtime, archived from photos where id=?",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if active != Some((stamp.1, 0)) {
            continue;
        }
        let Some(old_state) = stats::load_photo_state(&tx, *id)? else {
            continue;
        };
        let old_eff = if old_state.is_visible() {
            stats::load_effective_photo_tags(&tx, *id)?
        } else {
            Vec::new()
        };

        tx.execute(
            "update assignments set score_q=null, weight_q=case when manual=1 then 10001 else null end where photo=?",
            [id],
        )?;
        for tag in tags.iter().filter(|t| t["selected"] == true) {
            let tname = tag["name"].as_str().context("缺失标签名")?;
            let score = tag["score"].as_f64().context("缺失标签分数")?;
            let tid = if let Some(&tid) = batch_tids.get(tname) {
                tid
            } else {
                let was_cached = host.tag_cache.read().unwrap().contains_key(tname);
                let tid = host.register_tag(&tx, tname, tag["category"].as_str().unwrap_or(""))?;
                batch_tids.insert(tname.to_owned(), tid);
                if !was_cached {
                    newly_seen.push(tname.to_owned());
                }
                tid
            };
            let sq = stats::score_to_q(score);
            tx.prepare_cached(
                "insert into assignments(photo,tid,score_q,manual,weight_q) values(?1,?2,?3,0,?3)
                 on conflict(photo,tid) do update set
                   score_q=excluded.score_q,
                   weight_q=case when assignments.manual=1 then 10001 when assignments.manual=0 then excluded.score_q else null end"
            )?.execute(
                params![id, tid, sq],
            )?;
        }
        tx.execute(
            "update photos set cl_done=1, cl_error='', version=version+1 where id=?",
            [id],
        )?;
        if let Some(new_state) = stats::load_photo_state(&tx, *id)? {
            stats::apply_folder_delta(&tx, Some(&old_state), Some(&new_state))?;
            if new_state.is_visible() {
                let new_eff = stats::load_effective_photo_tags(&tx, *id)?;
                stats::apply_photo_tag_diff(host, &tx, &new_state, &old_eff, &new_eff)?;
            }
        }
        committed += 1;
    }

    if committed > 0 {
        bump(&tx)?;
    }
    tx.commit()?;
    drop(db);
    if !newly_seen.is_empty() {
        if let Ok(db) = host.db() {
            let _ = host.cache_tags_from_db(&db, &newly_seen);
        }
    }
    Ok((committed, item_errors))
}
