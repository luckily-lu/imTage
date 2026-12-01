use crate::{stats, store::*};
use anyhow::{Context, Result, bail, ensure};
use image::{DynamicImage, GenericImageView, ImageDecoder, ImageReader};
use rusqlite::{Connection, OptionalExtension, params, params_from_iter, types::Value as Sql};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs::{File, OpenOptions},
    io::{Cursor, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicI64, Ordering},
        mpsc::{self, RecvTimeoutError},
    },
    time::{Duration, Instant, UNIX_EPOCH},
};
use walkdir::WalkDir;

const PACK_LIMIT: u64 = 512 * 1024 * 1024;
const BYTE_LIMIT: u64 = 32 * 1024 * 1024;
const PIXEL_LIMIT: u64 = 40_000_000;
const BATCH_SIZE: usize = 128;

pub const CURRENT_THUMB_SPEC: i64 = 2;
const THUMB_TARGET_W: f64 = 480.0;
const THUMB_MIN_H: f64 = 270.0;
const THUMB_MAX_W: f64 = 960.0;
const THUMB_MAX_H: f64 = 1440.0;
const THUMB_QUALITY: f32 = 78.0;
const THUMB_WEBP_METHOD: i32 = 2;

pub fn thumb_worker_count() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .saturating_sub(2)
        .clamp(2, 16)
}

pub fn calc_waterfall_thumb_dims(w: u32, h: u32) -> (u32, u32) {
    let wf = f64::from(w.max(1));
    let hf = f64::from(h.max(1));
    let cover_scale = (THUMB_TARGET_W / wf).max(THUMB_MIN_H / hf);
    let scale = 1.0f64
        .min(cover_scale)
        .min(THUMB_MAX_W / wf)
        .min(THUMB_MAX_H / hf);
    (
        ((wf * scale).round() as u32).max(1),
        ((hf * scale).round() as u32).max(1),
    )
}

pub struct PackWriter {
    next_pack: i64,
    active: Option<(i64, File, u64)>,
}

impl PackWriter {
    pub fn new(next_pack: i64) -> Self {
        Self {
            next_pack,
            active: None,
        }
    }

    pub fn reset(&mut self, next_pack: i64) {
        self.active = None;
        self.next_pack = self.next_pack.max(next_pack);
    }

    pub fn append_batch(
        &mut self,
        tx: &Connection,
        dir: &Path,
        blobs: &[&[u8]],
    ) -> Result<Vec<(i64, i64, i64)>> {
        if blobs.is_empty() {
            return Ok(Vec::new());
        }
        std::fs::create_dir_all(dir.join("packs"))?;

        let stored_next = setting(tx, "next_pack")
            .ok()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        let mut number = self.next_pack.max(stored_next);

        if !pack_path(dir, number).is_file() {
            self.active = None;
            let tracked: Vec<i64> = tx
                .prepare("select pack from pack_meta")?
                .query_map([], |r| r.get::<_, i64>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let to_check = if tracked.is_empty() {
                tx.prepare("select distinct pack from photos where pack is not null")?
                    .query_map([], |r| r.get::<_, i64>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?
            } else {
                tracked
            };
            for p in to_check {
                if !pack_path(dir, p).is_file() {
                    tx.execute(
                        "update photos set pack=null, off=null, len=null where pack=?",
                        [p],
                    )?;
                    tx.execute("delete from pack_meta where pack=?", [p])?;
                    if p >= number {
                        number = p + 1;
                    }
                }
            }
        }

        let mut out = Vec::with_capacity(blobs.len());
        let mut touched: BTreeMap<i64, (u64, i64)> = BTreeMap::new();

        for blob in blobs {
            let blen = blob.len() as u64;
            loop {
                if let Some((cur_num, _, cur_len)) = &self.active {
                    if *cur_num == number
                        && (*cur_len == 0 || cur_len.saturating_add(blen) <= PACK_LIMIT)
                    {
                        break;
                    }
                }
                if let Some((old_num, old_file, old_len)) = self.active.take() {
                    old_file.sync_data()?;
                    if let Some(entry) = touched.get_mut(&old_num) {
                        entry.0 = old_len;
                    }
                    if old_num == number && old_len > 0 && old_len.saturating_add(blen) > PACK_LIMIT
                    {
                        number += 1;
                    }
                    continue;
                }
                let p = pack_path(dir, number);
                if p.metadata()
                    .is_ok_and(|m| m.len() > 0 && m.len().saturating_add(blen) > PACK_LIMIT)
                {
                    number += 1;
                    continue;
                }
                let mut file = OpenOptions::new()
                    .read(true)
                    .append(true)
                    .create(true)
                    .open(&p)?;
                let len = file.seek(SeekFrom::End(0))?;
                self.active = Some((number, file, len));
                break;
            }

            let (pack_num, file, cur_len) = self.active.as_mut().unwrap();
            let offset = *cur_len;
            file.write_all(blob)?;
            *cur_len += blen;
            out.push((*pack_num, offset as i64, blob.len() as i64));
            let entry = touched.entry(*pack_num).or_insert((*cur_len, 0));
            entry.0 = *cur_len;
            entry.1 += 1;
        }

        if let Some((pack_num, file, cur_len)) = self.active.as_mut() {
            file.sync_data()?;
            if let Some(entry) = touched.get_mut(pack_num) {
                entry.0 = *cur_len;
            }
        }

        self.next_pack = number;
        set(tx, "next_pack", &number.to_string())?;
        let ts = now();
        for (pnum, (_, delta)) in touched {
            let meta = pack_path(dir, pnum).metadata()?;
            let f_len = meta.len() as i64;
            let f_mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos() as i64)
                .unwrap_or(0);
            tx.execute(
                "insert into pack_meta(pack,file_len,file_mtime,record_count,audited_at)
                 values(?1,?2,?3,?4,?5)
                 on conflict(pack) do update set
                   file_len=excluded.file_len,
                   file_mtime=excluded.file_mtime,
                   record_count=pack_meta.record_count + ?4,
                   audited_at=excluded.audited_at",
                params![pnum, f_len, f_mtime, delta, ts],
            )?;
        }
        Ok(out)
    }
}

struct CancelGuard {
    host: Shared,
    job: i64,
}

impl Drop for CancelGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = self.host.scan_cancels.lock() {
            map.remove(&self.job);
        }
    }
}

