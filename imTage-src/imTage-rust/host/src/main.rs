mod actions;
mod browse;
mod folder_summary;
mod import;
mod missing_thumbs;
mod preview;
mod query_cancel;
mod short_search;
mod stats;
mod store;
mod tagging;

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
    io::{Read, Seek, SeekFrom},
    net::{IpAddr, Ipv4Addr},
    path::PathBuf,
    sync::Arc,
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

enum InitState {
    Initializing,
    Ready(Arc<Service>),
    Failed(String),
}

fn json_response(status: StatusCode, value: Value) -> Reply {
    let body = Full::new(Bytes::from(value.to_string()))
        .map_err(|never| match never {})
        .boxed_unsync();
    Response::builder()
        .status(status)
        .header("Content-Type", "application/json; charset=utf-8")
        .header("Cache-Control", "no-store")
        .body(body)
        .unwrap()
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
    json_response(status, json!({"error":error}))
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

fn serve<S>(
    io: S,
    service: Arc<Service>,
    local: bool,
) -> futures_util::future::BoxFuture<'static, ()>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    Box::pin(async move {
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
    })
}

fn serve_initializing<S>(io: S) -> futures_util::future::BoxFuture<'static, ()>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    Box::pin(async move {
        let handler = service_fn(move |_request: Request<Incoming>| async move {
            Ok::<_, Infallible>(json_response(
                StatusCode::SERVICE_UNAVAILABLE,
                json!({"error": "HOST_INITIALIZING"}),
            ))
        });
        let _ = http1::Builder::new()
            .serve_connection(TokioIo::new(io), handler)
            .await;
    })
}

