//! Private WebView resource handler and pooled loopback HTTP/1.1 client.
//! The WebView never receives the host's bearer token.
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    cmp::Ordering,
    ffi::c_void,
    fs::{self, File},
    io::{BufRead, BufReader, ErrorKind, Read, Write},
    net::{SocketAddr, TcpStream},
    num::NonZeroU16,
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex, OnceLock},
    thread::sleep,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use windows_sys::Win32::{
    Networking::WinHttp::{
        WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest,
        WinHttpQueryDataAvailable, WinHttpQueryHeaders, WinHttpReadData, WinHttpReceiveResponse,
        WinHttpSendRequest, WinHttpSetTimeouts, INTERNET_DEFAULT_HTTPS_PORT,
        WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_FLAG_SECURE, WINHTTP_QUERY_FLAG_NUMBER,
        WINHTTP_QUERY_STATUS_CODE,
    },
    UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
};
use winit::window::Window;
use wry::http::{Method, Request, Response, StatusCode};

const JSON: &str = "application/json; charset=utf-8";
const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const INDEX: &str = include_str!("../web/index.html");
const APP_ICON: &[u8] = include_bytes!("../../../../imTage-assets/imTage-icon.png");
const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
const DISPLAY_VERSION: &str = if cfg!(feature = "rtx4070s") {
    concat!(env!("CARGO_PKG_VERSION"), "-RTX")
} else {
    APP_VERSION
};
const REPO_URL: &str = "https://github.com/luckily-lu/imTage";
const GITHUB_API_HOST: &str = "api.github.com";
const GITHUB_LATEST_RELEASE_PATH: &str = "/repos/luckily-lu/imTage/releases/latest";
const GITHUB_TAGS_PATH: &str = "/repos/luckily-lu/imTage/tags?per_page=20";
const MAX_GITHUB_BODY: usize = 512 * 1024;
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(45);
const LONG_TIMEOUT: Duration = Duration::from_secs(3600);
static PICKER: Mutex<()> = Mutex::new(());
static DROPPED_FOLDER: Mutex<Option<(String, PathBuf)>> = Mutex::new(None);

pub fn remember_drop(id: String, path: PathBuf) {
    *DROPPED_FOLDER.lock().expect("dropped folder") = Some((id, path));
}

pub fn resolve_data_dir() -> Result<PathBuf> {
    if let Some(dir) = std::env::var_os("IMTAGE_DATA_DIR") {
        return Ok(PathBuf::from(dir));
    }
    Ok(std::env::current_exe()?
        .parent()
        .context("无法定位程序目录")?
        .join("imTage-rust-data"))
}

#[derive(Clone)]
pub struct LocalHost {
    addr: SocketAddr,
    auth_header: Arc<str>,
    pool: Arc<Mutex<Vec<TcpStream>>>,
    window: Arc<File>,
}

fn read_http_response(stream: TcpStream, max_body: usize) -> Result<(u16, Vec<u8>, Option<TcpStream>)> {
    let mut reader = BufReader::with_capacity(16 * 1024, stream);
    let mut line = String::new();
    let n = reader.read_line(&mut line)?;
    ensure!(n > 0, "unexpected eof reading status");
    let status: u16 = line
        .split_ascii_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .context("invalid http status line")?;

    let mut content_length: Option<usize> = None;
    let mut chunked = false;
    let mut close = false;
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            bail!("unexpected eof reading headers");
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let v = v.trim();
            if k.eq_ignore_ascii_case("content-length") {
                content_length = v.parse::<usize>().ok();
            } else if k.eq_ignore_ascii_case("transfer-encoding") {
                chunked = v.to_ascii_lowercase().contains("chunked");
            } else if k.eq_ignore_ascii_case("connection") {
                close = v.eq_ignore_ascii_case("close");
            }
        }
    }

    let mut body = if chunked {
        let mut out = Vec::new();
        loop {
            line.clear();
            ensure!(reader.read_line(&mut line)? > 0, "truncated chunk header");
            let size_hex = line.trim().split(';').next().unwrap_or("");
            let size = usize::from_str_radix(size_hex, 16).context("invalid chunk size")?;
            if size == 0 {
                loop {
                    line.clear();
                    if reader.read_line(&mut line)? == 0 || line.trim().is_empty() {
                        break;
                    }
                }
                break;
            }
            ensure!(out.len().saturating_add(size) <= max_body, "图片超出当前设备读取上限");
            let start = out.len();
            out.resize(start + size, 0);
            reader.read_exact(&mut out[start..])?;
            let mut crlf = [0u8; 2];
            reader.read_exact(&mut crlf)?;
        }
        out
    } else if let Some(len) = content_length {
        ensure!(len <= max_body, "图片超出当前设备读取上限");
        let mut out = vec![0u8; len];
        reader.read_exact(&mut out)?;
        out
    } else {
        close = true;
        let mut out = Vec::new();
        reader
            .by_ref()
            .take((max_body as u64).saturating_add(1))
            .read_to_end(&mut out)?;
        ensure!(out.len() <= max_body, "图片超出当前设备读取上限");
        out
    };

    let keep = (!close && (chunked || content_length.is_some())).then(|| reader.into_inner());
    body.shrink_to(body.len());
    Ok((status, body, keep))
}

