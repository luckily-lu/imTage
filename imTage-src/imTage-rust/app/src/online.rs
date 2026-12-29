use crate::desktop_transport::{self as transport, LocalHost};
use anyhow::{anyhow, ensure, Result};
use imtage_online::{config, Engine};
use serde_json::{json, Value};
use std::{
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use winit::window::Window;
use wry::{
    http::{Request, Response, StatusCode},
    RequestAsyncResponder,
};

struct Online {
    runtime: tokio::runtime::Runtime,
    engine: Arc<Engine>,
}
static ONLINE: OnceLock<Online> = OnceLock::new();
static SETUP: Mutex<()> = Mutex::new(());

pub fn ready() -> bool {
    ONLINE.get().is_some()
}
pub fn close() {
    if let Some(v) = ONLINE.get() {
        if let Err(e) = v.engine.pause() {
            eprintln!("无法暂停下载 {e}");
        }
    }
}
fn host_bridge(client: LocalHost) -> imtage_online::HostCall {
    Arc::new(move |method, path, body| {
        let payload = match body {
            Some(v) => Some(serde_json::to_vec(&v)?),
            None => None,
        };
        let (code, bytes) = client.request_raw(
            method,
            path,
            None,
            payload.as_deref(),
            16 * 1024 * 1024,
            Duration::from_secs(60),
        )?;
        let result: Value = serde_json::from_slice(&bytes)?;
        ensure!(
            code == 200,
            "{}",
            result["error"].as_str().unwrap_or("本地服务请求失败")
        );
        Ok(result)
    })
}
fn ensure_started(
    client: LocalHost,
    require_consent: bool,
    consent_patch: Option<&Value>,
) -> Result<&'static Online> {
    if let Some(o) = ONLINE.get() {
        return Ok(o);
    }
    let _lock = SETUP.lock().unwrap();
    if let Some(o) = ONLINE.get() {
        return Ok(o);
    }
    let dir = transport::resolve_data_dir()?;
    let mut s = config::read(&dir)?;
    if require_consent && !s.consent {
        let patch = consent_patch.ok_or_else(|| anyhow!("请确认联网"))?;
        ensure!(patch["consent"] == true, "请确认联网");
        config::save(&dir, &mut s, patch)?;
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .thread_name("imtage-online")
        .build()?;
    let engine = {
        let _entered = runtime.enter();
        Engine::open_with_host(
            dir,
            s,
            local_writer(client.clone()),
            Some(host_bridge(client)),
        )?
    };
    let _ = ONLINE.set(Online { runtime, engine });
    Ok(ONLINE.get().unwrap())
}
pub fn login(
    client: Option<LocalHost>,
    code: String,
    verifier: String,
    done: impl FnOnce(std::result::Result<Option<i64>, String>) + Send + 'static,
) {
    let online = if let Some(o) = ONLINE.get() {
        Ok(o)
    } else if let Some(c) = client {
        ensure_started(c, false, None).map_err(|e| format!("{e:#}"))
    } else {
        Err("在线引擎尚未启动".into())
    };
    match online {
        Ok(o) => {
            o.runtime.spawn(async move {
                let res = o
                    .engine
                    .authorize(code, verifier)
                    .await
                    .map_err(|e| format!("{e:#}"));
                if let Err(ref e) = res {
                    eprintln!("登录失败 {e}");
                }
                done(res);
            });
        }
        Err(msg) => done(Err(msg)),
    }
}
// The settings UI starts the engine before requesting a login. Never create
// another runtime or load a different profile for the login window.
pub(crate) fn active() -> Result<(&'static tokio::runtime::Runtime, &'static Arc<Engine>)> {
    let online = ONLINE.get().ok_or_else(|| anyhow!("请先进入在线模式"))?;
    Ok((&online.runtime, &online.engine))
}

pub fn note_pixiv_bookmarks(client: LocalHost, items: Vec<(String, bool)>) {
    if items.is_empty() {
        return;
    }
    if let Some(o) = ONLINE.get() {
        let _entered = o.runtime.enter();
        for (remote, val) in items {
            if let Err(e) = o.engine.enqueue_pixiv_bookmark(&remote, val) {
                eprintln!("记录 Pixiv 收藏同步失败 {remote}: {e:#}");
            }
        }
        return;
    }
    let Ok(dir) = transport::resolve_data_dir() else {
        return;
    };
    if !config::has_pixiv_credentials(&dir) {
        return;
    }
    for (remote, val) in &items {
        let _ = imtage_online::pixiv_sync::enqueue_offline_outbox(&dir, remote, *val);
    }
    if config::read(&dir).is_ok_and(|s| s.consent && !s.disabled.iter().any(|x| x == "pixiv")) {
        let _ = std::thread::Builder::new()
            .name("imtage-pixiv-outbox".into())
            .spawn(move || {
                if let Ok(o) = ensure_started(client, false, None) {
                    let _entered = o.runtime.enter();
                    o.engine.ensure_background_loops();
                }
            });
    }
}
pub fn maybe_start_pixiv_sync(client: LocalHost) {
    let _ = std::thread::Builder::new()
        .name("imtage-pixiv-sync-boot".into())
        .spawn(move || {
            std::thread::sleep(Duration::from_secs(4));
            if ONLINE.get().is_some() {
                return;
            }
            let Ok(dir) = transport::resolve_data_dir() else {
                return;
            };
            let Ok(s) = config::read(&dir) else {
                return;
            };
            if !s.consent
                || s.disabled.iter().any(|x| x == "pixiv")
                || !config::has_pixiv_credentials(&dir)
            {
                return;
            }
            if let Ok(o) = ensure_started(client, false, None) {
                let _entered = o.runtime.enter();
                o.engine.ensure_background_loops();
            }
        });
}
fn local_writer(client: LocalHost) -> imtage_online::Sink {
    Arc::new(move |v| {
        let (code, body) = client.request_raw(
            "POST",
            "/v1/admin/artwork/ingest",
            None,
            Some(&serde_json::to_vec(&v)?),
            1024 * 1024,
            Duration::from_secs(180),
        )?;
        let result: Value = serde_json::from_slice(&body)?;
        ensure!(
            code == 200,
            "{}",
            result["error"].as_str().unwrap_or("入库失败")
        );
        Ok(result)
    })
}
fn handle_error(e: anyhow::Error) -> Response<Vec<u8>> {
    transport::error(StatusCode::BAD_REQUEST, &format!("{e:#}"))
}
pub fn dispatch(
    client: LocalHost,
    req: Request<Vec<u8>>,
    reply: RequestAsyncResponder,
    owner: Arc<Window>,
) {
    let path = req
        .uri()
        .path()
        .trim_start_matches("/desktop/online/")
        .to_owned();
    let prepare = || -> Result<(Option<Value>, Value)> {
        let media = path.starts_with("media/")
            || path.starts_with("motion/")
            || path.starts_with("ugoira/");
        ensure!(
            req.method() == if media { "GET" } else { "POST" }
                && req.body().len() <= 4 * 1024 * 1024,
            "请求无效"
        );
        let mut data: Value = if media {
            json!({})
        } else {
            serde_json::from_slice(req.body())?
        };
        ensure!(data.is_object(), "参数无效");
        data.as_object_mut().unwrap().remove("chosenRoot");
        let dir = transport::resolve_data_dir()?;
        if path == "config" && data["pick"] == true {
            let path = transport::pick_folder(&owner, "选择父目录，将使用其中的 imTageOL 文件夹")
                .map_err(|_| anyhow!("目录选择器忙"))?;
            if let Some(mut root) = path {
                if !root
                    .file_name()
                    .is_some_and(|n| n.eq_ignore_ascii_case("imTageOL"))
                {
                    root.push("imTageOL");
                }
                imtage_online::create_root(&root)?;
                data["chosenRoot"] = json!(root);
            } else {
                return Ok((Some(json!({"cancelled":true})), data));
            }
        }
        if ONLINE.get().is_none() {
            if path == "config" {
                let _lock = SETUP.lock().unwrap();
                if ONLINE.get().is_none() {
                    let mut s = config::read(&dir)?;
                    if data["save"] == true || data["pick"] == true {
                        config::save(&dir, &mut s, &data)?;
                    }
                    return Ok((Some(config::public(&s)?), data));
                }
            } else if path == "downloads/list" {
                return Ok((Some(json!({"ok": true, "tasks": []})), data));
            } else {
                ensure!(path == "session/start", "请先进入在线模式");
                let _ = ensure_started(client.clone(), true, Some(&data))?;
            }
        }
        Ok((None, data))
    };
    match prepare() {
        Err(e) => reply.respond(handle_error(e)),
        Ok((Some(v), _)) => reply.respond(transport::json_reply(v)),
        Ok((None, data)) => {
            let o = ONLINE.get().unwrap();
            o.runtime.spawn(async move {
                let e = &o.engine;
                let res: Result<_> = async {
                    if let Some(key) = path.strip_prefix("media/") {
                        let (mime, buf) = e.media(key).await?;
                        // Media handles are random 128-bit per-session identifiers, so
                        // caching them in WebView2 prevents reloading covers on drawer/tab re-open.
                        return Ok(transport::reply_with_cache(
                            StatusCode::OK,
                            mime,
                            (*buf).clone(),
                            "private, max-age=86400, immutable",
                        ));
                    }
                    if let Some(key) = path.strip_prefix("motion/") {
                        let (mime, buf) = e.motion(key).await?;
                        return Ok(transport::reply(StatusCode::OK, mime, (*buf).clone()));
                    }
                    if let Some(remote) = path.strip_prefix("ugoira/") {
                        let buf = e.ugoira(remote).await?;
                        return Ok(transport::reply(
                            StatusCode::OK,
                            "application/octet-stream",
                            (*buf).clone(),
                        ));
                    }
                    let out = if path == "config" {
                        if data["save"] == true || data["pick"] == true {
                            e.update(&data).await?
                        } else {
                            config::public(&e.settings())?
                        }
                    } else {
                        e.call(&path, data).await?
                    };
                    Ok(transport::json_reply(out))
                }
                .await;
                reply.respond(res.unwrap_or_else(handle_error));
            });
        }
    }
}
