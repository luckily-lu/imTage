use crate::import::{file_stamp, verified_source};
use crate::{stats, store::*};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension, params, params_from_iter};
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

const INITIAL_BATCH: usize = 8;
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

struct TaggerState {
    state: &'static str,
    user_paused: bool,
    thread_active: bool,
    // A download or retag can arrive between an empty poll and worker teardown.
    pending_scope: Option<TagScope>,
    worker_running: bool,
    scope: TagScope,
    session_started_at: Option<i64>,
    session_done: u64,
    session_failed: u64,
    recent_durations: VecDeque<f64>,
    current: Option<CurrentItem>,
    last_error: String,
    recent_error_times: HashMap<String, i64>,
}

impl Default for TaggerState {
    fn default() -> Self {
        Self {
            state: "idle",
            user_paused: false,
            thread_active: false,
            pending_scope: None,
            worker_running: false,
            scope: TagScope::AutoSources,
            session_started_at: None,
            session_done: 0,
            session_failed: 0,
            recent_durations: VecDeque::with_capacity(40),
            current: None,
            last_error: String::new(),
            recent_error_times: HashMap::new(),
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
            let mut s = self.state.lock().unwrap();
            if s.user_paused {return;}
            if s.thread_active {
                s.pending_scope.get_or_insert(TagScope::AutoSources);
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
        if !reset_pause && s.user_paused {return Ok(())}
        self.stop_requested.store(false, Ordering::SeqCst);
        if s.thread_active {s.pending_scope=Some(scope);}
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
            let scope = if source_id.is_some() { " and folder in (select id from folders where source=?)" } else { "" };
            let (photos, folders) = if retag_all {
                // Preserve explicitly ignored photos (cl_done = -2) across bulk re-tags.
                ("update photos set cl_done=0,cl_error='',version=version+1 where archived=0 and missing=0 and recycled=0 and cl_done!=-2",
                 "update folder_stats set pending_count=max(0,active_count-ignored_count),tagged_count=0,failed_count=0 where 1")
            } else {
                ("update photos set cl_done=0,cl_error='' where archived=0 and missing=0 and recycled=0 and cl_done=-1",
                 "update folder_stats set pending_count=pending_count+failed_count,failed_count=0 where failed_count>0")
            };
            for sql in [photos, folders] {
                tx.prepare_cached(&format!("{sql}{scope}"))?.execute(params_from_iter(source_id))?;
            }
            let rev = if retag_all { Some(bump(&tx)?) } else { None };
            tx.commit()?;
            rev
        };
        if let Some(rev) = new_rev {
            host.note_change(rev, false, false);
        }
        if source_id.is_none() {
            self.state.lock().unwrap().recent_error_times.clear();
        }
        let scope = source_id.map_or(TagScope::AllSources, TagScope::SingleSource);
        self.start(host, scope)
    }

    pub fn retry_failed(self: &Arc<Self>, host: Shared, source_id: Option<i64>) -> Result<Value> {
        self.reset_and_start(host, source_id, false)
    }

    pub fn ignore_failed(
        &self,
        host: &Host,
        photo_id: Option<i64>,
        source_id: Option<i64>,
    ) -> Result<Value> {
        {
            let mut db = host.db()?;
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            if let Some(pid) = photo_id {
                if let Some(old) = stats::load_photo_state(&tx, pid)?
                    && old.is_visible()
                    && old.cl_done == -1
                {
                    tx.prepare_cached("update photos set cl_done=-2 where id=?")?
                        .execute([pid])?;
                    let mut new = old.clone();
                    new.cl_done = -2;
                    let mut batch = stats::StatsBatch::default();
                    batch.edit_folder(Some(&old), Some(&new));
                    batch.flush(&tx)?;
                }
            } else {
                let scope = if source_id.is_some() {
                    " and folder in (select id from folders where source=?)"
                } else {
                    ""
                };
                for sql in [
                    "update photos set cl_done=-2 where archived=0 and missing=0 and recycled=0 and cl_done=-1",
                    "update folder_stats set ignored_count=ignored_count+failed_count,failed_count=0 where failed_count>0",
                ] {
                    tx.prepare_cached(&format!("{sql}{scope}"))?
                        .execute(params_from_iter(source_id))?;
                }
            }
            tx.commit()?;
        }
        {
            let mut s = self.state.lock().unwrap();
            if let Some(pid) = photo_id {
                s.recent_error_times.remove(&pid.to_string());
            } else if source_id.is_none() {
                s.recent_error_times.clear();
            }
        }
        self.status(host)
    }

    pub fn restore_ignored(
        self: &Arc<Self>,
        host: Shared,
        photo_id: Option<i64>,
        source_id: Option<i64>,
        retry: bool,
    ) -> Result<Value> {
        if retry {
            ensure!(!*host.shutdown.borrow(), "主机正在关闭");
        }
        let mut launch_scope: Option<TagScope> = None;
        {
            let mut db = host.db()?;
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            if let Some(pid) = photo_id {
                if let Some(old) = stats::load_photo_state(&tx, pid)?
                    && old.is_visible()
                    && old.cl_done == -2
                {
                    let target_cl = if retry { 0 } else { -1 };
                    if retry {
                        tx.prepare_cached("update photos set cl_done=0, cl_error='' where id=?")?
                            .execute([pid])?;
                    } else {
                        tx.prepare_cached("update photos set cl_done=-1 where id=?")?
                            .execute([pid])?;
                    }
                    let mut new = old.clone();
                    new.cl_done = target_cl;
                    let mut batch = stats::StatsBatch::default();
                    batch.edit_folder(Some(&old), Some(&new));
                    batch.flush(&tx)?;
                    if retry {
                        let sid: Option<i64> = tx
                            .prepare_cached("select source from folders where id=?")?
                            .query_row([old.folder], |r| r.get(0))
                            .optional()?;
                        launch_scope =
                            Some(sid.map_or(TagScope::AllSources, TagScope::SingleSource));
                    }
                }
            } else {
                let scope = if source_id.is_some() {
                    " and folder in (select id from folders where source=?)"
                } else {
                    ""
                };
                let (photos, folders) = if retry {
                    (
                        "update photos set cl_done=0,cl_error='' where archived=0 and missing=0 and recycled=0 and cl_done=-2",
                        "update folder_stats set pending_count=pending_count+ignored_count,ignored_count=0 where ignored_count>0",
                    )
                } else {
                    (
                        "update photos set cl_done=-1 where archived=0 and missing=0 and recycled=0 and cl_done=-2",
                        "update folder_stats set failed_count=failed_count+ignored_count,ignored_count=0 where ignored_count>0",
                    )
                };
                let changed = tx
                    .prepare_cached(&format!("{photos}{scope}"))?
                    .execute(params_from_iter(source_id))?;
                tx.prepare_cached(&format!("{folders}{scope}"))?
                    .execute(params_from_iter(source_id))?;
                if retry && changed > 0 {
                    launch_scope = Some(source_id.map_or(TagScope::AllSources, TagScope::SingleSource));
                }
            }
            tx.commit()?;
        }
        if let Some(scope) = launch_scope
            && host.cl_ready()
        {
            return self.start(host, scope);
        }
        self.status(&host)
    }

    pub fn retag(self: &Arc<Self>, host: Shared, source_id: Option<i64>) -> Result<Value> {
        self.reset_and_start(host, source_id, true)
    }

    pub fn brief(&self, total: i64, tagged: i64, pending: i64, failed: i64) -> Value {
        let s = self.state.lock().unwrap();
        json!({
            "state": s.state,
            "userPaused": s.user_paused,
            "workerRunning": s.worker_running,
            "total": total,
            "tagged": tagged,
            "pending": pending,
            "failed": failed,
        })
    }

    pub fn status(&self, host: &Host) -> Result<Value> {
        let db = host.read_db()?;
        let mut total = 0_i64;
        let mut tagged = 0_i64;
        let mut pending = 0_i64;
        let mut failed = 0_i64;
        let mut ignored = 0_i64;
        let mut auto_pending = 0_i64;
        let mut source_meta: Vec<(i64, String, i64)> = Vec::new();

        // Single aggregation query derives both per-source breakdown and global/scope totals.
        let sources = db
            .prepare_cached(
                "select s.id, s.label, s.path, s.auto_tag,
                        coalesce(sum(fs.active_count), 0),
                        coalesce(sum(fs.tagged_count), 0),
                        coalesce(sum(fs.pending_count), 0),
                        coalesce(sum(fs.failed_count), 0),
                        coalesce(sum(fs.ignored_count), 0)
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
                let s_ignored = r.get::<_, i64>(8)?;
                total += s_total;
                tagged += s_tagged;
                pending += s_pending;
                failed += s_failed;
                ignored += s_ignored;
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
                    "ignored": s_ignored,
                }))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        let db_errors: Vec<(String, String, String, String)> = if failed > 0 {
            db.prepare_cached(
                "select p.id, p.name, p.path, p.cl_error
                 from photos p indexed by by_cl_failed join folders f on f.id=p.folder join sources s on s.id=f.source
                 where p.archived=0 and p.missing=0 and p.recycled=0 and p.cl_done=-1 and s.removed=0
                 order by p.id desc limit 30",
            )?
            .query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?.to_string(),
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
        } else {
            Vec::new()
        };

