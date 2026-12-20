//! Direct gallery transport. Resolve only supported hosts over pinned DoH,
//! measure authenticated handshakes, and share the choice with the login view.
//! The URL and the TLS verifier always use the original hostname.

use anyhow::{Context, Result, bail, ensure};
use quinn::{crypto::rustls::QuicClientConfig, rustls};
use reqwest::{
    Client, Method, Request, Response, Version,
    dns::{Addrs, Name, Resolve, Resolving},
};
use serde_json::Value;
use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{
    sync::{Mutex as AsyncMutex, OnceCell},
    task::JoinSet,
    time::timeout,
};
use tokio_rustls::TlsConnector;

const CLOUDFLARE_DOH_HOST: &str = "cloudflare-dns.com";
const NEXTDNS_DOH_HOST: &str = "dns.nextdns.io";
const USER_AGENT: &str = concat!(
    "imTage/",
    env!("CARGO_PKG_VERSION"),
    " (Windows; desktop gallery)"
);
const MAX_STALE: Duration = Duration::from_secs(900);

struct DohAnswer {
    ips: Vec<IpAddr>,
    ttl: u64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Transport {
    H3,
    NoSni,
    Tls,
}

#[derive(Clone, Copy)]
struct Edge {
    ip: IpAddr,
    transport: Transport,
    checked: Instant,
}

#[derive(Clone)]
struct CachedAddresses {
    ips: Vec<IpAddr>,
    last_failed: Option<Edge>,
    expires: Instant,
    stale_until: Instant,
    // Coalesce the first requests from a whole thumbnail grid. DNS warm-up
    // alone does not open any connections to image sites.
    edge: Arc<OnceCell<Edge>>,
}

#[derive(Default)]
struct HostCache {
    answer: Mutex<Option<CachedAddresses>>,
    refreshing: AsyncMutex<()>,
    retry_at: Mutex<Option<Instant>>,
}

impl HostCache {
    fn can_retry(&self) -> bool {
        self.retry_at
            .lock()
            .unwrap()
            .is_none_or(|time| Instant::now() >= time)
    }

    fn backoff(&self) {
        *self.retry_at.lock().unwrap() = Some(Instant::now() + Duration::from_secs(3));
    }
}

#[derive(Clone)]
struct DohResolver {
    client: Client,
    fallback: Client,
    cache: Arc<Mutex<HashMap<String, Arc<HostCache>>>>,
}

impl DohResolver {
    fn new() -> Result<Self> {
        let cloudflare = [
            SocketAddr::from(([104, 16, 248, 249], 443)),
            SocketAddr::from(([104, 16, 249, 249], 443)),
        ];
        let nextdns = [
            SocketAddr::from(([45, 90, 28, 0], 443)),
            SocketAddr::from(([45, 90, 30, 0], 443)),
        ];
        let builder = || {
            Client::builder()
                .user_agent(USER_AGENT)
                .no_proxy()
                .https_only(true)
                .redirect(reqwest::redirect::Policy::none())
                .http1_only()
                .connect_timeout(Duration::from_secs(3))
                .timeout(Duration::from_secs(4))
        };
        let client = builder()
            .tls_sni(false)
            .resolve_to_addrs(CLOUDFLARE_DOH_HOST, &cloudflare)
            .resolve_to_addrs(NEXTDNS_DOH_HOST, &nextdns)
            .build()
            .context("创建免 SNI DoH 客户端失败")?;
        // On networks where a provider requires SNI, try its other pinned
        // address first. Neither bootstrap path consults the system resolver.
        let fallback = builder()
            .resolve_to_addrs(CLOUDFLARE_DOH_HOST, &[cloudflare[1], cloudflare[0]])
            .resolve_to_addrs(NEXTDNS_DOH_HOST, &[nextdns[1], nextdns[0]])
            .build()
            .context("创建备用 DoH 客户端失败")?;
        Ok(Self {
            client,
            fallback,
            cache: Default::default(),
        })
    }

    fn slot(&self, host: &str) -> Arc<HostCache> {
        self.cache
            .lock()
            .unwrap()
            .entry(host.to_owned())
            .or_default()
            .clone()
    }

