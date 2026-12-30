use super::*;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Write;

#[derive(Default, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct BookmarkedTag {
    pub id: String,
    pub cid: String,
    pub raw: String,
    pub name: String,
    pub site: String,
    pub site_scope: Option<String>,
    pub qualifier: String,
    pub category: String,
}

#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub root: PathBuf,
    pub route: String,
    pub mirror: String,
    pub rating: String,
    pub ratings: Vec<String>,
    pub ai: String,
    pub thumb_quality: String,
    pub hover_motion: Option<bool>,
    pub pixiv_premium: Option<bool>,
    pub pixiv_popular_order: String,
    pub pixiv_min_bookmarks: u32,
    pub pixiv_search_duration: String,
    pub disabled: Vec<String>,
    pub excluded_tags: Vec<String>,
    pub excluded_tag_rules: Vec<crate::filter::GlobalExclusionRule>,
    pub bookmarked_tags: Vec<BookmarkedTag>,
    pub consent: bool,
    // Only DPAPI ciphertext is serialized here. Queue and manifest never see this field.
    pub accounts: String,
}

pub fn normalize_pixiv_popular_order(raw: &str) -> &'static str {
    match raw.trim() {
        "popular_male_desc" => "popular_male_desc",
        "popular_female_desc" => "popular_female_desc",
        _ => "popular_desc",
    }
}

pub fn normalize_pixiv_search_duration(raw: &str) -> &'static str {
    match raw.trim() {
        "within_last_day" => "within_last_day",
        "within_last_week" => "within_last_week",
        "within_last_month" => "within_last_month",
        "within_last_half_year" => "within_last_half_year",
        "within_last_year" => "within_last_year",
        _ => "",
    }
}

pub fn account_pixiv_premium(a: &Value) -> Option<bool> {
    a["isPremium"].as_bool().or_else(|| match field(a, "isPremium") {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    })
}

pub fn pixiv_premium_enabled(s: &Settings, a: &Value) -> bool {
    let logged_in = !field(a, "token").is_empty() || !field(a, "refresh").is_empty();
    if !logged_in {
        return false;
    }
    s.pixiv_premium
        .unwrap_or_else(|| account_pixiv_premium(a).unwrap_or(false))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RatingSet {
    pub general: bool,
    pub r18: bool,
    pub r18g: bool,
}

impl RatingSet {
    pub const fn all() -> Self {
        Self {
            general: true,
            r18: true,
            r18g: true,
        }
    }

    pub fn from_legacy(raw: &str) -> Self {
        match normalize_rating(raw) {
            "adult" => Self {
                general: false,
                r18: true,
                r18g: true,
            },
            "general" | "strict" => Self {
                general: true,
                r18: false,
                r18g: false,
            },
            _ => Self::all(),
        }
    }

    pub fn parse_list<S: AsRef<str>>(list: &[S]) -> Option<Self> {
        let mut set = Self {
            general: false,
            r18: false,
            r18g: false,
        };
        for item in list {
            match item.as_ref().trim().to_ascii_lowercase().as_str() {
                "general" | "safe" | "g" => set.general = true,
                "sensitive" | "ecchi" | "s" | "questionable" | "q" | "r18" | "r-18" | "adult"
                | "explicit" | "e" => set.r18 = true,
                "r18g" | "r-18g" | "gore" | "guro" => set.r18g = true,
                _ => {}
            }
        }
        if set.general || set.r18 || set.r18g {
            Some(set)
        } else {
            None
        }
    }

    pub fn from_settings(s: &Settings) -> Self {
        if !s.ratings.is_empty()
            && let Some(parsed) = Self::parse_list(&s.ratings)
        {
            return parsed;
        }
        Self::from_legacy(&s.rating)
    }

    pub fn to_vec(self) -> Vec<&'static str> {
        let mut out = Vec::with_capacity(3);
        if self.general {
            out.push("general");
        }
        if self.r18 {
            out.push("r18");
        }
        if self.r18g {
            out.push("r18g");
        }
        out
    }

    pub fn to_legacy(self) -> &'static str {
        if self.general && !self.r18 && !self.r18g {
            "general"
        } else if !self.general && (self.r18 || self.r18g) {
            "adult"
        } else {
            ""
        }
    }

    pub fn cache_key(self) -> String {
        let mut s = String::with_capacity(3);
        if self.general {
            s.push('g');
        }
        if self.r18 {
            s.push('r');
        }
        if self.r18g {
            s.push('x');
        }
        s
    }

    pub const fn allows_adult(self) -> bool {
        self.r18 || self.r18g
    }

    pub const fn adult_only(self) -> bool {
        !self.general && (self.r18 || self.r18g)
    }

    pub const fn only_gore(self) -> bool {
        self.r18g && !self.r18 && !self.general
    }

    pub const fn excludes_gore(self) -> bool {
        !self.r18g
    }

    pub fn matches(self, normalized_rating: &str, is_gore: bool) -> bool {
        if is_gore {
            return self.r18g;
        }
        match normalized_rating {
            "general" => self.general,
            "sensitive" | "questionable" | "explicit" => self.r18,
            _ => self.general,
        }
    }
}

