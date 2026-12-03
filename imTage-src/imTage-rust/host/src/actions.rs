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
            tx.query_row(
                "select exists(select 1 from devices where id=?)",
                [client],
                |r| r.get::<_, bool>(0)
            )?,
            "UNAUTHORIZED"
        );
    }
    if let Some((h, out)) = tx
        .query_row(
            "select hash,result from requests where client=? and key=?",
            params![client, key],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?
    {
        ensure!(h == hash, "IDEMPOTENCY_CONFLICT");
        return Ok(serde_json::from_str(&out)?);
    }

    let previous_revision = revision(&tx)?;
    let tid = if op.starts_with("tag_") || op == "bookmark" {
        Some(host.register_tag(&tx, tag, "")?)
    } else {
        None
    };

    let mut items = Vec::new();
    let mut any_bumped = false;
    if op == "bookmark" {
        let tid = tid.unwrap();
        let ver: i64 = tx.query_row("select version from tags where tid=?", [tid], |r| r.get(0))?;
        ensure!(
            body["versions"][tag].as_i64() == Some(ver),
            "VERSION_CONFLICT"
        );
        tx.execute(
            "update tags set bookmark=case when ?=0 then 0 when bookmark=0 then ? else bookmark end,version=version+1 where tid=?",
            params![body["value"].as_bool().context("缺少收藏状态")?, now(), tid],
        )?;
        bump(&tx)?;
        items.push(json!({"id":tag,"ok":true,"version":ver+1}));
    } else {
        let ids = body["ids"].as_array().context("缺少图片 ID")?;
        ensure!(!ids.is_empty() && ids.len() <= 500, "无效批量大小");
        if op == "system_recycle" {
            ensure!(ids.len() == 1, "系统回收需逐张确认")
        }
        for v in ids {
            let id = v.as_str().context("图片 ID 应为字符串")?;
            let pid: i64 = match id.parse() {
                Ok(n) => n,
                Err(_) => {
                    items.push(json!({"id":id,"ok":false,"error":"PHOTO_NOT_FOUND"}));
                    continue;
                }
            };
            let save = tx.savepoint()?;
            match mutate(host, &save, op, id, pid, body, tid) {
                Ok(ver) => {
                    save.commit()?;
                    any_bumped = true;
                    items.push(json!({"id":id,"ok":true,"version":ver}));
                }
                Err(e) => {
                    drop(save);
                    items.push(json!({"id":id,"ok":false,"error":e.to_string()}));
                }
            }
        }
        if any_bumped {
            bump(&tx)?;
        }
    }
    let out = json!({"items":items,"previousRevision":previous_revision,"revision":revision(&tx)?});
    tx.execute(
        "insert into requests values(?,?,?,?)",
        params![client, key, hash, serde_json::to_string(&out)?],
    )?;
    tx.commit()?;

    if let Some(_) = tid {
        let _ = host.cache_tags_from_db(&db, &[tag.to_owned()]);
    }
    Ok(out)
}

fn mutate(
    host: &Host,
    db: &Connection,
    op: &str,
    id: &str,
    pid: i64,
    body: &Value,
    tid: Option<i64>,
) -> Result<i64> {
    let row = db
        .query_row(
            "select version,path,bytes,mtime,recycled,archived from photos where id=?",
            [pid],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, i64>(5)?,
                ))
            },
        )
        .optional()?
        .context("PHOTO_NOT_FOUND")?;
    ensure!(row.5 == 0, "PHOTO_NOT_FOUND");
    ensure!(
        Some(row.0) == body["versions"][id].as_i64(),
        "VERSION_CONFLICT"
    );

    let old_state = stats::load_photo_state(db, pid)?.context("PHOTO_NOT_FOUND")?;

    match op {
        "favorite" => {
            db.execute(
                "update photos set favorite=? where id=?",
                params![body["value"].as_bool().context("缺少收藏状态")?, pid],
            )?;
        }
        "trash" | "restore" => {
            let t = if op == "trash" { now() } else { 0 };
            let eff_tags = stats::load_effective_photo_tags(db, pid)?;
            db.execute("update photos set recycled=? where id=?", params![t, pid])?;
            let new_state = stats::load_photo_state(db, pid)?.context("PHOTO_NOT_FOUND")?;
            stats::apply_folder_delta(db, Some(&old_state), Some(&new_state))?;
            if old_state.is_visible() && !new_state.is_visible() {
                stats::apply_photo_tag_diff(host, db, &old_state, &eff_tags, &[])?;
            } else if !old_state.is_visible() && new_state.is_visible() {
                stats::apply_photo_tag_diff(host, db, &new_state, &[], &eff_tags)?;
            }
        }
        "tag_add" | "tag_block" | "tag_clear" => {
            let tid = tid.context("无效标签")?;
            let manual: i64 = match op {
                "tag_add" => 1,
                "tag_block" => -1,
                _ => 0,
            };
            let old_eff = if old_state.is_visible() {
                stats::load_effective_photo_tags(db, pid)?
            } else {
                Vec::new()
            };
            let existing_score_q: Option<i64> = db
                .query_row(
                    "select score_q from assignments where photo=? and tid=?",
                    params![pid, tid],
                    |r| r.get(0),
                )
                .optional()?
                .flatten();
            let weight_q = stats::compute_weight_q(existing_score_q, manual);
            db.execute(
                "insert into assignments(photo,tid,score_q,manual,weight_q) values(?,?,null,?,?)
                 on conflict(photo,tid) do update set
                   manual=excluded.manual,
                   weight_q=case when excluded.manual=1 then 10001 when excluded.manual=0 then assignments.score_q else null end",
                params![pid, tid, manual, weight_q],
            )?;
            if old_state.is_visible() {
                let new_eff = stats::load_effective_photo_tags(db, pid)?;
                stats::apply_photo_tag_diff(host, db, &old_state, &old_eff, &new_eff)?;
            }
        }
        "system_recycle" => {
            ensure!(row.4 > 0, "请先移入应用回收站");
            let path = Path::new(&row.1);
            ensure!(verified_source(path), "原图路径已变更");
            recycle(path, row.2, row.3)?;
            let eff_tags = if old_state.is_visible() {
                stats::load_effective_photo_tags(db, pid)?
            } else {
                Vec::new()
            };
            let rev = bump(db)?;
            db.execute("insert into tombstones values(?,?)", params![pid, rev])?;
            db.execute("delete from photos where id=?", [pid])?;
            stats::apply_folder_delta(db, Some(&old_state), None)?;
            if old_state.is_visible() {
                stats::apply_photo_tag_diff(host, db, &old_state, &eff_tags, &[])?;
            }
            return Ok(row.0 + 1);
        }
        _ => bail!("无效操作"),
    }
    db.execute("update photos set version=version+1 where id=?", [pid])?;
    Ok(row.0 + 1)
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
    // The bridge pins ancestor handles and vetoes non-recyclable Shell operations.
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
