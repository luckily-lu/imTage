//! Page journal. No credentials, media handles, URLs or absolute paths in it.
use super::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

#[derive(Clone, Serialize, Deserialize)]
struct Job {
    meta: Value,
    state: String,
    error: String,
    existing: Option<String>,
    #[serde(default)]
    work_id: Option<i64>,
    #[serde(skip)]
    key: String,
    #[serde(skip)]
    sequence: u64,
}
#[derive(Default)]
pub(crate) struct Queue {
    path: PathBuf,
    jobs: BTreeMap<String, Job>,
    active: HashMap<String, watch::Sender<bool>>,
}
fn coordinate(v: &Value) -> Result<String> {
    let s = site(v)?;
    let id = field(v, "remote");
    let p = number(&v["page"]);
    ensure!(
        id.len() <= 20
            && !id.is_empty()
            && id.bytes().all(|b| b.is_ascii_digit())
            && (0..5000).contains(&p),
        "无效任务"
    );
    Ok(format!("{s}_{id}_p{p}"))
}
fn busy(state: &str) -> bool {
    matches!(state, "waiting" | "downloading" | "verifying" | "importing")
}

// Site payloads can contain native tag objects or plain strings (e.g. a
// locally saved online favorite). The host imports these IDs as manual rules.
fn site_tags(row: &Value) -> (Vec<&str>, Vec<&str>) {
    row["tags"]
        .as_array()
        .filter(|tags| !tags.is_empty())
        .or_else(|| row["siteTags"].as_array())
        .into_iter()
        .flatten()
        .filter_map(|tag| {
            let id = field(tag, "id").trim();
            let raw = tag.as_str().unwrap_or_else(|| field(tag, "raw")).trim();
            let raw = if raw.is_empty() { id } else { raw };
            (!raw.is_empty()).then_some((raw, if id.is_empty() { raw } else { id }))
        })
        .unzip()
}

/// Conservatively identifies permanently unfetchable download failures (404/deleted/forbidden/
/// missing original/oversized/unsupported animated) vs transient network/timeout errors that
/// should remain available for retry.
pub(crate) fn is_unfetchable_error(err: &str) -> bool {
    let raw = err.trim();
    if raw.is_empty() {
        return false;
    }
    let low = raw.to_ascii_lowercase();
    // Explicitly preserve transient / retryable network & server errors.
    for transient in [
        "timeout",
        "timed out",
        "超时",
        "connection",
        "reset",
        "dns",
        "429",
        "500",
        "502",
        "503",
        "504",
        "速率",
        "冷却",
        "请重试",
        "暂存文件发生变化",
        "写入下载暂存区失败",
        "磁盘",
        "空间",
    ] {
        if low.contains(transient) || raw.contains(transient) {
            return false;
        }
    }
    for perm in [
        "404",
        "403",
        "410",
        "451",
        "400",
        "422",
        "不存在",
        "已下架",
        "已删除",
        "已过滤",
        "不可用",
        "不可见",
        "缺少原图",
        "无法获取",
        "获取失败",
        "页码超出",
        "超过 128 mib",
        "动态作品",
        "原图来源不匹配",
        "无效任务",
        "无效的页序",
        "无权",
        "deleted",
        "not found",
        "gone",
        "forbidden",
        "unavailable",
        "removed",
        "private",
    ] {
        if low.contains(perm) || raw.contains(perm) {
            return true;
        }
    }
    false
}

