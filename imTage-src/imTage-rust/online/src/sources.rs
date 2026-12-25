use super::*;
use serde::{Deserialize, Serialize};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

const TAG_COVER_TTL_SECS: i64 = 7 * 86_400;
const TAG_COVER_MAX_ENTRIES: usize = 2_400;
const TAG_COVER_MISS_TTL: Duration = Duration::from_secs(600);
const TAG_CATALOG_PAGES: i64 = 50;
const TAG_PAGE_SIZE: usize = 100;

// Cached URLs cannot be re-checked for the other tags on their source post.
// Reuse them only under the filters that admitted the post.
fn cover_scope(settings: &Settings) -> String {
    use sha2::{Digest, Sha256};
    let rating = config::RatingSet::from_settings(settings).cache_key();
    if settings.excluded_tags.is_empty() {
        return format!("v2:{rating}");
    }
    let digest = Sha256::digest(settings.excluded_tags.join("\0"));
    format!("v2:{rating}:{}", hex::encode(&digest[..16]))
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TagCoverEntry {
    site: String,
    url: String,
    #[serde(default)]
    fallback: String,
    score: i64,
    ts: i64,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct TagCoverDisk {
    schema: u32,
    entries: HashMap<String, TagCoverEntry>,
}

pub(crate) struct TagCoverStore {
    dir: PathBuf,
    entries: HashMap<String, TagCoverEntry>,
    // Keep a few other verified examples in memory for tags that would all
    // otherwise show the very same popular image.
    examples: HashMap<String, VecDeque<TagCoverEntry>>,
    misses: HashMap<String, Instant>,
    dirty: usize,
    last_save: Instant,
}

fn unix_now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn cover_key(site: &str, rating_mode: &str, ai_mode: &str, raw_or_id: &str) -> String {
    let tag = norm(raw_or_id).replace(' ', "_");
    format!("{site}|{rating_mode}|{ai_mode}|{tag}")
}

impl TagCoverStore {
    pub(crate) fn load(dir: &Path) -> Self {
        let now = unix_now_secs();
        let mut entries = HashMap::new();
        if !dir.as_os_str().is_empty() {
            let p = dir.join("online_tag_covers.json");
            if let Ok(bytes) = fs::read(&p)
                && let Ok(disk) = serde_json::from_slice::<TagCoverDisk>(&bytes)
            {
                for (k, v) in disk.entries {
                    if !v.url.is_empty() && now - v.ts < TAG_COVER_TTL_SECS {
                        entries.insert(k, v);
                    }
                }
            }
        }
        Self {
            dir: dir.to_path_buf(),
            entries,
            examples: HashMap::new(),
            misses: HashMap::new(),
            dirty: 0,
            last_save: Instant::now(),
        }
    }

    fn get(
        &self,
        site: &str,
        rating_mode: &str,
        ai_mode: &str,
        raw_or_id: &str,
    ) -> Option<(String, String)> {
        if raw_or_id.trim().is_empty() {
            return None;
        }
        let k = cover_key(site, rating_mode, ai_mode, raw_or_id);
        let e = self.entries.get(&k)?;
        if unix_now_secs() - e.ts >= TAG_COVER_TTL_SECS {
            return None;
        }
        Some((e.url.clone(), e.fallback.clone()))
    }

    fn count_for_scope(&self, site: &str, rating_mode: &str, ai_mode: &str) -> usize {
        let prefix = format!("{site}|{rating_mode}|{ai_mode}|");
        let now = unix_now_secs();
        self.entries
            .iter()
            .filter(|(k, v)| k.starts_with(&prefix) && now - v.ts < TAG_COVER_TTL_SECS)
            .count()
    }

    fn is_miss(&self, site: &str, rating_mode: &str, ai_mode: &str, raw_or_id: &str) -> bool {
        let k = cover_key(site, rating_mode, ai_mode, raw_or_id);
        self.misses
            .get(&k)
            .is_some_and(|t| t.elapsed() < TAG_COVER_MISS_TTL)
    }

    fn mark_miss(&mut self, site: &str, rating_mode: &str, ai_mode: &str, raw_or_id: &str) {
        if self.misses.len() > 2048 {
            self.misses.retain(|_, t| t.elapsed() < TAG_COVER_MISS_TTL);
        }
        self.misses.insert(
            cover_key(site, rating_mode, ai_mode, raw_or_id),
            Instant::now(),
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn record(
        &mut self,
        site: &str,
        rating_mode: &str,
        ai_mode: &str,
        raw_or_id: &str,
        url: &str,
        fallback: &str,
        score: i64,
    ) {
        if site.is_empty() || url.is_empty() || raw_or_id.trim().is_empty() {
            return;
        }
        let now = unix_now_secs();
        let k = cover_key(site, rating_mode, ai_mode, raw_or_id);
        self.misses.remove(&k);
        let examples = self.examples.entry(k.clone()).or_default();
        if !examples.iter().any(|item| item.url == url) {
            examples.push_front(TagCoverEntry {
                site: site.to_owned(),
                url: url.to_owned(),
                fallback: fallback.to_owned(),
                score,
                ts: now,
            });
            examples.truncate(24);
        }
        if let Some(cur) = self.entries.get(&k)
            && now - cur.ts < TAG_COVER_TTL_SECS
            && score <= cur.score
            && !cur.url.is_empty()
        {
            return;
        }
        self.entries.insert(
            k,
            TagCoverEntry {
                site: site.to_owned(),
                url: url.to_owned(),
                fallback: fallback.to_owned(),
                score,
                ts: now,
            },
        );
        self.dirty += 1;
        if self.entries.len() > TAG_COVER_MAX_ENTRIES {
            let mut by_ts: Vec<(String, i64)> =
                self.entries.iter().map(|(k, v)| (k.clone(), v.ts)).collect();
            by_ts.sort_by_key(|(_, ts)| *ts);
            let drop_n = self.entries.len().saturating_sub(TAG_COVER_MAX_ENTRIES - 200);
            for (old_k, _) in by_ts.into_iter().take(drop_n) {
                self.entries.remove(&old_k);
                self.examples.remove(&old_k);
            }
        }
        if self.dirty >= 16 || (self.dirty > 0 && self.last_save.elapsed() >= Duration::from_secs(4))
        {
            self.flush();
        }
    }

    fn flush(&mut self) {
        if self.dirty == 0 || self.dir.as_os_str().is_empty() {
            return;
        }
        let disk = TagCoverDisk {
            schema: 1,
            entries: self.entries.clone(),
        };
        if let Ok(bytes) = serde_json::to_vec(&disk) {
            let _ = config::atomic(&self.dir.join("online_tag_covers.json"), &bytes);
        }
        self.dirty = 0;
        self.last_save = Instant::now();
    }
}

pub(crate) fn is_maintenance_meta_tag(cat: &str, raw: &str) -> bool {
    if cat == "元数据" {
        return true;
    }
    let key = norm(raw).replace(' ', "_");
    matches!(
        key.as_str(),
        "highres"
            | "absurdres"
            | "incredibly_absurdres"
            | "lowres"
            | "bad_id"
            | "bad_pixiv_id"
            | "bad_twitter_id"
            | "bad_source"
            | "bad_link"
            | "translated"
            | "translation_request"
            | "check_translation"
            | "partially_translated"
            | "commentary"
            | "commentary_request"
            | "english_commentary"
            | "partial_commentary"
            | "commentary_typo"
            | "character_request"
            | "tagme"
            | "jpeg_artifacts"
            | "watermark"
            | "web_address"
            | "scan"
            | "fixme"
            | "md5_mismatch"
            | "third-party_edit"
            | "revised"
            | "no_more_details"
            | "duplicate"
            | "image_sample"
            | "sample_watermark"
            | "paid_reward"
            | "paid_reward_available"
    )
}

struct Lexicon {
    entries: Vec<(String, String, String)>,
    by: HashMap<String, usize>,
}
fn lexicon() -> &'static Lexicon {
    static LEX: OnceLock<Lexicon> = OnceLock::new();
    LEX.get_or_init(|| {
        let csv =
            include_bytes!("../../../../imTage-assets/imTage-tag-zh/imTage-cl-tagger-v2-zh.csv");
        let mut entries = vec![];
        let mut by = HashMap::new();
        for r in csv::Reader::from_reader(&csv[..])
            .records()
            .flatten()
            .filter(|r| r.len() >= 6)
        {
            let k = norm(&r[1]);
            let zh = r[3].to_string();
            by.insert(k.clone(), entries.len());
            if !zh.is_empty() {
                by.entry(norm(&zh)).or_insert(entries.len());
            }
            entries.push((k, zh, r[4].to_string()));
        }
        Lexicon { entries, by }
    })
}
pub(crate) fn norm(t: &str) -> String {
    t.trim().replace('_', " ").to_lowercase()
}
pub(crate) fn norm_badge_token(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_space = true;
    for ch in raw.trim().chars() {
        if ch == '_' || ch == '-' || ch.is_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
            prev_space = false;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}
pub(crate) fn default_feed_limit(raw: i64) -> i64 {
    if raw <= 0 {
        30
    } else {
        raw.clamp(1, 40)
    }
}
pub(crate) fn translate(tag: &str) -> (String, String, String) {
    let k = norm(tag);
    let lex = lexicon();
    lex.by
        .get(&k)
        .map(|&i| lex.entries[i].clone())
        .unwrap_or_else(|| (k, tag.into(), "其他".into()))
}
pub(crate) fn is_r18_tag_str(raw: &str) -> bool {
    let n = norm_badge_token(raw);
    if n.is_empty() {
        return false;
    }
    let compact = n.replace(' ', "");
    matches!(compact.as_str(), "r18" | "r18g")
}
pub(crate) fn is_ai_tag_str(raw: &str) -> bool {
    let n = norm_badge_token(raw);
    if n.is_empty() {
        return false;
    }
    matches!(
        n.as_str(),
        "ai generated"
            | "ai assisted"
            | "ai art"
            | "ai illust"
            | "ai illustration"
            | "ai生成"
            | "aiイラスト"
    )
}
pub(crate) fn is_gore_tag_str(raw: &str) -> bool {
    let n = norm_badge_token(raw);
    if n.is_empty() {
        return false;
    }
    let compact = n.replace(' ', "");
    if compact == "r18g" || compact.contains("r18g") {
        return true;
    }
    matches!(
        n.as_str(),
        "r 18g"
            | "r18g"
            | "guro"
            | "gore"
            | "ryona"
            | "snuff"
            | "decapitation"
            | "dismemberment"
            | "amputation"
            | "disembowelment"
            | "evisceration"
            | "necrophilia"
            | "severed head"
            | "beheading"
            | "impaled"
            | "cannibalism"
            | "corpse"
            | "dead body"
            | "execution"
            | "hanging"
            | "torture"
            | "entrails"
            | "internal organs"
            | "intestines"
            | "bloodbath"
            | "blood splatter"
            | "extreme violence"
            | "grotesque"
            | "mutilation"
            | "bisection"
            | "flaying"
            | "vivisection"
            | "body horror"
            | "eye trauma"
            | "missing limb"
            | "headless"
            | "slit throat"
            | "skewered"
            | "laceration"
            | "guts"
            | "グロ"
            | "グロテスク"
            | "リョナ"
            | "欠損"
            | "四肢切断"
            | "斬首"
            | "斬首死体"
            | "死体"
            | "猟奇"
            | "残酷"
            | "内臓"
            | "解体"
            | "肢解"
            | "断肢"
            | "分尸"
            | "斩首"
            | "血腥"
            | "猎奇"
            | "尸体"
            | "残酷描写"
            | "尸奸"
            | "尸体奸"
            | "切割"
    )
}

pub(crate) fn has_r18_tag(tags: &[Value]) -> bool {
    tags.iter().any(|t| {
        is_r18_tag_str(field(t, "id"))
            || is_r18_tag_str(field(t, "raw"))
            || is_r18_tag_str(field(t, "name"))
    })
}

pub(crate) fn has_ai_tag(tags: &[Value]) -> bool {
    tags.iter().any(|t| {
        is_ai_tag_str(field(t, "id"))
            || is_ai_tag_str(field(t, "raw"))
            || is_ai_tag_str(field(t, "name"))
    })
}

pub(crate) fn is_gore_work(site: &str, v: &Value, tags: &[Value]) -> bool {
    if site == "pixiv" {
        let xr = number(&v["x_restrict"])
            .max(number(&v["xRestrict"]))
            .max(number(&v["restrict"]));
        if xr >= 2
            || number(&v["illust_content_type"]["grotesque"]) >= 1
            || v["is_grotesque"] == true
        {
            return true;
        }
    }
    tags.iter().any(|t| {
        is_gore_tag_str(field(t, "id"))
            || is_gore_tag_str(field(t, "raw"))
            || is_gore_tag_str(field(t, "name"))
    })
}

#[cfg(test)]
pub(crate) fn rating_matches(setting: &str, normalized_rating: &str) -> bool {
    config::RatingSet::from_legacy(setting).matches(normalized_rating, false)
}
#[derive(Clone, Default)]
pub(crate) struct ExcludedMatcher {
    exact: HashSet<String>,
}
impl ExcludedMatcher {
    pub(crate) fn from_list(list: &[String]) -> Self {
        let mut exact = HashSet::new();
        for raw in list {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            let n = norm(trimmed);
            let compact = n.replace('-', "");
            exact.insert(n.clone());
            exact.insert(n.replace(' ', "_"));
            if matches!(compact.as_str(), "r18" | "r18g") {
                exact.insert(compact);
            }
            let (id, zh, _) = translate(trimmed);
            let id_n = norm(&id);
            if !id_n.is_empty() {
                exact.insert(id_n.clone());
                exact.insert(id_n.replace(' ', "_"));
            }
            let zh_n = norm(&zh);
            if !zh_n.is_empty() {
                exact.insert(zh_n);
            }
        }
        Self { exact }
    }
    pub(crate) fn matches_tag_fields(&self, id: &str, raw: &str, name: &str) -> bool {
        if self.exact.is_empty() {
            return false;
        }
        for cand in [id, raw, name] {
            if cand.is_empty() {
                continue;
            }
            let n = norm(cand);
            if self.exact.contains(&n) || self.exact.contains(&n.replace(' ', "_")) {
                return true;
            }
            let compact = n.replace('-', "");
            if matches!(compact.as_str(), "r18" | "r18g") && self.exact.contains(&compact) {
                return true;
            }
        }
        false
    }
    pub(crate) fn matches_tags(&self, tags: &[Value]) -> bool {
        if self.exact.is_empty() {
            return false;
        }
        tags.iter().any(|t| {
            self.matches_tag_fields(field(t, "id"), field(t, "raw"), field(t, "name"))
        })
    }
}
pub(crate) fn suggest_many(q: &str, limit: usize) -> Vec<Value> {
    let k = norm(q);
    if k.is_empty() {
        return vec![];
    }
    let mut v = vec![];
    for mode in 0..3 {
        for (id, zh, cat) in &lexicon().entries {
            let zh_l = zh.to_lowercase();
            let rank = if id == &k || zh_l == k {
                0
            } else if id.starts_with(&k) || zh_l.starts_with(&k) {
                1
            } else if id.contains(&k) || zh_l.contains(&k) {
                2
            } else {
                3
            };
            if rank == mode {
                v.push(json!({"id":id.replace(' ',"_"),"raw":id.replace(' ',"_"),"name":zh,"category":cat}));
            }
            if v.len() >= limit {
                return v;
            }
        }
    }
    v
}
pub fn suggest(q: &str) -> Value {
    json!(suggest_many(q, 12))
}
fn timestamp(v: &Value) -> i64 {
    v.as_str()
        .and_then(|t| OffsetDateTime::parse(t, &Rfc3339).ok())
        .map(|t| t.unix_timestamp())
        .unwrap_or_else(|| number(v))
}
fn tags(row: &Value, site: &str) -> Vec<Value> {
    let mut out = vec![];
    let mut add = |t: &str, translated: &str, kind: &str| {
        let (id, mut name, mut category) = translate(t);
        if !translated.is_empty() {
            name = translated.into();
        }
        if !kind.is_empty() {
            category = kind.into();
        }
        out.push(json!({"raw":t,"id":id,"name":name,"category":category,"source":"site"}));
    };
    if site == "danbooru" {
        let mut added = false;
        for (group, category) in [
            ("artist", "画师"),
            ("character", "角色"),
            ("copyright", "作品"),
            ("general", ""),
            ("meta", "元数据"),
        ] {
            for t in field(row, &format!("tag_string_{group}")).split_whitespace() {
                add(t, "", category);
                added = true;
            }
        }
        if added {
            return out;
        }
    }
    if let Some(list) = row["tags"].as_array() {
        for tag in list {
            if let Some(t) = tag.as_str() {
                add(t, "", "");
            } else {
                add(field(tag, "name"), field(tag, "translated_name"), "");
            }
        }
    } else {
        for t in field(
            row,
            if site == "danbooru" {
                "tag_string"
            } else {
                "tags"
            },
        )
        .split_whitespace()
        {
            add(t, "", "");
        }
    }
    out
}
fn first<'a>(v: &'a Value, keys: &[&str]) -> &'a str {
    keys.iter()
        .map(|k| field(v, k))
        .find(|t| !t.is_empty())
        .unwrap_or("")
}
fn first_str<'a>(vals: &[&'a str]) -> &'a str {
    vals.iter().copied().find(|t| !t.is_empty()).unwrap_or("")
}
fn url_ext(url: &str) -> String {
    url.split('?')
        .next()
        .unwrap_or("")
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
}
fn is_static_img(url: &str) -> bool {
    !url.is_empty() && matches!(url_ext(url).as_str(), "jpg" | "jpeg" | "png" | "webp")
}
fn is_video_url(url: &str) -> bool {
    !url.is_empty() && matches!(url_ext(url).as_str(), "mp4" | "webm")
}
fn danbooru_variant<'a>(v: &'a Value, kinds: &[&str], static_only: bool) -> &'a str {
    let Some(list) = v["media_asset"]["variants"].as_array() else {
        return "";
    };
    for kind in kinds {
        for item in list {
            if field(item, "type") == *kind {
                let u = field(item, "url");
                if !u.is_empty() && (!static_only || is_static_img(u)) {
                    return u;
                }
            }
        }
    }
    ""
}
fn pixiv_upgrade_thumb(raw: &str, hd: bool) -> Option<String> {
    let prefix = "https://i.pximg.net/c/";
    let rest = raw.strip_prefix(prefix)?;
    let (_, tail) = rest.split_once('/')?;
    if let Some(img_path) = tail.strip_prefix("img-master/img/") {
        return Some(if hd {
            format!("https://i.pximg.net/img-master/img/{img_path}")
        } else {
            format!("https://i.pximg.net/c/540x540_70/img-master/img/{img_path}")
        });
    }
    if let Some(custom_path) = tail.strip_prefix("custom-thumb/img/")
        && let Some(stem) = custom_path.strip_suffix("_custom1200.jpg")
    {
        return Some(if hd {
            format!("https://i.pximg.net/img-master/img/{stem}_master1200.jpg")
        } else {
            format!("https://i.pximg.net/c/540x540_70/img-master/img/{stem}_master1200.jpg")
        });
    }
    None
}
impl Engine {
    pub(crate) fn convert(&self, s: &str, v: &Value) -> Option<Value> {
        self.convert_inner(s, v, true)
    }
    pub(crate) fn convert_unfiltered(&self, s: &str, v: &Value) -> Option<Value> {
        self.convert_inner(s, v, false)
    }
    fn convert_inner(&self, s: &str, v: &Value, apply_filters: bool) -> Option<Value> {
        let pix = s == "pixiv";
        let dan = s == "danbooru";
        let id = number(&v["id"]).max(number(&v["illust_id"]));
        if id <= 0 {
            return None;
        }
        let tags = tags(v, s);
        let ai = number(&v["illust_ai_type"]) == 2
            || number(&v["aiType"]) == 2
            || number(&v["ai_type"]) == 2
            || has_ai_tag(&tags);
        let xr = number(&v["x_restrict"])
            .max(number(&v["xRestrict"]))
            .max(number(&v["restrict"]));
        let sanity = number(&v["sanity_level"]);
        let is_gore = is_gore_work(s, v, &tags);
        let r18_tag = has_r18_tag(&tags);
        let site_rating = if pix {
            let sexual_flag = number(&v["illust_content_type"]["sexual"]);
            if xr >= 1 || r18_tag || sanity >= 4 || sexual_flag >= 1 {
                "explicit"
            } else {
                "general"
            }
        } else {
            match field(v, "rating") {
                "g" | "general" | "safe" => "general",
                "s" if !dan => "general",
                "s" | "sensitive" | "q" | "questionable" | "e" | "explicit" => "explicit",
                _ if s == "safebooru" => "general",
                _ => "unknown",
            }
        };
        let rating = if is_gore || site_rating == "explicit" || r18_tag {
            "explicit"
        } else {
            site_rating
        };
        let content_badge = if is_gore {
            "R18G"
        } else if rating == "explicit" {
            "R18"
        } else {
            ""
        };
        let settings = self.settings();
        let rating_set = config::RatingSet::from_settings(&settings);
        let hd = settings.thumb_quality != "standard";
        // In the proxy-free route, Yande.re/Safebooru "sample" URLs are often full-size
        // originals (sometimes several MB or more). Use their lightweight preview_url
        // for the grid; the viewer still receives the larger preview handle on demand.
        let hd_grid = hd && !(settings.route == "nosni" && matches!(s, "yandere" | "safebooru"));
        if apply_filters {
            if !rating_set.matches(rating, is_gore)
                || (settings.ai == "exclude" && ai)
                || (settings.ai == "only" && !ai)
            {
                return None;
            }
            let matcher = ExcludedMatcher::from_list(&settings.excluded_tags);
            if matcher.matches_tags(&tags) {
                return None;
            }
        }
        let total = number(&v["page_count"])
            .max(number(&v["pageCount"]))
            .max(number(&v["illust_page_count"]))
            .max(v["meta_pages"].as_array().map_or(0, |rows| rows.len() as i64))
            .max(1);
        let mut pages = vec![];
        let urls = &v["image_urls"];
        let raw_original = if pix {
            field(&v["meta_single_page"], "original_image_url")
        } else {
            field(v, "file_url")
        };
        let ext = url_ext(raw_original);
        let is_ugoira = pix
            && (field(v, "type") == "ugoira"
                || number(&v["illust_type"]) == 2
                || number(&v["illustType"]) == 2);
        let animated = is_ugoira
            || matches!(ext.as_str(), "gif" | "mp4" | "webm" | "zip" | "swf")
            || matches!(field(v, "file_ext"), "gif" | "mp4" | "webm" | "zip" | "swf")
            || field(v, "tag_string_meta")
                .split_whitespace()
                .any(|t| matches!(t, "animated_png" | "animated_webp"));
        let original = if animated { "" } else { raw_original };

        let mut motion_kind = "";
        let mut motion_url = "";
        if is_ugoira {
            motion_kind = "ugoira";
        } else if animated {
            let sample_video = [
                danbooru_variant(v, &["sample", "original"], false),
                field(v, "large_file_url"),
                field(v, "sample_url"),
                raw_original,
            ]
            .into_iter()
            .find(|u| is_video_url(u));
            if let Some(vid) = sample_video {
                motion_kind = "video";
                motion_url = vid;
            } else if !raw_original.is_empty()
                && matches!(ext.as_str(), "gif" | "webp" | "png")
            {
                motion_kind = "image";
                motion_url = raw_original;
            } else {
                let fallback_gif = first(v, &["large_file_url", "sample_url"]);
                if url_ext(fallback_gif) == "gif" {
                    motion_kind = "image";
                    motion_url = fallback_gif;
                }
            }
        }

        let upgraded_thumb;
        let mut thumb_fallback = "";
        let mut thumb;
        let mut preview;
        if pix {
            let app_thumb = if hd {
                first(urls, &["large", "medium", "square_medium"])
            } else {
                first(urls, &["medium", "large", "square_medium"])
            };
            if !app_thumb.is_empty() {
                thumb = app_thumb;
                preview = first(urls, &["large", "medium"]);
            } else {
                let raw_rank = field(v, "url");
                if let Some(up) = pixiv_upgrade_thumb(raw_rank, hd) {
                    upgraded_thumb = up;
                    thumb = &upgraded_thumb;
                    preview = &upgraded_thumb;
                    thumb_fallback = raw_rank;
                } else {
                    thumb = raw_rank;
                    preview = raw_rank;
                }
            }
        } else if dan {
            let raw_preview = field(v, "preview_file_url");
            let large_img = if is_static_img(field(v, "large_file_url")) {
                field(v, "large_file_url")
            } else {
                ""
            };
            let orig_img = if is_static_img(original) { original } else { "" };
            let v720 = danbooru_variant(v, &["720x720", "sample", "360x360"], true);
            let v360 = danbooru_variant(v, &["360x360", "720x720"], true);
            let vsample = danbooru_variant(v, &["sample", "720x720", "360x360"], true);
            thumb = if hd {
                first_str(&[v720, large_img, orig_img, raw_preview])
            } else {
                first_str(&[v360, raw_preview, large_img, orig_img])
            };
            preview = first_str(&[large_img, vsample, orig_img, thumb, raw_preview]);
            if thumb != raw_preview && !raw_preview.is_empty() {
                thumb_fallback = raw_preview;
            }
        } else {
            let raw_preview = first(v, &["preview_url", "url"]);
            let sample_img = if is_static_img(field(v, "sample_url")) {
                field(v, "sample_url")
            } else {
                ""
            };
            let jpeg_img = if is_static_img(field(v, "jpeg_url")) {
                field(v, "jpeg_url")
            } else {
                ""
            };
            let orig_img = if is_static_img(original) { original } else { "" };
            thumb = if hd_grid {
                first_str(&[sample_img, jpeg_img, orig_img, raw_preview])
            } else {
                first_str(&[raw_preview, sample_img, jpeg_img, orig_img])
            };
            preview = first_str(&[sample_img, jpeg_img, orig_img, raw_preview]);
            if thumb != raw_preview && !raw_preview.is_empty() {
                thumb_fallback = raw_preview;
            }
        }
        if preview.is_empty() {
            preview = first_str(&[original, thumb]);
        }
        if thumb.is_empty() {
            thumb = preview;
        }
        let width = number(&v["width"]).max(number(&v["image_width"]));
        let height = number(&v["height"]).max(number(&v["image_height"]));
        if let Some(rows) = v["meta_pages"].as_array() {
            for (i, p) in rows.iter().enumerate() {
                let u = &p["image_urls"];
                pages.push(json!({"page":i,
              "thumb":self.handle(s,first(u,&["medium","square_medium","small","large"]),false),
              "preview":self.handle(s,first(u,&["large","medium","small"]),false),
              "original":if animated{Value::Null}else{self.handle(s,field(u,"original"),true)},"width":number(&p["width"]),"height":number(&p["height"])}));
            }
        }
        if pages.is_empty() {
            pages.push(json!({"page":0,"preview":self.handle(s,preview,false),"original":self.handle(s,original,true),"width":width,"height":height}));
        }
        let author = if pix {
            first_str(&[
                first(&v["user"], &["name", "account"]),
                field(v, "userName"),
                field(v, "user_name"),
            ])
        } else {
            first(v, &["tag_string_artist", "author", "owner"])
        };
        let title = first(v, &["title", "illust_title"]);
        let thumb_handle = self.handle(s, thumb, false);
        let thumb_fallback_handle = self.handle(s, thumb_fallback, false);
        if thumb_handle.is_null() && pages[0]["preview"].is_null() {
            return None;
        }
        let motion_handle = self.handle_motion(s, motion_url);
        let popularity = number(&v["total_bookmarks"])
            .max(number(&v["bookmarkCount"]))
            .max(number(&v["score"]))
            .max(number(&v["fav_count"]));
        // Passively harvest rating-verified static covers for tags encountered while browsing.
        if apply_filters && !animated && !thumb.is_empty() && !thumb_handle.is_null() {
            let rating_key = cover_scope(&settings);
            let ai_mode = settings.ai.as_str();
            let mut covers = self.tag_covers.lock().unwrap();
            for t in tags.iter().take(64) {
                let raw_t = field(t, "raw");
                let id_t = field(t, "id");
                if !raw_t.is_empty() {
                    covers.record(s, &rating_key, ai_mode, raw_t, thumb, thumb_fallback, popularity);
                }
                if !id_t.is_empty() && norm(id_t) != norm(raw_t) {
                    covers.record(s, &rating_key, ai_mode, id_t, thumb, thumb_fallback, popularity);
                }
            }
        }
        Some(
            json!({"site":s,"remote":id.to_string(),"total":total,"title":if title.is_empty(){format!("#{id}")}else{title.to_string()},
        "author":if author.is_empty(){field(v,"user_name")}else{author},
        "artistId":number(&v["user"]["id"]).max(number(&v["user_id"])).max(number(&v["userId"])).to_string(),
        "thumb":thumb_handle,"thumbFallback":thumb_fallback_handle,"pages":pages,"width":width,"height":height,
        "animated":animated,"motion":motion_handle,"motionKind":motion_kind,"ai":ai,"rating":rating,"gore":is_gore,"contentBadge":content_badge,"sanity":sanity,"popularity":popularity,"tags":tags,
        "time":(["created_at","change","create_date","createDate","date_timestamp"]).iter().map(|k|timestamp(&v[*k])).max().unwrap_or(0)}),
        )
    }
    pub(crate) async fn source(&self, data: &Value, detail: bool) -> Result<Value> {
        let s = site(data)?;
        let mode = field(data, "mode");
        let page = number(&data["page"]).clamp(1, 10000);
        let id = number(&data["remote"]);
        let artist = number(&data["artistId"]);
        ensure!(!detail || id > 0, "无效作品编号");
        let period = match field(data, "period") {
            "week" => "week",
            "month" => "month",
            _ => "day",
        };
        let settings = self.settings();
        let rating_set = config::RatingSet::from_settings(&settings);
        let query = field(data, "q");
        ensure!(query.len() <= 1024, "关键词过长");
        let terms = query
            .split_whitespace()
            .take(32)
            .map(|v| {
                (
                    v.starts_with('-'),
                    translate(v.trim_start_matches('-')).0.replace(' ', "_"),
                )
            })
            .collect::<Vec<_>>();
        let limit = default_feed_limit(number(&data["limit"]));
        let take = if s == "danbooru" { 2 } else { 8 };
        let mut search_tokens: Vec<String> = terms
            .iter()
            .take(take)
            .map(|(neg, k)| if *neg { format!("-{k}") } else { k.clone() })
            .collect();
        let has_rating_term = search_tokens
            .iter()
            .any(|t| t.contains("rating:") || t.contains("r-18") || t.contains("r18"));
        let mut search = search_tokens.join(" ");
        let mut args = vec![];
        let mut public = false;
        let mut can_page = true;
        let cursor = field(data, "cursor");
        let mut explicit_url: Option<Url> = None;
        let mut blend_pixiv_r18_rank: Option<&'static str> = None;
        let url = match s {
            "danbooru" => {
                if detail {
                    format!("https://danbooru.donmai.us/posts/{id}.json")
                } else if mode == "rank" {
                    args.push(("scale", period.into()));
                    "https://danbooru.donmai.us/explore/posts/popular.json".into()
                } else {
                    if mode == "discover" && query.is_empty() {
                        search_tokens.push("order:rank".into());
                    }
                    if !has_rating_term && search_tokens.len() < 2 {
                        if rating_set.only_gore() {
                            search_tokens.push("guro".into());
                        } else if rating_set.adult_only() {
                            search_tokens.push("-rating:g".into());
                        } else if !rating_set.allows_adult() {
                            search_tokens.push("rating:g".into());
                        } else if rating_set.excludes_gore() {
                            search_tokens.push("-guro".into());
                        }
                    }
                    search = search_tokens.join(" ");
                    args.push(("tags", search));
                    "https://danbooru.donmai.us/posts.json".into()
                }
            }
            "yandere" => {
                if detail {
                    search = format!("id:{id}");
                } else if !has_rating_term && !(query.is_empty() && mode == "rank") {
                    if rating_set.only_gore() {
                        search_tokens.push("guro".into());
                    } else if rating_set.adult_only() {
                        search_tokens.push("-rating:s".into());
                    } else if !rating_set.allows_adult() {
                        search_tokens.push("rating:s".into());
                    }
                    if rating_set.excludes_gore() && search_tokens.len() < 6 {
                        search_tokens.push("-guro".into());
                    }
                    search = search_tokens.join(" ");
                }
                if !detail && query.is_empty() && mode == "rank" {
                    can_page = false;
                    args.push((
                        "period",
                        match period {
                            "week" => "1w",
                            "month" => "1m",
                            _ => "1d",
                        }
                        .into(),
                    ));
                    "https://yande.re/post/popular_recent.json".into()
                } else {
                    args.push(("tags", search));
                    "https://yande.re/post.json".into()
                }
            }
            "safebooru" => {
                if !detail && (mode == "rank" || !rating_set.general) {
                    return Ok(json!({"items":[],"more":false,"unsupported":true}));
                }
                if detail {
                    args.push(("id", id.to_string()));
                } else {
                    if settings.route != "nosni" && query.is_empty() && mode == "discover" {
                        search_tokens.push("sort:score:desc".into());
                    }
                    if !has_rating_term && !rating_set.allows_adult() {
                        search_tokens.push("rating:safe".into());
                    }
                    search = search_tokens.join(" ");
                }
                args.push(("tags", search));
                args.push(("pid", (page - 1).to_string()));
                "https://safebooru.org/index.php?page=dapi&s=post&q=index&json=1".into()
            }
            _ => {
                let a = config::accounts(&settings)?;
                public = field(&a, "token").is_empty() && field(&a, "refresh").is_empty();
                if public {
                    if detail {
                        format!("https://www.pixiv.net/ajax/illust/{id}/pages")
                    } else {
                        if !query.is_empty()
                            || mode == "latest"
                            || artist > 0
                            || rating_set.adult_only()
                        {
                            return Ok(json!({"items":[],"more":false,"unsupported":true}));
                        }
                        args.extend([
                            ("mode", format!("{period}ly").replace("dayly", "daily")),
                            ("p", page.to_string()),
                        ]);
                        "https://www.pixiv.net/ranking.php?format=json".into()
                    }
                } else {
                    if !detail && let Some(next_url) = self.resolve_cursor(cursor) {
                        explicit_url = Some(next_url);
                        String::new()
                    } else {
                        if !detail {
                            args.push(("offset", ((page - 1) * 30).to_string()));
                            args.push(("filter", "for_android".into()));
                        }
                        let path = if detail {
                            args.push(("illust_id", id.to_string()));
                            "illust/detail"
                        } else if artist > 0 {
                            args.push(("user_id", artist.to_string()));
                            "user/illusts"
                        } else if !query.is_empty() {
                            let mut positive_q = query
                                .split_whitespace()
                                .filter(|w| !w.starts_with('-'))
                                .collect::<Vec<_>>()
                                .join(" ");
                            if rating_set.only_gore()
                                && !positive_q.to_lowercase().contains("r-18g")
                                && !positive_q.to_lowercase().contains("r18g")
                            {
                                if !positive_q.is_empty() {
                                    positive_q.push(' ');
                                }
                                positive_q.push_str("R-18G");
                            } else if rating_set.adult_only()
                                && !positive_q.to_lowercase().contains("r-18")
                                && !positive_q.to_lowercase().contains("r18")
                            {
                                if !positive_q.is_empty() {
                                    positive_q.push(' ');
                                }
                                positive_q.push_str("R-18");
                            }
                            args.extend([
                                (
                                    "word",
                                    if positive_q.is_empty() {
                                        query.into()
                                    } else {
                                        positive_q
                                    },
                                ),
                                ("search_target", "partial_match_for_tags".into()),
                                ("sort", "date_desc".into()),
                            ]);
                            "search/illust"
                        } else if mode == "rank" {
                            let rank_mode = if rating_set.only_gore() {
                                "week_r18g"
                            } else if rating_set.adult_only() {
                                if period == "day" { "day_r18" } else { "week_r18" }
                            } else if rating_set.allows_adult() && period == "day" {
                                blend_pixiv_r18_rank = Some("day_r18");
                                "day"
                            } else if rating_set.allows_adult() && period == "week" {
                                blend_pixiv_r18_rank = Some("week_r18");
                                "week"
                            } else {
                                period
                            };
                            args.push(("mode", rank_mode.into()));
                            "illust/ranking"
                        } else if mode == "latest" {
                            args.push(("content_type", "illust".into()));
                            "illust/new"
                        } else {
                            args.push(("content_type", "illust".into()));
                            "illust/recommended"
                        };
                        format!("https://app-api.pixiv.net/v1/{path}")
                    }
                }
            }
        };
        if s != "pixiv" && !detail {
            args.push(("limit", limit.to_string()));
            if s != "safebooru" {
                args.push(("page", page.to_string()));
            }
        }
        let url = if let Some(u) = explicit_url {
            u
        } else {
            let mut url = Url::parse(&url)?;
            url.query_pairs_mut().extend_pairs(args);
            url
        };
        let bytes = self.fetch(s, url, true, 12 << 20, None).await?;
        if s == "safebooru" && bytes.is_empty() {
            ensure!(!detail, "作品不存在");
            return Ok(json!({"items":[],"more":false,"public":public,"nextCursor":Value::Null}));
        }
        let result: Value = serde_json::from_slice(&bytes).context("图源没有返回 JSON 数据")?;
        if public && detail {
            let rows = result["body"].as_array().context("Pixiv 作品需要登录")?;
            let meta=rows.iter().map(|p|json!({"image_urls":{"small":p["urls"]["small"],"large":p["urls"]["regular"],"original":p["urls"]["original"]},"width":p["width"],"height":p["height"]})).collect::<Vec<_>>();
            ensure!(!rows.is_empty(), "作品已下架");
            let row = json!({"id":id,"meta_pages":meta,"page_count":rows.len(),"url":rows[0]["urls"]["small"],"tags":[]});
            return self.convert(s, &row).context("作品已过滤");
        }
        let mut combined_owned: Vec<Value> = Vec::new();
        let list: &[Value] = if detail {
            if let Some(arr) = result.as_array() {
                arr.as_slice()
            } else {
                std::slice::from_ref(if s == "pixiv" {
                    &result["illust"]
                } else {
                    &result
                })
            }
        } else if let Some(r18_mode) = blend_pixiv_r18_rank {
            let base = result["illusts"].as_array().map(Vec::as_slice).unwrap_or(&[]);
            let r18_url = Url::parse(&format!(
                "https://app-api.pixiv.net/v1/illust/ranking?mode={r18_mode}&filter=for_android&offset={}",
                (page - 1) * 30
            ))?;
            let r18_rows: Vec<Value> = match self.fetch("pixiv", r18_url, true, 12 << 20, None).await {
                Ok(b) => serde_json::from_slice::<Value>(&b)
                    .ok()
                    .and_then(|v| v["illusts"].as_array().cloned())
                    .unwrap_or_default(),
                Err(_) => vec![],
            };
            let max_len = base.len().max(r18_rows.len());
            let mut seen = HashSet::new();
            for i in 0..max_len {
                if let Some(item) = base.get(i) {
                    let k = number(&item["id"]);
                    if k > 0 && seen.insert(k) {
                        combined_owned.push(item.clone());
                    }
                }
                if let Some(item) = r18_rows.get(i) {
                    let k = number(&item["id"]);
                    if k > 0 && seen.insert(k) {
                        combined_owned.push(item.clone());
                    }
                }
            }
            combined_owned.as_slice()
        } else {
            result
                .as_array()
                .or_else(|| result["illusts"].as_array())
                .or_else(|| result["contents"].as_array())
                .or_else(|| result["post"].as_array())
                .context("站点返回了未知列表格式")?
                .as_slice()
        };
        if detail {
            return self
                .convert(s, list.first().context("作品不存在")?)
                .filter(|v| number(&v["remote"]) == id)
                .context("该作品不可用或被过滤");
        }
        let more = can_page
            && if s == "pixiv" {
                if public {
                    result["next"] != false
                } else {
                    result["next_url"].is_string()
                }
            } else {
                list.len() >= limit as usize
            };
        let next_cursor = if s == "pixiv" && !public {
            self.cursor_handle(field(&result, "next_url"))
        } else {
            Value::Null
        };
        let items =
            list.iter()
                .filter_map(|v| self.convert(s, v))
                .filter(|v| {
                    terms.iter().enumerate().all(|(i, (neg, key))| {
                        if s == "pixiv" {
                            if !*neg {
                                return true;
                            }
                            let needle = norm(key);
                            let found = field(v, "title").to_lowercase().contains(&needle)
                                || v["tags"].as_array().unwrap().iter().any(|t| {
                                    needle == field(t, "id")
                                        || needle == norm(field(t, "raw"))
                                        || needle == norm(field(t, "name"))
                                });
                            return !found;
                        }
                        if key.contains(':') {
                            return true;
                        }
                        if !neg && i < take {
                            return true;
                        }
                        let found = v["tags"].as_array().unwrap().iter().any(|t| {
                            norm(key) == field(t, "id") || norm(key) == norm(field(t, "raw"))
                        });
                        found != *neg
                    })
                })
                .collect::<Vec<_>>();
        Ok(json!({"items":items,"more":more,"public":public,"nextCursor":next_cursor}))
    }
    async fn fetch_tag_page(
        &self,
        site: &str,
        page: i64,
        pixiv_logged_in: bool,
    ) -> Result<(Vec<Value>, bool)> {
        let url = match site {
            "pixiv" if pixiv_logged_in && page == 1 =>
                "https://app-api.pixiv.net/v1/trending-tags/illust?filter=for_android".to_owned(),
            "danbooru" => format!(
                "https://danbooru.donmai.us/tags.json?search[order]=count&search[hide_empty]=yes&limit={TAG_PAGE_SIZE}&page={page}"
            ),
            "yandere" => format!(
                "https://yande.re/tag.json?order=count&limit={TAG_PAGE_SIZE}&page={page}"
            ),
            "safebooru" => format!(
                "https://safebooru.org/index.php?page=dapi&s=tag&q=index&order=count&direction=desc&limit={TAG_PAGE_SIZE}&pid={}",
                page - 1
            ),
            _ => return Ok((vec![], false)),
        };
        let bytes = self.fetch(site, Url::parse(&url)?, true, 4 << 20, None).await?;
        if site == "pixiv" {
            let result: Value = serde_json::from_slice(&bytes)?;
            let trends = result["trend_tags"].as_array().context("缺少 Pixiv 热门标签")?;
            let rows = trends.iter().map(|item| {
                // A trending tag has an example illustration, no global post count.
                let thumb = self.convert(site, &item["illust"]).map(|work| work["thumb"].clone());
                json!({
                    "raw": field(item, "tag"),
                    "translated": field(item, "translated_name"),
                    "thumb": thumb, "site": site,
                })
            }).collect();
            return Ok((rows, false));
        }
        if site == "safebooru" {
            let mut rows = parse_safebooru_tags(&bytes);
            let more = rows.len() >= TAG_PAGE_SIZE;
            rows.retain(|row| number(&row["count"]) > 0);
            return Ok((rows, more));
        }
        let tags: Vec<Value> = serde_json::from_slice(&bytes)?;
        let more = tags.len() >= TAG_PAGE_SIZE;
        let dan = site == "danbooru";
        let rows = tags.iter().map(|item| {
            let category = match number(&item[if dan { "category" } else { "type" }]) {
                1 => "画师",
                3 => "作品",
                4 => "角色",
                5 if dan => "元数据",
                _ => "",
            };
            json!({
                "raw": field(item, "name"),
                "category": category,
                "count": number(&item[if dan { "post_count" } else { "count" }]),
                "site": site,
            })
        }).collect();
        Ok((rows, more))
    }

