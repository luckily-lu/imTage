//! One private, reproducible check of the packaged host and the same client used by Android.
use anyhow::{bail, ensure, Context, Result};
use imtage_client::Client;
use serde_json::{json, Value};
use std::{
    fs,
    net::TcpListener,
    path::{Path, PathBuf},
    process::{Child, Command},
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

struct ChildGuard(Child);
impl Drop for ChildGuard {
    fn drop(&mut self) {
        if self.0.try_wait().ok().flatten().is_none() {
            let _ = self.0.kill();
        }
        let _ = self.0.wait();
    }
}

fn ready<T>(mut probe: impl FnMut() -> Result<T>, seconds: u64) -> Result<T> {
    let deadline = Instant::now() + Duration::from_secs(seconds);
    loop {
        match probe() {
            Ok(value) => return Ok(value),
            Err(error) if Instant::now() >= deadline => return Err(error),
            Err(_) => thread::sleep(Duration::from_millis(200)),
        }
    }
}

fn setup_sample(root: &Path, dest: &Path) -> Result<PathBuf> {
    let mut images = fs::read_dir(root.join("imTage-sample"))?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|p| {
            p.is_file()
                && p.extension().and_then(|e| e.to_str()).is_some_and(|e| {
                    matches!(e.to_ascii_lowercase().as_str(), "jpg" | "jpeg" | "png")
                })
        })
        .collect::<Vec<_>>();
    images.sort_by(|a, b| a.file_name().cmp(&b.file_name()));
    let chosen = images
        .get(10 * (images.len() / 24).max(1))
        .context("缺少项目验收样图")?;
    let image = dest
        .join("sample")
        .with_extension(chosen.extension().unwrap());
    fs::create_dir_all(dest)?;
    fs::copy(chosen, &image)?;
    Ok(image)
}

fn port() -> Result<u16> {
    Ok(TcpListener::bind(("127.0.0.1", 0))?.local_addr()?.port())
}

