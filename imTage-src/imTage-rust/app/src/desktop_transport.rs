//! Private WebView resource handler. The WebView never receives the host's bearer token.
use imtage_client::Client;
use serde_json::{json, Value};
use std::{cmp::Ordering, ffi::c_void, path::PathBuf, sync::Mutex};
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
const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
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
static PICKER: Mutex<()> = Mutex::new(());
// Each process owns one album window. Only an Explorer drop can supply this path.
static DROPPED_FOLDER: Mutex<Option<(String, PathBuf)>> = Mutex::new(None);

pub fn remember_drop(id: String, path: PathBuf) {
    *DROPPED_FOLDER.lock().expect("dropped folder") = Some((id, path));
}

macro_rules! assets {
    ( $( $name:literal ),+ ) => {
        fn asset(name: &str) -> Option<&'static [u8]> {
            match name {
                $( $name => Some(include_bytes!(concat!(
                    "../web/assets/", $name
                ))), )+
                _ => None,
            }
        }
    };
}

assets!(
    "album.css",
    "sections.css",
    "viewer.css",
    "glass-header.css",
    "settings.css",
    "popover.css",
    "glass-material.css",
    "search-morph.css",
    "glass-material.js",
    "icons.js",
    "host-library.js",
    "popover.js",
    "sections.js",
    "viewer.js",
    "actions.js",
    "desktop-settings.js",
    "settings.js",
    "glass-header.js",
    "search-morph.js",
    "album.js"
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

fn reply(status: StatusCode, content_type: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    reply_with_cache(status, content_type, body, "private, no-store")
}

fn json_reply(value: Value) -> Response<Vec<u8>> {
    reply(StatusCode::OK, JSON, value.to_string().into_bytes())
}

fn error(status: StatusCode, message: &str) -> Response<Vec<u8>> {
    reply(
        status,
        JSON,
        json!({"error":message}).to_string().into_bytes(),
    )
}

fn host_error(failure: anyhow::Error) -> Response<Vec<u8>> {
    // Client::checked preserves the upstream HTTP status and its JSON error message.
    let text = failure.to_string();
    if let Some((status, message)) = text.strip_prefix("HTTP ").and_then(|s| s.split_once(" · ")) {
        if let Ok(code) = StatusCode::from_bytes(status.as_bytes()) {
            let message =
                serde_json::from_str::<String>(message).unwrap_or_else(|_| message.into());
            return error(code, &message);
        }
    }
    error(StatusCode::BAD_GATEWAY, &text)
}

fn index() -> Response<Vec<u8>> {
    // The preview markup is shared. Its standalone file policy and synthetic data are replaced
    // with our HTTP response policy and live host source. No path is resolved against disk.
    let html = INDEX.lines()
        .filter(|line| !line.contains("http-equiv=\"Content-Security-Policy\""))
        .collect::<Vec<_>>()
        .join("\n")
        .replace(
            "<html lang=\"zh-CN\">",
            &format!("<html lang=\"zh-CN\" class=\"win-frameless\" data-maximized=\"false\" data-app-version=\"{DISPLAY_VERSION}\">"),
        )
        .replace("./assets/", "/assets/")
        .replace("/assets/media.js", "/assets/host-library.js")
        .replace(
            "<script defer src=\"/assets/settings.js\"></script>",
            "<script defer src=\"/assets/desktop-settings.js\"></script>\n  <script defer src=\"/assets/settings.js\"></script>",
        );
    reply(
        StatusCode::OK,
        "text/html; charset=utf-8",
        html.into_bytes(),
    )
}

fn get(client: &Client, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let path = request.uri().path();
    if matches!(path, "/" | "/index.html") {
        return index();
    }
    if path == "/assets/app-icon.png" {
        return reply_with_cache(
            StatusCode::OK,
            "image/png",
            APP_ICON.to_vec(),
            "private, max-age=86400",
        );
    }
    if let Some(name) = path.strip_prefix("/assets/") {
        if let Some(bytes) = asset(name) {
            let mime = if name.ends_with(".css") {
                "text/css"
            } else {
                "text/javascript"
            };
            return reply(StatusCode::OK, mime, bytes.to_vec());
        }
    }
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
            | "/v1/admin/thumbs/rebuild"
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
                "preview" => 4 * 1024 * 1024,
                "original" => 128 * 1024 * 1024,
                _ => return error(StatusCode::NOT_FOUND, "未知照片资源"),
            };
            return match client.bytes_limited(path, limit) {
                Ok(bytes) => {
                    let mime = if matches!(kind, "thumb" | "preview") {
                        "image/webp"
                    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
                        "image/png"
                    } else {
                        "image/jpeg"
                    };
                    let versioned_thumb = matches!(kind, "thumb" | "preview")
                        && request.uri().query().is_some_and(|q| {
                            q.split('&')
                                .filter_map(|p| p.strip_prefix("v="))
                                .any(|v| !v.is_empty() && v != "0")
                        });
                    let cache_ctrl = if versioned_thumb {
                        "private, max-age=3600"
                    } else {
                        "private, no-store"
                    };
                    reply_with_cache(StatusCode::OK, mime, bytes, cache_ctrl)
                }
                Err(e) => host_error(e),
            };
        }
    }
    client
        .get(target)
        .map(json_reply)
        .unwrap_or_else(host_error)
}

