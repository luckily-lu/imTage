mod offline;
use anyhow::{bail, ensure, Context, Result};
use offline::OfflineCache;
use reqwest::{
    blocking::{Client as Http, Response},
    redirect::Policy,
    Url,
};
use rustls::{
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    crypto::{ring, verify_tls12_signature, verify_tls13_signature},
    pki_types::{CertificateDer, ServerName, UnixTime},
    DigitallySignedStruct, Error, SignatureScheme,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    net::{Ipv4Addr, UdpSocket},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

#[derive(Debug)]
struct Pinned([u8; 32]);

impl ServerCertVerifier for Pinned {
    fn verify_server_cert(
        &self,
        cert: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        if Sha256::digest(cert.as_ref())[..] != self.0 {
            return Err(Error::General("主机证书指纹与配对记录不符".into()));
        }
        Ok(ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(
        &self,
        msg: &[u8],
        cert: &CertificateDer<'_>,
        sig: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        verify_tls12_signature(
            msg,
            cert,
            sig,
            &ring::default_provider().signature_verification_algorithms,
        )
    }
    fn verify_tls13_signature(
        &self,
        msg: &[u8],
        cert: &CertificateDer<'_>,
        sig: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        verify_tls13_signature(
            msg,
            cert,
            sig,
            &ring::default_provider().signature_verification_algorithms,
        )
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        ring::default_provider()
            .signature_verification_algorithms
            .supported_schemes()
    }
}

#[derive(Clone)]
pub struct Client {
    pub url: String,
    pub token: String,
    pub fingerprint: String,
    http: Http,
    cache: Option<Arc<OfflineCache>>,
    disconnected: Arc<AtomicBool>,
    #[cfg(windows)]
    window: Option<Arc<std::fs::File>>,
}

impl Client {
    pub fn new(url: &str, token: &str, fingerprint: &str) -> Result<Self> {
        let base = Url::parse(url)?;
        ensure!(
            base.username().is_empty()
                && base.password().is_none()
                && base.query().is_none()
                && base.fragment().is_none()
                && base.path() == "/",
            "请输入主机地址"
        );
        let mut builder = Http::builder()
            .no_proxy()
            .redirect(Policy::none())
            .connect_timeout(Duration::from_secs(4))
            .timeout(Duration::from_secs(45));
        if base.scheme() == "https" {
            let hex = fingerprint.trim().replace([':', ' ', '-'], "");
            ensure!(
                hex.len() == 64 && hex.bytes().all(|c| c.is_ascii_hexdigit()),
                "需要 Windows 主机显示的 SHA-256 指纹"
            );
            let mut digest = [0; 32];
            for (i, part) in digest.iter_mut().enumerate() {
                *part = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16)?;
            }
            let tls =
                rustls::ClientConfig::builder_with_provider(Arc::new(ring::default_provider()))
                    .with_safe_default_protocol_versions()?
                    .dangerous()
                    .with_custom_certificate_verifier(Arc::new(Pinned(digest)))
                    .with_no_client_auth();
            builder = builder.use_preconfigured_tls(tls);
        } else {
            ensure!(
                base.scheme() == "http" && base.host_str() == Some("127.0.0.1"),
                "局域网主机需要 HTTPS"
            );
        }
        Ok(Self {
            url: url.trim_end_matches('/').into(),
            token: token.into(),
            fingerprint: fingerprint.into(),
            http: builder.build()?,
            cache: None,
            disconnected: Default::default(),
            #[cfg(windows)]
            window: None,
        })
    }

    pub fn with_offline_cache(mut self, private: &std::path::Path) -> Self {
        if self.url.starts_with("https://") && !self.token.is_empty() {
            self.cache = OfflineCache::new(private, &self.url, &self.fingerprint, &self.token)
                .ok()
                .map(Arc::new);
        }
        self
    }

    pub fn is_offline(&self) -> bool {
        self.disconnected.load(Ordering::Acquire)
    }

    fn url_for(&self, path: &str) -> Result<String> {
        ensure!(path.starts_with("/v1/"), "未知的 API 路径");
        Ok(format!("{}{path}", self.url))
    }

    fn checked(&self, response: Response) -> Result<Response> {
        let status = response.status();
        self.disconnected.store(false, Ordering::Release);
        if status == reqwest::StatusCode::UNAUTHORIZED {
            if let Some(cache) = &self.cache {
                cache.revoke();
            }
        }
        if !status.is_success() {
            let body: Value = response.json().unwrap_or_default();
            bail!(
                "HTTP {} · {}",
                status.as_u16(),
                body.get("error")
                    .or(body.get("message"))
                    .map(ToString::to_string)
                    .unwrap_or_default()
            );
        }
        Ok(response)
    }

    pub fn get(&self, path: &str) -> Result<Value> {
        let bare = path.split('?').next().unwrap_or(path);
        let cacheable = matches!(bare, "/v1/folders" | "/v1/tags" | "/v1/photos")
            || bare.starts_with("/v1/photos/");
        let data = self.download(path, 64 * 1024 * 1024, cacheable)?;
        Ok(serde_json::from_slice(&data)?)
    }
    pub fn bytes(&self, path: &str) -> Result<Vec<u8>> {
        self.bytes_limited(path, 128 * 1024 * 1024)
    }
    pub fn bytes_limited(&self, path: &str, max: usize) -> Result<Vec<u8>> {
        self.download(
            path,
            max,
            path.starts_with("/v1/photos/") && path.ends_with("/thumb"),
        )
    }

    fn download(&self, path: &str, max: usize, cacheable: bool) -> Result<Vec<u8>> {
        use std::io::Read;
        let cache = self.cache.as_ref().filter(|_| cacheable);
        let stored = || cache.and_then(|c| c.read(path)).filter(|d| d.len() <= max);
        if self.is_offline() && cache.is_some() {
            if let Some(data) = stored() {
                return Ok(data);
            }
        }
        let response = match self
            .http
            .get(self.url_for(path)?)
            .bearer_auth(&self.token)
            .send()
        {
            Ok(response) => self.checked(response)?,
            Err(error) => {
                // Certificate rejections are security errors, even with a cached snapshot.
                let mut cause = std::error::Error::source(&error);
                while let Some(c) = cause {
                    if c.is::<rustls::Error>() || c.to_string().contains("主机证书指纹") {
                        return Err(error.into());
                    }
                    cause = c.source();
                }
                self.disconnected.store(true, Ordering::Release);
                if let Some(data) = stored() {
                    return Ok(data);
                }
                return Err(error.into());
            }
        };
        let length = response.content_length().unwrap_or(0);
        ensure!(length <= max as u64, "图片超出当前设备读取上限");
        let mut data = Vec::with_capacity(length.min(1024 * 1024) as usize);
        response
            .take((max as u64).saturating_add(1))
            .read_to_end(&mut data)?;
        ensure!(data.len() <= max, "图片超出当前设备读取上限");
        if let Some(cache) = cache {
            cache.write(path, &data);
        }
        Ok(data)
    }
    pub fn post(&self, path: &str, body: Value) -> Result<Value> {
        self.post_with_key(path, &uuid::Uuid::new_v4().to_string(), &body)
    }

    pub fn post_with_key(&self, path: &str, key: &str, body: &Value) -> Result<Value> {
        ensure!(
            !self.is_offline() || self.cache.is_none(),
            "离线时无法修改图库"
        );
        let mut req = self
            .http
            .post(self.url_for(path)?)
            .header("Idempotency-Key", key);
        if path == "/v1/admin/thumbs/clear-missing" {
            req = req.timeout(Duration::from_secs(3600));
        }
        if !self.token.is_empty() {
            req = req.bearer_auth(&self.token);
        }
        Ok(self.checked(req.json(body).send()?)?.json()?)
    }

    pub fn pair(url: &str, fingerprint: &str, code: &str, name: &str) -> Result<Self> {
        ensure!(url.starts_with("https://"), "配对需要 HTTPS");
        let mut client = Self::new(url, "", fingerprint)?;
        let reply = client.post("/v1/pair", json!({"name":name,"code":code.trim()}))?;
        client.token = reply["token"]
            .as_str()
            .filter(|s| !s.is_empty())
            .context("主机未返回设备授权")?
            .into();
        Ok(client)
    }

    pub fn discover() -> Result<Vec<Value>> {
        let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))?;
        socket.set_broadcast(true)?;
        socket.set_read_timeout(Some(Duration::from_millis(250)))?;
        socket.send_to(b"imtage-discover-v1", (Ipv4Addr::BROADCAST, 48762))?;
        let mut buf = [0; 4096];
        let mut found = Vec::new();
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(2) {
            match socket.recv_from(&mut buf) {
                Ok((n, src)) => {
                    if let Ok(mut record) = serde_json::from_slice::<Value>(&buf[..n]) {
                        if let (Some(port), Some(_)) = (
                            record["port"].as_u64().and_then(|n| u16::try_from(n).ok()),
                            record["fingerprint"].as_str(),
                        ) {
                            record["url"] = format!("https://{}:{port}", src.ip()).into();
                            if !found.iter().any(|v: &Value| v["url"] == record["url"]) {
                                found.push(record);
                            }
                        }
                    }
                }
                Err(e)
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
                    ) =>
                {
                    ()
                }
                Err(e) => return Err(e.into()),
            }
        }
        Ok(found)
    }
}