fn main() -> Result<()> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../..")
        .canonicalize()?;
    let work = root
        .join("imTage-temp")
        .join(format!("rust-smoke-{}", Uuid::new_v4()));
    let source = work.join("input");
    let sample = setup_sample(&root, &source.join("nested"))?;
    let data = work.join("data");
    let http = port()?;
    let https = port()?;
    ensure!(http != https, "port allocation collision");
    let host = root.join("imTage-dist/rust/windows-x64/imtage-host.exe");
    let mut cmd = Command::new(host);
    cmd.arg("--data").arg(&data).args([
        "--local-port",
        &http.to_string(),
        "--lan-port",
        &https.to_string(),
        "--discovery-port",
        &std::net::UdpSocket::bind(("127.0.0.1", 0))?
            .local_addr()?
            .port()
            .to_string(),
    ]);
    let mut child = ChildGuard(cmd.spawn()?);
    let local = ready(
        || {
            let token = fs::read_to_string(data.join("local-token"))?;
            let client = Client::new(&format!("http://127.0.0.1:{http}"), token.trim(), "")?;
            let status = client.get("/v1/admin/status")?;
            ensure!(
                status["sharing"] == false && status["photoCount"] == 0,
                "expected isolated empty host"
            );
            Ok(client)
        },
        20,
    )?;
    local.post("/v1/admin/settings", json!({"sharing":true}))?;
    let invite = local.post("/v1/admin/pair-code", json!({}))?;
    let pin = invite["fingerprint"].as_str().context("配对证书")?;
    let code = invite["code"].as_str().context("配对码")?;
    let url = format!("https://127.0.0.1:{https}");
    ensure!(
        Client::pair(&url, &"00".repeat(32), code, "mismatch").is_err(),
        "must reject unknown certificate"
    );
    let phone = ready(|| Client::pair(&url, pin, code, "Android 通路验收"), 8)?;
    ensure!(
        Client::pair(&url, pin, code, "reuse").is_err(),
        "one-time code was accepted twice"
    );
    ensure!(
        phone.get("/v1/admin/status").is_err(),
        "remote admin access"
    );
    local.post(
        "/v1/admin/import",
        json!({"path":source,"autoTag":true,"autoVector":false}),
    )?;
    let job = ready(
        || {
            let jobs = local.get("/v1/admin/tasks")?;
            let item = &jobs["items"][0];
            ensure!(
                matches!(
                    item["state"].as_str(),
                    Some("completed" | "partial" | "failed" | "cancelled")
                ),
                "import still running"
            );
            Ok(item.clone())
        },
        120,
    )?;
    ensure!(
        job["state"] == "completed"
            && job["total"] == 1
            && job["imported"] == 1
            && job["thumbs"] == 1,
        "图片导入失败 {}",
        job["error"]
    );
    ready(
        || {
            let tag_state = local.get("/v1/admin/tagging")?;
            ensure!(
                tag_state["totals"]["tagged"] == 1
                    && tag_state["totals"]["pending"] == 0
                    && tag_state["state"] == "idle",
                "CL tagging still running"
            );
            Ok(())
        },
        240,
    )?;
    let page = phone.get("/v1/photos")?;
    let photo = &page["items"][0];
    let id = photo["id"].as_str().context("photo id")?;
    let item_path = format!("/v1/photos/{id}");
    let image = phone.bytes(&format!("{item_path}/original"))?;
    ensure!(image == fs::read(sample)?, "original byte mismatch");
    let thumb = phone.bytes(&format!("{item_path}/thumb"))?;
    ensure!(
        thumb.get(8..12) == Some(b"WEBP"),
        "invalid WebP pack record"
    );

    // Self-heal missing packs on direct /thumb fetch and on rescan without re-tagging.
    fs::remove_dir_all(data.join("packs"))?;
    let repaired = phone.bytes(&format!("{item_path}/thumb"))?;
    ensure!(
        repaired.get(8..12) == Some(b"WEBP")
            && data.join("packs/thumb-000001.pack").is_file(),
        "missing pack did not self-heal on /thumb into monotonic pack"
    );
    fs::remove_dir_all(data.join("packs"))?;
    local.post("/v1/admin/rescan", json!({"all": true}))?;
    let rescan_heal = ready(
        || {
            let jobs = local.get("/v1/admin/tasks")?;
            let item = &jobs["items"][0];
            ensure!(item["state"] == "completed", "rescan heal still running");
            Ok(item.clone())
        },
        60,
    )?;
    ensure!(
        rescan_heal["thumbs"] == 1
            && local.get("/v1/admin/tagging")?["totals"]["pending"] == 0
            && local.bytes(&format!("{item_path}/thumb"))?.get(8..12) == Some(b"WEBP"),
        "rescan did not rebuild missing thumb without re-tagging: {rescan_heal}"
    );
    let page = phone.get("/v1/photos")?;
    let photo = &page["items"][0];
    let thumb = phone.bytes(&format!("{item_path}/thumb"))?;
    let detail = phone.get(&item_path)?;
    let directory = phone.get("/v1/folders")?;
    let folders = directory["items"].as_array().context("folders")?;
    let root_folder = folders
        .iter()
        .find(|f| f["parentId"].is_null())
        .context("root folder")?;
    ensure!(
        folders
            .iter()
            .any(|f| f["id"] == photo["folderId"] && f["parentId"] == root_folder["id"])
            && root_folder["count"] == 1
            && root_folder["coverId"] == photo["id"]
            && root_folder["thumbnailVersion"] == photo["thumbnailVersion"],
        "folder hierarchy or cover mismatch"
    );
    let cached = phone.clone().with_offline_cache(&work.join("private"));
    cached.get("/v1/photos")?;
    cached.bytes(&format!("{item_path}/thumb"))?;
    local.post("/v1/admin/settings", json!({"sharing":false}))?;
    ensure!(
        cached.get("/v1/revision").is_err() && cached.is_offline(),
        "offline host unnoticed"
    );
    ensure!(
        cached.get("/v1/photos")? == page && cached.bytes(&format!("{item_path}/thumb"))? == thumb,
        "read-only cached photos unavailable"
    );
    ensure!(
        cached.post("/v1/actions", json!({})).is_err(),
        "offline mutation allowed"
    );
    local.post("/v1/admin/settings", json!({"sharing":true}))?;
    ready(|| cached.get("/v1/revision"), 5)?;
    ensure!(!cached.is_offline(), "did not reconnect");
    let tags = detail["tags"].as_array().context("missing tag array")?;
    ensure!(tags.len() >= 2, "CL expected multiple tags");
    let versions = |v: &Value| json!({(id):v["version"]});
    let favorite =
        json!({"action":"favorite","ids":[id],"value":true,"versions":versions(&detail)});
    let key = Uuid::new_v4().to_string();
    let write = phone.post_with_key("/v1/actions", &key, &favorite)?;
    ensure!(
        write["items"][0]["ok"] == true
            && phone.post_with_key("/v1/actions", &key, &favorite)? == write,
        "replay mismatch"
    );
    ensure!(
        local.get(&item_path)?["favorite"] == true,
        "desktop did not receive favorite"
    );
    let mut url = reqwest::Url::parse("http://127.0.0.1/v1/photos")?;
    let two = tags
        .iter()
        .take(2)
        .map(|v| v["id"].as_str().unwrap_or(""))
        .collect::<Vec<_>>()
        .join(",");
    url.query_pairs_mut()
        .append_pair("folder", photo["folderId"].as_str().context("folder ID")?)
        .append_pair("include", &two)
        .append_pair("sort", "fit");
    let matched = phone.get(&format!("/v1/photos?{}", url.query().unwrap()))?;
    ensure!(
        matched["items"][0]["id"] == id,
        "folder and two-tag intersection mismatch"
    );
    let covers = phone.get(&format!(
        "/v1/tags?folder={}",
        photo["folderId"].as_str().unwrap()
    ))?;
    ensure!(
        covers["categories"]
            .as_array()
            .context("categories")?
            .iter()
            .any(|c| c["coverId"] == id && c["count"] == 1),
        "scope cover mismatch"
    );
    for (actor, peer, action, trashed) in [
        (&phone, &local, "trash", true),
        (&local, &phone, "restore", false),
    ] {
        let current = actor.get(&item_path)?;
        let reply = actor.post(
            "/v1/actions",
            json!({"action":action,"ids":[id],"versions":versions(&current)}),
        )?;
        ensure!(
            reply["items"][0]["ok"] == true && peer.get(&item_path)?["trashed"] == trashed,
            "cross-device recycle/restore mismatch"
        );
        let active = peer.get("/v1/photos")?;
        ensure!(
            active["items"].as_array().context("items")?.is_empty() == trashed,
            "visibility mismatch"
        );
    }
    let detail_after = local.get(&item_path)?;
    local.post(
        "/v1/actions",
        json!({"action":"tag_add","ids":[id],"tag":"red_square","versions":versions(&detail_after)}),
    )?;
    let tasks_state = local.get("/v1/admin/tasks")?;
    let src_id = tasks_state["sources"][0]["id"]
        .as_str()
        .context("source ID")?
        .to_owned();
    local.post(
        "/v1/admin/sources/update",
        json!({"sourceId": &src_id, "label": "样图集"}),
    )?;
    let renamed_folders = local.get("/v1/folders")?;
    ensure!(
        renamed_folders["items"]
            .as_array()
            .context("renamed folders")?
            .iter()
            .any(|f| f["parentId"].is_null() && f["label"] == "样图集"),
        "source rename mismatch"
    );

    local.post("/v1/admin/sources/remove", json!({"sourceId": &src_id}))?;
    ensure!(
        local.get("/v1/photos")?["items"]
            .as_array()
            .context("photos after remove")?
            .is_empty(),
        "removed source still visible"
    );
    ensure!(
        local.get("/v1/admin/status")?["archivedCount"] == 1,
        "expected archivedCount == 1"
    );

    // Tier-1 wake-up: same path re-import.
    local.post(
        "/v1/admin/import",
        json!({"path": &source, "autoTag": true}),
    )?;
    let tier1 = ready(
        || {
            let jobs = local.get("/v1/admin/tasks")?;
            let item = &jobs["items"][0];
            ensure!(item["state"] == "completed", "tier1 still running");
            Ok(item.clone())
        },
        60,
    )?;
    ensure!(
        tier1["restored"] == 1 && tier1["imported"] == 0 && tier1["thumbs"] == 0,
        "tier1 wake-up expected restored=1, imported=0, thumbs=0: {tier1}"
    );
    let woke1 = local.get(&item_path)?;
    ensure!(
        woke1["favorite"] == true
            && woke1["tags"]
                .as_array()
                .is_some_and(|arr| arr.iter().any(|t| t["id"] == "red_square" && t["source"] == "manual")),
        "tier1 did not preserve favorite and manual tag"
    );

    // Tier-2 wake-up: moved folder (SHA-256 content match).
    local.post("/v1/admin/sources/remove", json!({"sourceId": &src_id}))?;
    let moved = work.join("moved-input");
    fs::rename(&source, &moved)?;
    local.post("/v1/admin/import", json!({"path": &moved, "autoTag": true}))?;
    let tier2 = ready(
        || {
            let jobs = local.get("/v1/admin/tasks")?;
            let item = &jobs["items"][0];
            ensure!(item["state"] == "completed", "tier2 still running");
            Ok(item.clone())
        },
        60,
    )?;
    ensure!(
        tier2["restored"] == 1 && tier2["imported"] == 0 && tier2["thumbs"] == 0,
        "tier2 wake-up expected restored=1, imported=0, thumbs=0: {tier2}"
    );
    let woke2 = local.get(&item_path)?;
    ensure!(
        woke2["favorite"] == true
            && woke2["tags"]
                .as_array()
                .is_some_and(|arr| arr.iter().any(|t| t["id"] == "red_square" && t["source"] == "manual")),
        "tier2 did not preserve id, favorite, or manual tag"
    );

    local.post("/v1/admin/tagging/pause", json!({}))?;
    local.post("/v1/admin/tagging/retag", json!({"confirmed": true}))?;
    ready(
        || {
            let tag_state = local.get("/v1/admin/tagging")?;
            ensure!(
                tag_state["totals"]["tagged"] == 1
                    && tag_state["totals"]["pending"] == 0
                    && tag_state["state"] == "idle",
                "retag still running"
            );
            Ok(())
        },
        120,
    )?;
    ensure!(
        local.get(&item_path)?["tags"]
            .as_array()
            .is_some_and(|arr| arr.iter().any(|t| t["id"] == "red_square" && t["source"] == "manual")),
        "retag overwrote manual tag"
    );
    let moved_src = local.get("/v1/admin/tasks")?["sources"][0]["id"]
        .as_str()
        .context("moved source ID")?
        .to_owned();
    local.post("/v1/admin/sources/remove", json!({"sourceId": &moved_src}))?;
    let purged = local.post("/v1/admin/archived/purge", json!({"confirmed": true}))?;
    ensure!(
        purged["purged"] == 1 && local.get("/v1/admin/status")?["archivedCount"] == 0,
        "archive purge mismatch"
    );

    // Multi-photo reverse-order pack-deletion collision regression: deleting packs/ and loading
    // newest-first must never collide with older stale offsets or mix thumbnails across photos.
    let mut sample_pool = fs::read_dir(root.join("imTage-sample"))?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|p| {
            p.is_file()
                && p.extension().and_then(|e| e.to_str()).is_some_and(|e| {
                    matches!(e.to_ascii_lowercase().as_str(), "jpg" | "jpeg" | "png")
                })
        })
        .collect::<Vec<_>>();
    sample_pool.sort_by(|a, b| a.file_name().cmp(&b.file_name()));
    ensure!(sample_pool.len() >= 3, "multi-photo regression needs >= 3 sample images");
    let multi_source = work.join("multi-pack");
    fs::create_dir_all(&multi_source)?;
    for i in 0..3 {
        let src = &sample_pool[i * (sample_pool.len() / 4).max(1)];
        let ext = src.extension().and_then(|e| e.to_str()).unwrap_or("jpg");
        fs::copy(src, multi_source.join(format!("m{i}.{ext}")))?;
    }
    local.post("/v1/admin/import", json!({"path": &multi_source, "autoTag": false}))?;
    let multi_job = ready(
        || {
            let jobs = local.get("/v1/admin/tasks")?;
            let item = &jobs["items"][0];
            ensure!(item["state"] == "completed", "multi-pack import still running");
            Ok(item.clone())
        },
        60,
    )?;
    ensure!(multi_job["imported"] == 3, "multi-pack import mismatch: {multi_job}");
    let multi_page = local.get("/v1/photos")?;
    let multi_items = multi_page["items"].as_array().context("multi items")?;
    ensure!(multi_items.len() == 3, "expected 3 photos after archive purge");
    let mut ids = Vec::with_capacity(3);
    let mut orig_thumbs = Vec::with_capacity(3);
    for item in multi_items {
        let pid = item["id"].as_str().context("multi photo id")?.to_owned();
        let bytes = local.bytes(&format!("/v1/photos/{pid}/thumb"))?;
        ensure!(bytes.get(8..12) == Some(b"WEBP"), "original multi thumb invalid");
        ids.push(pid);
        orig_thumbs.push(bytes);
    }
    ensure!(
        orig_thumbs[0] != orig_thumbs[1]
            && orig_thumbs[1] != orig_thumbs[2]
            && orig_thumbs[0] != orig_thumbs[2],
        "expected distinct sample thumbnails"
    );
    fs::remove_dir_all(data.join("packs"))?;
    for i in (0..3).rev() {
        let rebuilt = local.bytes(&format!("/v1/photos/{}/thumb", ids[i]))?;
        ensure!(rebuilt.get(8..12) == Some(b"WEBP"), "rebuilt thumb {i} invalid");
        ensure!(rebuilt == orig_thumbs[i], "thumbnail mismatch/mix-up at index {i}");
    }

    let status = local.get("/v1/admin/status")?;
    let device = status["devices"][0]["id"].as_str().context("device ID")?;
    local.post(
        "/v1/admin/revoke",
        json!({"id":device,"deviceId":device,"confirmed":true}),
    )?;
    ensure!(
        phone.get("/v1/photos").is_err(),
        "revoked client still authorized"
    );
    local.post("/v1/admin/settings", json!({"sharing":false}))?;
    local.post("/v1/admin/shutdown", json!({}))?;
    ready(
        || {
            if child.0.try_wait()?.is_some() {
                Ok(())
            } else {
                bail!("still stopping")
            }
        },
        5,
    )?;
    println!("通过 · 一次性配对、证书固定、设备撤销、原图一致、WebP、{} 枚可见 CL 标签、分层文件夹与交集封面、收藏幂等、双端回收恢复、离线读取与重连", tags.len());
    Ok(())
}