fn send_http_once(
    mut stream: TcpStream,
    method: &str,
    target: &str,
    auth_header: &str,
    idempotency_key: Option<&str>,
    body: Option<&[u8]>,
    max_body: usize,
    timeout: Duration,
) -> Result<(u16, Vec<u8>, Option<TcpStream>)> {
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(Duration::from_secs(10)))?;
    let mut head = String::with_capacity(192 + target.len());
    use std::fmt::Write as _;
    let _ = write!(
        head,
        "{method} {target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n"
    );
    if !auth_header.is_empty() {
        let _ = write!(head, "Authorization: {auth_header}\r\n");
    }
    if let Some(key) = idempotency_key {
        let _ = write!(head, "Idempotency-Key: {key}\r\n");
    }
    if let Some(bytes) = body {
        let _ = write!(
            head,
            "Content-Type: application/json\r\nContent-Length: {}\r\n\r\n",
            bytes.len()
        );
        stream.write_all(head.as_bytes())?;
        stream.write_all(bytes)?;
    } else {
        head.push_str("\r\n");
        stream.write_all(head.as_bytes())?;
    }
    read_http_response(stream, max_body)
}

impl LocalHost {
    pub fn connect() -> Result<Self> {
        let exe = std::env::current_exe()?;
        let bin = exe.parent().context("无法定位程序目录")?;
        let port = match fs::read_to_string(bin.join("local-port.txt")) {
            Ok(value) => value
                .trim_start_matches('\u{feff}')
                .trim()
                .parse::<NonZeroU16>()
                .context("local-port.txt 必须填写 1 到 65535 之间的端口号")?
                .get(),
            Err(err) if err.kind() == ErrorKind::NotFound => 48760,
            Err(err) => return Err(err).context("无法读取 local-port.txt"),
        };
        let data = resolve_data_dir()?;
        fs::create_dir_all(&data)?;
        let lease = Arc::new(
            File::options()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(data.join("windows.lock"))?,
        );
        lease.lock_shared()?;
        // Serialize simultaneous desktop launches until the first host accepts requests.
        let startup = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(data.join("host-start.lock"))?;
        startup.lock()?;

        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        let token_path = data.join("local-token");
        let probe = |connect_ms: u64| -> std::result::Result<(String, Option<TcpStream>), (bool, String)> {
            let stream = TcpStream::connect_timeout(&addr, Duration::from_millis(connect_ms))
                .map_err(|e| (false, e.to_string()))?;
            let _ = stream.set_nodelay(true);
            let secret = fs::read_to_string(&token_path).map_err(|e| (true, e.to_string()))?;
            let auth = format!("Bearer {}", secret.trim());
            let (status, body, keep) = send_http_once(
                stream,
                "GET",
                "/v1/revision",
                &auth,
                None,
                None,
                64 * 1024,
                Duration::from_secs(4),
            )
            .map_err(|e| (false, e.to_string()))?;
            if status == 200 {
                Ok((auth, keep))
            } else {
                let init = status == 503 || String::from_utf8_lossy(&body).contains("HOST_INITIALIZING");
                Err((init, format!("HTTP {status}")))
            }
        };

        let make = |auth: String, keep: Option<TcpStream>| {
            let mut pool = Vec::with_capacity(16);
            if let Some(s) = keep {
                pool.push(s);
            }
            Self {
                addr,
                auth_header: auth.into(),
                pool: Arc::new(Mutex::new(pool)),
                window: lease.clone(),
            }
        };

        let mut initializing = match probe(15) {
            Ok((auth, keep)) => return Ok(make(auth, keep)),
            Err((init, _)) => init,
        };
        let mut child = if initializing {
            None
        } else {
            Some(
                Command::new(bin.join("imtage-host.exe"))
                    .arg("--data")
                    .arg(&data)
                    .arg("--local-port")
                    .arg(port.to_string())
                    .creation_flags(0x08000000)
                    .spawn()
                    .context("启动图库主机失败")?,
            )
        };
        let start = Instant::now();
        loop {
            match probe(15) {
                Ok((auth, keep)) => return Ok(make(auth, keep)),
                Err((init, _)) => {
                    initializing |= init;
                    if let Some(child) = child.as_mut() {
                        if let Some(status) = child.try_wait()? {
                            bail!("图库主机已退出 ({status})");
                        }
                    }
                    let limit = if initializing {
                        Duration::from_secs(300)
                    } else {
                        Duration::from_secs(20)
                    };
                    if start.elapsed() > limit {
                        if let Some(child) = child.as_mut() {
                            let _ = child.kill();
                            let _ = child.wait();
                        }
                        bail!("图库主机启动超时");
                    }
                }
            }
            sleep(Duration::from_millis(3));
        }
    }

    fn open_stream(&self) -> Result<TcpStream> {
        let stream = TcpStream::connect_timeout(&self.addr, Duration::from_secs(4))?;
        let _ = stream.set_nodelay(true);
        Ok(stream)
    }

    pub fn request_raw(
        &self,
        method: &str,
        target: &str,
        idempotency_key: Option<&str>,
        body: Option<&[u8]>,
        max_body: usize,
        timeout: Duration,
    ) -> Result<(u16, Vec<u8>)> {
        ensure!(target.starts_with("/v1/"), "未知的 API 路径");
        let pooled = self.pool.lock().ok().and_then(|mut p| p.pop());
        let (stream, reused) = match pooled {
            Some(s) => (s, true),
            None => (self.open_stream()?, false),
        };
        let res = send_http_once(
            stream,
            method,
            target,
            &self.auth_header,
            idempotency_key,
            body,
            max_body,
            timeout,
        );
        let (status, bytes, keep) = match res {
            Ok(ok) => ok,
            Err(_) if reused => send_http_once(
                self.open_stream()?,
                method,
                target,
                &self.auth_header,
                idempotency_key,
                body,
                max_body,
                timeout,
            )?,
            Err(err) => return Err(err),
        };
        if let Some(s) = keep {
            if let Ok(mut pool) = self.pool.lock() {
                if pool.len() < 16 {
                    pool.push(s);
                }
            }
        }
        Ok((status, bytes))
    }