impl Service {
    async fn configure(self: &Arc<Self>, sharing: Option<bool>, keep: Option<bool>) -> Result<()> {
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
        if let Some((tcp, udp)) = listeners {
            let (stop, mut signal) = watch::channel(false);
            let app = self.clone();
            let task = tokio::spawn(async move {
                let acceptor = TlsAcceptor::from(app.host.tls.clone());
                let discovery = json!({"name":app.host.cert_name,"port":app.host.lan_port,"fingerprint":app.host.fingerprint}).to_string();
                let mut buf = [0u8; 128];
                loop {
                    tokio::select! {
                        biased;
                        _=signal.changed()=>break,
                        accepted=tcp.accept()=>if let Ok((io,peer))=accepted {
                            if !lan_peer(peer.ip()){continue}
                            let acceptor=acceptor.clone();
                            let svc=app.clone();
                            let mut closed=signal.clone();
                            tokio::spawn(async move {
                                tokio::select! {
                                    _=closed.changed()=>(),
                                    _=async {
                                        if let Ok(Ok(tls))=tokio::time::timeout(Duration::from_secs(10),acceptor.accept(io)).await {
                                            serve(tls,svc,false).await;
                                        }
                                    }=>(),
                                }
                            });
                        },
                        packet=udp.recv_from(&mut buf)=>if let Ok((n,peer))=packet {
                            if lan_peer(peer.ip()) && &buf[..n]==b"imtage-discover-v1" {
                                let _=udp.send_to(discovery.as_bytes(),peer).await;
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
    }
}

fn authorize(host: &Host, local: bool, token: &str) -> Result<String> {
    ensure!(!token.is_empty() && token.len() <= 256, "UNAUTHORIZED");
    if local {
        ensure!(token == host.token, "UNAUTHORIZED");
        Ok("local".into())
    } else {
        ensure!(*host.sharing.borrow(), "SHARING_DISABLED");
        Ok(host
            .read_db()?
            .query_row(
                "select id from devices where token_digest=?",
                [store::digest(token)],
                |r| r.get(0),
            )
            .optional()?
            .context("UNAUTHORIZED")?)
    }
}
fn new_pair(host: &Host) -> Result<Value> {
    let mut pair = host.pair.lock().unwrap();
    ensure!(*host.sharing.borrow(), "SHARING_DISABLED");
    let code = store::secret()[..32].to_owned();
    let expires = store::now() + 120_000;
    *pair = Some((store::digest(&code), expires, 0));
    Ok(
        json!({"code":code,"expiresAt":expires,"fingerprint":host.fingerprint,"port":host.lan_port,"url":address(host.lan_port)}),
    )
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
    host.db()?.execute(
        "insert into devices(id,name,token_digest) values(?,?,?)",
        params![id, name, store::digest(&token)],
    )?;
    *slot = None;
    Ok(json!({"deviceId":id,"token":token}))
}

fn load_pack_thumb(host: &Host, id: i64) -> Result<Vec<u8>> {
    let row: (Option<i64>, Option<i64>, Option<i64>, i64) = host
        .read_db()?
        .query_row(
            "select pack,off,len,thumb_version from photos where id=? and archived=0 and missing=0",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?
        .context("MEDIA_NOT_FOUND")?;
    let existing = (|| -> Option<Vec<u8>> {
        if row.3 <= 0 {
            return None;
        }
        let pack = row.0.filter(|&p| p >= 0)?;
        let offset = u64::try_from(row.1?).ok()?;
        let len = usize::try_from(row.2?).ok().filter(|&l| (12..=4 * 1024 * 1024).contains(&l))?;
        let mut file = File::open(import::pack_path(&host.data, pack)).ok()?;
        let meta = file.metadata().ok()?;
        if offset.checked_add(len as u64)? > meta.len() {
            return None;
        }
        file.seek(SeekFrom::Start(offset)).ok()?;
        let mut buf = vec![0_u8; len];
        file.read_exact(&mut buf).ok()?;
        preview::valid_webp_bytes(&buf).then_some(buf)
    })();
    match existing {
        Some(buf) => Ok(buf),
        None => import::repair_thumb(host, id).context("MEDIA_NOT_FOUND"),
    }
}

fn webp_response(bytes: Vec<u8>, cacheable: bool) -> Result<Reply> {
    let len = bytes.len();
    let cache_ctrl = if cacheable {
        "private, max-age=3600"
    } else {
        "private, no-store"
    };
    Ok(Response::builder()
        .header("Content-Type", "image/webp")
        .header("Content-Length", len)
        .header("Cache-Control", cache_ctrl)
        .body(
            Full::new(Bytes::from(bytes))
                .map_err(|never| match never {})
                .boxed_unsync(),
        )?)
}

fn media(host: &Host, id: i64, kind: &str, cacheable: bool) -> Result<Reply> {
    if kind == "thumb" {
        return webp_response(load_pack_thumb(host, id)?, cacheable);
    }

    if kind == "preview" {
        let (path, expected_bytes, mtime, thumb_version): (String, u64, i64, i64) = host
            .read_db()?
            .query_row(
                "select path,bytes,mtime,thumb_version from photos where id=? and archived=0 and missing=0",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?
            .context("MEDIA_NOT_FOUND")?;
        if let Ok(bytes) = host.preview_cache.get_or_build(
            id,
            thumb_version,
            std::path::Path::new(&path),
            expected_bytes,
            mtime,
        ) {
            return webp_response(bytes, cacheable);
        }
        return webp_response(load_pack_thumb(host, id)?, cacheable);
    }

    let (path, format, expected_bytes, mtime): (String, String, u64, i64) = host
        .read_db()?
        .query_row(
            "select path,format,bytes,mtime from photos where id=? and archived=0 and missing=0",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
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
    let mime = if format == "png" {
        "image/png"
    } else {
        "image/jpeg"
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
    if !pairing && !local {
        let host = host.clone();
        let token = token.to_owned();
        tokio::task::spawn_blocking(move || authorize(&host, local, &token)).await??;
    } else if !pairing && local {
        ensure!(!token.is_empty() && token == host.token, "UNAUTHORIZED");
    }
    let key = head
        .headers
        .get("Idempotency-Key")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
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
        service
            .configure(opt("sharing")?, opt("keepRunning")?)
            .await?;
    }
    let mut query: browse::Query = url::form_urlencoded::parse(head.uri.query().unwrap_or("").as_bytes())
        .into_owned()
        .collect();
    let host = host.clone();
    let method = method.to_owned();
    let path = path.to_owned();
    let token = token.to_owned();
    tokio::task::spawn_blocking(move || {
        let host = &host;
        let client = if pairing {
            String::new()
        } else {
            authorize(host, local, &token)?
        };
        let (method, path) = (method.as_str(), path.as_str());
        let value = match (method, path) {
            ("POST", "/v1/pair") if pairing => pair_device(host, &data)?,
            ("GET", "/v1/admin/status") => status(host)?,
            ("GET", "/v1/admin/tasks") => import::tasks(host)?,
            ("GET", "/v1/admin/tagging") => host.tagger.status(host)?,
            ("POST", "/v1/admin/tasks/clear") => import::clear_finished_tasks(host)?,
            ("POST", "/v1/admin/thumbs/clear") => {
                ensure!(data["confirmed"] == true, "LOCAL_CONFIRMATION_REQUIRED");
                import::clear_thumbs(host)?
            }
            ("POST", "/v1/admin/thumbs/clear-missing") => {
                ensure!(data["confirmed"] == true, "LOCAL_CONFIRMATION_REQUIRED");
                let source = data.get("sourceId").map(|v| {
                    v.as_str().context("无效来源 ID")?.parse::<i64>().context("无效来源 ID")
                }).transpose()?;
                missing_thumbs::clear(host, source)?
            }
            ("POST", "/v1/admin/import" | "/v1/admin/rescan") => {
                import::queue(host.clone(), &data)?
            }
            ("POST", "/v1/admin/tasks/cancel") => import::cancel_task(host, &data)?,
            ("POST", "/v1/admin/sources/update") => import::update_source(host.clone(), &data)?,
            ("POST", "/v1/admin/sources/relocate") => {
                import::relocate_source(host.clone(), &data)?
            }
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
                let source_id = data["sourceId"]
                    .as_str()
                    .and_then(|s| s.parse::<i64>().ok());
                host.tagger.retry_failed(host.clone(), source_id)?
            }
            ("POST", "/v1/admin/tagging/retag") => {
                ensure!(data["confirmed"] == true, "LOCAL_CONFIRMATION_REQUIRED");
                let source_id = data["sourceId"]
                    .as_str()
                    .and_then(|s| s.parse::<i64>().ok());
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
                json!({"ok":true})
            }
            ("POST", "/v1/admin/shutdown") => {
                let stopping = {
                    let db = host.read_db()?;
                    store::setting(&db, "keepRunning")? != "1"
                };
                if stopping {
                    let stop = host.shutdown.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        stop.send_replace(true);
                    });
                }
                json!({"ok":true,"stopping":stopping})
            }
            ("GET", "/v1/revision") => {
                let db = host.read_db()?;
                json!({"revision":store::revision(&db)?})
            }
            ("GET", "/v1/photos/count" | "/v1/photos" | "/api/v1/assets" | "/v1/tags" | "/api/v1/tag-browser") => {
                let id = query.remove("requestId");
                host.queries.read(host, &client, id.as_deref(), |db| match path {
                    "/v1/photos/count" => browse::photo_count(db, &browse::photo_query(query)?),
                    "/v1/tags" | "/api/v1/tag-browser" => browse::tags(host, db, &query),
                    _ => browse::photos(host, db, &browse::photo_query(query)?),
                })?
            }
            ("POST", "/v1/query/cancel") => {
                host.queries.cancel(&client, data["requestId"].as_str().context("缺少请求编号")?)?;
                json!({"ok":true})
            }
            ("GET", "/v1/folders") => browse::folders(host)?,
            ("POST", "/v1/actions") => actions::apply(host, &client, local, &key, &data)?,
            ("GET", _) if path.starts_with("/v1/photos/") => {
                let mut parts = path["/v1/photos/".len()..].split('/');
                let id = parts
                    .next()
                    .and_then(|v| v.parse::<i64>().ok())
                    .context("NOT_FOUND")?;
                let cacheable = query.get("v").is_some_and(|v| !v.is_empty() && v != "0");
                match (parts.next(), parts.next()) {
                    (None, None) => browse::detail(host, id)?,
                    (Some(kind @ ("thumb" | "preview" | "original")), None) => return media(host, id, kind, cacheable),
                    _ => bail!("NOT_FOUND"),
                }
            }
            _ => bail!("NOT_FOUND"),
        };
        Ok(json_response(StatusCode::OK, value))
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
        if runtime.is_none() && !TagBackend::Cuda.runtime_available(&cuda_dir)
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
        if tag_backend.runtime_dir() == "runtime-directml" && !tag_backend.runtime_available(&directory) {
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
    let init_state = Arc::new(std::sync::RwLock::new(InitState::Initializing));
    let (ready_tx, mut ready_rx) = tokio::sync::watch::channel(false);
    let init_state_bg = init_state.clone();
    tokio::task::spawn_blocking(move || {
        let res = Host::open_with_lock(
            lock,
            data,
            worker,
            model,
            runtime,
            tag_backend,
            lan_port,
            discovery_port,
        );
        match res {
            Ok(host) => {
                let svc = Arc::new(Service {
                    host,
                    lan: Mutex::new(None),
                });
                *init_state_bg.write().unwrap() = InitState::Ready(svc);
            }
            Err(e) => {
                *init_state_bg.write().unwrap() = InitState::Failed(format!("{e:#}"));
            }
        }
        let _ = ready_tx.send(true);
    });

    let service = loop {
        tokio::select! {
            _ = ready_rx.changed() => {
                let guard = init_state.read().unwrap();
                match &*guard {
                    InitState::Ready(svc) => break svc.clone(),
                    InitState::Failed(msg) => bail!("{msg}"),
                    InitState::Initializing => (),
                }
            }
            res = tcp.accept() => {
                let (socket, _) = res?;
                let current = {
                    let guard = init_state.read().unwrap();
                    match &*guard {
                        InitState::Ready(svc) => Some(svc.clone()),
                        InitState::Failed(_) => None,
                        InitState::Initializing => None,
                    }
                };
                if let Some(svc) = current {
                    tokio::spawn(serve(socket, svc, true));
                } else {
                    tokio::spawn(serve_initializing(socket));
                }
            }
        }
    };

    let mut stop = service.host.shutdown.subscribe();
    folder_summary::warm(service.host.clone());
    short_search::warm(service.host.clone());
    if *service.host.sharing.borrow() {
        if let Err(e) = service.configure(Some(true), None).await {
            eprintln!("共享启动失败：{e:#}");
            service.configure(Some(false), None).await?;
        }
    }
    loop {
        tokio::select! {
            _=stop.changed()=>break,
            res=tcp.accept()=>{let (socket,_)=res?;tokio::spawn(serve(socket,service.clone(),true));}
        }
    }
    // Workers finish their current file before the owning process exits.
    service.host.tagger.stop_for_shutdown();
    while import::active(&service.host)? || service.host.tagger.is_running() {
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    Ok(())
}

fn parse_tag_scope(data: &Value) -> Result<tagging::TagScope> {
    if let Some(sid) = data["sourceId"].as_str().filter(|s| !s.is_empty()) {
        return Ok(tagging::TagScope::SingleSource(
            sid.parse().context("无效来源 ID")?,
        ));
    }
    match data["scope"].as_str().unwrap_or("all") {
        "auto" => Ok(tagging::TagScope::AutoSources),
        "all" => Ok(tagging::TagScope::AllSources),
        _ => bail!("无效标注范围"),
    }
}
