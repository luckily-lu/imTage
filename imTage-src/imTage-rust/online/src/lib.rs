#![allow(clippy::chunks_exact_to_as_chunks)]

//! The renderer only receives random media handles. Credentials, URLs and the
//! local library sink never cross the same-origin protocol boundary.
pub mod catalog;
mod completion;
pub mod config;
mod downloads;
pub mod filter;
mod login;
mod nosni;
pub use login::{LoginAsset, LoginHost};
pub mod pixiv_sync;
pub mod recommend;
mod sources;
use anyhow::{Context, Result, anyhow, bail, ensure};
use config::Settings;
use reqwest::{Client, Url};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, OnceLock, RwLock,
        atomic::{AtomicBool, AtomicU8, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::{Mutex as AsyncMutex, Semaphore, watch};

pub type Sink = Arc<dyn Fn(Value) -> Result<Value> + Send + Sync>;
pub type HostCall = Arc<dyn Fn(&str, &str, Option<Value>) -> Result<Value> + Send + Sync>;
#[cfg(test)]
pub(crate) type TestTransport =
    Arc<dyn Fn(&str, &Url) -> Result<Vec<u8>> + Send + Sync>;
fn field<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or("")
}
fn number(v: &Value) -> i64 {
    v.as_i64()
        .or_else(|| v.as_str()?.parse().ok())
        .unwrap_or_default()
}
fn site(v: &Value) -> Result<&str> {
    let s = field(v, "site");
    ensure!(
        matches!(s, "pixiv" | "danbooru" | "yandere" | "safebooru"),
        "图源不存在"
    );
    Ok(s)
}
pub fn create_root(root: &Path) -> Result<()> {
    ensure!(
        root.is_absolute()
            && root
                .file_name()
                .is_some_and(|n| n.eq_ignore_ascii_case("imTageOL")),
        "请选择下载父目录"
    );
    fs::create_dir_all(root)?;
    let root = root.canonicalize()?;
    for name in ["pixiv", "safebooru", "yandere", "danbooru", ".imtage"] {
        let p = root.join(name);
        fs::create_dir_all(&p)?;
        ensure!(p.canonicalize()? == p, "下载目录包含重定向");
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::*;
        let path: Vec<u16> = root
            .join(".imtage")
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect();
        unsafe {
            let attr = GetFileAttributesW(path.as_ptr());
            if attr != INVALID_FILE_ATTRIBUTES {
                SetFileAttributesW(path.as_ptr(), attr | FILE_ATTRIBUTE_HIDDEN);
            }
        }
    }
    Ok(())
}
fn client(s: &Settings) -> Result<Client> {
    let mut b = Client::builder()
        .user_agent(concat!(
            "imTage/",
            env!("CARGO_PKG_VERSION"),
            " (Windows; desktop gallery)"
        ))
        .redirect(reqwest::redirect::Policy::none())
        .https_only(true)
        .connect_timeout(Duration::from_secs(7))
        .timeout(Duration::from_secs(90));
    if matches!(s.route.as_str(), "direct" | "nosni") {
        b = b.no_proxy();
    }
    if s.route == "custom" {
        b = b.proxy(
            reqwest::Proxy::all(field(&config::accounts(s)?, "proxy"))
                .map_err(|_| anyhow!("代理地址无效"))?,
        );
    }
    Ok(b.build()?)
}

#[derive(Clone)]
struct Network {
    base: Client,
    direct: Option<Arc<nosni::DirectClients>>,
}

fn clients(s: &Settings) -> Result<Network> {
    let base = client(s)?;
    let direct = if s.route == "nosni" {
        Some(Arc::new(nosni::direct_clients()?))
    } else {
        None
    };
    Ok(Network { base, direct })
}

impl Network {
    fn warm(&mut self, settings: &Settings) {
        if let Some(direct) = self.direct.as_mut().and_then(Arc::get_mut) {
            direct.warm(settings);
        }
    }

    // Build once so headers, forms and download validators are identical on
    // every transport. Select using the final URL (including mirror rewrites).
    async fn send(&self, builder: reqwest::RequestBuilder) -> Result<reqwest::Response> {
        let request = builder.build().map_err(|e| e.without_url())?;
        let host = request.url().host_str().context("缺少主机名")?;
        if let Some(direct) = &self.direct
            && (nosni::supports_http3(host) || nosni::supports_nosni_http1(host))
        {
            return direct.send(request).await;
        }
        Ok(self.base.execute(request).await.map_err(|e| e.without_url())?)
    }
}

#[derive(Clone)]
struct Resource {
    url: Url,
    site: String,
    original: bool,
    motion: bool,
    cover: bool,
}
#[derive(Default)]
struct Cache {
    handles: HashMap<String, Resource>,
    reverse: HashMap<String, String>,
    order: VecDeque<String>,
    cursors: HashMap<String, Url>,
    cursor_order: VecDeque<String>,
    data: VecDeque<(String, Arc<Vec<u8>>)>,
    used: usize,
    locks: HashMap<String, Arc<AsyncMutex<()>>>,
    tags_cache: HashMap<String, (Arc<[Value]>, bool)>,
    danbooru_tag_counts: HashMap<String, i64>,
    danbooru_aliases: HashMap<String, String>,
    danbooru_related: HashMap<String, Vec<Value>>,
}
const CACHE_BUDGET: usize = 128 << 20;
const PIXIV_DEFAULT_CLIENT_ID: &str = "MOBrBDS8blbauoSck0ZfDbtuzpyT";
const PIXIV_DEFAULT_CLIENT_SECRET: &str = "lsACyCD94FhDUtGTXi3QzcFE2uU1hqtDaKeqrdwj";
const PIXIV_HASH_SECRET: &str = "28c1fdd170a5204386cb1313c7077b34f83e4aaf4aa829ce78c231e05b0bae2c";
const PIXIV_USER_AGENT: &str = "PixivAndroidApp/5.0.234 (Android 13; Pixel 7)";
const PIXIV_APP_OS: &str = "Android";
const PIXIV_APP_OS_VERSION: &str = "Android 13";
const PIXIV_APP_VERSION: &str = "5.0.234";
const PIXIV_WEB_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

fn pixiv_client_headers() -> (String, String) {
    let ts = time::OffsetDateTime::now_utc()
        .replace_nanosecond(0)
        .ok()
        .and_then(|t| t.format(&time::format_description::well_known::Rfc3339).ok())
        .unwrap_or_else(|| "2026-01-01T00:00:00Z".into());
    let hash = md5_hex(format!("{ts}{PIXIV_HASH_SECRET}").as_bytes());
    (ts, hash)
}

fn md5_hex(input: &[u8]) -> String {
    const S: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5,
        9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10,
        15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    const K: [u32; 64] = [
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613,
        0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193,
        0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d,
        0x02441453, 0xd8a1e681, 0xe7d3fbc8, 0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
        0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122,
        0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa,
        0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665, 0xf4292244,
        0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
        0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb,
        0xeb86d391,
    ];
    let mut msg = input.to_vec();
    let bit_len = (input.len() as u64).wrapping_mul(8);
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_le_bytes());
    let (mut a0, mut b0, mut c0, mut d0) =
        (0x67452301u32, 0xefcdab89u32, 0x98badcfeu32, 0x10325476u32);
    for chunk in msg.chunks_exact(64) {
        let mut m = [0u32; 16];
        for (i, w) in m.iter_mut().enumerate() {
            *w = u32::from_le_bytes(chunk[i * 4..i * 4 + 4].try_into().unwrap());
        }
        let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
        for i in 0..64 {
            let (f, g) = match i {
                0..=15 => ((b & c) | (!b & d), i),
                16..=31 => ((d & b) | (!d & c), (5 * i + 1) % 16),
                32..=47 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | !d), (7 * i) % 16),
            };
            let next_a = d;
            d = c;
            c = b;
            b = b.wrapping_add(
                a.wrapping_add(f)
                    .wrapping_add(K[i])
                    .wrapping_add(m[g])
                    .rotate_left(S[i]),
            );
            a = next_a;
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }
    let mut out = [0u8; 16];
    out[0..4].copy_from_slice(&a0.to_le_bytes());
    out[4..8].copy_from_slice(&b0.to_le_bytes());
    out[8..12].copy_from_slice(&c0.to_le_bytes());
    out[12..16].copy_from_slice(&d0.to_le_bytes());
    hex::encode(out)
}
struct Limit {
    slots: Semaphore,
    next: AsyncMutex<Instant>,
}