    pub fn get_json(&self, target: &str) -> Result<Value> {
        let (status, bytes) = self.request_raw("GET", target, None, None, 64 * 1024 * 1024, DEFAULT_TIMEOUT)?;
        ensure!((200..300).contains(&status), "HTTP {status}");
        Ok(serde_json::from_slice(&bytes)?)
    }

    pub fn keep_running_on_close(&self) -> bool {
        if let Ok(v) = self.get_json("/v1/revision") {
            if let Some(keep) = v["keepRunning"].as_bool() {
                return keep;
            }
        }
        self.get_json("/v1/admin/status")
            .is_ok_and(|v| v["keepRunning"] == true)
    }

    pub fn shutdown(&self) {
        if self.window.unlock().is_err() || self.window.try_lock().is_err() {
            return;
        }
        let stopping = self
            .request_raw("POST", "/v1/admin/shutdown", None, Some(b"{}"), 64 * 1024, Duration::from_secs(4))
            .ok()
            .filter(|(s, _)| *s == 200)
            .and_then(|(_, b)| serde_json::from_slice::<Value>(&b).ok())
            .is_some_and(|v| v["stopping"] == true);
        // The host holds this lease until the database is released. Reconnecting
        // to a closed TCP port can itself take seconds on Windows.
        if stopping {
            let lock = resolve_data_dir().ok().and_then(|dir| File::open(dir.join("host.lock")).ok());
            if let Some(lock) = lock {
                let start = Instant::now();
                while lock.try_lock_shared().is_err() && start.elapsed() < Duration::from_secs(2) {
                    sleep(Duration::from_millis(10));
                }
            }
        }
        let _ = self.window.unlock();
    }
}

macro_rules! assets {
    ( $( $name:literal ),+ ) => {
        fn asset(name: &str) -> Option<&'static [u8]> {
            match name {
                $( $name => Some(include_bytes!(concat!("../web/assets/", $name))), )+
                _ => None,
            }
        }
    };
}

assets!(
    "glisse.css",
    "glisse-engine.js",
    "album.css",
    "sections.css",
    "viewer.css",
    "glass-header.css",
    "settings.css",
    "popover.css",
    "tooltip.css",
    "glass-material.css",
    "search-morph.css",
    "glass-material.js",
    "icons.js",
    "host-library.js",
    "popover.js",
    "tooltip.js",
    "sections.js",
    "viewer.js",
    "actions.js",
    "desktop-settings.js",
    "settings.js",
    "glass-header.js",
    "search-morph.js",
    "album.js",
    "online.js",
    "online.css"
);

fn reply_with_cache(
    status: StatusCode,
    content_type: &str,
    body: Vec<u8>,
    cache_control: &str,
) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("Content-Type", content_type)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", cache_control)
        .header("Content-Security-Policy", CSP)
        .header("Referrer-Policy", "no-referrer")
        .body(body)
        .expect("static response headers")
}

pub(crate) fn reply(status: StatusCode, content_type: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    reply_with_cache(status, content_type, body, "private, no-store")
}

pub(crate) fn json_reply(value: Value) -> Response<Vec<u8>> {
    reply(StatusCode::OK, JSON, value.to_string().into_bytes())
}

pub fn error(status: StatusCode, message: &str) -> Response<Vec<u8>> {
    reply(status, JSON, json!({"error": message}).to_string().into_bytes())
}

fn proxy_json(res: Result<(u16, Vec<u8>)>) -> Response<Vec<u8>> {
    match res {
        Ok((code, body)) => {
            let status = StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_GATEWAY);
            reply(status, JSON, body)
        }
        Err(err) => error(StatusCode::BAD_GATEWAY, &err.to_string()),
    }
}

static DEV_WEB_DIR: OnceLock<Option<PathBuf>> = OnceLock::new();

pub fn dev_web_dir() -> Option<&'static Path> {
    DEV_WEB_DIR
        .get_or_init(|| {
            let raw = std::env::var_os("IMTAGE_WEB_DIR")?;
            let dir = PathBuf::from(raw);
            if dir.join("index.html").is_file() && dir.join("assets").is_dir() {
                Some(dir)
            } else {
                None
            }
        })
        .as_deref()
}