        let ignored_items: Vec<Value> = if ignored > 0 {
            db.prepare_cached(
                "select p.id, p.name, p.path, p.cl_error
                 from photos p indexed by by_cl_ignored join folders f on f.id=p.folder join sources s on s.id=f.source
                 where p.archived=0 and p.missing=0 and p.recycled=0 and p.cl_done=-2 and s.removed=0
                 order by p.id desc limit 50",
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

        let errors: Vec<Value> = db_errors
            .into_iter()
            .map(|(id, name, path, error)| {
                if let Some(&at) = s.recent_error_times.get(&id) {
                    json!({
                        "id": id,
                        "name": name,
                        "path": path,
                        "error": error,
                        "at": at,
                    })
                } else {
                    json!({
                        "id": id,
                        "name": name,
                        "path": path,
                        "error": error,
                    })
                }
            })
            .collect();

        let (model_ready, runtime_ready, worker_ready, consent) = host.cl_details();
        Ok(json!({
            "state": s.state,
            "userPaused": s.user_paused,
            "workerRunning": s.worker_running,
            "scope": s.scope.key(),
            "scopeLabel": scope_label,
            "clReady": model_ready && runtime_ready && worker_ready && consent,
            "clDetails": {
                "backend": host.tag_backend.key(),
                "model": model_ready,
                "consent": consent,
                "runtime": runtime_ready,
                "worker": worker_ready,
            },
            "lastError": s.last_error,
            "totals": {
                "total": total,
                "tagged": tagged,
                "pending": pending,
                "failed": failed,
                "ignored": ignored,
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
            "ignoredItems": ignored_items,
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
    queued_photos(&db, scope, after_id)
}

fn queued_photos(db: &Connection, scope: TagScope, after_id: i64) -> Result<Vec<QueueRow>> {
    let source = match scope {
        TagScope::SingleSource(id) => Some(id),
        _ => None,
    };
    let mut stmt = db.prepare_cached(
        "select p.id, p.path, p.name,
                case when f.rel='' then s.label else s.label||'/'||f.rel end, s.id
         from photos p indexed by by_cl_queue
         join folders f on f.id=p.folder join sources s on s.id=f.source
         where p.archived=0 and p.missing=0 and p.recycled=0 and p.cl_done=0
           and p.id>?1 and s.removed=0 and (?2=0 or s.auto_tag=1) and (?3 is null or s.id=?3)
         order by p.id limit 64",
    )?;
    let mut query_once = |min_id: i64| -> Result<Vec<QueueRow>> {
        Ok(stmt
            .query_map(params![min_id, scope == TagScope::AutoSources, source], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?)
    };
    let rows = query_once(after_id)?;
    if rows.is_empty() && after_id > 0 {
        query_once(0)
    } else {
        Ok(rows)
    }
}

fn push_error(tagger: &Tagger, id: i64, _name: &str, _path: &Path, _msg: &str) {
    let mut s = tagger.state.lock().unwrap();
    s.session_failed += 1;
    if s.recent_error_times.len() >= 100 {
        s.recent_error_times.clear();
    }
    s.recent_error_times.insert(id.to_string(), now());
}

fn mark_photo_failed(host: &Host, id: i64, err: &str) {
    let Ok(mut db) = host.db() else { return };
    let Ok(tx) = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate) else { return };
    let Ok(Some(old)) = stats::load_photo_state(&tx, id) else { return };
    if old.cl_done != 0 {
        return;
    }
    let truncated: String = err.chars().take(400).collect();
    if tx.execute("update photos set cl_done=-1, cl_error=? where id=?", params![truncated, id]).is_ok() {
        let mut batch = stats::StatsBatch::default();
        let mut new = old.clone();
        new.cl_done = -1;
        batch.edit_folder(Some(&old), Some(&new));
        if batch.flush(&tx).is_ok() {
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
    db.prepare_cached(&sql)
        .and_then(|mut stmt| {
            stmt.query_map(params_from_iter(ids), |r| r.get::<_, i64>(0))?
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
    // Keep the first response small, then let TensorRT decode ahead in chunks of eight.
    let max_batch = match host.tag_backend {
        TagBackend::TensorRtMixed | TagBackend::TensorRtFp32 => 32,
        _ => INITIAL_BATCH,
    };
    let mut batch_cap = max_batch;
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

            let (valid, take, started, sent) = if let Some((valid, take, started)) = in_flight.take() {
                (valid, take, started, Ok(()))
            } else {
                let cap = if cold_start { batch_cap.min(INITIAL_BATCH) } else { batch_cap };
                let take = cap.min(batch.len() - offset);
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
                let sent = worker.as_mut().unwrap().send_batch(&req_paths);
                (valid, take, started, sent)
            };

            // Overlap dictionary parsing with model loading. Browsing alone never needs the CSV.
            if cold_start && sent.is_ok() {
                let _ = host.dict();
            }
            // Pre-stat the next chunk on CPU while the GPU worker processes the current batch.
            let next_offset = offset + take;
            let can_pipeline = sent.is_ok()
                && !cold_start
                && batch_cap == max_batch
                && worker_processed + valid.len() as u64 + max_batch as u64 <= RECYCLE_AFTER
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

            let reply = sent.and_then(|()| worker.as_mut().unwrap().recv_batch(&host, &tagger.stop_requested));
            let elapsed = started.elapsed().as_secs_f64();

            let err_msg: String = match reply {
                Ok(BatchReply {
                    error: None,
                    results: Some(results),
                }) if results.len() == valid.len() => {
                    consecutive_crashes = 0;
                    if let Some(stamp) = worker_verified_stamp.take() {
                        *host.verified_model_stamp.lock().unwrap() = Some(stamp);
                    }
                    // Immediately dispatch the prefetched batch N+1 before writing batch N to SQLite,
                    // hiding DB transaction latency behind GPU execution.
                    if let Some((next_valid, next_take, next_cur)) = prefetched
                        && !next_valid.is_empty()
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

                    let mut to_commit: Vec<(PreparedItem, Vec<TagReply>)> =
                        Vec::with_capacity(valid.len());
                    for (item, res) in valid.into_iter().zip(results) {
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

                    if batch_cap < max_batch && steady_since_scale >= 64 {
                        batch_cap = (batch_cap * 2).min(max_batch);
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
    let pending=s.pending_scope.take();
    if !had_fatal {
        s.state = if s.user_paused { "paused" } else { "idle" };
        if let Some(scope)=pending && !s.user_paused && !*host.shutdown.borrow(){
            drop(s);
            let _=tagger.launch(host,scope,false);
        }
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

type BatchItemError = (i64, String, PathBuf, String);

fn store_batch_results(
    host: &Host,
    items: &[(PreparedItem, Vec<TagReply>)],
) -> Result<(usize, Vec<BatchItemError>)> {
    let mut db = host.db()?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let mut batch_tids: HashMap<String, i64> = HashMap::new();
    let mut deferred = stats::StatsBatch::default();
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
                "select id,folder,archived,missing,recycled,favorite,cl_done,imported,thumb_version,mtime
                 from photos where id=?",
            )?
            .query_row([item.id], |r| Ok((r.get(9)?, stats::PhotoState::from_row(r)?)))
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
                let (tid, _) = host.register_tag_tracked(&tx, tname, category)?;
                batch_tids.insert(tname.to_owned(), tid);
                tid
            };
            resolved.push((tid, sq));
        }

        {
            let mut upsert = tx.prepare_cached(
                "insert into assignments(photo,tid,score_q,manual,weight_q) values(?1,?2,?3,0,?3)
                 on conflict(photo,tid) do update set
                   score_q=excluded.score_q,
                   weight_q=case when assignments.manual>=0 then excluded.score_q else null end",
            )?;
            for &(tid, sq) in &resolved {
                upsert.execute(params![item.id, tid, sq])?;
            }
        }

        tx.prepare_cached("update photos set cl_done=1, cl_error='', version=version+1 where id=?")?
            .execute([item.id])?;

        let mut new_state = old_state.clone();
        new_state.cl_done = 1;
        deferred.edit_folder(Some(&old_state), Some(&new_state));
        if new_state.is_visible() {
            let new_eff = stats::load_effective_photo_tags(&tx, item.id)?;
            deferred.edit_photo(host, &tx, &new_state, &old_eff, &new_eff)?;
        }
        committed += 1;
    }

    deferred.flush(&tx)?;
    if crate::artworks::enabled(&tx)? {
        let mut works=std::collections::HashSet::new();
        for (item,_) in items {
            if let Some(work)=crate::artworks::membership(&tx,item.id)? {works.insert(work);}
        }
        for work in works {crate::artworks::project(host,&tx,work)?;}
    }
    let new_rev = if committed > 0 {
        Some(bump(&tx)?)
    } else {
        None
    };
    tx.commit()?;
    if let Some(rev) = new_rev {
        host.note_change(rev, true, false);
    }
    if !batch_tids.is_empty() {
        let _ = host.cache_tags_from_db(&db, &batch_tids.into_keys().collect::<Vec<_>>());
    }
    drop(db);
    Ok((committed, item_errors))
}

#[test]
fn queue_wraps_and_obeys_source_flags_with_many_folders() -> Result<()> {
    let db = Connection::open_in_memory()?;
    db.execute_batch(include_str!("schema.sql"))?;
    db.execute_batch(
        "insert into sources(id,path,label,auto_tag,auto_vector,removed) values
         (1,'a','A',1,0,0),(2,'b','B',0,0,0),(3,'c','C',1,0,1);
         with recursive ids(i) as (values(1) union all select i+1 from ids where i<33000)
         insert into folders select i,case when i<4 then i else 1 end,cast(i as text) from ids;
         insert into photos(id,folder,path,name,width,height,bytes,format,mtime,imported,missing)
         select id,id,rel,rel,1,1,1,'jpg',1,1,id=4 from folders where id<=5;",
    )?;
    let ids = |scope, after| -> Result<Vec<i64>> {
        Ok(queued_photos(&db, scope, after)?.into_iter().map(|r| r.0).collect())
    };
    assert_eq!(ids(TagScope::AutoSources, 0)?, [1, 5]);
    assert_eq!(ids(TagScope::AllSources, 1)?, [2, 5]);
    assert_eq!(ids(TagScope::SingleSource(2), 5)?, [2]);
    assert!(ids(TagScope::SingleSource(3), 0)?.is_empty());
    Ok(())
}

#[test]
fn model_tags_override_overlapping_manual_tags_and_preserve_manual_only() -> Result<()> {
    let dir = std::env::temp_dir().join(format!(
        "imtage_manual_ai_overlap_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_nanos()
    ));
    let ol_root = dir.join("imTageOL");
    std::fs::create_dir_all(ol_root.join(".imtage"))?;
    std::fs::create_dir_all(ol_root.join("danbooru"))?;
    let p10_path = ol_root.join("danbooru").join("100_p0.jpg");
    let p11_path = ol_root.join("danbooru").join("100_p1.jpg");
    let p20_path = dir.join("local_20.jpg");
    std::fs::write(&p10_path, b"img10")?;
    std::fs::write(&p11_path, b"img11")?;
    std::fs::write(&p20_path, b"img20")?;
    let s10 = file_stamp(&p10_path)?;
    let s11 = file_stamp(&p11_path)?;
    let s20 = file_stamp(&p20_path)?;

    let lock = Host::lock_data_dir(&dir)?;
    let host = Host::open_with_lock(
        lock,
        dir.clone(),
        dir.join("worker.exe"),
        dir.join("model"),
        dir.join("runtime"),
        TagBackend::DirectMl,
        0,
        0,
    )?;

    {
        let db = host.db()?;
        db.execute(
            "insert into sources(id,path,label,auto_tag,auto_vector) values(1,?,'imTageOL',1,0),(2,?,'Local',1,0)",
            params![ol_root.to_str().unwrap(), dir.to_str().unwrap()],
        )?;
        db.execute("insert into folders(id,source,rel) values(1,1,'danbooru'),(2,2,'')", [])?;
        db.execute(
            "insert into photos(id,folder,path,name,width,height,bytes,format,mtime,imported,version,thumb_version)
             values(10,1,?,'100_p0.jpg',100,100,?,'jpeg',?,100,1,1),
                   (11,1,?,'100_p1.jpg',100,100,?,'jpeg',?,101,1,1),
                   (20,2,?,'local_20.jpg',100,100,?,'jpeg',?,102,1,1)",
            params![
                p10_path.to_str().unwrap(), s10.0, s10.1,
                p11_path.to_str().unwrap(), s11.0, s11.1,
                p20_path.to_str().unwrap(), s20.0, s20.1,
            ],
        )?;
        let (t_boots, _) = host.register_tag_tracked(&db, "boots", "General")?;
        let (t_1girl, _) = host.register_tag_tracked(&db, "1girl", "General")?;
        let (t_holo, _) = host.register_tag_tracked(&db, "hololive", "Copyright")?;
        let (t_custom, _) = host.register_tag_tracked(&db, "my custom tag", "")?;
        db.execute(
            "insert into artworks(id,source,site,remote,total,title,author,tags,last,heart,dirty)
             values(1,1,'danbooru','100',2,'Art','Artist','[\"boots\",\"1girl\",\"hololive\"]',0,0,0)",
            [],
        )?;
        db.execute(
            "insert into art_pages(photo,work,page,sha,fav,hidden) values(10,1,0,'a',0,0),(11,1,1,'b',0,1)",
            [],
        )?;
        for tid in [t_boots, t_1girl, t_holo] {
            db.execute("insert into art_rules(work,tid,manual) values(1,?,1)", [tid])?;
            db.execute("insert into assignments(photo,tid,score_q,manual,weight_q) values(10,?,null,1,10001),(11,?,null,1,null)", params![tid, tid])?;
        }
        db.execute(
            "insert into assignments(photo,tid,score_q,manual,weight_q) values(20,?,null,1,10001),(20,?,null,1,10001)",
            params![t_boots, t_custom],
        )?;
        stats::rebuild_all_stats(&db)?;
    }

    // Before AI tagging: all online/manual tags are classified as manual.
    let before = crate::browse::detail(&host, 10)?;
    let before_sources: HashMap<String, String> = before["tags"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| (t["id"].as_str().unwrap().to_owned(), t["source"].as_str().unwrap().to_owned()))
        .collect();
    assert_eq!(before_sources.get("boots").map(String::as_str), Some("manual"));
    assert_eq!(before_sources.get("1girl").map(String::as_str), Some("manual"));
    assert_eq!(before_sources.get("hololive").map(String::as_str), Some("manual"));

    // Run local AI tagging on p10, p11, p20.
    let batch = vec![
        (
            PreparedItem { id: 10, path: p10_path.clone(), name: "100_p0.jpg".into(), stamp: s10 },
            vec![
                TagReply { name: "boots".into(), category: "General".into(), score: 0.84, selected: true },
                TagReply { name: "1girl".into(), category: "General".into(), score: 0.92, selected: true },
                TagReply { name: "gloves".into(), category: "General".into(), score: 0.71, selected: true },
            ],
        ),
        (
            PreparedItem { id: 11, path: p11_path.clone(), name: "100_p1.jpg".into(), stamp: s11 },
            vec![
                TagReply { name: "1girl".into(), category: "General".into(), score: 0.88, selected: true },
            ],
        ),
        (
            PreparedItem { id: 20, path: p20_path.clone(), name: "local_20.jpg".into(), stamp: s20 },
            vec![
                TagReply { name: "boots".into(), category: "General".into(), score: 0.79, selected: true },
            ],
        ),
    ];
    let (committed, errs) = store_batch_results(&host, &batch)?;
    assert_eq!(committed, 3);
    assert!(errs.is_empty());

    // Work representative (p10, page=false): overlapping tags switch to AI with real scores; only hololive stays manual.
    let after_work = crate::browse::detail(&host, 10)?;
    let map_tags = |v: &Value| -> HashMap<String, (String, Option<f64>)> {
        v["tags"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| {
                (
                    t["id"].as_str().unwrap().to_owned(),
                    (t["source"].as_str().unwrap().to_owned(), t["score"].as_f64()),
                )
            })
            .collect()
    };
    let work_tags = map_tags(&after_work);
    assert_eq!(work_tags["boots"].0, "ai");
    assert!((work_tags["boots"].1.unwrap() - 0.84).abs() < 1e-3);
    assert_eq!(work_tags["1girl"].0, "ai");
    assert!((work_tags["1girl"].1.unwrap() - 0.92).abs() < 1e-3);
    assert_eq!(work_tags["gloves"].0, "ai");
    assert_eq!(work_tags["hololive"], ("manual".into(), None));

    // Page-level view: p10 has boots=ai; p11 (no model boots) keeps boots=manual while 1girl=ai.
    let p10_page = map_tags(&crate::browse::detail_scope(&host, 10, true)?);
    assert_eq!(p10_page["boots"].0, "ai");
    assert_eq!(p10_page["hololive"].0, "manual");
    let p11_page = map_tags(&crate::browse::detail_scope(&host, 11, true)?);
    assert_eq!(p11_page["1girl"].0, "ai");
    assert_eq!(p11_page["boots"].0, "manual");
    assert_eq!(p11_page["hololive"].0, "manual");

    // Non-artwork photo p20: boots=ai, my custom tag=manual.
    let p20_tags = map_tags(&crate::browse::detail(&host, 20)?);
    assert_eq!(p20_tags["boots"].0, "ai");
    assert!((p20_tags["boots"].1.unwrap() - 0.79).abs() < 1e-3);
    assert_eq!(p20_tags["my custom tag"], ("manual".into(), None));

    // Tag catalog '人工标签' category (both unfiltered and filtered): MUST only contain hololive & my custom tag!
    let mut manual_q = std::collections::BTreeMap::new();
    manual_q.insert("category".into(), "人工标签".into());
    let manual_cat = crate::browse::tags_from_db(&*host.read_db()?, &manual_q, Some(&host))?;
    let manual_ids: std::collections::HashSet<String> = manual_cat["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].as_str().unwrap().to_owned())
        .collect();
    assert!(manual_ids.contains("hololive"));
    assert!(manual_ids.contains("my custom tag"));
    assert!(!manual_ids.contains("boots"), "overlapping tag 'boots' leaked into 人工标签: {manual_ids:?}");
    assert!(!manual_ids.contains("1girl"), "overlapping tag '1girl' leaked into 人工标签: {manual_ids:?}");

    let mut filtered_q = std::collections::BTreeMap::new();
    filtered_q.insert("category".into(), "人工标签".into());
    filtered_q.insert("include".into(), "1girl".into());
    let filtered_cat = crate::browse::tags_from_db(&*host.read_db()?, &filtered_q, Some(&host))?;
    let filtered_ids: std::collections::HashSet<String> = filtered_cat["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(filtered_ids, std::collections::HashSet::from(["hololive".to_owned()]));

    // Adding an already AI-tagged tag via manual action must not move it into 人工标签.
    let p20_ver = crate::browse::detail(&host, 20)?["version"].as_i64().unwrap();
    let add_res = crate::actions::apply(
        &host,
        "local",
        true,
        "k-add-overlap",
        &json!({
            "action": "tag_add",
            "tag": "boots",
            "ids": ["20"],
            "versions": { "20": p20_ver }
        }),
    )?;
    assert_eq!(add_res["items"][0]["ok"], true);
    assert_eq!(map_tags(&crate::browse::detail(&host, 20)?)["boots"].0, "ai");

    // Retagging fallback: if a later model pass no longer predicts 'boots' on p20,
    // the preserved manual=1 rule cleanly falls back to manual (never lost).
    let (retagged, errs2) = store_batch_results(
        &host,
        &[(
            PreparedItem { id: 20, path: p20_path.clone(), name: "local_20.jpg".into(), stamp: s20 },
            vec![],
        )],
    )?;
    assert_eq!(retagged, 1);
    assert!(errs2.is_empty());
    let after_retag = map_tags(&crate::browse::detail(&host, 20)?);
    assert_eq!(after_retag["boots"], ("manual".into(), None));
    assert_eq!(after_retag["my custom tag"], ("manual".into(), None));

    drop(host);
    let _ = std::fs::remove_dir_all(&dir);
    Ok(())
}

#[test]
fn ignore_and_restore_failed_tagging_items_keep_stats_and_lists_consistent() -> Result<()> {
    let dir = std::env::temp_dir().join(format!(
        "imtage_ignore_failed_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir)?;
    let lock = Host::lock_data_dir(&dir)?;
    let host = Host::open_with_lock(
        lock,
        dir.clone(),
        dir.join("worker.exe"),
        dir.join("model"),
        dir.join("runtime"),
        TagBackend::DirectMl,
        0,
        0,
    )?;

    {
        let db = host.db()?;
        db.execute(
            "insert into sources(id,path,label,auto_tag,auto_vector) values(1,'C:\\a','A',1,0),(2,'C:\\b','B',1,0)",
            [],
        )?;
        db.execute("insert into folders(id,source,rel) values(10,1,''),(20,2,'')", [])?;
        db.execute(
            "insert into photos(id,folder,path,name,width,height,bytes,format,mtime,imported,cl_done,cl_error)
             values(101,10,'C:\\a\\ok.jpg','ok.jpg',100,100,10,'jpeg',1,1,1,''),
                   (102,10,'C:\\a\\bad1.jpg','bad1.jpg',100,100,10,'jpeg',1,2,-1,'CL 推理失败：truncated_jpeg'),
                   (103,10,'C:\\a\\bad2.jpg','bad2.jpg',100,100,10,'jpeg',1,3,-1,'推理前原图不可用或已变更：\\\\?\\C:\\a\\bad2.jpg'),
                   (201,20,'C:\\b\\bad3.jpg','bad3.jpg',100,100,10,'jpeg',1,4,-1,'CL 推理失败：decode_error')",
            [],
        )?;
        stats::rebuild_all_stats(&db)?;
    }

    let s0 = host.tagger.status(&host)?;
    assert_eq!(s0["totals"]["total"], 4);
    assert_eq!(s0["totals"]["tagged"], 1);
    assert_eq!(s0["totals"]["failed"], 3);
    assert_eq!(s0["totals"]["ignored"], 0);
    assert_eq!(s0["recentErrors"].as_array().unwrap().len(), 3);
    assert_eq!(s0["ignoredItems"].as_array().unwrap().len(), 0);

    // 1. Ignore single photo 102
    let s1 = host.tagger.ignore_failed(&host, Some(102), None)?;
    assert_eq!(s1["totals"]["failed"], 2);
    assert_eq!(s1["totals"]["ignored"], 1);
    assert_eq!(s1["recentErrors"].as_array().unwrap().len(), 2);
    assert_eq!(s1["ignoredItems"].as_array().unwrap().len(), 1);
    assert_eq!(s1["ignoredItems"][0]["id"], "102");
    assert_eq!(s1["ignoredItems"][0]["error"], "CL 推理失败：truncated_jpeg");
    assert_eq!(s1["sources"][0]["failed"], 1);
    assert_eq!(s1["sources"][0]["ignored"], 1);

    // 2. Ignore remaining failures in source 1 only (photo 103)
    let s2 = host.tagger.ignore_failed(&host, None, Some(1))?;
    assert_eq!(s2["totals"]["failed"], 1);
    assert_eq!(s2["totals"]["ignored"], 2);
    assert_eq!(s2["sources"][0]["failed"], 0);
    assert_eq!(s2["sources"][0]["ignored"], 2);
    assert_eq!(s2["sources"][1]["failed"], 1);
    assert_eq!(s2["sources"][1]["ignored"], 0);

    // 3. Undo ignore on 102 (retry=false) restores back to failed with original cl_error intact
    let s3 = host.tagger.restore_ignored(host.clone(), Some(102), None, false)?;
    assert_eq!(s3["totals"]["failed"], 2);
    assert_eq!(s3["totals"]["ignored"], 1);
    assert!(s3["recentErrors"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["id"] == "102" && e["error"] == "CL 推理失败：truncated_jpeg"));

    // 4. Ignore all remaining failures globally
    let s4 = host.tagger.ignore_failed(&host, None, None)?;
    assert_eq!(s4["totals"]["failed"], 0);
    assert_eq!(s4["totals"]["ignored"], 3);
    assert!(s4["recentErrors"].as_array().unwrap().is_empty());
    assert_eq!(s4["ignoredItems"].as_array().unwrap().len(), 3);

    // 5. Restore 103 with retry=true moves it to pending and clears cl_error
    let s5 = host.tagger.restore_ignored(host.clone(), Some(103), None, true)?;
    assert_eq!(s5["totals"]["pending"], 1);
    assert_eq!(s5["totals"]["ignored"], 2);
    assert_eq!(s5["totals"]["failed"], 0);
    {
        let db = host.read_db()?;
        let (cl_done, cl_error): (i64, String) = db.query_row(
            "select cl_done, cl_error from photos where id=103",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(cl_done, 0);
        assert!(cl_error.is_empty());
    }

    // 6. Rebuild stats matches incremental stats 100%
    {
        let db = host.db()?;
        stats::rebuild_all_stats(&db)?;
    }
    let s6 = host.tagger.status(&host)?;
    assert_eq!(s6["totals"], s5["totals"]);
    assert_eq!(s6["sources"], s5["sources"]);

    drop(host);
    let _ = std::fs::remove_dir_all(&dir);
    Ok(())
}