pub fn normalize_rating(raw: &str) -> &'static str {
    match raw.trim() {
        "adult" | "explicit" | "r18" => "adult",
        "general" | "nonExplicit" => "general",
        "strict" | "safe" | "noSensitive" => "strict",
        _ => "",
    }
}

pub fn web_session_user_id(session: &str) -> Option<i64> {
    let (id, cred) = session.trim().split_once('_')?;
    if cred.is_empty() || cred.bytes().any(|b| b.is_ascii_whitespace()) {
        return None;
    }
    id.parse::<i64>().ok().filter(|&v| v > 0)
}

pub fn has_pixiv_credentials(dir: &Path) -> bool {
    let Ok(s) = read(dir) else {
        return false;
    };
    let Ok(a) = accounts(&s) else {
        return false;
    };
    !field(&a, "token").is_empty() || !field(&a, "refresh").is_empty()
}
pub(crate) fn atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let temp = path.with_extension(format!("{:016x}.tmp", rand::random::<u64>()));
    let mut f = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&temp)?;
    let result = (|| {
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&temp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result?;
    Ok(())
}
#[cfg(windows)]
fn protect(bytes: &[u8], encrypt: bool) -> Result<Vec<u8>> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{Foundation::LocalFree, Security::Cryptography::*};
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len().try_into()?,
        pbData: bytes.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    // DPAPI allocates the output blob with LocalAlloc. No UI, current user only.
    unsafe {
        let ok = if encrypt {
            CryptProtectData(
                &input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        ensure!(ok != 0, "无法使用当前 Windows 账户解密或保护凭据");
        let buf = std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize);
        let result = buf.to_vec();
        buf.fill(0);
        LocalFree(output.pbData.cast());
        Ok(result)
    }
}
#[cfg(not(windows))]
fn protect(_: &[u8], _: bool) -> Result<Vec<u8>> {
    bail!("仅 Windows 支持本地账号保护")
}
pub fn read(dir: &Path) -> Result<Settings> {
    let p = dir.join("online.json");
    if p.try_exists()? {
        return Ok(serde_json::from_slice(&fs::read(p)?)?);
    }
    let mut s = Settings::default();
    if let Some(root) = std::env::current_exe()?
        .parent()
        .and_then(|p| fs::read_to_string(p.join("online-root.txt")).ok())
    {
        s.root = PathBuf::from(root.trim_start_matches('\u{feff}').trim());
    }
    Ok(s)
}
pub fn accounts(s: &Settings) -> Result<Value> {
    if s.accounts.is_empty() {
        return Ok(json!({}));
    }
    Ok(serde_json::from_slice(&protect(
        &URL_SAFE_NO_PAD.decode(&s.accounts)?,
        false,
    )?)?)
}
pub fn public(s: &Settings) -> Result<Value> {
    let a = accounts(s)?;
    let mut v = serde_json::to_value(s)?;
    v.as_object_mut().unwrap().remove("accounts");
    if let Some(tags) = v["bookmarkedTags"].as_array_mut() {
        for tag in tags {
            if matches!(field(tag, "category"), "" | "其他") {
                tag["category"] = json!(sources::translate(field(tag, "id")).2);
            }
        }
    }
    let rs = RatingSet::from_settings(s);
    v["rating"] = json!(rs.to_legacy());
    v["ratings"] = json!(rs.to_vec());
    v["thumbQuality"] = json!(if s.thumb_quality == "standard" {
        "standard"
    } else {
        "hd"
    });
    v["hoverMotion"] = json!(s.hover_motion.unwrap_or(true));
    let pixiv_logged_in = !field(&a, "token").is_empty() || !field(&a, "refresh").is_empty();
    v["pixiv"] = json!(pixiv_logged_in);
    v["pixivWeb"] = json!(!field(&a, "webSession").is_empty());
    v["pixivUser"] = json!(field(&a, "userName"));
    v["pixivUserId"] = json!(field(&a, "userId"));
    v["pixivAccountPremium"] = match account_pixiv_premium(&a) {
        Some(flag) => json!(flag),
        None => Value::Null,
    };
    v["pixivPremium"] = json!(pixiv_premium_enabled(s, &a));
    v["pixivPopularOrder"] = json!(normalize_pixiv_popular_order(&s.pixiv_popular_order));
    v["pixivMinBookmarks"] = json!(s.pixiv_min_bookmarks);
    v["pixivSearchDuration"] = json!(normalize_pixiv_search_duration(&s.pixiv_search_duration));
    v["danbooru"] = json!(!field(&a, "key").is_empty());
    v["danbooruUser"] = json!(field(&a, "login"));
    v["oauth"] = json!(!field(&a, "clientId").is_empty());
    v["proxySet"] = json!(!field(&a, "proxy").is_empty());
    Ok(v)
}

fn push_excluded(list: &mut Vec<String>, raw: &str) -> Result<()> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    ensure!(trimmed.len() <= 256, "排除标签过长");
    ensure!(list.len() < 500, "排除标签数量已达上限");
    let low = trimmed.to_lowercase();
    if !list.iter().any(|x| x.to_lowercase() == low) {
        list.push(trimmed.to_owned());
    }
    Ok(())
}

