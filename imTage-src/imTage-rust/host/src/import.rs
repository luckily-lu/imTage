use crate::{stats, store::*};
use anyhow::{Context, Result, bail, ensure};
use fast_image_resize::{
    FilterType as FirFilterType, PixelType, ResizeAlg, ResizeOptions, Resizer,
    images::{Image as FirImage, ImageRef as FirImageRef},
};
use image::{AnimationDecoder, DynamicImage, GenericImageView, ImageDecoder, ImageReader, RgbImage, RgbaImage};
use rusqlite::{Connection, OptionalExtension, params, params_from_iter};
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
pub const STATIC_BYTE_LIMIT: u64 = 256 * 1024 * 1024;
pub const STATIC_PIXEL_LIMIT: u64 = 300_000_000;
const ANIMATED_BYTE_LIMIT: u64 = 128 * 1024 * 1024;
const ANIMATED_PIXEL_LIMIT: u64 = 100_000_000;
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
        if self.active.is_none() {
            std::fs::create_dir_all(dir.join("packs"))?;
        }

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
        let mut touched = BTreeMap::<i64, i64>::new();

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
            *touched.entry(*pack_num).or_default() += 1;
        }

        if let Some((_, file, _)) = &self.active {
            file.sync_data()?;
        }

        self.next_pack = number;
        set(tx, "next_pack", &number.to_string())?;
        let ts = now();
        let mut meta_stmt = tx.prepare_cached(
            "insert into pack_meta(pack,file_len,file_mtime,record_count,audited_at)
             values(?1,?2,?3,?4,?5)
             on conflict(pack) do update set
               file_len=excluded.file_len,
               file_mtime=excluded.file_mtime,
               record_count=pack_meta.record_count + ?4,
               audited_at=excluded.audited_at",
        )?;
        for (pnum, delta) in touched {
            let meta = if let Some((cur, ref f, _)) = self.active && cur == pnum {
                f.metadata()?
            } else {
                pack_path(dir, pnum).metadata()?
            };
            let f_len = meta.len() as i64;
            let f_mtime = meta_mtime_ns(&meta);
            meta_stmt.execute(params![pnum, f_len, f_mtime, delta, ts])?;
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
    let mut err_stmt = db.prepare_cached(
        "select path, message from task_errors where task=? order by id desc limit 50",
    )?;
    let rows = db
        .prepare_cached(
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
            item["errors"] = Value::Array(errs);
        } else {
            item["errors"] = json!([]);
        }
        items.push(item);
    }

    let active_tasks: HashMap<i64, i64> = db
        .prepare_cached("select source, id from tasks where state in ('queued','counting','running')")?
        .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?
        .collect::<rusqlite::Result<HashMap<_, _>>>()?;

    let (reclaimable_missing, _) = crate::missing_thumbs::reclaimable(host, &db)?;

    let sources = db
        .prepare_cached(
            "select s.id, s.path, s.label, s.auto_tag,
                    coalesce(sum(fs.active_count), 0),
                    coalesce(sum(fs.tagged_count), 0),
                    coalesce(sum(fs.pending_count), 0),
                    coalesce(sum(fs.failed_count), 0),
                    coalesce(sum(fs.ignored_count), 0),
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
                "ignoredTagCount": r.get::<_, i64>(8)?,
                "trashCount": r.get::<_, i64>(9)?,
                "missingCount": r.get::<_, i64>(10)?,
                "missingReclaimableCount": reclaimable_missing.get(&sid).copied().unwrap_or(0),
                "scanning": active_task.is_some(),
                "activeTaskId": active_task,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let archived: (i64, i64, i64, i64) = db
        .prepare_cached(
            "select coalesce(sum(archived_count),0), coalesce(sum(archived_tagged),0),
                    coalesce(sum(archived_fav),0), (select count(*) from sources where removed=1)
             from folder_stats",
        )?
        .query_row([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?;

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
    Ok(host
        .read_db()?
        .prepare_cached("select exists(select 1 from tasks where state in ('queued','counting','running'))")?
        .query_row([], |r| r.get(0))?)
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
        let tag = if existing.is_none() && crate::artworks::is_root(&path) {false} else {tag.unwrap_or(true)};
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

fn parse_source_id(body: &Value) -> Result<i64> {
    body["id"]
        .as_str()
        .or(body["sourceId"].as_str())
        .and_then(|s| s.parse::<i64>().ok())
        .context("缺少来源 ID")
}

pub(crate) fn ensure_source_idle(tx: &Connection, id: i64, msg: &str) -> Result<()> {
    ensure!(
        !tx.prepare_cached(
            "select exists(select 1 from tasks where source=? and state in ('queued','counting','running'))",
        )?
        .query_row([id], |r| r.get::<_, bool>(0))?,
        "{msg}"
    );
    Ok(())
}

pub(crate) fn meta_mtime_ns(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos() as i64)
}

pub fn update_source(host: Shared, body: &Value) -> Result<Value> {
    let id = parse_source_id(body)?;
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
        let new_rev = bump(&tx)?;
        tx.commit()?;
        host.note_change(new_rev, false, true);
    }
    if auto_tag == Some(true) {
        host.tagger.notify_new_work(host.clone());
    }
    Ok(json!({"ok": true}))
}

pub fn relocate_source(host: Shared, body: &Value) -> Result<Value> {
    let id = parse_source_id(body)?;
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
        ensure_source_idle(&tx, id, "请先等待或取消该文件夹的扫描任务")?;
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
            tx.execute(
                "update folder_stats set archived_count=0, archived_tagged=0, archived_fav=0
                 where archived_count>0 and folder not in (select distinct folder from photos where archived=1)",
                [],
            )?;
        }
        let new_rev = bump(&tx)?;
        tx.commit()?;
        host.note_change(new_rev, false, true);
        auto_tag
    };

    let _ = queue(host, &json!({"sourceId": id.to_string(), "autoTag": auto_tag}));
    Ok(json!({"ok": true}))
}

pub fn remove_source(host: &Host, body: &Value) -> Result<Value> {
    let id = parse_source_id(body)?;
    let mut db = host.db()?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let exists: bool = tx.query_row(
        "select exists(select 1 from sources where id=? and removed=0)",
        [id],
        |r| r.get(0),
    )?;
    ensure!(exists, "来源不存在或已移出图库");
    ensure_source_idle(&tx, id, "请先等待或取消该文件夹的扫描任务")?;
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
    let new_rev = bump(&tx)?;
    tx.commit()?;
    host.note_change(new_rev, true, true);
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
    let new_rev = bump(&tx)?;
    tx.commit()?;
    host.note_change(new_rev, false, true);
    Ok(json!({"ok": true, "purged": purged}))
}

fn is_supported_image(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| {
            e.eq_ignore_ascii_case("jpg")
                || e.eq_ignore_ascii_case("jpeg")
                || e.eq_ignore_ascii_case("png")
                || e.eq_ignore_ascii_case("webp")
                || e.eq_ignore_ascii_case("gif")
        })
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

pub(crate) fn file_sha256(path: &Path) -> Result<String> {
    let mut file = File::open(path)?;
    stream_sha256(&mut file)
}

fn stream_sha256(file: &mut File) -> Result<String> {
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

pub(crate) fn ensure_folder(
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

pub(crate) fn resize_rgb_fast(buf: RgbImage, dst_w: u32, dst_h: u32) -> Result<RgbImage> {
    let (src_w, src_h) = buf.dimensions();
    if src_w == dst_w && src_h == dst_h {
        return Ok(buf);
    }
    let src = FirImageRef::new(src_w, src_h, buf.as_raw(), PixelType::U8x3)
        .map_err(|e| anyhow::anyhow!("RGB 缩放输入无效: {e}"))?;
    let mut dst = FirImage::new(dst_w, dst_h, PixelType::U8x3);
    let mut resizer = Resizer::new();
    let opts = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FirFilterType::CatmullRom));
    resizer
        .resize(&src, &mut dst, Some(&opts))
        .map_err(|e| anyhow::anyhow!("RGB SIMD 缩放失败: {e}"))?;
    RgbImage::from_raw(dst_w, dst_h, dst.into_vec()).context("RGB 缩放缓冲尺寸异常")
}