fn retry_delay(value: &str) -> Option<Duration> {
    let value = value.trim();
    value.parse::<u64>().map(Duration::from_secs).ok().or_else(|| {
        httpdate::parse_http_date(value).ok()?.duration_since(std::time::SystemTime::now()).ok()
    })
}

#[derive(Default)]
struct HostCooldown {
    until: Option<Instant>,
    strikes: u32,
}

impl HostCooldown {
    fn remaining(&self) -> Option<u64> {
        let left = self.until?.checked_duration_since(Instant::now())?;
        Some(left.as_secs() + u64::from(left.subsec_nanos() > 0))
    }

    fn extend(&mut self, delay: Duration) {
        let now = Instant::now();
        let until = now + delay.min(Duration::from_secs(86400 * 365));
        self.until = Some(self.until.unwrap_or(now).max(until));
    }

    fn limited(&mut self, retry: Option<Duration>, base_secs: u64) {
        if self.remaining().is_none() {
            self.strikes = (self.strikes + 1).min(6);
        }
        let fallback = (base_secs << self.strikes.saturating_sub(1)).min(300);
        self.extend(retry.unwrap_or(Duration::from_secs(fallback)).max(Duration::from_secs(1)));
    }
}
pub struct Engine {
    dir: PathBuf,
    settings: RwLock<Settings>,
    network: RwLock<Network>,
    cache: Mutex<Cache>,
    limits: Mutex<HashMap<String, Arc<Limit>>>,
    cool: Mutex<HashMap<String, HostCooldown>>,
    token: AsyncMutex<Option<(String, Instant)>>,
    epoch: watch::Sender<u64>,
    queue: Mutex<downloads::Queue>,
    workers: Arc<Semaphore>,
    sink: Sink,
    host: Option<HostCall>,
    taste: Mutex<recommend::TasteStore>,
    tag_covers: Mutex<sources::TagCoverStore>,
    sync: Arc<pixiv_sync::SyncCoordinator>,
    sync_loop_started: AtomicBool,
    danbooru_tag_cap: AtomicU8,
    pub(crate) catalog: Arc<catalog::UnifiedCatalog>,
    pub(crate) completion: completion::CompletionCoordinator,
    query_sessions: Mutex<HashMap<String, filter::SitePaginationState>>,
    query_session_order: Mutex<VecDeque<String>>,
    #[cfg(test)]
    pub(crate) test_transport: Mutex<Option<TestTransport>>,
}
impl Engine {
    fn network_for(&self, site: &str, route: &str) -> Result<Network> {
        let s = self.settings.read().unwrap();
        ensure!(s.route == route, "访问方式已切换，请重试");
        ensure!(!s.disabled.iter().any(|v| v == site), "已停用该图源");
        Ok(self.network.read().unwrap().clone())
    }