    async fn lookup(&self, host: &str) -> Result<CachedAddresses> {
        let host = host.trim_end_matches('.').to_ascii_lowercase();
        let slot = self.slot(&host);
        let cached = slot.answer.lock().unwrap().clone();
        let now = Instant::now();
        if let Some(entry) = cached.filter(|v| v.stale_until > now) {
            if entry.expires <= now {
                let resolver = self.clone();
                tokio::spawn(async move {
                    let Ok(_guard) = slot.refreshing.try_lock() else {
                        return;
                    };
                    let _ = resolver.refresh(&host, &slot).await;
                });
            }
            return Ok(entry);
        }
        let _guard = slot.refreshing.lock().await;
        self.refresh(&host, &slot).await
    }

    // The caller holds the per-host permit. Check again after waiting.
    async fn refresh(&self, host: &str, slot: &HostCache) -> Result<CachedAddresses> {
        let current = slot.answer.lock().unwrap().clone();
        if let Some(entry) = current.filter(|v| v.expires > Instant::now()) {
            return Ok(entry);
        }
        ensure!(slot.can_retry(), "{host} 刚刚解析失败，请稍后重试");
        let cloudflare = self.query(CLOUDFLARE_DOH_HOST, host);
        let nextdns = self.query(NEXTDNS_DOH_HOST, host);
        tokio::pin!(cloudflare);
        tokio::pin!(nextdns);
        let grace = tokio::time::sleep(Duration::from_millis(900));
        tokio::pin!(grace);
        let (mut cloudflare_done, mut nextdns_done) = (false, false);
        let mut answers: Vec<DohAnswer> = Vec::new();
        let mut errors = Vec::new();
        // Collect answers from both providers when they are both quick, because
        // different DoH providers can return different Cloudflare edge sets here
        // (one set can be much slower than the other). Once one provider has
        // answered, wait at most a short grace period for the other instead of
        // stalling for its full timeout when it is unreachable.
        while !cloudflare_done || !nextdns_done {
            tokio::select! {
                result = &mut cloudflare, if !cloudflare_done => {
                    cloudflare_done = true;
                    match result {
                        Ok(answer) => {
                            if answers.is_empty() {
                                grace.as_mut().reset(tokio::time::Instant::now() + Duration::from_millis(900));
                            }
                            answers.push(answer);
                        }
                        Err(error) => errors.push(format!("{CLOUDFLARE_DOH_HOST}: {error}")),
                    }
                }
                result = &mut nextdns, if !nextdns_done => {
                    nextdns_done = true;
                    match result {
                        Ok(answer) => {
                            if answers.is_empty() {
                                grace.as_mut().reset(tokio::time::Instant::now() + Duration::from_millis(900));
                            }
                            answers.push(answer);
                        }
                        Err(error) => errors.push(format!("{NEXTDNS_DOH_HOST}: {error}")),
                    }
                }
                _ = &mut grace, if !answers.is_empty() => {
                    break;
                }
            }
        }
        if !answers.is_empty() {
            let ttl = answers
                .iter()
                .map(|a| a.ttl)
                .min()
                .unwrap_or(60)
                .clamp(30, 600);
            // Interleave the providers so both get a chance in the bounded race.
            let mut ips = Vec::new();
            for i in 0..answers.iter().map(|a| a.ips.len()).max().unwrap_or(0) {
                for answer in &answers {
                    if let Some(&ip) = answer.ips.get(i)
                        && !ips.contains(&ip)
                    {
                        ips.push(ip);
                    }
                }
            }
            let expires = Instant::now() + Duration::from_secs(ttl);
            let entry = CachedAddresses {
                ips,
                last_failed: None,
                expires,
                stale_until: expires + MAX_STALE,
                edge: Default::default(),
            };
            *slot.answer.lock().unwrap() = Some(entry.clone());
            return Ok(entry);
        }
        let mut cache = slot.answer.lock().unwrap();
        let now = Instant::now();
        if let Some(entry) = cache.as_mut().filter(|v| v.stale_until > now) {
            entry.expires = (now + Duration::from_secs(10)).min(entry.stale_until);
            return Ok(entry.clone());
        }
        slot.backoff();
        bail!("免代理 DNS 解析失败（{host}）: {}", errors.join(" | "));
    }

