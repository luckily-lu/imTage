mod actions;
mod artworks;
mod browse;
mod folder_summary;
mod import;
#[cfg(windows)]
#[path = "../../large_jpeg.rs"]
mod large_jpeg;
mod missing_thumbs;
#[cfg(feature = "model-consent")]
#[path = "../../model_consent.rs"]
mod model_consent;
mod preview;
mod query_cancel;
mod short_search;
mod stats;
mod store;
mod tagging;
mod tiles;

use anyhow::{Context, Result, bail, ensure};
use bytes::Bytes;
use futures_util::TryStreamExt;
use http_body_util::{BodyExt, Full, Limited, StreamBody, combinators::UnsyncBoxBody};
use hyper::{
    Request, Response, StatusCode,
    body::{Frame, Incoming},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use std::{
    convert::Infallible,
    fs::File,
    net::{IpAddr, Ipv4Addr},
    path::PathBuf,
    sync::{Arc, atomic::Ordering},
    time::Duration,
};
use store::{Host, Shared, TagBackend};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite},
    net::{TcpListener, UdpSocket},
    sync::{Mutex, watch},
    task::JoinHandle,
};
use tokio_rustls::TlsAcceptor;
use tokio_util::io::ReaderStream;

type Body = UnsyncBoxBody<Bytes, std::io::Error>;
type Reply = Response<Body>;
struct Lan {
    stop: watch::Sender<bool>,
    task: JoinHandle<()>,
}
struct Service {
    host: Shared,
    lan: Mutex<Option<Lan>>,
}

fn json_bytes_response(status: StatusCode, bytes: Bytes) -> Reply {
    let body = Full::new(bytes)
        .map_err(|never| match never {})
        .boxed_unsync();
    Response::builder()
        .status(status)
        .header("Content-Type", "application/json; charset=utf-8")
        .header("Cache-Control", "no-store")
        .body(body)
        .unwrap()
}

fn json_response(status: StatusCode, value: Value) -> Reply {
    json_bytes_response(status, Bytes::from(value.to_string()))
}

fn error_response(error: anyhow::Error, local: bool) -> Reply {
    let message = error.to_string();
    let status = match message.as_str() {
        "UNAUTHORIZED" | "INVALID_PAIRING_CODE" => StatusCode::UNAUTHORIZED,
        "LOCAL_ONLY" | "SHARING_DISABLED" | "LOCAL_CONFIRMATION_REQUIRED" => StatusCode::FORBIDDEN,
        "NOT_FOUND" | "PHOTO_NOT_FOUND" | "MEDIA_NOT_FOUND" => StatusCode::NOT_FOUND,
        "IDEMPOTENCY_CONFLICT"
        | "VERSION_CONFLICT"
        | "CURSOR_EXPIRED"
        | "CURSOR_SCOPE_MISMATCH" => StatusCode::CONFLICT,
        "BODY_TOO_LARGE" => StatusCode::PAYLOAD_TOO_LARGE,
        _ => StatusCode::BAD_REQUEST,
    };
    let error = if !local && status == StatusCode::BAD_REQUEST {
        "请求参数无效或数据暂不可用"
    } else {
        &message
    };
    json_response(status, json!({"error": error}))
}

fn lan_peer(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => ip.is_loopback() || ip.is_private() || ip.is_link_local(),
        IpAddr::V6(ip) => ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local(),
    }
}

fn address(port: u16) -> Option<String> {
    let probe = std::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    probe.connect(("192.0.2.1", 9)).ok()?;
    Some(format!("https://{}:{port}", probe.local_addr().ok()?.ip()))
}

fn status(host: &Host) -> Result<Value> {
    let mut value = host.status()?;
    let url = address(host.lan_port);
    value["url"] = json!(url);
    value["addresses"] = json!(url.into_iter().collect::<Vec<_>>());
    Ok(value)
}