const DEV_LIVE_JS: &str = r#"(() => {
  "use strict";
  const KEY = "__imtage_dev_state";
  const saveState = () => {
    try {
      if (window.ImtageOnline?.isActive?.()) {
        sessionStorage.setItem(KEY, JSON.stringify({
          online: true,
          tab: window.ImtageOnline.tab?.() || "discover",
        }));
      } else {
        sessionStorage.removeItem(KEY);
      }
    } catch {}
  };
  const reloadNow = () => {
    saveState();
    location.reload();
  };
  const raw = sessionStorage.getItem(KEY);
  if (raw) {
    sessionStorage.removeItem(KEY);
    try {
      const saved = JSON.parse(raw);
      if (saved?.online) {
        const restore = async () => {
          try {
            await window.ImtageOnline?.switchMode?.(true);
            if (saved.tab && saved.tab !== "discover") {
              window.ImtageOnline?.navigate?.(saved.tab);
            }
          } catch {}
        };
        if (document.readyState === "complete") void restore();
        else window.addEventListener("load", () => { void restore(); }, { once: true });
      }
    } catch {}
  }
  window.addEventListener("keydown", e => {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "r") {
      e.preventDefault();
      reloadNow();
    }
  }, true);
  let lastCss = "", lastCode = "", busy = false;
  function hotSwapCss(stamp) {
    const links = [...document.querySelectorAll('link[rel="stylesheet"][href]')];
    for (const oldLink of links) {
      const base = oldLink.getAttribute("href").split("?")[0];
      if (!base.startsWith("/assets/")) continue;
      const fresh = oldLink.cloneNode(false);
      fresh.setAttribute("href", base + "?dev=" + stamp);
      fresh.onload = () => oldLink.remove();
      fresh.onerror = () => fresh.remove();
      oldLink.after(fresh);
    }
  }
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const res = await fetch("/desktop/dev/version", { cache: "no-store" });
      if (!res.ok) return;
      const { css, code } = await res.json();
      if (!lastCode) {
        lastCss = css;
        lastCode = code;
        return;
      }
      if (code !== lastCode) {
        reloadNow();
        return;
      }
      if (css !== lastCss) {
        lastCss = css;
        hotSwapCss(Date.now());
      }
    } catch {} finally {
      busy = false;
    }
  }
  void tick();
  setInterval(tick, 550);
})();
"#;

fn fnv_mix(mut hash: u64, bytes: &[u8]) -> u64 {
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn stat_mix(hash: u64, name: &str, path: &Path) -> u64 {
    let Ok(meta) = fs::metadata(path) else {
        return hash;
    };
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0u128, |d| d.as_millis());
    let h = fnv_mix(hash, name.as_bytes());
    let h = fnv_mix(h, &mtime_ms.to_le_bytes());
    fnv_mix(h, &meta.len().to_le_bytes())
}

fn dev_signatures(root: &Path) -> Value {
    let mut css = 0xcbf29ce484222325u64;
    let mut code = stat_mix(0xcbf29ce484222325u64, "index.html", &root.join("index.html"));
    if let Ok(entries) = fs::read_dir(root.join("assets")) {
        let mut files: Vec<(String, PathBuf)> = entries
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().to_str()?.to_owned();
                Some((name, e.path()))
            })
            .collect();
        files.sort_by(|a, b| a.0.cmp(&b.0));
        for (name, path) in files {
            if name.ends_with(".css") {
                css = stat_mix(css, &name, &path);
            } else if name.ends_with(".js") {
                code = stat_mix(code, &name, &path);
            }
        }
    }
    json!({
        "css": format!("{css:016x}"),
        "code": format!("{code:016x}"),
    })
}

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis())
}

fn index_html() -> Vec<u8> {
    if let Some(root) = dev_web_dir() {
        let raw = fs::read_to_string(root.join("index.html")).unwrap_or_else(|_| INDEX.to_owned());
        let stamp = now_millis();
        return raw
            .replace(
                "<html lang=\"zh-CN\">",
                &format!(
                    "<html lang=\"zh-CN\" class=\"win-frameless\" data-maximized=\"false\" data-app-version=\"{DISPLAY_VERSION}\" data-dev-live=\"true\">"
                ),
            )
            .replace("./assets/", "/assets/")
            .replace(".css\"", &format!(".css?dev={stamp}\""))
            .replace(".js\"", &format!(".js?dev={stamp}\""))
            .replace(
                "</head>",
                "  <script defer src=\"/assets/__dev-live.js\"></script>\n</head>",
            )
            .into_bytes();
    }
    INDEX
        .replace(
            "<html lang=\"zh-CN\">",
            &format!(
                "<html lang=\"zh-CN\" class=\"win-frameless\" data-maximized=\"false\" data-app-version=\"{DISPLAY_VERSION}\">"
            ),
        )
        .replace("./assets/", "/assets/")
        .replace(".css\"", &format!(".css?v={DISPLAY_VERSION}-ol5\""))
        .replace(".js\"", &format!(".js?v={DISPLAY_VERSION}-ol5\""))
        .into_bytes()
}

/// Synchronously serves embedded static document and assets with zero thread hops.
/// When IMTAGE_WEB_DIR is configured for rapid local development, reads HTML/CSS/JS live from disk.
pub fn try_static(request: &Request<Vec<u8>>) -> Option<Response<Vec<u8>>> {
    if *request.method() != Method::GET {
        return None;
    }
    let path = request.uri().path();
    if let Some(root) = dev_web_dir() {
        if path == "/desktop/dev/version" {
            return Some(json_reply(dev_signatures(root)));
        }
        if path == "/assets/__dev-live.js" {
            return Some(reply(
                StatusCode::OK,
                "text/javascript; charset=utf-8",
                DEV_LIVE_JS.as_bytes().to_vec(),
            ));
        }
    }
    if matches!(path, "/" | "/index.html") {
        return Some(reply(StatusCode::OK, "text/html; charset=utf-8", index_html()));
    }
    if path == "/assets/app-icon.png" {
        return Some(reply_with_cache(
            StatusCode::OK,
            "image/png",
            APP_ICON.to_vec(),
            "private, max-age=31536000, immutable",
        ));
    }
    let name = path.strip_prefix("/assets/")?;
    if let Some(root) = dev_web_dir() {
        if !name.is_empty()
            && !name.contains(['/', '\\', ':'])
            && !name.contains("..")
            && (name.ends_with(".css")
                || name.ends_with(".js")
                || name.ends_with(".png")
                || name.ends_with(".svg")
                || name.ends_with(".webp"))
        {
            if let Ok(bytes) = fs::read(root.join("assets").join(name)) {
                let mime = if name.ends_with(".css") {
                    "text/css; charset=utf-8"
                } else if name.ends_with(".js") {
                    "text/javascript; charset=utf-8"
                } else if name.ends_with(".png") {
                    "image/png"
                } else if name.ends_with(".svg") {
                    "image/svg+xml"
                } else {
                    "image/webp"
                };
                return Some(reply(StatusCode::OK, mime, bytes));
            }
        }
    }
    let bytes = asset(name)?;
    let mime = if name.ends_with(".css") {
        "text/css"
    } else {
        "text/javascript"
    };
    Some(reply_with_cache(
        StatusCode::OK,
        mime,
        bytes.to_vec(),
        "private, max-age=31536000, immutable",
    ))
}