    pub fn open(dir: PathBuf, s: Settings, sink: Sink) -> Result<Arc<Self>> {
        Self::open_with_host(dir, s, sink, None)
    }
    pub fn open_with_host(
        dir: PathBuf,
        s: Settings,
        sink: Sink,
        host: Option<HostCall>,
    ) -> Result<Arc<Self>> {
        ensure!(s.consent, "需要确认联网");
        let queue = downloads::Queue::read(&s.root)?;
        let taste = recommend::TasteStore::load(&dir);
        // Start each application session with a clean local cover cache so tag covers are
        // fetched once per app launch and reused locally until restart or explicit refresh.
        let cover_dir = (!dir.as_os_str().is_empty()).then(|| dir.join("session-tag-covers"));
        if let Some(ref cdir) = cover_dir {
            let _ = fs::remove_dir_all(cdir);
            let _ = fs::create_dir_all(cdir);
        }
        let sync = Arc::new(pixiv_sync::SyncCoordinator::open(&dir));
        let catalog = Arc::new(
            catalog::UnifiedCatalog::open(&dir)
                .unwrap_or_else(|_| catalog::UnifiedCatalog::open_with_paths(&dir, None).unwrap()),
        );
        let mut network = clients(&s)?;
        network.warm(&s);
        Ok(Arc::new(Self {
            dir,
            network: RwLock::new(network),
            settings: RwLock::new(s),
            cache: Default::default(),
            limits: Default::default(),
            cool: Default::default(),
            token: Default::default(),
            epoch: watch::channel(0).0,
            queue: Mutex::new(queue),
            workers: Arc::new(Semaphore::new(2)),
            sink,
            host,
            taste: Mutex::new(taste),
            tag_covers: Default::default(),
            sync,
            sync_loop_started: AtomicBool::new(false),
            danbooru_tag_cap: AtomicU8::new(0),
            catalog,
            completion: Default::default(),
            query_sessions: Default::default(),
            query_session_order: Default::default(),
            #[cfg(test)]
            test_transport: Mutex::new(None),
        }))
    }
    #[cfg(test)]
    pub(crate) fn set_test_transport(&self, handler: TestTransport) {
        *self.test_transport.lock().unwrap() = Some(handler);
    }
    pub(crate) fn cool_remaining_secs(&self, site: &str) -> Option<u64> {
        let host = match site {
            "danbooru" => "danbooru.donmai.us",
            "yandere" => "yande.re",
            "safebooru" => "safebooru.org",
            "pixiv" => "app-api.pixiv.net",
            _ => return None,
        };
        let key = format!("{host}:api");
        let cool = self.cool.lock().unwrap();
        let rem = cool.get(&key).and_then(HostCooldown::remaining);
        if site == "pixiv" {
            rem.max(cool.get("www.pixiv.net:api").and_then(HostCooldown::remaining))
        } else {
            rem
        }
    }
    fn check_cooldown(&self, key: &str) -> Result<()> {
        if let Some(secs) = self.cool.lock().unwrap().get(key).and_then(HostCooldown::remaining) {
            bail!("图源冷却中，{secs} 秒后可重试");
        }
        Ok(())
    }
    fn pause_host(&self, key: &str, secs: u64) {
        self.cool.lock().unwrap().entry(key.into()).or_default().extend(Duration::from_secs(secs));
    }
    fn note_response(&self, key: &str, res: &reqwest::Response, fallback: u64) {
        let mut cool = self.cool.lock().unwrap();
        let status = res.status();
        if status.is_success() {
            if cool.get(key).is_some_and(|c| c.remaining().is_none()) {
                cool.remove(key);
            }
        } else if status.as_u16() == 429 || status.is_server_error() {
            let retry = res.headers().get(reqwest::header::RETRY_AFTER)
                .and_then(|v| v.to_str().ok()).and_then(retry_delay);
            cool.entry(key.into()).or_default().limited(retry, fallback);
        }
    }
    pub fn catalog(&self) -> &Arc<catalog::UnifiedCatalog> {
        &self.catalog
    }
    pub(crate) fn store_query_session(&self, state: filter::SitePaginationState) -> String {
        let key = format!("qs:{:024x}", rand::random::<u128>() & ((1u128 << 96) - 1));
        let mut map = self.query_sessions.lock().unwrap();
        let mut order = self.query_session_order.lock().unwrap();
        if order.len() >= 256
            && let Some(old) = order.pop_front()
        {
            map.remove(&old);
        }
        order.push_back(key.clone());
        map.insert(key.clone(), state);
        key
    }
    pub(crate) fn load_query_session(&self, key: &str) -> Option<filter::SitePaginationState> {
        if !key.starts_with("qs:") {
            return None;
        }
        self.query_sessions.lock().unwrap().get(key).cloned()
    }
    pub fn settings(&self) -> Settings {
        self.settings.read().unwrap().clone()
    }
    pub fn cancel(&self) {
        self.epoch.send_modify(|n| *n = n.wrapping_add(1));
    }
    pub async fn update(self: &Arc<Self>, data: &Value) -> Result<Value> {
        let mut token = self.token.lock().await;
        let mut s = self.settings.write().unwrap();
        let only_light_change = data.as_object().is_some_and(|m| {
            m.keys().all(|k| {
                matches!(
                    k.as_str(),
                    "hoverMotion"
                        | "pixivPremium"
                        | "pixivPopularOrder"
                        | "pixivMinBookmarks"
                        | "pixivSearchDuration"
                        | "save"
                        | "excludedTags"
                        | "excludedTagRules"
                        | "addExcludedTag"
                        | "removeExcludedTag"
                        | "addExcludedRule"
                        | "removeExcludedRule"
                        | "toggleBookmarkedTag"
                )
            })
        });
        // Prepare the new client set before persisting the route. If building
        // one fails, settings on disk and in-flight routing remain consistent.
        let next = config::patched(&s, data)?;
        let replace = next.route != s.route || next.disabled != s.disabled
            || data.get("proxy").is_some() || data["clearProxy"] == true;
        let replacement = replace.then(|| clients(&next)).transpose()?;
        let archive = if data["chosenRoot"].is_string() {
            let q = self.queue.lock().unwrap();
            ensure!(q.finished(), "请先完成当前目录的任务");
            let other = downloads::Queue::read(Path::new(field(data, "chosenRoot")))?;
            Some((q, other))
        } else {
            None
        };
        config::commit(&self.dir, &mut s, next)?;
        if let Some(mut network) = replacement {
            let mut active = self.network.write().unwrap();
            if let Some(old) = &active.direct {
                old.stop_warmup();
            }
            network.warm(&s);
            *active = network;
        }
        if let Some((mut q, other)) = archive {
            *q = other;
        }
        if data["chosenRoot"].is_string() && !replace {
            // Choosing the archive must not invalidate the work just opened.
            let pub_cfg = config::public(&s)?;
            drop(s);
            drop(token);
            self.spawn_pixiv_sync();
            return Ok(pub_cfg);
        }
        if only_light_change {
            if let Some(tag) = data["addExcludedTag"].as_str() {
                self.taste.lock().unwrap().record_negative(tag);
            }
            if data.get("pixivPremium").is_some() {
                self.clear_session_tag_cache();
            }
            return config::public(&s);
        }
        let pixiv_cleared = data["clearPixiv"] == true;
        let pixiv_updated = data["token"].is_string() || data["refresh"].is_string();
        *token = None;
        self.cancel();
        *self.cache.lock().unwrap() = Cache::default();
        self.clear_session_tag_cache();
        // Changing a filter or account setting does not cancel a server's Retry-After.
        if data["clearDan"] == true || data["key"].is_string() || data["login"].is_string() {
            self.danbooru_tag_cap.store(0, Ordering::Release);
        }
        let pub_cfg = config::public(&s)?;
        drop(s);
        drop(token);
        if pixiv_cleared {
            let _ = self.catalog.set_visibility("public");
            self.sync.reset_account();
        } else if pixiv_updated {
            if let Ok(a) = config::accounts(&self.settings()) {
                let uid = field(&a, "userId").trim().to_owned();
                if !uid.is_empty() {
                    let _ = self.catalog.set_visibility(&format!("account:pixiv:{uid}"));
                }
            }
            self.spawn_pixiv_sync();
        }
        Ok(pub_cfg)
    }
    async fn pixiv_token(&self, login: Option<(String, String)>) -> Result<String> {
        let mut guard = self.token.lock().await;
        if login.is_none()
            && let Some((token, expiry)) = &*guard
            && *expiry > Instant::now()
        {
            return Ok(token.clone());
        }
        let a = config::accounts(&self.settings())?;
        if login.is_none() && field(&a, "refresh").is_empty() {
            ensure!(!field(&a, "token").is_empty(), "请先登录 Pixiv");
            return Ok(field(&a, "token").to_owned());
        }
        let client_id = {
            let custom = field(&a, "clientId");
            if custom.is_empty() {
                PIXIV_DEFAULT_CLIENT_ID
            } else {
                custom
            }
        };
        let client_secret = {
            let custom = field(&a, "clientSecret");
            if custom.is_empty() {
                PIXIV_DEFAULT_CLIENT_SECRET
            } else {
                custom
            }
        };
        let mut form = vec![
            ("client_id", client_id),
            ("client_secret", client_secret),
            ("include_policy", "true"),
        ];
        if let Some((code, verifier)) = &login {
            form.extend([
                ("grant_type", "authorization_code"),
                ("code", code.as_str()),
                ("code_verifier", verifier.as_str()),
                (
                    "redirect_uri",
                    "https://app-api.pixiv.net/web/v1/users/auth/pixiv/callback",
                ),
            ]);
        } else {
            form.extend([
                ("get_secure_url", "1"),
                ("grant_type", "refresh_token"),
                ("refresh_token", field(&a, "refresh")),
            ]);
        }
        let route = self.settings.read().unwrap().route.clone();
        let network = self.network_for("pixiv", &route)?;
        let (ts, hash) = pixiv_client_headers();
        let request = network.base
            .post("https://oauth.secure.pixiv.net/auth/token")
            .timeout(Duration::from_secs(30))
            .header("User-Agent", PIXIV_USER_AGENT)
            .header("App-OS", PIXIV_APP_OS)
            .header("App-OS-Version", PIXIV_APP_OS_VERSION)
            .header("App-Version", PIXIV_APP_VERSION)
            .header("Accept-Language", "zh-CN")
            .header("X-Client-Time", ts)
            .header("X-Client-Hash", hash)
            .form(&form);
        let response = network.send(request).await?;
        let data: Value = serde_json::from_slice(&read_body(response, 1024 * 1024).await?)?;
        let t = data["access_token"]
            .as_str()
            .or_else(|| data["response"]["access_token"].as_str())
            .unwrap_or("");
        ensure!(!t.is_empty(), "Pixiv 登录未成功");
        let refreshed = data["refresh_token"]
            .as_str()
            .or_else(|| data["response"]["refresh_token"].as_str());
        let user = if data["user"].is_object() {
            &data["user"]
        } else {
            &data["response"]["user"]
        };
        let uid = number(&user["id"]);
        let uname = field(user, "name");
        let mut patch = serde_json::Map::new();
        if let Some(rt) = refreshed
            && !rt.is_empty()
        {
            patch.insert("refresh".into(), json!(rt));
            patch.insert("token".into(), json!(""));
        }
        if uid > 0 {
            patch.insert("userId".into(), json!(uid.to_string()));
        }
        if !uname.is_empty() {
            patch.insert("userName".into(), json!(uname));
        }
        if let Some(is_premium) = user["is_premium"].as_bool() {
            patch.insert("isPremium".into(), json!(is_premium));
        }
        if !patch.is_empty() {
            config::save(
                &self.dir,
                &mut self.settings.write().unwrap(),
                &Value::Object(patch),
            )?;
        }
        let expires = data["expires_in"]
            .as_u64()
            .or_else(|| data["response"]["expires_in"].as_u64())
            .unwrap_or(3600)
            .clamp(360, 86400)
            - 300;
        *guard = Some((t.into(), Instant::now() + Duration::from_secs(expires)));
        Ok(t.into())
    }
    pub(crate) async fn invalidate_pixiv_token(&self) {
        *self.token.lock().await = None;
    }
    pub(crate) async fn pixiv_user_id(&self) -> Result<i64> {
        let a = config::accounts(&self.settings())?;
        let uid = number(&a["userId"]);
        if uid > 0 {
            return Ok(uid);
        }
        self.invalidate_pixiv_token().await;
        let _ = self.pixiv_token(None).await?;
        let a = config::accounts(&self.settings())?;
        let uid = number(&a["userId"]);
        ensure!(uid > 0, "无法识别当前登录的 Pixiv 账号 ID");
        Ok(uid)
    }
    pub async fn authorize(self: &Arc<Self>, code: String, verifier: String) -> Result<Option<i64>> {
        self.pixiv_token(Some((code, verifier))).await?;
        let a = config::accounts(&self.settings())?;
        let uid = number(&a["userId"]);
        self.spawn_pixiv_sync();
        Ok((uid > 0).then_some(uid))
    }
    pub fn save_web_session(&self, session: String) -> Result<()> {
        let trimmed = session.trim();
        let uid = config::web_session_user_id(trimmed).context("网页会话无效")?;
        let mut settings = self.settings.write().unwrap();
        let account = config::accounts(&settings)?;
        ensure!(number(&account["userId"]) == uid, "Pixiv 网页账号与应用账号不一致");
        config::save(
            &self.dir,
            &mut settings,
            &json!({"webSession": trimmed}),
        )?;
        Ok(())
    }
    pub fn enqueue_pixiv_bookmark(self: &Arc<Self>, remote: &str, bookmarked: bool) -> Result<()> {
        self.sync.enqueue_local(remote, bookmarked)?;
        self.spawn_pixiv_sync();
        Ok(())
    }
    pub fn spawn_pixiv_sync(self: &Arc<Self>) {
        let engine = self.clone();
        tokio::spawn(async move {
            engine.run_pixiv_sync_once().await;
        });
    }
    pub fn ensure_background_loops(self: &Arc<Self>) {
        if self
            .sync_loop_started
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            let engine = self.clone();
            tokio::spawn(async move {
                engine.refresh_local_taste().await;
                engine.run_pixiv_sync_once().await;
                let mut tick = tokio::time::interval(Duration::from_secs(600));
                tick.tick().await;
                loop {
                    tick.tick().await;
                    engine.refresh_local_taste().await;
                    engine.run_pixiv_sync_once().await;
                }
            });
        }
    }
    pub(crate) async fn host_call(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value> {
        let bridge = self.host.clone().context("本地主机桥接不可用")?;
        let method = method.to_owned();
        let path = path.to_owned();
        tokio::task::spawn_blocking(move || bridge(&method, &path, body)).await?
    }
    pub(crate) async fn post_pixiv_form(
        &self,
        path: &str,
        form: &[(&str, String)],
    ) -> Result<Value> {
        let settings = self.settings();
        ensure!(!settings.disabled.iter().any(|v| v == "pixiv"), "已停用 Pixiv");
        let target = "app-api.pixiv.net:api".to_owned();
        self.check_cooldown(&target)?;
        let limiter = self
            .limits
            .lock()
            .unwrap()
            .entry(target.clone())
            .or_insert_with(|| {
                Arc::new(Limit {
                    slots: Semaphore::new(4),
                    next: AsyncMutex::new(Instant::now()),
                })
            })
            .clone();
        let network = self.network_for("pixiv", &settings.route)?;
        let mut retried_auth = false;
        loop {
            let _permit = limiter.slots.acquire().await?;
            {
                let mut tick = limiter.next.lock().await;
                tokio::time::sleep_until((*tick).into()).await;
                *tick = Instant::now() + Duration::from_millis(450);
            }
            self.check_cooldown(&target)?;
            let token = self.pixiv_token(None).await?;
            let (ts, hash) = pixiv_client_headers();
            let url = Url::parse(&format!("https://app-api.pixiv.net{path}"))?;
            let request = network.base
                .post(url)
                .timeout(Duration::from_secs(20))
                .header("Referer", "https://www.pixiv.net/")
                .header("User-Agent", PIXIV_USER_AGENT)
                .header("App-OS", PIXIV_APP_OS)
                .header("App-OS-Version", PIXIV_APP_OS_VERSION)
                .header("App-Version", PIXIV_APP_VERSION)
                .header("Accept-Language", "zh-CN")
                .header("X-Client-Time", ts)
                .header("X-Client-Hash", hash)
                .bearer_auth(token)
                .form(form);
            let res = network.send(request).await.inspect_err(|_| {
                self.pause_host(&target, 5);
            })?;
            let status = res.status().as_u16();
            if status == 401 && !retried_auth {
                retried_auth = true;
                self.invalidate_pixiv_token().await;
                continue;
            }
            self.note_response(&target, &res, 45);
            let bytes = read_body(res, 1024 * 1024).await?;
            return Ok(serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({"ok": true})));
        }
    }
    pub(crate) async fn fetch_pixiv_web(&self, url: Url) -> Result<Vec<u8>> {
        let settings = self.settings();
        ensure!(!settings.disabled.iter().any(|v| v == "pixiv"), "已停用 Pixiv");
        let a = config::accounts(&settings)?;
        let session = field(&a, "webSession");
        ensure!(!session.is_empty(), "缺少 Pixiv 网页会话");
        let target = format!("{}:api", url.host_str().context("缺少主机名")?);
        self.check_cooldown(&target)?;
        let limiter = self
            .limits
            .lock()
            .unwrap()
            .entry(target.clone())
            .or_insert_with(|| {
                Arc::new(Limit {
                    slots: Semaphore::new(4),
                    next: AsyncMutex::new(Instant::now()),
                })
            })
            .clone();
        let _permit = limiter.slots.acquire().await?;
        {
            let mut tick = limiter.next.lock().await;
            tokio::time::sleep_until((*tick).into()).await;
            *tick = Instant::now() + Duration::from_millis(450);
        }
        self.check_cooldown(&target)?;
        let network = self.network_for("pixiv", &settings.route)?;
        let request = network.base
            .get(url)
            .timeout(Duration::from_secs(20))
            .header("User-Agent", PIXIV_WEB_USER_AGENT)
            .header("Referer", "https://www.pixiv.net/")
            .header("Accept", "application/json")
            .header("Accept-Language", "zh-CN,zh;q=0.9")
            .header("Cache-Control", "no-cache")
            .header("Cookie", format!("PHPSESSID={session}"));
        let res = network.send(request).await.inspect_err(|_| {
            self.pause_host(&target, 5);
        })?;
        self.note_response(&target, &res, 30);
        read_body(res, 12 << 20).await
    }
    async fn fetch(
        &self,
        site: &str,
        mut url: Url,
        api: bool,
        max: usize,
        stage: Option<&Path>,
    ) -> Result<Vec<u8>> {
        #[cfg(test)]
        if let Some(handler) = self.test_transport.lock().unwrap().clone() {
            let settings = self.settings();
            ensure!(!settings.disabled.iter().any(|v| v == site), "已停用该图源");
            let host = url.host_str().context("缺少主机名")?.to_owned();
            let cool_key = format!("{host}:{}", if api { "api" } else { "media" });
            self.check_cooldown(&cool_key)?;
            let res = handler(site, &url);
            if let Err(ref e) = res {
                let msg = format!("{e:#}");
                if msg.contains("HTTP 429") || msg.contains("HTTP 503") {
                    self.pause_host(&cool_key, 8);
                }
            }
            return res;
        }
        let download = stage.is_some();
        let settings = self.settings();
        ensure!(!settings.disabled.iter().any(|v| v == site), "已停用该图源");
        let host = url.host_str().context("缺少主机名")?.to_owned();
        if !api && !settings.mirror.is_empty() && url.query().is_none() {
            url = Url::parse(&format!("{}/{}{}", settings.mirror, host, url.path()))?;
        }
        let target = url.host_str().unwrap().to_owned();
        // Separate API and media cooldown & rate-limit buckets so single-host sites
        // like safebooru.org never starve or ban thumbnails behind API errors (and
        // one bad/transient image fetch never poisons the entire feed or tag covers).
        let cool_key = format!("{target}:{}", if api { "api" } else { "media" });
        self.check_cooldown(&cool_key)?;
        let limiter = self
            .limits
            .lock()
            .unwrap()
            .entry(cool_key.clone())
            .or_insert_with(|| {
                Arc::new(Limit {
                    slots: Semaphore::new(if api { 4 } else { 6 }),
                    next: AsyncMutex::new(Instant::now()),
                })
            })
            .clone();
        let direct_route = settings.route == "nosni";
        let max_attempts: u8 = if download { 1 } else { 2 };
        let mut last_err: Option<anyhow::Error> = None;

        for attempt in 0..max_attempts {
            let _permit = limiter.slots.acquire().await?;
            {
                let mut tick = limiter.next.lock().await;
                tokio::time::sleep_until((*tick).into()).await;
                let gap_ms = if api {
                    if site == "safebooru" { 220 } else { 350 }
                } else {
                    65
                };
                *tick = Instant::now() + Duration::from_millis(gap_ms);
            }
            // The previous in-flight request may have hit a limit while we waited.
            self.check_cooldown(&cool_key)?;
            let network = self.network_for(site, &settings.route)?;
            let mut request = network.base
                .get(url.clone())
                .timeout(Duration::from_secs(if api {
                    18
                } else if direct_route {
                    180
                } else if download {
                    120
                } else {
                    45
                }));
            if site == "pixiv" {
                request = request.header("Referer", "https://www.pixiv.net/");
                if api && host == "app-api.pixiv.net" {
                    let (ts, hash) = pixiv_client_headers();
                    request = request
                        .header("User-Agent", PIXIV_USER_AGENT)
                        .header("App-OS", PIXIV_APP_OS)
                        .header("App-OS-Version", PIXIV_APP_OS_VERSION)
                        .header("App-Version", PIXIV_APP_VERSION)
                        .header("Accept-Language", "zh-CN")
                        .header("X-Client-Time", ts)
                        .header("X-Client-Hash", hash)
                        .bearer_auth(self.pixiv_token(None).await?);
                }
            } else if site == "danbooru" && api {
                let a = config::accounts(&settings)?;
                if !field(&a, "key").is_empty() {
                    request = request.basic_auth(field(&a, "login"), Some(field(&a, "key")));
                }
            } else if site == "yandere" {
                request = request.header("Referer", "https://yande.re/");
            }
            let partial = stage.map(downloads::PartialFile::open).transpose()?;
            if let Some(file) = &partial {
                request = file.request(request);
            }
            let res = match network.send(request).await {
                Ok(r) => r,
                Err(err) => {
                    if attempt + 1 < max_attempts {
                        drop(_permit);
                        tokio::time::sleep(Duration::from_millis(if api { 900 } else { 550 })).await;
                        last_err = Some(err);
                        continue;
                    }
                    if api {
                        self.pause_host(&cool_key, 3);
                    }
                    return Err(err);
                }
            };
            let code = res.status().as_u16();
            if matches!(code, 502 | 503 | 504) && attempt + 1 < max_attempts
                && !res.headers().contains_key(reqwest::header::RETRY_AFTER)
            {
                let wait_ms = if api { 1100 } else { 700 };
                drop(res);
                drop(_permit);
                tokio::time::sleep(Duration::from_millis(wait_ms)).await;
                last_err = Some(anyhow!("站点返回 HTTP {code}"));
                continue;
            }
            if api || code == 429 || res.status().is_success() {
                self.note_response(&cool_key, &res, if api { 8 } else { 2 });
            }
            if let Some(file) = partial {
                return file.read(res, max).await;
            }
            return read_body_inner(res, max, site == "safebooru" && api).await;
        }
        Err(last_err.unwrap_or_else(|| anyhow!("请求失败")))
    }
    fn session_cover_path(&self, key: &str) -> Option<PathBuf> {
        if self.dir.as_os_str().is_empty()
            || key.is_empty()
            || !key.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return None;
        }
        Some(self.dir.join("session-tag-covers").join(format!("{key}.bin")))
    }
    pub(crate) fn clear_session_tag_cache(&self) {
        self.cache.lock().unwrap().tags_cache.clear();
        *self.tag_covers.lock().unwrap() = Default::default();
        if !self.dir.as_os_str().is_empty() {
            let cdir = self.dir.join("session-tag-covers");
            let _ = fs::remove_dir_all(&cdir);
            let _ = fs::create_dir_all(&cdir);
        }
    }
    fn handle(&self, site: &str, url: &str, original: bool) -> Value {
        self.handle_kind(site, url, original, false, false)
    }
    fn handle_cover(&self, site: &str, url: &str) -> Value {
        self.handle_kind(site, url, false, false, true)
    }
    fn handle_motion(&self, site: &str, url: &str) -> Value {
        self.handle_kind(site, url, false, true, false)
    }
    fn handle_kind(
        &self,
        site: &str,
        url: &str,
        original: bool,
        motion: bool,
        cover: bool,
    ) -> Value {
        let Ok(url) = Url::parse(url) else {
            return Value::Null;
        };
        let Some(host) = url.host_str() else {
            return Value::Null;
        };
        let suffix = match site {
            "pixiv" => "pximg.net",
            "danbooru" => "donmai.us",
            "yandere" => "yande.re",
            "safebooru" => "safebooru.org",
            _ => return Value::Null,
        };
        if url.scheme() != "https"
            || url.port().is_some()
            || url.password().is_some()
            || !url.username().is_empty()
            || !(host == suffix || host.ends_with(&format!(".{suffix}")))
        {
            return Value::Null;
        }
        let mut c = self.cache.lock().unwrap();
        let tag = format!("{original}:{motion} {url}");
        if let Some(key) = c.reverse.get(&tag).cloned() {
            if cover
                && let Some(res) = c.handles.get_mut(&key)
            {
                res.cover = true;
            }
            return json!(key);
        }
        let key = format!("{:032x}", rand::random::<u128>());
        if c.order.len() >= 32768
            && let Some(old) = c.order.pop_front()
            && let Some(res) = c.handles.remove(&old)
        {
            c.reverse
                .remove(&format!("{}:{} {}", res.original, res.motion, res.url));
            c.locks.remove(&old);
        }
        c.order.push_back(key.clone());
        c.reverse.insert(tag, key.clone());
        c.handles.insert(
            key.clone(),
            Resource {
                url,
                site: site.into(),
                original,
                motion,
                cover,
            },
        );
        json!(key)
    }
    fn cursor_handle(&self, raw: &str) -> Value {
        let Ok(url) = Url::parse(raw) else {
            return Value::Null;
        };
        let host = url.host_str().unwrap_or("");
        let allowed = host == "app-api.pixiv.net"
            || (host == "www.pixiv.net" && url.path().starts_with("/ajax/discovery/artworks"));
        if url.scheme() != "https" || !allowed || url.port().is_some() {
            return Value::Null;
        }
        let mut c = self.cache.lock().unwrap();
        let key = format!("{:032x}", rand::random::<u128>());
        if c.cursor_order.len() >= 512
            && let Some(old) = c.cursor_order.pop_front()
        {
            c.cursors.remove(&old);
        }
        c.cursor_order.push_back(key.clone());
        c.cursors.insert(key.clone(), url);
        json!(key)
    }
    fn resolve_cursor(&self, key: &str) -> Option<Url> {
        if key.is_empty() {
            return None;
        }
        self.cache.lock().unwrap().cursors.get(key).cloned()
    }
    pub(crate) fn resolve_handle_url(&self, handle: &str) -> Option<String> {
        if handle.is_empty() {
            return None;
        }
        self.cache
            .lock()
            .unwrap()
            .handles
            .get(handle)
            .map(|r| r.url.to_string())
    }
    fn cache_put(&self, key: &str, buf: &Arc<Vec<u8>>) {
        if buf.len() > 64 << 20 {
            return;
        }
        let mut c = self.cache.lock().unwrap();
        if let Some(i) = c.data.iter().position(|x| x.0 == key)
            && let Some((_, old)) = c.data.remove(i)
        {
            c.used = c.used.saturating_sub(old.len());
        }
        c.used += buf.len();
        c.data.push_back((key.into(), buf.clone()));
        while c.used > CACHE_BUDGET {
            if let Some((_, old)) = c.data.pop_front() {
                c.used = c.used.saturating_sub(old.len());
            } else {
                break;
            }
        }
    }
    fn cache_get(&self, key: &str) -> Option<Arc<Vec<u8>>> {
        let mut c = self.cache.lock().unwrap();
        let i = c.data.iter().position(|x| x.0 == key)?;
        let v = c.data.remove(i)?;
        let b = v.1.clone();
        c.data.push_back(v);
        Some(b)
    }
    async fn bytes(&self, key: &str, stage: Option<&Path>) -> Result<Arc<Vec<u8>>> {
        let download = stage.is_some();
        let (spec, lock) = {
            let mut c = self.cache.lock().unwrap();
            (
                c.handles.get(key).context("资源已过期，请刷新")?.clone(),
                c.locks.entry(key.into()).or_default().clone(),
            )
        };
        ensure!(!download || spec.original, "此资源不是原图");
        let _guard = lock.lock().await;
        if let Some(b) = self.cache_get(key) {
            return Ok(b);
        }
        if !download
            && spec.cover
            && let Some(path) = self.session_cover_path(key)
            && let Ok(disk_bytes) = fs::read(&path)
            && image_info(&disk_bytes).is_ok()
        {
            let buf = Arc::new(disk_bytes);
            self.cache_put(key, &buf);
            return Ok(buf);
        }
        let buf = Arc::new(
            self.fetch(&spec.site, spec.url, false, 128 << 20, stage)
                .await?,
        );
        image_info(&buf)?;
        if !download {
            if spec.cover
                && buf.len() <= (8 << 20)
                && let Some(path) = self.session_cover_path(key)
            {
                if let Some(parent) = path.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                let _ = config::atomic(&path, &buf);
            }
            self.cache_put(key, &buf);
        }
        Ok(buf)
    }
    pub async fn media(&self, key: &str) -> Result<(&'static str, Arc<Vec<u8>>)> {
        let mut rx = self.epoch.subscribe();
        let data = tokio::select! {v=self.bytes(key,None)=>v?,_=rx.changed()=>bail!("已取消")};
        Ok((image_info(&data)?.0, data))
    }
    async fn motion_bytes(&self, key: &str) -> Result<(&'static str, Arc<Vec<u8>>)> {
        let (spec, lock) = {
            let mut c = self.cache.lock().unwrap();
            (
                c.handles.get(key).context("资源已过期，请刷新")?.clone(),
                c.locks.entry(key.into()).or_default().clone(),
            )
        };
        ensure!(spec.motion, "此资源不是动图媒体");
        let _guard = lock.lock().await;
        if let Some(b) = self.cache_get(key) {
            return Ok((motion_mime(&b)?, b));
        }
        let buf = Arc::new(
            self.fetch(&spec.site, spec.url, false, 32 << 20, None)
                .await
                .map_err(|e| {
                    let msg = e.to_string();
                    if msg.contains("超过 32 MiB") {
                        anyhow!("动图超过 32 MiB 预览上限")
                    } else {
                        e
                    }
                })?,
        );
        let mime = motion_mime(&buf)?;
        if buf.len() <= 24 << 20 {
            self.cache_put(key, &buf);
        }
        Ok((mime, buf))
    }
    pub async fn motion(&self, key: &str) -> Result<(&'static str, Arc<Vec<u8>>)> {
        let mut rx = self.epoch.subscribe();
        tokio::select! {v=self.motion_bytes(key)=>v,_=rx.changed()=>bail!("已取消")}
    }
    async fn ugoira_bundle(&self, remote: &str) -> Result<Arc<Vec<u8>>> {
        ensure!(
            !remote.is_empty() && remote.len() <= 20 && remote.bytes().all(|b| b.is_ascii_digit()),
            "无效作品编号"
        );
        let cache_key = format!("ugoira:{remote}");
        let lock = {
            let mut c = self.cache.lock().unwrap();
            c.locks.entry(cache_key.clone()).or_default().clone()
        };
        let _guard = lock.lock().await;
        if let Some(b) = self.cache_get(&cache_key) {
            return Ok(b);
        }
        let a = config::accounts(&self.settings())?;
        let public = field(&a, "token").is_empty() && field(&a, "refresh").is_empty();
        let meta_url = if public {
            Url::parse(&format!(
                "https://www.pixiv.net/ajax/illust/{remote}/ugoira_meta"
            ))?
        } else {
            Url::parse(&format!(
                "https://app-api.pixiv.net/v1/ugoira/metadata?illust_id={remote}"
            ))?
        };
        let meta_bytes = self.fetch("pixiv", meta_url, true, 4 << 20, None).await?;
        let meta: Value = serde_json::from_slice(&meta_bytes).context("无法解析动图元数据")?;
        let (zip_raw, frames_val) = if public {
            (field(&meta["body"], "src"), &meta["body"]["frames"])
        } else {
            (
                field(&meta["ugoira_metadata"]["zip_urls"], "medium"),
                &meta["ugoira_metadata"]["frames"],
            )
        };
        ensure!(!zip_raw.is_empty(), "无法获取动图数据");
        let zip_url = Url::parse(zip_raw)?;
        ensure!(
            zip_url.scheme() == "https"
                && zip_url
                    .host_str()
                    .is_some_and(|h| h == "pximg.net" || h.ends_with(".pximg.net")),
            "动图地址不受信任"
        );
        let frames_meta = frames_val
            .as_array()
            .filter(|v| !v.is_empty() && v.len() <= 1000)
            .context("动图帧信息无效")?;
        let plan: Vec<(String, u64)> = frames_meta
            .iter()
            .filter_map(|f| {
                let name = f["file"].as_str()?.to_owned();
                let delay = f["delay"].as_u64().unwrap_or(60).clamp(16, 5000);
                Some((name, delay))
            })
            .collect();
        ensure!(!plan.is_empty(), "动图帧列表为空");
        let zip_bytes = self.fetch("pixiv", zip_url, false, 32 << 20, None).await?;
        let bundle = tokio::task::spawn_blocking(move || pack_ugoira(&zip_bytes, &plan)).await??;
        let bundle = Arc::new(bundle);
        if bundle.len() <= 24 << 20 {
            self.cache_put(&cache_key, &bundle);
        }
        Ok(bundle)
    }
    pub async fn ugoira(&self, remote: &str) -> Result<Arc<Vec<u8>>> {
        let mut rx = self.epoch.subscribe();
        tokio::select! {v=self.ugoira_bundle(remote)=>v,_=rx.changed()=>bail!("已取消")}
    }
    pub async fn call(self: &Arc<Self>, op: &str, data: Value) -> Result<Value> {
        let mut rx = self.epoch.subscribe();
        match op {
            "session/start" => {
                self.ensure_background_loops();
                config::public(&self.settings())
            }
            "session/cancel" => {
                self.cancel();
                Ok(json!({}))
            }
            "suggest" => Ok(self.unified_suggest(&data)),
            "tags/resolve" => Ok(self.resolve_tags_api(&data)),
            "tags/verify" => {
                tokio::select! {r=self.verify_tag_gap_api(&data)=>r,_=rx.changed()=>bail!("已取消")}
            }
            "tags/status" if data["missingCids"].is_array() => {
                // A cheap, query-specific probe. Unrelated catalog updates do not imply a match.
                let id = catalog::SiteId::parse(site(&data)?).context("图源不存在")?;
                let mut pending = false;
                let mut resolved = false;
                for cid in data["missingCids"].as_array().unwrap().iter().filter_map(Value::as_str) {
                    pending |= self.mapping_pending(cid, id);
                    resolved |= !self.catalog.forward_terms(cid, id, false).all_terms.is_empty();
                }
                Ok(json!({"pending":pending, "resolved":resolved}))
            }
            "tags/status" => Ok(self.tags_status_api()),
            "tags/related" => Ok(self.related_tags_api(&data)),
            "tags/refresh" => {
                self.clear_session_tag_cache();
                self.catalog.invalidate_negative_cache(None);
                Ok(json!({"ok": true, "catalogRevision": self.catalog.revision()}))
            }
            "tags" => {
                tokio::select! {r=self.tags_catalog(&data)=>r,_=rx.changed()=>bail!("已取消")}
            }
            "tags/covers" => {
                tokio::select! {r=self.resolve_tag_covers(&data)=>r,_=rx.changed()=>bail!("已取消")}
            }
            "taste/event" => {
                self.record_taste_event(&data);
                Ok(json!({"ok": true}))
            }
            "pixiv/refresh-profile" => {
                let a = config::accounts(&self.settings())?;
                ensure!(
                    !field(&a, "token").is_empty() || !field(&a, "refresh").is_empty(),
                    "请先登录 Pixiv"
                );
                if !field(&a, "refresh").is_empty() {
                    self.invalidate_pixiv_token().await;
                    let _ = self.pixiv_token(None).await?;
                }
                config::public(&self.settings())
            }
            "pixiv/bookmark" => {
                let remote = field(&data, "remote");
                ensure!(
                    !remote.is_empty()
                        && remote.len() <= 20
                        && remote.bytes().all(|b| b.is_ascii_digit()),
                    "无效作品编号"
                );
                self.enqueue_pixiv_bookmark(remote, data["value"] == true)?;
                Ok(json!({"ok": true}))
            }
            "feed" | "detail" => {
                let has_expr = data
                    .get("expr")
                    .and_then(|v| serde_json::from_value::<filter::QueryExpr>(v.clone()).ok())
                    .is_some_and(|e| !e.is_empty());
                let is_discover = op == "feed"
                    && field(&data, "mode") == "discover"
                    && !has_expr
                    && field(&data, "q").trim().is_empty()
                    && number(&data["artistId"]) <= 0
                    && field(&data, "artistTag").trim().is_empty()
                    && field(&data, "sort").trim().is_empty();
                let response = if is_discover {
                    tokio::select! {r=self.discover_feed(&data)=>r,_=rx.changed()=>bail!("已取消")}
                } else {
                    tokio::select! {r=self.source(&data,op=="detail")=>r,_=rx.changed()=>bail!("已取消")}
                };
                // Rank, related and discovery feeds also need the actual server deadline.
                if op == "feed" && let Err(err) = &response
                    && let Some(secs) = self.cool_remaining_secs(site(&data)?)
                {
                    return Ok(json!({
                        "items": [], "more": true, "siteStatus": "cooling",
                        "siteReason": if err.to_string().contains("429") {
                            "请求过于频繁（HTTP 429）"
                        } else { "图源暂时不可用" },
                        "nextPage": number(&data["page"]).max(1), "nextCursor": data["cursor"],
                        "nextRetryAt": time::OffsetDateTime::now_utc().unix_timestamp() + secs as i64 + 1,
                    }));
                }
                response
            }
            _ if op.starts_with("downloads/") => self.jobs(op, &data).await,
            _ => bail!("未知在线请求"),
        }
    }
}
async fn read_body(res: reqwest::Response, max: usize) -> Result<Vec<u8>> {
    read_body_inner(res, max, false).await
}