    pub(crate) async fn tags_catalog(&self, data: &Value) -> Result<Value> {
        let settings = self.settings();
        let req_site = field(data, "site");
        let q = field(data, "q").trim();
        let sort = match field(data, "sort") {
            "name" => "name",
            _ => "count",
        };
        let page = number(&data["page"]).max(1);
        if page > TAG_CATALOG_PAGES || (page > 1 && !q.is_empty()) {
            return Ok(json!({"items": [], "more": false, "errors": []}));
        }
        let matcher = ExcludedMatcher::from_list(&settings.excluded_tags);
        let bookmarked_keys: HashSet<String> = settings
            .bookmarked_tags
            .iter()
            .flat_map(|t| [norm(&t.id), norm(&t.raw)])
            .filter(|s| !s.is_empty())
            .collect();
        let a = config::accounts(&settings).unwrap_or_else(|_| json!({}));
        let pixiv_logged_in = !field(&a, "token").is_empty() || !field(&a, "refresh").is_empty();
        let rating_set = config::RatingSet::from_settings(&settings);
        let rating_key = cover_scope(&settings);
        let rating_mode = rating_key.as_str();
        let ai_mode = settings.ai.as_str();

        let all_sites = ["pixiv", "danbooru", "yandere", "safebooru"];
        let active_sites: Vec<&str> = all_sites
            .into_iter()
            .filter(|s| {
                !settings.disabled.iter().any(|d| d == s)
                    && (req_site.is_empty() || req_site == *s)
                    && !(*s == "safebooru" && !rating_set.general)
            })
            .collect();

        #[derive(Clone)]
        struct TagEntry {
            id: String,
            raw: String,
            name: String,
            category: String,
            count: i64,
            thumb: Value,
            thumb_fallback: Value,
            sites: Vec<String>,
            rank: usize,
        }

        let mut merged: HashMap<String, TagEntry> = HashMap::new();
        let mut errors: Vec<Value> = Vec::new();
        let mut upsert = |raw: &str,
                          translated: &str,
                          cat_override: &str,
                          count: i64,
                          thumb: Value,
                          src: &str,
                          rank: usize| {
            let raw_t = raw.trim();
            if raw_t.is_empty() {
                return;
            }
            if q.is_empty() && is_maintenance_meta_tag(cat_override, raw_t) {
                return;
            }
            let (mut id, mut name, mut category) = translate(raw_t);
            if !translated.is_empty() {
                if id == raw_t || !id.is_ascii() {
                    let (tr_id, tr_zh, tr_cat) = translate(translated);
                    if tr_id != translated && tr_id.is_ascii() {
                        id = tr_id;
                        name = tr_zh;
                        category = tr_cat;
                    } else {
                        name = translated.to_owned();
                    }
                } else {
                    name = translated.to_owned();
                }
            }
            if !cat_override.is_empty() {
                category = cat_override.to_owned();
            }
            let key = norm(&id);
            if key.is_empty() {
                return;
            }
            let entry = merged.entry(key).or_insert_with(|| TagEntry {
                id: id.replace(' ', "_"),
                raw: raw_t.to_owned(),
                name: name.clone(),
                category: category.clone(),
                count: 0,
                thumb: Value::Null,
                thumb_fallback: Value::Null,
                sites: vec![],
                rank,
            });
            // The displayed count belongs to one source. Keep its raw query term
            // and site together instead of adding potentially overlapping totals.
            if count > entry.count {
                entry.count = count;
                entry.raw = raw_t.to_owned();
                entry.sites.retain(|s| s != src);
                entry.sites.insert(0, src.to_owned());
            }
            if rank < entry.rank {
                entry.rank = rank;
            }
            if entry.thumb.is_null() && !thumb.is_null() {
                entry.thumb = thumb;
            }
            if !translated.is_empty() && entry.name == entry.raw {
                entry.name = translated.to_owned();
            }
            if !src.is_empty() && !entry.sites.iter().any(|x| x == src) {
                entry.sites.push(src.to_owned());
            }
        };

        let mut more = false;
        if q.is_empty() {
            let cache_key = format!("pop:{}:{}:{}:{}", active_sites.join(","), page, rating_mode, ai_mode);
            let cached = self
                .cache
                .lock()
                .unwrap()
                .tags_cache
                .get(&cache_key)
                .filter(|(ts, _)| ts.elapsed() < Duration::from_secs(300))
                .map(|(_, v)| v.clone());
            let raw_rows: Vec<Value> = if let Some(val) = cached {
                more = val["more"] == true;
                val["rows"].as_array().cloned().unwrap_or_default()
            } else {
                let mut collected: Vec<Value> = Vec::new();
                // Independent requests, stable merge order even if one site is slow or unavailable.
                let active = &active_sites;
                let need_safebooru_warm = page == 1
                    && active.contains(&"safebooru")
                    && self
                        .tag_covers
                        .lock()
                        .unwrap()
                        .count_for_scope("safebooru", rating_mode, ai_mode)
                        < 16;
                let fetch = |site: &'static str| async move {
                    if !active.contains(&site) {
                        return Ok((vec![], false));
                    }
                    self.fetch_tag_page(site, page, pixiv_logged_in).await
                };
                let warm_safebooru = async move {
                    if need_safebooru_warm {
                        self.warm_safebooru_covers().await;
                    }
                };
                let (pixiv, dan, yande, safe, ()) = tokio::join!(
                    fetch("pixiv"), fetch("danbooru"), fetch("yandere"), fetch("safebooru"), warm_safebooru,
                );
                for (s, res) in all_sites.into_iter().zip([pixiv, dan, yande, safe]) {
                    match res {
                        Ok((rows, has_next)) => {
                            collected.extend(rows);
                            more |= has_next;
                        }
                        Err(err) => errors.push(json!({"site": s, "error": format!("{err:#}")})),
                    }
                }
                if !collected.is_empty() && errors.is_empty() {
                    let mut c = self.cache.lock().unwrap();
                    if c.tags_cache.len() > 64 {
                        c.tags_cache.clear();
                    }
                    c.tags_cache
                        .insert(cache_key, (Instant::now(), json!({"rows": collected, "more": more})));
                }
                collected
            };
            for row in raw_rows {
                upsert(
                    field(&row, "raw"),
                    field(&row, "translated"),
                    field(&row, "category"),
                    number(&row["count"]),
                    row["thumb"].clone(),
                    field(&row, "site"),
                    if field(&row, "site") == "pixiv" { 0 } else { 1 },
                );
            }
        } else {
            // Local lexicon lookup supports Chinese and English.
            let local_hits = suggest_many(q, 60);
            for (idx, item) in local_hits.iter().enumerate() {
                upsert(
                    field(item, "raw"),
                    field(item, "name"),
                    field(item, "category"),
                    0,
                    Value::Null,
                    "",
                    idx.min(2),
                );
            }
            // Translate Chinese query to English underscore for Booru live tag endpoints.
            let booru_term = {
                let (id, _, _) = translate(q);
                let base = if id.is_empty() { norm(q) } else { id };
                base.replace(' ', "_")
            };
            for &s in &active_sites {
                match s {
                    "pixiv" if pixiv_logged_in => {
                        if let Ok(mut url) = Url::parse(
                            "https://app-api.pixiv.net/v2/search/autocomplete?merge_plain_keyword_results=true",
                        ) {
                            url.query_pairs_mut().append_pair("word", q);
                            if let Ok(b) = self.fetch("pixiv", url, true, 2 << 20, None).await
                                && let Ok(v) = serde_json::from_slice::<Value>(&b)
                                && let Some(arr) = v["tags"].as_array()
                            {
                                for item in arr.iter().take(30) {
                                    upsert(
                                        field(item, "name"),
                                        field(item, "translated_name"),
                                        "",
                                        0,
                                        Value::Null,
                                        "pixiv",
                                        1,
                                    );
                                }
                            }
                        }
                    }
                    "danbooru" => {
                        if let Ok(mut url) = Url::parse(
                            "https://danbooru.donmai.us/tags.json?search[order]=count&search[hide_empty]=yes&limit=30",
                        ) {
                            url.query_pairs_mut()
                                .append_pair("search[name_matches]", &format!("*{booru_term}*"));
                            if let Ok(b) = self.fetch("danbooru", url, true, 2 << 20, None).await
                                && let Ok(arr) = serde_json::from_slice::<Vec<Value>>(&b)
                            {
                                for item in arr {
                                    let cat = match number(&item["category"]) {
                                        1 => "画师",
                                        3 => "作品",
                                        4 => "角色",
                                        5 => "元数据",
                                        _ => "",
                                    };
                                    upsert(
                                        field(&item, "name"),
                                        "",
                                        cat,
                                        number(&item["post_count"]),
                                        Value::Null,
                                        "danbooru",
                                        1,
                                    );
                                }
                            }
                        }
                    }
                    "yandere" => {
                        if let Ok(mut url) =
                            Url::parse("https://yande.re/tag.json?order=count&limit=30")
                        {
                            url.query_pairs_mut().append_pair("name", &booru_term);
                            if let Ok(b) = self.fetch("yandere", url, true, 2 << 20, None).await
                                && let Ok(arr) = serde_json::from_slice::<Vec<Value>>(&b)
                            {
                                for item in arr {
                                    let cat = match number(&item["type"]) {
                                        1 => "画师",
                                        3 => "作品",
                                        4 => "角色",
                                        _ => "",
                                    };
                                    upsert(
                                        field(&item, "name"),
                                        "",
                                        cat,
                                        number(&item["count"]),
                                        Value::Null,
                                        "yandere",
                                        1,
                                    );
                                }
                            }
                        }
                    }
                    "safebooru" => {
                        let mut url = Url::parse(
                            "https://safebooru.org/index.php?page=dapi&s=tag&q=index&order=count&direction=desc&limit=30",
                        )?;
                        url.query_pairs_mut().append_pair("name_pattern", &format!("%{booru_term}%"));
                        if let Ok(b) = self.fetch(s, url, true, 2 << 20, None).await {
                            for row in parse_safebooru_tags(&b) {
                                let count = number(&row["count"]);
                                if count > 0 {
                                    upsert(
                                        field(&row, "raw"),
                                        "",
                                        field(&row, "category"),
                                        count,
                                        Value::Null,
                                        s,
                                        1,
                                    );
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
        }

        let mut list: Vec<TagEntry> = merged.into_values().collect();
        if sort == "name" {
            list.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| b.count.cmp(&a.count)));
        } else if !q.is_empty() {
            let qn = norm(q);
            list.sort_by(|a, b| {
                let score = |e: &TagEntry| {
                    let id_n = norm(&e.id);
                    let raw_n = norm(&e.raw);
                    let nm_n = norm(&e.name);
                    if id_n == qn || raw_n == qn || nm_n == qn {
                        0
                    } else if id_n.starts_with(&qn) || raw_n.starts_with(&qn) || nm_n.starts_with(&qn)
                    {
                        1
                    } else {
                        2
                    }
                };
                score(a)
                    .cmp(&score(b))
                    .then_with(|| b.count.cmp(&a.count))
                    .then_with(|| a.name.cmp(&b.name))
            });
        } else {
            list.sort_by(|a, b| {
                a.rank
                    .cmp(&b.rank)
                    .then_with(|| b.count.cmp(&a.count))
                    .then_with(|| a.name.cmp(&b.name))
            });
        }

        // Only the compact drawer requests a short list. Keep the entire merged
        // source page in the workspace so paging never skips its tail.
        let limit = number(&data["limit"]);
        if limit > 0 {
            list.truncate(limit as usize);
        }

        // Hydrate cached covers (7-day persistent cache + passive browsing harvest) with zero latency.
        let mut used = HashSet::new();
        for entry in &mut list {
            if matcher.matches_tag_fields(&entry.id, &entry.raw, &entry.name) {
                entry.thumb = Value::Null;
                continue;
            }
            if !entry.thumb.is_null() {
                if let Some(url) = self.resolve_handle_url(entry.thumb.as_str().unwrap_or_default()) {
                    used.insert(url);
                }
                continue;
            }
            let candidates: Vec<&str> = if entry.sites.is_empty() {
                active_sites.clone()
            } else {
                entry.sites.iter().map(String::as_str).collect()
            };
            if let Some((hit_site, url, fb)) = {
                let covers = self.tag_covers.lock().unwrap();
                let mut repeated = None;
                candidates.into_iter().find_map(|s| {
                    for term in [&entry.raw, &entry.id] {
                        let Some((url, fallback)) = covers.get(s, rating_mode, ai_mode, term) else {
                            continue;
                        };
                        if !used.contains(&url) {
                            return Some((s.to_owned(), url, fallback));
                        }
                        repeated.get_or_insert((s.to_owned(), url, fallback));
                        let key = cover_key(s, rating_mode, ai_mode, term);
                        if let Some(example) = covers.examples.get(&key).and_then(|examples| {
                            examples.iter().find(|e| !used.contains(&e.url)
                                && unix_now_secs() - e.ts < TAG_COVER_TTL_SECS)
                        }) {
                            return Some((s.to_owned(), example.url.clone(), example.fallback.clone()));
                        }
                    }
                    None
                }).or(repeated)
            } {
                entry.thumb = self.handle(&hit_site, &url, false);
                used.insert(url);
                if !fb.is_empty() {
                    entry.thumb_fallback = self.handle(&hit_site, &fb, false);
                }
            }
        }

        let items: Vec<Value> = list
            .into_iter()
            .map(|e| {
                let excluded = matcher.matches_tag_fields(&e.id, &e.raw, &e.name);
                let bookmarked =
                    bookmarked_keys.contains(&norm(&e.id)) || bookmarked_keys.contains(&norm(&e.raw));
                let primary_site = e.sites.first().cloned().unwrap_or_default();
                json!({
                    "id": e.id,
                    "raw": e.raw,
                    "name": e.name,
                    "category": e.category,
                    "count": e.count,
                    "thumb": e.thumb,
                    "thumbFallback": e.thumb_fallback,
                    "site": primary_site,
                    "sites": e.sites,
                    "bookmarked": bookmarked,
                    "excluded": excluded,
                })
            })
            .collect();
        Ok(json!({
            "items": items,
            "more": more && page < TAG_CATALOG_PAGES,
            "bookmarked": settings.bookmarked_tags,
            "excludedTags": settings.excluded_tags,
            "errors": errors,
        }))
    }

    pub(crate) async fn resolve_tag_covers(self: &Arc<Self>, data: &Value) -> Result<Value> {
        let req_items = data["items"].as_array().cloned().unwrap_or_default();
        if req_items.is_empty() {
            return Ok(json!({"covers": {}}));
        }
        let settings = self.settings();
        let rating_set = config::RatingSet::from_settings(&settings);
        let rating_key = cover_scope(&settings);
        let rating_mode = rating_key.as_str();
        let ai_mode = settings.ai.as_str();
        let a = config::accounts(&settings).unwrap_or_else(|_| json!({}));
        let pixiv_logged_in = !field(&a, "token").is_empty() || !field(&a, "refresh").is_empty();

        let req_site = field(data, "site");
        let matcher = ExcludedMatcher::from_list(&settings.excluded_tags);
        let site_usable = |s: &str| -> bool {
            matches!(s, "pixiv" | "danbooru" | "yandere" | "safebooru")
                && (req_site.is_empty() || req_site == s)
                && !settings.disabled.iter().any(|d| d == s)
                && !(s == "safebooru" && !rating_set.general)
                && !(s == "pixiv" && !pixiv_logged_in)
        };
        let default_order: Vec<&str> = ["danbooru", "yandere", "safebooru", "pixiv"]
            .into_iter()
            .filter(|s| site_usable(s))
            .collect();

        let mut covers_out = serde_json::Map::new();
        let mut misses_out: Vec<Value> = Vec::new();
        let mut pending: Vec<(String, Vec<String>, String, String, String)> = Vec::new();

        let resolve_booru_term = |raw_s: &str, id_s: &str, name_s: &str| -> String {
            for cand in [id_s, raw_s, name_s] {
                let c = cand.trim();
                if !c.is_empty() && c.is_ascii() {
                    return c.replace(' ', "_");
                }
            }
            for cand in [raw_s, name_s, id_s] {
                let c = cand.trim();
                if c.is_empty() {
                    continue;
                }
                let (tr, _, _) = translate(c);
                if !tr.is_empty() && tr != c && tr.is_ascii() {
                    return tr.replace(' ', "_");
                }
            }
            String::new()
        };

        for item in req_items.iter().take(16) {
            let raw = field(item, "raw").trim().to_owned();
            let id = field(item, "id").trim().to_owned();
            let name = field(item, "name").trim().to_owned();
            let primary_term = if raw.is_empty() { id.clone() } else { raw.clone() };
            if primary_term.is_empty() || matcher.matches_tag_fields(&id, &raw, &name) {
                continue;
            }
            let booru_term = resolve_booru_term(&raw, &id, &name);
            let mut candidates: Vec<String> = Vec::new();
            let explicit_site = field(item, "site");
            if site_usable(explicit_site) {
                candidates.push(explicit_site.to_owned());
            }
            if let Some(arr) = item["sites"].as_array() {
                for s in arr.iter().filter_map(Value::as_str) {
                    if site_usable(s) && !candidates.iter().any(|x| x == s) {
                        candidates.push(s.to_owned());
                    }
                }
            }
            for &s in &default_order {
                if !candidates.iter().any(|x| x == s) {
                    candidates.push(s.to_owned());
                }
            }
            let req_key = {
                let k = field(item, "key");
                if k.is_empty() {
                    let site = candidates.first().map(String::as_str).unwrap_or(req_site);
                    format!("{site}:{}", norm(&primary_term).replace(' ', "_"))
                } else {
                    k.to_owned()
                }
            };

            let cached = {
                let store = self.tag_covers.lock().unwrap();
                candidates.iter().find_map(|s| {
                    store
                        .get(s, rating_mode, ai_mode, &primary_term)
                        .or_else(|| store.get(s, rating_mode, ai_mode, &id))
                        .or_else(|| {
                            if booru_term.is_empty() {
                                None
                            } else {
                                store.get(s, rating_mode, ai_mode, &booru_term)
                            }
                        })
                        .map(|(u, fb)| (s.clone(), u, fb))
                })
            };
            if let Some((hit_site, url, fb)) = cached {
                let thumb = self.handle(&hit_site, &url, false);
                if !thumb.is_null() {
                    let fallback = if fb.is_empty() {
                        Value::Null
                    } else {
                        self.handle(&hit_site, &fb, false)
                    };
                    covers_out.insert(req_key, json!({"thumb": thumb, "fallback": fallback}));
                    continue;
                }
            }

            let viable_candidates: Vec<String> = candidates
                .into_iter()
                .filter(|s| {
                    let term = if s == "pixiv" { &primary_term } else { &booru_term };
                    !term.is_empty()
                        && !self
                            .tag_covers
                            .lock()
                            .unwrap()
                            .is_miss(s, rating_mode, ai_mode, term)
                })
                .collect();
            if viable_candidates.is_empty() {
                misses_out.push(Value::String(req_key));
                continue;
            }
            if pending.len() < 16 {
                pending.push((req_key, viable_candidates, primary_term, id, booru_term));
            }
        }

        if !pending.is_empty() {
            let sem = Arc::new(Semaphore::new(4));
            let mut join_set = tokio::task::JoinSet::new();
            for (req_key, cand_sites, raw_term, id_term, booru_term) in pending {
                let eng = self.clone();
                let sem = sem.clone();
                let r_mode = rating_mode.to_owned();
                let a_mode = ai_mode.to_owned();
                join_set.spawn(async move {
                    let Ok(_permit) = sem.acquire_owned().await else {
                        return (req_key, None, true);
                    };
                    let mut had_err = false;
                    for target_site in &cand_sites {
                        let query_term = if target_site == "pixiv" {
                            &raw_term
                        } else if !booru_term.is_empty() {
                            &booru_term
                        } else {
                            continue;
                        };
                        // Re-check cover store in case a sibling task just passively harvested this tag.
                        let fresh_hit = {
                            let store = eng.tag_covers.lock().unwrap();
                            store
                                .get(target_site, &r_mode, &a_mode, query_term)
                                .or_else(|| store.get(target_site, &r_mode, &a_mode, &raw_term))
                                .or_else(|| store.get(target_site, &r_mode, &a_mode, &id_term))
                        };
                        if let Some((u, fb)) = fresh_hit {
                            let thumb_h = eng.handle(target_site, &u, false);
                            if !thumb_h.is_null() {
                                let fb_h = if fb.is_empty() {
                                    Value::Null
                                } else {
                                    eng.handle(target_site, &fb, false)
                                };
                                return (req_key, Some((thumb_h, fb_h)), false);
                            }
                        }
                        match eng
                            .fetch_single_tag_cover(target_site, query_term, rating_set)
                            .await
                        {
                            Ok(Some((thumb_h, fb_h, pop))) => {
                                let thumb_str = thumb_h.as_str().unwrap_or("");
                                let fb_str = fb_h.as_str().unwrap_or("");
                                if let Some(u) = eng.resolve_handle_url(thumb_str) {
                                    let fb_u = eng.resolve_handle_url(fb_str).unwrap_or_default();
                                    let mut store = eng.tag_covers.lock().unwrap();
                                    store.record(target_site, &r_mode, &a_mode, query_term, &u, &fb_u, pop);
                                    if norm(&raw_term) != norm(query_term) {
                                        store.record(target_site, &r_mode, &a_mode, &raw_term, &u, &fb_u, pop);
                                    }
                                    if !id_term.is_empty() && norm(&id_term) != norm(query_term) {
                                        store.record(target_site, &r_mode, &a_mode, &id_term, &u, &fb_u, pop);
                                    }
                                }
                                return (req_key, Some((thumb_h, fb_h)), false);
                            }
                            Ok(None) => {
                                eng.tag_covers.lock().unwrap().mark_miss(
                                    target_site,
                                    &r_mode,
                                    &a_mode,
                                    query_term,
                                );
                            }
                            Err(_) => {
                                had_err = true;
                            }
                        }
                    }
                    (req_key, None, had_err)
                });
            }
            while let Some(res) = join_set.join_next().await {
                if let Ok((req_key, outcome, had_err)) = res {
                    if let Some((thumb_h, fb_h)) = outcome {
                        covers_out.insert(req_key, json!({"thumb": thumb_h, "fallback": fb_h}));
                    } else if !had_err {
                        misses_out.push(Value::String(req_key));
                    }
                }
            }
            self.tag_covers.lock().unwrap().flush();
        }

        Ok(json!({
            "covers": Value::Object(covers_out),
            "misses": Value::Array(misses_out),
        }))
    }

    async fn warm_safebooru_covers(&self) {
        let Ok(url) = Url::parse(
            "https://safebooru.org/index.php?page=dapi&s=post&q=index&json=1&limit=40&tags=sort:score:desc",
        ) else {
            return;
        };
        let Ok(bytes) = self.fetch("safebooru", url, true, 4 << 20, None).await else {
            return;
        };
        if bytes.is_empty() {
            return;
        }
        let Ok(posts) = serde_json::from_slice::<Vec<Value>>(&bytes) else {
            return;
        };
        for post in &posts {
            // convert() enforces rating, AI and excluded-tag filters and harvests up to 64 tags/post.
            let _ = self.convert("safebooru", post);
        }
        self.tag_covers.lock().unwrap().flush();
    }

    async fn fetch_single_tag_cover(
        &self,
        site: &str,
        raw_tag: &str,
        rating_set: config::RatingSet,
    ) -> Result<Option<(Value, Value, i64)>> {
        let booru_tag = raw_tag.trim().replace(' ', "_");
        let raw_posts: Vec<Value> = match site {
            "danbooru" => {
                // Respect Danbooru 2-tag limit strictly.
                let query = if rating_set.adult_only() {
                    format!("{booru_tag} -rating:g")
                } else if !rating_set.allows_adult() {
                    format!("{booru_tag} rating:g")
                } else {
                    format!("{booru_tag} order:favcount")
                };
                let mut url = Url::parse("https://danbooru.donmai.us/posts.json?limit=8")?;
                url.query_pairs_mut().append_pair("tags", &query);
                let bytes = self.fetch("danbooru", url, true, 4 << 20, None).await?;
                serde_json::from_slice(&bytes)?
            }
            "yandere" => {
                let mut query = format!("{booru_tag} order:score");
                if rating_set.adult_only() {
                    query.push_str(" -rating:s");
                } else if !rating_set.allows_adult() {
                    query.push_str(" rating:s");
                }
                if rating_set.excludes_gore() {
                    query.push_str(" -guro");
                }
                let mut url = Url::parse("https://yande.re/post.json?limit=8")?;
                url.query_pairs_mut().append_pair("tags", &query);
                let bytes = self.fetch("yandere", url, true, 4 << 20, None).await?;
                serde_json::from_slice(&bytes)?
            }
            "safebooru" => {
                if !rating_set.general {
                    return Ok(None);
                }
                let mut url = Url::parse(
                    "https://safebooru.org/index.php?page=dapi&s=post&q=index&json=1&limit=8",
                )?;
                url.query_pairs_mut()
                    .append_pair("tags", &format!("{booru_tag} sort:score:desc"));
                let bytes = self.fetch("safebooru", url, true, 4 << 20, None).await?;
                if bytes.is_empty() {
                    Vec::new()
                } else {
                    serde_json::from_slice(&bytes)?
                }
            }
            "pixiv" => {
                let word = if rating_set.only_gore() && !raw_tag.to_lowercase().contains("r-18g") {
                    format!("{raw_tag} R-18G")
                } else if rating_set.adult_only() && !raw_tag.to_lowercase().contains("r-18") {
                    format!("{raw_tag} R-18")
                } else {
                    raw_tag.to_owned()
                };
                let mut url = Url::parse(
                    "https://app-api.pixiv.net/v1/search/illust?search_target=partial_match_for_tags&sort=date_desc&filter=for_android",
                )?;
                url.query_pairs_mut().append_pair("word", &word);
                let bytes = self.fetch("pixiv", url, true, 4 << 20, None).await?;
                let v: Value = serde_json::from_slice(&bytes)?;
                v["illusts"].as_array().cloned().context("缺少 Pixiv 标签作品")?
            }
            _ => return Ok(None),
        };

        let mut best_static: Option<(Value, Value, i64)> = None;
        let mut best_any: Option<(Value, Value, i64)> = None;
        for post in &raw_posts {
            let Some(work) = self.convert(site, post) else {
                continue;
            };
            if work["thumb"].is_null() {
                continue;
            }
            let pop = number(&work["popularity"]);
            let cand = (work["thumb"].clone(), work["thumbFallback"].clone(), pop);
            if work["animated"] != true && best_static.as_ref().is_none_or(|b| pop > b.2) {
                best_static = Some(cand.clone());
            }
            if best_any.as_ref().is_none_or(|b| pop > b.2) {
                best_any = Some(cand);
            }
        }
        Ok(best_static.or(best_any))
    }
}

fn safebooru_tag_category(tag_type: i64) -> &'static str {
    match tag_type {
        1 => "画师",
        3 => "作品",
        4 => "角色",
        5 => "元数据",
        _ => "",
    }
}

fn parse_safebooru_tags(bytes: &[u8]) -> Vec<Value> {
    if bytes.is_empty() {
        return Vec::new();
    }
    if let Ok(v) = serde_json::from_slice::<Value>(bytes) {
        let arr = v
            .as_array()
            .or_else(|| v["tag"].as_array())
            .cloned()
            .unwrap_or_default();
        if !arr.is_empty() {
            return arr
                .into_iter()
                .filter_map(|item| {
                    let name = field(&item, "name");
                    if name.is_empty() {
                        return None;
                    }
                    let category = safebooru_tag_category(number(&item["type"]));
                    Some(json!({
                        "raw": name,
                        "translated": "",
                        "category": category,
                        "count": number(&item["count"]),
                        "thumb": Value::Null,
                        "site": "safebooru",
                    }))
                })
                .collect();
        }
    }
    // Safebooru tag DAPI frequently responds with XML (<tag type="0" count="..." name="..." />).
    let text = String::from_utf8_lossy(bytes);
    let mut out = Vec::new();
    for chunk in text.split("<tag ").skip(1) {
        let Some(end) = chunk.find('>') else {
            continue;
        };
        let attrs = &chunk[..end];
        let attr = |key: &str| -> Option<String> {
            let pat = format!("{key}=\"");
            let start = attrs.find(&pat)? + pat.len();
            let rest = &attrs[start..];
            let stop = rest.find('"')?;
            Some(
                rest[..stop]
                    .replace("&amp;", "&")
                    .replace("&quot;", "\"")
                    .replace("&lt;", "<")
                    .replace("&gt;", ">"),
            )
        };
        if let Some(name) = attr("name")
            && !name.is_empty()
        {
            let count = attr("count")
                .and_then(|c| c.parse::<i64>().ok())
                .unwrap_or(0);
            let category = attr("type")
                .and_then(|t| t.parse::<i64>().ok())
                .map_or("", safebooru_tag_category);
            out.push(json!({
                "raw": name,
                "translated": "",
                "category": category,
                "count": count,
                "thumb": Value::Null,
                "site": "safebooru",
            }));
        }
        if out.len() >= TAG_PAGE_SIZE {
            break;
        }
    }
    out
}
#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn catalog_paging_and_cover_contract() -> Result<()> {
        let settings = Settings {
            consent: true,
            ratings: vec!["general".into()],
            ..Default::default()
        };
        let scope = cover_scope(&settings);
        let mut blocked = settings.clone();
        blocked.excluded_tags.push("sky".into());
        assert_ne!(cover_scope(&blocked), scope);
        let engine = Engine::open(PathBuf::new(), settings, Arc::new(|_| unreachable!()))?;
        let cache = |page| {
            let rows: Vec<_> = (0..150).map(|idx| {
                json!({"site":if idx < 100 {"danbooru"} else {"yandere"},
                    "count":200-idx,"raw":format!("demo_{idx}")})
            }).collect();
            engine.cache.lock().unwrap().tags_cache.insert(
                format!("pop:pixiv,danbooru,yandere,safebooru:{page}:{scope}:"),
                (Instant::now(), json!({"rows": rows, "more":true})),
            );
        };
        cache(1);
        cache(TAG_CATALOG_PAGES);
        {
            let mut covers = engine.tag_covers.lock().unwrap();
            for tag in ["demo_0", "demo_1"] {
                covers.record("danbooru", &scope, "", tag, "https://cdn.donmai.us/a.jpg", "https://cdn.donmai.us/s.jpg", 80);
            }
            covers.record("danbooru", &scope, "", "demo_1", "https://cdn.donmai.us/b.jpg", "", 10);
            covers.record("yandere", &scope, "", "demo_0", "https://yande.re/y.jpg", "", 10);
        }
        let page = engine.tags_catalog(&json!({})).await?;
        assert_eq!(page["items"].as_array().unwrap().len(), 150);
        assert_eq!(page["more"], true);
        assert_ne!(page["items"][0]["thumb"], page["items"][1]["thumb"]);
        let drawer = engine.tags_catalog(&json!({"limit":60})).await?;
        assert_eq!(drawer["items"].as_array().unwrap().len(), 60);
        let last = engine.tags_catalog(&json!({"page":TAG_CATALOG_PAGES})).await?;
        assert_eq!(last["more"], false);
        let req = json!({"site":"danbooru","items":[{"key":"tile","raw":"demo_0","site":"yandere"}]});
        let result = engine.resolve_tag_covers(&req).await?;
        assert_eq!(result["covers"]["tile"]["thumb"], page["items"][0]["thumb"]);
        assert!(result["covers"]["tile"]["fallback"].is_string());
        let no_source = json!({"site":"pixiv","items":[{"key":"tile","raw":"demo_0"}]});
        let result = engine.resolve_tag_covers(&no_source).await?;
        assert_eq!(result["misses"], json!(["tile"]));
        Ok(())
    }