    async fn query(&self, doh_host: &str, host: &str) -> Result<DohAnswer> {
        if let Ok(answer) = Self::query_via(&self.client, doh_host, host).await {
            return Ok(answer);
        }
        Self::query_via(&self.fallback, doh_host, host).await
    }

    async fn query_via(client: &Client, doh_host: &str, host: &str) -> Result<DohAnswer> {
        let url = format!("https://{doh_host}/dns-query");
        let response = client
            .get(url)
            .query(&[("name", host), ("type", "A")])
            .header("Accept", "application/dns-json")
            .timeout(Duration::from_secs(4))
            .send()
            .await
            .with_context(|| format!("连接 {doh_host} 失败"))?;
        if !response.status().is_success() {
            bail!("{doh_host} 返回 HTTP {}", response.status().as_u16());
        }
        let body = super::read_body(response, 64 * 1024).await?;
        let payload: Value = serde_json::from_slice(&body).context("解析 DoH 响应失败")?;
        let answer = parse_answers(host, &payload)?;
        if answer.ips.is_empty() {
            bail!("{doh_host} 没有返回可用的公网 A 记录");
        }
        Ok(answer)
    }
}

fn parse_answers(host: &str, payload: &Value) -> Result<DohAnswer> {
    if payload.get("Status").and_then(Value::as_i64).unwrap_or(0) != 0 {
        bail!("DoH 返回错误状态");
    }
    if let Some(question) = payload.get("Question") {
        let first = if let Some(arr) = question.as_array() {
            arr.first()
        } else {
            Some(question)
        };
        if let Some(q) = first {
            let expected = host.trim_end_matches('.').to_ascii_lowercase();
            let actual = q
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim_end_matches('.')
                .to_ascii_lowercase();
            if !actual.is_empty() && actual != expected {
                bail!("DoH 响应域名不匹配: {actual}");
            }
        }
    }
    let mut ips = Vec::new();
    let mut ttl = u64::MAX;
    if let Some(answers) = payload.get("Answer").and_then(Value::as_array) {
        for answer in answers {
            if answer.get("type").and_then(Value::as_u64) != Some(1) {
                continue;
            }
            let Some(v4) = answer
                .get("data")
                .and_then(Value::as_str)
                .and_then(|s| s.parse::<Ipv4Addr>().ok())
            else {
                continue;
            };
            if !is_public_ipv4(v4) {
                continue;
            }
            let ip = IpAddr::V4(v4);
            if !ips.contains(&ip) {
                ips.push(ip);
            }
            if let Some(v) = answer.get("TTL").and_then(Value::as_u64) {
                ttl = ttl.min(v);
            }
        }
    }
    Ok(DohAnswer {
        ips,
        ttl: if ttl == u64::MAX { 60 } else { ttl },
    })
}

fn is_public_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    !(octets[0] == 0
        || ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip.is_multicast()
        || (octets[0] == 100 && (octets[1] & 0xc0) == 64)
        || (octets[0] == 198 && matches!(octets[1], 18 | 19))
        || (octets[0] == 192 && octets[1] == 0 && octets[2] == 0)
        || octets[0] >= 240)
}

impl Resolve for DohResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_owned();
        let resolver = self.clone();
        Box::pin(async move {
            let entry = match resolver.lookup(&host).await {
                Ok(entry) => entry,
                Err(error) => {
                    return Err(Box::new(std::io::Error::other(error.to_string()))
                        as Box<dyn std::error::Error + Send + Sync>);
                }
            };
            let mut ips = entry.ips;
            if let Some(edge) = entry.edge.get()
                && let Some(index) = ips.iter().position(|ip| *ip == edge.ip)
            {
                ips.swap(0, index);
            }
            let addrs: Addrs = Box::new(ips.into_iter().map(|ip| SocketAddr::new(ip, 443)));
            Ok(addrs)
        })
    }
}

pub(crate) struct DirectClients {
    resolver: Arc<DohResolver>,
    probes: Handshakes,
    image: Client,
    h3: Option<Client>,
    tcp: Client,
    warmup: Option<tokio::task::JoinHandle<()>>,
}