pub(crate) fn resize_rgba_fast(buf: RgbaImage, dst_w: u32, dst_h: u32) -> Result<RgbaImage> {
    let (src_w, src_h) = buf.dimensions();
    if src_w == dst_w && src_h == dst_h {
        return Ok(buf);
    }
    let src = FirImageRef::new(src_w, src_h, buf.as_raw(), PixelType::U8x4)
        .map_err(|e| anyhow::anyhow!("RGBA 缩放输入无效: {e}"))?;
    let mut dst = FirImage::new(dst_w, dst_h, PixelType::U8x4);
    let mut resizer = Resizer::new();
    let opts = ResizeOptions::new()
        .resize_alg(ResizeAlg::Convolution(FirFilterType::CatmullRom))
        .use_alpha(true);
    resizer
        .resize(&src, &mut dst, Some(&opts))
        .map_err(|e| anyhow::anyhow!("RGBA SIMD 缩放失败: {e}"))?;
    RgbaImage::from_raw(dst_w, dst_h, dst.into_vec()).context("RGBA 缩放缓冲尺寸异常")
}

pub(crate) fn valid_rgb_icc(icc: &[u8]) -> bool {
    !icc.is_empty() && icc.len() <= 512 * 1024 && icc.get(16..20) == Some(b"RGB ")
}

pub(crate) fn inject_webp_icc(webp: Vec<u8>, w: u32, h: u32, icc: &[u8]) -> Vec<u8> {
    if !valid_rgb_icc(icc) || webp.len() < 16 || &webp[..4] != b"RIFF" || &webp[8..12] != b"WEBP" {
        return webp;
    }
    let pad = icc.len() & 1;
    match &webp[12..16] {
        b"VP8 " | b"VP8L" => {
            let mut output = Vec::with_capacity(webp.len() + icc.len() + 28);
            output.extend_from_slice(&webp[..12]);
            output.extend_from_slice(b"VP8X\x0a\0\0\0\x20\0\0\0");
            output.extend_from_slice(&(w.saturating_sub(1)).to_le_bytes()[..3]);
            output.extend_from_slice(&(h.saturating_sub(1)).to_le_bytes()[..3]);
            output.extend_from_slice(b"ICCP");
            output.extend_from_slice(&(icc.len() as u32).to_le_bytes());
            output.extend_from_slice(icc);
            if pad == 1 {
                output.push(0);
            }
            output.extend_from_slice(&webp[12..]);
            let size = (output.len() - 8) as u32;
            output[4..8].copy_from_slice(&size.to_le_bytes());
            output
        }
        b"VP8X" if webp.len() >= 30 => {
            // Extended WebP (e.g. with ALPH chunk): insert ICCP immediately after VP8X.
            let mut output = Vec::with_capacity(webp.len() + icc.len() + 10);
            output.extend_from_slice(&webp[..30]);
            output[20] |= 0x20; // ICCP flag bit
            output.extend_from_slice(b"ICCP");
            output.extend_from_slice(&(icc.len() as u32).to_le_bytes());
            output.extend_from_slice(icc);
            if pad == 1 {
                output.push(0);
            }
            output.extend_from_slice(&webp[30..]);
            let size = (output.len() - 8) as u32;
            output[4..8].copy_from_slice(&size.to_le_bytes());
            output
        }
        _ => webp,
    }
}

pub(crate) fn resize_and_encode_webp_with_icc(
    image: DynamicImage,
    dst_w: u32,
    dst_h: u32,
    quality: f32,
    icc: &[u8],
) -> Result<Vec<u8>> {
    let mut config = webp::WebPConfig::new().map_err(|_| anyhow::anyhow!("WebP 配置初始化失败"))?;
    config.lossless = 0;
    config.alpha_compression = 1;
    config.quality = quality;
    config.method = THUMB_WEBP_METHOD;

    // Keep opaque RGB images in 3-channel RGB8 through SIMD resize + encode.
    let encoded = if !image.color().has_alpha() {
        let resized = resize_rgb_fast(image.into_rgb8(), dst_w, dst_h)?;
        webp::Encoder::from_rgb(resized.as_raw(), resized.width(), resized.height())
            .encode_advanced(&config)
            .map_err(|e| anyhow::anyhow!("WebP 编码失败: {e:?}"))?
    } else {
        let resized = resize_rgba_fast(image.into_rgba8(), dst_w, dst_h)?;
        webp::Encoder::from_rgba(resized.as_raw(), resized.width(), resized.height())
            .encode_advanced(&config)
            .map_err(|e| anyhow::anyhow!("WebP 编码失败: {e:?}"))?
    };
    Ok(inject_webp_icc(encoded.to_vec(), dst_w, dst_h, icc))
}

fn decode_with_limits<D: ImageDecoder>(
    mut decoder: D,
    format: &'static str,
    pixel_limit: u64,
) -> Result<DecodedLocalImage> {
    let (raw_w, raw_h) = decoder.dimensions();
    ensure!(
        raw_w > 0 && raw_h > 0 && u64::from(raw_w) * u64::from(raw_h) <= pixel_limit,
        if pixel_limit >= STATIC_PIXEL_LIMIT {
            "图片像素超过 3 亿上限"
        } else {
            "动图单帧像素超过 1 亿上限"
        }
    );
    let orientation = decoder.orientation()?;
    let icc = decoder
        .icc_profile()
        .ok()
        .flatten()
        .filter(|p| valid_rgb_icc(p))
        .unwrap_or_default();
    let mut image = DynamicImage::from_decoder(decoder)?;
    image.apply_orientation(orientation);
    let (width, height) = image.dimensions();
    Ok(DecodedLocalImage {
        width,
        height,
        format,
        animated: false,
        icc,
        image,
    })
}

pub(crate) struct DecodedLocalImage {
    pub width: u32,
    pub height: u32,
    pub format: &'static str,
    pub animated: bool,
    pub icc: Vec<u8>,
    pub image: DynamicImage,
}

// Bound the entire large decode + resize, including the full-resolution intermediate.
pub(crate) static LARGE_IMAGE: std::sync::Mutex<()> = std::sync::Mutex::new(());
fn decode_budget(bytes: &[u8]) -> Result<Option<std::sync::MutexGuard<'static, ()>>> {
    let (w, h) = ImageReader::new(Cursor::new(bytes)).with_guessed_format()?.into_dimensions()?;
    Ok((bytes.len() > 32 * 1024 * 1024 || u64::from(w) * u64::from(h) > 40_000_000)
        .then(|| LARGE_IMAGE.lock().unwrap_or_else(|e| e.into_inner())))
}

pub(crate) fn decode_local_image(bytes: &[u8]) -> Result<DecodedLocalImage> {
    let reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    match reader.format().context("未知图片格式")? {
        image::ImageFormat::Gif => {
            ensure!(bytes.len() as u64 <= ANIMATED_BYTE_LIMIT, "动图体积超过 128 MiB 上限");
            let decoder = image::codecs::gif::GifDecoder::new(Cursor::new(bytes))?;
            let (raw_w, raw_h) = decoder.dimensions();
            ensure!(
                raw_w > 0 && raw_h > 0 && u64::from(raw_w) * u64::from(raw_h) <= ANIMATED_PIXEL_LIMIT,
                "动图单帧像素超过 1 亿上限"
            );
            let mut frames = decoder.into_frames();
            let first = frames.next().transpose()?.context("GIF 缺少有效帧")?;
            let animated = frames.next().is_some();
            let image = DynamicImage::ImageRgba8(first.into_buffer());
            let (width, height) = image.dimensions();
            Ok(DecodedLocalImage {
                width,
                height,
                format: "gif",
                animated,
                icc: Vec::new(),
                image,
            })
        }
        image::ImageFormat::Png => {
            let mut d = image::codecs::png::PngDecoder::new(Cursor::new(bytes))?;
            if d.is_apng()? {
                ensure!(bytes.len() as u64 <= ANIMATED_BYTE_LIMIT, "动图体积超过 128 MiB 上限");
                let (raw_w, raw_h) = d.dimensions();
                ensure!(
                    raw_w > 0 && raw_h > 0 && u64::from(raw_w) * u64::from(raw_h) <= ANIMATED_PIXEL_LIMIT,
                    "动图单帧像素超过 1 亿上限"
                );
                let orientation = d.orientation()?;
                let icc = d
                    .icc_profile()
                    .ok()
                    .flatten()
                    .filter(|p| valid_rgb_icc(p))
                    .unwrap_or_default();
                let mut frames = d.apng()?.into_frames();
                let first = frames.next().transpose()?.context("APNG 缺少有效帧")?;
                let animated = frames.next().is_some();
                let mut image = DynamicImage::ImageRgba8(first.into_buffer());
                image.apply_orientation(orientation);
                let (width, height) = image.dimensions();
                Ok(DecodedLocalImage {
                    width,
                    height,
                    format: "png",
                    animated,
                    icc,
                    image,
                })
            } else {
                decode_with_limits(d, "png", STATIC_PIXEL_LIMIT)
            }
        }
        image::ImageFormat::WebP => {
            let mut d = image::codecs::webp::WebPDecoder::new(Cursor::new(bytes))?;
            if d.has_animation() {
                ensure!(bytes.len() as u64 <= ANIMATED_BYTE_LIMIT, "动图体积超过 128 MiB 上限");
                let (raw_w, raw_h) = d.dimensions();
                ensure!(
                    raw_w > 0 && raw_h > 0 && u64::from(raw_w) * u64::from(raw_h) <= ANIMATED_PIXEL_LIMIT,
                    "动图单帧像素超过 1 亿上限"
                );
                let orientation = d.orientation()?;
                let icc = d
                    .icc_profile()
                    .ok()
                    .flatten()
                    .filter(|p| valid_rgb_icc(p))
                    .unwrap_or_default();
                let mut frames = d.into_frames();
                let first = frames.next().transpose()?.context("动态 WebP 缺少有效帧")?;
                let animated = frames.next().is_some();
                let mut image = DynamicImage::ImageRgba8(first.into_buffer());
                image.apply_orientation(orientation);
                let (width, height) = image.dimensions();
                Ok(DecodedLocalImage {
                    width,
                    height,
                    format: "webp",
                    animated,
                    icc,
                    image,
                })
            } else {
                decode_with_limits(d, "webp", STATIC_PIXEL_LIMIT)
            }
        }
        image::ImageFormat::Jpeg => decode_with_limits(reader.into_decoder()?, "jpeg", STATIC_PIXEL_LIMIT),
        _ => bail!("仅支持 JPEG/PNG/WebP/GIF 图片"),
    }
}