pub fn tasks(host: &Host) -> Result<Value> {
    let db = host.read_db()?;
    let mut err_stmt = db.prepare(
        "select path, message from task_errors where task=? order by id desc limit 50",
    )?;
    let rows = db
        .prepare(
            "select t.id, s.path, t.state, t.scanned, t.imported, t.skipped, t.thumbs, t.tags, t.vectors, t.failed, t.error, s.auto_tag, s.auto_vector, s.id, t.total, t.restored, t.phase, t.started_at, t.finished_at, s.label
             from tasks t join sources s on s.id=t.source
             order by t.id desc limit 50",
        )?
        .query_map([], |r| {
            let task_id = r.get::<_, i64>(0)?;
            Ok((
                task_id,
                json!({
                    "id": task_id.to_string(),
                    "path": r.get::<_, String>(1)?,
                    "state": r.get::<_, String>(2)?,
                    "scanned": r.get::<_, i64>(3)?,
                    "imported": r.get::<_, i64>(4)?,
                    "skipped": r.get::<_, i64>(5)?,
                    "thumbs": r.get::<_, i64>(6)?,
                    "tags": r.get::<_, i64>(7)?,
                    "vectors": r.get::<_, i64>(8)?,
                    "failed": r.get::<_, i64>(9)?,
                    "error": r.get::<_, String>(10)?,
                    "autoTag": r.get::<_, bool>(11)?,
                    "autoVector": r.get::<_, bool>(12)?,
                    "sourceId": r.get::<_, i64>(13)?.to_string(),
                    "total": r.get::<_, i64>(14)?,
                    "restored": r.get::<_, i64>(15)?,
                    "phase": r.get::<_, String>(16)?,
                    "startedAt": r.get::<_, i64>(17)?,
                    "finishedAt": r.get::<_, i64>(18)?,
                    "label": r.get::<_, String>(19)?,
                }),
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut items = Vec::with_capacity(rows.len());
    for (task_id, mut item) in rows {
        if item["failed"].as_i64().unwrap_or(0) > 0 {
            let errs = err_stmt
                .query_map([task_id], |r| {
                    Ok(json!({
                        "path": r.get::<_, String>(0)?,
                        "message": r.get::<_, String>(1)?,
                    }))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            item["errors"] = json!(errs);
        } else {
            item["errors"] = json!([]);
        }
        items.push(item);
    }

    let active_tasks: HashMap<i64, i64> = db
        .prepare("select source, id from tasks where state in ('queued','counting','running')")?
        .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?
        .collect::<rusqlite::Result<HashMap<_, _>>>()?;

    let sources = db
        .prepare(
            "select s.id, s.path, s.label, s.auto_tag,
                    coalesce(sum(fs.active_count), 0),
                    coalesce(sum(fs.tagged_count), 0),
                    coalesce(sum(fs.pending_count), 0),
                    coalesce(sum(fs.failed_count), 0),
                    coalesce(sum(fs.trash_count), 0),
                    coalesce(sum(fs.missing_count), 0)
             from sources s
             left join folders f on f.source=s.id
             left join folder_stats fs on fs.folder=f.id
             where s.removed=0
             group by s.id
             order by s.id",
        )?
        .query_map([], |r| {
            let sid = r.get::<_, i64>(0)?;
            let path = r.get::<_, String>(1)?;
            let active_task = active_tasks.get(&sid).map(|id| id.to_string());
            Ok(json!({
                "id": sid.to_string(),
                "path": path,
                "label": r.get::<_, String>(2)?,
                "autoTag": r.get::<_, bool>(3)?,
                "autoVector": false,
                "online": Path::new(&path).is_dir(),
                "photoCount": r.get::<_, i64>(4)?,
                "taggedCount": r.get::<_, i64>(5)?,
                "pendingTagCount": r.get::<_, i64>(6)?,
                "failedTagCount": r.get::<_, i64>(7)?,
                "trashCount": r.get::<_, i64>(8)?,
                "missingCount": r.get::<_, i64>(9)?,
                "scanning": active_task.is_some(),
                "activeTaskId": active_task,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let archived: (i64, i64, i64, i64) = db.query_row(
        "select coalesce((select sum(archived_count) from folder_stats),0),
                coalesce((select sum(archived_tagged) from folder_stats),0),
                coalesce((select sum(archived_fav) from folder_stats),0),
                (select count(*) from sources where removed=1)",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )?;

    Ok(json!({
        "items": items,
        "sources": sources,
        "archived": {
            "photoCount": archived.0,
            "taggedCount": archived.1,
            "favoriteCount": archived.2,
            "sourceCount": archived.3,
        }
    }))
}

pub fn active(host: &Host) -> Result<bool> {
    Ok(host.read_db()?.query_row(
        "select exists(select 1 from tasks where state in ('queued','counting','running'))",
        [],
        |r| r.get(0),
    )?)
}

pub fn rescan_all(host: Shared) -> Result<Value> {
    ensure!(!*host.shutdown.borrow(), "主机正在关闭");
    let (total_sources, pre_active, candidates): (i64, i64, Vec<(i64, String, bool)>) = {
        let db = host.read_db()?;
        let total_sources: i64 = db.query_row(
            "select count(*) from sources where removed=0",
            [],
            |r| r.get(0),
        )?;
        let pre_active: i64 = db.query_row(
            "select count(*) from tasks where state in ('queued','counting','running')",
            [],
            |r| r.get(0),
        )?;
        let candidates = db
            .prepare(
                "select s.id, s.path, s.auto_tag from sources s
                 where s.removed=0
                   and not exists(select 1 from tasks t where t.source=s.id and t.state in ('queued','counting','running'))
                 order by s.id",
            )?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        (total_sources, pre_active, candidates)
    };
    let mut queued = Vec::new();
    for (sid, path_str, auto_tag) in candidates {
        if !Path::new(&path_str).is_dir() {
            continue;
        }
        if let Ok(res) = queue(
            host.clone(),
            &json!({"sourceId": sid.to_string(), "autoTag": auto_tag}),
        ) {
            if let Some(id) = res["id"].as_str() {
                queued.push(id.to_owned());
            }
        }
    }
    Ok(json!({
        "queued": queued.len(),
        "ids": queued,
        "active": pre_active + queued.len() as i64,
        "sources": total_sources,
    }))
}

pub fn queue(host: Shared, body: &Value) -> Result<Value> {
    ensure!(!*host.shutdown.borrow(), "主机正在关闭");
    if body["all"] == true {
        return rescan_all(host);
    }
    ensure!(body["autoVector"] != true, "当前版本尚未启用向量索引");
    let source_id = body["id"].as_str().or(body["sourceId"].as_str());
    let existing = if let Some(id) = source_id {
        Some(
            host.read_db()?
                .query_row(
                    "select path, auto_tag from sources where id=? and removed=0",
                    [id],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?)),
                )
                .optional()?
                .context("来源不存在或已移出图库")?,
        )
    } else {
        None
    };
    let path = PathBuf::from(
        body["path"]
            .as_str()
            .or_else(|| existing.as_ref().map(|x| x.0.as_str()))
            .context("缺少导入路径")?,
    )
    .canonicalize()
    .context("文件夹不存在或无法访问")?;
    ensure!(path.is_dir(), "请选择有效文件夹");
    let tag = body["autoTag"]
        .as_bool()
        .or_else(|| existing.as_ref().map(|x| x.1));
    let (source, job, tag) = {
        let mut db = host.db()?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let source_path = path.to_str().context("无法读取路径")?;
        let mut tag = tag;
        {
            let mut sources = tx.prepare("select path, auto_tag from sources where removed=0")?;
            let mut rows = sources.query([])?;
            while let Some(r) = rows.next()? {
                let other = PathBuf::from(r.get::<_, String>(0)?);
                if path == other {
                    tag = tag.or(Some(r.get(1)?));
                } else {
                    ensure!(
                        !path.starts_with(&other) && !other.starts_with(&path),
                        "导入目录与现有来源重叠"
                    );
                }
            }
        }
        let tag = tag.unwrap_or(true);
        let default_label = path
            .file_name()
            .filter(|n| !n.is_empty())
            .unwrap_or(path.as_os_str())
            .to_string_lossy()
            .into_owned();
        tx.execute(
            "insert into sources(path,label,auto_tag,auto_vector,removed,removed_at) values(?,?,?,?,0,0)
             on conflict(path) do update set removed=0, removed_at=0, auto_tag=excluded.auto_tag, auto_vector=excluded.auto_vector",
            params![source_path, default_label, tag, false],
        )?;
        let source: i64 =
            tx.query_row("select id from sources where path=?", [source_path], |r| {
                r.get(0)
            })?;
        ensure!(
            !tx.query_row(
                "select exists(select 1 from tasks where source=? and state in ('queued','counting','running'))",
                [source],
                |r| r.get::<_, bool>(0),
            )?,
            "来源正在扫描中"
        );
        tx.execute(
            "insert into tasks(source,state,phase,started_at) values(?,'queued','queued',?)",
            params![source, now()],
        )?;
        let job = tx.last_insert_rowid();
        tx.commit()?;
        (source, job, tag)
    };
    let cancel = Arc::new(AtomicBool::new(false));
    host.scan_cancels.lock().unwrap().insert(job, cancel.clone());
    std::thread::spawn(move || {
        let _guard = CancelGuard {
            host: host.clone(),
            job,
        };
        let result = scan(&host, &path, source, job, tag, &cancel);
        if let Ok(db) = host.db() {
            match result {
                Ok(true) => {
                    let _ = db.execute(
                        "update tasks set state='cancelled', phase='cancelled', finished_at=? where id=?",
                        params![now(), job],
                    );
                }
                Ok(false) => {
                    let _ = db.execute(
                        "update tasks set state=case when failed=0 then 'completed' else 'partial' end, phase='done', finished_at=? where id=?",
                        params![now(), job],
                    );
                }
                Err(e) => {
                    let _ = db.execute(
                        "update tasks set state='failed', phase='failed', error=?, finished_at=? where id=?",
                        params![format!("{e:#}"), now(), job],
                    );
                }
            }
        }
        host.checkpoint_passive();
    });
    Ok(json!({"id":job.to_string(),"state":"queued"}))
}

pub fn cancel_task(host: &Host, body: &Value) -> Result<Value> {
    let task_id = body["taskId"]
        .as_str()
        .or(body["id"].as_str())
        .and_then(|s| s.parse::<i64>().ok());
    let source_id = body["sourceId"]
        .as_str()
        .and_then(|s| s.parse::<i64>().ok());
    let target_id = match (task_id, source_id) {
        (Some(tid), _) => tid,
        (None, Some(sid)) => host
            .read_db()?
            .query_row(
                "select id from tasks where source=? and state in ('queued','counting','running') order by id desc limit 1",
                [sid],
                |r| r.get(0),
            )
            .optional()?
            .context("该文件夹当前没有进行中的扫描任务")?,
        (None, None) => bail!("缺少任务或来源 ID"),
    };
    let found = if let Some(flag) = host.scan_cancels.lock().unwrap().get(&target_id) {
        flag.store(true, Ordering::SeqCst);
        true
    } else {
        false
    };
    Ok(json!({"ok": true, "cancelled": found, "taskId": target_id.to_string()}))
}

pub fn update_source(host: Shared, body: &Value) -> Result<Value> {
    let id = body["id"]
        .as_str()
        .or(body["sourceId"].as_str())
        .and_then(|s| s.parse::<i64>().ok())
        .context("缺少来源 ID")?;
    let label = body.get("label").and_then(|v| v.as_str()).map(str::trim);
    if let Some(name) = label {
        ensure!(!name.is_empty() && name.chars().count() <= 120, "名称需为 1–120 个字符");
    }
    let auto_tag = body.get("autoTag").and_then(|v| v.as_bool());
    ensure!(label.is_some() || auto_tag.is_some(), "缺少更新内容");
    {
        let mut db = host.db()?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let exists: bool = tx.query_row(
            "select exists(select 1 from sources where id=? and removed=0)",
            [id],
            |r| r.get(0),
        )?;
        ensure!(exists, "来源不存在或已移出图库");
        if let Some(name) = label {
            tx.execute("update sources set label=? where id=?", params![name, id])?;
        }
        if let Some(auto) = auto_tag {
            tx.execute("update sources set auto_tag=? where id=?", params![auto, id])?;
        }
        bump(&tx)?;
        tx.commit()?;
    }
    if auto_tag == Some(true) {
        host.tagger.notify_new_work(host.clone());
    }
    Ok(json!({"ok": true}))
}

pub fn relocate_source(host: Shared, body: &Value) -> Result<Value> {
    let id = body["id"]
        .as_str()
        .or(body["sourceId"].as_str())
        .and_then(|s| s.parse::<i64>().ok())
        .context("缺少来源 ID")?;
    let raw_path = body["path"].as_str().context("缺少新的文件夹路径")?;
    let new_path = PathBuf::from(raw_path)
        .canonicalize()
        .context("目标文件夹不存在或无法访问")?;
    ensure!(new_path.is_dir(), "请选择有效文件夹");
    let new_str = new_path.to_str().context("路径不是有效的 Unicode")?.to_owned();

    let auto_tag = {
        let mut db = host.db()?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let (old_path, auto_tag): (String, bool) = tx
            .query_row(
                "select path, auto_tag from sources where id=? and removed=0",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
            .context("来源不存在或已移出图库")?;
        ensure!(
            !tx.query_row(
                "select exists(select 1 from tasks where source=? and state in ('queued','counting','running'))",
                [id],
                |r| r.get::<_, bool>(0),
            )?,
            "请先等待或取消该文件夹的扫描任务"
        );
        if old_path == new_str {
            return Ok(json!({"ok": true, "unchanged": true}));
        }
        {
            let mut stmt = tx.prepare("select id, path from sources where removed=0 and id!=?")?;
            let mut rows = stmt.query([id])?;
            while let Some(r) = rows.next()? {
                let other = PathBuf::from(r.get::<_, String>(1)?);
                ensure!(
                    !new_path.starts_with(&other) && !other.starts_with(&new_path),
                    "目标文件夹与现有其他来源重叠"
                );
            }
        }
        if let Some(old_removed_id) = tx
            .query_row(
                "select id from sources where path=? and removed=1 and id!=?",
                params![new_str, id],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
        {
            let archived_photos: i64 = tx.query_row(
                "select count(*) from photos p join folders f on f.id=p.folder where f.source=?",
                [old_removed_id],
                |r| r.get(0),
            )?;
            if archived_photos == 0 {
                tx.execute("delete from tasks where source=?", [old_removed_id])?;
                tx.execute("delete from folders where source=?", [old_removed_id])?;
                tx.execute("delete from sources where id=?", [old_removed_id])?;
            } else {
                tx.execute(
                    "update sources set path=? where id=?",
                    params![format!("{new_str}#archived-{old_removed_id}"), old_removed_id],
                )?;
            }
        }

        tx.execute("update sources set path=? where id=?", params![new_str, id])?;
        let mut last_id = 0i64;
        let mut deleted_any = false;
        loop {
            let chunk: Vec<(i64, String, String)> = tx
                .prepare_cached(
                    "select p.id, f.rel, p.name from photos p join folders f on f.id=p.folder
                     where f.source=? and p.id>? order by p.id limit 5000",
                )?
                .query_map(params![id, last_id], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            if chunk.is_empty() {
                break;
            }
            let mut del_stmt =
                tx.prepare_cached("delete from photos where path=? and archived=1 and id!=?")?;
            let mut upd_stmt = tx.prepare_cached("update photos set path=? where id=?")?;
            for (pid, rel, name) in chunk {
                last_id = pid;
                let mut target = new_path.clone();
                for part in rel.split('/').filter(|s| !s.is_empty()) {
                    target.push(part);
                }
                target.push(&name);
                let target_str = target.to_string_lossy().into_owned();
                if del_stmt.execute(params![target_str, pid])? > 0 {
                    deleted_any = true;
                }
                upd_stmt.execute(params![target_str, pid])?;
            }
        }
        if deleted_any {
            let affected: Vec<i64> = tx
                .prepare(
                    "select folder from folder_stats where archived_count>0 and folder not in (select distinct folder from photos where archived=1)",
                )?
                .query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            if !affected.is_empty() {
                tx.execute(
                    "update folder_stats set archived_count=0, archived_tagged=0, archived_fav=0
                     where archived_count>0 and folder not in (select distinct folder from photos where archived=1)",
                    [],
                )?;
            }
        }
        bump(&tx)?;
        tx.commit()?;
        auto_tag
    };

    let _ = queue(host, &json!({"sourceId": id.to_string(), "autoTag": auto_tag}));
    Ok(json!({"ok": true}))
}

pub fn remove_source(host: &Host, body: &Value) -> Result<Value> {
    let id = body["id"]
        .as_str()
        .or(body["sourceId"].as_str())
        .and_then(|s| s.parse::<i64>().ok())
        .context("缺少来源 ID")?;
    let mut db = host.db()?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let exists: bool = tx.query_row(
        "select exists(select 1 from sources where id=? and removed=0)",
        [id],
        |r| r.get(0),
    )?;
    ensure!(exists, "来源不存在或已移出图库");
    ensure!(
        !tx.query_row(
            "select exists(select 1 from tasks where source=? and state in ('queued','counting','running'))",
            [id],
            |r| r.get::<_, bool>(0),
        )?,
        "请先等待或取消该文件夹的扫描任务"
    );
    stats::apply_source_remove_stats(&tx, id)?;
    let archived_count = tx.execute(
        "update photos set archived=1, version=version+1 where archived=0 and folder in (select id from folders where source=?)",
        [id],
    )?;
    tx.execute(
        "update sources set removed=1, removed_at=? where id=?",
        params![now(), id],
    )?;
    stats::finish_source_remove_covers(&tx, id)?;
    bump(&tx)?;
    tx.commit()?;
    Ok(json!({"ok": true, "archived": archived_count}))
}

pub fn purge_archived(host: &Host) -> Result<Value> {
    let mut db = host.db()?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let purged = tx.execute("delete from photos where archived=1", [])?;
    tx.execute(
        "delete from tasks where source in (select id from sources where removed=1)",
        [],
    )?;
    tx.execute(
        "delete from folders where source in (select id from sources where removed=1) and not exists(select 1 from photos where folder=folders.id)",
        [],
    )?;
    tx.execute(
        "delete from sources where removed=1 and not exists(select 1 from folders where source=sources.id)",
        [],
    )?;
    tx.execute(
        "update folder_stats set archived_count=0, archived_tagged=0, archived_fav=0 where archived_count>0",
        [],
    )?;
    bump(&tx)?;
    tx.commit()?;
    Ok(json!({"ok": true, "purged": purged}))
}

fn is_supported_image(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("png" | "jpg" | "jpeg")
    )
}

#[cfg(windows)]
fn is_reparse(path: &Path) -> bool {
    use std::os::windows::fs::MetadataExt;
    path.symlink_metadata()
        .is_ok_and(|m| m.file_attributes() & 0x400 != 0)
}
#[cfg(not(windows))]
fn is_reparse(path: &Path) -> bool {
    path.is_symlink()
}

pub fn verified_source(stored: &Path) -> bool {
    !is_reparse(stored) && stored.canonicalize().is_ok_and(|p| p == stored) && stored.is_file()
}

pub fn file_stamp(path: &Path) -> Result<(i64, i64)> {
    let meta = path.metadata()?;
    Ok((
        meta.len() as i64,
        meta.modified()?.duration_since(UNIX_EPOCH)?.as_nanos() as i64,
    ))
}

fn read_and_hash(path: &Path) -> Result<(Vec<u8>, String)> {
    let meta = path.metadata()?;
    ensure!(meta.len() > 0 && meta.len() <= BYTE_LIMIT, "图片体积超过 32 MiB 上限");
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    File::open(path)?
        .take(BYTE_LIMIT + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        !bytes.is_empty() && bytes.len() as u64 <= BYTE_LIMIT,
        "图片体积超过 32 MiB 上限"
    );
    let sha = hex::encode(Sha256::digest(&bytes));
    Ok((bytes, sha))
}

fn file_sha256(path: &Path) -> Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0_u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn ensure_folder(
    tx: &Connection,
    cache: &mut HashMap<String, i64>,
    source: i64,
    folder: &str,
) -> Result<i64> {
    if let Some(&id) = cache.get(folder) {
        return Ok(id);
    }
    let mut ancestors: Vec<String> = Path::new(folder)
        .ancestors()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .collect();
    ancestors.reverse();
    let mut ins =
        tx.prepare_cached("insert or ignore into folders(source,rel) values(?,?)")?;
    let mut sel = tx.prepare_cached("select id from folders where source=? and rel=?")?;
    for rel in &ancestors {
        if !cache.contains_key(rel) {
            ins.execute(params![source, rel])?;
            let fid: i64 = sel.query_row(params![source, rel], |r| r.get(0))?;
            stats::ensure_folder_stats_row(tx, fid)?;
            cache.insert(rel.clone(), fid);
        }
    }
    Ok(*cache.get(folder).unwrap())
}

fn resize_fast_catmull_rom(image: DynamicImage, dst_w: u32, dst_h: u32) -> DynamicImage {
    let (src_w, src_h) = image.dimensions();
    if src_w == dst_w && src_h == dst_h {
        return image;
    }
    if src_w >= dst_w.saturating_mul(3) && src_h >= dst_h.saturating_mul(3) {
        let mid_w = dst_w.saturating_mul(2).min(src_w);
        let mid_h = dst_h.saturating_mul(2).min(src_h);
        let pre = image.thumbnail_exact(mid_w, mid_h);
        pre.resize_exact(dst_w, dst_h, image::imageops::FilterType::CatmullRom)
    } else {
        image.resize_exact(dst_w, dst_h, image::imageops::FilterType::CatmullRom)
    }
}

fn encode_webp_fast(image: DynamicImage, quality: f32, method: i32) -> Result<Vec<u8>> {
    let mut config = webp::WebPConfig::new().map_err(|_| anyhow::anyhow!("WebP 配置初始化失败"))?;
    config.lossless = 0;
    config.alpha_compression = 1;
    config.quality = quality;
    config.method = method;
    let has_alpha = image.color().has_alpha();
    let encoded = if has_alpha {
        let rgba = image.into_rgba8();
        webp::Encoder::from_rgba(rgba.as_raw(), rgba.width(), rgba.height())
            .encode_advanced(&config)
            .map_err(|e| anyhow::anyhow!("WebP 编码失败: {e:?}"))?
    } else {
        let rgb = image.into_rgb8();
        webp::Encoder::from_rgb(rgb.as_raw(), rgb.width(), rgb.height())
            .encode_advanced(&config)
            .map_err(|e| anyhow::anyhow!("WebP 编码失败: {e:?}"))?
    };
    Ok(encoded.to_vec())
}

fn decode_static_image(bytes: &[u8]) -> Result<(u32, u32, &'static str, DynamicImage)> {
    let reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    let fmt = reader.format().context("未知图片格式")?;
    ensure!(
        matches!(fmt, image::ImageFormat::Jpeg | image::ImageFormat::Png),
        "仅支持静态 JPEG/PNG"
    );
    if fmt == image::ImageFormat::Png {
        let d = image::codecs::png::PngDecoder::new(Cursor::new(bytes))?;
        ensure!(!d.is_apng()?, "跳过动画 PNG");
    }
    let mut decoder = reader.into_decoder()?;
    let (raw_w, raw_h) = decoder.dimensions();
    ensure!(
        raw_w > 0 && raw_h > 0 && u64::from(raw_w) * u64::from(raw_h) <= PIXEL_LIMIT,
        "图片像素超过 4000 万上限"
    );
    let orientation = decoder.orientation()?;
    let mut image = DynamicImage::from_decoder(decoder)?;
    image.apply_orientation(orientation);
    let (w, h) = image.dimensions();
    let format = if fmt == image::ImageFormat::Png {
        "png"
    } else {
        "jpeg"
    };
    Ok((w, h, format, image))
}

pub fn decode_and_thumb_from_bytes(bytes: &[u8]) -> Result<(u32, u32, &'static str, Vec<u8>)> {
    let (w, h, format, image) = decode_static_image(bytes)?;
    let (tw, th) = calc_waterfall_thumb_dims(w, h);
    let thumb = resize_fast_catmull_rom(image, tw, th);
    let data = encode_webp_fast(thumb, THUMB_QUALITY, THUMB_WEBP_METHOD)?;
    Ok((w, h, format, data))
}

pub fn decode_and_preview_from_bytes(bytes: &[u8]) -> Result<Vec<u8>> {
    let (w, h, _, image) = decode_static_image(bytes)?;
    let scale = 1.0f64
        .min(512.0 / f64::from(w.min(h)))
        .min(1536.0 / f64::from(w.max(h)));
    let pw = ((w as f64 * scale).round() as u32).max(1);
    let ph = ((h as f64 * scale).round() as u32).max(1);
    let preview = resize_fast_catmull_rom(image, pw, ph);
    encode_webp_fast(preview, 82.0, THUMB_WEBP_METHOD)
}

pub fn read_image_bytes(path: &Path) -> Result<Vec<u8>> {
    let meta = path.metadata()?;
    ensure!(meta.len() > 0 && meta.len() <= BYTE_LIMIT, "图片体积超过 32 MiB 上限");
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    File::open(path)?
        .take(BYTE_LIMIT + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        !bytes.is_empty() && bytes.len() as u64 <= BYTE_LIMIT,
        "图片体积超过 32 MiB 上限"
    );
    Ok(bytes)
}

fn decode_and_thumb(path: &Path) -> Result<(u32, u32, &'static str, Vec<u8>)> {
    let bytes = read_image_bytes(path)?;
    decode_and_thumb_from_bytes(&bytes)
}

pub fn valid_pack_record(file: &mut File, off: u64, len: u64) -> bool {
    if len < 12 {
        return false;
    }
    let Ok(meta) = file.metadata() else {
        return false;
    };
    let Some(end) = off.checked_add(len) else {
        return false;
    };
    if end > meta.len() {
        return false;
    }
    if file.seek(SeekFrom::Start(off)).is_err() {
        return false;
    }
    let mut hdr = [0_u8; 12];
    if file.read_exact(&mut hdr).is_err() {
        return false;
    }
    if &hdr[0..4] != b"RIFF" || &hdr[8..12] != b"WEBP" {
        return false;
    }
    let riff_size = u32::from_le_bytes([hdr[4], hdr[5], hdr[6], hdr[7]]) as u64;
    riff_size + 8 == len || riff_size + 8 + (riff_size & 1) == len
}

pub fn thumb_available(
    dir: &Path,
    pack: Option<i64>,
    off: Option<i64>,
    len: Option<i64>,
    thumb_version: i64,
) -> bool {
    if thumb_version <= 0 {
        return false;
    }
    let (Some(pack), Some(off), Some(len)) = (pack, off, len) else {
        return false;
    };
    if pack < 0 || off < 0 || len < 12 {
        return false;
    }
    File::open(pack_path(dir, pack))
        .is_ok_and(|mut f| valid_pack_record(&mut f, off as u64, len as u64))
}

fn audit_single_pack(
    db: &Connection,
    dir: &Path,
    pack: i64,
    invalid_ids: &mut Vec<i64>,
    max_valid_pack: &mut i64,
    bumped_min_pack: &mut i64,
) -> Result<(bool, Option<(i64, i64, usize)>)> {
    if pack < 0 {
        let mut stmt = db.prepare("select id from photos where pack=?")?;
        for r in stmt.query_map([pack], |r| r.get::<_, i64>(0))? {
            invalid_ids.push(r?);
        }
        return Ok((false, None));
    }
    let path = pack_path(dir, pack);
    let Ok(mut file) = File::open(&path) else {
        let mut stmt = db.prepare("select id from photos where pack=?")?;
        for r in stmt.query_map([pack], |r| r.get::<_, i64>(0))? {
            invalid_ids.push(r?);
        }
        *bumped_min_pack = (*bumped_min_pack).max(pack + 1);
        return Ok((false, None));
    };
    let meta = file.metadata()?;
    let file_len = meta.len();
    let file_mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as i64)
        .unwrap_or(0);

    let rows: Vec<(i64, Option<i64>, Option<i64>)> = db
        .prepare("select id, off, len from photos where pack=? order by off, len, id")?
        .query_map([pack], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut candidates: Vec<(i64, u64, u64)> = Vec::with_capacity(rows.len());
    let mut had_oob = false;
    let mut had_overlap = false;
    let mut sweep_end: u64 = 0;

    for (id, off, len) in rows {
        let (Some(off), Some(len)) = (off, len) else {
            invalid_ids.push(id);
            had_oob = true;
            continue;
        };
        if off < 0 || len < 12 {
            invalid_ids.push(id);
            had_oob = true;
            continue;
        }
        let (off_u, len_u) = (off as u64, len as u64);
        let Some(end) = off_u.checked_add(len_u) else {
            invalid_ids.push(id);
            had_oob = true;
            continue;
        };
        if end > file_len {
            invalid_ids.push(id);
            had_oob = true;
            continue;
        }
        if off_u < sweep_end {
            had_overlap = true;
        }
        if end > sweep_end {
            sweep_end = end;
        }
        candidates.push((id, off_u, len_u));
    }

    if !had_oob && !had_overlap && !candidates.is_empty() {
        let first = candidates[0];
        let last = candidates[candidates.len() - 1];
        let first_ok = valid_pack_record(&mut file, first.1, first.2);
        let last_ok = candidates.len() == 1 || valid_pack_record(&mut file, last.1, last.2);
        if first_ok && last_ok {
            *max_valid_pack = (*max_valid_pack).max(pack);
            return Ok((true, Some((file_len as i64, file_mtime, candidates.len()))));
        }
    }

    let mut valid_hdr: Vec<(i64, u64, u64)> = Vec::with_capacity(candidates.len());
    for (id, off_u, len_u) in candidates {
        if valid_pack_record(&mut file, off_u, len_u) {
            valid_hdr.push((id, off_u, len_u));
        } else {
            invalid_ids.push(id);
        }
    }

    let mut collided = HashSet::new();
    let mut active: Option<(i64, u64)> = None;
    for &(id, off_u, len_u) in &valid_hdr {
        let end = off_u + len_u;
        if let Some((prev_id, prev_end)) = active {
            if off_u < prev_end {
                collided.insert(prev_id);
                collided.insert(id);
                if end > prev_end {
                    active = Some((id, end));
                }
                continue;
            }
        }
        active = Some((id, end));
    }

    let valid_count = valid_hdr.len().saturating_sub(collided.len());
    invalid_ids.extend(collided);
    if valid_count > 0 {
        *max_valid_pack = (*max_valid_pack).max(pack);
        Ok((true, Some((file_len as i64, file_mtime, valid_count))))
    } else {
        Ok((false, None))
    }
}

pub fn audit_packs(db: &mut Connection, dir: &Path) -> Result<usize> {
    let tracked: HashMap<i64, (i64, i64, i64)> = db
        .prepare("select pack, file_len, file_mtime, record_count from pack_meta")?
        .query_map([], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?, r.get(3)?))))?
        .collect::<rusqlite::Result<HashMap<_, _>>>()?;

    let untracked_packs: Vec<i64> = db
        .prepare(
            "select distinct pack from photos
             where pack is not null
               and pack not in (select pack from pack_meta)",
        )?
        .query_map([], |r| r.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut invalid_ids = Vec::new();
    let mut max_valid_pack: i64 = -1;
    let mut bumped_min_pack: i64 = 0;
    let mut meta_upserts: Vec<(i64, i64, i64, usize)> = Vec::new();
    let mut meta_deletes: Vec<i64> = Vec::new();

    for (&pack, &(rec_len, rec_mtime, _)) in &tracked {
        let path = pack_path(dir, pack);
        if let Ok(meta) = path.metadata() {
            let f_len = meta.len() as i64;
            let f_mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos() as i64)
                .unwrap_or(0);
            if f_len == rec_len && f_mtime == rec_mtime && f_mtime != 0 {
                max_valid_pack = max_valid_pack.max(pack);
                continue;
            }
        }
        let (keep, info) = audit_single_pack(
            db,
            dir,
            pack,
            &mut invalid_ids,
            &mut max_valid_pack,
            &mut bumped_min_pack,
        )?;
        if keep {
            if let Some((flen, fmtime, cnt)) = info {
                meta_upserts.push((pack, flen, fmtime, cnt));
            }
        } else {
            meta_deletes.push(pack);
        }
    }

    for pack in untracked_packs {
        let (keep, info) = audit_single_pack(
            db,
            dir,
            pack,
            &mut invalid_ids,
            &mut max_valid_pack,
            &mut bumped_min_pack,
        )?;
        if keep {
            if let Some((flen, fmtime, cnt)) = info {
                meta_upserts.push((pack, flen, fmtime, cnt));
            }
        }
    }

    let existing_next = setting(db, "next_pack")
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    let next_pack = existing_next.max(max_valid_pack).max(bumped_min_pack);
    if !invalid_ids.is_empty()
        || !meta_upserts.is_empty()
        || !meta_deletes.is_empty()
        || next_pack != existing_next
    {
        let ts = now();
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        {
            let mut stmt =
                tx.prepare("update photos set pack=null, off=null, len=null where id=?")?;
            for &id in &invalid_ids {
                stmt.execute([id])?;
            }
        }
        for pack in meta_deletes {
            tx.execute("delete from pack_meta where pack=?", [pack])?;
        }
        {
            let mut stmt = tx.prepare(
                "insert into pack_meta(pack,file_len,file_mtime,record_count,audited_at)
                 values(?1,?2,?3,?4,?5)
                 on conflict(pack) do update set
                   file_len=excluded.file_len,
                   file_mtime=excluded.file_mtime,
                   record_count=excluded.record_count,
                   audited_at=excluded.audited_at",
            )?;
            for (pack, flen, fmtime, cnt) in meta_upserts {
                stmt.execute(params![pack, flen, fmtime, cnt as i64, ts])?;
            }
        }
        set(&tx, "next_pack", &next_pack.to_string())?;
        tx.commit()?;
    }
    Ok(invalid_ids.len())
}

fn read_pack_slice(dir: &Path, pack: i64, off: i64, len: i64) -> Result<Vec<u8>> {
    let mut file = File::open(pack_path(dir, pack))?;
    file.seek(SeekFrom::Start(u64::try_from(off)?))?;
    let mut buf = vec![0_u8; usize::try_from(len)?];
    file.read_exact(&mut buf)?;
    Ok(buf)
}

pub fn repair_thumb(host: &Host, id: i64) -> Result<Vec<u8>> {
    let (path_str, bytes, mtime, pack, off, len, thumb_ver): (
        String,
        i64,
        i64,
        Option<i64>,
        Option<i64>,
        Option<i64>,
        i64,
    ) = host
        .read_db()?
        .query_row(
            "select path, bytes, mtime, pack, off, len, thumb_version from photos where id=? and archived=0 and missing=0",
            [id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                ))
            },
        )
        .optional()?
        .context("MEDIA_NOT_FOUND")?;
    if thumb_available(&host.data, pack, off, len, thumb_ver) {
        if let Ok(buf) = read_pack_slice(&host.data, pack.unwrap(), off.unwrap(), len.unwrap()) {
            return Ok(buf);
        }
    }
    let path = PathBuf::from(&path_str);
    ensure!(verified_source(&path), "MEDIA_NOT_FOUND");
    ensure!(file_stamp(&path)? == (bytes, mtime), "MEDIA_NOT_FOUND");
    let (_, _, _, webp) = decode_and_thumb(&path)?;
    ensure!(file_stamp(&path)? == (bytes, mtime), "MEDIA_NOT_FOUND");

    let mut db = host.db()?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let current: Option<(i64, i64, Option<i64>, Option<i64>, Option<i64>, i64)> = tx
        .query_row(
            "select bytes, mtime, pack, off, len, thumb_version from photos where id=? and archived=0 and missing=0",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .optional()?;
    let Some((cb, cm, cp, co, cl, cv)) = current else {
        bail!("MEDIA_NOT_FOUND");
    };
    ensure!(cb == bytes && cm == mtime, "MEDIA_NOT_FOUND");
    if thumb_available(&host.data, cp, co, cl, cv) {
        if let Ok(buf) = read_pack_slice(&host.data, cp.unwrap(), co.unwrap(), cl.unwrap()) {
            return Ok(buf);
        }
    }
    let old_state = stats::load_photo_state(&tx, id)?;
    let ptrs = host
        .pack_writer
        .lock()
        .unwrap()
        .append_batch(&tx, &host.data, &[&webp])?;
    let (new_pack, new_off, new_len) = ptrs[0];
    tx.execute(
        "update photos set pack=?, off=?, len=?, thumb_spec=?, thumb_version=case when thumb_version>0 then thumb_version else 1 end where id=? and mtime=?",
        params![new_pack, new_off, new_len, CURRENT_THUMB_SPEC, id, mtime],
    )?;
    if let (Some(old), Some(new_s)) = (old_state, stats::load_photo_state(&tx, id)?) {
        stats::apply_folder_delta(&tx, Some(&old), Some(&new_s))?;
        if old.thumb_version == 0 && new_s.thumb_version > 0 {
            stats::refresh_tag_covers_for_photo(host, &tx, &new_s)?;
        }
    }
    tx.commit()?;
    Ok(webp)
}

pub fn clear_finished_tasks(host: &Host) -> Result<Value> {
    let mut db = host.db()?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let cleared = tx.execute(
        "delete from tasks where state not in ('queued','counting','running')",
        [],
    )?;
    tx.commit()?;
    Ok(json!({ "ok": true, "cleared": cleared }))
}

fn parse_pack_index(file_name: &str) -> Option<i64> {
    let rest = file_name.strip_prefix("thumb-")?.strip_suffix(".pack")?;
    rest.parse::<i64>().ok().filter(|&n| n >= 0)
}

pub fn clear_thumbs(host: &Host) -> Result<Value> {
    let mut db = host.db()?;
    let active: i64 = db.query_row(
        "select count(*) from tasks where state in ('queued','counting','running')",
        [],
        |r| r.get(0),
    )?;
    ensure!(active == 0, "扫描任务进行中，请等待完成或取消后再清理缩略图");

    let mut pw = host.pack_writer.lock().unwrap();
    let stored_next = setting(&db, "next_pack")
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    let mut next_pack = stored_next;
    // Close active pack file handle before removing .pack files on Windows.
    pw.reset(next_pack);

    let mut removed_packs = 0u64;
    let mut reclaimed_pack_bytes = 0u64;
    let packs_dir = host.data.join("packs");
    if let Ok(entries) = std::fs::read_dir(&packs_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                continue;
            };
            let Some(idx) = parse_pack_index(name_str) else {
                continue;
            };
            if idx >= next_pack {
                next_pack = idx + 1;
            }
            let path = entry.path();
            let len = entry.metadata().map(|m| m.len()).unwrap_or(0);
            if std::fs::remove_file(&path).is_ok() {
                removed_packs += 1;
                reclaimed_pack_bytes = reclaimed_pack_bytes.saturating_add(len);
            }
        }
    }
    pw.reset(next_pack);

    let reclaimed_preview_bytes = host.preview_cache.clear();

    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let reset_photos = tx.execute(
        "update photos set pack=null, off=null, len=null, thumb_version=0 where pack is not null or thumb_version>0",
        [],
    )?;
    tx.execute("delete from pack_meta", [])?;
    tx.execute("update folder_stats set cover_thumb=0", [])?;
    set(&tx, "next_pack", &next_pack.to_string())?;
    bump(&tx)?;
    tx.commit()?;
    drop(pw);
    drop(db);
    host.checkpoint_passive();

    Ok(json!({
        "ok": true,
        "resetPhotos": reset_photos,
        "removedPacks": removed_packs,
        "reclaimedPackBytes": reclaimed_pack_bytes,
        "reclaimedPreviewBytes": reclaimed_preview_bytes,
        "reclaimedBytes": reclaimed_pack_bytes.saturating_add(reclaimed_preview_bytes),
    }))
}

enum WalkMsg {
    Paths(Vec<PathBuf>),
    WalkError(String),
}

struct DecodeJob {
    path: PathBuf,
    path_text: String,
    folder_rel: String,
    file_name: String,
    bytes: i64,
    mtime: i64,
    existing: Option<(i64, i64, i64, bool, i64, i64, i64, String)>, // id, old_b, old_m, missing, v, archived, cl_done, old_sha
    needs_decode: bool,
}

#[allow(clippy::type_complexity)]
enum CommitItem {
    Skip {
        id: i64,
        needs_tag: bool,
    },
    Tier1Wake {
        id: i64,
        folder_rel: String,
        file_name: String,
        archived: i64,
        cl_done: i64,
        sha: Option<String>,
    },
    RebuildThumb {
        id: i64,
        folder_rel: String,
        file_name: String,
        archived: i64,
        cl_done: i64,
        sha: Option<String>,
        webp: Vec<u8>,
    },
    Changed {
        id: i64,
        folder_rel: String,
        file_name: String,
        width: u32,
        height: u32,
        bytes: i64,
        format: &'static str,
        mtime: i64,
        archived: i64,
        sha: String,
        webp: Vec<u8>,
    },
    Tier2 {
        cand_id: i64,
        cand_path: String,
        folder_rel: String,
        file_name: String,
        path_text: String,
        bytes: i64,
        mtime: i64,
        sha: String,
        webp: Option<Vec<u8>>,
    },
    Fresh {
        folder_rel: String,
        file_name: String,
        path_text: String,
        width: u32,
        height: u32,
        bytes: i64,
        format: &'static str,
        mtime: i64,
        sha: String,
        webp: Vec<u8>,
    },
    Error {
        path: Option<PathBuf>,
        msg: String,
    },
}

fn scan(
    host: &Shared,
    root: &Path,
    source: i64,
    job: i64,
    tag: bool,
    cancel: &AtomicBool,
) -> Result<bool> {
    let cancelled = || cancel.load(Ordering::SeqCst) || *host.shutdown.borrow();

    host.db()?.execute(
        "update tasks set state='running', phase='scanning' where id=?",
        [job],
    )?;

    let has_archived: bool = host.read_db()?.query_row(
        "select exists(select 1 from photos where archived=1 and sha256!='')",
        [],
        |r| r.get(0),
    )?;
    let has_archived_flag = AtomicBool::new(has_archived);
    let discovered_total = AtomicI64::new(0);
    let walk_complete = AtomicBool::new(true);

    let (walk_tx, walk_rx) = mpsc::sync_channel::<WalkMsg>(8);
    let (decode_tx, decode_rx) = mpsc::sync_channel::<DecodeJob>(256);
    let (commit_tx, commit_rx) = mpsc::sync_channel::<CommitItem>(512);
    let decode_rx = Arc::new(Mutex::new(decode_rx));

    let num_workers = thumb_worker_count();

    let mut aborted = false;

    std::thread::scope(|s| {
        // Stage 1: Streaming directory walker (no full path Vec in memory)
        let walk_commit_tx = commit_tx.clone();
        let cancelled_ref = &cancelled;
        let discovered_ref = &discovered_total;
        let walk_complete_ref = &walk_complete;
        s.spawn(move || {
            let mut batch = Vec::with_capacity(BATCH_SIZE);
            for entry in WalkDir::new(root)
                .follow_links(false)
                .sort_by_file_name()
                .into_iter()
                .filter_entry(|e| !is_reparse(e.path()))
            {
                if cancelled_ref() {
                    walk_complete_ref.store(false, Ordering::Release);
                    break;
                }
                let entry = match entry {
                    Ok(e) => e,
                    Err(e) => {
                        walk_complete_ref.store(false, Ordering::Release);
                        let _ = walk_tx.send(WalkMsg::WalkError(format!("{e}")));
                        continue;
                    }
                };
                if !entry.file_type().is_file() {
                    continue;
                }
                let path = entry.path();
                if !is_supported_image(path) {
                    continue;
                }
                discovered_ref.fetch_add(1, Ordering::Relaxed);
                batch.push(path.to_path_buf());
                if batch.len() >= BATCH_SIZE {
                    let full = std::mem::replace(&mut batch, Vec::with_capacity(BATCH_SIZE));
                    if walk_tx.send(WalkMsg::Paths(full)).is_err() {
                        break;
                    }
                }
            }
            if !batch.is_empty() && !cancelled_ref() {
                let _ = walk_tx.send(WalkMsg::Paths(batch));
            }
            drop(walk_tx);
            drop(walk_commit_tx);
        });

        // Stage 2: Batched DB classifier
        let cls_commit_tx = commit_tx.clone();
        let host_ref = host;
        s.spawn(move || {
            let db = match host_ref.read_db() {
                Ok(db) => db,
                Err(e) => {
                    let _ = cls_commit_tx.send(CommitItem::Error {
                        path: None,
                        msg: format!("{e:#}"),
                    });
                    return;
                }
            };
            while let Ok(msg) = walk_rx.recv() {
                if cancelled_ref() {
                    break;
                }
                let paths = match msg {
                    WalkMsg::WalkError(msg) => {
                        let _ = cls_commit_tx.send(CommitItem::Error { path: None, msg });
                        continue;
                    }
                    WalkMsg::Paths(p) => p,
                };

                struct Prepped {
                    path: PathBuf,
                    path_text: String,
                    lower_key: String,
                    folder_rel: String,
                    file_name: String,
                    bytes: i64,
                    mtime: i64,
                }
                let mut valid = Vec::with_capacity(paths.len());
                for path in paths {
                    if !verified_source(&path) {
                        let _ = cls_commit_tx.send(CommitItem::Error {
                            path: Some(path),
                            msg: "原图路径不再属于该来源".into(),
                        });
                        continue;
                    }
                    let (bytes, mtime) = match file_stamp(&path) {
                        Ok(st) => st,
                        Err(e) => {
                            let _ = cls_commit_tx.send(CommitItem::Error {
                                path: Some(path),
                                msg: format!("{e:#}"),
                            });
                            continue;
                        }
                    };
                    let Some(path_text) = path.to_str().map(str::to_owned) else {
                        let _ = cls_commit_tx.send(CommitItem::Error {
                            path: Some(path),
                            msg: "原图路径不是 Unicode".into(),
                        });
                        continue;
                    };
                    let Ok(rel_parent) = path
                        .parent()
                        .context("文件夹不可用")
                        .and_then(|p| Ok(p.strip_prefix(root)?.to_string_lossy().replace('\\', "/")))
                    else {
                        let _ = cls_commit_tx.send(CommitItem::Error {
                            path: Some(path),
                            msg: "原图路径不再属于该来源".into(),
                        });
                        continue;
                    };
                    let file_name = path
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned();
                    let lower_key = path_text.to_lowercase();
                    valid.push(Prepped {
                        path,
                        path_text,
                        lower_key,
                        folder_rel: rel_parent,
                        file_name,
                        bytes,
                        mtime,
                    });
                }

                if valid.is_empty() {
                    continue;
                }

                #[allow(clippy::type_complexity)]
                type PriorRow = (
                    i64,
                    i64,
                    i64,
                    bool,
                    i64,
                    i64,
                    i64,
                    String,
                    Option<i64>,
                    Option<i64>,
                    Option<i64>,
                );
                let mut existing_map: HashMap<String, PriorRow> = HashMap::with_capacity(valid.len());
                let placeholders: String = (0..valid.len()).map(|_| "?").collect::<Vec<_>>().join(",");
                let sql = format!(
                    "select id, path, bytes, mtime, missing, thumb_version, archived, cl_done, sha256, pack, off, len
                     from photos where path in ({placeholders})"
                );
                let args: Vec<Sql> = valid
                    .iter()
                    .map(|p| Sql::Text(p.path_text.clone()))
                    .collect();
                if let Ok(mut stmt) = db.prepare(&sql) {
                    if let Ok(mut rows) = stmt.query(params_from_iter(args)) {
                        while let Ok(Some(r)) = rows.next() {
                            let path_str: String = r.get(1).unwrap_or_default();
                            if let (
                                Ok(id),
                                Ok(b),
                                Ok(m),
                                Ok(missing),
                                Ok(v),
                                Ok(archived),
                                Ok(cl_done),
                                Ok(sha),
                                Ok(pack),
                                Ok(off),
                                Ok(len),
                            ) = (
                                r.get(0),
                                r.get(2),
                                r.get(3),
                                r.get(4),
                                r.get(5),
                                r.get(6),
                                r.get(7),
                                r.get(8),
                                r.get(9),
                                r.get(10),
                                r.get(11),
                            ) {
                                existing_map.insert(
                                    path_str.to_lowercase(),
                                    (id, b, m, missing, v, archived, cl_done, sha, pack, off, len),
                                );
                            }
                        }
                    }
                }

                for item in valid {
                    if cancelled() {
                        break;
                    }
                    if let Some((id, b, m, missing, v, archived, cl_done, old_sha, pack, off, len)) =
                        existing_map.remove(&item.lower_key)
                    {
                        if b == item.bytes && m == item.mtime {
                            let has_thumb = thumb_available(&host_ref.data, pack, off, len, v);
                            if has_thumb && archived == 0 && !missing {
                                if old_sha.is_empty() {
                                    let job = DecodeJob {
                                        path: item.path,
                                        path_text: item.path_text,
                                        folder_rel: item.folder_rel,
                                        file_name: item.file_name,
                                        bytes: item.bytes,
                                        mtime: item.mtime,
                                        existing: Some((
                                            id, b, m, missing, v, archived, cl_done, old_sha,
                                        )),
                                        needs_decode: false,
                                    };
                                    let _ = decode_tx.send(job);
                                } else {
                                    let _ = cls_commit_tx.send(CommitItem::Skip {
                                        id,
                                        needs_tag: cl_done == 0,
                                    });
                                }
                                continue;
                            }
                            if has_thumb {
                                if old_sha.is_empty() {
                                    let job = DecodeJob {
                                        path: item.path,
                                        path_text: item.path_text,
                                        folder_rel: item.folder_rel,
                                        file_name: item.file_name,
                                        bytes: item.bytes,
                                        mtime: item.mtime,
                                        existing: Some((
                                            id, b, m, missing, v, archived, cl_done, old_sha,
                                        )),
                                        needs_decode: false,
                                    };
                                    let _ = decode_tx.send(job);
                                } else {
                                    let _ = cls_commit_tx.send(CommitItem::Tier1Wake {
                                        id,
                                        folder_rel: item.folder_rel,
                                        file_name: item.file_name,
                                        archived,
                                        cl_done,
                                        sha: None,
                                    });
                                }
                                continue;
                            }
                        }
                        let _ = decode_tx.send(DecodeJob {
                            path: item.path,
                            path_text: item.path_text,
                            folder_rel: item.folder_rel,
                            file_name: item.file_name,
                            bytes: item.bytes,
                            mtime: item.mtime,
                            existing: Some((id, b, m, missing, v, archived, cl_done, old_sha)),
                            needs_decode: true,
                        });
                    } else {
                        let _ = decode_tx.send(DecodeJob {
                            path: item.path,
                            path_text: item.path_text,
                            folder_rel: item.folder_rel,
                            file_name: item.file_name,
                            bytes: item.bytes,
                            mtime: item.mtime,
                            existing: None,
                            needs_decode: true,
                        });
                    }
                }
            }
            drop(decode_tx);
            drop(cls_commit_tx);
        });

        // Stage 3: Parallel worker pool (single-pass read + SHA-256 + WebP thumbnail)
        for _ in 0..num_workers {
            let rx = decode_rx.clone();
            let tx = commit_tx.clone();
            let has_arch = &has_archived_flag;
            s.spawn(move || {
                loop {
                    if cancelled() {
                        break;
                    }
                    let job = {
                        let Ok(guard) = rx.lock() else { break };
                        guard.recv()
                    };
                    let Ok(djob) = job else { break };

                    if let Some((id, b, m, missing, _v, archived, cl_done, old_sha)) =
                        djob.existing
                    {
                        if !djob.needs_decode {
                            // Hash-only path for existing file without sha256
                            let sha = file_sha256(&djob.path).ok();
                            if archived == 0 && !missing {
                                // Only update sha if unchanged
                                let _ = tx.send(CommitItem::Tier1Wake {
                                    id,
                                    folder_rel: djob.folder_rel,
                                    file_name: djob.file_name,
                                    archived,
                                    cl_done,
                                    sha,
                                });
                            } else {
                                let _ = tx.send(CommitItem::Tier1Wake {
                                    id,
                                    folder_rel: djob.folder_rel,
                                    file_name: djob.file_name,
                                    archived,
                                    cl_done,
                                    sha,
                                });
                            }
                            continue;
                        }

                        if b == djob.bytes && m == djob.mtime {
                            // Rebuild thumb only, keep tags
                            let res = (|| -> Result<CommitItem> {
                                let (raw, sha_calc) = read_and_hash(&djob.path)?;
                                let (_, _, _, webp) = decode_and_thumb_from_bytes(&raw)?;
                                ensure!(
                                    file_stamp(&djob.path)? == (djob.bytes, djob.mtime),
                                    "生成缩略图期间原图已更改"
                                );
                                Ok(CommitItem::RebuildThumb {
                                    id,
                                    folder_rel: djob.folder_rel,
                                    file_name: djob.file_name,
                                    archived,
                                    cl_done,
                                    sha: if old_sha.is_empty() {
                                        Some(sha_calc)
                                    } else {
                                        None
                                    },
                                    webp,
                                })
                            })();
                            match res {
                                Ok(item) => {
                                    let _ = tx.send(item);
                                }
                                Err(e) => {
                                    let _ = tx.send(CommitItem::Error {
                                        path: Some(djob.path),
                                        msg: format!("{e:#}"),
                                    });
                                }
                            }
                        } else {
                            // File content changed on disk
                            let res = (|| -> Result<CommitItem> {
                                let (raw, sha) = read_and_hash(&djob.path)?;
                                let (width, height, format, webp) =
                                    decode_and_thumb_from_bytes(&raw)?;
                                ensure!(
                                    file_stamp(&djob.path)? == (djob.bytes, djob.mtime),
                                    "生成缩略图期间原图已更改"
                                );
                                Ok(CommitItem::Changed {
                                    id,
                                    folder_rel: djob.folder_rel,
                                    file_name: djob.file_name,
                                    width,
                                    height,
                                    bytes: djob.bytes,
                                    format,
                                    mtime: djob.mtime,
                                    archived,
                                    sha,
                                    webp,
                                })
                            })();
                            match res {
                                Ok(item) => {
                                    let _ = tx.send(item);
                                }
                                Err(e) => {
                                    let _ = tx.send(CommitItem::Error {
                                        path: Some(djob.path),
                                        msg: format!("{e:#}"),
                                    });
                                }
                            }
                        }
                        continue;
                    }

                    // Brand new path: single-pass read+hash, check Tier-2 archived match before decoding WebP!
                    let res = (|| -> Result<CommitItem> {
                        let (raw, sha) = read_and_hash(&djob.path)?;
                        if has_arch.load(Ordering::Relaxed) {
                            let db = host.read_db()?;
                            let cands: Vec<(
                                i64,
                                String,
                                Option<i64>,
                                Option<i64>,
                                Option<i64>,
                                i64,
                            )> = db
                                .prepare_cached(
                                    "select id, path, pack, off, len, thumb_version
                                     from photos
                                     where archived=1 and sha256=?
                                     order by cl_done desc, thumb_version desc, imported desc limit 5",
                                )?
                                .query_map([&sha], |r| {
                                    Ok((
                                        r.get(0)?,
                                        r.get(1)?,
                                        r.get(2)?,
                                        r.get(3)?,
                                        r.get(4)?,
                                        r.get(5)?,
                                    ))
                                })?
                                .collect::<rusqlite::Result<Vec<_>>>()?;
                            if let Some(&(cand_id, ref cand_path, pack, off, len, tv)) = cands
                                .iter()
                                .find(|(_, cp, ..)| !Path::new(cp).try_exists().unwrap_or(true))
                                .or_else(|| cands.first())
                            {
                                let webp = if thumb_available(&host.data, pack, off, len, tv) {
                                    None
                                } else {
                                    Some(decode_and_thumb_from_bytes(&raw)?.3)
                                };
                                ensure!(
                                    file_stamp(&djob.path)? == (djob.bytes, djob.mtime),
                                    "唤醒期间原图已更改"
                                );
                                return Ok(CommitItem::Tier2 {
                                    cand_id,
                                    cand_path: cand_path.clone(),
                                    folder_rel: djob.folder_rel,
                                    file_name: djob.file_name,
                                    path_text: djob.path_text,
                                    bytes: djob.bytes,
                                    mtime: djob.mtime,
                                    sha,
                                    webp,
                                });
                            }
                        }

                        let (width, height, format, webp) = decode_and_thumb_from_bytes(&raw)?;
                        ensure!(
                            file_stamp(&djob.path)? == (djob.bytes, djob.mtime),
                            "生成缩略图期间原图已更改"
                        );
                        Ok(CommitItem::Fresh {
                            folder_rel: djob.folder_rel,
                            file_name: djob.file_name,
                            path_text: djob.path_text,
                            width,
                            height,
                            bytes: djob.bytes,
                            format,
                            mtime: djob.mtime,
                            sha,
                            webp,
                        })
                    })();
                    match res {
                        Ok(item) => {
                            let _ = tx.send(item);
                        }
                        Err(e) => {
                            let _ = tx.send(CommitItem::Error {
                                path: Some(djob.path),
                                msg: format!("{e:#}"),
                            });
                        }
                    }
                }
            });
        }
        drop(commit_tx);

        // Stage 4: Single-writer batched pack + SQLite committer
        let mut batch: Vec<CommitItem> = Vec::with_capacity(BATCH_SIZE);
        let mut folder_cache: HashMap<String, i64> = HashMap::new();
        let mut committed_total: i64 = 0;

        let flush_batch = |batch: &mut Vec<CommitItem>,
                           folder_cache: &mut HashMap<String, i64>,
                           committed_total: &mut i64|
         -> Result<()> {
            let total_seen = discovered_total.load(Ordering::Relaxed);
            if batch.is_empty() {
                let _ = host
                    .db()?
                    .execute("update tasks set total=? where id=?", params![total_seen, job]);
                return Ok(());
            }
            let items = std::mem::take(batch);
            let mut db = host.db()?;
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;

            // Collect all WebP blobs in deterministic order and write in ONE batched fsync!
            let mut blob_slices: Vec<&[u8]> = Vec::new();
            for item in &items {
                match item {
                    CommitItem::RebuildThumb { webp, .. }
                    | CommitItem::Changed { webp, .. }
                    | CommitItem::Fresh { webp, .. } => blob_slices.push(webp.as_slice()),
                    CommitItem::Tier2 {
                        webp: Some(webp), ..
                    } => blob_slices.push(webp.as_slice()),
                    _ => {}
                }
            }
            let ptrs = host
                .pack_writer
                .lock()
                .unwrap()
                .append_batch(&tx, &host.data, &blob_slices)?;
            let mut ptr_idx = 0usize;

            let mut d_scanned = 0i64;
            let mut d_imported = 0i64;
            let mut d_restored = 0i64;
            let mut d_skipped = 0i64;
            let mut d_thumbs = 0i64;
            let mut d_failed = 0i64;
            let mut last_err: Option<String> = None;
            let mut any_visible_change = false;
            let mut any_needs_tag = false;
            let batch_ts = now();

            let mut existing_err_count: Option<i64> = None;

            for item in items {
                match item {
                    CommitItem::Skip { id, needs_tag } => {
                        tx.execute(
                            "update photos set scan_epoch=? where id=?",
                            params![job, id],
                        )?;
                        d_scanned += 1;
                        d_skipped += 1;
                        if needs_tag {
                            any_needs_tag = true;
                        }
                    }
                    CommitItem::Tier1Wake {
                        id,
                        folder_rel,
                        file_name,
                        archived,
                        cl_done,
                        sha,
                    } => {
                        let old_state = stats::load_photo_state(&tx, id)?;
                        let folder_id = ensure_folder(&tx, folder_cache, source, &folder_rel)?;
                        let was_hidden = old_state.as_ref().is_some_and(|s| !s.is_visible());
                        if let Some(s) = sha {
                            tx.execute(
                                "update photos set folder=?, name=?, archived=0, missing=0, scan_epoch=?, sha256=?, version=case when archived>0 or missing>0 then version+1 else version end where id=?",
                                params![folder_id, file_name, job, s, id],
                            )?;
                        } else {
                            tx.execute(
                                "update photos set folder=?, name=?, archived=0, missing=0, scan_epoch=?, version=case when archived>0 or missing>0 then version+1 else version end where id=?",
                                params![folder_id, file_name, job, id],
                            )?;
                        }
                        if let (Some(old_s), Some(new_s)) =
                            (old_state, stats::load_photo_state(&tx, id)?)
                        {
                            stats::apply_folder_delta(&tx, Some(&old_s), Some(&new_s))?;
                            if !old_s.is_visible() && new_s.is_visible() {
                                let eff = stats::load_effective_photo_tags(&tx, id)?;
                                stats::apply_photo_tag_diff(host, &tx, &new_s, &[], &eff)?;
                                any_visible_change = true;
                            }
                        } else if was_hidden {
                            any_visible_change = true;
                        }
                        d_scanned += 1;
                        if archived > 0 {
                            d_restored += 1;
                        } else {
                            d_skipped += 1;
                        }
                        if cl_done == 0 {
                            any_needs_tag = true;
                        }
                    }
                    CommitItem::RebuildThumb {
                        id,
                        folder_rel,
                        file_name,
                        archived,
                        cl_done,
                        sha,
                        ..
                    } => {
                        let (new_pack, new_off, new_len) = ptrs[ptr_idx];
                        ptr_idx += 1;
                        let old_state = stats::load_photo_state(&tx, id)?;
                        let folder_id = ensure_folder(&tx, folder_cache, source, &folder_rel)?;
                        if let Some(s) = sha {
                            tx.execute(
                                "update photos set folder=?, name=?, archived=0, missing=0, scan_epoch=?, sha256=?, pack=?, off=?, len=?, thumb_spec=?, thumb_version=thumb_version+1, version=version+1 where id=?",
                                params![folder_id, file_name, job, s, new_pack, new_off, new_len, CURRENT_THUMB_SPEC, id],
                            )?;
                        } else {
                            tx.execute(
                                "update photos set folder=?, name=?, archived=0, missing=0, scan_epoch=?, pack=?, off=?, len=?, thumb_spec=?, thumb_version=thumb_version+1, version=version+1 where id=?",
                                params![folder_id, file_name, job, new_pack, new_off, new_len, CURRENT_THUMB_SPEC, id],
                            )?;
                        }
                        if let (Some(old_s), Some(new_s)) =
                            (old_state, stats::load_photo_state(&tx, id)?)
                        {
                            stats::apply_folder_delta(&tx, Some(&old_s), Some(&new_s))?;
                            if !old_s.is_visible() && new_s.is_visible() {
                                let eff = stats::load_effective_photo_tags(&tx, id)?;
                                stats::apply_photo_tag_diff(host, &tx, &new_s, &[], &eff)?;
                            } else if old_s.thumb_version == 0 && new_s.thumb_version > 0 {
                                stats::refresh_tag_covers_for_photo(host, &tx, &new_s)?;
                            }
                        }
                        any_visible_change = true;
                        d_scanned += 1;
                        d_thumbs += 1;
                        if archived > 0 {
                            d_restored += 1;
                        } else {
                            d_skipped += 1;
                        }
                        if cl_done == 0 {
                            any_needs_tag = true;
                        }
                    }
                    CommitItem::Changed {
                        id,
                        folder_rel,
                        file_name,
                        width,
                        height,
                        bytes,
                        format,
                        mtime,
                        archived,
                        sha,
                        ..
                    } => {
                        let (pack, offset, len) = ptrs[ptr_idx];
                        ptr_idx += 1;
                        let old_state = stats::load_photo_state(&tx, id)?;
                        let old_eff = if old_state.as_ref().is_some_and(stats::PhotoState::is_visible) {
                            stats::load_effective_photo_tags(&tx, id)?
                        } else {
                            Vec::new()
                        };
                        let folder_id = ensure_folder(&tx, folder_cache, source, &folder_rel)?;
                        tx.execute(
                            "update photos set folder=?, name=?, width=?, height=?, bytes=?, format=?, mtime=?, archived=0, missing=0, scan_epoch=?, version=version+1, cl_done=0, cl_error='', vector=null, sha256=?, pack=?, off=?, len=?, thumb_spec=?, thumb_version=thumb_version+1 where id=?",
                            params![folder_id, file_name, width, height, bytes, format, mtime, job, sha, pack, offset, len, CURRENT_THUMB_SPEC, id],
                        )?;
                        tx.execute(
                            "update assignments set score_q=null, weight_q=case when manual=1 then 10001 else null end where photo=?",
                            [id],
                        )?;
                        if let (Some(old_s), Some(new_s)) =
                            (old_state, stats::load_photo_state(&tx, id)?)
                        {
                            stats::apply_folder_delta(&tx, Some(&old_s), Some(&new_s))?;
                            if new_s.is_visible() {
                                let new_eff = stats::load_effective_photo_tags(&tx, id)?;
                                stats::apply_photo_tag_diff(host, &tx, &new_s, &old_eff, &new_eff)?;
                            }
                        }
                        any_visible_change = true;
                        any_needs_tag = true;
                        d_scanned += 1;
                        d_thumbs += 1;
                        if archived > 0 {
                            d_restored += 1;
                        } else {
                            d_skipped += 1;
                        }
                    }
                    CommitItem::Tier2 {
                        cand_id,
                        cand_path,
                        folder_rel,
                        file_name,
                        path_text,
                        bytes,
                        mtime,
                        sha,
                        webp,
                    } => {
                        let rebuilt_ptr = if webp.is_some() {
                            let p = ptrs[ptr_idx];
                            ptr_idx += 1;
                            Some(p)
                        } else {
                            None
                        };
                        let folder_id = ensure_folder(&tx, folder_cache, source, &folder_rel)?;
                        let cand_row: Option<(
                            i64,
                            i64,
                            i64,
                            String,
                            Option<i64>,
                            Option<i64>,
                            Option<i64>,
                            i64,
                            i64,
                            String,
                            bool,
                        )> = tx
                            .query_row(
                                "select archived, width, height, format, pack, off, len, thumb_spec, cl_done, cl_error, favorite from photos where id=?",
                                [cand_id],
                                |r| {
                                    Ok((
                                        r.get(0)?,
                                        r.get(1)?,
                                        r.get(2)?,
                                        r.get(3)?,
                                        r.get(4)?,
                                        r.get(5)?,
                                        r.get(6)?,
                                        r.get(7)?,
                                        r.get(8)?,
                                        r.get(9)?,
                                        r.get(10)?,
                                    ))
                                },
                            )
                            .optional()?;
                        let Some((cand_arch, w, h, fmt, cp, co, cl, cand_spec, cl_done, cl_error, fav)) =
                            cand_row
                        else {
                            continue;
                        };
                        let migrate_in_place = cand_arch == 1
                            && !Path::new(&cand_path).try_exists().unwrap_or(true);
                        if migrate_in_place {
                            let old_s = stats::load_photo_state(&tx, cand_id)?;
                            if let Some((np, no, nl)) = rebuilt_ptr {
                                tx.execute(
                                    "update photos set folder=?, path=?, name=?, bytes=?, mtime=?, archived=0, missing=0, scan_epoch=?, pack=?, off=?, len=?, thumb_spec=?, thumb_version=thumb_version+1, version=version+1 where id=?",
                                    params![folder_id, path_text, file_name, bytes, mtime, job, np, no, nl, CURRENT_THUMB_SPEC, cand_id],
                                )?;
                                d_thumbs += 1;
                            } else {
                                tx.execute(
                                    "update photos set folder=?, path=?, name=?, bytes=?, mtime=?, archived=0, missing=0, scan_epoch=?, version=version+1 where id=?",
                                    params![folder_id, path_text, file_name, bytes, mtime, job, cand_id],
                                )?;
                            }
                            if let (Some(o), Some(n)) =
                                (old_s, stats::load_photo_state(&tx, cand_id)?)
                            {
                                stats::apply_folder_delta(&tx, Some(&o), Some(&n))?;
                                if n.is_visible() {
                                    let eff = stats::load_effective_photo_tags(&tx, cand_id)?;
                                    stats::apply_photo_tag_diff(host, &tx, &n, &[], &eff)?;
                                }
                            }
                            any_visible_change = true;
                            d_scanned += 1;
                            d_restored += 1;
                            if cl_done == 0 {
                                any_needs_tag = true;
                            }
                        } else {
                            let (fp, fo, fl, fspec) = match rebuilt_ptr {
                                Some((p, o, l)) => {
                                    d_thumbs += 1;
                                    (p, o, l, CURRENT_THUMB_SPEC)
                                }
                                None => (cp.unwrap(), co.unwrap(), cl.unwrap(), cand_spec),
                            };
                            tx.execute(
                                "insert into photos(folder, path, name, width, height, bytes, format, mtime, imported, favorite, archived, scan_epoch, pack, off, len, thumb_spec, thumb_version, cl_done, cl_error, sha256)
                                 values(?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,1,?,?,?)",
                                params![
                                    folder_id,
                                    path_text,
                                    file_name,
                                    w,
                                    h,
                                    bytes,
                                    fmt,
                                    mtime,
                                    batch_ts,
                                    fav,
                                    job,
                                    fp,
                                    fo,
                                    fl,
                                    fspec,
                                    cl_done,
                                    cl_error,
                                    sha,
                                ],
                            )?;
                            let new_id = tx.last_insert_rowid();
                            tx.execute(
                                "insert or ignore into assignments(photo, tid, score_q, manual, weight_q)
                                 select ?, tid, score_q, manual, weight_q from assignments where photo=?",
                                params![new_id, cand_id],
                            )?;
                            if let Some(n) = stats::load_photo_state(&tx, new_id)? {
                                stats::apply_folder_delta(&tx, None, Some(&n))?;
                                let eff = stats::load_effective_photo_tags(&tx, new_id)?;
                                stats::apply_photo_tag_diff(host, &tx, &n, &[], &eff)?;
                            }
                            any_visible_change = true;
                            d_scanned += 1;
                            d_restored += 1;
                            if cl_done == 0 {
                                any_needs_tag = true;
                            }
                        }
                    }
                    CommitItem::Fresh {
                        folder_rel,
                        file_name,
                        path_text,
                        width,
                        height,
                        bytes,
                        format,
                        mtime,
                        sha,
                        ..
                    } => {
                        let (pack, offset, len) = ptrs[ptr_idx];
                        ptr_idx += 1;
                        let folder_id = ensure_folder(&tx, folder_cache, source, &folder_rel)?;
                        tx.execute(
                            "insert into photos(folder,path,name,width,height,bytes,format,mtime,imported,archived,scan_epoch,sha256,pack,off,len,thumb_spec,thumb_version)
                             values(?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,1)",
                            params![
                                folder_id,
                                path_text,
                                file_name,
                                width,
                                height,
                                bytes,
                                format,
                                mtime,
                                batch_ts,
                                job,
                                sha,
                                pack,
                                offset,
                                len,
                                CURRENT_THUMB_SPEC,
                            ],
                        )?;
                        let new_id = tx.last_insert_rowid();
                        if let Some(n) = stats::load_photo_state(&tx, new_id)? {
                            stats::apply_folder_delta(&tx, None, Some(&n))?;
                        }
                        any_visible_change = true;
                        any_needs_tag = true;
                        d_scanned += 1;
                        d_imported += 1;
                        d_thumbs += 1;
                    }
                    CommitItem::Error { path, msg } => {
                        d_scanned += 1;
                        d_failed += 1;
                        let msg_short: String = msg.chars().take(400).collect();
                        last_err = Some(msg_short.clone());
                        let cur = match existing_err_count {
                            Some(c) => c,
                            None => {
                                let c: i64 = tx.query_row(
                                    "select count(*) from task_errors where task=?",
                                    [job],
                                    |r| r.get(0),
                                )?;
                                existing_err_count = Some(c);
                                c
                            }
                        };
                        if cur < 200 {
                            let p = path.map(|x| x.display().to_string()).unwrap_or_default();
                            tx.execute(
                                "insert into task_errors(task,path,message,created_at) values(?,?,?,?)",
                                params![job, p, msg_short, batch_ts],
                            )?;
                            existing_err_count = Some(cur + 1);
                        }
                    }
                }
            }

            if let Some(ref err) = last_err {
                tx.execute(
                    "update tasks set total=?, scanned=scanned+?, imported=imported+?, restored=restored+?, skipped=skipped+?, thumbs=thumbs+?, failed=failed+?, error=? where id=?",
                    params![total_seen, d_scanned, d_imported, d_restored, d_skipped, d_thumbs, d_failed, err, job],
                )?;
            } else {
                tx.execute(
                    "update tasks set total=?, scanned=scanned+?, imported=imported+?, restored=restored+?, skipped=skipped+?, thumbs=thumbs+? where id=?",
                    params![total_seen, d_scanned, d_imported, d_restored, d_skipped, d_thumbs, job],
                )?;
            }
            if any_visible_change {
                bump(&tx)?;
            }
            tx.commit()?;
            drop(db);

            if any_needs_tag && tag {
                host.tagger.notify_new_work(host.clone());
            }
            let prev_chk = *committed_total / 2048;
            *committed_total += d_scanned;
            if *committed_total / 2048 > prev_chk {
                host.checkpoint_passive();
            }
            Ok(())
        };

        let mut last_flush = Instant::now();
        loop {
            if cancelled() {
                aborted = true;
                break;
            }
            match commit_rx.recv_timeout(Duration::from_millis(250)) {
                Ok(item) => {
                    batch.push(item);
                    if batch.len() >= BATCH_SIZE || last_flush.elapsed() >= Duration::from_millis(300)
                    {
                        if let Err(e) = flush_batch(&mut batch, &mut folder_cache, &mut committed_total)
                        {
                            batch.push(CommitItem::Error {
                                path: None,
                                msg: format!("{e:#}"),
                            });
                        }
                        last_flush = Instant::now();
                    }
                }
                Err(RecvTimeoutError::Timeout) => {
                    if !batch.is_empty() || discovered_total.load(Ordering::Relaxed) > 0 {
                        let _ = flush_batch(&mut batch, &mut folder_cache, &mut committed_total);
                        last_flush = Instant::now();
                    }
                }
                Err(RecvTimeoutError::Disconnected) => {
                    let _ = flush_batch(&mut batch, &mut folder_cache, &mut committed_total);
                    break;
                }
            }
        }
    });

    if aborted || cancelled() {
        if tag {
            host.tagger.notify_new_work(host.clone());
        }
        return Ok(true);
    }

    let final_total = discovered_total.load(Ordering::Relaxed);
    host.db()?.execute(
        "update tasks set total=?, phase='finalizing' where id=?",
        params![final_total, job],
    )?;

    if walk_complete.load(Ordering::Acquire) {
        loop {
            if cancelled() {
                if tag {
                    host.tagger.notify_new_work(host.clone());
                }
                return Ok(true);
            }
            let chunk: Vec<(i64, String)> = {
                let db = host.read_db()?;
                db.prepare_cached(
                    "select p.id, p.path
                     from photos p join folders f on p.folder=f.id
                     where f.source=? and p.archived=0 and p.missing=0 and p.scan_epoch!=?
                     order by p.id limit 1000",
                )?
                .query_map(params![source, job], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?
            };
            if chunk.is_empty() {
                break;
            }
            let mut db = host.db()?;
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let mut change = false;
            for (id, path_str) in chunk {
                if !Path::new(&path_str).try_exists()? {
                    let old_s = stats::load_photo_state(&tx, id)?;
                    let eff = if old_s.as_ref().is_some_and(stats::PhotoState::is_visible) {
                        stats::load_effective_photo_tags(&tx, id)?
                    } else {
                        Vec::new()
                    };
                    tx.execute(
                        "update photos set missing=1, version=version+1 where id=?",
                        [id],
                    )?;
                    if let (Some(o), Some(n)) = (old_s, stats::load_photo_state(&tx, id)?) {
                        stats::apply_folder_delta(&tx, Some(&o), Some(&n))?;
                        if o.is_visible() && !n.is_visible() {
                            stats::apply_photo_tag_diff(host, &tx, &o, &eff, &[])?;
                        }
                    }
                    change = true;
                } else {
                    tx.execute("update photos set scan_epoch=? where id=?", params![job, id])?;
                }
            }
            if change {
                bump(&tx)?;
            }
            tx.commit()?;
        }
    }

    if tag {
        host.tagger.notify_new_work(host.clone());
    }
    Ok(false)
}

pub fn pack_path(dir: &Path, index: i64) -> PathBuf {
    dir.join("packs").join(format!("thumb-{index:06}.pack"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn fake_webp(tag: &[u8]) -> Vec<u8> {
        let chunk_len = (4 + tag.len()) as u32;
        let mut out = Vec::with_capacity(8 + chunk_len as usize);
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&chunk_len.to_le_bytes());
        out.extend_from_slice(b"WEBP");
        out.extend_from_slice(tag);
        out
    }

    fn insert_stub_photo(
        db: &Connection,
        folder: i64,
        name: &str,
        pack: i64,
        off: i64,
        len: i64,
    ) -> i64 {
        db.execute(
            "insert into photos(folder,path,name,width,height,bytes,format,mtime,imported,pack,off,len,thumb_version)
             values(?,?,?,100,100,100,'jpeg',1,1,?,?,?,1)",
            params![folder, format!("/virtual/{name}"), name, pack, off, len],
        )
        .unwrap();
        db.last_insert_rowid()
    }

    #[test]
    fn audit_packs_clears_stale_corrupt_and_overlapping_entries_while_keeping_valid() {
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "imtage-pack-audit-test-{}-{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(dir.join("packs")).unwrap();
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!("schema.sql")).unwrap();
        db.execute(
            "insert into sources(path,label,auto_tag,auto_vector) values('/virtual','virtual',0,0)",
            [],
        )
        .unwrap();
        let src = db.last_insert_rowid();
        db.execute("insert into folders(source,rel) values(?,'')", [src])
            .unwrap();
        let folder = db.last_insert_rowid();

        let rec1 = fake_webp(b"AAAA");
        let rec2 = fake_webp(b"BBBBBB");
        let mut pack0 = Vec::new();
        pack0.extend_from_slice(&rec1);
        pack0.extend_from_slice(&rec2);
        std::fs::write(pack_path(&dir, 0), &pack0).unwrap();

        let valid_id = insert_stub_photo(&db, folder, "valid", 0, 0, rec1.len() as i64);
        let mid_corrupt_id = insert_stub_photo(
            &db,
            folder,
            "mid_corrupt",
            0,
            (rec1.len() + 3) as i64,
            rec2.len() as i64,
        );
        let oob_id = insert_stub_photo(&db, folder, "oob", 0, 9999, 100);
        let missing_pack_id = insert_stub_photo(&db, folder, "missing_pack", 5, 0, 64);

        let cleared = audit_packs(&mut db, &dir).unwrap();
        assert_eq!(cleared, 3);
        let valid_pack: Option<i64> = db
            .query_row("select pack from photos where id=?", [valid_id], |r| r.get(0))
            .unwrap();
        assert_eq!(valid_pack, Some(0));
        for id in [mid_corrupt_id, oob_id, missing_pack_id] {
            let p: Option<i64> = db
                .query_row("select pack from photos where id=?", [id], |r| r.get(0))
                .unwrap();
            assert_eq!(p, None);
        }
        assert!(setting(&db, "next_pack").unwrap().parse::<i64>().unwrap() >= 6);

        // Collision on exact identical offset/len when pack is audited clears BOTH overlapping rows.
        let dup_id = insert_stub_photo(&db, folder, "dup", 0, 0, rec1.len() as i64);
        db.execute("delete from pack_meta where pack=0", []).unwrap();
        let cleared_dup = audit_packs(&mut db, &dir).unwrap();
        assert_eq!(cleared_dup, 2);
        for id in [valid_id, dup_id] {
            let p: Option<i64> = db
                .query_row("select pack from photos where id=?", [id], |r| r.get(0))
                .unwrap();
            assert_eq!(p, None);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn audit_packs_skips_unchanged_pack_via_pack_meta() {
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "imtage-pack-meta-test-{}-{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(dir.join("packs")).unwrap();
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!("schema.sql")).unwrap();
        db.execute(
            "insert into sources(path,label,auto_tag,auto_vector) values('/virtual','virtual',0,0)",
            [],
        )
        .unwrap();
        let src = db.last_insert_rowid();
        db.execute("insert into folders(source,rel) values(?,'')", [src])
            .unwrap();
        let folder = db.last_insert_rowid();

        let rec = fake_webp(b"VALID123");
        let mut writer = PackWriter::new(0);
        let ptrs = {
            let tx = db.transaction().unwrap();
            let p = writer.append_batch(&tx, &dir, &[&rec]).unwrap();
            tx.commit().unwrap();
            p
        };
        insert_stub_photo(&db, folder, "ok", ptrs[0].0, ptrs[0].1, ptrs[0].2);
        // Second audit should fast-skip pack 0 with 0 cleared
        assert_eq!(audit_packs(&mut db, &dir).unwrap(), 0);
        // Corrupt file length -> pack_meta mismatch triggers audit & clears invalid record
        std::fs::write(pack_path(&dir, 0), b"short").unwrap();
        assert_eq!(audit_packs(&mut db, &dir).unwrap(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn waterfall_thumb_dims_match_plan_a() {
        assert_eq!(calc_waterfall_thumb_dims(1000, 1000), (480, 480));
        assert_eq!(calc_waterfall_thumb_dims(1200, 1600), (480, 640));
        assert_eq!(calc_waterfall_thumb_dims(1080, 1920), (480, 853));
        assert_eq!(calc_waterfall_thumb_dims(2560, 1440), (480, 270));
        assert_eq!(calc_waterfall_thumb_dims(3440, 1440), (645, 270));
        assert_eq!(calc_waterfall_thumb_dims(5120, 1440), (960, 270));
        assert_eq!(calc_waterfall_thumb_dims(1000, 4000), (360, 1440));
        assert_eq!(calc_waterfall_thumb_dims(300, 400), (300, 400));
    }
}