fn remove_stage_files(root: &Path, key: &str) {
    if root.as_os_str().is_empty() {
        return;
    }
    for ext in ["ready", "range", "part"] {
        let _ = fs::remove_file(root.join(".imtage").join(format!("{key}.{ext}")));
    }
}
impl Queue {
    pub fn read(root: &Path) -> Result<Self> {
        if root.as_os_str().is_empty() {
            return Ok(Self::default());
        }
        let path = root.join(".imtage").join("queue.json");
        let mut q = Self {
            path,
            ..Default::default()
        };
        if q.path.try_exists()? {
            let value: Value = serde_json::from_slice(&fs::read(&q.path)?)?;
            ensure!(value["schema"] == 1, "队列版本不支持");
            q.jobs = serde_json::from_value(value["tasks"].clone())?;
            for (id, j) in q.jobs.iter_mut() {
                ensure!(*id == coordinate(&j.meta)?, "损坏的下载记录");
                if busy(&j.state) {
                    j.state = "paused".into();
                }
            }
        }
        Ok(q)
    }
    pub fn finished(&self) -> bool {
        self.jobs
            .values()
            .all(|j| j.state == "done" || j.state == "skipped")
    }
    fn persist(&self) -> Result<()> {
        if self.path.as_os_str().is_empty() {
            return Ok(());
        }
        if !self.jobs.is_empty() || self.path.try_exists()? {
            config::atomic(
                &self.path,
                &serde_json::to_vec(&json!({"schema":1,"tasks":self.jobs}))?,
            )?;
        }
        Ok(())
    }
    fn pause(&mut self, id: &str) {
        if let Some(job) = self.jobs.get_mut(id)
            && busy(&job.state)
        {
            if let Some(cancel) = self.active.remove(id) {
                cancel.send_replace(true);
            }
            job.sequence = job.sequence.wrapping_add(1);
            job.state = "paused".into();
        }
    }
    fn skip(&mut self, root: &Path, id: &str) {
        if let Some(job) = self.jobs.get_mut(id)
            && !matches!(job.state.as_str(), "done" | "skipped")
        {
            if let Some(cancel) = self.active.remove(id) {
                cancel.send_replace(true);
            }
            job.sequence = job.sequence.wrapping_add(1);
            job.state = "skipped".into();
            job.error.clear();
            remove_stage_files(root, id);
        }
    }
}
impl Engine {
    pub(crate) fn active_download_count(&self) -> usize {
        self.queue
            .lock()
            .unwrap()
            .jobs
            .values()
            .filter(|j| busy(&j.state))
            .count()
    }
    pub(crate) fn has_queued_work(&self, s: &str, remote: &str) -> bool {
        self.queue.lock().unwrap().jobs.values().any(|j| {
            j.meta["site"] == s
                && j.meta["remote"] == remote
                && !matches!(j.state.as_str(), "done" | "skipped")
        })
    }
    pub fn pause(&self) -> Result<()> {
        self.cancel();
        let mut q = self.queue.lock().unwrap();
        for id in q.jobs.keys().cloned().collect::<Vec<_>>() {
            q.pause(&id)
        }
        q.persist()
    }
    pub async fn jobs(self: &Arc<Self>, op: &str, data: &Value) -> Result<Value> {
        let root = self.settings().root;
        let mut launch = vec![];
        if op == "downloads/submit" {
            create_root(&root)?;
        }
        let mut extra_reply: Option<Value> = None;
        {
            let mut q = self.queue.lock().unwrap();
            match op {
                "downloads/list" => {
                    return Ok(json!({"tasks":q.jobs.iter().rev().map(|(id,j)|json!({
                "id":id,"state":j.state,"page":j.meta["page"],"title":j.meta["title"],"total":j.meta["total"],
                "remote":j.meta["remote"],"site":j.meta["site"],"selected":j.meta["selected"],"error":j.error,
                "unfetchable":j.state == "failed" && is_unfetchable_error(&j.error),
                "existing":j.existing,"workId":j.work_id,"heart":j.meta["heart"]==true})).collect::<Vec<_>>()}));
                }
                "downloads/clear" => {
                    q.jobs.retain(|_, j| !matches!(j.state.as_str(), "done" | "skipped"));
                }
                "downloads/clear-issues" => {
                    let mut duplicates = 0usize;
                    let mut unfetchable = 0usize;
                    let mut kept_retryable = 0usize;
                    let mut drop_ids: Vec<String> = Vec::new();
                    for (id, j) in &q.jobs {
                        if j.state == "duplicate" {
                            duplicates += 1;
                            drop_ids.push(id.clone());
                        } else if j.state == "failed" {
                            if is_unfetchable_error(&j.error) {
                                unfetchable += 1;
                                drop_ids.push(id.clone());
                            } else {
                                kept_retryable += 1;
                            }
                        }
                    }
                    for id in &drop_ids {
                        q.jobs.remove(id);
                        remove_stage_files(&root, id);
                    }
                    extra_reply = Some(json!({
                        "ok": true,
                        "cleared": drop_ids.len(),
                        "duplicates": duplicates,
                        "unfetchable": unfetchable,
                        "keptRetryable": kept_retryable,
                    }));
                }
                "downloads/retry-failed" => {
                    let ids: Vec<String> = q
                        .jobs
                        .iter()
                        .filter(|(_, j)| j.state == "failed")
                        .map(|(k, _)| k.clone())
                        .collect();
                    let retried = ids.len();
                    for k in ids {
                        if let Some(j) = q.jobs.get_mut(&k) {
                            j.state = "waiting".into();
                            j.error.clear();
                            launch.push(k);
                        }
                    }
                    extra_reply = Some(json!({ "ok": true, "retried": retried }));
                }
                "downloads/heart" => {
                    let site = site(data)?;
                    for j in q
                        .jobs
                        .values_mut()
                        .filter(|j| j.meta["site"] == site && j.meta["remote"] == data["remote"])
                    {
                        j.meta["heart"] = json!(data["value"] == true);
                    }
                }
                "downloads/submit" => {
                    let row = &data["work"];
                    ensure!(row["animated"] != true, "动态作品暂时只支持封面浏览");
                    let items = data["pages"].as_array().context("请选择下载页")?;
                    let total = number(&row["total"]);
                    ensure!(
                        !items.is_empty() && items.len() <= 5000 && (1..=5000).contains(&total),
                        "无效的页序"
                    );
                    let (tags, tag_ids) = site_tags(row);
                    let tag_refs: Vec<Value> = row["tags"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|tag| {
                            let raw = tag.as_str().unwrap_or_else(|| field(tag, "raw")).trim();
                            if raw.is_empty() {
                                return None;
                            }
                            let cid = field(tag, "cid").trim();
                            Some(json!({
                                "raw": raw,
                                "cid": cid,
                                "site": field(row, "site"),
                            }))
                        })
                        .collect();
                    let catalog_ver = self.catalog.base_revision();
                    let mut pending = vec![];
                    for n in items {
                        let page = n.as_u64().context("页码无效")?;
                        ensure!(page < total as u64, "页码超出作品范围");
                        let key = field(&row["pages"][page as usize], "original");
                        let cache = self.cache.lock().unwrap();
                        let spec = cache.handles.get(key).context("缺少原图，请重新打开作品")?;
                        ensure!(spec.site == site(row)? && spec.original, "原图来源不匹配");
                        drop(cache);
                        let meta = json!({"site":site(row)?,"remote":row["remote"],"page":page,"total":total,
                      "title":field(row,"title"),"author":field(row,"author"),"heart":data["heart"]==true,
                      "selected":data["selected"]==true,"redownload":data["redownload"]==true,
                      "rating":field(row,"rating"),"gore":row["gore"]==true,"ai":row["ai"]==true,
                      "siteTags":tags,"siteTagIds":tag_ids,"tagRefs":tag_refs,"catalogVersion":catalog_ver});
                        let id = coordinate(&meta)?;
                        pending.push((id, meta, key.to_owned()));
                    }
                    for (id, mut meta, key) in pending {
                        if let Some(prev) = q.jobs.get(&id)
                            && prev.meta["sha"].is_string()
                            && prev.state != "done"
                        {
                            meta["sha"] = prev.meta["sha"].clone();
                        }
                        if let Some(prev) = q.jobs.get_mut(&id)
                            && busy(&prev.state)
                        {
                            if data["heart"] == true {
                                prev.meta["heart"] = json!(true);
                            }
                            continue;
                        }
                        q.jobs.insert(
                            id.clone(),
                            Job {
                                meta,
                                state: "waiting".into(),
                                key,
                                sequence: 0,
                                error: String::new(),
                                existing: None,
                                work_id: None,
                            },
                        );
                        launch.push(id);
                    }
                    if data["autoSync"] != true {
                        let kind = if data["heart"] == true { "heart" } else { "save" };
                        self.record_work_taste(row, kind);
                    }
                }
                "downloads/pause"
                | "downloads/resume"
                | "downloads/retry"
                | "downloads/force"
                | "downloads/skip"
                | "downloads/redownload" => {
                    let target = field(data, "id");
                    let ids: Vec<String> = q
                        .jobs
                        .keys()
                        .filter(|k| target.is_empty() || *k == target)
                        .cloned()
                        .collect();
                    for k in ids {
                        if op == "downloads/pause" {
                            q.pause(&k);
                            continue;
                        }
                        if op == "downloads/skip" {
                            if !target.is_empty() {
                                q.skip(&root, &k);
                            }
                            continue;
                        }
                        let j = q.jobs.get_mut(&k).unwrap();
                        if busy(&j.state) || matches!(j.state.as_str(), "done" | "skipped") {
                            continue;
                        }
                        if op == "downloads/resume" && target.is_empty() && j.state != "paused" {
                            continue;
                        }
                        if j.state == "duplicate" {
                            if op != "downloads/force" || target.is_empty() {
                                continue;
                            }
                            j.meta["force"] = json!(true);
                        }
                        if j.state == "trash" {
                            if op != "downloads/redownload" || target.is_empty() {
                                continue;
                            }
                            j.meta["redownload"] = json!(true);
                        }
                        j.state = "waiting".into();
                        j.error.clear();
                        launch.push(k);
                    }
                }
                _ => bail!("未知下载操作"),
            }
            if let Err(e) = q.persist() {
                for id in &launch {
                    q.pause(id);
                }
                return Err(e);
            }
            for id in launch {
                let engine = self.clone();
                let (tx, mut rx) = watch::channel(false);
                let job = q.jobs.get_mut(&id).unwrap();
                job.sequence = rand::random();
                let seq = job.sequence;
                q.active.insert(id.clone(), tx);
                tokio::spawn(async move {
                    let result = tokio::select! {
                        _=rx.changed()=>return,
                        r=engine.transfer(&id,seq)=>r
                    };
                    let mut q = engine.queue.lock().unwrap();
                    if let Some(job) = q.jobs.get_mut(&id)
                        && job.sequence == seq
                    {
                        match result {
                            Ok(v) => {
                                job.state = field(&v, "state").into();
                                job.existing = v["id"].as_str().map(str::to_owned);
                                job.work_id = v["workId"].as_i64();
                            }
                            Err(e) => {
                                job.state = "failed".into();
                                job.error = format!("{e:#}");
                            }
                        }
                        q.active.remove(&id);
                        if let Err(e) = q.persist() {
                            eprintln!("无法保存下载队列 {e}");
                        }
                    }
                });
            }
        }
        Ok(extra_reply.unwrap_or_else(|| json!({"ok":true})))
    }
    fn state(&self, k: &str, seq: u64, state: &str, sha: Option<String>) -> Result<Job> {
        let mut q = self.queue.lock().unwrap();
        let j = q.jobs.get_mut(k).context("任务已移除")?;
        ensure!(j.sequence == seq, "下载已暂停");
        j.state = state.into();
        if let Some(sha) = sha {
            j.meta["sha"] = json!(sha);
        }
        let snapshot = j.clone();
        q.persist()?;
        Ok(snapshot)
    }
    async fn transfer(self: &Arc<Self>, id: &str, seq: u64) -> Result<Value> {
        let _permit = self.workers.acquire().await?;
        let job = self.state(id, seq, "downloading", None)?;
        let root = self.settings().root;
        create_root(&root)?;
        let stage = root.join(".imtage").join(format!("{id}.ready"));
        let sha = if stage.try_exists()? {
            ensure!(
                !stage.symlink_metadata()?.file_type().is_symlink()
                    && stage.metadata()?.len() <= 128 << 20,
                "暂存文件异常"
            );
            let actual = hex::encode(Sha256::digest(fs::read(&stage)?));
            ensure!(job.meta["sha"] == actual, "暂存文件发生变化，保留现场");
            actual
        } else {
            let key = if self.cache.lock().unwrap().handles.contains_key(&job.key) {
                job.key
            } else {
                let row = self.source(&job.meta, true).await?;
                ensure!(row["animated"] != true, "动态作品只支持预览");
                field(
                    &row["pages"][number(&job.meta["page"]) as usize],
                    "original",
                )
                .to_string()
            };
            let buf = self.bytes(&key, Some(&stage)).await?;
            self.state(id, seq, "verifying", None)?;
            let sha = tokio::task::spawn_blocking({
                let b = buf.clone();
                move || hex::encode(Sha256::digest(b.as_slice()))
            })
            .await?;
            self.state(id, seq, "verifying", Some(sha.clone()))?;
            let part = stage.with_extension("part");
            if part.try_exists()?
                && part.metadata()?.len() == buf.len() as u64
                && hex::encode(Sha256::digest(fs::read(&part)?)) == sha
            {
                fs::hard_link(&part, &stage)?;
            } else {
                config::atomic(&stage, &buf)?;
            }
            let _ = fs::remove_file(&part);
            let _ = fs::remove_file(stage.with_extension("range"));
            sha
        };
        let mut meta = self.state(id, seq, "importing", Some(sha))?.meta;
        meta["root"] = json!(root);
        let sink = self.sink.clone();
        tokio::task::spawn_blocking(move || sink(meta)).await?
    }
}