pub fn decode_and_thumb_from_bytes(bytes: &[u8]) -> Result<(u32, u32, &'static str, Vec<u8>)> {
    let _budget = decode_budget(bytes)?;
    let decoded = decode_local_image(bytes)?;
    ensure!(!decoded.animated, "仅支持静态图片");
    let (tw, th) = calc_waterfall_thumb_dims(decoded.width, decoded.height);
    let data = resize_and_encode_webp_with_icc(decoded.image, tw, th, THUMB_QUALITY, &decoded.icc)?;
    Ok((decoded.width, decoded.height, decoded.format, data))
}

fn preview_dims(w: u32, h: u32, hd: bool) -> (u32, u32) {
    let scale = if hd {
        1.0f64.min(2560.0 / f64::from(w.max(h)))
    } else {
        1.0f64
            .min(512.0 / f64::from(w.min(h)))
            .min(1536.0 / f64::from(w.max(h)))
    };
    (
        ((w as f64 * scale).round() as u32).max(1),
        ((h as f64 * scale).round() as u32).max(1),
    )
}

pub fn decode_and_preview_from_bytes(bytes: &[u8], hd: bool) -> Result<Vec<u8>> {
    let _budget = decode_budget(bytes)?;
    let decoded = decode_local_image(bytes)?;
    let (pw, ph) = preview_dims(decoded.width, decoded.height, hd);
    let quality = if hd { 88.0 } else { 82.0 };
    resize_and_encode_webp_with_icc(decoded.image, pw, ph, quality, &decoded.icc)
}

pub fn read_image_bytes(path: &Path) -> Result<Vec<u8>> {
    read_file_bounded(File::open(path)?)
}

pub(crate) fn read_file_bounded(file: File) -> Result<Vec<u8>> {
    let meta = file.metadata()?;
    ensure!(
        meta.len() > 0 && meta.len() <= STATIC_BYTE_LIMIT,
        "图片体积超过 256 MiB 上限"
    );
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(STATIC_BYTE_LIMIT + 1).read_to_end(&mut bytes)?;
    ensure!(
        !bytes.is_empty() && bytes.len() as u64 <= STATIC_BYTE_LIMIT,
        "图片体积超过 256 MiB 上限"
    );
    Ok(bytes)
}

// Small pictures retain the existing one-read hash/decode fast path. A
// queued large baseline JPEG holds only an open file and bounded header metadata.
pub(crate) enum LocalInput {
    Bytes(Vec<u8>),
    #[cfg(windows)]
    Jpeg(File, crate::large_jpeg::Header),
}

struct LocalThumb {
    width: u32,
    height: u32,
    format: &'static str,
    animated: bool,
    webp: Vec<u8>,
    preview_hd: Option<Vec<u8>>,
}

impl LocalInput {
    pub fn open(file: File) -> Result<Self> {
        #[cfg(windows)]
        let mut file = file;
        #[cfg(windows)]
        if let Some(header) = crate::large_jpeg::probe(&mut file)? {
            return Ok(Self::Jpeg(file, header));
        }
        Ok(Self::Bytes(read_file_bounded(file)?))
    }

    fn sha(&mut self) -> Result<String> {
        match self {
            Self::Bytes(bytes) => Ok(hex::encode(Sha256::digest(bytes))),
            #[cfg(windows)]
            Self::Jpeg(file, _) => {
                let sha = stream_sha256(file)?;
                file.rewind()?;
                Ok(sha)
            }
        }
    }

    fn thumbnail(self, warm: bool) -> Result<LocalThumb> {
        match self {
            Self::Bytes(bytes) => {
                let _budget = decode_budget(&bytes)?;
                let decoded = decode_local_image(&bytes)?;
                let (width, height, format, animated, icc) = (
                    decoded.width,
                    decoded.height,
                    decoded.format,
                    decoded.animated,
                    decoded.icc,
                );
                let (tw, th) = calc_waterfall_thumb_dims(width, height);
                let is_large_static = !animated
                    && (bytes.len() > 32 * 1024 * 1024
                        || u64::from(width) * u64::from(height) > 16_000_000
                        || width.max(height) > 8192);
                let (webp, preview_hd) = if warm && is_large_static {
                    let (pw, ph) = preview_dims(width, height, true);
                    let hd_bytes =
                        resize_and_encode_webp_with_icc(decoded.image.clone(), pw, ph, 88.0, &icc)
                            .ok();
                    let thumb_bytes =
                        resize_and_encode_webp_with_icc(decoded.image, tw, th, THUMB_QUALITY, &icc)?;
                    (thumb_bytes, hd_bytes)
                } else {
                    let thumb_bytes =
                        resize_and_encode_webp_with_icc(decoded.image, tw, th, THUMB_QUALITY, &icc)?;
                    (thumb_bytes, None)
                };
                Ok(LocalThumb {
                    width,
                    height,
                    format,
                    animated,
                    webp,
                    preview_hd,
                })
            }
            #[cfg(windows)]
            Self::Jpeg(file, header) => {
                let _budget = LARGE_IMAGE.lock().unwrap_or_else(|e| e.into_inner());
                let (width, height) = header.dimensions();
                let decoder = crate::large_jpeg::Decoder::new(file, header)?;
                let image = if warm {
                    decoder.reduced_for_max_side(2560)?
                } else {
                    decoder.reduced()?
                };
                let (tw, th) = calc_waterfall_thumb_dims(width, height);
                let (rw, rh) = image.dimensions();
                let preview_hd = if warm {
                    let (pw, ph) = preview_dims(rw, rh, true);
                    resize_and_encode_webp_with_icc(image.clone(), pw, ph, 90.0, &decoder.header.icc).ok()
                } else {
                    None
                };
                let webp = resize_and_encode_webp_with_icc(image, tw, th, THUMB_QUALITY, &decoder.header.icc)?;
                Ok(LocalThumb {
                    width,
                    height,
                    format: "jpeg",
                    animated: false,
                    webp,
                    preview_hd,
                })
            }
        }
    }

    pub fn preview(self, hd: bool) -> Result<Vec<u8>> {
        match self {
            Self::Bytes(bytes) => decode_and_preview_from_bytes(&bytes, hd),
            #[cfg(windows)]
            Self::Jpeg(file, header) => {
                let _budget = LARGE_IMAGE.lock().unwrap_or_else(|e| e.into_inner());
                let decoder = crate::large_jpeg::Decoder::new(file, header)?;
                let reduced = if hd {
                    decoder.reduced_for_max_side(2560)?
                } else {
                    decoder.reduced()?
                };
                let (rw, rh) = reduced.dimensions();
                let (pw, ph) = if hd {
                    preview_dims(rw, rh, true)
                } else {
                    (rw, rh)
                };
                resize_and_encode_webp_with_icc(reduced, pw, ph, if hd { 90.0 } else { 88.0 }, &decoder.header.icc)
            }
        }
    }
}

const MAX_REGION_PIXELS: u64 = 9_000_000;