fn parse_query(raw: Option<&str>) -> browse::Query {
    form_urlencoded::parse(raw.unwrap_or_default().as_bytes())
        .into_owned()
        .collect()
}

async fn serve<S>(io: S, service: Arc<Service>, local: bool)
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let handler = service_fn(move |request| {
        let service = service.clone();
        async move {
            let result = route(service, local, request).await;
            Ok::<_, Infallible>(result.unwrap_or_else(|e| error_response(e, local)))
        }
    });
    let _ = http1::Builder::new()
        .serve_connection(TokioIo::new(io), handler)
        .await;
}

async fn serve_initializing<S>(io: S)
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let handler = service_fn(move |_request: Request<Incoming>| async move {
        Ok::<_, Infallible>(json_bytes_response(
            StatusCode::SERVICE_UNAVAILABLE,
            Bytes::from_static(br#"{"error":"HOST_INITIALIZING"}"#),
        ))
    });
    // Disable keep-alive so connecting clients aren't pinned to 503 after Host transitions to Ready.
    let _ = http1::Builder::new()
        .keep_alive(false)
        .serve_connection(TokioIo::new(io), handler)
        .await;
}

impl Service {
    fn configure<'a>(
        self: &'a Arc<Self>,
        sharing: Option<bool>,
        keep: Option<bool>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(async move {
        let mut lan = self.lan.lock().await;
        let enabled = sharing.unwrap_or(lan.is_some());
        let listeners = if enabled && lan.is_none() {
            Some((
                TcpListener::bind((Ipv4Addr::UNSPECIFIED, self.host.lan_port))
                    .await
                    .context("HTTPS 共享端口不可用")?,
                UdpSocket::bind((Ipv4Addr::UNSPECIFIED, self.host.discovery_port))
                    .await
                    .context("UDP 发现端口不可用")?,
            ))
        } else {
            None
        };
        let host = self.host.clone();
        tokio::task::spawn_blocking(move || -> Result<()> {
            let mut db = host.db()?;
            let tx = db.transaction()?;
            store::set(&tx, "sharing", if enabled { "1" } else { "0" })?;
            if let Some(k) = keep {
                store::set(&tx, "keepRunning", if k { "1" } else { "0" })?;
            }
            tx.commit()?;
            Ok(())
        })
        .await??;
        self.host.sharing.send_replace(enabled);
        if let Some(k) = keep {
            self.host.keep_running.store(k, Ordering::Release);
        }
        if let Some((tcp, udp)) = listeners {
            let tls_cfg = self.host.tls_config()?;
            let (stop, mut signal) = watch::channel(false);
            let app = self.clone();
            let task = tokio::spawn(async move {
                let acceptor = TlsAcceptor::from(tls_cfg);
                let discovery = json!({
                    "name": app.host.cert_name,
                    "port": app.host.lan_port,
                    "fingerprint": app.host.fingerprint
                })
                .to_string();
                let mut buf = [0u8; 128];
                loop {
                    tokio::select! {
                        biased;
                        _ = signal.changed() => break,
                        accepted = tcp.accept() => if let Ok((io, peer)) = accepted {
                            if !lan_peer(peer.ip()) { continue }
                            let acceptor = acceptor.clone();
                            let svc = app.clone();
                            let mut closed = signal.clone();
                            tokio::spawn(async move {
                                tokio::select! {
                                    _ = closed.changed() => (),
                                    _ = async {
                                        if let Ok(Ok(tls)) = tokio::time::timeout(Duration::from_secs(10), acceptor.accept(io)).await {
                                            serve(tls, svc, false).await;
                                        }
                                    } => (),
                                }
                            });
                        },
                        packet = udp.recv_from(&mut buf) => {
                            if let Ok((n, peer)) = packet
                                && lan_peer(peer.ip())
                                && &buf[..n] == b"imtage-discover-v1"
                            {
                                let _ = udp.send_to(discovery.as_bytes(), peer).await;
                            }
                        }
                    }
                }
            });
            *lan = Some(Lan { stop, task });
        } else if !enabled {
            *self.host.pair.lock().unwrap() = None;
            if let Some(old) = lan.take() {
                old.stop.send_replace(true);
                old.task.await?;
            }
        }
        Ok(())
        })
    }
}