    #[test]
    fn declared_page_count_and_page_list_cover_each_other() -> Result<()> {
        let engine = Engine::open(
            PathBuf::new(),
            Settings { consent: true, ..Default::default() },
            Arc::new(|_| unreachable!()),
        )?;
        let mut work = json!({
            "id": 12345,
            "image_urls": {"large":"https://i.pximg.net/a.jpg"},
            "meta_pages": [
                {"image_urls":{"medium":"https://i.pximg.net/a.jpg"}},
                {"image_urls":{"medium":"https://i.pximg.net/b.jpg"}}
            ]
        });
        for (count, expected) in [(Value::Null, 2), (json!(1), 2), (json!(5), 5)] {
            work["page_count"] = count;
            let row = engine.convert_unfiltered("pixiv", &work).unwrap();
            assert_eq!(row["total"], expected);
            assert_eq!(row["pages"].as_array().unwrap().len(), 2);
        }
        Ok(())
    }

    #[test]
    fn safebooru_reads_a_full_xml_page() {
        let xml = r#"<tag name="blue_sky" count="34"/>"#.repeat(TAG_PAGE_SIZE);
        assert_eq!(parse_safebooru_tags(xml.as_bytes()).len(), TAG_PAGE_SIZE);
        assert!(parse_safebooru_tags(b"").is_empty());

        let typed = br#"<?xml version="1.0"?><tags type="array"><tag type="5" count="4309892" name="highres"/><tag type="0" count="3902723" name="1girl"/><tag type="1" count="500" name="demo_artist"/><tag type="3" count="800" name="demo_work"/><tag type="4" count="700" name="demo_char"/></tags>"#;
        let rows = parse_safebooru_tags(typed);
        assert_eq!(rows.len(), 5);
        assert_eq!(rows[0]["category"], "元数据");
        assert_eq!(rows[1]["category"], "");
        assert_eq!(rows[1]["count"], 3902723);
        assert_eq!(rows[2]["category"], "画师");
        assert_eq!(rows[3]["category"], "作品");
        assert_eq!(rows[4]["category"], "角色");
    }