pub(crate) fn pick_folder(owner: &Window, title: &str) -> std::result::Result<Option<PathBuf>, Response<Vec<u8>>> {
    let Ok(_guard) = PICKER.try_lock() else {
        return Err(error(StatusCode::CONFLICT, "目录选择窗口已经打开"));
    };
    Ok(rfd::FileDialog::new()
        .set_parent(owner)
        .set_title(title)
        .pick_folder())
}

fn get(client: &LocalHost, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let path = request.uri().path();
    let target = request.uri().path_and_query().map_or(path, |p| p.as_str());
    let allowed_query = matches!(
        path,
        "/v1/photos"
            | "/v1/photos/count"
            | "/v1/tags"
            | "/v1/folders"
            | "/v1/revision"
            | "/v1/admin/status"
            | "/v1/admin/tasks"
            | "/v1/admin/tagging"
    );
    if !allowed_query {
        let Some(rest) = path.strip_prefix("/v1/photos/") else {
            return error(StatusCode::NOT_FOUND, "未知资源");
        };
        let (id, kind) = rest.split_once('/').unwrap_or((rest, ""));
        if id.is_empty() || !id.bytes().all(|c| c.is_ascii_digit()) {
            return error(StatusCode::NOT_FOUND, "无效照片");
        }
        if !kind.is_empty() {
            let limit = match kind {
                "thumb" => 1024 * 1024,
                "preview" => 12 * 1024 * 1024,
                "region" => 32 * 1024 * 1024,
                "original" => 256 * 1024 * 1024,
                _ => return error(StatusCode::NOT_FOUND, "未知照片资源"),
            };
            return match client.request_raw("GET", target, None, None, limit, DEFAULT_TIMEOUT) {
                Ok((200, bytes)) => {
                    let mime = if matches!(kind, "thumb" | "preview") || bytes.get(8..12) == Some(b"WEBP") {
                        "image/webp"
                    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
                        "image/png"
                    } else {
                        "image/jpeg"
                    };
                    let versioned = request.uri().query().is_some_and(|q| {
                        q.split('&')
                            .filter_map(|p| p.strip_prefix("v="))
                            .any(|v| !v.is_empty() && v != "0")
                    });
                    let cache_ctrl = if versioned && kind != "region" {
                        "private, max-age=3600"
                    } else {
                        "private, no-store"
                    };
                    reply_with_cache(StatusCode::OK, mime, bytes, cache_ctrl)
                }
                other => proxy_json(other),
            };
        }
    }
    proxy_json(client.request_raw("GET", target, None, None, 64 * 1024 * 1024, DEFAULT_TIMEOUT))
}