#[cfg(windows)]
pub fn desktop() -> Result<Client> {
    use std::{
        fs, io::ErrorKind, num::NonZeroU16, os::windows::process::CommandExt, path::PathBuf,
        process::Command, thread::sleep,
    };
    let exe = std::env::current_exe()?;
    let bin = exe.parent().context("无法定位程序目录")?;
    let port_file = bin.join("local-port.txt");
    let port = match fs::read_to_string(&port_file) {
        Ok(value) => value
            .trim_start_matches('\u{feff}')
            .trim()
            .parse::<NonZeroU16>()
            .context("local-port.txt 必须填写 1 到 65535 之间的端口号")?
            .get(),
        Err(err) if err.kind() == ErrorKind::NotFound => 48760,
        Err(err) => return Err(err).context("无法读取 local-port.txt"),
    };
    let url = format!("http://127.0.0.1:{port}");
    let data = std::env::var_os("IMTAGE_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| bin.join("imTage-rust-data"));
    fs::create_dir_all(&data)?;
    let lease = Arc::new(
        fs::File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(data.join("windows.lock"))?,
    );
    lease.lock_shared()?;
    // Serialize simultaneous desktop launches until the first host accepts requests.
    let startup = fs::File::options().read(true).write(true).create(true).truncate(false)
        .open(data.join("host-start.lock"))?;
    startup.lock()?;
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let connect = || -> Result<Client> {
        // A refused loopback connection can otherwise take two seconds on Windows.
        std::net::TcpStream::connect_timeout(&address, Duration::from_millis(40))?;
        let secret = fs::read_to_string(data.join("local-token"))?;
        let mut client = Client::new(&url, secret.trim(), "")?;
        client.get("/v1/revision")?;
        client.window = Some(lease.clone());
        Ok(client)
    };
    let initializing = match connect() {
        Ok(client) => return Ok(client),
        Err(err) => err.to_string().contains("HOST_INITIALIZING"),
    };
    let mut child = if initializing { None } else { Some(Command::new(bin.join("imtage-host.exe"))
        .arg("--data")
        .arg(&data)
        .arg("--local-port")
        .arg(port.to_string())
        .creation_flags(0x08000000)
        .spawn()
        .context("启动图库主机失败")?) };
    let start = Instant::now();
    loop {
        match connect() {
            Ok(client) => return Ok(client),
            Err(err) => {
                let text = err.to_string();
                let initializing = text.contains("HOST_INITIALIZING") || text.contains("HTTP 503");
                let limit = if initializing {
                    Duration::from_secs(300)
                } else {
                    Duration::from_secs(20)
                };
                if start.elapsed() > limit {
                    if let Some(child) = child.as_mut() {
                        if let Some(status) = child.try_wait()? {
                            bail!("图库主机已退出 ({status})");
                        }
                        let _ = child.kill();
                        let _ = child.wait();
                    }
                    bail!("图库主机启动超时");
                }
            }
        }
        sleep(Duration::from_millis(40));
    }
}

#[cfg(windows)]
pub fn shutdown_desktop(client: &Client) {
    // Each desktop process holds a shared lease. Only the last closing window
    // can take it exclusively; the host then applies its keep-running setting.
    let Some(lease) = &client.window else { return };
    if lease.unlock().is_err() || lease.try_lock().is_err() {
        return;
    }
    if client
        .post("/v1/admin/shutdown", json!({}))
        .is_ok_and(|r| r["stopping"] == true)
    {
        let start = Instant::now();
        while client.get("/v1/revision").is_ok() && start.elapsed() < Duration::from_secs(2) {
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    let _ = lease.unlock();
}