async fn read_body_inner(
    mut res: reqwest::Response,
    max: usize,
    allow_empty: bool,
) -> Result<Vec<u8>> {
    ensure!(
        res.status().is_success(),
        "站点返回 HTTP {}",
        res.status().as_u16()
    );
    let len = res.content_length().unwrap_or(0);
    ensure!(len <= max as u64, "响应超过 {} MiB", max >> 20);
    let mut out = Vec::with_capacity((len as usize).min(4 << 20));
    while let Some(chunk) = res.chunk().await.map_err(|e| e.without_url())? {
        ensure!(out.len() + chunk.len() <= max, "响应超过 {} MiB", max >> 20);
        out.extend_from_slice(&chunk);
    }
    ensure!(
        (allow_empty || !out.is_empty()) && (len == 0 || out.len() == len as usize),
        "数据不完整"
    );
    Ok(out)
}
fn image_info(buf: &[u8]) -> Result<(&'static str, u32, u32)> {
    use image::ImageFormat::*;
    let mime = match image::guess_format(buf)? {
        Jpeg => {
            ensure!(
                buf.windows(2).rev().take(8192).any(|v| v == [255, 217]),
                "JPEG 不完整"
            );
            "image/jpeg"
        }
        Png => {
            ensure!(buf.ends_with(b"IEND\xaeB\x60\x82"), "PNG 不完整");
            "image/png"
        }
        WebP => {
            ensure!(
                buf.len() >= 12
                    && u32::from_le_bytes(buf[4..8].try_into()?) as usize + 8 == buf.len(),
                "WebP 不完整"
            );
            "image/webp"
        }
        _ => bail!("仅支持静态 JPEG、PNG 和 WebP"),
    };
    let (w, h) = image::ImageReader::new(std::io::Cursor::new(buf))
        .with_guessed_format()?
        .into_dimensions()?;
    ensure!(
        w > 0 && h > 0 && u64::from(w) * u64::from(h) <= 100_000_000,
        "图片超过 1 亿像素"
    );
    Ok((mime, w, h))
}
fn motion_mime(buf: &[u8]) -> Result<&'static str> {
    if buf.len() >= 6 && (&buf[..6] == b"GIF87a" || &buf[..6] == b"GIF89a") {
        return Ok("image/gif");
    }
    if buf.len() >= 12 && &buf[..4] == b"RIFF" && &buf[8..12] == b"WEBP" {
        return Ok("image/webp");
    }
    if buf.len() >= 8 && &buf[..8] == b"\x89PNG\r\n\x1a\n" {
        return Ok("image/png");
    }
    if buf.len() >= 4 && &buf[..4] == b"\x1a\x45\xdf\xa3" {
        return Ok("video/webm");
    }
    if buf.len() >= 12 && &buf[4..8] == b"ftyp" {
        return Ok("video/mp4");
    }
    bail!("不支持的动图媒体格式")
}
fn frame_mime(buf: &[u8]) -> Option<&'static str> {
    if buf.len() >= 3 && buf[..3] == [0xff, 0xd8, 0xff] {
        Some("image/jpeg")
    } else if buf.len() >= 8 && &buf[..8] == b"\x89PNG\r\n\x1a\n" {
        Some("image/png")
    } else if buf.len() >= 12 && &buf[..4] == b"RIFF" && &buf[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}