fn authorize_lan(host: &Host, token: &str) -> Result<String> {
    ensure!(!token.is_empty() && token.len() <= 256, "UNAUTHORIZED");
    ensure!(*host.sharing.borrow(), "SHARING_DISABLED");
    let digest = store::digest(token);
    if let Some(id) = host.device_tokens.read().unwrap().get(&digest) {
        return Ok(id.clone());
    }
    let id: String = host
        .read_db()?
        .prepare_cached("select id from devices where token_digest=?")?
        .query_row([&digest], |r| r.get(0))
        .optional()?
        .context("UNAUTHORIZED")?;
    host.device_tokens.write().unwrap().insert(digest, id.clone());
    Ok(id)
}

fn new_pair(host: &Host) -> Result<Value> {
    let mut pair = host.pair.lock().unwrap();
    ensure!(*host.sharing.borrow(), "SHARING_DISABLED");
    let code = store::secret()[..32].to_owned();
    let expires = store::now() + 120_000;
    *pair = Some((store::digest(&code), expires, 0));
    Ok(json!({
        "code": code,
        "expiresAt": expires,
        "fingerprint": host.fingerprint,
        "port": host.lan_port,
        "url": address(host.lan_port),
    }))
}

fn pair_device(host: &Host, body: &Value) -> Result<Value> {
    let mut slot = host.pair.lock().unwrap();
    ensure!(*host.sharing.borrow(), "SHARING_DISABLED");
    let (hash, expires, attempts) = slot.as_mut().context("INVALID_PAIRING_CODE")?;
    if store::now() >= *expires || *attempts >= 8 {
        *slot = None;
        bail!("INVALID_PAIRING_CODE")
    }
    *attempts += 1;
    ensure!(
        Some(hash.as_str()) == body["code"].as_str().map(store::digest).as_deref(),
        "INVALID_PAIRING_CODE"
    );
    let name = body["name"].as_str().unwrap_or("Android").trim();
    ensure!(!name.is_empty() && name.len() <= 200, "无效设备名称");
    let id = store::secret()[..32].to_owned();
    let token = store::secret();
    let token_digest = store::digest(&token);
    host.db()?.execute(
        "insert into devices(id,name,token_digest) values(?,?,?)",
        params![id, name, token_digest],
    )?;
    host.device_tokens.write().unwrap().insert(token_digest, id.clone());
    *slot = None;
    Ok(json!({"deviceId": id, "token": token}))
}

fn image_response(bytes: Bytes, mime: &'static str, cacheable: bool) -> Result<Reply> {
    let len = bytes.len();
    let cache_ctrl = if cacheable {
        "private, max-age=3600"
    } else {
        "private, no-store"
    };
    Ok(Response::builder()
        .header("Content-Type", mime)
        .header("Content-Length", len)
        .header("Cache-Control", cache_ctrl)
        .body(
            Full::new(bytes)
                .map_err(|never| match never {})
                .boxed_unsync(),
        )?)
}