fn post(client: &LocalHost, request: &Request<Vec<u8>>, owner: &Window) -> Response<Vec<u8>> {
    if request.body().len() > 1024 * 1024 {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "请求过大");
    }
    let path = request.uri().path();
    // Fast zero-reparse pass-through for standard JSON API routes.
    match path {
        "/v1/actions"
        | "/v1/admin/artwork"
        | "/v1/query/cancel"
        | "/v1/admin/settings"
        | "/v1/admin/pair-code"
        | "/v1/admin/revoke"
        | "/v1/admin/tagging/start"
        | "/v1/admin/tagging/pause"
        | "/v1/admin/tagging/retry-failed"
        | "/v1/admin/tagging/retag"
        | "/v1/admin/tasks/cancel"
        | "/v1/admin/tasks/clear"
        | "/v1/admin/sources/update"
        | "/v1/admin/sources/remove"
        | "/v1/admin/archived/purge"
        | "/v1/admin/thumbs/clear-missing"
        | "/v1/admin/thumbs/clear" => {
            let key = match request.headers().get("Idempotency-Key") {
                Some(h) => match h.to_str() {
                    Ok(s) => Some(s),
                    Err(_) => return error(StatusCode::BAD_REQUEST, "操作编号无效"),
                },
                None => None,
            };
            let timeout = if path == "/v1/admin/thumbs/clear-missing" {
                LONG_TIMEOUT
            } else {
                DEFAULT_TIMEOUT
            };
            let res = client.request_raw(
                "POST",
                path,
                key,
                Some(request.body()),
                64 * 1024 * 1024,
                timeout,
            );
            if path == "/v1/actions" {
                if let Ok((200, ref body)) = res {
                    if body.windows(9).any(|w| w == b"pixivSync") {
                        if let Ok(parsed) = serde_json::from_slice::<Value>(body) {
                            if let Some(arr) = parsed["pixivSync"].as_array() {
                                let pairs: Vec<(String, bool)> = arr
                                    .iter()
                                    .filter_map(|v| {
                                        let remote = v["remote"].as_str()?.trim();
                                        let val = v["value"].as_bool()?;
                                        (!remote.is_empty()).then(|| (remote.to_owned(), val))
                                    })
                                    .collect();
                                if !pairs.is_empty() {
                                    crate::online::note_pixiv_bookmarks(client.clone(), pairs);
                                }
                            }
                        }
                    }
                }
            }
            return proxy_json(res);
        }
        _ => {}
    }

    let value = match serde_json::from_slice::<Value>(request.body()) {
        Ok(v) if v.is_object() => v,
        _ => return error(StatusCode::BAD_REQUEST, "需要 JSON 对象"),
    };
    let forward = |target: &str, payload: Value| {
        let bytes = payload.to_string().into_bytes();
        proxy_json(client.request_raw("POST", target, None, Some(&bytes), 64 * 1024 * 1024, DEFAULT_TIMEOUT))
    };

    match path {
        "/desktop/import-drop" => {
            let dir = {
                let mut pending = DROPPED_FOLDER.lock().expect("dropped folder");
                let Some((ticket, _)) = pending.as_ref() else {
                    return error(StatusCode::CONFLICT, "请重新拖入要导入的文件夹");
                };
                if value["id"].as_str() != Some(ticket.as_str()) {
                    return error(StatusCode::CONFLICT, "拖入的文件夹已更改");
                }
                pending.take().expect("current drop").1
            };
            forward(
                "/v1/admin/import",
                json!({"path": dir, "autoTag": value["autoTag"].as_bool().unwrap_or(true)}),
            )
        }
        "/desktop/import-folder" => match pick_folder(owner, "选择要导入的照片文件夹") {
            Ok(Some(dir)) => forward(
                "/v1/admin/import",
                json!({"path": dir, "autoTag": value["autoTag"].as_bool().unwrap_or(true)}),
            ),
            Ok(None) => json_reply(json!({"cancelled": true})),
            Err(resp) => resp,
        },
        "/desktop/relocate-source" => {
            let Some(id) = value["sourceId"].as_str().or_else(|| value["id"].as_str()) else {
                return error(StatusCode::BAD_REQUEST, "缺少来源 ID");
            };
            match pick_folder(owner, "选择迁移后的文件夹") {
                Ok(Some(dir)) => forward("/v1/admin/sources/relocate", json!({"sourceId": id, "path": dir})),
                Ok(None) => json_reply(json!({"cancelled": true})),
                Err(resp) => resp,
            }
        }
        "/desktop/open-folder" => {
            let resolved = if value["target"].as_str() == Some("dataDir") {
                client.get_json("/v1/admin/status").and_then(|s| {
                    s["dataDir"]
                        .as_str()
                        .map(str::to_owned)
                        .context("图库路径不可用")
                })
            } else if let Some(id) = value["sourceId"].as_str().or_else(|| value["id"].as_str()) {
                client.get_json("/v1/admin/tasks").and_then(|t| {
                    t["sources"]
                        .as_array()
                        .and_then(|arr| arr.iter().find(|s| s["id"].as_str() == Some(id)))
                        .and_then(|s| s["path"].as_str())
                        .map(str::to_owned)
                        .context("未找到该文件夹来源")
                })
            } else {
                return error(StatusCode::BAD_REQUEST, "请指定要打开的目录");
            };
            let raw = match resolved {
                Ok(p) => p,
                Err(e) => return error(StatusCode::BAD_GATEWAY, &e.to_string()),
            };
            let clean = if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
                format!(r"\\{unc}")
            } else if let Some(local) = raw.strip_prefix(r"\\?\") {
                local.to_owned()
            } else {
                raw
            };
            let target = std::path::Path::new(&clean);
            if !target.is_dir() {
                return error(StatusCode::BAD_REQUEST, "文件夹当前不存在或无法访问");
            }
            if let Err(e) = Command::new("explorer.exe").arg(target).spawn() {
                return error(StatusCode::INTERNAL_SERVER_ERROR, &format!("无法打开资源管理器：{e}"));
            }
            json_reply(json!({"ok": true}))
        }
        "/v1/admin/rescan" => {
            if value["all"] == true {
                forward(path, json!({"all": true}))
            } else {
                let Some(id) = value["sourceId"].as_str().or_else(|| value["id"].as_str()) else {
                    return error(StatusCode::BAD_REQUEST, "请选择已导入的文件夹");
                };
                let mut body = json!({"sourceId": id});
                if let Some(tag) = value["autoTag"].as_bool() {
                    body["autoTag"] = json!(tag);
                }
                forward(path, body)
            }
        }
        "/desktop/open-url" => {
            let Some(url) = value["url"].as_str() else {
                return error(StatusCode::BAD_REQUEST, "请提供要打开的链接");
            };
            match open_external_url(url) {
                Ok(()) => json_reply(json!({"ok": true})),
                Err(msg) => error(StatusCode::BAD_REQUEST, &msg),
            }
        }
        "/desktop/check-update" => match check_github_update() {
            Ok(payload) => json_reply(payload),
            Err((status, msg)) => error(status, &msg),
        },
        _ => error(StatusCode::NOT_FOUND, "未知操作"),
    }
}

struct WinHttpHandle(*mut c_void);
impl Drop for WinHttpHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                WinHttpCloseHandle(self.0);
            }
        }
    }
}

fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn validate_external_url(raw: &str) -> Result<&str, &'static str> {
    if matches!(
        raw,
        "https://huggingface.co/cella110n/cl_tagger_v2"
            | "https://huggingface.co/cella110n/cl_tagger_v2/blob/main/LICENSE.md"
    ) {
        return Ok(raw);
    }
    if raw.is_empty() || raw.chars().any(|c| c.is_control() || c.is_whitespace() || c == '\\') {
        return Err("无效的外部链接");
    }
    if raw == REPO_URL {
        return Ok(raw);
    }
    let Some(rest) = raw.strip_prefix("https://github.com/luckily-lu/imTage/") else {
        return Err("仅允许打开项目源站和模型官方页面");
    };
    if rest.split(['/', '?', '#']).any(|seg| seg == "..") {
        return Err("无效的外部链接");
    }
    Ok(raw)
}

fn open_external_url(raw: &str) -> Result<(), String> {
    let target_url = validate_external_url(raw).map_err(str::to_owned)?;
    let verb = to_wide("open");
    let target = to_wide(target_url);
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            target.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if (result as isize) <= 32 {
        return Err("无法调用系统默认浏览器打开链接".to_owned());
    }
    Ok(())
}

fn winhttp_get(connect: *mut c_void, path: &str) -> Result<(u16, Vec<u8>), String> {
    let verb = to_wide("GET");
    let object = to_wide(path);
    let headers = to_wide("Accept: application/vnd.github+json\r\nX-GitHub-Api-Version: 2022-11-28\r\n");
    unsafe {
        let req = WinHttpHandle(WinHttpOpenRequest(
            connect,
            verb.as_ptr(),
            object.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            WINHTTP_FLAG_SECURE,
        ));
        if req.0.is_null() {
            return Err("无法创建 GitHub 更新请求".to_owned());
        }
        let header_len = headers.len().saturating_sub(1) as u32;
        if WinHttpSendRequest(req.0, headers.as_ptr(), header_len, std::ptr::null(), 0, 0, 0) == 0
            || WinHttpReceiveResponse(req.0, std::ptr::null_mut()) == 0
        {
            return Err("无法连接 GitHub，请检查网络或代理设置后重试".to_owned());
        }
        let mut status: u32 = 0;
        let mut status_len = std::mem::size_of::<u32>() as u32;
        if WinHttpQueryHeaders(
            req.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            std::ptr::null(),
            (&mut status as *mut u32).cast(),
            &mut status_len,
            std::ptr::null_mut(),
        ) == 0
        {
            return Err("读取 GitHub 响应状态失败".to_owned());
        }
        let mut body = Vec::new();
        let mut chunk = [0u8; 16 * 1024];
        loop {
            let mut avail: u32 = 0;
            if WinHttpQueryDataAvailable(req.0, &mut avail) == 0 {
                return Err("读取 GitHub 响应内容失败".to_owned());
            }
            if avail == 0 {
                break;
            }
            let to_read = (avail as usize).min(MAX_GITHUB_BODY.saturating_sub(body.len())).min(chunk.len());
            if to_read == 0 {
                break;
            }
            let mut read: u32 = 0;
            if WinHttpReadData(req.0, chunk.as_mut_ptr().cast(), to_read as u32, &mut read) == 0 {
                return Err("读取 GitHub 响应内容失败".to_owned());
            }
            if read == 0 {
                break;
            }
            body.extend_from_slice(&chunk[..read as usize]);
        }
        Ok((status as u16, body))
    }
}

fn clean_version(raw: &str) -> &str {
    let trimmed = raw.trim();
    trimmed.strip_prefix(['v', 'V']).unwrap_or(trimmed)
}

fn parse_semver(raw: &str) -> Option<(u64, u64, u64, bool)> {
    let cleaned = clean_version(raw);
    if cleaned.is_empty() {
        return None;
    }
    let without_build = cleaned.split('+').next().unwrap_or(cleaned);
    let (core, is_stable) = match without_build.split_once('-') {
        Some((v, _)) => (v, false),
        None => (without_build, true),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = match parts.next() {
        Some(p) => p.parse::<u64>().ok()?,
        None => 0,
    };
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch, is_stable))
}

fn compare_versions(candidate: &str, current: &str) -> Option<Ordering> {
    Some(parse_semver(candidate)?.cmp(&parse_semver(current)?))
}

fn summarize_notes(body: &str) -> String {
    let joined = body
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .take(3)
        .collect::<Vec<_>>()
        .join("\n");
    let mut out: String = joined.chars().take(220).collect();
    if joined.chars().count() > 220 {
        out.push('…');
    }
    out
}

fn update_none(message: &str) -> Value {
    json!({
        "currentVersion": DISPLAY_VERSION,
        "latestVersion": Value::Null,
        "hasUpdate": false,
        "noRelease": true,
        "repoUrl": REPO_URL,
        "releaseUrl": REPO_URL,
        "message": message,
        "source": "none"
    })
}

fn update_found(
    latest: &str,
    release_url: &str,
    release_name: &str,
    published_at: &str,
    notes: &str,
    source: &str,
) -> Value {
    json!({
        "currentVersion": DISPLAY_VERSION,
        "latestVersion": latest,
        "hasUpdate": compare_versions(latest, APP_VERSION) == Some(Ordering::Greater),
        "noRelease": false,
        "repoUrl": REPO_URL,
        "releaseUrl": release_url,
        "releaseName": release_name,
        "publishedAt": published_at,
        "notes": notes,
        "source": source
    })
}