/// Cloudflare-fronted API/web hosts for which QUIC/HTTP3 is reachable in the
/// tested network even when their TLS-over-TCP ClientHello is SNI-blocked.
pub(crate) fn supports_http3(host: &str) -> bool {
    matches!(
        host,
        "app-api.pixiv.net"
            | "accounts.pixiv.net"
            | "pixiv.net"
            | "www.pixiv.net"
            | "oauth.secure.pixiv.net"
            | "danbooru.donmai.us"
            | "cdn.donmai.us"
            | "safebooru.org"
            | "www.safebooru.org"
            | "www.pixivision.net"
            | "pixivision.net"
    )
}

/// Hosts whose own edge accepts a certificate-complete TLS session without SNI.
pub(crate) fn supports_nosni_http1(host: &str) -> bool {
    host == "pximg.net"
        || host.ends_with(".pximg.net")
        || host == "yande.re"
        || host.ends_with(".yande.re")
}

// Probe the actual protocols rather than extrapolating QUIC performance from
// TCP port-open time. Probes end after verified TLS, before any HTTP headers,
// cookies, authorization codes or request bodies are sent.
#[derive(Clone)]
struct Handshakes {
    quic: Option<quinn::Endpoint>,
    tls: TlsConnector,
    no_sni: TlsConnector,
}

impl Handshakes {
    fn new(enable_h3: bool) -> Result<Self> {
        let mut roots = rustls::RootCertStore::empty();
        roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
        ensure!(!roots.is_empty(), "系统没有可用的受信任根证书");
        let mut config = rustls::ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()?
        .with_root_certificates(roots)
        .with_no_client_auth();

        let quic = if enable_h3 {
            config.alpn_protocols = vec![b"h3".to_vec()];
            let crypto = QuicClientConfig::try_from(config.clone())?;
            quinn::Endpoint::client(SocketAddr::from(([0, 0, 0, 0], 0)))
                .ok()
                .map(|mut ep| {
                    ep.set_default_client_config(quinn::ClientConfig::new(Arc::new(crypto)));
                    ep
                })
        } else {
            None
        };
        config.alpn_protocols = vec![b"http/1.1".to_vec()];
        let tls = TlsConnector::from(Arc::new(config.clone()));
        config.enable_sni = false;
        // Do not share resumable TLS sessions across the two SNI policies.
        config.resumption = rustls::client::Resumption::disabled();
        Ok(Self {
            quic,
            tls,
            no_sni: TlsConnector::from(Arc::new(config)),
        })
    }

    async fn connect(&self, host: String, edge: Edge) -> Result<Edge> {
        let addr = SocketAddr::new(edge.ip, 443);
        if edge.transport == Transport::H3 {
            let ep = self.quic.as_ref().context("HTTP/3 不可用")?;
            let conn = ep.connect(addr, &host)?.await?;
            conn.close(0u32.into(), b"");
        } else {
            let tcp = tokio::net::TcpStream::connect(addr).await?;
            let connector = if edge.transport == Transport::NoSni {
                &self.no_sni
            } else {
                &self.tls
            };
            let name = rustls::pki_types::ServerName::try_from(host)?;
            let _ = connector.connect(name, tcp).await?;
        }
        Ok(edge)
    }

    async fn choose(&self, host: &str, ips: &[IpAddr], avoid: Option<Edge>) -> Result<Edge> {
        let preferred = if supports_nosni_http1(host) {
            Transport::NoSni
        } else if self.quic.is_some() {
            Transport::H3
        } else {
            Transport::Tls
        };
        let mut race = JoinSet::new();
        for &ip in ips.iter().take(4) {
            for transport in [preferred, Transport::Tls] {
                let probes = self.clone();
                let host = host.to_owned();
                race.spawn(async move {
                    // Handshake time alone cannot predict a slow HTTP edge.
                    // After an actual failure prefer another IP or transport.
                    let delay = match avoid {
                        Some(edge) if edge.transport == transport && edge.ip == ip => 950,
                        Some(edge) if edge.transport == transport => 250,
                        Some(_) => 0,
                        None if transport != preferred => 400,
                        None => 0,
                    };
                    if delay > 0 {
                        tokio::time::sleep(Duration::from_millis(delay)).await;
                    }
                    probes
                        .connect(
                            host,
                            Edge {
                                ip,
                                transport,
                                checked: Instant::now(),
                            },
                        )
                        .await
                });
                if preferred == Transport::Tls {
                    break;
                }
            }
        }
        // Dropping the set cancels every outstanding handshake, including when
        // the user changes feeds or closes the login window.
        let winner = timeout(Duration::from_secs(5), async {
            while let Some(result) = race.join_next().await {
                if let Ok(Ok(edge)) = result {
                    return Some(edge);
                }
            }
            None
        })
        .await
        .ok()
        .flatten();
        winner.with_context(|| format!("无法直连 {host}，请检查网络或切换访问方式"))
    }
}