fn resolve_region_rect(
    width: u32,
    height: u32,
    query: &crate::browse::Query,
) -> Result<(u32, u32, u32, u32, u32)> {
    ensure!(width > 0 && height > 0, "MEDIA_NOT_FOUND");
    let coord = |name: &str| -> Result<i64> {
        query
            .get(name)
            .and_then(|v| v.parse::<i64>().ok())
            .context("缺少图块参数")
    };
    let (raw_x, raw_y, raw_w, raw_h) = (coord("x")?, coord("y")?, coord("w")?, coord("h")?);
    ensure!(raw_w > 0 && raw_h > 0, "无效图块范围");

    let x_u = raw_x.max(0).min(u32::MAX as i64) as u32;
    let y_u = raw_y.max(0).min(u32::MAX as i64) as u32;
    let w_u = raw_w.min(u32::MAX as i64) as u32;
    let h_u = raw_h.min(u32::MAX as i64) as u32;

    if let Some(d_raw) = query.get("d") {
        let mut div: u32 = d_raw.parse().context("缺少图块参数")?;
        ensure!(matches!(div, 1 | 2 | 4 | 8), "无效缩放倍率");
        let sw = width.div_ceil(div);
        let sh = height.div_ceil(div);
        let mut rx = x_u.min(sw.saturating_sub(1));
        let mut ry = y_u.min(sh.saturating_sub(1));
        let mut rw = w_u.min(sw - rx).max(1);
        let mut rh = h_u.min(sh - ry).max(1);
        // If an explicit divisor request still exceeds the 9MP cap, step up div
        // proportionally over the same full-resolution source rectangle.
        while u64::from(rw) * u64::from(rh) > MAX_REGION_PIXELS && div < 8 {
            let fx = rx.saturating_mul(div).min(width.saturating_sub(1));
            let fy = ry.saturating_mul(div).min(height.saturating_sub(1));
            let fx1 = rx.saturating_add(rw).saturating_mul(div).min(width).max(fx + 1);
            let fy1 = ry.saturating_add(rh).saturating_mul(div).min(height).max(fy + 1);
            div *= 2;
            let nsw = width.div_ceil(div);
            let nsh = height.div_ceil(div);
            rx = (fx / div).min(nsw.saturating_sub(1));
            ry = (fy / div).min(nsh.saturating_sub(1));
            rw = fx1.div_ceil(div).min(nsw).saturating_sub(rx).max(1);
            rh = fy1.div_ceil(div).min(nsh).saturating_sub(ry).max(1);
        }
        ensure!(u64::from(rw) * u64::from(rh) <= MAX_REGION_PIXELS, "请求区域过大");
        return Ok((div, rx, ry, rw, rh));
    }

    // Fallback when `d` is omitted: `(x, y, w, h)` are full-resolution oriented
    // pixels, and optional `outW` / `outH` choose the finest safe divisor.
    let fx = x_u.min(width.saturating_sub(1));
    let fy = y_u.min(height.saturating_sub(1));
    let fw = w_u.min(width - fx).max(1);
    let fh = h_u.min(height - fy).max(1);
    let out_w = query
        .get("outW")
        .and_then(|v| v.parse::<u32>().ok())
        .filter(|&v| v > 0);
    let out_h = query
        .get("outH")
        .and_then(|v| v.parse::<u32>().ok())
        .filter(|&v| v > 0);
    let desired_div = match (out_w, out_h) {
        (None, None) => 1u32,
        _ => {
            let dx = out_w.map_or(0.0, |ow| ow as f64 / fw as f64);
            let dy = out_h.map_or(0.0, |oh| oh as f64 / fh as f64);
            let density = dx.max(dy);
            if density <= 0.125 {
                8
            } else if density <= 0.25 {
                4
            } else if density <= 0.5 {
                2
            } else {
                1
            }
        }
    };
    for div in [1u32, 2, 4, 8] {
        if div < desired_div {
            continue;
        }
        let sw = width.div_ceil(div);
        let sh = height.div_ceil(div);
        let rx = (fx / div).min(sw.saturating_sub(1));
        let ry = (fy / div).min(sh.saturating_sub(1));
        let rx1 = fx.saturating_add(fw).div_ceil(div).min(sw).max(rx + 1);
        let ry1 = fy.saturating_add(fh).div_ceil(div).min(sh).max(ry + 1);
        let rw = rx1 - rx;
        let rh = ry1 - ry;
        if u64::from(rw) * u64::from(rh) <= MAX_REGION_PIXELS {
            return Ok((div, rx, ry, rw, rh));
        }
    }
    bail!("请求区域过大")
}