pub fn save(dir: &Path, s: &mut Settings, changes: &Value) -> Result<()> {
    let next = patched(s, changes)?;
    commit(dir, s, next)
}

pub(super) fn patched(s: &Settings, changes: &Value) -> Result<Settings> {
    let mut next = s.clone();
    let mut a = accounts(s)?;
    let prev_uid = field(&a, "userId").to_owned();
    for key in [
        "token",
        "refresh",
        "key",
        "login",
        "clientId",
        "clientSecret",
        "proxy",
        "webSession",
        "userId",
        "userName",
    ] {
        if let Some(value) = changes[key].as_str() {
            ensure!(value.len() < 8192, "凭据太长");
            a[key] = json!(value.trim());
        }
    }
    if let Some(is_premium) = changes["isPremium"].as_bool() {
        a["isPremium"] = json!(is_premium);
    }
    if changes["clearPixiv"] == true {
        for k in [
            "token",
            "refresh",
            "clientId",
            "clientSecret",
            "webSession",
            "userId",
            "userName",
            "isPremium",
        ] {
            a[k] = Value::Null;
        }
        next.pixiv_premium = None;
    }
    if let Some(new_uid) = changes["userId"].as_str() {
        let trimmed = new_uid.trim();
        if !prev_uid.is_empty() && !trimmed.is_empty() && prev_uid != trimmed {
            next.pixiv_premium = None;
        }
    }
    // An OAuth sign-in may switch accounts while a previous web session is
    // still in storage. Never attach the old cookie to the new account.
    if changes["userId"].is_string()
        && web_session_user_id(field(&a, "webSession")).is_some_and(|id| id != number(&a["userId"]))
    {
        a["webSession"] = Value::Null;
    }
    if changes["clearDan"] == true {
        for k in ["login", "key"] {
            a[k] = Value::Null;
        }
    }
    if changes["clearProxy"] == true {
        a["proxy"] = Value::Null;
        if next.route == "custom" {
            next.route.clear();
        }
    }
    if let Some(route) = changes["route"].as_str() {
        ensure!(
            matches!(route, "" | "direct" | "custom" | "nosni"),
            "无效访问方式"
        );
        next.route = route.into();
    }
    if next.route == "custom" {
        reqwest::Proxy::all(field(&a, "proxy")).map_err(|_| anyhow!("代理地址无效"))?;
    }
    if let Some(m) = changes["mirror"].as_str() {
        if !m.trim().is_empty() {
            let u = Url::parse(m.trim())?;
            let host = u.host_str().unwrap_or("");
            let local_ip = host
                .trim_matches(|c| c == '[' || c == ']')
                .parse::<std::net::IpAddr>()
                .ok()
                .is_some_and(|ip| match ip {
                    std::net::IpAddr::V4(v4) => {
                        v4.is_loopback()
                            || v4.is_private()
                            || v4.is_link_local()
                            || v4.is_unspecified()
                    }
                    std::net::IpAddr::V6(v6) => v6.is_loopback() || v6.is_unspecified(),
                });
            ensure!(
                u.scheme() == "https"
                    && !host.is_empty()
                    && !host.eq_ignore_ascii_case("localhost")
                    && !host.ends_with(".local")
                    && !local_ip
                    && u.username().is_empty()
                    && u.password().is_none()
                    && u.query().is_none()
                    && u.fragment().is_none(),
                "镜像需要公开的、不含账号或参数的 HTTPS 地址"
            );
        }
        next.mirror = m.trim().trim_end_matches('/').into();
    }
    if let Some(arr) = changes["ratings"].as_array() {
        let raw_list: Vec<&str> = arr.iter().filter_map(Value::as_str).collect();
        let parsed = RatingSet::parse_list(&raw_list).context("至少需要保留一个内容分级")?;
        next.ratings = parsed.to_vec().into_iter().map(str::to_owned).collect();
        next.rating = parsed.to_legacy().into();
    } else if let Some(v) = changes["rating"].as_str() {
        ensure!(
            matches!(
                v.trim(),
                "" | "all" | "adult" | "explicit" | "r18" | "general" | "nonExplicit" | "strict" | "safe" | "noSensitive"
            ),
            "无效内容分级"
        );
        let parsed = RatingSet::from_legacy(v);
        next.rating = parsed.to_legacy().into();
        next.ratings = parsed.to_vec().into_iter().map(str::to_owned).collect();
    }
    if let Some(v) = changes["ai"].as_str() {
        next.ai = v.into();
    }
    if let Some(v) = changes["thumbQuality"].as_str() {
        ensure!(matches!(v, "" | "hd" | "standard"), "无效清晰度选项");
        next.thumb_quality = if v == "standard" {
            "standard".into()
        } else {
            "hd".into()
        };
    }
    if let Some(v) = changes["hoverMotion"].as_bool() {
        next.hover_motion = Some(v);
    }
    if let Some(v) = changes["pixivPremium"].as_bool() {
        next.pixiv_premium = Some(v);
    }
    if let Some(v) = changes["pixivPopularOrder"].as_str() {
        ensure!(
            matches!(
                v.trim(),
                "" | "popular_desc" | "popular_male_desc" | "popular_female_desc"
            ),
            "无效 Pixiv 人气排序选项"
        );
        next.pixiv_popular_order = normalize_pixiv_popular_order(v).into();
    }
    if let Some(v) = changes["pixivMinBookmarks"].as_u64() {
        next.pixiv_min_bookmarks = v.min(1_000_000) as u32;
    }
    if let Some(v) = changes["pixivSearchDuration"].as_str() {
        ensure!(
            matches!(
                v.trim(),
                "" | "within_last_day"
                    | "within_last_week"
                    | "within_last_month"
                    | "within_last_half_year"
                    | "within_last_year"
            ),
            "无效 Pixiv 搜索时间范围"
        );
        next.pixiv_search_duration = normalize_pixiv_search_duration(v).into();
    }
    if let Some(v) = changes["disabled"].as_array() {
        next.disabled = serde_json::from_value(json!(v))?;
    }
    if let Some(arr) = changes["excludedTags"].as_array() {
        let mut rebuilt = Vec::new();
        for item in arr {
            if let Some(tag) = item.as_str() {
                push_excluded(&mut rebuilt, tag)?;
            }
        }
        next.excluded_tags = rebuilt;
    }
    if let Some(tag) = changes["addExcludedTag"].as_str() {
        push_excluded(&mut next.excluded_tags, tag)?;
    }
    if let Some(arr) = changes["excludedTagRules"].as_array() {
        let mut rules: Vec<crate::filter::GlobalExclusionRule> = Vec::new();
        for item in arr.iter().take(500) {
            if let Ok(rule) = serde_json::from_value::<crate::filter::GlobalExclusionRule>(item.clone())
                && (!rule.cid.trim().is_empty() || !rule.raw.trim().is_empty())
            {
                rules.push(rule);
            }
        }
        next.excluded_tag_rules = rules;
    }
    if let Some(obj) = changes["addExcludedRule"].as_object()
        && let Ok(rule) = serde_json::from_value::<crate::filter::GlobalExclusionRule>(Value::Object(obj.clone()))
        && (!rule.cid.trim().is_empty() || !rule.raw.trim().is_empty())
    {
        ensure!(next.excluded_tag_rules.len() < 500, "排除标签数量已达上限");
        let dup = next.excluded_tag_rules.iter().position(|r| {
            (!rule.cid.is_empty() && r.cid == rule.cid && r.site_scope == rule.site_scope)
                || (rule.cid.is_empty()
                    && r.raw.eq_ignore_ascii_case(&rule.raw)
                    && r.site_scope == rule.site_scope)
        });
        if let Some(pos) = dup {
            next.excluded_tag_rules[pos] = rule.clone();
        } else {
            next.excluded_tag_rules.push(rule.clone());
        }
        let legacy_key = if !rule.raw.is_empty() { &rule.raw } else { &rule.cid };
        push_excluded(&mut next.excluded_tags, legacy_key)?;
    }
    if let Some(obj) = changes["removeExcludedRule"].as_object() {
        let target_cid = obj.get("cid").and_then(Value::as_str).unwrap_or("").trim();
        let target_raw = obj.get("raw").and_then(Value::as_str).unwrap_or("").trim();
        let target_scope = obj.get("siteScope").and_then(Value::as_str).map(str::to_owned);
        next.excluded_tag_rules.retain(|r| {
            let matches_id = (!target_cid.is_empty() && r.cid == target_cid)
                || (!target_raw.is_empty() && r.raw.eq_ignore_ascii_case(target_raw));
            let matches_scope = target_scope.is_none() || r.site_scope == target_scope;
            !(matches_id && matches_scope)
        });
        for needle in [target_cid, target_raw] {
            if !needle.is_empty() {
                let nl = needle.to_lowercase();
                next.excluded_tags.retain(|x| {
                    let xl = x.trim().to_lowercase();
                    xl != nl && xl.replace('_', " ") != nl.replace('_', " ")
                });
            }
        }
    }
    if let Some(tag) = changes["removeExcludedTag"].as_str() {
        let needle = tag.trim().to_lowercase();
        let needle_space = needle.replace('_', " ");
        next.excluded_tags.retain(|x| {
            let xl = x.trim().to_lowercase();
            xl != needle && xl.replace('_', " ") != needle_space
        });
        next.excluded_tag_rules.retain(|r| {
            let rl = r.raw.trim().to_lowercase();
            let cl = r.cid.trim().to_lowercase();
            rl != needle
                && rl.replace('_', " ") != needle_space
                && cl != needle
                && r.name.trim().to_lowercase() != needle
        });
    }
    if let Some(obj) = changes["toggleBookmarkedTag"].as_object() {
        let raw = obj
            .get("raw")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_owned();
        let cid = obj
            .get("cid")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_owned();
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or(if !cid.is_empty() { &cid } else { &raw })
            .trim()
            .to_owned();
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or(&id)
            .trim()
            .to_owned();
        let site = obj
            .get("site")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_owned();
        let site_scope = obj
            .get("siteScope")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let qualifier = obj
            .get("qualifier")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_owned();
        if !id.is_empty() && id.len() <= 256 {
            let key = id.to_lowercase().replace('_', " ");
            if let Some(pos) = next.bookmarked_tags.iter().position(|t| {
                (!cid.is_empty() && t.cid == cid)
                    || t.id.to_lowercase().replace('_', " ") == key
                    || (!raw.is_empty() && t.raw.eq_ignore_ascii_case(&raw))
            }) {
                next.bookmarked_tags.remove(pos);
            } else {
                ensure!(next.bookmarked_tags.len() < 300, "收藏标签数量已达上限");
                next.bookmarked_tags.push(BookmarkedTag {
                    id,
                    cid,
                    raw: if raw.is_empty() { name.clone() } else { raw },
                    name,
                    site,
                    site_scope,
                    qualifier,
                    category: field(&changes["toggleBookmarkedTag"], "category").trim().to_owned(),
                });
            }
        }
    }
    if changes["consent"] == true {
        next.consent = true;
    }
    if let Some(v) = changes["chosenRoot"].as_str() {
        next.root = v.into();
    }
    if let Some(map) = a.as_object_mut() {
        map.retain(|_, v| !v.is_null() && v.as_str().is_none_or(|s| !s.is_empty()));
    }
    if a.as_object().is_some_and(|m| !m.is_empty()) {
        next.accounts = URL_SAFE_NO_PAD.encode(protect(&serde_json::to_vec(&a)?, true)?);
    } else {
        next.accounts.clear();
    }
    Ok(next)
}

