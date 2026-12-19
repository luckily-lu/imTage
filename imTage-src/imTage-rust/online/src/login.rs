//! Only public CDN assets cross from the login WebView to the native HTTP
//! client. The official Pixiv pages, redirects, forms, cookies and challenges
//! stay inside the browser, at their original HTTPS origins.
use super::*;
use std::net::IpAddr;

pub struct LoginHost {
    pub name: &'static str,
    pub address: IpAddr,
    pub use_quic: bool,
}

pub struct LoginAsset {
    pub headers: String,
    pub bytes: Vec<u8>,
}

impl Engine {
    pub async fn pixiv_login_hosts(&self, retry: bool) -> Result<Vec<LoginHost>> {
        let route = self.settings().route;
        let network = self.network_for("pixiv", &route)?;
        let Some(direct) = network.direct else {
            return Ok(Vec::new());
        };
        let resolve = |name: &'static str| {
            let direct = &direct;
            async move {
                let (address, use_quic) = direct.login_host(name, retry).await?;
                Ok::<_, anyhow::Error>(LoginHost {
                    name,
                    address,
                    use_quic,
                })
            }
        };
        let (app, account, web) = tokio::join!(
            resolve("app-api.pixiv.net"),
            resolve("accounts.pixiv.net"),
            resolve("www.pixiv.net"),
        );
        let mut hosts = vec![app?, account?];
        // A web session is optional. A failed www lookup must not prevent the
        // app authorization flow from opening.
        if let Ok(web) = web {
            hosts.push(web);
        }
        self.network_for("pixiv", &route)?;
        Ok(hosts)
    }

    pub async fn pixiv_login_asset(&self, raw: &str, origin: &str) -> Result<LoginAsset> {
        let url = Url::parse(raw).map_err(|_| anyhow!("登录资源地址无效"))?;
        let host = url.host_str().context("缺少资源域名")?;
        ensure!(
            url.scheme() == "https"
                && url.port().is_none()
                && url.username().is_empty()
                && url.password().is_none()
                && (host == "pximg.net" || host.ends_with(".pximg.net")),
            "登录资源域名无效"
        );
        let network = self.network_for("pixiv", "nosni")?;
        let mut request = network
            .base
            .get(url)
            .timeout(Duration::from_secs(22))
            .header("User-Agent", PIXIV_WEB_USER_AGENT)
            .header("Referer", "https://accounts.pixiv.net/")
            .header("Accept-Encoding", "identity");
        if matches!(
            origin,
            "https://accounts.pixiv.net" | "https://app-api.pixiv.net" | "https://www.pixiv.net"
        ) {
            request = request.header("Origin", origin);
        }
        let response = network.send(request).await?;
        ensure!(
            response.status() == reqwest::StatusCode::OK,
            "无法加载登录资源"
        );
        // No Set-Cookie, credential headers, arbitrary redirect or synthesized
        // CORS permissions. WebView2 enforces the origin's actual restrictions.
        let mut headers = String::from("Cache-Control: no-store\r\n");
        for key in [
            "content-type",
            "content-encoding",
            "content-language",
            "access-control-allow-origin",
            "access-control-allow-credentials",
            "cross-origin-resource-policy",
            "content-security-policy",
            "x-content-type-options",
            "referrer-policy",
        ] {
            for value in response.headers().get_all(key) {
                if let Ok(value) = value.to_str() {
                    headers.push_str(&format!("{key}: {value}\r\n"));
                }
            }
        }
        let bytes = read_body(response, 8 << 20).await?;
        Ok(LoginAsset { headers, bytes })
    }
}