fn check_github_update() -> Result<Value, (StatusCode, String)> {
    const RATE_LIMIT_MSG: &str = "GitHub API 访问受限，请稍后再试或直接打开源站查看";
    let agent = to_wide(&format!("imTage/{APP_VERSION}"));
    let host = to_wide(GITHUB_API_HOST);
    let (_session, connect) = unsafe {
        let session = WinHttpHandle(WinHttpOpen(
            agent.as_ptr(),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            std::ptr::null(),
            std::ptr::null(),
            0,
        ));
        if session.0.is_null() {
            return Err((StatusCode::BAD_GATEWAY, "无法初始化网络请求，请稍后重试".to_owned()));
        }
        WinHttpSetTimeouts(session.0, 5_000, 6_000, 6_000, 10_000);
        let connect = WinHttpHandle(WinHttpConnect(
            session.0,
            host.as_ptr(),
            INTERNET_DEFAULT_HTTPS_PORT,
            0,
        ));
        if connect.0.is_null() {
            return Err((StatusCode::BAD_GATEWAY, "无法连接 GitHub，请检查网络或代理设置后重试".to_owned()));
        }
        (session, connect)
    };

    let (status, body) =
        winhttp_get(connect.0, GITHUB_LATEST_RELEASE_PATH).map_err(|m| (StatusCode::BAD_GATEWAY, m))?;
    match status {
        200 => {
            let data: Value = serde_json::from_slice(&body)
                .map_err(|_| (StatusCode::BAD_GATEWAY, "GitHub 响应格式异常".to_owned()))?;
            if let Some(tag_name) = data["tag_name"].as_str().filter(|s| !s.trim().is_empty()) {
                let latest = clean_version(tag_name);
                let url = data["html_url"].as_str().and_then(|u| validate_external_url(u).ok()).unwrap_or(REPO_URL);
                let name = data["name"].as_str().filter(|s| !s.trim().is_empty()).unwrap_or(tag_name);
                let notes = data["body"].as_str().map(summarize_notes).unwrap_or_default();
                return Ok(update_found(
                    latest,
                    url,
                    name,
                    data["published_at"].as_str().unwrap_or(""),
                    &notes,
                    "release",
                ));
            }
        }
        403 | 429 => return Err((StatusCode::TOO_MANY_REQUESTS, RATE_LIMIT_MSG.to_owned())),
        404 => {}
        _ => return Err((StatusCode::BAD_GATEWAY, format!("GitHub 返回异常状态（HTTP {status}）"))),
    }

    let (tag_status, tag_body) =
        winhttp_get(connect.0, GITHUB_TAGS_PATH).map_err(|m| (StatusCode::BAD_GATEWAY, m))?;
    match tag_status {
        200 => {
            let items: Value = serde_json::from_slice(&tag_body)
                .map_err(|_| (StatusCode::BAD_GATEWAY, "GitHub 标签响应格式异常".to_owned()))?;
            let best = items.as_array().and_then(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        let name = item["name"].as_str()?;
                        Some((parse_semver(name)?, name))
                    })
                    .max_by(|a, b| a.0.cmp(&b.0))
            });
            if let Some((_, tag_name)) = best {
                let candidate_url = format!("{REPO_URL}/releases/tag/{tag_name}");
                return Ok(update_found(
                    clean_version(tag_name),
                    validate_external_url(&candidate_url).unwrap_or(REPO_URL),
                    tag_name,
                    "",
                    "",
                    "tag",
                ));
            }
            Ok(update_none("源站暂未发布发行版"))
        }
        403 | 429 => Err((StatusCode::TOO_MANY_REQUESTS, RATE_LIMIT_MSG.to_owned())),
        404 => Ok(update_none("暂未获取到远程发行版（仓库可能尚未发布版本或为私有）")),
        _ => Err((StatusCode::BAD_GATEWAY, format!("GitHub 返回异常状态（HTTP {tag_status}）"))),
    }
}

pub fn handle(client: &LocalHost, request: Request<Vec<u8>>, owner: &Window) -> Response<Vec<u8>> {
    match *request.method() {
        Method::GET => get(client, &request),
        Method::POST => post(client, &request, owner),
        _ => error(StatusCode::METHOD_NOT_ALLOWED, "不支持的请求方式"),
    }
}

#[cfg(test)]
mod tests {
    use super::{compare_versions, validate_external_url};
    use std::cmp::Ordering;

    #[test]
    fn semver_comparison() {
        assert_eq!(compare_versions("1.0.12", "1.0.12"), Some(Ordering::Equal));
        assert_eq!(compare_versions("v1.0.13", "1.0.12"), Some(Ordering::Greater));
        assert_eq!(compare_versions("1.0.2", "1.0.12"), Some(Ordering::Less));
        assert_eq!(compare_versions("1.1.0", "1.0.12"), Some(Ordering::Greater));
        assert_eq!(compare_versions("1.0.12-rc.1", "1.0.12"), Some(Ordering::Less));
    }

    #[test]
    fn external_url_allowlist() {
        assert!(validate_external_url("https://github.com/luckily-lu/imTage").is_ok());
        assert!(
            validate_external_url("https://github.com/luckily-lu/imTage/releases/tag/v1.0.13")
                .is_ok()
        );
        assert!(validate_external_url("http://github.com/luckily-lu/imTage").is_err());
        assert!(validate_external_url("https://example.com/luckily-lu/imTage").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("https://github.com/luckily-lu/imTage\n").is_err());
        assert!(validate_external_url("https://github.com/luckily-lu/imTage foo").is_err());
    }
}