pub(super) fn commit(dir: &Path, s: &mut Settings, next: Settings) -> Result<()> {
    atomic(&dir.join("online.json"), &serde_json::to_vec(&next)?)?;
    *s = next;
    Ok(())
}
pub fn login() -> (String, String) {
    let verifier = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>());
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    (
        format!(
            "https://app-api.pixiv.net/web/v1/login?code_challenge={challenge}&code_challenge_method=S256&client=pixiv-android"
        ),
        verifier,
    )
}
pub fn callback(url: &str) -> Option<String> {
    let u = Url::parse(url).ok()?;
    if !u.username().is_empty() || u.password().is_some() || u.port().is_some() {
        return None;
    }
    if !((u.scheme() == "pixiv" && u.host_str() == Some("account") && u.path() == "/login")
        || (u.scheme() == "https"
            && u.host_str() == Some("app-api.pixiv.net")
            && u.path() == "/web/v1/users/auth/pixiv/callback"))
    {
        return None;
    }
    u.query_pairs()
        .find(|(k, _)| k == "code")
        .map(|(_, v)| v.into_owned())
        .filter(|code| !code.is_empty() && code.len() <= 4096)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn online_bookmarks_keep_categories_and_resolve_legacy_ids() -> Result<()> {
        let legacy: Settings = serde_json::from_value(json!({
            "bookmarkedTags": [{"id":"long_hair","raw":"long_hair","name":"长发"}]
        }))?;
        let next = patched(&legacy, &json!({
            "toggleBookmarkedTag": {"id":"demo_artist","category":"画师","site":"danbooru"}
        }))?;
        let saved: Settings = serde_json::from_slice(&serde_json::to_vec(&next)?)?;
        let view = public(&saved)?;
        assert_eq!(view["bookmarkedTags"][0]["category"], "人物属性");
        assert_eq!(view["bookmarkedTags"][1]["category"], "画师");
        let removed = patched(&saved, &json!({"toggleBookmarkedTag":{"id":"long hair"}}))?;
        assert_eq!(removed.bookmarked_tags.len(), 1);
        Ok(())
    }
    #[test]
    fn login_requires_pixiv_callback() {
        assert!(callback("https://other.invalid/?code=a").is_none());
        assert_eq!(
            callback("pixiv://account/login?code=xxx").as_deref(),
            Some("xxx")
        );
        let (url, v) = login();
        assert!(!url.contains(&v) && url.contains("code_challenge_method=S256"));
    }
    #[cfg(windows)]
    #[test]
    fn windows_account_storage() {
        let dir = std::env::temp_dir().join(format!("imtage-config-{:x}", rand::random::<u128>()));
        fs::create_dir(&dir).unwrap();
        let mut s = Settings::default();
        let val = "test-fixture-private-token";
        save(
            &dir,
            &mut s,
            &json!({"token":val,"proxy":val,"clientSecret":val}),
        )
        .unwrap();
        assert!(
            !fs::read_to_string(dir.join("online.json"))
                .unwrap()
                .contains(val)
        );
        assert_eq!(accounts(&read(&dir).unwrap()).unwrap()["token"], val);
        assert!(!public(&s).unwrap().to_string().contains(val));
        save(&dir, &mut s, &json!({"route":"nosni"})).unwrap();
        assert_eq!(read(&dir).unwrap().route, "nosni");
        assert!(save(&dir, &mut s, &json!({"mirror":"https://127.0.0.1/m"})).is_err());
        save(
            &dir,
            &mut s,
            &json!({"clearProxy":true,"thumbQuality":"standard","hoverMotion":false,"rating":"nonExplicit","addExcludedTag":"guro"}),
        )
        .unwrap();
        let pub_cfg = public(&s).unwrap();
        assert_eq!(pub_cfg["proxySet"], false);
        assert_eq!(pub_cfg["thumbQuality"], "standard");
        assert_eq!(pub_cfg["hoverMotion"], false);
        assert_eq!(pub_cfg["rating"], "general");
        assert_eq!(pub_cfg["excludedTags"], json!(["guro"]));
        save(&dir, &mut s, &json!({"rating":"adult","removeExcludedTag":"GURO","toggleBookmarkedTag":{"id":"blue archive","raw":"blue_archive","name":"碧蓝档案","site":"danbooru"}})).unwrap();
        let pub_cfg = public(&s).unwrap();
        assert_eq!(pub_cfg["rating"], "adult");
        assert_eq!(pub_cfg["ratings"], json!(["r18", "r18g"]));
        assert_eq!(pub_cfg["excludedTags"], json!([]));
        assert_eq!(pub_cfg["bookmarkedTags"].as_array().unwrap().len(), 1);
        save(&dir, &mut s, &json!({"ratings":["general","sensitive","r18"]})).unwrap();
        let pub_cfg = public(&s).unwrap();
        assert_eq!(pub_cfg["ratings"], json!(["general", "r18"]));
        assert!(save(&dir, &mut s, &json!({"ratings":[]})).is_err());
        assert_eq!(web_session_user_id("12345_abcdef"), Some(12345));
        assert_eq!(web_session_user_id("invalid"), None);
        fs::remove_file(dir.join("online.json")).unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn pixiv_premium_detection_toggle_and_filters() -> Result<()> {
        let base = Settings::default();
        // Logged out -> always false even if preference was set.
        let out = patched(&base, &json!({"pixivPremium": true}))?;
        assert_eq!(public(&out)?["pixivPremium"], false);

        // Logged in with OAuth is_premium = true -> auto-enabled by default.
        let prem_acc = patched(
            &base,
            &json!({"refresh": "rt-1", "userId": "100", "isPremium": true}),
        )?;
        let pub_prem = public(&prem_acc)?;
        assert_eq!(pub_prem["pixivAccountPremium"], true);
        assert_eq!(pub_prem["pixivPremium"], true);

        // Independent toggle turns it OFF cleanly despite account being premium.
        let disabled = patched(&prem_acc, &json!({"pixivPremium": false}))?;
        assert_eq!(public(&disabled)?["pixivAccountPremium"], true);
        assert_eq!(public(&disabled)?["pixivPremium"], false);

        // Turning it back ON and saving premium search options persists cleanly.
        let tuned = patched(
            &disabled,
            &json!({
                "pixivPremium": true,
                "pixivPopularOrder": "popular_male_desc",
                "pixivMinBookmarks": 1000,
                "pixivSearchDuration": "within_last_month"
            }),
        )?;
        let pub_tuned = public(&tuned)?;
        assert_eq!(pub_tuned["pixivPremium"], true);
        assert_eq!(pub_tuned["pixivPopularOrder"], "popular_male_desc");
        assert_eq!(pub_tuned["pixivMinBookmarks"], 1000);
        assert_eq!(pub_tuned["pixivSearchDuration"], "within_last_month");

        // Invalid values are rejected.
        assert!(patched(&tuned, &json!({"pixivPopularOrder": "bad"})).is_err());
        assert!(patched(&tuned, &json!({"pixivSearchDuration": "bad"})).is_err());

        // Clearing Pixiv resets account premium status and override.
        let cleared = patched(&tuned, &json!({"clearPixiv": true}))?;
        let pub_cleared = public(&cleared)?;
        assert!(pub_cleared["pixivAccountPremium"].is_null());
        assert_eq!(pub_cleared["pixivPremium"], false);
        Ok(())
    }
}