fn media(host: &Host, id: i64, kind: &str, query: &browse::Query) -> Result<Reply> {
    let cacheable = query.get("v").is_some_and(|v| !v.is_empty() && v != "0");
    if kind == "preview" {
        let (path, expected_bytes, mtime, thumb_version): (String, u64, i64, i64) = host
            .read_db()?
            .prepare_cached(
                "select path,bytes,mtime,thumb_version from photos where id=? and archived=0 and missing=0",
            )?
            .query_row([id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .optional()?
            .context("MEDIA_NOT_FOUND")?;
        let detail = query.get("detail").is_some_and(|v| v == "1");
        let hd = detail || query.get("tier").is_some_and(|v| v == "hd");
        if detail {
            let path = std::path::Path::new(&path);
            ensure!(
                import::verified_source(path)
                    && import::file_stamp(path)? == (expected_bytes as i64, mtime),
                "MEDIA_NOT_FOUND"
            );
        }
        let preview = host.preview_cache.get_or_build_tier(
            id,
            thumb_version,
            std::path::Path::new(&path),
            expected_bytes,
            mtime,
            hd,
        );
        match preview {
            Ok(bytes) => return image_response(bytes, "image/webp", cacheable),
            Err(error) if detail => return Err(error),
            Err(_) => {}
        }
    }
    if matches!(kind, "thumb" | "preview") {
        let webp = import::load_thumb(host, id).context("MEDIA_NOT_FOUND")?;
        return image_response(Bytes::from(webp), "image/webp", cacheable);
    }

    let (path, format, expected_bytes, mtime): (String, String, u64, i64) = host
        .read_db()?
        .prepare_cached(
            "select path,format,bytes,mtime from photos where id=? and archived=0 and missing=0",
        )?
        .query_row([id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
        .optional()?
        .context("MEDIA_NOT_FOUND")?;
    let path = PathBuf::from(path);
    ensure!(import::verified_source(&path), "MEDIA_NOT_FOUND");
    let file = File::open(path).context("MEDIA_NOT_FOUND")?;
    let meta = file.metadata()?;
    ensure!(
        meta.len() == expected_bytes
            && meta
                .modified()?
                .duration_since(std::time::UNIX_EPOCH)?
                .as_nanos() as i64
                == mtime,
        "MEDIA_NOT_FOUND"
    );
    let mime = match format.as_str() {
        "gif" => "image/gif",
        "webp" => "image/webp",
        "png" => "image/png",
        _ => "image/jpeg",
    };
    let len = meta.len();
    let stream = ReaderStream::new(tokio::fs::File::from_std(file).take(len)).map_ok(Frame::data);
    let cache_ctrl = if cacheable {
        "private, max-age=3600"
    } else {
        "private, no-store"
    };
    Ok(Response::builder()
        .header("Content-Type", mime)
        .header("Content-Length", len)
        .header("Cache-Control", cache_ctrl)
        .body(StreamBody::new(stream).boxed_unsync())?)
}

fn photo_cache_key(rev: i64, frev: i64, path: &str, q: &browse::Query) -> Option<String> {
    match path {
        "/v1/photos/count" => Some(format!("{rev}:C:{q:?}")),
        "/v1/photos" | "/api/v1/assets" => {
            if q.get("sort").is_some_and(|s| s == "random") && q.get("seed").is_none_or(String::is_empty) {
                return None;
            }
            Some(format!("{rev}:{frev}:P:{q:?}"))
        }
        _ => {
            let id = path.strip_prefix("/v1/photos/")?;
            (!id.is_empty() && id.bytes().all(|b| b.is_ascii_digit())).then(|| format!("{rev}:{frev}:D:{id}"))
        }
    }
}

#[test]
fn cache_keys_respect_random_sessions_and_decoded_queries() -> Result<()> {
    let key = |raw| -> Result<_> {
        let q = browse::photo_query(parse_query(Some(raw)))?;
        Ok(photo_cache_key(7, 1, "/v1/photos", &q))
    };
    assert!(key("order=random")?.is_none());
    assert!(key("sort=%72andom&seed=")?.is_none());
    assert_eq!(key("order=random&seed=x+y")?, key("seed=x%20y&sort=random")?);
    assert_eq!(key("sort=latest&sort=random&seed=x")?, key("order=random&seed=x")?);
    assert_ne!(key("q=a%26b%3Dc")?, key("q=a&b=c")?);
    assert_ne!(key("order=random&seed=x")?, key("order=random&seed=y")?);
    assert!(key("order=random&sort=latest").is_err());
    Ok(())
}

async fn route(service: Arc<Service>, local: bool, request: Request<Incoming>) -> Result<Reply> {
    let host = &service.host;
    let (head, body) = request.into_parts();
    let path = head.uri.path();
    let method = head.method.as_str();
    let token = head
        .headers
        .get("Authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or("");
    let pairing = !local && method == "POST" && path == "/v1/pair";
    if !local {
        ensure!(*host.sharing.borrow(), "SHARING_DISABLED");
        ensure!(!path.starts_with("/v1/admin/"), "LOCAL_ONLY");
    }

    // Single auth verification per request (zero redundant spawn_blocking or DB queries).
    let client = if pairing {
        String::new()
    } else if local {
        ensure!(!token.is_empty() && token == host.token, "UNAUTHORIZED");
        "local".to_owned()
    } else {
        let host = host.clone();
        let token = token.to_owned();
        tokio::task::spawn_blocking(move || authorize_lan(&host, &token)).await??
    };

    // Fast lock-free async path for /v1/revision (zero spawn_blocking, zero SQLite queries).
    if method == "GET" && path == "/v1/revision" {
        let rev = host.current_revision();
        let payload = if local {
            let keep = host.keep_running.load(Ordering::Acquire);
            format!("{{\"revision\":{rev},\"keepRunning\":{keep}}}")
        } else {
            format!("{{\"revision\":{rev}}}")
        };
        return Ok(json_bytes_response(StatusCode::OK, Bytes::from(payload)));
    }

    let mut query = parse_query(head.uri.query());
    // Cancellation belongs to the caller, not to the result or cursor scope.
    let request_id = query.remove("requestId");
    let cache_key = if method == "GET" {
        if matches!(path, "/v1/photos/count" | "/v1/photos" | "/api/v1/assets") {
            query = browse::photo_query(query)?;
        }
        let key = photo_cache_key(host.current_revision(), host.folder_rev.load(Ordering::Acquire), path, &query);
        let hit = match path {
            "/v1/folders" => browse::folders_cached(host),
            "/v1/tags" | "/api/v1/tag-browser" => browse::tags_cached_bytes(host, &query),
            _ => key.as_deref().and_then(|k| host.response_cache.get(k)),
        };
        if let Some(bytes) = hit {
            if let Some(id) = request_id.as_deref()
                && matches!(path, "/v1/photos/count" | "/v1/photos" | "/api/v1/assets" | "/v1/tags" | "/api/v1/tag-browser")
            {
                host.queries.check_cached(&client, id)?;
            }
            return Ok(json_bytes_response(StatusCode::OK, bytes));
        }
        key
    } else {
        None
    };

    let key = if method == "POST" && path == "/v1/actions" {
        head.headers
            .get("Idempotency-Key")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_owned()
    } else {
        String::new()
    };

    let data = if method == "POST" {
        let bytes = Limited::new(body, 1024 * 1024)
            .collect()
            .await
            .map_err(|_| anyhow::anyhow!("BODY_TOO_LARGE"))?
            .to_bytes();
        if bytes.is_empty() {
            json!({})
        } else {
            serde_json::from_slice(&bytes)?
        }
    } else {
        Value::Null
    };

    if local && method == "POST" && path == "/v1/admin/settings" {
        let opt = |key: &str| {
            data.get(key)
                .map(|v| v.as_bool().context("设置值应为布尔值"))
                .transpose()
        };
        service.configure(opt("sharing")?, opt("keepRunning")?).await?;
    }

    let host = host.clone();
    let method = method.to_owned();
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || {
        let host = &host;
        let (method, path) = (method.as_str(), path.as_str());
        let value = match (method, path) {
            ("POST", "/v1/pair") if pairing => pair_device(host, &data)?,
            ("GET", "/v1/admin/status") => status(host)?,
            ("GET", "/v1/admin/taste-profile") => browse::taste_profile(host)?,
            ("POST", "/v1/admin/artwork/ingest") => artworks::ingest(host, &data)?,
            ("POST", "/v1/admin/artwork") => artworks::api(host, &data)?,
            ("GET", "/v1/admin/tasks") => import::tasks(host)?,
            ("GET", "/v1/admin/tagging") => host.tagger.status(host)?,
            ("POST", "/v1/admin/tasks/clear") => import::clear_finished_tasks(host)?,
            ("POST", "/v1/admin/thumbs/clear") => {
                ensure!(data["confirmed"] == true, "LOCAL_CONFIRMATION_REQUIRED");
                tiles::clear_decoded_slot();
                import::clear_thumbs(host)?
            }
            ("POST", "/v1/admin/thumbs/clear-missing") => {
                ensure!(data["confirmed"] == true, "LOCAL_CONFIRMATION_REQUIRED");
                let source = data
                    .get("sourceId")
                    .map(|v| v.as_str().context("无效来源 ID")?.parse::<i64>().context("无效来源 ID"))
                    .transpose()?;
                missing_thumbs::clear(host, source)?
            }
            ("POST", "/v1/admin/import" | "/v1/admin/rescan") => import::queue(host.clone(), &data)?,
            ("POST", "/v1/admin/tasks/cancel") => import::cancel_task(host, &data)?,
            ("POST", "/v1/admin/sources/update") => import::update_source(host.clone(), &data)?,
            ("POST", "/v1/admin/sources/relocate") => import::relocate_source(host.clone(), &data)?,
            ("POST", "/v1/admin/sources/remove") => import::remove_source(host, &data)?,
            ("POST", "/v1/admin/archived/purge") => {
                ensure!(data["confirmed"] == true, "LOCAL_CONFIRMATION_REQUIRED");
                import::purge_archived(host)?
            }
            ("POST", "/v1/admin/tagging/start") => {
                let scope = parse_tag_scope(&data)?;
                host.tagger.start(host.clone(), scope)?
            }
            ("POST", "/v1/admin/tagging/pause") => host.tagger.pause(host)?,
            ("POST", "/v1/admin/tagging/retry-failed") => {
                let source_id = data["sourceId"].as_str().and_then(|s| s.parse::<i64>().ok());
                host.tagger.retry_failed(host.clone(), source_id)?
            }
            ("POST", "/v1/admin/tagging/ignore-failed") => {
                let photo_id = data["photoId"].as_str().and_then(|s| s.parse::<i64>().ok());
                let source_id = data["sourceId"].as_str().and_then(|s| s.parse::<i64>().ok());
                host.tagger.ignore_failed(host, photo_id, source_id)?
            }
            ("POST", "/v1/admin/tagging/restore-ignored") => {
                let photo_id = data["photoId"].as_str().and_then(|s| s.parse::<i64>().ok());
                let source_id = data["sourceId"].as_str().and_then(|s| s.parse::<i64>().ok());
                let retry = data["retry"].as_bool().unwrap_or(false);
                host.tagger
                    .restore_ignored(host.clone(), photo_id, source_id, retry)?
            }
            ("POST", "/v1/admin/tagging/retag") => {
                ensure!(data["confirmed"] == true, "LOCAL_CONFIRMATION_REQUIRED");
                let source_id = data["sourceId"].as_str().and_then(|s| s.parse::<i64>().ok());
                host.tagger.retag(host.clone(), source_id)?
            }
            ("POST", "/v1/admin/settings") => status(host)?,
            ("POST", "/v1/admin/pair-code") => new_pair(host)?,
            ("POST", "/v1/admin/revoke") => {
                let id = data["id"]
                    .as_str()
                    .or(data["deviceId"].as_str())
                    .context("缺少设备 ID")?;
                host.db()?.execute("delete from devices where id=?", [id])?;
                host.device_tokens.write().unwrap().retain(|_, dev| dev != id);
                json!({"ok": true})
            }
            ("POST", "/v1/admin/shutdown") => {
                let stopping = !host.keep_running.load(Ordering::Acquire);
                if stopping {
                    let stop = host.shutdown.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(40)).await;
                        stop.send_replace(true);
                    });
                }
                json!({"ok": true, "stopping": stopping})
            }
            ("GET", "/v1/tags" | "/api/v1/tag-browser") => {
                let bytes = host.queries.read(host, &client, request_id.as_deref(), |db| {
                    browse::tags_bytes(host, db, &query)
                })?;
                if query.get("q").is_none_or(|s| s.trim().is_empty()) {
                    browse::warm_tag_index(host);
                }
                return Ok(json_bytes_response(StatusCode::OK, bytes));
            }
            ("GET", "/v1/photos/count" | "/v1/photos" | "/api/v1/assets") => {
                host.queries.read(host, &client, request_id.as_deref(), |db| match path {
                    "/v1/photos/count" => browse::photo_count(db, &query),
                    _ => browse::photos(host, db, &query),
                })?
            }
            ("POST", "/v1/query/cancel") => {
                host.queries
                    .cancel(&client, data["requestId"].as_str().context("缺少请求编号")?)?;
                json!({"ok": true})
            }
            ("GET", "/v1/folders") => return Ok(json_bytes_response(StatusCode::OK, browse::folders_bytes(host)?)),
            ("POST", "/v1/actions") => actions::apply(host, &client, local, &key, &data)?,
            ("GET", _) if path.starts_with("/v1/photos/") => {
                let mut parts = path["/v1/photos/".len()..].split('/');
                let id = parts
                    .next()
                    .and_then(|v| v.parse::<i64>().ok())
                    .context("NOT_FOUND")?;
                match (parts.next(), parts.next(), parts.next(), parts.next()) {
                    (None, None, None, None) if query.get("scope").is_some_and(|s| s == "page") => {
                        browse::detail_scope(host, id, true)?
                    }
                    (None, None, None, None) => browse::detail(host, id)?,
                    (Some("tiles"), Some(div_str), Some(xy_str), None) if local => {
                        let (div, tx, ty) = tiles::parse_tile_coords(div_str, xy_str)?;
                        let (bytes, mime, cacheable) = tiles::get_tile(host, id, div, tx, ty, &query)?;
                        return image_response(bytes, mime, cacheable);
                    }
                    #[cfg(windows)]
                    (Some("region"), None, None, None) if local => {
                        return image_response(import::jpeg_region(host, id, &query)?.into(), "image/png", false);
                    }
                    (Some(kind @ ("thumb" | "preview" | "original")), None, None, None) => {
                        return media(host, id, kind, &query);
                    }
                    _ => bail!("NOT_FOUND"),
                }
            }
            _ => bail!("NOT_FOUND"),
        };
        let bytes = Bytes::from(value.to_string());
        if let Some(k) = cache_key {
            host.response_cache.put(k, bytes.clone());
        }
        Ok(json_bytes_response(StatusCode::OK, bytes))
    })
    .await?
}

#[tokio::main]
async fn main() -> Result<()> {
    let bin = std::env::current_exe()?
        .parent()
        .context("程序目录不存在")?
        .to_owned();
    let mut data = bin.join("imTage-rust-data");
    let mut worker = bin.join("imtage-worker.exe");
    let mut model = bin.join("models/cl");
    let mut runtime: Option<PathBuf> = None;
    let mut tag_backend = None;
    let (mut port, mut lan_port, mut discovery_port) = (48760u16, 48761u16, 48762u16);
    let mut args = std::env::args_os().skip(1);
    while let Some(arg) = args.next() {
        let val = args.next().context("缺少参数值")?;
        match arg.to_str() {
            Some("--data") => data = val.into(),
            Some("--worker") => worker = val.into(),
            Some("--model-root") => model = val.into(),
            Some("--runtime-dir") => runtime = Some(val.into()),
            Some("--tag-backend") => tag_backend = Some(TagBackend::parse(&val.to_string_lossy())?),
            Some("--port" | "--local-port") => port = val.to_string_lossy().parse()?,
            Some("--lan-port") => lan_port = val.to_string_lossy().parse()?,
            Some("--discovery-port") => discovery_port = val.to_string_lossy().parse()?,
            _ => bail!("未知参数 {}", arg.to_string_lossy()),
        }
    }
    let tag_backend = tag_backend.unwrap_or_else(|| {
        let selection = bin.join("tag-backend.txt");
        if let Ok(value) = std::fs::read_to_string(&selection) {
            if let Ok(backend) = TagBackend::parse(value.trim_start_matches('\u{feff}')) {
                return backend;
            }
            eprintln!("忽略无效的推理后端配置 {}", selection.display());
        }
        let cuda_dir = bin.join(TagBackend::Cuda.runtime_dir());
        let directml = TagBackend::AutoDirectMl;
        if runtime.is_none()
            && !TagBackend::Cuda.runtime_available(&cuda_dir)
            && (directml.runtime_available(&bin.join(directml.runtime_dir()))
                || directml.runtime_available(&bin.join("runtime-amd")))
        {
            directml
        } else {
            TagBackend::Cuda
        }
    });
    let runtime = runtime.unwrap_or_else(|| {
        let directory = bin.join(tag_backend.runtime_dir());
        if tag_backend.runtime_dir() == "runtime-directml"
            && !tag_backend.runtime_available(&directory)
        {
            let legacy = bin.join("runtime-amd");
            if tag_backend.runtime_available(&legacy) {
                return legacy;
            }
        }
        directory
    });
    let lock = Host::lock_data_dir(&data)?;
    let tcp = TcpListener::bind((Ipv4Addr::LOCALHOST, port))
        .await
        .context("本机端口不可用")?;
    let mut opening = tokio::task::spawn_blocking(move || {
        Host::open_with_lock(
            lock,
            data,
            worker,
            model,
            runtime,
            tag_backend,
            lan_port,
            discovery_port,
        )
    });
    let host = loop {
        tokio::select! {
            biased;
            result = &mut opening => break result??,
            accepted = tcp.accept() => {
                let (socket, _) = accepted?;
                let _ = socket.set_nodelay(true);
                tokio::spawn(serve_initializing(socket));
            }
        }
    };
    let service = Arc::new(Service { host, lan: Mutex::new(None) });
    let mut stop = service.host.shutdown.subscribe();
    folder_summary::warm(service.host.clone());
    short_search::warm(service.host.clone());
    if *service.host.sharing.borrow()
        && let Err(e) = service.configure(Some(true), None).await
    {
        eprintln!("共享启动失败：{e:#}");
        service.configure(Some(false), None).await?;
    }
    loop {
        tokio::select! {
            _ = stop.changed() => break,
            res = tcp.accept() => {
                let (socket, _) = res?;
                let _ = socket.set_nodelay(true);
                tokio::spawn(serve(socket, service.clone(), true));
            }
        }
    }
    service.host.tagger.stop_for_shutdown();
    while import::active(&service.host)? || service.host.tagger.is_running() {
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    Ok(())
}

fn parse_tag_scope(data: &Value) -> Result<tagging::TagScope> {
    if let Some(sid) = data["sourceId"].as_str().filter(|s| !s.is_empty()) {
        return Ok(tagging::TagScope::SingleSource(sid.parse().context("无效来源 ID")?));
    }
    match data["scope"].as_str().unwrap_or("all") {
        "auto" => Ok(tagging::TagScope::AutoSources),
        "all" => Ok(tagging::TagScope::AllSources),
        _ => bail!("无效标注范围"),
    }
}