// Resume only if the origin supplied a strong validator. A 200 always starts
// over, and a 206 must match both the validator and the exact byte range.
pub(super) struct PartialFile {
    path: PathBuf,
    validator: PathBuf,
    offset: u64,
    etag: String,
}
impl PartialFile {
    pub(super) fn open(stage: &Path) -> Result<Self> {
        let path = stage.with_extension("part");
        let validator = stage.with_extension("range");
        let mut etag = String::new();
        let mut offset = 0;
        if path.try_exists()? {
            let m = path.symlink_metadata()?;
            ensure!(
                m.is_file() && !m.file_type().is_symlink() && m.len() <= 128 << 20,
                "暂存区异常"
            );
            if validator.try_exists()?
                && validator.symlink_metadata()?.is_file()
                && validator.metadata()?.len() <= 256
            {
                let tag = fs::read_to_string(&validator)?;
                if valid_tag(&tag) {
                    etag = tag;
                    offset = m.len();
                }
            }
        }
        Ok(Self {
            path,
            validator,
            offset,
            etag,
        })
    }
    pub(super) fn request(&self, r: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        let r = r.header("Accept-Encoding", "identity");
        if self.offset == 0 {
            r
        } else {
            r.header("Range", format!("bytes={}-", self.offset))
                .header("If-Range", &self.etag)
        }
    }
    pub(super) async fn read(self, mut r: reqwest::Response, max: usize) -> Result<Vec<u8>> {
        use std::io::Write;
        let header = |k: &str| {
            r.headers()
                .get(k)
                .and_then(|h| h.to_str().ok())
                .unwrap_or("")
                .to_owned()
        };
        let tag = header("etag");
        let resume = r.status().as_u16() == 206;
        let mut size = if resume { self.offset } else { 0 };
        if r.status().as_u16() == 416 {
            let _ = fs::remove_file(&self.validator);
            bail!("服务器已更新文件，请重试");
        }
        ensure!(
            matches!(r.status().as_u16(), 200 | 206),
            "原图返回 HTTP {}",
            r.status().as_u16()
        );
        let expected = r.content_length().unwrap_or(0);
        ensure!(expected <= max as u64 - size, "原图超过 128 MiB");
        if resume {
            let range = header("content-range");
            let valid = self.offset > 0
                && self.etag == tag
                && expected > 0
                && range
                    == format!(
                        "bytes {}-{}/{}",
                        self.offset,
                        self.offset + expected - 1,
                        self.offset + expected
                    );
            if !valid {
                let _ = fs::remove_file(&self.validator);
                bail!("原图分段校验失败，请重试");
            }
        } else {
            for p in [&self.validator, &self.path] {
                if p.try_exists()? {
                    fs::remove_file(p)?;
                }
            }
        }
        let mut f = if resume {
            fs::OpenOptions::new().append(true).open(&self.path)?
        } else {
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&self.path)?
        };
        ensure!(f.metadata()?.len() == size, "暂存文件发生变化");
        if !resume && valid_tag(&tag) {
            config::atomic(&self.validator, tag.as_bytes())?;
        }
        let start = size;
        while let Some(chunk) = r.chunk().await.map_err(|e| e.without_url())? {
            size += chunk.len() as u64;
            ensure!(size <= max as u64, "原图超过 128 MiB");
            f.write_all(&chunk)
                .context("写入下载暂存区失败，请检查剩余空间")?;
        }
        f.sync_all()?;
        drop(f);
        ensure!(
            size > 0 && (expected == 0 || size == start + expected),
            "原图长度不完整"
        );
        if self.validator.try_exists()? {
            fs::remove_file(&self.validator)?;
        }
        let bytes = fs::read(self.path)?;
        ensure!(bytes.len() as u64 == size, "暂存文件长度改变");
        Ok(bytes)
    }
}
fn valid_tag(t: &str) -> bool {
    t.len() > 2
        && t.len() < 256
        && t.starts_with('"')
        && t.ends_with('"')
        && t[1..t.len() - 1]
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[test]
    fn download_preserves_site_tag_strings_and_ids() {
        let row = json!({"tags":[{"id":"long hair","raw":"long_hair"},"sky",{"raw":"flower"}]});
        assert_eq!(
            site_tags(&row),
            (vec!["long_hair", "sky", "flower"], vec!["long hair", "sky", "flower"])
        );
        let saved = json!({"tags":[],"siteTags":["sky"]});
        assert_eq!(site_tags(&saved), (vec!["sky"], vec!["sky"]));
    }

    #[test]
    fn validator_does_not_store_private_urls() {
        assert!(valid_tag("\"abced-12345\""));
        for bad in ["W/\"abc\"", "abc", "\"https://secret\"", "\"\n\"", "\"\""] {
            assert!(!valid_tag(bad));
        }
    }
    #[tokio::test]
    async fn range_requires_a_matching_strong_validator_and_complete_suffix() -> Result<()> {
        use std::io::{BufRead, BufReader, Write};
        use std::net::TcpListener;
        let base = std::env::temp_dir().join(format!("imtage-range-{:x}", rand::random::<u128>()));
        fs::create_dir(&base)?;
        let stage = base.join("test.ready");
        let part = stage.with_extension("part");
        let tag = stage.with_extension("range");
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()?;
        // The test server is local only. Production transport still requires HTTPS.
        for (code, etag, range, expected) in [
            ("206 Partial Content", "abc", "bytes 3-5/6", Some("abcdef")),
            ("206 Partial Content", "abc", "bytes 3-5/7", None),
            ("206 Partial Content", "xyz", "bytes 3-5/6", None),
            ("200 OK", "xyz", "", Some("def")),
            ("416 Range Not Satisfiable", "abc", "bytes */3", None),
        ] {
            fs::write(&part, b"abc")?;
            fs::write(&tag, br#""abc""#)?;
            let listener = TcpListener::bind(("127.0.0.1", 0))?;
            let addr = listener.local_addr()?;
            let worker = std::thread::spawn(move || -> Result<()> {
                let (mut socket, _) = listener.accept()?;
                socket.set_read_timeout(Some(Duration::from_secs(5)))?;
                let headers = BufReader::new(&socket)
                    .lines()
                    .map_while(|r| r.ok().filter(|s| !s.is_empty()))
                    .collect::<Vec<_>>()
                    .join("\n")
                    .to_lowercase();
                ensure!(
                    headers.contains("range: bytes=3-") && headers.contains("if-range: \"abc\""),
                    "range headers absent"
                );
                let extra = if range.is_empty() {
                    String::new()
                } else {
                    format!("Content-Range: {range}\r\n")
                };
                write!(
                    socket,
                    "HTTP/1.1 {code}\r\nConnection: close\r\nContent-Length: 3\r\nETag: \"{etag}\"\r\n{extra}\r\ndef"
                )?;
                Ok(())
            });
            let file = PartialFile::open(&stage)?;
            let response = file
                .request(client.get(format!("http://{addr}/test")))
                .send()
                .await?;
            worker.join().unwrap()?;
            let result = file.read(response, 6).await;
            if let Some(s) = expected {
                assert_eq!(result?, s.as_bytes());
            } else {
                assert!(result.is_err());
                assert_eq!(fs::read(&part)?, b"abc");
            }
            assert!(!tag.exists());
        }
        fs::remove_file(part)?;
        fs::remove_dir(base)?;
        Ok(())
    }

    #[tokio::test]
    async fn page_recovery() {
        let base = std::env::temp_dir().join(format!("imtage-{:x}", rand::random::<u128>()));
        let root = base.join("imTageOL");
        fs::create_dir(&base).unwrap();
        create_root(&root).unwrap();
        let settings = Settings {
            root: root.clone(),
            consent: true,
            ..Default::default()
        };
        let full = Arc::new(AtomicBool::new(true));
        let sink: Sink = Arc::new({
            let full = full.clone();
            let root = root.clone();
            move |v| {
                let staged = root
                    .join(".imtage")
                    .join(format!("{}.ready", coordinate(&v)?));
                ensure!(
                    hex::encode(Sha256::digest(fs::read(&staged)?)) == v["sha"],
                    "bad sha"
                );
                if v["page"] == 5 && full.swap(false, Ordering::SeqCst) {
                    return Err(std::io::Error::from_raw_os_error(112).into());
                }
                fs::remove_file(staged)?;
                Ok(json!({"state":"done","id":"1"}))
            }
        });
        let engine = Engine::open(base.clone(), settings.clone(), sink.clone()).unwrap();
        let mut pages = vec![];
        for page in 0..12 {
            let key = engine.handle(
                "pixiv",
                &format!("https://i.pximg.net/works/{page}.png?token=private"),
                true,
            );
            let mut bytes = Cursor::new(vec![]);
            image::DynamicImage::new_rgb8(2 + page, 2)
                .write_to(&mut bytes, image::ImageFormat::Png)
                .unwrap();
            let mut c = engine.cache.lock().unwrap();
            c.used += bytes.get_ref().len();
            c.data
                .push_back((key.as_str().unwrap().into(), Arc::new(bytes.into_inner())));
            pages.push(json!({"original":key}));
        }
        let task = json!({"work":{"pages":pages,"site":"pixiv","remote":"11","total":12,"tags":[]},"pages":(0..12).collect::<Vec<_>>()});
        let hold = engine.workers.acquire_many(2).await.unwrap();
        for _ in 0..2 {
            engine.jobs("downloads/submit", &task).await.unwrap();
        }
        assert_eq!(engine.queue.lock().unwrap().jobs.len(), 12);
        engine.pause().unwrap();
        assert!(
            engine
                .queue
                .lock()
                .unwrap()
                .jobs
                .values()
                .all(|j| j.state == "paused")
        );
        let path = root.join(".imtage/queue.json");
        assert!(!fs::read_to_string(path).unwrap().contains("private"));
        drop(hold);
        engine.jobs("downloads/resume", &json!({})).await.unwrap();
        for _ in 0..100 {
            if engine.queue.lock().unwrap().active.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(
            engine
                .queue
                .lock()
                .unwrap()
                .jobs
                .values()
                .filter(|j| j.state == "done")
                .count(),
            11
        );
        assert!(root.join(".imtage/pixiv_11_p5.ready").exists());
        drop(engine);
        let other = Engine::open(base.clone(), settings, sink).unwrap();
        assert_eq!(
            other.queue.lock().unwrap().jobs["pixiv_11_p5"].state,
            "failed"
        );
        other
            .jobs("downloads/retry", &json!({"id":"pixiv_11_p5"}))
            .await
            .unwrap();
        for _ in 0..100 {
            if other.queue.lock().unwrap().finished() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(other.queue.lock().unwrap().finished());
        // Only the unique fixture created here is removed.
        assert_eq!(
            base.canonicalize().unwrap().parent().unwrap(),
            std::env::temp_dir().canonicalize().unwrap()
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[tokio::test]
    async fn clear_issues_and_retry_failed_preserve_retryable_and_paused() {
        assert!(is_unfetchable_error("HTTP 404 Not Found"));
        assert!(is_unfetchable_error("作品已下架"));
        assert!(is_unfetchable_error("缺少原图，请重新打开作品"));
        assert!(is_unfetchable_error("原图超过 128 MiB"));
        assert!(!is_unfetchable_error("request timed out"));
        assert!(!is_unfetchable_error("HTTP 502 Bad Gateway"));
        assert!(!is_unfetchable_error("连接超时，请重试"));

        let base = std::env::temp_dir().join(format!("imtage-dl-batch-{:x}", rand::random::<u128>()));
        let root = base.join("imTageOL");
        fs::create_dir(&base).unwrap();
        create_root(&root).unwrap();
        let settings = Settings {
            root: root.clone(),
            consent: true,
            ..Default::default()
        };
        let engine = Engine::open(base.clone(), settings, Arc::new(|_| Ok(json!({"state":"done","id":"1"})))).unwrap();
        {
            let mut q = engine.queue.lock().unwrap();
            let mk = |p: u64, st: &str, err: &str| {
                let meta = json!({"site":"pixiv","remote":"99","page":p,"total":5,"title":"t","author":"a","heart":false,"selected":false,"redownload":false});
                (
                    coordinate(&meta).unwrap(),
                    Job {
                        meta,
                        state: st.into(),
                        error: err.into(),
                        existing: None,
                        work_id: None,
                        key: String::new(),
                        sequence: 0,
                    },
                )
            };
            for (k, v) in [
                mk(0, "done", ""),
                mk(1, "duplicate", ""),
                mk(2, "failed", "HTTP 404 作品不存在"),
                mk(3, "failed", "connection timed out"),
                mk(4, "paused", ""),
            ] {
                q.jobs.insert(k, v);
            }
        }
        let res = engine.jobs("downloads/clear-issues", &json!({})).await.unwrap();
        assert_eq!(res["cleared"], 2);
        assert_eq!(res["duplicates"], 1);
        assert_eq!(res["unfetchable"], 1);
        assert_eq!(res["keptRetryable"], 1);
        {
            let q = engine.queue.lock().unwrap();
            assert!(!q.jobs.contains_key("pixiv_99_p1"));
            assert!(!q.jobs.contains_key("pixiv_99_p2"));
            assert!(q.jobs.contains_key("pixiv_99_p0"));
            assert!(q.jobs.contains_key("pixiv_99_p3"));
            assert!(q.jobs.contains_key("pixiv_99_p4"));
        }
        let hold = engine.workers.acquire_many(2).await.unwrap();
        let r2 = engine.jobs("downloads/retry-failed", &json!({})).await.unwrap();
        assert_eq!(r2["retried"], 1);
        {
            let q = engine.queue.lock().unwrap();
            assert_eq!(q.jobs["pixiv_99_p3"].state, "waiting");
            assert_eq!(q.jobs["pixiv_99_p4"].state, "paused");
        }
        // downloads/skip must cancel active/waiting jobs and keep completed jobs untouched
        engine.jobs("downloads/skip", &json!({"id":"pixiv_99_p3"})).await.unwrap();
        engine.jobs("downloads/skip", &json!({"id":"pixiv_99_p0"})).await.unwrap();
        {
            let q = engine.queue.lock().unwrap();
            assert_eq!(q.jobs["pixiv_99_p3"].state, "skipped");
            assert!(!q.active.contains_key("pixiv_99_p3"));
            assert_eq!(q.jobs["pixiv_99_p0"].state, "done");
        }
        engine.pause().unwrap();
        drop(hold);
        fs::remove_dir_all(base).unwrap();
    }
}