fn unpack_zip(zip: &[u8]) -> Result<HashMap<String, Vec<u8>>> {
    use std::io::Read;
    ensure!(zip.len() >= 22, "动图压缩包无效");
    let min_pos = zip.len().saturating_sub(65557);
    let mut eocd = None;
    for pos in (min_pos..=zip.len() - 22).rev() {
        if &zip[pos..pos + 4] == b"PK\x05\x06" {
            eocd = Some(pos);
            break;
        }
    }
    let eocd = eocd.context("动图压缩包结构损坏")?;
    let count = u16::from_le_bytes(zip[eocd + 10..eocd + 12].try_into()?) as usize;
    let cd_size = u32::from_le_bytes(zip[eocd + 12..eocd + 16].try_into()?) as usize;
    let cd_off = u32::from_le_bytes(zip[eocd + 16..eocd + 20].try_into()?) as usize;
    ensure!(count <= 1024 && cd_off.checked_add(cd_size).is_some_and(|e| e <= zip.len()), "动图帧数超限");
    let mut entries = HashMap::with_capacity(count);
    let mut pos = cd_off;
    let cd_end = cd_off + cd_size;
    let mut total_unpacked: usize = 0;
    for _ in 0..count {
        ensure!(pos + 46 <= cd_end && &zip[pos..pos + 4] == b"PK\x01\x02", "动图索引损坏");
        let method = u16::from_le_bytes(zip[pos + 10..pos + 12].try_into()?);
        let comp_size = u32::from_le_bytes(zip[pos + 20..pos + 24].try_into()?) as usize;
        let uncomp_size = u32::from_le_bytes(zip[pos + 24..pos + 28].try_into()?) as usize;
        let name_len = u16::from_le_bytes(zip[pos + 28..pos + 30].try_into()?) as usize;
        let extra_len = u16::from_le_bytes(zip[pos + 30..pos + 32].try_into()?) as usize;
        let comment_len = u16::from_le_bytes(zip[pos + 32..pos + 34].try_into()?) as usize;
        let local_off = u32::from_le_bytes(zip[pos + 42..pos + 46].try_into()?) as usize;
        let name_end = pos + 46 + name_len;
        ensure!(name_end + extra_len + comment_len <= cd_end, "动图索引越界");
        let name = String::from_utf8_lossy(&zip[pos + 46..name_end]).into_owned();
        pos = name_end + extra_len + comment_len;
        ensure!(local_off + 30 <= zip.len() && &zip[local_off..local_off + 4] == b"PK\x03\x04", "动图本地头损坏");
        let l_name = u16::from_le_bytes(zip[local_off + 26..local_off + 28].try_into()?) as usize;
        let l_extra = u16::from_le_bytes(zip[local_off + 28..local_off + 30].try_into()?) as usize;
        let data_start = local_off + 30 + l_name + l_extra;
        let data_end = data_start.checked_add(comp_size).context("动图数据越界")?;
        ensure!(data_end <= zip.len(), "动图数据截断");
        total_unpacked = total_unpacked.saturating_add(uncomp_size);
        ensure!(total_unpacked <= 48 << 20, "动图解压超过 48 MiB");
        let slice = &zip[data_start..data_end];
        let data = match method {
            0 => slice.to_vec(),
            8 => {
                let mut out = Vec::with_capacity(uncomp_size.min(4 << 20));
                flate2::read::DeflateDecoder::new(slice)
                    .take((uncomp_size as u64).min(48 << 20) + 1)
                    .read_to_end(&mut out)?;
                ensure!(out.len() <= 48 << 20, "动图解压超限");
                out
            }
            _ => bail!("不支持的动图压缩方式"),
        };
        entries.insert(name, data);
    }
    Ok(entries)
}
fn pack_ugoira(zip: &[u8], plan: &[(String, u64)]) -> Result<Vec<u8>> {
    let entries = unpack_zip(zip)?;
    let mut mime = "";
    let mut frames_meta = Vec::with_capacity(plan.len());
    let mut payload = Vec::new();
    for (name, delay) in plan {
        let data = entries.get(name).context("动图缺少帧文件")?;
        let detected = frame_mime(data).context("动图帧格式无效")?;
        if mime.is_empty() {
            mime = detected;
        }
        frames_meta.push(json!({"len": data.len(), "delay": delay}));
        payload.extend_from_slice(data);
    }
    let header = serde_json::to_vec(&json!({"mime": mime, "frames": frames_meta}))?;
    let mut out = Vec::with_capacity(4 + header.len() + payload.len());
    out.extend_from_slice(&(header.len() as u32).to_le_bytes());
    out.extend_from_slice(&header);
    out.extend_from_slice(&payload);
    Ok(out)
}

