use crate::{import::verified_source, stats, store::*};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::path::Path;

pub fn apply(host: &Host, client: &str, local: bool, key: &str, body: &Value) -> Result<Value> {
    ensure!(
        !key.is_empty() && key.len() <= 200,
        "需要有效的 Idempotency-Key"
    );
    let op = body["action"].as_str().context("缺少操作")?;
    ensure!(
        matches!(
            op,
            "favorite"
                | "trash"
                | "restore"
                | "tag_add"
                | "tag_block"
                | "tag_clear"
                | "bookmark"
                | "system_recycle"
        ),
        "无效操作"
    );
    if op == "system_recycle" {
        ensure!(
            local && body["confirmed"] == true,
            "LOCAL_CONFIRMATION_REQUIRED"
        );
    }
    let hash = digest(&serde_json::to_string(body)?);
    let tag = body["tag"].as_str().unwrap_or("").trim();
    if op.starts_with("tag_") || op == "bookmark" {
        ensure!(!tag.is_empty() && tag.len() <= 512, "无效标签");
    }

    let mut db = host.db()?;
    let mut tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    if !local {
        ensure!(setting(&tx, "sharing")? == "1", "SHARING_DISABLED");
        ensure!(
            tx.prepare_cached("select exists(select 1 from devices where id=?)")?
                .query_row([client], |r| r.get::<_, bool>(0))?,
            "UNAUTHORIZED"
        );
    }
    if let Some((h, out)) = tx
        .prepare_cached("select hash,result from requests where client=? and key=?")?
        .query_row(params![client, key], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .optional()?
    {
        ensure!(h == hash, "IDEMPOTENCY_CONFLICT");
        return Ok(serde_json::from_str(&out)?);
    }

    let previous_revision = revision(&tx)?;
    let resolved_tag = if op == "tag_add" {
        host.resolve_manual_tag_id(&tx, tag)?
    } else {
        tag.to_owned()
    };
    let (tid, inserted_new_tag) = if op.starts_with("tag_") || op == "bookmark" {
        let (t, ins) = host.register_tag_tracked(&tx, &resolved_tag, "")?;
        (Some(t), ins)
    } else {
        (None, false)
    };

    let mut works = std::collections::HashSet::new();
    let mut items = Vec::new();
    let mut pixiv_sync = Vec::new();
    let mut any_bumped = false;
    let mut final_rev = previous_revision;
    if op == "bookmark" {
        let tid = tid.unwrap();
        let ver: i64 = tx
            .prepare_cached("select version from tags where tid=?")?
            .query_row([tid], |r| r.get(0))?;
        ensure!(
            body["versions"][tag].as_i64() == Some(ver),
            "VERSION_CONFLICT"
        );
        tx.prepare_cached(
            "update tags set bookmark=case when ?=0 then 0 when bookmark=0 then ? else bookmark end,version=version+1 where tid=?",
        )?
        .execute(params![body["value"].as_bool().context("缺少收藏状态")?, now(), tid])?;
        final_rev = bump(&tx)?;
        any_bumped = true;
        items.push(json!({"id": tag, "ok": true, "version": ver + 1}));
    } else {
        let ids = body["ids"].as_array().context("缺少图片 ID")?;
        ensure!(!ids.is_empty() && ids.len() <= 500, "无效批量大小");
        if op == "system_recycle" {
            ensure!(ids.len() == 1, "系统回收需逐张确认");
        }
        items.reserve(ids.len());
        let mut already_bumped_rev = None;
        let mut deferred = stats::StatsBatch::default();
        for v in ids {
            let id = v.as_str().context("图片 ID 应为字符串")?;
            let pid: i64 = match id.parse() {
                Ok(n) => n,
                Err(_) => {
                    items.push(json!({"id": id, "ok": false, "error": "PHOTO_NOT_FOUND"}));
                    continue;
                }
            };
            if let Some(work)=crate::artworks::membership(&tx,pid)? {
                if op!="system_recycle" {
                    let save=tx.savepoint()?;
                    match crate::artworks::change(host,&save,work,pid,body,tid) {
                        Ok(mut result)=>{
                            save.commit()?;
                            any_bumped=true;
                            works.insert(work);
                            if let Some(sync) = result.as_object_mut().and_then(|m| m.remove("pixivSync")) {
                                pixiv_sync.push(sync);
                            }
                            items.push(result);
                        }
                        Err(err)=>items.push(json!({"id":id,"ok":false,"error":err.to_string()}))
                    }
                    continue;
                }
                works.insert(work);
            }
            if op == "favorite" {
                match mutate_favorite(&tx, id, pid, body) {
                    Ok(ver) => {
                        any_bumped = true;
                        items.push(json!({"id": id, "ok": true, "version": ver}));
                    }
                    Err(e) => {
                        items.push(json!({"id": id, "ok": false, "error": e.to_string()}));
                    }
                }
            } else {
                let save = tx.savepoint()?;
                match mutate(host, &save, op, id, pid, body, tid, &mut deferred) {
                    Ok((ver, rev_opt)) => {
                        save.commit()?;
                        any_bumped = true;
                        if let Some(r) = rev_opt {
                            already_bumped_rev = Some(r);
                        }
                        items.push(json!({"id": id, "ok": true, "version": ver}));
                    }
                    Err(e) => {
                        drop(save);
                        items.push(json!({"id": id, "ok": false, "error": e.to_string()}));
                    }
                }
            }
        }
        deferred.flush(&tx)?;
        if op=="system_recycle"{
            for &work in &works{crate::artworks::project(host,&tx,work)?;tx.execute("update artworks set dirty=1 where id=?",[work])?;}
        }
        if let Some(r) = already_bumped_rev {
            final_rev = r;
        } else if any_bumped {
            final_rev = bump(&tx)?;
        }
    }
    let mut out = json!({"items": items, "previousRevision": previous_revision, "revision": final_rev});
    if !pixiv_sync.is_empty() {
        out["pixivSync"] = Value::Array(pixiv_sync);
    }
    tx.prepare_cached("insert into requests values(?,?,?,?)")?
        .execute(params![client, key, hash, serde_json::to_string(&out)?])?;
    tx.commit()?;

    if any_bumped || inserted_new_tag {
        let folders_changed = any_bumped && matches!(op, "trash" | "restore" | "system_recycle");
        host.note_change(final_rev, op != "favorite", folders_changed);
    }
    for work in works{
        if let Err(e)=crate::artworks::export(&db,work){eprintln!("作品索引写入待重试 {e}");}
    }
    if tid.is_some() {
        let _ = host.cache_tags_from_db(&db, &[resolved_tag]);
    }
    Ok(out)
}

fn mutate_favorite(db: &Connection, id: &str, pid: i64, body: &Value) -> Result<i64> {
    let fav = body["value"].as_bool().context("缺少收藏状态")?;
    let (ver, archived): (i64, i64) = db
        .prepare_cached("select version, archived from photos where id=?")?
        .query_row([pid], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?
        .context("PHOTO_NOT_FOUND")?;
    ensure!(archived == 0, "PHOTO_NOT_FOUND");
    ensure!(Some(ver) == body["versions"][id].as_i64(), "VERSION_CONFLICT");
    db.prepare_cached("update photos set favorite=?, version=version+1 where id=?")?
        .execute(params![fav, pid])?;
    Ok(ver + 1)
}

fn mutate(
    host: &Host,
    db: &Connection,
    op: &str,
    id: &str,
    pid: i64,
    body: &Value,
    tid: Option<i64>,
    deferred: &mut stats::StatsBatch,
) -> Result<(i64, Option<i64>)> {
    let (ver, path_str, bytes, mtime, old_state) = db
        .prepare_cached(
            "select id,folder,archived,missing,recycled,favorite,cl_done,imported,thumb_version,
                    version,path,bytes,mtime from photos where id=?",
        )?
        .query_row([pid], |r| Ok((
            r.get::<_, i64>(9)?,
            r.get::<_, String>(10)?,
            r.get::<_, i64>(11)?,
            r.get::<_, i64>(12)?,
            stats::PhotoState::from_row(r)?,
        )))
        .optional()?
        .context("PHOTO_NOT_FOUND")?;
    ensure!(old_state.archived == 0, "PHOTO_NOT_FOUND");
    ensure!(Some(ver) == body["versions"][id].as_i64(), "VERSION_CONFLICT");

    match op {
        "trash" | "restore" => {
            let t = if op == "trash" { now() } else { 0 };
            let mut new_state = old_state.clone();
            new_state.recycled = t;
            let vis_changed = old_state.is_visible() != new_state.is_visible();
            let eff_tags = if vis_changed {
                stats::load_effective_photo_tags(db, pid)?
            } else {
                Vec::new()
            };
            db.prepare_cached("update photos set recycled=?, version=version+1 where id=?")?
                .execute(params![t, pid])?;
            if vis_changed {
                if new_state.is_visible() {
                    deferred.edit_photo(host, db, &new_state, &[], &eff_tags)?;
                } else {
                    deferred.edit_photo(host, db, &old_state, &eff_tags, &[])?;
                }
            }
            deferred.edit_folder(Some(&old_state), Some(&new_state));
            Ok((ver + 1, None))
        }
        "tag_add" | "tag_block" | "tag_clear" => {
            let tid = tid.context("无效标签")?;
            let manual: i64 = match op {
                "tag_add" => 1,
                "tag_block" => -1,
                _ => 0,
            };
            let existing: Option<(Option<i64>, Option<i64>)> = db
                .prepare_cached("select weight_q, score_q from assignments where photo=? and tid=?")?
                .query_row(params![pid, tid], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()?;
            let (old_wq, existing_score_q) = existing.unwrap_or((None, None));
            let new_wq = match manual {
                1 => existing_score_q.or(Some(10001)),
                0 => existing_score_q,
                _ => None,
            };
            db.prepare_cached(
                "insert into assignments(photo,tid,score_q,manual,weight_q) values(?,?,null,?,?)
                 on conflict(photo,tid) do update set
                   manual=excluded.manual,
                   weight_q=excluded.weight_q",
            )?
            .execute(params![pid, tid, manual, new_wq])?;
            db.prepare_cached("update photos set version=version+1 where id=?")?.execute([pid])?;
            deferred.edit_tag(host, db, &old_state, tid, old_wq, new_wq)?;
            Ok((ver + 1, None))
        }
        "system_recycle" => {
            ensure!(old_state.recycled > 0, "请先移入应用回收站");
            let path = Path::new(&path_str);
            ensure!(verified_source(path), "原图路径已变更");
            recycle(path, bytes, mtime)?;
            let rev = bump(db)?;
            db.prepare_cached("insert into tombstones values(?,?)")?
                .execute(params![pid, rev])?;
            db.prepare_cached("delete from photos where id=?")?
                .execute([pid])?;
            deferred.edit_folder(Some(&old_state), None);
            Ok((ver + 1, Some(rev)))
        }
        _ => bail!("无效操作"),
    }
}

#[cfg(windows)]
fn recycle(path: &Path, bytes: i64, mtime: i64) -> Result<()> {
    use std::{
        fs::File,
        os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle},
        time::UNIX_EPOCH,
    };
    unsafe extern "C" {
        fn imtage_system_recycle(path: *const u16, file: usize) -> i32;
    }
    let file = File::options().read(true).share_mode(1 | 4).open(path)?;
    let meta = file.metadata()?;
    ensure!(
        meta.len() as i64 == bytes
            && meta.modified()?.duration_since(UNIX_EPOCH)?.as_nanos() as i64 == mtime,
        "原图已更改，请重新扫描"
    );
    let wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    let prefix: Vec<u16> = r"\\?\".encode_utf16().collect();
    let mut plain = wide
        .strip_prefix(prefix.as_slice())
        .unwrap_or(&wide)
        .to_vec();
    plain.push(0);
    match unsafe { imtage_system_recycle(plain.as_ptr(), file.as_raw_handle() as usize) } {
        0 => Ok(()),
        1 => bail!("此卷不支持系统回收站"),
        2 => bail!("原图已变更"),
        _ => bail!("系统回收站未确认移动"),
    }
}

#[cfg(not(windows))]
fn recycle(_: &Path, _: i64, _: i64) -> Result<()> {
    bail!("仅支持 Windows 系统回收站")
}