    #[test]
    fn dictionary() {
        assert!(lexicon().entries.len() > 100000);
        assert_eq!(translate("long_hair").0, "long hair");
        assert_eq!(translate("长发").0, "long hair");
    }
    #[test]
    fn thumb_upgrade_and_site_tags() {
        let raw = "https://i.pximg.net/c/240x480/img-master/img/2026/12/14/00/00/00/12345_p0_master1200.jpg";
        assert_eq!(
            pixiv_upgrade_thumb(raw, true).as_deref(),
            Some("https://i.pximg.net/img-master/img/2026/12/14/00/00/00/12345_p0_master1200.jpg")
        );
        assert_eq!(
            pixiv_upgrade_thumb(raw, false).as_deref(),
            Some("https://i.pximg.net/c/540x540_70/img-master/img/2026/12/14/00/00/00/12345_p0_master1200.jpg")
        );
        let dan = json!({
            "tag_string_artist": "foo_artist",
            "tag_string_general": "",
            "tag_string": "foo_artist"
        });
        let t = tags(&dan, "danbooru");
        assert_eq!(t.len(), 1);
        assert_eq!(t[0]["source"], "site");
        assert_eq!(t[0]["category"], "画师");
    }
    #[test]
    fn three_tier_rating_and_exclusions() {
        assert!(rating_matches("", "explicit"));
        assert!(rating_matches("", "general"));
        assert!(rating_matches("adult", "explicit"));
        assert!(rating_matches("adult", "questionable"));
        assert!(rating_matches("adult", "sensitive"));
        assert!(rating_matches("general", "general"));
        assert!(!rating_matches("general", "sensitive"));
        assert!(!rating_matches("general", "questionable"));
        assert!(!rating_matches("general", "explicit"));
        assert!(rating_matches("strict", "general"));
        assert!(!rating_matches("strict", "sensitive"));
        assert!(!rating_matches("strict", "explicit"));

        let e_strict = Engine::open(
            PathBuf::new(),
            Settings {
                consent: true,
                rating: "strict".into(),
                ..Default::default()
            },
            Arc::new(|_| unreachable!()),
        )
        .unwrap();
        let pix_s2 = json!({"id":1,"title":"ok","x_restrict":0,"sanity_level":2,"width":100,"height":100,"image_urls":{"large":"https://i.pximg.net/a.jpg"},"tags":[]});
        let pix_s4 = json!({"id":2,"title":"swim","x_restrict":0,"sanity_level":4,"width":100,"height":100,"image_urls":{"large":"https://i.pximg.net/b.jpg"},"tags":[]});
        let pix_r18 = json!({"id":3,"title":"r18","x_restrict":1,"sanity_level":6,"width":100,"height":100,"image_urls":{"large":"https://i.pximg.net/c.jpg"},"tags":[]});
        assert!(e_strict.convert("pixiv", &pix_s2).is_some());
        assert!(e_strict.convert("pixiv", &pix_s4).is_none());
        assert!(e_strict.convert("pixiv", &pix_r18).is_none());
        // Unfiltered conversion still succeeds (used by implicit Pixiv bookmark sync)
        assert!(e_strict.convert_unfiltered("pixiv", &pix_r18).is_some());

        let e_gen = Engine::open(
            PathBuf::new(),
            Settings {
                consent: true,
                rating: "general".into(),
                excluded_tags: vec!["长发".into(), "r-18g".into()],
                ..Default::default()
            },
            Arc::new(|_| unreachable!()),
        )
        .unwrap();
        // Sensitive / questionable are merged into R18, so general-only filters them out.
        assert!(e_gen.convert("pixiv", &pix_s2).is_some());
        assert!(e_gen.convert("pixiv", &pix_s4).is_none());
        assert!(e_gen.convert("pixiv", &pix_r18).is_none());
        let dan_long_hair = json!({"id":10,"rating":"g","image_width":100,"image_height":100,"preview_file_url":"https://cdn.donmai.us/a.jpg","tag_string_general":"long_hair sky"});
        assert!(e_gen.convert("danbooru", &dan_long_hair).is_none());
        let dan_ok = json!({"id":11,"rating":"g","image_width":100,"image_height":100,"preview_file_url":"https://cdn.donmai.us/b.jpg","tag_string_general":"short_hair sky"});
        assert!(e_gen.convert("danbooru", &dan_ok).is_some());
        let dan_sens = json!({"id":14,"rating":"s","image_width":100,"image_height":100,"preview_file_url":"https://cdn.donmai.us/s.jpg","tag_string_general":"short_hair sky"});
        assert!(e_gen.convert("danbooru", &dan_sens).is_none());

        // Multi-select rating: general + r18 (excludes R-18G gore; includes sensitive/questionable as R18)
        let e_no_gore = Engine::open(
            PathBuf::new(),
            Settings {
                consent: true,
                ratings: vec!["general".into(), "r18".into()],
                ..Default::default()
            },
            Arc::new(|_| unreachable!()),
        )
        .unwrap();
        let pix_r18g = json!({"id":4,"title":"r18g","x_restrict":2,"sanity_level":6,"width":100,"height":100,"image_urls":{"large":"https://i.pximg.net/g.jpg"},"tags":[{"name":"R-18G"}]});
        let dan_guro = json!({"id":12,"rating":"e","image_width":100,"image_height":100,"preview_file_url":"https://cdn.donmai.us/g.jpg","tag_string_general":"guro decapitation"});
        let dan_r18_ok = json!({"id":13,"rating":"e","image_width":100,"image_height":100,"preview_file_url":"https://cdn.donmai.us/e.jpg","tag_string_general":"1girl lingerie"});
        assert!(e_no_gore.convert("pixiv", &pix_s2).is_some());
        assert!(e_no_gore.convert("pixiv", &pix_s4).is_some());
        assert!(e_no_gore.convert("pixiv", &pix_r18).is_some());
        assert!(e_no_gore.convert("pixiv", &pix_r18g).is_none());
        assert!(e_no_gore.convert("danbooru", &dan_guro).is_none());
        assert!(e_no_gore.convert("danbooru", &dan_r18_ok).is_some());
        assert!(e_no_gore.convert("danbooru", &dan_sens).is_some());

        let xml = br#"<tags type="array"><tag id="1" name="1girl" count="99999"/><tag id="2" name="blue_sky" count="5432"/></tags>"#;
        let parsed = parse_safebooru_tags(xml);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[1]["raw"], "blue_sky");
        assert_eq!(parsed[1]["count"], 5432);
    }

    #[test]
    fn default_feed_limit_and_unified_content_classification() {
        assert_eq!(default_feed_limit(0), 30);
        assert_eq!(default_feed_limit(-10), 30);
        assert_eq!(default_feed_limit(1), 1);
        assert_eq!(default_feed_limit(30), 30);
        assert_eq!(default_feed_limit(99), 40);

        let e_all = Engine::open(
            PathBuf::new(),
            Settings {
                consent: true,
                ..Default::default()
            },
            Arc::new(|_| unreachable!()),
        )
        .unwrap();

        // Explicit R-18 tag overrides lower or unknown site ratings across all sources.
        let dan_q_r18 = json!({"id":101,"rating":"q","image_width":100,"image_height":100,"preview_file_url":"https://cdn.donmai.us/a.jpg","tag_string_general":"1girl R-18"});
        let out_q_r18 = e_all.convert("danbooru", &dan_q_r18).unwrap();
        assert_eq!(out_q_r18["rating"], "explicit");
        assert_eq!(out_q_r18["contentBadge"], "R18");

        let dan_g_r18 = json!({"id":102,"rating":"g","image_width":100,"image_height":100,"preview_file_url":"https://cdn.donmai.us/b.jpg","tag_string_general":"r_18 1girl"});
        let out_g_r18 = e_all.convert("danbooru", &dan_g_r18).unwrap();
        assert_eq!(out_g_r18["rating"], "explicit");
        assert_eq!(out_g_r18["contentBadge"], "R18");

        // Sensitive (s) and questionable (q) are merged directly into R18 (explicit).
        let dan_q = json!({"id":103,"rating":"q","image_width":100,"image_height":100,"preview_file_url":"https://cdn.donmai.us/c.jpg","tag_string_general":"1girl lingerie"});
        let out_q = e_all.convert("danbooru", &dan_q).unwrap();
        assert_eq!(out_q["rating"], "explicit");
        assert_eq!(out_q["contentBadge"], "R18");

        let dan_s = json!({"id":105,"rating":"s","image_width":100,"image_height":100,"preview_file_url":"https://cdn.donmai.us/s.jpg","tag_string_general":"1girl swimsuit"});
        let out_s = e_all.convert("danbooru", &dan_s).unwrap();
        assert_eq!(out_s["rating"], "explicit");
        assert_eq!(out_s["contentBadge"], "R18");

        // R18G takes priority over R18 and general ratings.
        let dan_gore = json!({"id":104,"rating":"g","image_width":100,"image_height":100,"preview_file_url":"https://cdn.donmai.us/d.jpg","tag_string_general":"guro"});
        let out_gore = e_all.convert("danbooru", &dan_gore).unwrap();
        assert_eq!(out_gore["gore"], true);
        assert_eq!(out_gore["rating"], "explicit");
        assert_eq!(out_gore["contentBadge"], "R18G");

        // AI detection handles underscore, hyphen, space, and CJK uniformly.
        for (idx, tag) in ["ai_generated", "ai-generated", "ai_assisted", "ai-assisted", "AI生成"].iter().enumerate() {
            let row = json!({"id":200 + idx as i64,"rating":"g","image_width":100,"image_height":100,"preview_file_url":"https://cdn.donmai.us/ai.jpg","tag_string_meta":tag});
            let out = e_all.convert("danbooru", &row).unwrap();
            assert_eq!(out["ai"], true, "tag {tag} should mark ai=true");
        }
    }
    #[tokio::test]
    #[ignore = "Live anonymous lists"]
    async fn lists() {
        let e = Engine::open(
            PathBuf::new(),
            Settings {
                consent: true,
                route: "direct".into(),
                ..Default::default()
            },
            Arc::new(|_| unreachable!()),
        )
        .unwrap();
        for site in ["danbooru", "yandere", "pixiv", "safebooru"] {
            for (mode, period) in [
                ("discover", "day"),
                ("latest", "day"),
                ("rank", "day"),
                ("rank", "week"),
                ("rank", "month"),
            ] {
                if site == "pixiv" && mode == "latest" || site == "safebooru" && mode == "rank" {
                    continue;
                }
                let r = e
                    .source(
                        &json!({"site":site,"mode":mode,"period":period,"limit":10}),
                        false,
                    )
                    .await;
                let result = r.unwrap_or_else(|err| panic!("{site} {mode} {period}: {err:#}"));
                let rows = result["items"].as_array().expect("list of works");
                assert!(!rows.is_empty(), "{site} {mode} {period} returned no works");
                assert!(rows.iter().all(|row| row["site"] == site && number(&row["remote"]) > 0));
                println!("{site} {mode} {period} {} works", rows.len());
            }
        }
    }
    #[tokio::test]
    #[ignore = "Contacts public image sites only on explicit invocation"]
    async fn routes() {
        let mut s = Settings::default();
        s.consent = true;
        s.route = std::env::var("IMTAGE_TEST_ROUTE").unwrap_or("direct".into());
        let e = Engine::open(PathBuf::new(), s, Arc::new(|_| unreachable!())).unwrap();
        let mut failures = vec![];
        for (site, q) in [
            ("danbooru", "landscape rating:g"),
            ("yandere", "landscape rating:s"),
            ("safebooru", "landscape"),
            ("pixiv", ""),
        ] {
            let result: Result<()> = async {
                let feed = e
                    .source(&json!({"site":site,"mode":"search","q":q,"limit":3}), false)
                    .await?;
                let first = &feed["items"][0];
                ensure!(!first.is_null(), "空列表");
                let row = e.source(first, true).await?;
                for key in ["preview", "original"] {
                    let buf = e.bytes(field(&row["pages"][0], key), None).await?;
                    let (_, w, h) = image_info(&buf)?;
                    let _ = image::load_from_memory(&buf)?;
                    println!("{site} {key}: {} bytes {w}x{h}", buf.len());
                }
                Ok(())
            }
            .await;
            println!("{site} {:?} {result:?}", e.settings().route);
            if result.is_err() {
                failures.push(site);
            }
        }
        assert!(failures.is_empty(), "失败图源 {failures:?}");
    }
    #[tokio::test]
    #[ignore = "Verifies live HD thumbnails and motion streams"]
    async fn hd_thumbs_and_motion() {
        let e = Engine::open(
            PathBuf::new(),
            Settings {
                consent: true,
                ..Default::default()
            },
            Arc::new(|_| unreachable!()),
        )
        .unwrap();
        for site in ["pixiv", "danbooru", "yandere", "safebooru"] {
            let feed = e
                .source(&json!({"site":site,"mode":"discover","limit":5}), false)
                .await
                .unwrap();
            let first = &feed["items"][0];
            let thumb_key = field(first, "thumb");
            let (mime, bytes) = e.media(thumb_key).await.unwrap();
            let (_, w, h) = image_info(&bytes).unwrap();
            println!("HD thumb {site}: {mime} {} bytes {w}x{h}", bytes.len());
            assert!(w.max(h) >= 400, "{site} thumb too small: {w}x{h}");
        }
        // Test a live animated Danbooru work (video/gif)
        let anim_feed = e
            .source(&json!({"site":"danbooru","mode":"search","q":"animated rating:g","limit":10}), false)
            .await
            .unwrap();
        if let Some(anim) = anim_feed["items"].as_array().unwrap().iter().find(|r| r["animated"] == true && !field(r, "motion").is_empty()) {
            let kind = field(anim, "motionKind");
            let key = field(anim, "motion");
            let (mime, bytes) = e.motion(key).await.unwrap();
            println!("Motion danbooru ({kind}): {mime} {} bytes", bytes.len());
            assert!(!bytes.is_empty());
        } else {
            panic!("No animated Danbooru sample found with motion handle");
        }
    }

    #[test]
    fn tag_cover_store_isolates_ratings_and_filters_meta() {
        assert!(is_maintenance_meta_tag("元数据", "highres"));
        assert!(is_maintenance_meta_tag("", "bad_id"));
        assert!(is_maintenance_meta_tag("", "english_commentary"));
        assert!(!is_maintenance_meta_tag("", "ribbon"));
        assert!(!is_maintenance_meta_tag("角色", "hatsune_miku"));

        let dir = std::env::temp_dir().join(format!(
            "imtage-tag-covers-{:x}",
            rand::random::<u128>()
        ));
        fs::create_dir_all(&dir).unwrap();
        let mut store = TagCoverStore::load(&dir);
        store.record("danbooru", "adult", "", "ribbon", "https://cdn.donmai.us/a.jpg", "", 500);
        store.record("danbooru", "strict", "", "ribbon", "https://cdn.donmai.us/s.jpg", "", 100);
        // Lower score must not downgrade an existing cover in the same bucket.
        store.record("danbooru", "adult", "", "ribbon", "https://cdn.donmai.us/worse.jpg", "", 50);
        store.flush();

        let reloaded = TagCoverStore::load(&dir);
        assert_eq!(
            reloaded.get("danbooru", "adult", "", "ribbon").map(|x| x.0),
            Some("https://cdn.donmai.us/a.jpg".into())
        );
        assert_eq!(
            reloaded.get("danbooru", "strict", "", "ribbon").map(|x| x.0),
            Some("https://cdn.donmai.us/s.jpg".into())
        );
        assert!(reloaded.get("danbooru", "general", "", "ribbon").is_none());
        let _ = fs::remove_dir_all(&dir);
    }
}