#[cfg(test)]
mod lib_tests {
    use super::*;
    #[test]
    fn md5_matches_rfc1321() {
        assert_eq!(md5_hex(b""), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(md5_hex(b"abc"), "900150983cd24fb0d6963f7d28e17f72");
    }
    #[tokio::test]
    async fn nosni_route_builds_only_the_direct_clients() {
        let enabled = Settings {
            route: "nosni".into(),
            ..Default::default()
        };
        assert!(clients(&enabled).unwrap().direct.is_some());
        assert!(clients(&Settings::default()).unwrap().direct.is_none());
    }
    #[tokio::test]
    #[ignore = "requires network; validates Engine::fetch through the no-SNI route"]
    async fn engine_fetch_uses_nosni_route_for_pixiv_cdn() -> Result<()> {
        let dir = std::env::temp_dir().join(format!("imtage-nosni-{:x}", rand::random::<u128>()));
        fs::create_dir_all(&dir)?;
        let settings = Settings {
            route: "nosni".into(),
            consent: true,
            ..Default::default()
        };
        let engine = Engine::open(dir.clone(), settings, Arc::new(|_| Ok(json!({}))))?;
        let url = Url::parse(
            "https://i.pximg.net/c/540x540_70/img-master/img/2026/12/10/20/30/25/153072386_p0_master1200.jpg",
        )?;
        let bytes = engine.fetch("pixiv", url, false, 2 << 20, None).await?;
        assert!(bytes.len() > 1000);
        assert_eq!(&bytes[..3], &[0xff, 0xd8, 0xff]);
        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }
    #[tokio::test]
    #[ignore = "requires network; validates Engine::fetch over HTTP/3"]
    async fn engine_fetch_uses_http3_route_for_pixiv_web() -> Result<()> {
        let dir = std::env::temp_dir().join(format!("imtage-h3-{:x}", rand::random::<u128>()));
        fs::create_dir_all(&dir)?;
        let settings = Settings {
            route: "nosni".into(),
            consent: true,
            ..Default::default()
        };
        let engine = Engine::open(dir.clone(), settings, Arc::new(|_| Ok(json!({}))))?;
        let url = Url::parse("https://www.pixiv.net/ranking.php?mode=daily&format=json&p=1")?;
        let bytes = engine.fetch("pixiv", url, false, 2 << 20, None).await?;
        assert!(String::from_utf8_lossy(&bytes).contains("contents"));
        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }
    #[test]
    fn pack_ugoira_store_zip() {
        let frame = b"\xff\xd8\xff\xe0test\xff\xd9";
        let name = b"000000.jpg";
        let mut z = Vec::new();
        // Local file header
        z.extend_from_slice(b"PK\x03\x04");
        z.extend_from_slice(&[20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        z.extend_from_slice(&(frame.len() as u32).to_le_bytes());
        z.extend_from_slice(&(frame.len() as u32).to_le_bytes());
        z.extend_from_slice(&(name.len() as u16).to_le_bytes());
        z.extend_from_slice(&0u16.to_le_bytes());
        z.extend_from_slice(name);
        z.extend_from_slice(frame);
        let cd_off = z.len() as u32;
        // Central directory header
        z.extend_from_slice(b"PK\x01\x02");
        z.extend_from_slice(&[20, 0, 20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        z.extend_from_slice(&(frame.len() as u32).to_le_bytes());
        z.extend_from_slice(&(frame.len() as u32).to_le_bytes());
        z.extend_from_slice(&(name.len() as u16).to_le_bytes());
        z.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        z.extend_from_slice(&0u32.to_le_bytes());
        z.extend_from_slice(name);
        let cd_size = z.len() as u32 - cd_off;
        // EOCD
        z.extend_from_slice(b"PK\x05\x06");
        z.extend_from_slice(&[0, 0, 0, 0, 1, 0, 1, 0]);
        z.extend_from_slice(&cd_size.to_le_bytes());
        z.extend_from_slice(&cd_off.to_le_bytes());
        z.extend_from_slice(&0u16.to_le_bytes());
        let packed = pack_ugoira(&z, &[("000000.jpg".into(), 80)]).unwrap();
        let hlen = u32::from_le_bytes(packed[..4].try_into().unwrap()) as usize;
        let hdr: Value = serde_json::from_slice(&packed[4..4 + hlen]).unwrap();
        assert_eq!(hdr["mime"], "image/jpeg");
        assert_eq!(hdr["frames"][0]["delay"], 80);
        assert_eq!(&packed[4 + hlen..], frame);
    }
}