impl DirectClients {
    pub(crate) fn stop_warmup(&self) {
        if let Some(task) = &self.warmup {
            task.abort();
        }
    }

    pub(crate) fn warm(&mut self, settings: &super::Settings) {
        if !settings.consent || tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        let resolver = self.resolver.clone();
        let disabled = settings.disabled.clone();
        self.warmup = Some(tokio::spawn(async move {
            for (site, host) in [
                ("pixiv", "www.pixiv.net"),
                ("pixiv", "app-api.pixiv.net"),
                ("pixiv", "i.pximg.net"),
                ("danbooru", "danbooru.donmai.us"),
                ("danbooru", "cdn.donmai.us"),
                ("safebooru", "safebooru.org"),
                ("yandere", "yande.re"),
            ] {
                if !disabled.iter().any(|s| s == site) {
                    let _ = resolver.lookup(host).await;
                }
            }
        }));
    }

    async fn edge(&self, host: &str, max_age: Option<Duration>) -> Result<Edge> {
        ensure!(
            supports_http3(host) || supports_nosni_http1(host),
            "不支持的直连主机"
        );
        let mut entry = self.resolver.lookup(host).await?;
        let slot = self.resolver.slot(host);
        if let Some(limit) = max_age {
            let mut cached = slot.answer.lock().unwrap();
            if let Some(current) = cached.as_mut() {
                if current
                    .edge
                    .get()
                    .is_some_and(|e| e.checked.elapsed() >= limit)
                {
                    current.edge = Default::default();
                }
                entry = current.clone();
            }
        }
        let edge = entry
            .edge
            .get_or_try_init(|| async {
                ensure!(slot.can_retry(), "{host} 暂时无法直连，请稍后重试");
                self.probes
                    .choose(host, &entry.ips, entry.last_failed)
                    .await
                    .inspect_err(|_| {
                        slot.backoff();
                    })
            })
            .await?;
        Ok(*edge)
    }

    pub(crate) async fn login_host(
        &self,
        host: &'static str,
        retry: bool,
    ) -> Result<(IpAddr, bool)> {
        // A newly opened login window cannot update its DNS arguments later.
        let edge = if retry {
            let entry = self.resolver.lookup(host).await?;
            // A browser-specific failure should not invalidate a working API pool.
            self.probes
                .choose(host, &entry.ips, entry.edge.get().copied())
                .await?
        } else {
            self.edge(host, Some(Duration::ZERO)).await?
        };
        Ok((edge.ip, edge.transport == Transport::H3))
    }

    fn alternative(&self, host: &str, transport: Transport) -> Option<Transport> {
        match transport {
            Transport::H3 | Transport::NoSni => Some(Transport::Tls),
            Transport::Tls if supports_nosni_http1(host) => Some(Transport::NoSni),
            Transport::Tls if self.h3.is_some() => Some(Transport::H3),
            _ => None,
        }
    }

    fn feedback(&self, host: &str, failed: Edge, recovered: Option<Transport>) {
        let slot = self.resolver.slot(host);
        let mut cache = slot.answer.lock().unwrap();
        let Some(entry) = cache.as_mut() else { return };
        if !entry.edge.get().is_some_and(|e| {
            e.checked == failed.checked && e.ip == failed.ip && e.transport == failed.transport
        }) {
            return;
        }
        // Avoid poisoning a newer choice with a late failure from an old grid.
        // Try QUIC again soon, even when the fallback is working.
        entry.edge = Arc::new(OnceCell::new_with(recovered.map(|transport| Edge {
            ip: failed.ip,
            transport,
            checked: Instant::now(),
        })));
        entry.expires = entry.expires.min(Instant::now() + Duration::from_secs(45));
        entry.last_failed = Some(failed);
        if recovered.is_none() {
            entry.ips.rotate_left(1);
        }
    }