// A single overscanned rectangle replaces many small reads for JPEGs
// where WIC cannot seek directly to an arbitrary compressed scanline.
#[cfg(windows)]
pub fn jpeg_region(host: &Host, id: i64, query: &crate::browse::Query) -> Result<Vec<u8>> {
    use crate::large_jpeg::{Decoder, probe};
    static READER: Mutex<()> = Mutex::new(());
    let version: u32 = query
        .get("v")
        .and_then(|v| v.parse().ok())
        .context("缺少图块参数")?;
    let _slot = READER.lock().unwrap_or_else(|e| e.into_inner());
    let (path, size, mtime, width, height): (String, i64, i64, u32, u32) = host.read_db()?
        .prepare_cached("select path,bytes,mtime,width,height from photos where id=? and thumb_version=?
                         and format='jpeg' and archived=0 and missing=0")?
        .query_row(params![id, version], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
        .optional()?.context("MEDIA_NOT_FOUND")?;
    let (div, x, y, w, h) = resolve_region_rect(width, height, query)?;
    let path = Path::new(&path);
    ensure!(verified_source(path) && file_stamp(path)? == (size,mtime), "MEDIA_NOT_FOUND");
    let mut file = File::open(path)?;
    let header = probe(&mut file)?.context("此图片无需分区读取")?;
    ensure!(header.dimensions() == (width,height), "MEDIA_NOT_FOUND");
    let decoder = Decoder::new(file, header)?;
    let region = decoder.region(div,x,y,w,h)?;
    ensure!(file_stamp(path)? == (size,mtime), "MEDIA_NOT_FOUND");
    // Do not recompress detail with a lossy codec. Carry the source RGB
    // profile into the PNG so the browser can apply its colour management.
    let mut info = png::Info::with_size(region.width(), region.height());
    info.color_type = png::ColorType::Rgb;
    if !decoder.header.icc.is_empty() {
        info.icc_profile = Some((&decoder.header.icc[..]).into());
    }
    let mut data = Vec::with_capacity(region.as_bytes().len()+65536);
    let mut encoder = png::Encoder::with_info(&mut data, info)?;
    encoder.set_compression(png::Compression::NoCompression);
    encoder.write_header()?.write_image_data(region.as_bytes())?;
    Ok(data)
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

fn try_read_existing_thumb(
    host: &Host,
    pack: Option<i64>,
    off: Option<i64>,
    len: Option<i64>,
    thumb_ver: i64,
) -> Option<Vec<u8>> {
    if thumb_ver <= 0 {
        return None;
    }
    let pk = pack.filter(|&p| p >= 0)?;
    let of = u64::try_from(off?).ok()?;
    let ln = usize::try_from(len?).ok().filter(|&l| (12..=4 * 1024 * 1024).contains(&l))?;
    host.read_pack_slice(pk, of, ln)
}

fn audit_single_pack(
    db: &Connection,
    dir: &Path,
    pack: i64,
    invalid_ids: &mut Vec<i64>,
    max_valid_pack: &mut i64,
    bumped_min_pack: &mut i64,
) -> Result<Option<(i64, i64, usize)>> {
    let Some(mut file) = (pack >= 0).then(|| File::open(pack_path(dir, pack)).ok()).flatten() else {
        let mut stmt = db.prepare_cached("select id from photos where pack=?")?;
        for r in stmt.query_map([pack], |r| r.get::<_, i64>(0))? {
            invalid_ids.push(r?);
        }
        *bumped_min_pack = (*bumped_min_pack).max(pack.saturating_add(1));
        return Ok(None);
    };
    let meta = file.metadata()?;
    let file_len = meta.len();
    let file_mtime = meta_mtime_ns(&meta);

    let mut stmt = db.prepare_cached("select id, off, len from photos where pack=? order by off, len, id")?;
    let mut rows = stmt.query([pack])?;
    let mut candidates = Vec::new();
    let mut had_oob = false;
    let mut had_overlap = false;
    let mut sweep_end = 0;
    while let Some(row) = rows.next()? {
        let id = row.get::<_, i64>(0)?;
        let off = row.get::<_, Option<i64>>(1)?.unwrap_or(-1);
        let len = row.get::<_, Option<i64>>(2)?.unwrap_or(-1);
        // Two nonnegative SQLite integers always fit in u64 when added.
        if off < 0 || len < 12 || off as u64 + len as u64 > file_len {
            invalid_ids.push(id);
            had_oob = true;
            continue;
        }
        let (off_u, len_u) = (off as u64, len as u64);
        let end = off_u + len_u;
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
            return Ok(Some((file_len as i64, file_mtime, candidates.len())));
        }
    }

    let mut collided = HashSet::new();
    let mut active: Option<(i64, u64)> = None;
    let mut valid_count = 0;
    for (id, off_u, len_u) in candidates {
        if !valid_pack_record(&mut file, off_u, len_u) {
            invalid_ids.push(id);
            continue;
        }
        valid_count += 1;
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

    valid_count -= collided.len();
    invalid_ids.extend(collided);
    if valid_count > 0 {
        *max_valid_pack = (*max_valid_pack).max(pack);
        Ok(Some((file_len as i64, file_mtime, valid_count)))
    } else {
        Ok(None)
    }
}

pub fn audit_packs(db: &mut Connection, dir: &Path) -> Result<usize> {
    // Seek directly to the next distinct pack in by_pack_off, skipping its other records.
    let packs: Vec<(i64, Option<i64>, Option<i64>)> = db
        .prepare(
            "with recursive used(pack) as (
               select min(pack) from photos where pack is not null
               union all
               select (select min(pack) from photos where pack>used.pack) from used where pack is not null
             )
             select pack,file_len,file_mtime from pack_meta
             union all
             select pack,null,null from used where pack is not null and pack not in (select pack from pack_meta)",
        )?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<rusqlite::Result<_>>()?;

    let mut invalid_ids = Vec::new();
    let mut max_valid_pack: i64 = -1;
    let mut bumped_min_pack: i64 = 0;
    let mut meta_upserts: Vec<(i64, i64, i64, usize)> = Vec::new();
    let mut meta_deletes: Vec<i64> = Vec::new();

    for (pack, rec_len, rec_mtime) in packs {
        if let (Some(len), Some(stamp)) = (rec_len, rec_mtime)
            && stamp != 0
            && let Ok(meta) = pack_path(dir, pack).metadata()
            && meta.len() as i64 == len && meta_mtime_ns(&meta) == stamp
        {
            max_valid_pack = max_valid_pack.max(pack);
            continue;
        }
        let info = audit_single_pack(
            db,
            dir,
            pack,
            &mut invalid_ids,
            &mut max_valid_pack,
            &mut bumped_min_pack,
        )?;
        if let Some((flen, fmtime, cnt)) = info {
            meta_upserts.push((pack, flen, fmtime, cnt));
        } else if rec_len.is_some() {
            meta_deletes.push(pack);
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

pub fn load_thumb(host: &Host, id: i64) -> Result<Vec<u8>> {
    let existing = |r: &rusqlite::Row<'_>| {
        let version = r.get(3)?;
        Ok((try_read_existing_thumb(host, r.get(0)?, r.get(1)?, r.get(2)?, version), version))
    };
    let (path_str, bytes, mtime) = {
        let db = host.read_db()?;
        let mut stmt = db.prepare_cached(
            "select pack,off,len,thumb_version,path,bytes,mtime from photos where id=? and archived=0 and missing=0",
        )?;
        let mut rows = stmt.query([id])?;
        let row = rows.next()?.context("MEDIA_NOT_FOUND")?;
        if let Some(buf) = existing(row)?.0 {
            return Ok(buf);
        }
        (row.get::<_, String>(4)?, row.get(5)?, row.get(6)?)
    };
    let path = PathBuf::from(&path_str);
    ensure!(verified_source(&path), "MEDIA_NOT_FOUND");
    ensure!(file_stamp(&path)? == (bytes, mtime), "MEDIA_NOT_FOUND");
    let webp = LocalInput::open(File::open(&path)?)?.thumbnail(false)?.webp;
    ensure!(file_stamp(&path)? == (bytes, mtime), "MEDIA_NOT_FOUND");

    let mut db = host.db()?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    // Another reader may have repaired the thumbnail while this one decoded the original.
    let (current, version) = tx.prepare_cached(
        "select pack,off,len,thumb_version from photos
         where id=? and path=? and bytes=? and mtime=? and archived=0 and missing=0",
    )?.query_row(params![id, path_str, bytes, mtime], existing).optional()?.context("MEDIA_NOT_FOUND")?;
    if let Some(buf) = current {
        return Ok(buf);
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
        let mut stats = stats::StatsBatch::default();
        stats.edit_folder(Some(&old), Some(&new_s));
        if old.thumb_version == 0 && new_s.thumb_version > 0 {
            stats.refresh_covers(host, &tx, &new_s)?;
        }
        stats.flush(&tx)?;
    }
    tx.commit()?;
    if version == 0 {
        // Refresh list/detail/cover caches without invalidating the user's pagination cursor.
        host.note_change(host.current_revision(), true, true);
    }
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
    // Close active pack writer and cached reader handles before removing .pack files on Windows.
    pw.reset(next_pack);
    host.clear_pack_readers();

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
    let new_rev = bump(&tx)?;
    tx.commit()?;
    host.note_change(new_rev, true, true);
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

#[cfg(windows)]
fn is_reparse_meta(meta: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    meta.file_attributes() & 0x400 != 0
}
#[cfg(not(windows))]
fn is_reparse_meta(meta: &std::fs::Metadata) -> bool {
    meta.file_type().is_symlink()
}

fn is_reparse_entry(entry: &walkdir::DirEntry) -> bool {
    entry.metadata().map_or_else(|_| is_reparse(entry.path()), |m| is_reparse_meta(&m))
}

fn meta_stamp(meta: &std::fs::Metadata) -> Result<(i64, i64)> {
    Ok((
        meta.len() as i64,
        meta.modified()?.duration_since(UNIX_EPOCH)?.as_nanos() as i64,
    ))
}

enum WalkMsg {
    Entries(Vec<(PathBuf, i64, i64)>),
    WalkError(String),
}

struct PriorPhoto {
    id: i64,
    bytes: i64,
    mtime: i64,
    missing: bool,
    thumb_version: i64,
    archived: i64,
    cl_done: i64,
    sha: String,
    pack: Option<i64>,
    offset: Option<i64>,
    length: Option<i64>,
}

struct DecodeJob {
    path: PathBuf,
    path_text: String,
    folder_rel: String,
    file_name: String,
    bytes: i64,
    mtime: i64,
    existing: Option<PriorPhoto>,
    hash_only: bool,
}

#[allow(clippy::type_complexity)]
enum CommitItem {
    Skip {
        id: i64,
        needs_tag: bool,
    },
    Unchanged {
        id: i64,
        folder_rel: String,
        file_name: String,
        archived: i64,
        cl_done: i64,
        sha: Option<String>,
        webp: Option<Vec<u8>>,
    },
    Changed {
        id: i64,
        folder_rel: String,
        file_name: String,
        width: u32,
        height: u32,
        bytes: i64,
        format: &'static str,
        animated: bool,
        mtime: i64,
        archived: i64,
        sha: String,
        webp: Vec<u8>,
        preview_hd: Option<Vec<u8>>,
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
        webp: Vec<u8>,
        rebuilt: bool,
    },
    Fresh {
        folder_rel: String,
        file_name: String,
        path_text: String,
        width: u32,
        height: u32,
        bytes: i64,
        format: &'static str,
        animated: bool,
        mtime: i64,
        sha: String,
        webp: Vec<u8>,
        preview_hd: Option<Vec<u8>>,
    },
    Error {
        path: Option<PathBuf>,
        msg: String,
    },
}

fn run_decode_worker(
    host: &Host,
    rx: Arc<Mutex<mpsc::Receiver<DecodeJob>>>,
    tx: mpsc::SyncSender<CommitItem>,
    has_arch: &AtomicBool,
    cancelled: &(dyn Fn() -> bool + Sync),
) {
    loop {
        if cancelled() {
            break;
        }
        let job = {
            let Ok(guard) = rx.lock() else { break };
            guard.recv()
        };
        let Ok(djob) = job else { break };

        let res = (|| -> Result<CommitItem> {
            ensure!(verified_source(&djob.path), "原图路径不再属于该来源");
            if let Some(old) = &djob.existing {
                if djob.hash_only {
                    return Ok(CommitItem::Unchanged {
                        id: old.id,
                        folder_rel: djob.folder_rel,
                        file_name: djob.file_name,
                        archived: old.archived,
                        cl_done: old.cl_done,
                        sha: file_sha256(&djob.path).ok(),
                        webp: None,
                    });
                }
                let mut input = LocalInput::open(File::open(&djob.path)?)?;
                let unchanged = old.bytes == djob.bytes && old.mtime == djob.mtime;
                let sha = (!unchanged || old.sha.is_empty()).then(|| input.sha()).transpose()?;
                let LocalThumb { width, height, format, animated, webp, preview_hd } = input.thumbnail(!unchanged)?;
                ensure!(
                    file_stamp(&djob.path)? == (djob.bytes, djob.mtime),
                    "生成缩略图期间原图已更改"
                );
                if unchanged {
                    return Ok(CommitItem::Unchanged {
                        id: old.id,
                        folder_rel: djob.folder_rel,
                        file_name: djob.file_name,
                        archived: old.archived,
                        cl_done: old.cl_done,
                        sha,
                        webp: Some(webp),
                    });
                }
                return Ok(CommitItem::Changed {
                    id: old.id,
                    folder_rel: djob.folder_rel,
                    file_name: djob.file_name,
                    width,
                    height,
                    bytes: djob.bytes,
                    format,
                    animated,
                    mtime: djob.mtime,
                    archived: old.archived,
                    sha: sha.context("缺少原图校验值")?,
                    preview_hd,
                    webp,
                });
            }

            let mut input = LocalInput::open(File::open(&djob.path)?)?;
            let sha = input.sha()?;
            if has_arch.load(Ordering::Relaxed) {
                let db = host.read_db()?;
                let cands: Vec<(i64, String, Option<i64>, Option<i64>, Option<i64>, i64)> = db
                    .prepare_cached(
                        "select id, path, pack, off, len, thumb_version
                         from photos
                         where archived=1 and sha256!='' and sha256=?
                         order by cl_done desc, thumb_version desc, imported desc limit 5",
                    )?
                    .query_map([&sha], |r| {
                        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                if let Some(&(cand_id, ref cand_path, pack, off, len, tv)) = cands
                    .iter()
                    .find(|(_, cp, ..)| !Path::new(cp).try_exists().unwrap_or(true))
                    .or_else(|| cands.first())
                {
                    let (webp, rebuilt) = match try_read_existing_thumb(host, pack, off, len, tv) {
                        Some(bytes) => (bytes, false),
                        None => (input.thumbnail(false)?.webp, true),
                    };
                    ensure!(
                        file_stamp(&djob.path)? == (djob.bytes, djob.mtime),
                        "唤醒期间原图已更改"
                    );
                    return Ok(CommitItem::Tier2 {
                        cand_id,
                        cand_path: cand_path.clone(),
                        rebuilt,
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

            let LocalThumb { width, height, format, animated, webp, preview_hd } = input.thumbnail(true)?;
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
                animated,
                mtime: djob.mtime,
                sha,
                webp,
                preview_hd,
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
        let cancelled_ref = &cancelled;
        let discovered_ref = &discovered_total;
        let walk_complete_ref = &walk_complete;
        let has_arch_ref = &has_archived_flag;
        s.spawn(move || {
            let mut batch = Vec::with_capacity(BATCH_SIZE);
            for entry in WalkDir::new(root)
                .follow_links(false)
                .sort_by_file_name()
                .into_iter()
                .filter_entry(|e| !is_reparse_entry(e))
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
                // Reuse WalkDir's cached FindNextFileW metadata (zero extra stat syscalls on Windows!).
                let (bytes, mtime) = match entry.metadata().map_err(anyhow::Error::from).and_then(|m| meta_stamp(&m)) {
                    Ok(st) => st,
                    Err(e) => {
                        let _ = walk_tx.send(WalkMsg::WalkError(format!("{}: {e:#}", path.display())));
                        continue;
                    }
                };
                discovered_ref.fetch_add(1, Ordering::Relaxed);
                batch.push((path.to_path_buf(), bytes, mtime));
                if batch.len() >= BATCH_SIZE {
                    let full = std::mem::replace(&mut batch, Vec::with_capacity(BATCH_SIZE));
                    if walk_tx.send(WalkMsg::Entries(full)).is_err() {
                        break;
                    }
                }
            }
            if !batch.is_empty() && !cancelled_ref() {
                let _ = walk_tx.send(WalkMsg::Entries(batch));
            }
            drop(walk_tx);
        });

        // Stage 2: Batched DB classifier (spawns Stage 3 decode pool lazily on first non-skip job!)
        let cls_commit_tx = commit_tx;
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
            let mut workers_spawned = false;
            while let Ok(msg) = walk_rx.recv() {
                if cancelled_ref() {
                    break;
                }
                let entries = match msg {
                    WalkMsg::WalkError(msg) => {
                        let _ = cls_commit_tx.send(CommitItem::Error { path: None, msg });
                        continue;
                    }
                    WalkMsg::Entries(p) => p,
                };

                let mut valid = Vec::with_capacity(entries.len());
                for (path, bytes, mtime) in entries {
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
                    valid.push(DecodeJob {
                        path,
                        path_text,
                        folder_rel: rel_parent,
                        file_name,
                        bytes,
                        mtime,
                        existing: None,
                        hash_only: false,
                    });
                }

                if valid.is_empty() {
                    continue;
                }

                let mut existing = HashMap::with_capacity(valid.len());
                let placeholders = std::iter::repeat_n("?", valid.len())
                    .collect::<Vec<_>>()
                    .join(",");
                let sql = format!(
                    "select id,path,bytes,mtime,missing,thumb_version,archived,cl_done,sha256,pack,off,len
                     from photos where path in ({placeholders})"
                );
                if let Ok(mut stmt) = db.prepare_cached(&sql) {
                    let paths = params_from_iter(valid.iter().map(|job| &job.path_text));
                    if let Ok(rows) = stmt.query_map(paths, |r| {
                        let path = r.get::<_, String>(1)?.to_lowercase();
                        let photo = PriorPhoto {
                            id: r.get(0)?,
                            bytes: r.get(2)?,
                            mtime: r.get(3)?,
                            missing: r.get(4)?,
                            thumb_version: r.get(5)?,
                            archived: r.get(6)?,
                            cl_done: r.get(7)?,
                            sha: r.get(8)?,
                            pack: r.get(9)?,
                            offset: r.get(10)?,
                            length: r.get(11)?,
                        };
                        Ok((path, photo))
                    }) {
                        existing.extend(rows.flatten());
                    }
                }

                for mut job in valid {
                    if cancelled_ref() {
                        break;
                    }
                    job.existing = existing.remove(&job.path_text.to_lowercase());
                    if let Some(old) = &job.existing
                        && old.bytes == job.bytes
                        && old.mtime == job.mtime
                        && old.thumb_version > 0
                        && let (Some(pk), Some(of), Some(ln)) = (old.pack, old.offset, old.length)
                        && pk >= 0
                        && of >= 0
                        && ln >= 12
                        && host_ref.check_pack_record(pk, of as u64, ln as u64)
                    {
                        if old.sha.is_empty() {
                            job.hash_only = true;
                        } else {
                            let item = if old.archived == 0 && !old.missing {
                                CommitItem::Skip { id: old.id, needs_tag: old.cl_done == 0 }
                            } else {
                                CommitItem::Unchanged {
                                    id: old.id,
                                    folder_rel: job.folder_rel,
                                    file_name: job.file_name,
                                    archived: old.archived,
                                    cl_done: old.cl_done,
                                    sha: None,
                                    webp: None,
                                }
                            };
                            let _ = cls_commit_tx.send(item);
                            continue;
                        }
                    }
                    if !workers_spawned {
                        workers_spawned = true;
                        for _ in 0..num_workers {
                            let rx = decode_rx.clone();
                            let tx = cls_commit_tx.clone();
                            s.spawn(move || {
                                run_decode_worker(host_ref, rx, tx, has_arch_ref, cancelled_ref);
                            });
                        }
                    }
                    let _ = decode_tx.send(job);
                }
            }
            drop(decode_tx);
            drop(cls_commit_tx);
        });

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

            // Reserve each missing original for one move. Other files with the same
            // hash are copies and must own distinct pack records, even in this batch.
            let mut moves = HashMap::new();
            let mut blob_slices: Vec<&[u8]> = Vec::new();
            for (index, item) in items.iter().enumerate() {
                match item {
                    CommitItem::Unchanged { webp: Some(webp), .. }
                    | CommitItem::Changed { webp, .. }
                    | CommitItem::Fresh { webp, .. } => blob_slices.push(webp),
                    CommitItem::Tier2 { cand_id, cand_path, webp, rebuilt, .. } => {
                        if let std::collections::hash_map::Entry::Vacant(slot) = moves.entry(*cand_id)
                            && !Path::new(cand_path).try_exists().unwrap_or(true)
                            && let Some(old) = stats::load_photo_state(&tx, *cand_id)?
                            && old.archived == 1
                        {
                            slot.insert((index, old));
                            if !rebuilt {
                                continue;
                            }
                        }
                        blob_slices.push(webp);
                    }
                    _ => {}
                }
            }
            let ptrs = host
                .pack_writer
                .lock()
                .unwrap()
                .append_batch(&tx, &host.data, &blob_slices)?;
            let mut records = ptrs.into_iter();
            let mut next_thumb = || records.next().context("缩略图记录与导入批次不匹配");

            let mut deferred = stats::StatsBatch::default();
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
            let mut skipped_ids: Vec<i64> = Vec::new();
            let mut previews = Vec::new();

            for (index, item) in items.into_iter().enumerate() {
                match item {
                    CommitItem::Skip { id, needs_tag } => {
                        skipped_ids.push(id);
                        d_scanned += 1;
                        d_skipped += 1;
                        if needs_tag {
                            any_needs_tag = true;
                        }
                    }
                    CommitItem::Unchanged { id, folder_rel, file_name, archived, cl_done, sha, webp } => {
                        let old = stats::load_photo_state(&tx, id)?;
                        let folder_id = ensure_folder(&tx, folder_cache, source, &folder_rel)?;
                        if webp.is_some() {
                            let (pack, off, len) = next_thumb()?;
                            tx.prepare_cached(
                                "update photos set folder=?, name=?, archived=0, missing=0, scan_epoch=?, sha256=coalesce(?, sha256),
                                 pack=?, off=?, len=?, thumb_spec=?, thumb_version=thumb_version+1, version=version+1 where id=?",
                            )?.execute(params![folder_id, file_name, job, sha, pack, off, len, CURRENT_THUMB_SPEC, id])?;
                            any_visible_change = true;
                            d_thumbs += 1;
                        } else {
                            tx.prepare_cached(
                                "update photos set folder=?, name=?, archived=0, missing=0, scan_epoch=?, sha256=coalesce(?, sha256),
                                 version=case when archived>0 or missing>0 then version+1 else version end where id=?",
                            )?.execute(params![folder_id, file_name, job, sha, id])?;
                        }
                        if let (Some(old), Some(new)) = (old, stats::load_photo_state(&tx, id)?) {
                            deferred.edit_folder(Some(&old), Some(&new));
                            if !old.is_visible() && new.is_visible() {
                                let eff = stats::load_effective_photo_tags(&tx, id)?;
                                deferred.edit_photo(host, &tx, &new, &[], &eff)?;
                                any_visible_change = true;
                            } else if old.thumb_version == 0 && new.thumb_version > 0 {
                                deferred.refresh_covers(host, &tx, &new)?;
                            }
                        }
                        d_scanned += 1;
                        if archived > 0 { d_restored += 1; } else { d_skipped += 1; }
                        any_needs_tag |= cl_done == 0;
                    }
                    CommitItem::Changed {
                        id,
                        folder_rel,
                        file_name,
                        width,
                        height,
                        bytes,
                        format,
                        animated,
                        mtime,
                        archived,
                        sha,
                        preview_hd,
                        ..
                    } => {
                        let (pack, offset, len) = next_thumb()?;
                        let old_state = stats::load_photo_state(&tx, id)?;
                        let old_eff = if old_state.as_ref().is_some_and(stats::PhotoState::is_visible) {
                            stats::load_effective_photo_tags(&tx, id)?
                        } else {
                            Vec::new()
                        };
                        let folder_id = ensure_folder(&tx, folder_cache, source, &folder_rel)?;
                        tx.execute(
                            "update photos set folder=?, name=?, width=?, height=?, bytes=?, format=?, animated=?, mtime=?, archived=0, missing=0, scan_epoch=?, version=version+1, cl_done=0, cl_error='', vector=null, sha256=?, pack=?, off=?, len=?, thumb_spec=?, thumb_version=thumb_version+1 where id=?",
                            params![folder_id, file_name, width, height, bytes, format, i64::from(animated), mtime, job, sha, pack, offset, len, CURRENT_THUMB_SPEC, id],
                        )?;
                        tx.execute(
                            "update assignments set score_q=null, weight_q=case when manual=1 then 10001 else null end where photo=?",
                            [id],
                        )?;
                        if let (Some(old_s), Some(new_s)) =
                            (old_state, stats::load_photo_state(&tx, id)?)
                        {
                            if let Some(data) = preview_hd {
                                previews.push((id, new_s.thumb_version, bytes, mtime, data));
                            }
                            deferred.edit_folder(Some(&old_s), Some(&new_s));
                            if new_s.is_visible() {
                                let new_eff = stats::load_effective_photo_tags(&tx, id)?;
                                deferred.edit_photo(host, &tx, &new_s, &old_eff, &new_eff)?;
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
                    CommitItem::Tier2 { cand_id, folder_rel, file_name, path_text, bytes, mtime, sha, rebuilt, .. } => {
                        let folder_id = ensure_folder(&tx, folder_cache, source, &folder_rel)?;
                        let previous = moves.get(&cand_id).filter(|(i, _)| *i == index).map(|(_, old)| old);
                        let id = if previous.is_some() {
                            if rebuilt {
                                let (pack, off, len) = next_thumb()?;
                                tx.prepare_cached(
                                    "update photos set folder=?, path=?, name=?, bytes=?, mtime=?, archived=0, missing=0,
                                     scan_epoch=?, pack=?, off=?, len=?, thumb_spec=?, thumb_version=thumb_version+1,
                                     version=version+1 where id=?",
                                )?.execute(params![folder_id, path_text, file_name, bytes, mtime, job, pack, off, len, CURRENT_THUMB_SPEC, cand_id])?;
                            } else {
                                tx.prepare_cached(
                                    "update photos set folder=?, path=?, name=?, bytes=?, mtime=?, archived=0, missing=0,
                                     scan_epoch=?, version=version+1 where id=?",
                                )?.execute(params![folder_id, path_text, file_name, bytes, mtime, job, cand_id])?;
                            }
                            cand_id
                        } else {
                            let (pack, off, len) = next_thumb()?;
                            let copied = tx.prepare_cached(
                                "insert into photos(folder,path,name,width,height,bytes,format,animated,mtime,imported,favorite,scan_epoch,
                                 pack,off,len,thumb_spec,thumb_version,cl_done,cl_error,sha256)
                                 select ?,?,?,width,height,?,format,animated,?,?,favorite,?,?,?,?,coalesce(?,thumb_spec),1,cl_done,cl_error,?
                                 from photos where id=?",
                            )?.execute(params![folder_id, path_text, file_name, bytes, mtime, batch_ts, job,
                                pack, off, len, rebuilt.then_some(CURRENT_THUMB_SPEC), sha, cand_id])?;
                            if copied == 0 {
                                continue;
                            }
                            let id = tx.last_insert_rowid();
                            tx.prepare_cached(
                                "insert or ignore into assignments(photo, tid, score_q, manual, weight_q)
                                 select ?, tid, score_q, manual, weight_q from assignments where photo=?",
                            )?.execute(params![id, cand_id])?;
                            id
                        };
                        if let Some(new) = stats::load_photo_state(&tx, id)? {
                            deferred.edit_folder(previous, Some(&new));
                            if new.is_visible() {
                                let tags = stats::load_effective_photo_tags(&tx, id)?;
                                deferred.edit_photo(host, &tx, &new, &[], &tags)?;
                            }
                            any_needs_tag |= new.cl_done == 0;
                        }
                        any_visible_change = true;
                        d_scanned += 1;
                        d_restored += 1;
                        d_thumbs += i64::from(rebuilt);
                    }
                    CommitItem::Fresh {
                        folder_rel,
                        file_name,
                        path_text,
                        width,
                        height,
                        bytes,
                        format,
                        animated,
                        mtime,
                        sha,
                        preview_hd,
                        ..
                    } => {
                        let (pack, offset, len) = next_thumb()?;
                        let folder_id = ensure_folder(&tx, folder_cache, source, &folder_rel)?;
                        tx.prepare_cached(
                            "insert into photos(folder,path,name,width,height,bytes,format,animated,mtime,imported,archived,scan_epoch,sha256,pack,off,len,thumb_spec,thumb_version)
                             values(?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,1)",
                        )?
                        .execute(params![
                            folder_id,
                            path_text,
                            file_name,
                            width,
                            height,
                            bytes,
                            format,
                            i64::from(animated),
                            mtime,
                            batch_ts,
                            job,
                            sha,
                            pack,
                            offset,
                            len,
                            CURRENT_THUMB_SPEC,
                        ])?;
                        if let Some(data) = preview_hd {
                            previews.push((tx.last_insert_rowid(), 1, bytes, mtime, data));
                        }
                        deferred.add_fresh(folder_id);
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

            for chunk in skipped_ids.chunks(256) {
                let ph = std::iter::repeat_n("?", chunk.len()).collect::<Vec<_>>().join(",");
                let sql = format!("update photos set scan_epoch=? where id in ({ph})");
                tx.prepare_cached(&sql)?.execute(params_from_iter(std::iter::once(&job).chain(chunk)))?;
            }
            deferred.flush(&tx)?;
            ensure!(records.next().is_none(), "导入批次存在未使用的缩略图记录");
            tx.prepare_cached(
                "update tasks set total=?, scanned=scanned+?, imported=imported+?, restored=restored+?,
                 skipped=skipped+?, thumbs=thumbs+?, failed=failed+?, error=coalesce(?,error) where id=?",
            )?.execute(params![total_seen, d_scanned, d_imported, d_restored, d_skipped, d_thumbs, d_failed, last_err, job])?;
            let new_rev = if any_visible_change {
                Some(bump(&tx)?)
            } else {
                None
            };
            tx.commit()?;
            drop(db);
            for (id, version, bytes, mtime, data) in previews {
                host.preview_cache.seed_hd(id, version, bytes as u64, mtime, data);
            }
            if let Some(r) = new_rev {
                host.note_change(r, true, true);
            }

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
            let mut deferred = stats::StatsBatch::default();
            for (id, path_str) in chunk {
                if !Path::new(&path_str).try_exists()? {
                    let old_s = stats::load_photo_state(&tx, id)?;
                    let eff = if old_s.as_ref().is_some_and(stats::PhotoState::is_visible) {
                        stats::load_effective_photo_tags(&tx, id)?
                    } else {
                        Vec::new()
                    };
                    tx.prepare_cached("update photos set missing=1, version=version+1 where id=?")?
                        .execute([id])?;
                    if let (Some(o), Some(n)) = (old_s, stats::load_photo_state(&tx, id)?) {
                        deferred.edit_folder(Some(&o), Some(&n));
                        if o.is_visible() && !n.is_visible() {
                            deferred.edit_photo(host, &tx, &o, &eff, &[])?;
                        }
                    }
                    change = true;
                } else {
                    tx.prepare_cached("update photos set scan_epoch=? where id=?")?
                        .execute(params![job, id])?;
                }
            }
            deferred.flush(&tx)?;
            let new_rev = if change { Some(bump(&tx)?) } else { None };
            tx.commit()?;
            if let Some(r) = new_rev {
                host.note_change(r, true, true);
            }
        }
    }

    if crate::artworks::is_root(root) {crate::artworks::restore(host,root,source)?;}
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

    fn pack_fixture() -> (PathBuf, Connection, i64) {
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "imtage-pack-audit-test-{}-{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(dir.join("packs")).unwrap();
        let db = Connection::open_in_memory().unwrap();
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
        (dir, db, folder)
    }

    #[test]
    fn audit_packs_clears_stale_corrupt_and_overlapping_entries_while_keeping_valid() {
        let (dir, mut db, folder) = pack_fixture();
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
        let (dir, mut db, folder) = pack_fixture();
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

    #[test]
    fn resolve_region_rect_supports_explicit_divisor_and_auto_out_dims() {
        let mk = |pairs: &[(&str, &str)]| -> crate::browse::Query {
            pairs
                .iter()
                .map(|&(k, v)| (k.to_owned(), v.to_owned()))
                .collect()
        };

        // Explicit divisor mode with edge rounding clamp
        assert_eq!(
            resolve_region_rect(7200, 6000, &mk(&[("d", "2"), ("x", "100"), ("y", "200"), ("w", "1200"), ("h", "800")])).unwrap(),
            (2, 100, 200, 1200, 800)
        );
        assert_eq!(
            resolve_region_rect(7200, 6000, &mk(&[("d", "4"), ("x", "1700"), ("y", "1400"), ("w", "250"), ("h", "250")])).unwrap(),
            (4, 1700, 1400, 100, 100)
        );
        assert!(resolve_region_rect(7200, 6000, &mk(&[("d", "3"), ("x", "0"), ("y", "0"), ("w", "100"), ("h", "100")])).is_err());

        // Auto-divisor fallback matching L-01 audit telemetry (7200x6000, omitted d, outW/outH given)
        let (d, rx, ry, rw, rh) = resolve_region_rect(
            7200,
            6000,
            &mk(&[("x", "1434"), ("y", "1136"), ("w", "5521"), ("h", "3723"), ("outW", "1264"), ("outH", "852")]),
        )
        .unwrap();
        assert_eq!(d, 4);
        assert_eq!((rx, ry, rw, rh), (358, 284, 1381, 931));
        assert!(u64::from(rw) * u64::from(rh) <= MAX_REGION_PIXELS);

        // Full-frame request without d or outW/outH automatically steps up divisor to stay under 9MP
        let (d_full, _, _, rw_full, rh_full) = resolve_region_rect(
            7200,
            6000,
            &mk(&[("x", "0"), ("y", "0"), ("w", "7200"), ("h", "6000")]),
        )
        .unwrap();
        assert_eq!(d_full, 4);
        assert_eq!((rw_full, rh_full), (1800, 1500));

        // Explicit d=1 over oversized rect steps up safely instead of failing 400
        let (d_step, _, _, rw_step, rh_step) = resolve_region_rect(
            7200,
            6000,
            &mk(&[("d", "1"), ("x", "0"), ("y", "0"), ("w", "7200"), ("h", "6000")]),
        )
        .unwrap();
        assert_eq!(d_step, 4);
        assert!(u64::from(rw_step) * u64::from(rh_step) <= MAX_REGION_PIXELS);
    }

    #[test]
    fn decode_local_image_supports_animated_gif_and_apng_first_frame() -> Result<()> {
        use image::{Delay, Frame, codecs::gif::GifEncoder};
        // 1. Two-frame animated GIF
        let mut gif_bytes = Vec::new();
        {
            let mut enc = GifEncoder::new(&mut gif_bytes);
            let f1 = Frame::from_parts(
                RgbaImage::from_pixel(24, 16, image::Rgba([220, 40, 40, 255])),
                0,
                0,
                Delay::from_numer_denom_ms(80, 1),
            );
            let f2 = Frame::from_parts(
                RgbaImage::from_pixel(24, 16, image::Rgba([40, 220, 40, 255])),
                0,
                0,
                Delay::from_numer_denom_ms(80, 1),
            );
            enc.encode_frames([f1, f2])?;
        }
        let dec = decode_local_image(&gif_bytes)?;
        assert_eq!((dec.width, dec.height, dec.format, dec.animated), (24, 16, "gif", true));

        // 2. Single-frame static GIF
        let mut static_gif = Vec::new();
        {
            let mut enc = GifEncoder::new(&mut static_gif);
            enc.encode_frame(Frame::from_parts(
                RgbaImage::from_pixel(12, 10, image::Rgba([20, 40, 220, 255])),
                0,
                0,
                Delay::from_numer_denom_ms(100, 1),
            ))?;
        }
        let dec_static = decode_local_image(&static_gif)?;
        assert_eq!(
            (dec_static.width, dec_static.height, dec_static.format, dec_static.animated),
            (12, 10, "gif", false)
        );

        // 3. Two-frame APNG via `png` crate
        let mut apng_bytes = Vec::new();
        {
            let mut enc = png::Encoder::new(&mut apng_bytes, 16, 12);
            enc.set_color(png::ColorType::Rgba);
            enc.set_depth(png::BitDepth::Eight);
            enc.set_animated(2, 0)?;
            enc.set_frame_delay(1, 10)?;
            let mut writer = enc.write_header()?;
            writer.write_image_data(&vec![255u8; 16 * 12 * 4])?;
            writer.write_image_data(&vec![128u8; 16 * 12 * 4])?;
        }
        let dec_apng = decode_local_image(&apng_bytes)?;
        assert_eq!(
            (dec_apng.width, dec_apng.height, dec_apng.format, dec_apng.animated),
            (16, 12, "png", true)
        );
        Ok(())
    }
}