fn post(client: &Client, request: &Request<Vec<u8>>, owner: &Window) -> Response<Vec<u8>> {
    if request.body().len() > 1024 * 1024 {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "请求过大");
    }
    let value = match serde_json::from_slice::<Value>(request.body()) {
        Ok(v) if v.is_object() => v,
        _ => return error(StatusCode::BAD_REQUEST, "需要 JSON 对象"),
    };
    let path = request.uri().path();
    let result = match path {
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
            client.post(
                "/v1/admin/import",
                json!({"path":dir,"autoTag":value["autoTag"].as_bool().unwrap_or(true)}),
            )
        }
        "/desktop/import-folder" => {
            let Ok(_guard) = PICKER.try_lock() else {
                return error(StatusCode::CONFLICT, "目录选择窗口已经打开");
            };
            let Some(dir) = rfd::FileDialog::new()
                .set_parent(owner)
                .set_title("选择要导入的照片文件夹")
                .pick_folder()
            else {
                return json_reply(json!({"cancelled":true}));
            };
            client.post(
                "/v1/admin/import",
                json!({"path":dir,"autoTag":value["autoTag"].as_bool().unwrap_or(true)}),
            )
        }
        "/desktop/relocate-source" => {
            let Some(id) = value["sourceId"].as_str().or_else(|| value["id"].as_str()) else {
                return error(StatusCode::BAD_REQUEST, "缺少来源 ID");
            };
            let Ok(_guard) = PICKER.try_lock() else {
                return error(StatusCode::CONFLICT, "目录选择窗口已经打开");
            };
            let Some(dir) = rfd::FileDialog::new()
                .set_parent(owner)
                .set_title("选择迁移后的文件夹")
                .pick_folder()
            else {
                return json_reply(json!({"cancelled":true}));
            };
            client.post("/v1/admin/sources/relocate", json!({"sourceId":id,"path":dir}))
        }
        "/desktop/open-folder" => {
            let resolved = if value["target"].as_str() == Some("dataDir") {
                client
                    .get("/v1/admin/status")
                    .and_then(|s| s["dataDir"].as_str().map(str::to_owned).ok_or_else(|| anyhow::anyhow!("图库路径不可用")))
            } else if let Some(id) = value["sourceId"].as_str().or_else(|| value["id"].as_str()) {
                client.get("/v1/admin/tasks").and_then(|t| {
                    t["sources"]
                        .as_array()
                        .and_then(|arr| arr.iter().find(|s| s["id"].as_str() == Some(id)))
                        .and_then(|s| s["path"].as_str())
                        .map(str::to_owned)
                        .ok_or_else(|| anyhow::anyhow!("未找到该文件夹来源"))
                })
            } else {
                return error(StatusCode::BAD_REQUEST, "请指定要打开的目录");
            };
            let raw = match resolved {
                Ok(p) => p,
                Err(e) => return host_error(e),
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
            if let Err(e) = std::process::Command::new("explorer.exe").arg(target).spawn() {
                return error(StatusCode::INTERNAL_SERVER_ERROR, &format!("无法打开资源管理器：{e}"));
            }
            return json_reply(json!({"ok":true}));
        }
        "/v1/admin/rescan" => {
            if value["all"] == true {
                client.post(path, json!({"all":true}))
            } else {
                let Some(id) = value["sourceId"].as_str().or_else(|| value["id"].as_str()) else {
                    return error(StatusCode::BAD_REQUEST, "请选择已导入的文件夹");
                };
                let mut body = json!({"sourceId":id});
                if let Some(tag) = value["autoTag"].as_bool() {
                    body["autoTag"] = json!(tag);
                }
                client.post(path, body)
            }
        }
        "/v1/actions" => {
            if let Some(key) = request.headers().get("Idempotency-Key") {
                let Ok(key) = key.to_str() else {
                    return error(StatusCode::BAD_REQUEST, "操作编号无效");
                };
                client.post_with_key(path, key, &value)
            } else {
                client.post(path, value)
            }
        }
        "/v1/admin/settings"
        | "/v1/admin/pair-code"
        | "/v1/admin/revoke"
        | "/v1/admin/tagging/start"
        | "/v1/admin/tagging/pause"
        | "/v1/admin/tagging/retry-failed"
        | "/v1/admin/tagging/retag"
        | "/v1/admin/tasks/cancel"
        | "/v1/admin/sources/update"
        | "/v1/admin/sources/remove"
        | "/v1/admin/archived/purge"
        | "/v1/admin/thumbs/rebuild/start"
        | "/v1/admin/thumbs/rebuild/pause"
        | "/v1/admin/thumbs/prune" => {
            client.post(path, value)
        }
        "/desktop/open-url" => {
            let Some(url) = value["url"].as_str() else {
                return error(StatusCode::BAD_REQUEST, "请提供要打开的链接");
            };
            return match open_external_url(url) {
                Ok(()) => json_reply(json!({"ok": true})),
                Err(msg) => error(StatusCode::BAD_REQUEST, &msg),
            };
        }
        "/desktop/check-update" => {
            return match check_github_update() {
                Ok(payload) => json_reply(payload),
                Err((status, msg)) => error(status, &msg),
            };
        }
        _ => return error(StatusCode::NOT_FOUND, "未知操作"),
    };
    result.map(json_reply).unwrap_or_else(host_error)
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
    if matches!(raw, "https://huggingface.co/cella110n/cl_tagger_v2" | "https://huggingface.co/cella110n/cl_tagger_v2/blob/main/LICENSE.md") {
        return Ok(raw);
    }
    if raw.is_empty() || raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("无效的外部链接");
    }
    if raw != REPO_URL && !raw.starts_with(&format!("{REPO_URL}/")) {
        return Err("仅允许打开项目源站和模型官方页面");
    }
    let parsed = url::Url::parse(raw).map_err(|_| "无效的外部链接")?;
    if parsed.scheme() != "https"
        || parsed.host_str() != Some("github.com")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || (parsed.path() != "/luckily-lu/imTage"
            && !parsed.path().starts_with("/luckily-lu/imTage/"))
    {
        return Err("仅允许打开项目源站和模型官方页面");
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

fn winhttp_github_get(path: &str) -> Result<(u16, Vec<u8>), String> {
    let agent = to_wide(&format!("imTage/{APP_VERSION}"));
    let host = to_wide(GITHUB_API_HOST);
    let verb = to_wide("GET");
    let object = to_wide(path);
    let headers =
        to_wide("Accept: application/vnd.github+json\r\nX-GitHub-Api-Version: 2022-11-28\r\n");

    unsafe {
        let session = WinHttpHandle(WinHttpOpen(
            agent.as_ptr(),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            std::ptr::null(),
            std::ptr::null(),
            0,
        ));
        if session.0.is_null() {
            return Err("无法初始化网络请求，请稍后重试".to_owned());
        }
        WinHttpSetTimeouts(session.0, 5_000, 6_000, 6_000, 10_000);

        let connect = WinHttpHandle(WinHttpConnect(
            session.0,
            host.as_ptr(),
            INTERNET_DEFAULT_HTTPS_PORT,
            0,
        ));
        if connect.0.is_null() {
            return Err("无法连接 GitHub，请检查网络或代理设置后重试".to_owned());
        }

        let req = WinHttpHandle(WinHttpOpenRequest(
            connect.0,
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
        if WinHttpSendRequest(
            req.0,
            headers.as_ptr(),
            header_len,
            std::ptr::null(),
            0,
            0,
            0,
        ) == 0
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
        loop {
            let mut avail: u32 = 0;
            if WinHttpQueryDataAvailable(req.0, &mut avail) == 0 {
                return Err("读取 GitHub 响应内容失败".to_owned());
            }
            if avail == 0 {
                break;
            }
            let remaining = MAX_GITHUB_BODY.saturating_sub(body.len());
            if remaining == 0 {
                break;
            }
            let to_read = (avail as usize).min(remaining).min(16 * 1024);
            let mut chunk = vec![0u8; to_read];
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
    let mut lines = Vec::new();
    for line in body.lines() {
        let trimmed = line.trim();
        if !trimmed.is_empty() {
            lines.push(trimmed);
            if lines.len() >= 3 {
                break;
            }
        }
    }
    let joined = lines.join("\n");
    let mut out: String = joined.chars().take(220).collect();
    if joined.chars().count() > 220 {
        out.push('…');
    }
    out
}

fn check_github_update() -> Result<Value, (StatusCode, String)> {
    let (status, body) = winhttp_github_get(GITHUB_LATEST_RELEASE_PATH)
        .map_err(|msg| (StatusCode::BAD_GATEWAY, msg))?;

    match status {
        200 => {
            let data: Value = serde_json::from_slice(&body)
                .map_err(|_| (StatusCode::BAD_GATEWAY, "GitHub 响应格式异常".to_owned()))?;
            if let Some(tag_name) = data["tag_name"].as_str().filter(|s| !s.trim().is_empty()) {
                let latest = clean_version(tag_name);
                let has_update = compare_versions(latest, APP_VERSION) == Some(Ordering::Greater);
                let release_url = data["html_url"]
                    .as_str()
                    .and_then(|u| validate_external_url(u).ok())
                    .unwrap_or(REPO_URL);
                let release_name = data["name"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or(tag_name);
                let published_at = data["published_at"].as_str().unwrap_or("");
                let notes = data["body"].as_str().map(summarize_notes).unwrap_or_default();
                return Ok(json!({
                    "currentVersion": DISPLAY_VERSION,
                    "latestVersion": latest,
                    "hasUpdate": has_update,
                    "noRelease": false,
                    "repoUrl": REPO_URL,
                    "releaseUrl": release_url,
                    "releaseName": release_name,
                    "publishedAt": published_at,
                    "notes": notes,
                    "source": "release"
                }));
            }
        }
        403 | 429 => {
            return Err((
                StatusCode::TOO_MANY_REQUESTS,
                "GitHub API 访问受限，请稍后再试或直接打开源站查看".to_owned(),
            ));
        }
        404 => {}
        _ => {
            return Err((
                StatusCode::BAD_GATEWAY,
                format!("GitHub 返回异常状态（HTTP {status}）"),
            ));
        }
    }

    let (tag_status, tag_body) =
        winhttp_github_get(GITHUB_TAGS_PATH).map_err(|msg| (StatusCode::BAD_GATEWAY, msg))?;
    match tag_status {
        200 => {
            let items: Value = serde_json::from_slice(&tag_body)
                .map_err(|_| (StatusCode::BAD_GATEWAY, "GitHub 标签响应格式异常".to_owned()))?;
            let best = items.as_array().and_then(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        let name = item["name"].as_str()?;
                        let parsed = parse_semver(name)?;
                        Some((parsed, name))
                    })
                    .max_by(|a, b| a.0.cmp(&b.0))
            });
            if let Some((_, tag_name)) = best {
                let latest = clean_version(tag_name);
                let has_update = compare_versions(latest, APP_VERSION) == Some(Ordering::Greater);
                let candidate_url = format!("{REPO_URL}/releases/tag/{tag_name}");
                let release_url = validate_external_url(&candidate_url)
                    .unwrap_or(REPO_URL)
                    .to_owned();
                return Ok(json!({
                    "currentVersion": DISPLAY_VERSION,
                    "latestVersion": latest,
                    "hasUpdate": has_update,
                    "noRelease": false,
                    "repoUrl": REPO_URL,
                    "releaseUrl": release_url,
                    "releaseName": tag_name,
                    "publishedAt": "",
                    "notes": "",
                    "source": "tag"
                }));
            }
            Ok(json!({
                "currentVersion": DISPLAY_VERSION,
                "latestVersion": Value::Null,
                "hasUpdate": false,
                "noRelease": true,
                "repoUrl": REPO_URL,
                "releaseUrl": REPO_URL,
                "message": "源站暂未发布发行版",
                "source": "none"
            }))
        }
        403 | 429 => Err((
            StatusCode::TOO_MANY_REQUESTS,
            "GitHub API 访问受限，请稍后再试或直接打开源站查看".to_owned(),
        )),
        404 => Ok(json!({
            "currentVersion": DISPLAY_VERSION,
            "latestVersion": Value::Null,
            "hasUpdate": false,
            "noRelease": true,
            "repoUrl": REPO_URL,
            "releaseUrl": REPO_URL,
            "message": "暂未获取到远程发行版（仓库可能尚未发布版本或为私有）",
            "source": "none"
        })),
        _ => Err((
            StatusCode::BAD_GATEWAY,
            format!("GitHub 返回异常状态（HTTP {tag_status}）"),
        )),
    }
}

/// Called on the desktop shell's bounded worker pool, after validating the WebView's origin.
pub fn handle(client: &Client, request: Request<Vec<u8>>, owner: &Window) -> Response<Vec<u8>> {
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