    async fn execute(&self, transport: Transport, mut request: Request) -> Result<Response> {
        *request.version_mut() = if transport == Transport::H3 {
            Version::HTTP_3
        } else {
            Version::HTTP_11
        };
        let client = match transport {
            Transport::H3 => self.h3.as_ref().context("HTTP/3 不可用")?,
            Transport::NoSni => &self.image,
            Transport::Tls => &self.tcp,
        };
        Ok(client.execute(request).await.map_err(|e| e.without_url())?)
    }

    pub(crate) async fn send(&self, mut request: Request) -> Result<Response> {
        let host = request.url().host_str().context("缺少主机名")?.to_owned();
        let total = request
            .timeout()
            .copied()
            .unwrap_or(Duration::from_secs(90));
        let start = Instant::now();
        let safe = request.method() == Method::GET || request.method() == Method::HEAD;
        let max_age = (!safe).then_some(Duration::from_secs(10));
        let edge = timeout(total, self.edge(&host, max_age))
            .await
            .context("直连选路超时")??;
        let remaining = total.saturating_sub(start.elapsed());
        *request.timeout_mut() = Some(remaining);
        // A failed response to a write does not mean the server didn't receive
        // it. Choose the route before sending, and replay only safe reads.
        let backup = if safe {
            self.alternative(&host, edge.transport)
                .zip(request.try_clone())
        } else {
            None
        };
        let Some((other, mut retry)) = backup else {
            let result = self.execute(edge.transport, request).await;
            if result.is_err() {
                self.feedback(&host, edge, None);
            }
            return result;
        };
        // Only race the response headers. A still-working slow QUIC stream
        // must survive the secondary TCP path failing, especially over UDP-only
        // routes. Never retry an HTTP status (including a challenge or a 429).
        let primary = self.execute(edge.transport, request);
        tokio::pin!(primary);
        let first = timeout((remaining / 2).min(Duration::from_secs(12)), &mut primary).await;
        let pending = match first {
            Ok(Ok(response)) => return Ok(response),
            Ok(Err(error)) => {
                if error
                    .downcast_ref::<reqwest::Error>()
                    .is_some_and(|e| e.is_builder())
                {
                    return Err(error);
                }
                false
            }
            Err(_) => true,
        };
        *retry.timeout_mut() = Some(total.saturating_sub(start.elapsed()));
        let alternate = self.execute(other, retry);
        tokio::pin!(alternate);
        let result = if pending {
            tokio::select! {
                response = &mut primary => match response {
                    Ok(response) => return Ok(response),
                    Err(_) => alternate.await,
                },
                response = &mut alternate => match response {
                    Ok(response) => Ok(response),
                    Err(error) => {
                        if let Ok(response) = primary.await {
                            return Ok(response);
                        }
                        Err(error)
                    }
                }
            }
        } else {
            alternate.await
        };
        self.feedback(&host, edge, result.is_ok().then_some(other));
        result.with_context(|| format!("{host} 的首选直连和备用连接均失败"))
    }
}

impl Drop for DirectClients {
    fn drop(&mut self) {
        self.stop_warmup();
    }
}

pub(crate) fn direct_clients() -> Result<DirectClients> {
    let resolver = Arc::new(DohResolver::new()?);
    let builder = || {
        Client::builder()
            .user_agent(USER_AGENT)
            .no_proxy()
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(Duration::from_secs(7))
            .timeout(Duration::from_secs(90))
            .dns_resolver(resolver.clone())
    };
    let image = builder()
        .http1_only()
        .tls_sni(false)
        .build()
        .context("创建免 SNI 客户端失败")?;
    let tcp = builder()
        .http1_only()
        .build()
        .context("创建备用 HTTPS 客户端失败")?;
    // Failure to allocate UDP sockets must not take down the other transports.
    let h3 = builder()
        .http3_prior_knowledge()
        .local_address(IpAddr::V4(Ipv4Addr::UNSPECIFIED))
        .build()
        .ok();
    let probes = Handshakes::new(h3.is_some())?;
    Ok(DirectClients {
        resolver,
        probes,
        image,
        h3,
        tcp,
        warmup: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_public_a_records_and_keeps_minimum_ttl() {
        let payload = serde_json::json!({
            "Status": 0,
            "Question": [{"name": "i.pximg.net.", "type": 1}],
            "Answer": [
                {"name": "i.pximg.net.", "type": 1, "TTL": 77, "data": "210.140.139.137"},
                {"name": "i.pximg.net.", "type": 5, "TTL": 5, "data": "ignored.example."},
                {"name": "i.pximg.net.", "type": 1, "TTL": 42, "data": "210.140.139.130"},
                {"name": "i.pximg.net.", "type": 1, "TTL": 9, "data": "127.0.0.1"}
            ]
        });
        let parsed = parse_answers("i.pximg.net", &payload).unwrap();
        assert_eq!(parsed.ips.len(), 2);
        assert_eq!(parsed.ttl, 42);
    }

    #[test]
    fn rejects_wrong_question_name() {
        let payload = serde_json::json!({
            "Status": 0,
            "Question": [{"name": "other.example.", "type": 1}],
            "Answer": [{"data": "210.140.139.137", "type": 1}]
        });
        assert!(parse_answers("i.pximg.net", &payload).is_err());
    }

    #[tokio::test]
    #[ignore = "requires network; validates the real no-SNI path with --ignored"]
    async fn fetches_public_pixiv_cdn_without_sni() -> Result<()> {
        let clients = direct_clients()?;
        let client = &clients.image;
        let url = "https://i.pximg.net/c/540x540_70/img-master/img/2026/12/10/20/30/25/153072386_p0_master1200.jpg";
        let response = client
            .get(url)
            .header("Referer", "https://www.pixiv.net/")
            .timeout(Duration::from_secs(30))
            .send()
            .await?;
        assert!(
            response.status().is_success(),
            "unexpected status: {}",
            response.status()
        );
        let bytes = response.bytes().await?;
        assert!(bytes.len() > 1000, "unexpectedly small image");
        assert_eq!(&bytes[..3], &[0xff, 0xd8, 0xff]);
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires network; validates HTTP/3 + DoH with --ignored"]
    async fn http3_fetches_pixiv_web_and_api_without_proxy() -> Result<()> {
        let clients = direct_clients()?;
        let h3 = clients.h3.as_ref().context("HTTP/3 不可用")?;
        let web = h3
            .get("https://www.pixiv.net/ranking.php?mode=daily&format=json&p=1")
            .version(reqwest::Version::HTTP_3)
            .timeout(Duration::from_secs(30))
            .send()
            .await?;
        assert!(web.status().is_success(), "web status: {}", web.status());
        let web_body = web.text().await?;
        assert!(web_body.contains("contents"));
        let api = h3
            .get("https://app-api.pixiv.net/v1/illust/ranking?mode=day&filter=for_android")
            .version(reqwest::Version::HTTP_3)
            .timeout(Duration::from_secs(30))
            .send()
            .await?;
        assert_eq!(api.status().as_u16(), 400);
        let api_body = api.text().await?;
        assert!(api_body.contains("OAuth"));
        let oauth = h3
            .post("https://oauth.secure.pixiv.net/auth/token")
            .version(reqwest::Version::HTTP_3)
            .header(
                "User-Agent",
                "PixivAndroidApp/5.0.234 (Android 13; Pixel 7)",
            )
            .form(&[
                ("grant_type", "refresh_token"),
                ("refresh_token", "invalid"),
                ("client_id", "invalid"),
                ("client_secret", "invalid"),
            ])
            .timeout(Duration::from_secs(30))
            .send()
            .await?;
        assert!(matches!(oauth.status().as_u16(), 400 | 403));
        let oauth_body = oauth.text().await?;
        assert!(oauth_body.contains("invalid_request") || oauth_body.contains("has_error"));
        Ok(())
    }
}
