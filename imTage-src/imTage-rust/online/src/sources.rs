use super::*;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

const TAG_COVER_TTL: Duration = Duration::from_secs(7 * 86_400);
const TAG_COVER_MAX_ENTRIES: usize = 2_400;
const TAG_COVER_MISS_TTL: Duration = Duration::from_secs(600);
const TAG_CATALOG_PAGES: i64 = 250;
const TAG_PAGE_SIZE: usize = 100;

// Cached URLs cannot be re-checked for the other tags on their source post.
// Reuse them only under the filters that admitted the post.
fn cover_scope(settings: &Settings) -> String {
    use sha2::{Digest, Sha256};
    let rating = config::RatingSet::from_settings(settings).cache_key();
    if settings.excluded_tags.is_empty() && settings.excluded_tag_rules.is_empty() {
        return format!("v2:{rating}");
    }
    let mut parts: Vec<String> = settings.excluded_tags.clone();
    for r in &settings.excluded_tag_rules {
        parts.push(format!(
            "r:{}:{}:{:?}:{}",
            r.cid, r.raw, r.site_scope, r.include_hyponyms
        ));
    }
    let digest = Sha256::digest(parts.join("\0"));
    format!("v2:{rating}:{}", hex::encode(&digest[..16]))
}

#[derive(Default)]
pub(crate) struct TagCoverStore {
    entries: HashMap<String, TagCoverEntry>,
    misses: HashMap<String, Instant>,
}

struct TagCoverEntry {
    primary: Arc<TagCover>,
    examples: VecDeque<Arc<TagCover>>,
}

// One verified post can supply the cover for dozens of tags and aliases.
struct TagCover {
    url: String,
    fallback: String,
    created: Instant,
}

impl TagCover {
    fn new(url: &str, fallback: &str) -> Arc<Self> {
        Arc::new(Self {
            url: url.to_owned(),
            fallback: fallback.to_owned(),
            created: Instant::now(),
        })
    }

    fn fresh(&self) -> bool {
        self.created.elapsed() < TAG_COVER_TTL
    }
}

fn cover_key(site: &str, rating_mode: &str, ai_mode: &str, raw_or_id: &str) -> String {
    let tag = norm(raw_or_id).replace(' ', "_");
    format!("{site}|{rating_mode}|{ai_mode}|{tag}")
}

impl TagCoverStore {
    fn get(
        &self,
        site: &str,
        rating_mode: &str,
        ai_mode: &str,
        raw_or_id: &str,
    ) -> Option<&TagCoverEntry> {
        self.entries
            .get(&cover_key(site, rating_mode, ai_mode, raw_or_id))
            .filter(|entry| entry.primary.fresh())
    }

    fn count_for_scope(&self, site: &str, rating_mode: &str, ai_mode: &str) -> usize {
        let prefix = format!("{site}|{rating_mode}|{ai_mode}|");
        self.entries
            .iter()
            .filter(|(k, v)| k.starts_with(&prefix) && v.primary.fresh())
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

    fn record(
        &mut self,
        site: &str,
        rating_mode: &str,
        ai_mode: &str,
        raw_or_id: &str,
        cover: &Arc<TagCover>,
    ) {
        if site.is_empty() || cover.url.is_empty() || raw_or_id.trim().is_empty() {
            return;
        }
        let key = cover_key(site, rating_mode, ai_mode, raw_or_id);
        self.misses.remove(&key);
        let entry = self.entries.entry(key).or_insert_with(|| TagCoverEntry {
            primary: cover.clone(),
            examples: VecDeque::new(),
        });
        // Keep the first verified cover stable until expiry or explicit refresh.
        if !entry.primary.fresh() {
            entry.primary = cover.clone();
        }
        if !entry.examples.iter().any(|item| item.url == cover.url) {
            entry.examples.push_front(cover.clone());
            entry.examples.truncate(24);
        }
        if self.entries.len() > TAG_COVER_MAX_ENTRIES {
            let mut ages: Vec<_> = self.entries.iter()
                .map(|(k, v)| (k, v.primary.created))
                .collect();
            let drop_n = ages.len() - (TAG_COVER_MAX_ENTRIES - 200);
            ages.select_nth_unstable_by_key(drop_n, |(_, created)| *created);
            let oldest: Vec<_> = ages.into_iter().take(drop_n)
                .map(|(k, _)| k.clone())
                .collect();
            for key in oldest {
                self.entries.remove(&key);
            }
        }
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
    suggestions: OnceLock<SuggestionIndex>,
}

// Each row occurs once per byte pair, in dictionary order. The rarest
// pair narrows the search, then full strings decide the actual matches.
struct SuggestionIndex {
    lowercase: Vec<Option<Box<str>>>,
    pairs: Vec<Box<[u32]>>,
}

impl SuggestionIndex {
    fn keys(text: &str) -> impl Iterator<Item = usize> {
        text.as_bytes().array_windows::<2>().enumerate()
            .filter(|(i, _)| text.is_char_boundary(*i))
            .map(|(_, pair)| u16::from_be_bytes(*pair) as usize)
    }

    fn new(entries: &[(String, String, String)]) -> Self {
        let mut lowercase = Vec::with_capacity(entries.len());
        let mut pairs = vec![Vec::new(); 1 << 16];
        for (row, (id, zh, _)) in entries.iter().enumerate() {
            let name = zh.to_lowercase();
            let row = row as u32;
            for key in [id.as_str(), &name] {
                for pair in Self::keys(key) {
                    let rows = &mut pairs[pair];
                    if rows.last() != Some(&row) {
                        rows.push(row);
                    }
                }
            }
            lowercase.push((name != *zh).then(|| name.into_boxed_str()));
        }
        let pairs = pairs.into_iter().map(Vec::into_boxed_slice).collect();
        Self { lowercase, pairs }
    }
}
fn lexicon() -> &'static Lexicon {
    static LEX: OnceLock<Lexicon> = OnceLock::new();
    LEX.get_or_init(|| {
        let csv =
            include_bytes!("../../../../imTage-assets/imTage-tag-zh/imTage-cl-tagger-v2-zh.csv");
        let extra_csv =
            include_bytes!("../../../../imTage-assets/imTage-tag-zh/imTage-online-tags-zh.csv");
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
        // Supplemental online dictionary (JoyTag extras, canonical Booru aliases,
        // 100% of remaining 50-page Danbooru/Yande.re/Safebooru catalog, and high-frequency Pixiv tags).
        for r in csv::Reader::from_reader(&extra_csv[..])
            .records()
            .flatten()
            .filter(|r| r.len() >= 3)
        {
            let k = norm(&r[0]);
            let zh = r[1].trim().to_string();
            let cat = r[2].trim().to_string();
            if k.is_empty() || zh.is_empty() || by.contains_key(&k) {
                continue;
            }
            let idx = entries.len();
            by.insert(k.clone(), idx);
            by.entry(norm(&zh)).or_insert(idx);
            entries.push((k, zh, if cat.is_empty() { "其他".into() } else { cat }));
        }
        Lexicon { entries, by, suggestions: OnceLock::new() }
    })
}
pub(crate) fn normalize_flat_category(cat: &str) -> &'static str {
    match cat.trim() {
        "角色作品" | "角色与作品" | "角色" | "作品" | "画师" | "社团" => "角色作品",
        "人物属性" | "外貌与神态" => "人物属性",
        "非人生物" => "非人生物",
        "动作姿势" | "姿态与动作" => "动作姿势",
        "身体部位" => "身体部位",
        "性癖题材" | "性癖与题材" | "性行为" | "性交体位" | "调教与束缚" | "配对与关系" | "裸露" => "性癖题材",
        "重口猎奇" => "重口猎奇",
        "服装服饰" | "贴身与制服" | "日常服装" => "服装服饰",
        "物品道具" => "物品道具",
        "场景场所" | "场景与物品" => "场景场所",
        "画面构图" | "构图与画面" => "画面构图",
        "元信息" | "元数据" => "元信息",
        _ => "其他",
    }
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
    if let Some(&i) = lex.by.get(&k) {
        return lex.entries[i].clone();
    }
    // Try hyphen/space equivalence (e.g. Yande.re `see_through` <-> `see-through`).
    if k.contains(' ') {
        let hyphened = k.replace(' ', "-");
        if let Some(&i) = lex.by.get(&hyphened) {
            return lex.entries[i].clone();
        }
    } else if k.contains('-') {
        let spaced = k.replace('-', " ");
        if let Some(&i) = lex.by.get(&spaced) {
            return lex.entries[i].clone();
        }
    }
    // Pixiv bookmark milestone tags: `<optional_prefix><N>users入り`.
    if let Some(stem) = k.strip_suffix("users入り") {
        let digits_start = stem
            .rfind(|c: char| !c.is_ascii_digit())
            .map_or(0, |pos| pos + stem[pos..].chars().next().map_or(1, char::len_utf8));
        let num_part = &stem[digits_start..];
        let prefix = stem[..digits_start].trim();
        if !num_part.is_empty() {
            if prefix.is_empty() {
                let label = format!("{num_part}+收藏");
                return (k, label, "元信息".into());
            }
            let (_, prefix_zh, prefix_cat) = translate(prefix);
            let label = if !prefix_zh.is_empty() && norm(&prefix_zh) != prefix {
                format!("{prefix_zh} · {num_part}+收藏")
            } else {
                format!("{prefix} · {num_part}+收藏")
            };
            return (k, label, prefix_cat);
        }
    }
    (k, tag.into(), "其他".into())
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
pub(crate) fn suggest_many_in_category(
    q: &str,
    category: Option<&str>,
    limit: usize,
) -> Vec<Value> {
    let k = norm(q);
    if k.is_empty() || limit == 0 {
        return vec![];
    }
    let target_cat = category
        .map(str::trim)
        .filter(|c| !c.is_empty())
        .map(normalize_flat_category);
    let lex = lexicon();
    let index = lex.suggestions.get_or_init(|| SuggestionIndex::new(&lex.entries));
    let candidates = SuggestionIndex::keys(&k)
        .map(|pair| &index.pairs[pair])
        .min_by_key(|rows| rows.len());
    let mut ranked = [vec![], vec![], vec![]];
    let mut collect = |row: usize| {
        let (id, zh, cat) = &lex.entries[row];
        if let Some(tc) = target_cat
            && normalize_flat_category(cat) != tc
        {
            return;
        }
        let name = index.lowercase[row].as_deref().unwrap_or(zh);
        let rank = if id == &k || name == k {
            0
        } else if id.starts_with(&k) || name.starts_with(&k) {
            1
        } else if ranked[2].len() < limit && (id.contains(&k) || name.contains(&k)) {
            2
        } else {
            return;
        };
        if ranked[rank].len() < limit {
            ranked[rank].push(row);
        }
    };
    if let Some(rows) = candidates {
        rows.iter().for_each(|&row| collect(row as usize));
    } else {
        // A single ASCII character has no pair.
        (0..lex.entries.len()).for_each(collect);
    }
    ranked.into_iter().flatten().take(limit).map(|row| {
        let (id, zh, cat) = &lex.entries[row];
        let raw = id.replace(' ', "_");
        json!({"id":raw,"raw":raw,"name":zh,"category":cat})
    }).collect()
}
pub(crate) fn suggest_many(q: &str, limit: usize) -> Vec<Value> {
    suggest_many_in_category(q, None, limit)
}
#[allow(dead_code)]
pub fn suggest(q: &str) -> Value {
    Value::Array(suggest_many(q, 12))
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
        let (mut id, mut name, mut category) = translate(t);
        if !translated.is_empty() {
            let (_, tr_zh, tr_cat) = translate(translated);
            let t_norm = norm(t);
            let name_was_untranslated = norm(&name) == t_norm;
            if !tr_zh.is_empty() && !tr_zh.is_ascii() {
                // Translated Pixiv English/alias tag into Simplified Chinese!
                if name_was_untranslated || name.is_ascii() {
                    name = tr_zh;
                    if category == "其他" && !tr_cat.is_empty() {
                        category = tr_cat;
                    }
                }
            } else if !translated.is_ascii() {
                name = translated.into();
            } else if name_was_untranslated {
                let (tr_id, _, _) = translate(translated);
                if !tr_id.is_empty() && tr_id.is_ascii() {
                    id = tr_id;
                }
                name = translated.into();
            }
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
fn tags_complete_for_row(row: &Value, site: &str) -> bool {
    if row["tags_incomplete"] == true || row["tagsComplete"] == false {
        return false;
    }
    match site {
        "danbooru" => {
            row.get("tag_string").is_some()
                || row.get("tag_string_general").is_some()
                || row["tags"].is_array()
        }
        "pixiv" => {
            row["tags"].as_array().is_some_and(|a| !a.is_empty())
                || row["tags_complete"] == true
        }
        _ => row.get("tags").is_some(),
    }
}

fn raw_kind_from_category(cat: &str) -> &'static str {
    match cat {
        "画师" => "artist",
        "角色" => "character",
        "作品" => "copyright",
        "社团" => "circle",
        "元数据" | "元信息" => "meta",
        _ => "unknown",
    }
}

fn enrich_and_observe_tags(
    catalog: &catalog::UnifiedCatalog,
    row: &Value,
    site: &str,
    remote_id: i64,
    observe_visibility: Option<&str>,
) -> (Vec<Value>, bool) {
    let mut out = tags(row, site);
    let complete = tags_complete_for_row(row, site);
    let Some(site_id) = catalog::SiteId::parse(site) else {
        return (out, complete);
    };

    if complete
        && let Some(vis) = observe_visibility
        && catalog.is_loaded()
        && remote_id > 0
        && !out.is_empty()
    {
        let observed: Vec<catalog::ObservedRawTag> = out
            .iter()
            .filter_map(|t| {
                let raw = field(t, "raw").trim();
                if raw.is_empty() {
                    return None;
                }
                let tr = field(t, "name").trim();
                Some(catalog::ObservedRawTag {
                    raw: raw.to_owned(),
                    kind: raw_kind_from_category(field(t, "category")).to_owned(),
                    translated_name: if norm(tr) != norm(raw) {
                        tr.to_owned()
                    } else {
                        String::new()
                    },
                })
            })
            .collect();
        let _ = catalog.observe_work_tags(site_id, &remote_id.to_string(), &observed, vis);
    }

    if catalog.is_loaded() {
        for tag in &mut out {
            let raw = field(tag, "raw").to_owned();
            if raw.is_empty() {
                continue;
            }
            if let Some(cid) = catalog.resolve_site_raw(site_id, &raw)
                && let Some(view) = catalog.tag_view(&cid, Some(site_id))
            {
                if let Some(obj) = tag.as_object_mut() {
                    obj.insert("cid".into(), json!(view.cid));
                    if !view.name.is_empty() {
                        obj.insert("name".into(), json!(view.name));
                    }
                    if !view.qualifier.is_empty() {
                        obj.insert("qualifier".into(), json!(view.qualifier));
                    }
                    obj.insert("kind".into(), json!(view.kind));
                    let cur_cat = obj
                        .get("category")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if !view.category.is_empty() && cur_cat == "其他" {
                        obj.insert("category".into(), json!(view.category));
                    }
                    obj.insert("sites".into(), json!(view.sites));
                    obj.insert("siteTerms".into(), json!(view.site_terms));
                    obj.insert("hyponymCount".into(), json!(view.hyponym_count));
                }
            }
        }
    }
    (out, complete)
}

fn matches_global_exclusions(
    catalog: &catalog::UnifiedCatalog,
    settings: &Settings,
    site: &str,
    work_tags: &[Value],
) -> bool {
    let legacy = ExcludedMatcher::from_list(&settings.excluded_tags);
    if legacy.matches_tags(work_tags) {
        return true;
    }
    let Some(site_id) = catalog::SiteId::parse(site) else {
        return false;
    };
    let work_cids: HashSet<&str> = work_tags
        .iter()
        .filter_map(|t| t["cid"].as_str().filter(|c| !c.is_empty()))
        .collect();
    let work_raws_lower: HashSet<String> = work_tags
        .iter()
        .filter_map(|t| {
            let r = field(t, "raw").trim();
            (!r.is_empty()).then(|| r.to_lowercase())
        })
        .collect();

    // Check legacy excluded_tags through unified concept IDs too (e.g. excluding "长发" catches Pixiv "ロングヘア"!)
    if catalog.is_loaded() && !settings.excluded_tags.is_empty() {
        for raw_ex in &settings.excluded_tags {
            let hits = catalog.resolve_input(raw_ex, None);
            if let Some(first) = hits.first()
                && work_cids.contains(first.cid.as_str())
            {
                return true;
            }
        }
    }

    // Check structured global exclusion rules (preserving legacy single-site scope & hyponym flag!)
    for rule in &settings.excluded_tag_rules {
        if let Some(ref sc) = rule.site_scope
            && !sc.is_empty()
            && !sc.eq_ignore_ascii_case(site)
        {
            continue;
        }
        if !rule.raw.is_empty() && work_raws_lower.contains(&rule.raw.trim().to_lowercase()) {
            return true;
        }
        let cid = if !rule.cid.is_empty() {
            Some(catalog.resolve_cid(&rule.cid))
        } else if !rule.raw.is_empty() {
            catalog
                .resolve_site_raw(site_id, &rule.raw)
                .or_else(|| catalog.resolve_input(&rule.raw, Some(site_id)).into_iter().next().map(|v| v.cid))
        } else {
            None
        };
        if let Some(ref c) = cid {
            if work_cids.contains(c.as_str()) {
                return true;
            }
            if rule.include_hyponyms {
                for hyp in catalog.hyponym_views(c) {
                    if work_cids.contains(hyp.cid.as_str()) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

impl Engine {
    pub(crate) fn convert(&self, s: &str, v: &Value) -> Option<Value> {
        self.convert_inner(s, v, true, &mut None)
    }
    pub(crate) fn convert_unfiltered(&self, s: &str, v: &Value) -> Option<Value> {
        self.convert_inner(s, v, false, &mut None)
    }
    fn convert_inner(&self, s: &str, v: &Value, apply_filters: bool, rejected: &mut Option<&'static str>) -> Option<Value> {
        let pix = s == "pixiv";
        let dan = s == "danbooru";
        let id = number(&v["id"]).max(number(&v["illust_id"]));
        if id <= 0 {
            return None;
        }
        let xr = number(&v["x_restrict"])
            .max(number(&v["xRestrict"]))
            .max(number(&v["restrict"]));
        let observe_vis = if apply_filters {
            if pix && xr >= 1 {
                Some(self.catalog.active_visibility())
            } else {
                Some("public".to_owned())
            }
        } else {
            None
        };
        let (tags, tags_complete) =
            enrich_and_observe_tags(&self.catalog, v, s, id, observe_vis.as_deref());
        let ai = number(&v["illust_ai_type"]) == 2
            || number(&v["aiType"]) == 2
            || number(&v["ai_type"]) == 2
            || has_ai_tag(&tags);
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
            if !rating_set.matches(rating, is_gore) {
                *rejected = Some("内容分级");
                return None;
            }
            if (settings.ai == "exclude" && ai) || (settings.ai == "only" && !ai) {
                *rejected = Some("AI 作品偏好");
                return None;
            }
            if matches_global_exclusions(&self.catalog, &settings, s, &tags) {
                *rejected = Some("全局屏蔽");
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
        let file_size = number(&v["file_size"]);
        let original_within_motion_cap = file_size <= 0 || file_size <= (32 << 20);
        if is_ugoira {
            motion_kind = "ugoira";
        } else if animated {
            let sample_video = [
                danbooru_variant(v, &["sample"], false),
                field(v, "sample_url"),
                if original_within_motion_cap {
                    danbooru_variant(v, &["original"], false)
                } else {
                    ""
                },
                if original_within_motion_cap || field(v, "large_file_url") != raw_original {
                    field(v, "large_file_url")
                } else {
                    ""
                },
                if original_within_motion_cap {
                    raw_original
                } else {
                    ""
                },
            ]
            .into_iter()
            .find(|u| is_video_url(u));
            if let Some(vid) = sample_video {
                motion_kind = "video";
                motion_url = vid;
            } else if !raw_original.is_empty()
                && original_within_motion_cap
                && matches!(ext.as_str(), "gif" | "webp" | "png")
            {
                motion_kind = "image";
                motion_url = raw_original;
            } else {
                let fallback_gif = first(v, &["large_file_url", "sample_url"]);
                if url_ext(fallback_gif) == "gif"
                    && (original_within_motion_cap || fallback_gif != raw_original)
                {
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
            let cover = TagCover::new(thumb, thumb_fallback);
            let mut covers = self.tag_covers.lock().unwrap();
            for t in tags.iter().take(64) {
                let raw_t = field(t, "raw");
                let id_t = field(t, "id");
                let cid_t = field(t, "cid");
                if !raw_t.is_empty() {
                    covers.record(s, &rating_key, ai_mode, raw_t, &cover);
                }
                if !id_t.is_empty() && norm(id_t) != norm(raw_t) {
                    covers.record(s, &rating_key, ai_mode, id_t, &cover);
                }
                if !cid_t.is_empty() {
                    covers.record(s, &rating_key, ai_mode, cid_t, &cover);
                }
            }
        }
        let artist_tag = if pix {
            String::new()
        } else {
            field(v, "tag_string_artist")
                .split_whitespace()
                .next()
                .map(str::to_owned)
                .or_else(|| {
                    tags.iter()
                        .find(|t| field(t, "category") == "画师")
                        .map(|t| field(t, "raw").to_owned())
                })
                .unwrap_or_default()
        };
        let parent_id = number(&v["parent_id"]);
        let has_children = v["has_children"] == true;
        Some(
            json!({"site":s,"remote":id.to_string(),"total":total,"title":if title.is_empty(){format!("#{id}")}else{title.to_string()},
        "author":if author.is_empty(){field(v,"user_name")}else{author},
        "artistId":number(&v["user"]["id"]).max(number(&v["user_id"])).max(number(&v["userId"])).to_string(),
        "artistTag":artist_tag,
        "parentId":parent_id,
        "hasChildren":has_children,
        "thumb":thumb_handle,"thumbFallback":thumb_fallback_handle,"pages":pages,"width":width,"height":height,
        "animated":animated,"motion":motion_handle,"motionKind":motion_kind,"ai":ai,"rating":rating,"gore":is_gore,"contentBadge":content_badge,"sanity":sanity,"popularity":popularity,"tags":tags,"tagsComplete":tags_complete,
        "time":(["created_at","change","create_date","createDate","date_timestamp"]).iter().map(|k|timestamp(&v[*k])).max().unwrap_or(0)}),
        )
    }

    pub(crate) fn unified_suggest(&self, data: &Value) -> Value {
        let q = field(data, "q").trim();
        if q.is_empty() {
            return Value::Array(Vec::new());
        }
        let category = {
            let c = field(data, "category").trim();
            (!c.is_empty()).then_some(c)
        };
        let limit = (number(&data["limit"]) as usize).clamp(1, 60);
        let limit = if data["limit"].is_null() { 16 } else { limit };

        if !self.catalog.is_loaded() {
            return Value::Array(suggest_many_in_category(q, category, limit));
        }

        let settings = self.settings();
        let rating_set = config::RatingSet::from_settings(&settings);
        let req_site = field(data, "site").trim();
        let mut active_sites: Vec<catalog::SiteId> = Vec::new();
        if let Some(arr) = data["sites"].as_array() {
            for s in arr.iter().filter_map(Value::as_str) {
                if let Some(sid) = catalog::SiteId::parse(s)
                    && !settings.disabled.iter().any(|d| d == sid.as_str())
                    && !(sid == catalog::SiteId::Safebooru && !rating_set.general)
                {
                    active_sites.push(sid);
                }
            }
        }
        if active_sites.is_empty() {
            for sid in catalog::ALL_SITES {
                if !settings.disabled.iter().any(|d| d == sid.as_str())
                    && (req_site.is_empty() || req_site == sid.as_str())
                    && !(sid == catalog::SiteId::Safebooru && !rating_set.general)
                {
                    active_sites.push(sid);
                }
            }
        }
        let hits = self.catalog.suggest(q, category, &active_sites, limit);
        Value::Array(
            hits.into_iter()
                .map(|v| serde_json::to_value(v).unwrap_or(Value::Null))
                .collect(),
        )
    }

    pub(crate) fn resolve_tags_api(&self, data: &Value) -> Value {
        let include_hyponyms = data["includeHyponyms"] == true;
        let items = data["items"].as_array().map(Vec::as_slice).unwrap_or(&[]);
        let mut out = Vec::with_capacity(items.len());
        for item in items.iter().take(64) {
            let site_opt = catalog::SiteId::parse(field(item, "site"));
            let query_key = [
                field(item, "cid").trim(),
                field(item, "raw").trim(),
                field(item, "id").trim(),
                field(item, "name").trim(),
            ]
            .into_iter()
            .find(|s| !s.is_empty())
            .unwrap_or("");
            let matches = if self.catalog.is_loaded() {
                self.catalog.resolve_input(query_key, site_opt)
            } else {
                Vec::new()
            };
            let hyponyms = if include_hyponyms
                && let Some(first) = matches.first()
            {
                self.catalog.hyponym_views(&first.cid)
            } else {
                Vec::new()
            };
            out.push(json!({
                "input": item,
                "matches": matches,
                "hyponyms": hyponyms,
            }));
        }
        json!({
            "resolved": out,
            "catalogRevision": self.catalog.revision(),
            "baseRevision": self.catalog.base_revision(),
        })
    }

    pub(crate) async fn verify_tag_gap_api(self: &Arc<Self>, data: &Value) -> Result<Value> {
        let cid = field(data, "cid").trim();
        ensure!(!cid.is_empty(), "缺少概念编号");
        let site_id = catalog::SiteId::parse(field(data, "site")).context("无效图源")?;
        if data["forceRefresh"] == true {
            self.catalog.invalidate_negative_cache(Some(site_id));
        }
        let cands: Vec<String> = if let Some(arr) = data["candidates"].as_array() {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned))
                .collect()
        } else {
            self.catalog.completion_candidates_for(cid, site_id)
        };
        if cands.is_empty() {
            return Ok(json!({
                "cid": self.catalog.resolve_cid(cid),
                "site": site_id.as_str(),
                "checked": 0,
                "verifiedTerms": [],
                "catalogRevision": self.catalog.revision(),
                "errors": [],
            }));
        }
        self.run_single_completion(cid, site_id, &cands, "public")
            .await
    }

    pub(crate) fn tags_status_api(&self) -> Value {
        let mut cooling = serde_json::Map::new();
        for sid in catalog::ALL_SITES {
            if let Some(secs) = self.cool_remaining_secs(sid.as_str()) {
                cooling.insert(sid.as_str().to_owned(), json!(secs));
            }
        }
        json!({
            "loaded": self.catalog.is_loaded(),
            "catalogRevision": self.catalog.revision(),
            "baseRevision": self.catalog.base_revision(),
            "visibility": self.catalog.active_visibility(),
            "integrity": self.catalog.verify_integrity(),
            "completionQueue": self.catalog.completion_queue_summary(),
            "siteCooling": cooling,
        })
    }

    pub(crate) fn related_tags_api(&self, data: &Value) -> Value {
        let works = data["works"].as_array().map(Vec::as_slice).unwrap_or(&[]);
        let exclude_cids: HashSet<String> = data["excludeCids"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str().map(|s| self.catalog.resolve_cid(s)))
            .collect();
        let category = {
            let c = field(data, "category").trim();
            (!c.is_empty()).then_some(c)
        };
        let limit = (number(&data["limit"]) as usize).clamp(1, 200);
        let limit = if data["limit"].is_null() { 60 } else { limit };

        let mut acc = filter::RelatedTagAccumulator::default();
        for w in works {
            let Some(sid) = catalog::SiteId::parse(field(w, "site")) else {
                continue;
            };
            let remote = field(w, "remote");
            if remote.is_empty() {
                continue;
            }
            let mut cids = Vec::new();
            if let Some(tarr) = w["tags"].as_array() {
                for t in tarr {
                    if let Some(c) = t["cid"].as_str().filter(|s| !s.is_empty()) {
                        cids.push(self.catalog.resolve_cid(c));
                    } else {
                        let raw = t.as_str().unwrap_or_else(|| field(t, "raw"));
                        if let Some(c) = self.catalog.resolve_site_raw(sid, raw) {
                            cids.push(c);
                        }
                    }
                }
            }
            acc.add_work(sid, remote, cids);
        }
        let items = acc.rank_related(&self.catalog, &exclude_cids, category, limit);
        json!({
            "items": items,
            "totalWorks": acc.total_works(),
            "catalogRevision": self.catalog.revision(),
        })
    }
    async fn resolve_danbooru_tag_cap(&self, danbooru_has_auth: bool) -> usize {
        if !danbooru_has_auth {
            return 2;
        }
        let cached = self.danbooru_tag_cap.load(Ordering::Acquire);
        if cached >= 2 {
            return cached as usize;
        }
        // Query /profile.json once per session to detect Member (2) / Gold (6) / Platinum (12).
        if let Ok(url) = Url::parse("https://danbooru.donmai.us/profile.json")
            && let Ok(bytes) = self.fetch("danbooru", url, true, 512 * 1024, None).await
            && let Ok(v) = serde_json::from_slice::<Value>(&bytes)
        {
            let cap = number(&v["tag_query_limit"]).clamp(2, 12) as u8;
            if cap >= 2 {
                self.danbooru_tag_cap.store(cap, Ordering::Release);
                return cap as usize;
            }
        }
        6
    }

    async fn resolve_danbooru_counts_and_aliases(
        &self,
        terms: &mut [ParsedTerm],
    ) -> HashMap<String, i64> {
        let mut counts = HashMap::new();
        let mut missing_names: Vec<String> = Vec::new();
        {
            let c = self.cache.lock().unwrap();
            for t in terms.iter_mut() {
                if t.is_meta || t.booru.contains('*') || t.booru.starts_with('~') {
                    continue;
                }
                if let Some(aliased) = c.danbooru_aliases.get(&t.booru) {
                    t.booru = aliased.clone();
                    t.norm_key = norm(aliased);
                }
                if let Some(&cnt) = c.danbooru_tag_counts.get(&t.booru) {
                    counts.insert(t.booru.clone(), cnt);
                } else if !missing_names.iter().any(|x| x == &t.booru) {
                    missing_names.push(t.booru.clone());
                }
            }
        }
        if !missing_names.is_empty() {
            let joined = missing_names.join(",");
            if let Ok(mut url) = Url::parse("https://danbooru.donmai.us/tags.json") {
                url.query_pairs_mut().extend_pairs([
                    ("search[name_comma]", joined.as_str()),
                    ("limit", "40"),
                ]);
                if let Ok(bytes) = self.fetch("danbooru", url, true, 2 << 20, None).await
                    && let Ok(arr) = serde_json::from_slice::<Vec<Value>>(&bytes)
                {
                    let mut c = self.cache.lock().unwrap();
                    if c.danbooru_tag_counts.len() > 2048 {
                        c.danbooru_tag_counts.clear();
                    }
                    let mut found = HashSet::new();
                    for item in arr {
                        let name = field(&item, "name").to_lowercase();
                        let cnt = number(&item["post_count"]);
                        if !name.is_empty() {
                            found.insert(name.clone());
                            c.danbooru_tag_counts.insert(name.clone(), cnt);
                            counts.insert(name, cnt);
                        }
                    }
                    for m in &missing_names {
                        if !found.contains(m) {
                            c.danbooru_tag_counts.insert(m.clone(), 0);
                            counts.insert(m.clone(), 0);
                        }
                    }
                }
            }
        }
        // Automatically resolve zero-count positive tags via Danbooru active tag aliases
        // (e.g. china_dress -> qipao, eyes_closed -> closed_eyes).
        let zero_tags: Vec<String> = terms
            .iter()
            .filter(|t| {
                !t.neg
                    && !t.is_meta
                    && !t.booru.contains('*')
                    && !t.booru.starts_with('~')
                    && counts.get(&t.booru).copied() == Some(0)
            })
            .map(|t| t.booru.clone())
            .collect();
        if !zero_tags.is_empty() {
            let mut remapped: Vec<(String, String)> = Vec::new();
            for z in zero_tags.into_iter().take(4) {
                let already_checked = self.cache.lock().unwrap().danbooru_aliases.contains_key(&z);
                if already_checked {
                    continue;
                }
                if let Ok(mut url) = Url::parse(
                    "https://danbooru.donmai.us/tag_aliases.json?search[status]=active&limit=1",
                ) {
                    url.query_pairs_mut().append_pair("search[antecedent_name]", &z);
                    if let Ok(bytes) = self.fetch("danbooru", url, true, 512 * 1024, None).await
                        && let Ok(arr) = serde_json::from_slice::<Vec<Value>>(&bytes)
                        && let Some(first) = arr.first()
                    {
                        let target = field(first, "consequent_name").to_lowercase();
                        if !target.is_empty() && target != z {
                            remapped.push((z, target));
                        }
                    }
                }
            }
            if !remapped.is_empty() {
                let mut need_counts = Vec::new();
                {
                    let mut c = self.cache.lock().unwrap();
                    if c.danbooru_aliases.len() > 1024 {
                        c.danbooru_aliases.clear();
                    }
                    for (old, new_name) in &remapped {
                        c.danbooru_aliases.insert(old.clone(), new_name.clone());
                        if !c.danbooru_tag_counts.contains_key(new_name) {
                            need_counts.push(new_name.clone());
                        }
                    }
                }
                for t in terms.iter_mut() {
                    if let Some((_, new_name)) = remapped.iter().find(|(old, _)| old == &t.booru) {
                        t.booru = new_name.clone();
                        t.norm_key = norm(new_name);
                    }
                }
                if !need_counts.is_empty()
                    && let Ok(mut url) = Url::parse("https://danbooru.donmai.us/tags.json")
                {
                    let joined = need_counts.join(",");
                    url.query_pairs_mut().extend_pairs([
                        ("search[name_comma]", joined.as_str()),
                        ("limit", "20"),
                    ]);
                    if let Ok(bytes) = self.fetch("danbooru", url, true, 1024 * 1024, None).await
                        && let Ok(arr) = serde_json::from_slice::<Vec<Value>>(&bytes)
                    {
                        let mut c = self.cache.lock().unwrap();
                        for item in arr {
                            let name = field(&item, "name").to_lowercase();
                            let cnt = number(&item["post_count"]);
                            if !name.is_empty() {
                                c.danbooru_tag_counts.insert(name.clone(), cnt);
                                counts.insert(name, cnt);
                            }
                        }
                    }
                }
            }
        }
        counts
    }

    async fn source_related(
        &self,
        s: &str,
        related_remote: &str,
        data: &Value,
        start_page: i64,
        cursor: &str,
        settings: &Settings,
        rating_set: config::RatingSet,
        limit: i64,
        pixiv_public: bool,
        danbooru_has_auth: bool,
    ) -> Result<Value> {
        if s == "pixiv" {
            if pixiv_public {
                return Ok(json!({"items":[],"more":false,"unsupported":true}));
            }
            let url = if let Some(next_url) = self.resolve_cursor(cursor) {
                next_url
            } else {
                let mut u = Url::parse("https://app-api.pixiv.net/v2/illust/related")?;
                u.query_pairs_mut().extend_pairs([
                    ("illust_id", related_remote),
                    ("filter", "for_android"),
                ]);
                u
            };
            let bytes = self.fetch("pixiv", url, true, 12 << 20, None).await?;
            let result: Value = serde_json::from_slice(&bytes).context("Pixiv 关联推荐格式无效")?;
            let list = result["illusts"].as_array().map(Vec::as_slice).unwrap_or(&[]);
            let items: Vec<Value> = list
                .iter()
                .filter_map(|v| self.convert("pixiv", v))
                .filter(|w| field(w, "remote") != related_remote)
                .collect();
            let next_cursor = self.cursor_handle(field(&result, "next_url"));
            return Ok(json!({
                "items": items,
                "more": !next_cursor.is_null(),
                "public": false,
                "nextPage": start_page + 1,
                "nextCursor": next_cursor,
            }));
        }

        // For Boorus: combine parent/child variations (page 1) + rarest specific non-stop tags.
        let mut parent_items: Vec<Value> = Vec::new();
        let parent_id = number(&data["parentId"]);
        let has_children = data["hasChildren"] == true;
        let root_id = if parent_id > 0 {
            parent_id
        } else if has_children {
            related_remote.parse::<i64>().unwrap_or(0)
        } else {
            0
        };
        if start_page == 1 && root_id > 0 && matches!(s, "danbooru" | "yandere") {
            let parent_url = if s == "danbooru" {
                Url::parse(&format!(
                    "https://danbooru.donmai.us/posts.json?tags=parent:{root_id}&limit=40"
                ))
            } else {
                Url::parse(&format!(
                    "https://yande.re/post.json?tags=parent:{root_id}&limit=40"
                ))
            };
            if let Ok(u) = parent_url
                && let Ok(bytes) = self.fetch(s, u, true, 4 << 20, None).await
                && let Ok(arr) = serde_json::from_slice::<Vec<Value>>(&bytes)
            {
                for raw in &arr {
                    if let Some(work) = self.convert(s, raw)
                        && field(&work, "remote") != related_remote
                    {
                        parent_items.push(work);
                    }
                }
            }
        }

        let related_tags: Vec<String> = data["relatedTags"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned))
            .filter(|t| {
                let n = norm(t);
                !recommend::is_stop_tag(&n) && !is_maintenance_meta_tag("", t)
            })
            .take(12)
            .collect();
        if related_tags.is_empty() {
            return Ok(json!({
                "items": parent_items,
                "more": false,
                "public": false,
                "nextPage": start_page + 1,
                "nextCursor": Value::Null,
            }));
        }

        let mut terms = parse_search_terms(&related_tags.join(" "));
        let server_budget = match s {
            "danbooru" => self.resolve_danbooru_tag_cap(danbooru_has_auth).await,
            "yandere" => 6,
            "safebooru" => 16,
            _ => 32,
        };
        let counts = if s == "danbooru" {
            self.resolve_danbooru_counts_and_aliases(&mut terms).await
        } else {
            HashMap::new()
        };
        // Pick the 2 most distinctive tags (preferring character/copyright/rarest general) so
        // related search yields rich visually/thematically similar results rather than 0-hit exact intersections.
        let (seed_tokens, _) = select_booru_server_terms_with_counts(&terms, 2.min(server_budget), &counts);
        let seed_query = seed_tokens.join(" ");
        let seed_terms = parse_search_terms(&seed_query);
        let mut res = self
            .source_feed_scanned(
                s,
                "search",
                "popular",
                "day",
                start_page,
                0,
                cursor,
                settings,
                rating_set,
                &seed_query,
                &seed_terms,
                limit,
                false,
                false,
                server_budget,
                &counts,
            )
            .await?;

        let mut merged = Vec::new();
        let mut seen = HashSet::new();
        seen.insert(related_remote.to_owned());
        for w in parent_items {
            let r = field(&w, "remote").to_owned();
            if !r.is_empty() && seen.insert(r) {
                merged.push(w);
            }
        }
        if let Some(arr) = res["items"].as_array() {
            for w in arr {
                let r = field(w, "remote").to_owned();
                if !r.is_empty() && seen.insert(r) {
                    merged.push(w.clone());
                }
            }
        }
        res["items"] = Value::Array(merged);
        Ok(res)
    }

    pub(crate) async fn source(self: &Arc<Self>, data: &Value, detail: bool) -> Result<Value> {
        let s = site(data)?;
        let mode = field(data, "mode");
        let sort = match field(data, "sort") {
            "popular" => "popular",
            "random" => "random",
            "latest" => "latest",
            _ => "",
        };
        let start_page = number(&data["page"]).clamp(1, 10000);
        let id = number(&data["remote"]);
        let artist = number(&data["artistId"]);
        let artist_tag = field(data, "artistTag").trim();
        ensure!(!detail || id > 0, "无效作品编号");
        let period = match field(data, "period") {
            "week" => "week",
            "month" => "month",
            _ => "day",
        };
        let settings = self.settings();
        let rating_set = config::RatingSet::from_settings(&settings);
        let raw_query = field(data, "q").trim();
        let combined_query = if !artist_tag.is_empty() && s != "pixiv" {
            let clean_artist = artist_tag.replace(' ', "_");
            if raw_query.is_empty() {
                clean_artist
            } else {
                format!("{clean_artist} {raw_query}")
            }
        } else {
            raw_query.to_owned()
        };
        let query = combined_query.as_str();
        ensure!(query.len() <= 1024, "关键词过长");
        let mut terms = parse_search_terms(query);
        let limit = default_feed_limit(number(&data["limit"]));
        let accounts = config::accounts(&settings)?;
        let danbooru_has_auth = !field(&accounts, "key").is_empty();
        let pixiv_public =
            s == "pixiv" && field(&accounts, "token").is_empty() && field(&accounts, "refresh").is_empty();
        let pixiv_premium =
            s == "pixiv" && !pixiv_public && config::pixiv_premium_enabled(&settings, &accounts);

        if detail {
            return self.source_detail(s, id, pixiv_public).await;
        }

        // Route structured `expr` queries (or catalog-backed search queries) through the unified
        // 4-site multi-branch planner & strict tri-state verifier (§5.1–§5.3).
        let has_structured_expr = data
            .get("expr")
            .and_then(|v| serde_json::from_value::<filter::QueryExpr>(v.clone()).ok())
            .is_some_and(|e| !e.is_empty());
        let use_unified_feed = has_structured_expr
            || (self.catalog.is_loaded()
                && !query.is_empty()
                && artist <= 0
                && artist_tag.is_empty()
                && !matches!(mode, "rank" | "follow" | "related"));
        if use_unified_feed {
            return self
                .source_feed_unified(
                    s,
                    mode,
                    sort,
                    start_page,
                    field(data, "cursor"),
                    data,
                    &settings,
                    rating_set,
                    limit,
                    pixiv_public,
                    pixiv_premium,
                    danbooru_has_auth,
                )
                .await;
        }

        if mode == "related" {
            let related_remote = field(data, "relatedRemote").trim();
            ensure!(!related_remote.is_empty(), "缺少目标作品编号");
            return self
                .source_related(
                    s,
                    related_remote,
                    data,
                    start_page,
                    field(data, "cursor"),
                    &settings,
                    rating_set,
                    limit,
                    pixiv_public,
                    danbooru_has_auth,
                )
                .await;
        }

        if mode == "follow" {
            if s != "pixiv" || pixiv_public {
                return Ok(json!({"items":[],"more":false,"unsupported":true}));
            }
            let cursor = field(data, "cursor");
            let url = if let Some(next_url) = self.resolve_cursor(cursor) {
                next_url
            } else {
                let mut u = Url::parse("https://app-api.pixiv.net/v2/illust/follow")?;
                u.query_pairs_mut().extend_pairs([
                    ("restrict", "all"),
                    ("filter", "for_android"),
                    ("offset", &((start_page - 1) * 30).to_string()),
                ]);
                u
            };
            let bytes = self.fetch("pixiv", url, true, 12 << 20, None).await?;
            let result: Value = serde_json::from_slice(&bytes).context("Pixiv 关注列表格式无效")?;
            let list = result["illusts"].as_array().map(Vec::as_slice).unwrap_or(&[]);
            let items: Vec<Value> = list
                .iter()
                .filter_map(|v| self.convert("pixiv", v))
                .collect();
            let next_cursor = self.cursor_handle(field(&result, "next_url"));
            return Ok(json!({
                "items": items,
                "more": !next_cursor.is_null(),
                "public": false,
                "nextPage": start_page + 1,
                "nextCursor": next_cursor,
            }));
        }

        if s == "safebooru" && (mode == "rank" || !rating_set.general) {
            return Ok(json!({"items":[],"more":false,"unsupported":true}));
        }
        if s == "pixiv"
            && pixiv_public
            && (!query.is_empty() || mode == "latest" || artist > 0 || rating_set.adult_only())
        {
            return Ok(json!({"items":[],"more":false,"unsupported":true}));
        }
        if !artist_tag.is_empty() && s == "pixiv" && artist <= 0 {
            return Ok(json!({"items":[],"more":false,"unsupported":true}));
        }

        let initial_budget = match s {
            "danbooru" => self.resolve_danbooru_tag_cap(danbooru_has_auth).await,
            "yandere" => 6,
            "safebooru" => 16,
            _ => 32,
        };

        // For Danbooru searches with 1+ tags: fetch exact post counts & resolve active aliases
        // (batched, session-cached) so 3+ tag queries always pick the mathematically rarest 2 tags!
        let danbooru_counts = if s == "danbooru" && !terms.is_empty() && mode != "rank" {
            self.resolve_danbooru_counts_and_aliases(&mut terms).await
        } else {
            HashMap::new()
        };

        match self
            .source_feed_scanned(
                s,
                mode,
                sort,
                period,
                start_page,
                artist,
                field(data, "cursor"),
                &settings,
                rating_set,
                query,
                &terms,
                limit,
                pixiv_public,
                pixiv_premium,
                initial_budget,
                &danbooru_counts,
            )
            .await
        {
            Ok(val) => Ok(val),
            Err(err)
                if s == "danbooru"
                    && initial_budget > 2
                    && err.to_string().contains("HTTP 422") =>
            {
                self.danbooru_tag_cap.store(2, Ordering::Release);
                self.source_feed_scanned(
                    s,
                    mode,
                    sort,
                    period,
                    start_page,
                    artist,
                    field(data, "cursor"),
                    &settings,
                    rating_set,
                    query,
                    &terms,
                    limit,
                    pixiv_public,
                    pixiv_premium,
                    2,
                    &danbooru_counts,
                )
                .await
            }
            Err(err) => Err(err),
        }
    }

    async fn source_detail(&self, s: &str, id: i64, public: bool) -> Result<Value> {
        let mut args: Vec<(&str, String)> = vec![];
        let base_url = match s {
            "danbooru" => format!("https://danbooru.donmai.us/posts/{id}.json"),
            "yandere" => {
                args.push(("tags", format!("id:{id}")));
                "https://yande.re/post.json".into()
            }
            "safebooru" => {
                args.push(("id", id.to_string()));
                "https://safebooru.org/index.php?page=dapi&s=post&q=index&json=1".into()
            }
            _ => {
                if public {
                    format!("https://www.pixiv.net/ajax/illust/{id}/pages")
                } else {
                    args.push(("illust_id", id.to_string()));
                    "https://app-api.pixiv.net/v1/illust/detail".into()
                }
            }
        };
        let mut url = Url::parse(&base_url)?;
        if !args.is_empty() {
            url.query_pairs_mut().extend_pairs(args);
        }
        let bytes = self.fetch(s, url, true, 12 << 20, None).await?;
        if s == "safebooru" && bytes.is_empty() {
            bail!("作品不存在");
        }
        let result: Value = serde_json::from_slice(&bytes).context("图源没有返回 JSON 数据")?;
        if public && s == "pixiv" {
            let rows = result["body"].as_array().context("Pixiv 作品需要登录")?;
            let meta = rows
                .iter()
                .map(|p| {
                    json!({
                        "image_urls": {
                            "small": p["urls"]["small"],
                            "large": p["urls"]["regular"],
                            "original": p["urls"]["original"]
                        },
                        "width": p["width"],
                        "height": p["height"]
                    })
                })
                .collect::<Vec<_>>();
            ensure!(!rows.is_empty(), "作品已下架");
            let row = json!({
                "id": id,
                "meta_pages": meta,
                "page_count": rows.len(),
                "url": rows[0]["urls"]["small"],
                "tags": []
            });
            return self.convert(s, &row).context("作品已过滤");
        }
        let list: &[Value] = if let Some(arr) = result.as_array() {
            arr.as_slice()
        } else {
            std::slice::from_ref(if s == "pixiv" {
                &result["illust"]
            } else {
                &result
            })
        };
        self.convert(s, list.first().context("作品不存在")?)
            .filter(|v| number(&v["remote"]) == id)
            .context("该作品不可用或被过滤")
    }

    /// Unified 4-site multi-branch planner, round-robin paginator, strict tri-state verifier,
    /// incomplete-tag detail hydrator, and missing-tag completion coordinator (§5.1–§5.3).
    #[allow(clippy::too_many_arguments)]
    async fn source_feed_unified(
        self: &Arc<Self>,
        s: &str,
        mode: &str,
        sort: &str,
        start_page: i64,
        initial_cursor: &str,
        data: &Value,
        settings: &Settings,
        rating_set: config::RatingSet,
        limit: i64,
        pixiv_public: bool,
        pixiv_premium: bool,
        danbooru_has_auth: bool,
    ) -> Result<Value> {
        let site_id = catalog::SiteId::parse(s).context("无效图源")?;
        let mut expr = filter::QueryExpr::from_request_value(data, &self.catalog);
        // Inject global exclusions (structured rules + legacy strings) so planner and verifier share one truth!
        for rule in &settings.excluded_tag_rules {
            if !expr.global_excluded.iter().any(|x| {
                x.cid == rule.cid
                    && x.raw == rule.raw
                    && x.site_scope == rule.site_scope
                    && x.include_hyponyms == rule.include_hyponyms
            }) {
                expr.global_excluded.push(rule.clone());
            }
        }
        for legacy_ex in &settings.excluded_tags {
            let trimmed = legacy_ex.trim();
            if trimmed.is_empty() {
                continue;
            }
            if !expr.global_excluded.iter().any(|x| x.raw.eq_ignore_ascii_case(trimmed)) {
                expr.global_excluded.push(filter::GlobalExclusionRule {
                    cid: String::new(),
                    raw: trimmed.to_owned(),
                    name: trimmed.to_owned(),
                    site_scope: None,
                    include_hyponyms: false,
                });
            }
        }

        let cq = expr.canonicalize(&self.catalog);
        let catalog_rev = cq.catalog_revision;

        // Explicit site restrictions (§5.3)
        let restricted_reason = if s == "safebooru" && !rating_set.general {
            Some("仅提供全年龄作品，当前分级已排除全年龄".to_owned())
        } else if s == "pixiv" && pixiv_public && rating_set.adult_only() {
            Some("当前分级的标签搜索需要登录 Pixiv".to_owned())
        } else if s == "pixiv" && pixiv_public && cq.required_groups.is_empty() && !cq.free_terms.is_empty() {
            Some("自由词检索需要登录 Pixiv".to_owned())
        } else {
            None
        };

        let mut server_budget = match s {
            "danbooru" => 2,
            "yandere" => 6,
            "safebooru" => 16,
            // Pixiv supports multi-word exact tag AND queries; keep 2-tag budget per branch (exact tags)
            "pixiv" => if pixiv_public { 1 } else { 2 },
            _ => 2,
        };

        let mut plan = cq.plan_for_site(&self.catalog, site_id, server_budget, restricted_reason);
        if s == "danbooru" && danbooru_has_auth && !plan.branches.is_empty()
            && self.cool_remaining_secs(s).is_none()
        {
            server_budget = self.resolve_danbooru_tag_cap(true).await;
            if server_budget > 2 {
                plan = cq.plan_for_site(&self.catalog, site_id, server_budget, None);
            }
        }

        // Schedule non-blocking Stage 3 completion for any missing positive or exclusion mappings!
        if !plan.missing_cids.is_empty() {
            self.schedule_missing_completions(&plan.missing_cids, site_id, "user_query");
        }
        if !plan.missing_exclusion_cids.is_empty() {
            self.schedule_missing_completions(&plan.missing_exclusion_cids, site_id, "exclusion_gap");
        }

        match plan.status {
            filter::SitePlanStatus::Conflict => {
                return Ok(json!({
                    "items": [],
                    "more": false,
                    "public": pixiv_public,
                    "nextPage": start_page,
                    "nextCursor": Value::Null,
                    "siteStatus": "conflict",
                    "siteReason": plan.reason,
                    "conflicts": cq.conflicts,
                    "missingCids": [],
                    "executedBranches": [],
                    "incompletePending": 0,
                    "catalogRevision": catalog_rev,
                    "exprFingerprint": cq.fingerprint,
                    "nextRetryAt": Value::Null,
                    "serverTagLimit": server_budget,
                }));
            }
            filter::SitePlanStatus::Restricted => {
                return Ok(json!({
                    "items": [],
                    "more": false,
                    "unsupported": true,
                    "public": pixiv_public,
                    "nextPage": start_page,
                    "nextCursor": Value::Null,
                    "siteStatus": "restricted",
                    "siteReason": plan.reason,
                    "missingCids": [],
                    "executedBranches": [],
                    "incompletePending": 0,
                    "catalogRevision": catalog_rev,
                    "exprFingerprint": cq.fingerprint,
                    "nextRetryAt": Value::Null,
                    "serverTagLimit": server_budget,
                }));
            }
            filter::SitePlanStatus::MissingMapping => {
                return Ok(json!({
                    "items": [],
                    "more": false,
                    "public": pixiv_public,
                    "nextPage": start_page,
                    "nextCursor": Value::Null,
                    "siteStatus": "missing_mapping",
                    "matchedGroups": 0,
                    "totalGroups": cq.required_groups.len(),
                    "siteReason": plan.reason,
                    "missingCids": plan.missing_cids,
                    "executedBranches": [],
                    "incompletePending": 0,
                    "catalogRevision": catalog_rev,
                    "exprFingerprint": cq.fingerprint,
                    "nextRetryAt": Value::Null,
                    "serverTagLimit": server_budget,
                }));
            }
            filter::SitePlanStatus::Executable | filter::SitePlanStatus::PartialOrCoverage => {}
        }

        // Only a missing *mapping* can relax a group. Token limits never relax a
        // mapped requirement, even when verification has to wait for full details.
        let total_groups = cq.required_groups.len();
        let mut site_query = cq.clone();
        site_query.required_groups = plan.matched_groups.iter()
            .map(|&i| cq.required_groups[i].clone()).collect();

        // Check site cooling BEFORE dispatching requests so normal sites continue undisturbed (§5.3).
        let now_unix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs() as i64);
        if let Some(cool_secs) = self.cool_remaining_secs(s) {
            return Ok(json!({
                "items": [],
                "more": true,
                "public": pixiv_public,
                "nextPage": start_page,
                "nextCursor": if initial_cursor.is_empty() { Value::Null } else { json!(initial_cursor) },
                "siteStatus": "cooling",
                "siteReason": "请求暂时受限",
                "matchedGroups": plan.matched_groups.len(),
                "totalGroups": total_groups,
                "coverageReason": plan.reason,
                "missingCids": plan.missing_cids,
                "executedBranches": [],
                "incompletePending": 0,
                "catalogRevision": catalog_rev,
                "exprFingerprint": cq.fingerprint,
                "nextRetryAt": now_unix + cool_secs as i64 + 1,
                "serverTagLimit": server_budget,
            }));
        }

        // Plan fingerprint depends on query semantics + this site's actual executable branch tokens,
        // so unrelated passive tag discovery on other works never resets an active page cursor,
        // while newly verified mappings for THIS query cleanly replan from page 1!
        let plan_sig = plan.signature(&cq.fingerprint, sort);

        // Restore or initialize per-site multi-branch pagination state
        let mut state = self
            .load_query_session(initial_cursor)
            .filter(|st| st.site == site_id && st.expr_fingerprint == plan_sig)
            .unwrap_or_else(|| filter::SitePaginationState::from_plan(&plan, &plan_sig, catalog_rev));
        state.status = "active".into();
        state.reason.clear();
        state.next_retry_at = None;

        let site_max_limit: i64 = match s {
            "danbooru" => 200,
            "yandere" | "safebooru" => 100,
            _ => limit,
        };
        let needs_heavy_scan = plan.branches.iter().any(|b| b.needs_client_filter)
            || !rating_set.general
            || !rating_set.r18
            || !rating_set.r18g
            || matches!(settings.ai.as_str(), "only" | "exclude");
        let upstream_limit: i64 = if s == "pixiv" {
            limit
        } else if needs_heavy_scan {
            site_max_limit
        } else {
            limit.min(site_max_limit)
        };

        let target_items: usize = (limit as usize).clamp(16, 40);
        let max_branch_steps: usize = state.branches.len().clamp(3, 6).max(if needs_heavy_scan { 4 } else { 2 });
        let scan_budget = Duration::from_secs(if start_page <= 1 { 6 } else { 8 });
        let started_at = Instant::now();

        let mut collected: Vec<Value> = Vec::new();
        let mut executed_branches: Vec<String> = Vec::new();
        let mut scanned_pages: usize = 0;
        let mut cooling_retry_at: Option<i64> = None;
        let mut downgraded_danbooru = false;

        let pixiv_min_bookmarks = if s == "pixiv" && !pixiv_public && pixiv_premium {
            i64::from(settings.pixiv_min_bookmarks)
        } else {
            0
        };
        let pixiv_duration = if s == "pixiv" && !pixiv_public && pixiv_premium {
            config::normalize_pixiv_search_duration(&settings.pixiv_search_duration)
        } else {
            ""
        };
        let has_resolved_concepts = cq
            .required_groups
            .iter()
            .any(|g| g.iter().any(|rc| rc.primary_cid.is_some()));

        // Helper: hydrate pending incomplete-tag works up to per-page detail budget (§5.2 #3).
        const DETAIL_BUDGET_PER_PAGE: usize = 4;
        let mut detail_used = 0usize;
        while detail_used < DETAIL_BUDGET_PER_PAGE
            && collected.len() < target_items
            && let Some(pending_remote) = state.pending_detail_ids.pop_front()
        {
            if state.seen_remotes.contains(&pending_remote) {
                continue;
            }
            detail_used += 1;
            let Ok(pid) = pending_remote.parse::<i64>() else {
                continue;
            };
            match self.source_detail(s, pid, pixiv_public).await {
                Ok(work) => {
                    let raw_tags = extract_work_raw_tags(&work);
                    let tags_complete = work["tagsComplete"] == true;
                    match site_query.verify_work(&self.catalog, site_id, &raw_tags, tags_complete) {
                        filter::MatchVerdict::Satisfied => {
                            if pixiv_min_bookmarks <= 0 || number(&work["popularity"]) >= pixiv_min_bookmarks {
                                if state.seen_remotes.insert(pending_remote) {
                                    collected.push(work);
                                }
                            } else {
                                state.seen_remotes.insert(pending_remote);
                            }
                        }
                        filter::MatchVerdict::Violated(_) => {
                            state.seen_remotes.insert(pending_remote);
                        }
                        filter::MatchVerdict::InsufficientInfo(_) => {
                            // Still incomplete after detail fetch — do NOT emit unverified work!
                            state.seen_remotes.insert(pending_remote);
                        }
                    }
                }
                Err(err) => {
                    let msg = format!("{err:#}");
                    if msg.contains("冷却") || msg.contains("429") || msg.contains("超时") {
                        state.pending_detail_ids.push_front(pending_remote);
                        break;
                    }
                }
            }
        }

        // Round-robin branch execution loop
        while collected.len() < target_items
            && scanned_pages < max_branch_steps
            && started_at.elapsed() < scan_budget
        {
            let Some(b_idx) = state.pick_next_branch() else {
                break;
            };
            scanned_pages += 1;
            let branch_snapshot = state.branches[b_idx].clone();
            if !executed_branches.contains(&branch_snapshot.branch_id) {
                executed_branches.push(branch_snapshot.branch_id.clone());
            }

            let mut search_tokens = branch_snapshot.server_tokens.clone();
            let has_rating_term = search_tokens
                .iter()
                .any(|t| t.contains("rating:") || t.contains("r-18") || t.contains("r18"));
            let has_order_term = search_tokens
                .iter()
                .any(|t| t.starts_with("order:") || t.starts_with("sort:"));
            let mut args: Vec<(&str, String)> = Vec::new();
            let mut explicit_url: Option<Url> = None;
            let mut danbooru_cursor_eligible = false;
            let mut pixiv_popular_preview = false;
            let mut pixiv_public_ajax = false;

            let url_base: String = match s {
                "danbooru" => {
                    if !has_order_term {
                        if sort == "popular" && search_tokens.len() < server_budget {
                            search_tokens.push("order:score".into());
                        } else if sort == "random" && search_tokens.len() < server_budget {
                            search_tokens.push("order:random".into());
                        }
                    }
                    if !has_rating_term && search_tokens.len() < server_budget {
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
                    let search = search_tokens.join(" ");
                    danbooru_cursor_eligible = !search.contains("order:");
                    args.push(("tags", search));
                    "https://danbooru.donmai.us/posts.json".into()
                }
                "yandere" => {
                    if !has_order_term && search_tokens.len() < server_budget {
                        if sort == "popular" {
                            search_tokens.push("order:score".into());
                        } else if sort == "random" {
                            search_tokens.push("order:random".into());
                        }
                    }
                    if !has_rating_term && search_tokens.len() < server_budget {
                        if rating_set.only_gore() {
                            search_tokens.push("guro".into());
                        } else if rating_set.adult_only() {
                            search_tokens.push("-rating:s".into());
                        } else if !rating_set.allows_adult() {
                            search_tokens.push("rating:s".into());
                        }
                    }
                    if rating_set.excludes_gore() && search_tokens.len() < server_budget {
                        search_tokens.push("-guro".into());
                    }
                    args.push(("tags", search_tokens.join(" ")));
                    "https://yande.re/post.json".into()
                }
                "safebooru" => {
                    if !has_order_term && settings.route != "nosni" && search_tokens.len() < server_budget {
                        if sort == "popular" {
                            search_tokens.push("sort:score:desc".into());
                        } else if sort == "random" {
                            search_tokens.push("sort:random".into());
                        }
                    }
                    if !has_rating_term && !rating_set.allows_adult() && search_tokens.len() < server_budget {
                        search_tokens.push("rating:safe".into());
                    }
                    args.push(("tags", search_tokens.join(" ")));
                    args.push(("pid", (branch_snapshot.page - 1).max(0).to_string()));
                    "https://safebooru.org/index.php?page=dapi&s=post&q=index&json=1".into()
                }
                _ => {
                    // Pixiv unified search branch
                    let mut pix_tokens = search_tokens.clone();
                    let joined_low = pix_tokens.join(" ").to_lowercase();
                    if rating_set.only_gore() && !joined_low.contains("r-18g") && !joined_low.contains("r18g") {
                        pix_tokens.push("R-18G".into());
                    } else if rating_set.adult_only() && !joined_low.contains("r-18") && !joined_low.contains("r18") {
                        pix_tokens.push("R-18".into());
                    }
                    let word = pix_tokens.join(" ");
                    if pixiv_public {
                        pixiv_public_ajax = true;
                        let mut u = Url::parse("https://www.pixiv.net/ajax/search/artworks/")?;
                        {
                            let mut segs = u.path_segments_mut().map_err(|_| anyhow!("无效 URL"))?;
                            segs.pop_if_empty().push(&word);
                        }
                        u.query_pairs_mut().extend_pairs([
                            ("word", word.as_str()),
                            ("order", "date_d"),
                            ("mode", "safe"),
                            ("p", &branch_snapshot.page.to_string()),
                            ("s_mode", "s_tag_full"),
                            ("type", "all"),
                        ]);
                        explicit_url = Some(u);
                        String::new()
                    } else if let Some(next_url) = self.resolve_cursor(&branch_snapshot.upstream_cursor) {
                        explicit_url = Some(next_url);
                        String::new()
                    } else {
                        let search_target = if has_resolved_concepts {
                            "exact_match_for_tags"
                        } else {
                            "partial_match_for_tags"
                        };
                        let offset = ((branch_snapshot.page - 1).max(0)) * 30;
                        args.push(("filter", "for_android".into()));
                        if sort == "popular" && pixiv_premium {
                            let pop_sort = config::normalize_pixiv_popular_order(&settings.pixiv_popular_order);
                            args.extend([
                                ("offset", offset.to_string()),
                                ("word", word),
                                ("search_target", search_target.into()),
                                ("sort", pop_sort.into()),
                            ]);
                            if pixiv_min_bookmarks > 0 {
                                args.push(("bookmark_num_min", pixiv_min_bookmarks.to_string()));
                            }
                            if !pixiv_duration.is_empty() {
                                args.push(("duration", pixiv_duration.into()));
                            }
                            if settings.ai == "exclude" {
                                args.push(("search_ai_type", "1".into()));
                            }
                            "https://app-api.pixiv.net/v1/search/illust".into()
                        } else if sort == "popular" && branch_snapshot.page == 1 && !pixiv_premium {
                            // Popular preview on page 1 -> page 2 starts cleanly at regular search offset=0!
                            pixiv_popular_preview = true;
                            args.extend([
                                ("word", word),
                                ("search_target", search_target.into()),
                            ]);
                            if settings.ai == "exclude" {
                                args.push(("search_ai_type", "1".into()));
                            }
                            "https://app-api.pixiv.net/v1/search/popular-preview/illust".into()
                        } else {
                            let adj_offset = if sort == "popular" && !pixiv_premium && branch_snapshot.page >= 2 {
                                ((branch_snapshot.page - 2).max(0)) * 30
                            } else {
                                offset
                            };
                            args.extend([
                                ("offset", adj_offset.to_string()),
                                ("word", word),
                                ("search_target", search_target.into()),
                                ("sort", "date_desc".into()),
                            ]);
                            if pixiv_premium {
                                if pixiv_min_bookmarks > 0 {
                                    args.push(("bookmark_num_min", pixiv_min_bookmarks.to_string()));
                                }
                                if !pixiv_duration.is_empty() {
                                    args.push(("duration", pixiv_duration.into()));
                                }
                            }
                            if settings.ai == "exclude" {
                                args.push(("search_ai_type", "1".into()));
                            }
                            "https://app-api.pixiv.net/v1/search/illust".into()
                        }
                    }
                }
            };

            if s != "pixiv" {
                args.push(("limit", upstream_limit.to_string()));
                if s != "safebooru" {
                    if danbooru_cursor_eligible && is_danbooru_before_cursor(&branch_snapshot.upstream_cursor) {
                        args.push(("page", branch_snapshot.upstream_cursor.clone()));
                    } else {
                        args.push(("page", branch_snapshot.page.to_string()));
                    }
                }
            }

            let url = if let Some(u) = explicit_url {
                u
            } else {
                let mut u = Url::parse(&url_base)?;
                u.query_pairs_mut().extend_pairs(args);
                u
            };

            let bytes = match self.fetch(s, url, true, 12 << 20, None).await {
                Ok(b) => b,
                Err(err)
                    if s == "danbooru"
                        && server_budget > 2
                        && !downgraded_danbooru
                        && err.to_string().contains("HTTP 422") =>
                {
                    // Account tag cap downgraded: store cap=2, replan from safe state without losing candidates!
                    downgraded_danbooru = true;
                    server_budget = 2;
                    self.danbooru_tag_cap.store(2, Ordering::Release);
                    plan = cq.plan_for_site(&self.catalog, site_id, 2, None);
                    state = filter::SitePaginationState::from_plan(
                        &plan, &plan.signature(&cq.fingerprint, sort), catalog_rev,
                    );
                    scanned_pages = scanned_pages.saturating_sub(1);
                    continue;
                }
                Err(err) => {
                    let msg = format!("{err:#}");
                    if let Some(cool_secs) = self.cool_remaining_secs(s) {
                        state.status = "cooling".into();
                        state.reason = if msg.contains("429") {
                            "请求过于频繁（HTTP 429）".into()
                        } else if msg.contains("冷却") {
                            "请求暂时受限".into()
                        } else {
                            format!("请求暂时失败（{msg}）")
                        };
                        cooling_retry_at = Some(OffsetDateTime::now_utc().unix_timestamp() + cool_secs as i64 + 1);
                        state.next_retry_at = cooling_retry_at;
                        break;
                    }
                    if msg.contains("冷却") || msg.contains("HTTP 429") || msg.contains("HTTP 503") {
                        state.status = "cooling".into();
                        state.reason = "请求暂时受限".into();
                        cooling_retry_at = Some(OffsetDateTime::now_utc().unix_timestamp() + 8);
                        state.next_retry_at = cooling_retry_at;
                        break;
                    }
                    if !collected.is_empty() {
                        break;
                    }
                    return Err(err);
                }
            };

            if s == "safebooru" && bytes.is_empty() {
                state.branches[b_idx].exhausted = true;
                continue;
            }

            let result: Value = serde_json::from_slice(&bytes).context("图源没有返回 JSON 数据")?;
            let list: &[Value] = if pixiv_public_ajax {
                result["body"]["illustManga"]["data"]
                    .as_array()
                    .map(Vec::as_slice)
                    .context("Pixiv 未返回有效的搜索列表，请检查登录状态或网络")?
            } else {
                result
                    .as_array()
                    .or_else(|| result["illusts"].as_array())
                    .or_else(|| result["contents"].as_array())
                    .or_else(|| result["post"].as_array())
                    .context("站点返回了未知列表格式")?
                    .as_slice()
            };

            // Duplicate-cursor loop guard (§5.3)
            let page_ids: Vec<String> = list
                .iter()
                .map(|row| number(&row["id"]).max(number(&row["illust_id"])))
                .filter(|&id| id > 0)
                .map(|id| id.to_string())
                .collect();
            if state.note_page_signature(b_idx, &page_ids) {
                // Only the repeating branch is exhausted. Other aliases can still have pages.
                continue;
            }

            let branch_has_more = if s == "pixiv" {
                if pixiv_public_ajax {
                    let total_pix = number(&result["body"]["illustManga"]["total"]);
                    !list.is_empty() && (total_pix <= 0 || branch_snapshot.page * 60 < total_pix)
                } else if pixiv_popular_preview {
                    true // Even an empty preview must fall through to normal search at offset zero.
                } else {
                    !field(&result, "next_url").is_empty()
                }
            } else {
                // A short response can be a capped or filtered page. Confirm the end
                // with an empty response, keeping the duplicate-cursor guard above.
                booru_has_more(list.len())
            };

            let next_branch_cursor = if s == "pixiv" && !pixiv_public_ajax {
                if pixiv_popular_preview {
                    String::new()
                } else {
                    self.cursor_handle(field(&result, "next_url"))
                        .as_str()
                        .unwrap_or("")
                        .to_owned()
                }
            } else if danbooru_cursor_eligible && branch_has_more {
                list.iter()
                    .map(|row| number(&row["id"]))
                    .filter(|&id| id > 0)
                    .min()
                    .map(|min_id| format!("b{min_id}"))
                    .unwrap_or_default()
            } else {
                String::new()
            };

            // Strict tri-state verification on EVERY returned candidate (§5.2)
            for raw_item in list {
                let mut rejected = None;
                let Some(work) = self.convert_inner(s, raw_item, true, &mut rejected) else {
                    state.filtered_by.insert(rejected.unwrap_or("作品数据不完整").into());
                    continue;
                };
                if pixiv_min_bookmarks > 0 && number(&work["popularity"]) < pixiv_min_bookmarks {
                    state.filtered_by.insert("最低收藏数".into());
                    continue;
                }
                let remote_key = field(&work, "remote").to_owned();
                if remote_key.is_empty() || state.seen_remotes.contains(&remote_key) {
                    continue;
                }
                let raw_tags = extract_work_raw_tags(&work);
                let tags_complete = work["tagsComplete"] == true;
                match site_query.verify_work(&self.catalog, site_id, &raw_tags, tags_complete) {
                    filter::MatchVerdict::Satisfied => {
                        if state.seen_remotes.insert(remote_key) {
                            collected.push(work);
                        }
                    }
                    filter::MatchVerdict::Violated(reason) => {
                        state.filtered_by.insert(if reason.starts_with("命中排除") {
                            "排除标签".into()
                        } else { "标签组合".into() });
                    }
                    filter::MatchVerdict::InsufficientInfo(_) => {
                        if !state.pending_detail_ids.contains(&remote_key)
                            && state.pending_detail_ids.len() < 120
                        {
                            state.pending_detail_ids.push_back(remote_key);
                        }
                    }
                }
            }

            // Advance branch cursor
            if let Some(b) = state.branches.get_mut(b_idx) {
                b.page += 1;
                b.upstream_cursor = next_branch_cursor;
                if !branch_has_more {
                    b.exhausted = true;
                }
            }

            // Opportunistically hydrate newly discovered incomplete-tag works if we still have detail budget
            while detail_used < DETAIL_BUDGET_PER_PAGE
                && collected.len() < target_items
                && let Some(pending_remote) = state.pending_detail_ids.pop_front()
            {
                if state.seen_remotes.contains(&pending_remote) {
                    continue;
                }
                detail_used += 1;
                let Ok(pid) = pending_remote.parse::<i64>() else {
                    continue;
                };
                match self.source_detail(s, pid, pixiv_public).await {
                    Ok(work) => {
                        let raw_tags = extract_work_raw_tags(&work);
                        let tags_complete = work["tagsComplete"] == true;
                        match site_query.verify_work(&self.catalog, site_id, &raw_tags, tags_complete) {
                            filter::MatchVerdict::Satisfied => {
                                if state.seen_remotes.insert(pending_remote)
                                    && number(&work["popularity"]) >= pixiv_min_bookmarks {
                                    collected.push(work);
                                }
                            }
                            filter::MatchVerdict::Violated(_)
                            | filter::MatchVerdict::InsufficientInfo(_) => {
                                state.seen_remotes.insert(pending_remote);
                            }
                        }
                    }
                    Err(err) => {
                        let msg = format!("{err:#}");
                        if msg.contains("冷却") || msg.contains("429") || msg.contains("超时") {
                            state.pending_detail_ids.push_front(pending_remote);
                            break;
                        }
                    }
                }
            }
        }

        if sort == "popular" && collected.len() > 1 && state.branches.len() > 1 {
            collected.sort_by_key(|w| std::cmp::Reverse(number(&w["popularity"])));
        }

        let has_remaining = state.has_remaining_work();
        if has_remaining && cooling_retry_at.is_none()
            && let Some(secs) = self.cool_remaining_secs(s)
        {
            cooling_retry_at = Some(OffsetDateTime::now_utc().unix_timestamp() + secs as i64 + 1);
            state.reason = "请求暂时受限".into();
        }
        let site_status = if state.status == "duplicate_cursor_paused" && !has_remaining {
            "duplicate_cursor_paused".to_owned()
        } else if cooling_retry_at.is_some() {
            "cooling".to_owned()
        } else if !has_remaining {
            state.status = "exhausted".into();
            "exhausted".to_owned()
        } else if collected.is_empty() {
            state.status = "paused_budget".into();
            "paused_budget".to_owned()
        } else {
            state.status = "active".into();
            "active".to_owned()
        };
        let site_reason = if matches!(site_status.as_str(), "cooling" | "duplicate_cursor_paused") {
            state.reason.clone()
        } else {
            String::new()
        };
        let filtered_by: Vec<_> = state.filtered_by.iter().cloned().collect();
        let incomplete_pending = state.pending_detail_ids.len();
        let more = has_remaining && site_status != "duplicate_cursor_paused";
        let next_cursor_val = if more || cooling_retry_at.is_some() {
            Value::String(self.store_query_session(state))
        } else {
            Value::Null
        };

        let _ = mode;
        Ok(json!({
            "items": collected,
            "more": more,
            "public": pixiv_public,
            "nextPage": start_page + 1,
            "nextCursor": next_cursor_val,
            "scannedPages": scanned_pages,
            "siteStatus": site_status,
            "filteredBy": filtered_by,
            "siteReason": site_reason,
            "matchedGroups": plan.matched_groups.len(),
            "totalGroups": total_groups,
            "coverageReason": plan.reason,
            "missingCids": plan.missing_cids,
            "executedBranches": executed_branches,
            "incompletePending": incomplete_pending,
            "catalogRevision": catalog_rev,
            "exprFingerprint": cq.fingerprint,
            "nextRetryAt": cooling_retry_at,
            "serverTagLimit": server_budget,
        }))
    }

    #[allow(clippy::too_many_arguments)]
    async fn source_feed_scanned(
        &self,
        s: &str,
        mode: &str,
        sort: &str,
        period: &str,
        start_page: i64,
        artist: i64,
        initial_cursor: &str,
        settings: &Settings,
        rating_set: config::RatingSet,
        query: &str,
        terms: &[ParsedTerm],
        limit: i64,
        public: bool,
        pixiv_premium: bool,
        server_budget: usize,
        danbooru_counts: &HashMap<String, i64>,
    ) -> Result<Value> {
        // Reserve 1 server slot for sort metatag on Yande.re / Safebooru (or Danbooru when
        // user doesn't already fill all slots with positive tags).
        let wants_server_sort = matches!(sort, "popular" | "random") && mode != "rank";
        let tag_select_budget = if s == "pixiv" {
            0
        } else if wants_server_sort && server_budget > 2 && terms.len() >= server_budget {
            server_budget - 1
        } else {
            server_budget
        };
        let (booru_tokens, sent_indices) = if s == "pixiv" {
            (Vec::new(), HashSet::new())
        } else {
            select_booru_server_terms_with_counts(terms, tag_select_budget, danbooru_counts)
        };
        let has_overflow_terms = s != "pixiv" && sent_indices.len() < terms.len();
        let has_pixiv_negatives = s == "pixiv" && terms.iter().any(|t| t.neg);
        let pixiv_min_bookmarks = if s == "pixiv" && !public && pixiv_premium && !query.is_empty() && artist <= 0 {
            i64::from(settings.pixiv_min_bookmarks)
        } else {
            0
        };
        let pixiv_duration = if s == "pixiv" && !public && pixiv_premium && !query.is_empty() && artist <= 0 {
            config::normalize_pixiv_search_duration(&settings.pixiv_search_duration)
        } else {
            ""
        };
        let has_content_filters = !rating_set.general
            || !rating_set.r18
            || !rating_set.r18g
            || !settings.ai.is_empty()
            || !settings.excluded_tags.is_empty()
            || pixiv_min_bookmarks > 0;
        let heavy_client_filter = has_overflow_terms || has_pixiv_negatives || has_content_filters;

        // Respect each Booru's true API limit cap (Danbooru: 200, Yande.re & Safebooru: 100)
        // so booru_has_more never falsely terminates on page 1 when Yande.re/Safebooru return <= 100.
        let site_max_limit: i64 = match s {
            "danbooru" => 200,
            "yandere" | "safebooru" => 100,
            _ => limit,
        };
        let upstream_limit: i64 = if s == "pixiv" {
            limit
        } else if has_overflow_terms {
            site_max_limit
        } else if heavy_client_filter && !terms.is_empty() {
            site_max_limit.min(100)
        } else {
            limit.min(site_max_limit)
        };

        let is_single_page_rank = (s == "danbooru" && mode == "rank")
            || (s == "yandere" && query.is_empty() && mode == "rank");
        let max_scan_pages: usize = if is_single_page_rank {
            1
        } else if has_overflow_terms {
            if start_page <= 1 { 4 } else { 8 }
        } else if heavy_client_filter {
            if start_page <= 1 { 3 } else { 5 }
        } else {
            1
        };
        let target_items: usize = if has_overflow_terms {
            (limit as usize).clamp(18, 32)
        } else if heavy_client_filter {
            (limit as usize / 2).max(16)
        } else {
            limit as usize
        };
        let scan_budget = Duration::from_secs(if has_overflow_terms {
            if start_page <= 1 { 4 } else { 8 }
        } else if start_page <= 1 {
            4
        } else {
            6
        });
        let started_at = Instant::now();

        let mut cur_page = start_page;
        let mut cur_cursor = initial_cursor.to_owned();
        let mut collected: Vec<Value> = Vec::new();
        let mut seen_remotes: HashSet<String> = HashSet::new();
        let mut has_more: bool;
        let mut scanned_pages: usize = 0;
        let mut client_sort_popular = false;
        let mut client_shuffle = false;
        let mut pixiv_fallback_free = false;

        loop {
            scanned_pages += 1;
            let mut search_tokens = booru_tokens.clone();
            let has_rating_term = search_tokens
                .iter()
                .any(|t| t.contains("rating:") || t.contains("r-18") || t.contains("r18"));
            let has_order_term = search_tokens
                .iter()
                .any(|t| t.starts_with("order:") || t.starts_with("sort:"));
            let mut args: Vec<(&str, String)> = vec![];
            let mut can_page = true;
            let mut explicit_url: Option<Url> = None;
            let mut blend_pixiv_r18_rank: Option<&'static str> = None;
            let mut danbooru_cursor_eligible = false;
            let mut pixiv_popular_preview = false;
            let mut pixiv_used_premium_search = false;

            let url_base: String = match s {
                "danbooru" => {
                    if mode == "rank" {
                        args.push(("scale", period.into()));
                        "https://danbooru.donmai.us/explore/posts/popular.json".into()
                    } else {
                        if !has_order_term {
                            if sort == "popular" {
                                if search_tokens.len() < server_budget {
                                    search_tokens.push("order:score".into());
                                } else {
                                    client_sort_popular = true;
                                }
                            } else if sort == "random" {
                                if search_tokens.len() < server_budget {
                                    search_tokens.push("order:random".into());
                                } else {
                                    client_shuffle = true;
                                }
                            } else if mode == "discover" && query.is_empty() && search_tokens.len() < server_budget {
                                search_tokens.push("order:rank".into());
                            }
                        }
                        if !has_rating_term && search_tokens.len() < server_budget {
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
                        let search = search_tokens.join(" ");
                        danbooru_cursor_eligible = !search.contains("order:");
                        args.push(("tags", search));
                        "https://danbooru.donmai.us/posts.json".into()
                    }
                }
                "yandere" => {
                    if !has_order_term && !(query.is_empty() && mode == "rank") {
                        if sort == "popular" && search_tokens.len() < server_budget {
                            search_tokens.push("order:score".into());
                        } else if sort == "random" && search_tokens.len() < server_budget {
                            search_tokens.push("order:random".into());
                        }
                    }
                    if !has_rating_term && !(query.is_empty() && mode == "rank") {
                        if search_tokens.len() < server_budget {
                            if rating_set.only_gore() {
                                search_tokens.push("guro".into());
                            } else if rating_set.adult_only() {
                                search_tokens.push("-rating:s".into());
                            } else if !rating_set.allows_adult() {
                                search_tokens.push("rating:s".into());
                            }
                        }
                        if rating_set.excludes_gore() && search_tokens.len() < server_budget {
                            search_tokens.push("-guro".into());
                        }
                    }
                    if query.is_empty() && mode == "rank" {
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
                        args.push(("tags", search_tokens.join(" ")));
                        "https://yande.re/post.json".into()
                    }
                }
                "safebooru" => {
                    if !has_order_term && settings.route != "nosni" && search_tokens.len() < server_budget {
                        if sort == "popular" || (query.is_empty() && mode == "discover" && sort.is_empty()) {
                            search_tokens.push("sort:score:desc".into());
                        } else if sort == "random" {
                            search_tokens.push("sort:random".into());
                        }
                    }
                    if !has_rating_term
                        && !rating_set.allows_adult()
                        && search_tokens.len() < server_budget
                    {
                        search_tokens.push("rating:safe".into());
                    }
                    args.push(("tags", search_tokens.join(" ")));
                    args.push(("pid", (cur_page - 1).to_string()));
                    "https://safebooru.org/index.php?page=dapi&s=post&q=index&json=1".into()
                }
                _ => {
                    if public {
                        args.extend([
                            ("mode", format!("{period}ly").replace("dayly", "daily")),
                            ("p", cur_page.to_string()),
                        ]);
                        "https://www.pixiv.net/ranking.php?format=json".into()
                    } else if let Some(next_url) = self.resolve_cursor(&cur_cursor) {
                        explicit_url = Some(next_url);
                        String::new()
                    } else {
                        let offset = if sort == "random" && !query.is_empty() && cur_page == 1 {
                            (rand::random::<u32>() % 6) as i64 * 30
                        } else {
                            (cur_page - 1) * 30
                        };
                        args.push(("offset", offset.to_string()));
                        args.push(("filter", "for_android".into()));
                        let path = if artist > 0 {
                            args.push(("user_id", artist.to_string()));
                            "user/illusts"
                        } else if !query.is_empty() {
                            let use_premium = pixiv_premium && !pixiv_fallback_free;
                            let pixiv_word = build_pixiv_search_word(terms, rating_set, use_premium);
                            if pixiv_word.is_empty() {
                                args.push(("content_type", "illust".into()));
                                if mode == "latest" {
                                    "illust/new"
                                } else {
                                    "illust/recommended"
                                }
                            } else if sort == "popular" && use_premium {
                                // Pixiv Premium: full infinite popularity-sorted search across all pages!
                                pixiv_used_premium_search = true;
                                let pop_sort = config::normalize_pixiv_popular_order(
                                    &settings.pixiv_popular_order,
                                );
                                args.extend([
                                    ("word", pixiv_word),
                                    ("search_target", "partial_match_for_tags".into()),
                                    ("sort", pop_sort.into()),
                                    ("include_translated_tag_results", "true".into()),
                                    ("merge_plain_keyword_results", "true".into()),
                                ]);
                                if pixiv_min_bookmarks > 0 {
                                    args.push(("bookmark_num_min", pixiv_min_bookmarks.to_string()));
                                }
                                if !pixiv_duration.is_empty() {
                                    args.push(("duration", pixiv_duration.into()));
                                }
                                if settings.ai == "exclude" {
                                    args.push(("search_ai_type", "1".into()));
                                }
                                "search/illust"
                            } else if sort == "popular" && cur_page == 1 {
                                // Free-account compatible Pixiv popular search endpoint!
                                // Returns top popular works on page 1; page 2+ continues into date_desc seamlessly.
                                pixiv_popular_preview = true;
                                args.retain(|(k, _)| *k != "offset");
                                args.extend([
                                    ("word", pixiv_word),
                                    ("search_target", "partial_match_for_tags".into()),
                                    ("include_translated_tag_results", "true".into()),
                                    ("merge_plain_keyword_results", "true".into()),
                                ]);
                                if settings.ai == "exclude" {
                                    args.push(("search_ai_type", "1".into()));
                                }
                                "search/popular-preview/illust"
                            } else {
                                if sort == "random" {
                                    client_shuffle = true;
                                }
                                args.extend([
                                    ("word", pixiv_word),
                                    ("search_target", "partial_match_for_tags".into()),
                                    ("sort", "date_desc".into()),
                                    ("include_translated_tag_results", "true".into()),
                                    ("merge_plain_keyword_results", "true".into()),
                                ]);
                                if use_premium {
                                    if pixiv_min_bookmarks > 0 {
                                        pixiv_used_premium_search = true;
                                        args.push(("bookmark_num_min", pixiv_min_bookmarks.to_string()));
                                    }
                                    if !pixiv_duration.is_empty() {
                                        pixiv_used_premium_search = true;
                                        args.push(("duration", pixiv_duration.into()));
                                    }
                                    if terms.iter().any(|t| t.neg && !t.is_meta) {
                                        pixiv_used_premium_search = true;
                                    }
                                }
                                if settings.ai == "exclude" {
                                    args.push(("search_ai_type", "1".into()));
                                }
                                "search/illust"
                            }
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
            };

            if s != "pixiv" {
                args.push(("limit", upstream_limit.to_string()));
                if s != "safebooru" {
                    if danbooru_cursor_eligible && is_danbooru_before_cursor(&cur_cursor) {
                        args.push(("page", cur_cursor.clone()));
                    } else {
                        args.push(("page", cur_page.to_string()));
                    }
                }
            }

            let url = if let Some(u) = explicit_url {
                u
            } else {
                let mut url = Url::parse(&url_base)?;
                url.query_pairs_mut().extend_pairs(args);
                url
            };

            let fetch_res = self.fetch(s, url, true, 12 << 20, None).await;
            let bytes = match fetch_res {
                Ok(b) => b,
                Err(err)
                    if s == "pixiv"
                        && pixiv_used_premium_search
                        && !pixiv_fallback_free
                        && {
                            let msg = format!("{err:#}");
                            msg.contains("HTTP 400") || msg.contains("HTTP 403")
                        } =>
                {
                    pixiv_fallback_free = true;
                    cur_cursor.clear();
                    scanned_pages = scanned_pages.saturating_sub(1);
                    continue;
                }
                Err(_) if !collected.is_empty() => {
                    has_more = true;
                    break;
                }
                Err(err) => return Err(err),
            };

            if s == "safebooru" && bytes.is_empty() {
                has_more = false;
                cur_cursor.clear();
                break;
            }

            let result: Value = serde_json::from_slice(&bytes).context("图源没有返回 JSON 数据")?;
            let mut combined_owned: Vec<Value> = Vec::new();
            let list: &[Value] = if let Some(r18_mode) = blend_pixiv_r18_rank {
                let base = result["illusts"].as_array().map(Vec::as_slice).unwrap_or(&[]);
                let r18_url = Url::parse(&format!(
                    "https://app-api.pixiv.net/v1/illust/ranking?mode={r18_mode}&filter=for_android&offset={}",
                    (cur_page - 1) * 30
                ))?;
                let r18_rows: Vec<Value> =
                    match self.fetch("pixiv", r18_url, true, 12 << 20, None).await {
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

            let page_has_more = can_page
                && if s == "pixiv" {
                    if pixiv_popular_preview {
                        // Allow page 2+ to continue into standard search results after popular preview.
                        true
                    } else if public {
                        !list.is_empty() && result["next"] != false
                    } else {
                        !field(&result, "next_url").is_empty()
                    }
                } else {
                    booru_has_more(list.len())
                };

            let next_cursor_val = if s == "pixiv" && !public {
                if pixiv_popular_preview {
                    Value::Null
                } else {
                    self.cursor_handle(field(&result, "next_url"))
                }
            } else if danbooru_cursor_eligible && page_has_more {
                list.iter()
                    .map(|row| number(&row["id"]))
                    .filter(|&id| id > 0)
                    .min()
                    .map(|min_id| json!(format!("b{min_id}")))
                    .unwrap_or(Value::Null)
            } else {
                Value::Null
            };

            for raw_item in list {
                let Some(work) = self.convert(s, raw_item) else {
                    continue;
                };
                if !work_matches_terms(s, &work, terms, &sent_indices) {
                    continue;
                }
                if pixiv_min_bookmarks > 0 && !pixiv_fallback_free && number(&work["popularity"]) < pixiv_min_bookmarks {
                    continue;
                }
                let remote_key = field(&work, "remote").to_owned();
                if !remote_key.is_empty() && seen_remotes.insert(remote_key) {
                    collected.push(work);
                }
            }

            cur_page += 1;
            cur_cursor = next_cursor_val.as_str().unwrap_or("").to_owned();
            has_more = page_has_more;

            if !has_more
                || collected.len() >= target_items
                || scanned_pages >= max_scan_pages
                || started_at.elapsed() >= scan_budget
            {
                break;
            }
        }

        if client_sort_popular {
            collected.sort_by_key(|w| std::cmp::Reverse(number(&w["popularity"])));
        } else if client_shuffle && collected.len() > 1 {
            use rand::seq::SliceRandom;
            let mut rng = rand::rng();
            collected.shuffle(&mut rng);
        }

        let out_cursor = if cur_cursor.is_empty() {
            Value::Null
        } else {
            Value::String(cur_cursor)
        };
        Ok(json!({
            "items": collected,
            "more": has_more,
            "public": public,
            "nextPage": cur_page,
            "nextCursor": out_cursor,
            "scannedPages": scanned_pages,
            "clientFiltered": has_overflow_terms,
            "serverTagLimit": server_budget,
        }))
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
                let thumb = self.convert(site, &item["illust"]).and_then(|work| {
                    let h = work["thumb"].as_str()?;
                    let u = self.resolve_handle_url(h)?;
                    Some(self.handle_cover(site, &u))
                });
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
                5 => "社团",
                6 if !dan => "元信息",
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

    async fn fetch_danbooru_related_tags(&self, context_tags: &[String]) -> Vec<Value> {
        let seeds: Vec<String> = context_tags
            .iter()
            .filter_map(|raw| {
                let (id, _, _) = translate(raw);
                let term = if id.is_empty() { norm(raw) } else { id }.replace(' ', "_");
                (!term.is_empty() && term.is_ascii() && !term.contains(':')).then_some(term)
            })
            .take(2)
            .collect();
        if seeds.is_empty() {
            return Vec::new();
        }
        let query = seeds.join(" ");
        if let Some(cached) = self.cache.lock().unwrap().danbooru_related.get(&query).cloned() {
            return cached;
        }
        let Ok(mut url) = Url::parse("https://danbooru.donmai.us/related_tag.json?limit=36") else {
            return Vec::new();
        };
        url.query_pairs_mut().append_pair("search[query]", &query);
        let Ok(bytes) = self.fetch("danbooru", url, true, 2 << 20, None).await else {
            return Vec::new();
        };
        let Ok(v) = serde_json::from_slice::<Value>(&bytes) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        if let Some(arr) = v["related_tags"].as_array() {
            for item in arr {
                let tag_obj = &item["tag"];
                let raw_name = field(tag_obj, "name");
                if raw_name.is_empty() {
                    continue;
                }
                let cat = match number(&tag_obj["category"]) {
                    1 => "画师",
                    3 => "作品",
                    4 => "角色",
                    5 => "元数据",
                    _ => "",
                };
                if is_maintenance_meta_tag(cat, raw_name) {
                    continue;
                }
                out.push(json!({
                    "raw": raw_name,
                    "translated": "",
                    "category": cat,
                    "count": number(&tag_obj["post_count"]),
                    "thumb": Value::Null,
                    "site": "danbooru",
                }));
            }
        }
        if !out.is_empty() {
            let mut c = self.cache.lock().unwrap();
            if c.danbooru_related.len() > 128 {
                c.danbooru_related.clear();
            }
            c.danbooru_related.insert(query, out.clone());
        }
        out
    }

    pub(crate) async fn tags_catalog(&self, data: &Value) -> Result<Value> {
        if data["forceRefresh"] == true {
            self.clear_session_tag_cache();
        }
        if self.catalog.is_loaded() {
            return self.tags_catalog_unified(data).await;
        }
        self.tags_catalog_legacy(data).await
    }

    async fn tags_catalog_unified(&self, data: &Value) -> Result<Value> {
        let settings = self.settings();
        let req_site = field(data, "site").trim();
        let req_category = field(data, "category").trim();
        let q = field(data, "q").trim();
        let sort = match field(data, "sort") {
            "name" => "name",
            _ => "count",
        };
        let page = number(&data["page"]).max(1) as usize;
        let limit = number(&data["limit"]) as usize;
        let page_size = if limit > 0 { limit.clamp(1, 200) } else { 96 };

        let rating_set = config::RatingSet::from_settings(&settings);
        let rating_key = cover_scope(&settings);
        let rating_mode = rating_key.as_str();
        let ai_mode = settings.ai.as_str();
        let a = config::accounts(&settings).unwrap_or_else(|_| json!({}));
        let pixiv_logged_in = !field(&a, "token").is_empty() || !field(&a, "refresh").is_empty();

        let active_sites: Vec<catalog::SiteId> = catalog::ALL_SITES
            .into_iter()
            .filter(|&s| {
                !settings.disabled.iter().any(|d| d == s.as_str())
                    && (req_site.is_empty() || req_site == s.as_str())
                    && !(s == catalog::SiteId::Safebooru && !rating_set.general)
            })
            .collect();

        let bookmarked_cids: HashSet<String> = settings
            .bookmarked_tags
            .iter()
            .flat_map(|t| {
                let mut v = Vec::new();
                if !t.cid.is_empty() {
                    v.push(self.catalog.resolve_cid(&t.cid));
                }
                for raw in [&t.raw, &t.id] {
                    if !raw.is_empty()
                        && let Some(first) = self
                            .catalog
                            .resolve_input(raw, catalog::SiteId::parse(&t.site))
                            .first()
                    {
                        v.push(first.cid.clone());
                    }
                }
                v
            })
            .collect();
        let matcher = ExcludedMatcher::from_list(&settings.excluded_tags);
        let excluded_cids: HashSet<String> = settings
            .excluded_tag_rules
            .iter()
            .filter_map(|r| {
                if !r.cid.is_empty() {
                    Some(self.catalog.resolve_cid(&r.cid))
                } else {
                    self.catalog
                        .resolve_input(&r.raw, None)
                        .into_iter()
                        .next()
                        .map(|v| v.cid)
                }
            })
            .chain(settings.excluded_tags.iter().filter_map(|raw| {
                self.catalog
                    .resolve_input(raw, None)
                    .into_iter()
                    .next()
                    .map(|v| v.cid)
            }))
            .collect();

        let cat_filter = (!req_category.is_empty()).then(|| normalize_flat_category(req_category));
        let (mut views, more) = if !q.is_empty() {
            (
                self.catalog.suggest(q, cat_filter, &active_sites, page_size.max(80)),
                false,
            )
        } else {
            // Pin bookmarked unified concepts on page 1, followed by verified multi-site catalog page
            let (mut page_views, has_more) =
                self.catalog
                    .browse_page(&active_sites, cat_filter, sort, page, page_size);
            if page == 1 && !bookmarked_cids.is_empty() {
                let mut seen: HashSet<String> = HashSet::new();
                let mut pinned = Vec::new();
                for cid in &bookmarked_cids {
                    if let Some(v) = self.catalog.tag_view(cid, None)
                        && cat_filter.is_none_or(|tc| v.category == tc)
                        && active_sites.iter().any(|s| v.sites.iter().any(|x| x == s.as_str()))
                        && seen.insert(v.cid.clone())
                    {
                        pinned.push(v);
                    }
                }
                for v in page_views {
                    if seen.insert(v.cid.clone()) {
                        pinned.push(v);
                    }
                }
                page_views = pinned;
            }
            (page_views, has_more)
        };

        if limit > 0 {
            views.truncate(limit);
        }

        // Attach session-verified covers using the exact same forward mapping (`cid` + per-site native terms)
        let mut used_urls: HashSet<String> = HashSet::new();
        let items: Vec<Value> = views
            .into_iter()
            .map(|v| {
                let excluded = excluded_cids.contains(&v.cid)
                    || matcher.matches_tag_fields(&v.id, &v.raw, &v.name);
                let bookmarked = bookmarked_cids.contains(&v.cid);
                let mut thumb = Value::Null;
                let mut thumb_fallback = Value::Null;
                let mut cover_site = String::new();
                if !excluded {
                    let hit = {
                        let covers = self.tag_covers.lock().unwrap();
                        let mut repeated = None;
                        v.sites.iter().find_map(|s| {
                            if s == "pixiv" && !pixiv_logged_in {
                                // Still allow cached public Pixiv covers if harvested!
                            }
                            let mut terms_to_check: Vec<&str> = vec![v.cid.as_str()];
                            if let Some(st) = v.site_terms.get(s) {
                                for r in st {
                                    terms_to_check.push(r.as_str());
                                }
                            }
                            for term in terms_to_check {
                                let Some(entry) = covers.get(s, rating_mode, ai_mode, term) else {
                                    continue;
                                };
                                if !used_urls.contains(&entry.primary.url) {
                                    return Some((s.clone(), entry.primary.clone()));
                                }
                                repeated.get_or_insert_with(|| (s.clone(), entry.primary.clone()));
                                if let Some(ex) = entry
                                    .examples
                                    .iter()
                                    .find(|e| !used_urls.contains(&e.url) && e.fresh())
                                {
                                    return Some((s.clone(), ex.clone()));
                                }
                            }
                            None
                        })
                        .or(repeated)
                    };
                    if let Some((cs, cover)) = hit {
                        (thumb, thumb_fallback) = self.cover_handles(&cs, &cover);
                        cover_site = cs;
                        used_urls.insert(cover.url.clone());
                    }
                }
                json!({
                    "cid": v.cid,
                    "id": v.id,
                    "raw": v.raw,
                    "name": v.name,
                    "qualifier": v.qualifier,
                    "kind": v.kind,
                    "category": v.category,
                    "count": 0,
                    "thumb": thumb,
                    "thumbFallback": thumb_fallback,
                    "coverSite": cover_site,
                    "site": v.site,
                    "sites": v.sites,
                    "siteTerms": v.site_terms,
                    "hyponymCount": v.hyponym_count,
                    "mappingStatus": v.mapping_status,
                    "bookmarked": bookmarked,
                    "excluded": excluded,
                })
            })
            .collect();

        Ok(json!({
            "items": items,
            "more": more,
            "bookmarked": settings.bookmarked_tags,
            "excludedTags": settings.excluded_tags,
            "excludedTagRules": settings.excluded_tag_rules,
            "catalogRevision": self.catalog.revision(),
            "errors": [],
        }))
    }

    async fn tags_catalog_legacy(&self, data: &Value) -> Result<Value> {
        let settings = self.settings();
        let req_site = field(data, "site");
        let req_category = field(data, "category").trim();
        let q = field(data, "q").trim();
        let sort = match field(data, "sort") {
            "name" => "name",
            _ => "count",
        };
        let page = number(&data["page"]).max(1);
        if page > TAG_CATALOG_PAGES || (page > 1 && !q.is_empty()) {
            return Ok(json!({"items": [], "more": false, "errors": []}));
        }
        let context_tags: Vec<String> = data["contextTags"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned))
            .take(4)
            .collect();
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
            let raw_was_untranslated = norm(&name) == norm(raw_t);
            if !translated.is_empty() {
                let (tr_id, tr_zh, tr_cat) = translate(translated);
                if !tr_zh.is_empty() && !tr_zh.is_ascii() {
                    if raw_was_untranslated || name.is_ascii() {
                        if tr_id.is_ascii() && (id == raw_t || !id.is_ascii()) {
                            id = tr_id;
                        }
                        name = tr_zh;
                        if category == "其他" && !tr_cat.is_empty() {
                            category = tr_cat;
                        }
                    }
                } else if !translated.is_ascii() && raw_was_untranslated {
                    name = translated.to_owned();
                } else if raw_was_untranslated {
                    if tr_id != translated && tr_id.is_ascii() {
                        id = tr_id;
                    }
                    name = translated.to_owned();
                }
            }
            if !cat_override.is_empty() {
                category = cat_override.to_owned();
            }
            let flat_cat = normalize_flat_category(&category);
            if flat_cat != "其他" || category.is_empty() {
                category = flat_cat.to_owned();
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
                if !src.is_empty() {
                    entry.sites.retain(|s| s != src);
                    entry.sites.insert(0, src.to_owned());
                }
            }
            if rank < entry.rank {
                entry.rank = rank;
            }
            if entry.thumb.is_null() && !thumb.is_null() {
                entry.thumb = thumb;
            }
            if !translated.is_empty() && entry.name == entry.raw {
                let (_, tr_zh, _) = translate(translated);
                entry.name = if !tr_zh.is_empty() && !tr_zh.is_ascii() {
                    tr_zh
                } else {
                    translated.to_owned()
                };
            }
            if !src.is_empty() && !entry.sites.iter().any(|x| x == src) {
                entry.sites.push(src.to_owned());
            }
        };

        let mut more = false;
        if q.is_empty() {
            // If caller provides already-selected tags (e.g. Search Drawer picking tag #2/#3),
            // inject real Danbooru co-occurring related tags at highest rank (cached per session).
            if page == 1 && !context_tags.is_empty() && active_sites.contains(&"danbooru") {
                let related = self.fetch_danbooru_related_tags(&context_tags).await;
                for row in related {
                    upsert(
                        field(&row, "raw"),
                        field(&row, "translated"),
                        field(&row, "category"),
                        number(&row["count"]),
                        Value::Null,
                        "danbooru",
                        0,
                    );
                }
            }
            // Session-lifetime tag catalog cache: fetched once per app startup and reused
            // until next restart, config change, or explicit user refresh.
            let cache_key = format!("pop:{}:{}:{}:{}", active_sites.join(","), page, rating_mode, ai_mode);
            let cached = self.cache.lock().unwrap().tags_cache.get(&cache_key).cloned();
            let raw_rows = if let Some((rows, has_next)) = cached {
                more = has_next;
                rows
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
                let collected: Arc<[Value]> = collected.into();
                if !collected.is_empty() && errors.is_empty() {
                    let mut c = self.cache.lock().unwrap();
                    if c.tags_cache.len() > 128 {
                        c.tags_cache.clear();
                    }
                    c.tags_cache.insert(cache_key, (collected.clone(), more));
                }
                collected
            };
            let base_rank = if !context_tags.is_empty() && page == 1 { 1 } else { 0 };
            for row in raw_rows.iter() {
                let site = field(row, "site");
                upsert(
                    field(row, "raw"),
                    field(row, "translated"),
                    field(row, "category"),
                    number(&row["count"]),
                    row["thumb"].clone(),
                    site,
                    if site == "pixiv" { base_rank } else { base_rank + 1 },
                );
            }
            // Include bookmarked online tags in catalog so they can always be pinned first.
            if page == 1 {
                for bm in &settings.bookmarked_tags {
                    if !req_site.is_empty() && !bm.site.is_empty() && bm.site != req_site {
                        continue;
                    }
                    upsert(
                        if bm.raw.is_empty() { &bm.id } else { &bm.raw },
                        &bm.name,
                        &bm.category,
                        0,
                        Value::Null,
                        &bm.site,
                        0,
                    );
                }
            }
        } else {
            // Local lexicon lookup supports Chinese and English, scoped to the active category when selected.
            let local_hits = if !req_category.is_empty() {
                suggest_many_in_category(q, Some(req_category), 120)
            } else {
                suggest_many(q, 60)
            };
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
                        // Prefer Danbooru's alias-aware /autocomplete.json endpoint, falling back to /tags.json.
                        let mut got_dan = false;
                        if let Ok(mut url) = Url::parse(
                            "https://danbooru.donmai.us/autocomplete.json?search[type]=tag_query&limit=30",
                        ) {
                            url.query_pairs_mut().append_pair("search[query]", &booru_term);
                            if let Ok(b) = self.fetch("danbooru", url, true, 2 << 20, None).await
                                && let Ok(arr) = serde_json::from_slice::<Vec<Value>>(&b)
                                && !arr.is_empty()
                            {
                                got_dan = true;
                                for item in arr {
                                    let raw_name = first(&item, &["value", "name"]);
                                    let cat = match number(&item["category"]) {
                                        1 => "画师",
                                        3 => "作品",
                                        4 => "角色",
                                        5 => "元数据",
                                        _ => "",
                                    };
                                    upsert(
                                        raw_name,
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
                        if !got_dan
                            && let Ok(mut url) = Url::parse(
                                "https://danbooru.donmai.us/tags.json?search[order]=count&search[hide_empty]=yes&limit=30",
                            )
                        {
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
                                        5 => "社团",
                                        6 => "元信息",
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

        drop(upsert);
        // When browsing a specific flat category with empty query, continuously paginate from the
        // embedded lexicon alongside upstream site tags so categories never dead-end at 36 items.
        let mut lexicon_has_more = false;
        if q.is_empty() && !req_category.is_empty() {
            let target_cat = normalize_flat_category(req_category);
            let matching_count = merged
                .values()
                .filter(|e| normalize_flat_category(&e.category) == target_cat)
                .count();
            const CAT_LEXICON_PAGE: usize = 48;
            let desired_add = if page == 1 {
                CAT_LEXICON_PAGE.saturating_sub(matching_count)
            } else {
                CAT_LEXICON_PAGE.saturating_sub(matching_count).max(24)
            };
            let skip_target = ((page - 1) as usize).saturating_mul(CAT_LEXICON_PAGE);
            let mut seen_cat_idx: usize = 0;
            let mut added_lex: usize = 0;
            for (id, zh, cat) in &lexicon().entries {
                if normalize_flat_category(cat) != target_cat {
                    continue;
                }
                if id.is_empty()
                    || zh.is_empty()
                    || id.len() > 48
                    || is_maintenance_meta_tag(cat, id)
                {
                    continue;
                }
                if matcher.matches_tag_fields(id, id, zh) {
                    continue;
                }
                if seen_cat_idx < skip_target {
                    seen_cat_idx += 1;
                    continue;
                }
                if added_lex >= desired_add {
                    lexicon_has_more = true;
                    break;
                }
                seen_cat_idx += 1;
                let key = norm(id);
                if merged.contains_key(&key) {
                    continue;
                }
                let raw_tag = id.replace(' ', "_");
                merged.insert(
                    key,
                    TagEntry {
                        id: raw_tag.clone(),
                        raw: raw_tag,
                        name: zh.clone(),
                        category: target_cat.to_owned(),
                        count: 0,
                        thumb: Value::Null,
                        thumb_fallback: Value::Null,
                        sites: vec![],
                        rank: 4,
                    },
                );
                added_lex += 1;
            }
        }
        let mut list: Vec<TagEntry> = merged.into_values().collect();
        if !req_category.is_empty() {
            let target_cat = normalize_flat_category(req_category);
            list.retain(|e| normalize_flat_category(&e.category) == target_cat);
        }
        let is_bm = |e: &TagEntry| {
            bookmarked_keys.contains(&norm(&e.id)) || bookmarked_keys.contains(&norm(&e.raw))
        };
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
                    .then_with(|| (!is_bm(a)).cmp(&(!is_bm(b))))
                    .then_with(|| b.count.cmp(&a.count))
                    .then_with(|| a.name.cmp(&b.name))
            });
        } else {
            list.sort_by(|a, b| {
                (!is_bm(a))
                    .cmp(&(!is_bm(b)))
                    .then_with(|| a.rank.cmp(&b.rank))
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

        // Reuse verified covers from this session, avoiding repeated images when possible.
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
            let hit = {
                let covers = self.tag_covers.lock().unwrap();
                let mut repeated = None;
                candidates.into_iter().find_map(|s| {
                    for term in [&entry.raw, &entry.id] {
                        let Some(hit) = covers.get(s, rating_mode, ai_mode, term) else {
                            continue;
                        };
                        if !used.contains(&hit.primary.url) {
                            return Some((s.to_owned(), hit.primary.clone()));
                        }
                        repeated.get_or_insert_with(|| (s.to_owned(), hit.primary.clone()));
                        if let Some(example) = hit.examples.iter().find(|e| !used.contains(&e.url) && e.fresh()) {
                            return Some((s.to_owned(), example.clone()));
                        }
                    }
                    None
                }).or(repeated)
            };
            if let Some((site, cover)) = hit {
                (entry.thumb, entry.thumb_fallback) = self.cover_handles(&site, &cover);
                if entry.sites.is_empty() && !site.is_empty() {
                    entry.sites.push(site);
                }
                used.insert(cover.url.clone());
            }
        }

        let usable_booru_order: Vec<&str> = ["danbooru", "yandere", "safebooru", "pixiv"]
            .into_iter()
            .filter(|s| active_sites.contains(s) && !(*s == "pixiv" && !pixiv_logged_in))
            .collect();
        let usable_cjk_order: Vec<&str> = ["pixiv", "danbooru", "yandere", "safebooru"]
            .into_iter()
            .filter(|s| active_sites.contains(s) && !(*s == "pixiv" && !pixiv_logged_in))
            .collect();

        let items: Vec<Value> = list
            .into_iter()
            .map(|e| {
                let excluded = matcher.matches_tag_fields(&e.id, &e.raw, &e.name);
                let bookmarked =
                    bookmarked_keys.contains(&norm(&e.id)) || bookmarked_keys.contains(&norm(&e.raw));
                let primary_site = if let Some(first) = e.sites.first().filter(|s| !s.is_empty()) {
                    first.clone()
                } else if !req_site.is_empty() {
                    req_site.to_owned()
                } else {
                    let order = if e.raw.is_ascii() && e.id.is_ascii() {
                        &usable_booru_order
                    } else {
                        &usable_cjk_order
                    };
                    order
                        .first()
                        .or_else(|| active_sites.first())
                        .copied()
                        .unwrap_or("danbooru")
                        .to_owned()
                };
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
            "more": (more || lexicon_has_more) && page < TAG_CATALOG_PAGES,
            "bookmarked": settings.bookmarked_tags,
            "excludedTags": settings.excluded_tags,
            "errors": errors,
        }))
    }

    fn cover_handles(&self, site: &str, cover: &TagCover) -> (Value, Value) {
        let thumb = self.handle_cover(site, &cover.url);
        let fallback = if cover.fallback.is_empty() {
            Value::Null
        } else {
            self.handle_cover(site, &cover.fallback)
        };
        (thumb, fallback)
    }

    pub(crate) async fn resolve_tag_covers(self: &Arc<Self>, data: &Value) -> Result<Value> {
        let req_items = data["items"].as_array().map(Vec::as_slice).unwrap_or_default();
        if req_items.is_empty() {
            return Ok(json!({"covers": {}}));
        }
        let settings = self.settings();
        let rating_set = config::RatingSet::from_settings(&settings);
        let base_scope = cover_scope(&settings);
        let expr_fp = field(data, "exprFingerprint").trim();
        let rating_key = if expr_fp.is_empty() {
            base_scope
        } else {
            format!("{base_scope}:expr:{expr_fp}")
        };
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
        let mut pending: Vec<(String, Vec<(String, String)>, String, String)> = Vec::new();

        let resolve_booru_term = |raw_s: &str, id_s: &str, name_s: &str| -> String {
            for cand in [id_s, raw_s, name_s] {
                let c = cand.trim();
                if !c.is_empty() && c.is_ascii() && !c.starts_with("c_") {
                    return c.replace(' ', "_");
                }
            }
            for cand in [raw_s, name_s, id_s] {
                let c = cand.trim();
                if c.is_empty() || c.starts_with("c_") {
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
            let cid = field(item, "cid").trim().to_owned();
            let raw = field(item, "raw").trim().to_owned();
            let id = field(item, "id").trim().to_owned();
            let name = field(item, "name").trim().to_owned();
            let primary_term = if !raw.is_empty() {
                raw.clone()
            } else if !cid.is_empty() {
                cid.clone()
            } else {
                id.clone()
            };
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
            // Only fall back to default_order when NOT a catalog-resolved concept with known verified sites
            // (never fabricate covers from unverified sites per §5.2 #5 / §7.4!).
            if candidates.is_empty() && cid.is_empty() {
                for &s in &default_order {
                    if !candidates.iter().any(|x| x == s) {
                        candidates.push(s.to_owned());
                    }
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

            // Resolve per-site native query term via unified catalog forward index when available!
            let site_query_pairs: Vec<(String, String)> = candidates
                .iter()
                .filter_map(|s| {
                    let term = if !cid.is_empty()
                        && self.catalog.is_loaded()
                        && let Some(sid) = catalog::SiteId::parse(s)
                    {
                        self.catalog
                            .forward_terms(&cid, sid, false)
                            .primary_terms
                            .into_iter()
                            .next()
                    } else if let Some(first_term) = item["siteTerms"][s]
                        .as_array()
                        .and_then(|a| a.first())
                        .and_then(Value::as_str)
                    {
                        Some(first_term.to_owned())
                    } else if s == "pixiv" {
                        (!primary_term.starts_with("c_")).then(|| primary_term.clone())
                    } else {
                        (!booru_term.is_empty()).then(|| booru_term.clone())
                    };
                    term.filter(|t| !t.is_empty()).map(|t| (s.clone(), t))
                })
                .collect();

            let cached = {
                let store = self.tag_covers.lock().unwrap();
                site_query_pairs.iter().find_map(|(s, qterm)| {
                    [qterm.as_str(), cid.as_str(), primary_term.as_str(), id.as_str()]
                        .into_iter()
                        .filter(|t| !t.is_empty())
                        .find_map(|term| store.get(s, rating_mode, ai_mode, term))
                        .map(|hit| (s.as_str(), hit.primary.clone()))
                })
            };
            if let Some((hit_site, cover)) = cached {
                let (thumb, fallback) = self.cover_handles(hit_site, &cover);
                if !thumb.is_null() {
                    covers_out.insert(
                        req_key,
                        json!({"thumb": thumb, "fallback": fallback, "site": hit_site}),
                    );
                    continue;
                }
            }

            let viable_pairs: Vec<(String, String)> = site_query_pairs
                .into_iter()
                .filter(|(s, qterm)| {
                    !self
                        .tag_covers
                        .lock()
                        .unwrap()
                        .is_miss(s, rating_mode, ai_mode, qterm)
                })
                .collect();
            if viable_pairs.is_empty() {
                misses_out.push(Value::String(req_key));
                continue;
            }
            if pending.len() < 16 {
                pending.push((req_key, viable_pairs, cid, primary_term));
            }
        }

        if !pending.is_empty() {
            let sem = Arc::new(Semaphore::new(4));
            let mut join_set = tokio::task::JoinSet::new();
            for (req_key, cand_pairs, cid_term, raw_term) in pending {
                let eng = self.clone();
                let sem = sem.clone();
                let r_mode = rating_mode.to_owned();
                let a_mode = ai_mode.to_owned();
                join_set.spawn(async move {
                    let Ok(_permit) = sem.acquire_owned().await else {
                        return (req_key, None, true);
                    };
                    let mut had_err = false;
                    for (target_site, query_term) in &cand_pairs {
                        let fresh_hit = {
                            let store = eng.tag_covers.lock().unwrap();
                            [query_term.as_str(), cid_term.as_str(), raw_term.as_str()]
                                .into_iter()
                                .filter(|t| !t.is_empty())
                                .find_map(|term| store.get(target_site, &r_mode, &a_mode, term))
                                .map(|entry| entry.primary.clone())
                        };
                        if let Some(hit) = fresh_hit {
                            let handles = eng.cover_handles(target_site, &hit);
                            if !handles.0.is_null() {
                                return (req_key, Some((target_site.clone(), handles)), false);
                            }
                        }
                        match eng.fetch_single_tag_cover(target_site, query_term, rating_set).await {
                            Ok(Some((thumb_h, fb_h))) => {
                                if let Some(url) = eng.resolve_handle_url(thumb_h.as_str().unwrap_or("")) {
                                    let fallback = eng.resolve_handle_url(fb_h.as_str().unwrap_or(""))
                                        .unwrap_or_default();
                                    let cover = TagCover::new(&url, &fallback);
                                    let handles = eng.cover_handles(target_site, &cover);
                                    let mut store = eng.tag_covers.lock().unwrap();
                                    for term in [query_term.as_str(), cid_term.as_str(), raw_term.as_str()] {
                                        if !term.is_empty() {
                                            store.record(target_site, &r_mode, &a_mode, term, &cover);
                                        }
                                    }
                                    return (req_key, Some((target_site.clone(), handles)), false);
                                }
                                return (req_key, Some((target_site.clone(), (thumb_h, fb_h))), false);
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
                    if let Some((cover_site, (thumb_h, fb_h))) = outcome {
                        covers_out.insert(
                            req_key,
                            json!({"thumb": thumb_h, "fallback": fb_h, "site": cover_site}),
                        );
                    } else if !had_err {
                        misses_out.push(Value::String(req_key));
                    }
                }
            }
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
    }

    async fn fetch_single_tag_cover(
        &self,
        site: &str,
        raw_tag: &str,
        rating_set: config::RatingSet,
    ) -> Result<Option<(Value, Value)>> {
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
                let settings = self.settings();
                let pixiv_premium = config::accounts(&settings)
                    .ok()
                    .is_some_and(|a| config::pixiv_premium_enabled(&settings, &a));
                let fetch_pixiv_cover_posts = |sort_mode: &str| {
                    let word = word.clone();
                    let hide_ai = settings.ai == "exclude";
                    let sort_mode = sort_mode.to_owned();
                    async move {
                        let mut url = Url::parse(
                            "https://app-api.pixiv.net/v1/search/illust?search_target=partial_match_for_tags&filter=for_android&include_translated_tag_results=true",
                        )?;
                        url.query_pairs_mut().extend_pairs([
                            ("sort", sort_mode.as_str()),
                            ("word", word.as_str()),
                        ]);
                        if hide_ai {
                            url.query_pairs_mut().append_pair("search_ai_type", "1");
                        }
                        let bytes = self.fetch("pixiv", url, true, 4 << 20, None).await?;
                        let v: Value = serde_json::from_slice(&bytes)?;
                        v["illusts"]
                            .as_array()
                            .cloned()
                            .context("缺少 Pixiv 标签作品")
                    }
                };
                if pixiv_premium {
                    match fetch_pixiv_cover_posts("popular_desc").await {
                        Ok(posts) if !posts.is_empty() => posts,
                        _ => fetch_pixiv_cover_posts("date_desc").await?,
                    }
                } else {
                    fetch_pixiv_cover_posts("date_desc").await?
                }
            }
            _ => return Ok(None),
        };

        // Prefer static posts, then higher popularity, with the first post winning ties.
        let mut best: Option<Value> = None;
        let rank = |work: &Value| (work["animated"] != true, number(&work["popularity"]));
        for work in raw_posts.iter().filter_map(|post| self.convert(site, post)) {
            if !work["thumb"].is_null() && best.as_ref().is_none_or(|old| rank(&work) > rank(old)) {
                best = Some(work);
            }
        }
        Ok(best.map(|mut work| (work["thumb"].take(), work["thumbFallback"].take())))
    }
}

fn extract_work_raw_tags(work: &Value) -> Vec<String> {
    work["tags"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|t| {
            let raw = t.as_str().unwrap_or_else(|| field(t, "raw")).trim();
            (!raw.is_empty()).then(|| raw.to_owned())
        })
        .collect()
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
#[derive(Clone, Debug, PartialEq, Eq)]
struct ParsedTerm {
    neg: bool,
    raw: String,
    booru: String,
    norm_key: String,
    zh: String,
    category: String,
    is_meta: bool,
}

fn parse_search_terms(query: &str) -> Vec<ParsedTerm> {
    let mut out = Vec::new();
    let mut seen: HashSet<(bool, String)> = HashSet::new();
    for raw_tok in query.split_whitespace().take(32) {
        let neg = raw_tok.starts_with('-') && raw_tok.len() > 1;
        let body = if neg {
            raw_tok.trim_start_matches('-')
        } else {
            raw_tok
        };
        if body.is_empty() {
            continue;
        }
        let is_meta = body.contains(':') || body.contains('*') || body.starts_with('~');
        let (booru, norm_key, zh, category) = if is_meta {
            let b = body.to_lowercase();
            (b.clone(), norm(body), String::new(), String::new())
        } else {
            let (id, zh_name, cat) = translate(body);
            let n = norm(&id);
            let b = n.replace(' ', "_");
            (b, n, zh_name, cat)
        };
        if norm_key.is_empty() {
            continue;
        }
        if seen.insert((neg, norm_key.clone())) {
            out.push(ParsedTerm {
                neg,
                raw: body.to_owned(),
                booru,
                norm_key,
                zh,
                category,
                is_meta,
            });
        }
    }
    out
}

fn booru_term_specificity_tier(term: &ParsedTerm) -> u8 {
    if term.is_meta {
        0
    } else if matches!(
        term.category.as_str(),
        "画师" | "角色" | "作品" | "角色与作品" | "角色作品"
    ) {
        1
    } else if !recommend::is_stop_tag(&term.norm_key) {
        2
    } else {
        3
    }
}

/// Choose up to `budget` tags to push to the upstream Booru server query.
/// When real Danbooru post counts are available (`counts`), selects the mathematically rarest
/// positive tags (> 0 posts) first so 3+ tag queries achieve maximum server hit density.
fn select_booru_server_terms_with_counts(
    terms: &[ParsedTerm],
    budget: usize,
    counts: &HashMap<String, i64>,
) -> (Vec<String>, HashSet<usize>) {
    if budget == 0 || terms.is_empty() {
        return (Vec::new(), HashSet::new());
    }
    let mut ranked: Vec<usize> = (0..terms.len()).collect();
    ranked.sort_by_key(|&idx| {
        let t = &terms[idx];
        let known_cnt = counts.get(&t.booru).copied().filter(|&c| c > 0);
        // Priority order:
        // 1. Positive terms before negative terms
        // 2. Meta terms (e.g. score:>=50, parent:123) first
        // 3. When real positive post_count is known, smallest post_count wins!
        // 4. Otherwise fall back to category specificity tier + tag length
        (
            t.neg,
            !t.is_meta,
            known_cnt.is_none(),
            known_cnt.unwrap_or(i64::MAX),
            booru_term_specificity_tier(t),
            std::cmp::Reverse(t.booru.len()),
            idx,
        )
    });
    let mut chosen: Vec<usize> = ranked.into_iter().take(budget).collect();
    chosen.sort_unstable();
    let sent: HashSet<usize> = chosen.iter().copied().collect();
    let tokens = chosen
        .into_iter()
        .map(|idx| {
            let t = &terms[idx];
            if t.neg {
                format!("-{}", t.booru)
            } else {
                t.booru.clone()
            }
        })
        .collect();
    (tokens, sent)
}

#[cfg(test)]
fn select_booru_server_terms(terms: &[ParsedTerm], budget: usize) -> (Vec<String>, HashSet<usize>) {
    select_booru_server_terms_with_counts(terms, budget, &HashMap::new())
}

fn is_clean_pixiv_zh(zh: &str) -> bool {
    !zh.is_empty()
        && !zh.is_ascii()
        && !zh.starts_with(|c: char| c.is_ascii_digit())
        && !zh
            .chars()
            .any(|c| matches!(c, '/' | '(' | ')' | '（' | '）' | ' ' | '、' | ','))
}

fn map_term_for_pixiv(t: &ParsedTerm) -> String {
    if !t.raw.is_ascii() {
        t.raw.clone()
    } else {
        match t.norm_key.as_str() {
            "1girl" | "2girls" | "multiple girls" => "女の子".to_owned(),
            "1boy" | "2boys" | "multiple boys" => "男の子".to_owned(),
            _ if is_clean_pixiv_zh(&t.zh) => t.zh.clone(),
            _ => t.raw.replace('_', " "),
        }
    }
}

/// Convert parsed search terms into a Pixiv `word` query string.
/// Preserves native Japanese/Chinese tags, translates snake_case Booru tags cleanly,
/// and relies on Pixiv's `include_translated_tag_results=true`.
/// When `include_negatives` is true (Pixiv Premium), appends server-side `-tag` exclusions.
fn build_pixiv_search_word(
    terms: &[ParsedTerm],
    rating_set: config::RatingSet,
    include_negatives: bool,
) -> String {
    let mut tokens: Vec<String> = Vec::new();
    for t in terms {
        if t.neg || t.is_meta {
            continue;
        }
        let mapped = map_term_for_pixiv(t);
        if !mapped.is_empty() && !tokens.iter().any(|x| x.eq_ignore_ascii_case(&mapped)) {
            tokens.push(mapped);
        }
    }
    if tokens.is_empty() {
        return String::new();
    }
    let joined_lower = tokens.join(" ").to_lowercase();
    if rating_set.only_gore()
        && !joined_lower.contains("r-18g")
        && !joined_lower.contains("r18g")
    {
        tokens.push("R-18G".to_owned());
    } else if rating_set.adult_only()
        && !joined_lower.contains("r-18")
        && !joined_lower.contains("r18")
    {
        tokens.push("R-18".to_owned());
    }
    if include_negatives {
        let mut neg_added = 0usize;
        for t in terms {
            if !t.neg || t.is_meta || neg_added >= 5 {
                continue;
            }
            let mapped = map_term_for_pixiv(t);
            let compact = mapped.trim();
            if !compact.is_empty() && !compact.chars().any(char::is_whitespace) {
                let neg_tok = format!("-{compact}");
                if !tokens.iter().any(|x| x.eq_ignore_ascii_case(&neg_tok)) {
                    tokens.push(neg_tok);
                    neg_added += 1;
                }
            }
        }
    }
    tokens.join(" ")
}

fn is_danbooru_before_cursor(cursor: &str) -> bool {
    cursor
        .strip_prefix('b')
        .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()))
}

fn booru_has_more(raw_count: usize) -> bool {
    // Sites may apply visibility filters after LIMIT. Only an empty page proves exhaustion.
    raw_count > 0
}

fn work_matches_terms(
    site: &str,
    work: &Value,
    terms: &[ParsedTerm],
    sent_indices: &HashSet<usize>,
) -> bool {
    let tag_arr = work["tags"].as_array().map(Vec::as_slice).unwrap_or(&[]);
    let title_lower = if site == "pixiv" {
        field(work, "title").to_lowercase()
    } else {
        String::new()
    };
    terms.iter().enumerate().all(|(i, term)| {
        if term.is_meta {
            return true;
        }
        if site == "pixiv" {
            if !term.neg {
                return true;
            }
            let raw_n = norm(&term.raw);
            let zh_n = norm(&term.zh);
            let found = title_lower.contains(&term.norm_key)
                || (!raw_n.is_empty() && title_lower.contains(&raw_n))
                || (!zh_n.is_empty() && title_lower.contains(&zh_n))
                || tag_arr.iter().any(|t| {
                    let tid = field(t, "id");
                    let traw = norm(field(t, "raw"));
                    let tname = norm(field(t, "name"));
                    tid == term.norm_key
                        || traw == term.norm_key
                        || tname == term.norm_key
                        || (!raw_n.is_empty() && (tid == raw_n || traw == raw_n || tname == raw_n))
                        || (!zh_n.is_empty() && (tid == zh_n || traw == zh_n || tname == zh_n))
                });
            return !found;
        }
        if !term.neg && sent_indices.contains(&i) {
            return true;
        }
        let raw_n = norm(&term.raw);
        let zh_n = norm(&term.zh);
        let found = tag_arr.iter().any(|t| {
            let tid = field(t, "id");
            let traw = norm(field(t, "raw"));
            let tname = norm(field(t, "name"));
            tid == term.norm_key
                || traw == term.norm_key
                || (!raw_n.is_empty() && (tid == raw_n || traw == raw_n || tname == raw_n))
                || (!zh_n.is_empty() && tname == zh_n)
        });
        found != term.neg
    })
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
                (rows.into(), true),
            );
        };
        cache(1);
        cache(TAG_CATALOG_PAGES);
        {
            let mut covers = engine.tag_covers.lock().unwrap();
            let cover = TagCover::new("https://cdn.donmai.us/a.jpg", "https://cdn.donmai.us/s.jpg");
            for tag in ["demo_0", "demo_1"] {
                covers.record("danbooru", &scope, "", tag, &cover);
            }
            covers.record("danbooru", &scope, "", "demo_1", &TagCover::new("https://cdn.donmai.us/b.jpg", ""));
            covers.record("yandere", &scope, "", "demo_0", &TagCover::new("https://yande.re/y.jpg", ""));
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
    fn suggestions_match_full_dictionary_in_stable_rank_order() {
        assert!(suggest_many("  ", 12).is_empty());
        assert!(suggest_many("sky", 0).is_empty());
        for q in ["g", " 星 ", "LONG_HAIR", "女の子", "aa", "imtage-no-such-tag"] {
            let key = norm(q);
            let mut hits = Vec::new();
            for (id, zh, category) in &lexicon().entries {
                let name = zh.to_lowercase();
                let rank = [id, &name].into_iter().filter(|s| s.contains(&key))
                    .map(|s| (s != &key, !s.starts_with(&key))).min();
                if let Some(rank) = rank {
                    hits.push((rank, id, zh, category));
                }
            }
            hits.sort_by_key(|hit| hit.0);
            let expected: Vec<_> = hits.into_iter().take(60).map(|(_, id, zh, category)| {
                let raw = id.replace(' ', "_");
                json!({"id":raw,"raw":raw,"name":zh,"category":category})
            }).collect();
            assert_eq!(suggest_many(q, 60), expected, "{q}");
            assert_eq!(suggest_many(q, 12), expected[..expected.len().min(12)], "{q}");
        }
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

        let mut store = TagCoverStore::default();
        let cover = TagCover::new("https://cdn.donmai.us/a.jpg", "");
        let other = TagCover::new("https://cdn.donmai.us/s.jpg", "");
        store.record("danbooru", "adult", "", "ribbon", &cover);
        store.record("danbooru", "strict", "", "ribbon", &other);
        store.record("danbooru", "adult", "", "ribbon", &other);
        let ribbon = |rating| store.get("danbooru", rating, "", "ribbon");
        assert_eq!(ribbon("adult").unwrap().primary.url, cover.url);
        assert_eq!(ribbon("strict").unwrap().primary.url, other.url);
        assert!(ribbon("general").is_none());
        assert_eq!(ribbon("adult").unwrap().examples.len(), 2);
    }

    #[test]
    fn multi_tag_planning_prioritizes_specific_positive_tags_and_respects_site_limits() {
        // Danbooru 2-tag cap: when given generic stop tags + negative tags + rare positive tags,
        // select the most selective positive tags for the upstream server query.
        let terms = parse_search_terms("-monochrome 1girl long_hair hatsune_miku starry_sky");
        let (dan_tokens, dan_sent) = select_booru_server_terms(&terms, 2);
        assert_eq!(dan_tokens.len(), 2);
        assert!(dan_tokens.contains(&"hatsune_miku".to_owned()), "got {dan_tokens:?}");
        assert!(dan_tokens.contains(&"starry_sky".to_owned()), "got {dan_tokens:?}");
        assert_eq!(dan_sent.len(), 2);

        // Yande.re 6-tag cap strictly limits server tags to 6.
        let many = parse_search_terms("1girl long_hair blue_eyes smile blush dress ribbon starry_sky");
        let (yan_tokens, yan_sent) = select_booru_server_terms(&many, 6);
        assert_eq!(yan_tokens.len(), 6);
        assert_eq!(yan_sent.len(), 6);

        // Safebooru supports up to 16 server tags.
        let (safe_tokens, _) = select_booru_server_terms(&many, 16);
        assert_eq!(safe_tokens.len(), 8);

        // Client-side post-filtering enforces overflow positive and negative tags accurately.
        let work_match = json!({
            "title": "test",
            "tags": [
                {"id": "1girl", "raw": "1girl", "name": "1女孩"},
                {"id": "long hair", "raw": "long_hair", "name": "长发"},
                {"id": "hatsune miku", "raw": "hatsune_miku", "name": "初音未来"},
                {"id": "starry sky", "raw": "starry_sky", "name": "星空"}
            ]
        });
        assert!(work_matches_terms("danbooru", &work_match, &terms, &dan_sent));

        let work_excluded = json!({
            "title": "test",
            "tags": [
                {"id": "1girl", "raw": "1girl", "name": "1女孩"},
                {"id": "long hair", "raw": "long_hair", "name": "长发"},
                {"id": "hatsune miku", "raw": "hatsune_miku", "name": "初音未来"},
                {"id": "starry sky", "raw": "starry_sky", "name": "星空"},
                {"id": "monochrome", "raw": "monochrome", "name": "单色"}
            ]
        });
        assert!(!work_matches_terms("danbooru", &work_excluded, &terms, &dan_sent));

        let work_missing_overflow = json!({
            "title": "test",
            "tags": [
                {"id": "hatsune miku", "raw": "hatsune_miku", "name": "初音未来"},
                {"id": "starry sky", "raw": "starry_sky", "name": "星空"}
            ]
        });
        assert!(!work_matches_terms("danbooru", &work_missing_overflow, &terms, &dan_sent));
    }

    #[test]
    fn pixiv_search_word_and_booru_pagination_helpers() {
        let terms = parse_search_terms("starry_sky 1girl -monochrome");
        let word = build_pixiv_search_word(&terms, config::RatingSet::all(), false);
        assert!(word.contains("女の子"), "word={word}");
        assert!(!word.contains("starry_sky"), "underscores should not leak into Pixiv word: {word}");
        assert!(!word.contains("monochrome"), "free mode filters negatives client-side: {word}");

        // Pixiv Premium forwards clean single-token negative terms server-side.
        let prem_word = build_pixiv_search_word(&terms, config::RatingSet::all(), true);
        assert!(prem_word.contains("女の子"), "prem_word={prem_word}");
        assert!(prem_word.contains("-单色") || prem_word.contains("-monochrome"), "prem_word={prem_word}");

        // Pure negative query yields empty Pixiv word in both free and premium modes.
        let only_neg = parse_search_terms("-monochrome -comic");
        assert!(build_pixiv_search_word(&only_neg, config::RatingSet::all(), false).is_empty());
        assert!(build_pixiv_search_word(&only_neg, config::RatingSet::all(), true).is_empty());

        // Booru pagination must NOT die early when a page drops 1-5 omitted posts (29/30 or 96/100).
        assert!(booru_has_more(29));
        assert!(booru_has_more(95));
        assert!(!booru_has_more(0));
        assert!(booru_has_more(4));
        assert!(is_danbooru_before_cursor("b123456"));
        assert!(!is_danbooru_before_cursor("123456"));
        assert!(!is_danbooru_before_cursor("b"));
    }

    #[test]
    fn extended_online_tag_dictionary_and_pixiv_rules() {
        assert_eq!(translate("qipao").1, "旗袍");
        assert_eq!(translate("duo").1, "双人");
        assert_eq!(translate("pantsu").1, "内裤");
        assert_eq!(translate("seifuku").1, "制服");
        assert_eq!(translate("see_through").1, "透视");
        assert_eq!(translate("hand_on_hip").1, "叉腰");
        assert_eq!(translate("akagi_(kantai_collection)").1, "赤城（舰队Collection）");
        assert_eq!(translate("ganyu").1, "甘雨（原神）");
        assert_eq!(translate("女の子").1, "女孩");
        assert_eq!(translate("中出し").1, "内射");
        assert_eq!(translate("bluearchive").1, "蔚蓝档案");
        assert_eq!(translate("5000users入り").1, "5000+收藏");
        assert_eq!(translate("オリジナル1000users入り").1, "原创 · 1000+收藏");
    }

    #[test]
    fn real_count_selection_picks_rarest_tags_for_three_plus_danbooru_search() {
        let terms = parse_search_terms("blue_hair starry_sky long_dress");
        let mut counts = HashMap::new();
        counts.insert("blue_hair".to_owned(), 480_000);
        counts.insert("starry_sky".to_owned(), 32_000);
        counts.insert("long_dress".to_owned(), 15_000);
        let (chosen, sent) = select_booru_server_terms_with_counts(&terms, 2, &counts);
        assert_eq!(chosen, vec!["starry_sky", "long_dress"]);
        assert_eq!(sent.len(), 2);

        // Wildcard and OR syntax are preserved as server-side meta terms.
        let power = parse_search_terms("score:>=50 *_hair 1girl");
        let (power_tokens, _) = select_booru_server_terms_with_counts(&power, 2, &HashMap::new());
        assert!(power_tokens.contains(&"score:>=50".to_owned()));
        assert!(power_tokens.contains(&"*_hair".to_owned()));
    }

    #[test]
    fn session_tag_cover_cache_resets_on_startup_and_explicit_refresh() -> Result<()> {
        let dir = std::env::temp_dir().join(format!("imtage-session-covers-{:x}", rand::random::<u128>()));
        fs::create_dir_all(dir.join("session-tag-covers"))?;
        fs::write(dir.join("session-tag-covers").join("stale.bin"), b"stale")?;

        let engine = Engine::open(
            dir.clone(),
            Settings { consent: true, ..Default::default() },
            Arc::new(|_| unreachable!()),
        )?;
        // Previous run's session cover blobs are wiped cleanly on app startup.
        assert!(!dir.join("session-tag-covers").join("stale.bin").exists());
        assert!(dir.join("session-tag-covers").is_dir());

        let h = engine.handle_cover("danbooru", "https://cdn.donmai.us/cover.jpg");
        let key = h.as_str().unwrap().to_owned();
        fs::write(dir.join("session-tag-covers").join(format!("{key}.bin")), b"fake")?;
        engine.cache.lock().unwrap().tags_cache.insert("k".into(), (Arc::from([]), false));
        let cover = TagCover::new("https://cdn.donmai.us/cover.jpg", "");
        {
            let mut store = engine.tag_covers.lock().unwrap();
            for index in 0..32 {
                store.record("danbooru", "general", "", &format!("tag_{index}"), &cover);
            }
            assert_eq!(store.count_for_scope("danbooru", "general", ""), 32);
        }

        engine.clear_session_tag_cache();
        assert!(engine.cache.lock().unwrap().tags_cache.is_empty());
        assert!(engine.tag_covers.lock().unwrap().entries.is_empty());
        assert!(!dir.join("online_tag_covers.json").exists());
        assert!(!dir.join("session-tag-covers").join(format!("{key}.bin")).exists());
        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[tokio::test]
    async fn category_scoped_online_tag_search_only_returns_matching_category() -> Result<()> {
        let clothing_hits = suggest_many_in_category("蓝", Some("服装服饰"), 60);
        assert!(!clothing_hits.is_empty(), "expected blue clothing lexicon hits");
        assert!(
            clothing_hits
                .iter()
                .all(|item| normalize_flat_category(field(item, "category")) == "服装服饰"),
            "all scoped lexicon hits must match 服装服饰"
        );

        let attr_hits = suggest_many_in_category("蓝", Some("人物属性"), 60);
        assert!(!attr_hits.is_empty(), "expected blue character-attribute lexicon hits");
        assert!(
            attr_hits
                .iter()
                .all(|item| normalize_flat_category(field(item, "category")) == "人物属性"),
            "all scoped lexicon hits must match 人物属性"
        );

        // With all remote sites disabled, tags_catalog exercises lexicon search + final category filter.
        let engine = Engine::open(
            PathBuf::new(),
            Settings {
                consent: true,
                disabled: vec!["pixiv".into(), "danbooru".into(), "yandere".into(), "safebooru".into()],
                ..Default::default()
            },
            Arc::new(|_| unreachable!()),
        )?;
        let res = engine
            .tags_catalog(&json!({"q": "蓝", "category": "服装服饰"}))
            .await?;
        let items = res["items"].as_array().unwrap();
        assert!(!items.is_empty());
        assert!(
            items
                .iter()
                .all(|item| normalize_flat_category(field(item, "category")) == "服装服饰"),
            "tags_catalog returned items outside requested category"
        );
        Ok(())
    }

    fn seed_unified_replay_engine(settings: Settings) -> Arc<Engine> {
        let engine = Engine::open(PathBuf::new(), settings, Arc::new(|_| Ok(json!({})))).unwrap();
        let cat = engine.catalog();
        cat.test_seed_concept(
            "c_headphones",
            "general",
            "耳机",
            "物品道具",
            &[
                (catalog::SiteId::Danbooru, "headphones", 250_000),
                (catalog::SiteId::Yandere, "headphones", 18_000),
                (catalog::SiteId::Safebooru, "headphones", 100_000),
                (catalog::SiteId::Pixiv, "ヘッドホン", 90_000),
            ],
            &[("zh", "耳机"), ("ja", "ヘッドホン")],
        );
        cat.test_seed_concept(
            "c_kimono",
            "general",
            "和服",
            "服装服饰",
            &[
                (catalog::SiteId::Danbooru, "kimono", 400_000),
                (catalog::SiteId::Yandere, "kimono", 30_000),
                (catalog::SiteId::Safebooru, "kimono", 200_000),
                (catalog::SiteId::Pixiv, "着物", 300_000),
            ],
            &[("zh", "和服"), ("ja", "着物")],
        );
        cat.test_seed_concept(
            "c_long_hair",
            "general",
            "长发",
            "人物属性",
            &[
                (catalog::SiteId::Danbooru, "long_hair", 6_000_000),
                (catalog::SiteId::Yandere, "long_hair", 400_000),
                (catalog::SiteId::Safebooru, "long_hair", 3_000_000),
                (catalog::SiteId::Pixiv, "ロングヘア", 500_000),
            ],
            &[("zh", "长发")],
        );
        cat.test_seed_concept(
            "c_very_long_hair",
            "general",
            "超长发",
            "人物属性",
            &[
                (catalog::SiteId::Danbooru, "very_long_hair", 900_000),
                (catalog::SiteId::Yandere, "very_long_hair", 50_000),
                (catalog::SiteId::Safebooru, "very_long_hair", 400_000),
                (catalog::SiteId::Pixiv, "超ロングヘア", 30_000),
            ],
            &[("zh", "超长发")],
        );
        cat.test_seed_concept(
            "c_twintails",
            "general",
            "双马尾",
            "人物属性",
            &[
                (catalog::SiteId::Danbooru, "twintails", 1_800_000),
                (catalog::SiteId::Yandere, "twintails", 120_000),
                (catalog::SiteId::Safebooru, "twintails", 900_000),
                (catalog::SiteId::Pixiv, "ツインテール", 400_000),
            ],
            &[("zh", "双马尾")],
        );
        cat.test_seed_concept(
            "c_glasses",
            "general",
            "眼镜",
            "物品道具",
            &[
                (catalog::SiteId::Danbooru, "glasses", 800_000),
                (catalog::SiteId::Yandere, "glasses", 60_000),
                (catalog::SiteId::Safebooru, "glasses", 500_000),
                (catalog::SiteId::Pixiv, "眼鏡", 350_000),
            ],
            &[("zh", "眼镜")],
        );
        cat.test_seed_concept(
            "c_cum",
            "general",
            "精液",
            "性癖题材",
            &[
                (catalog::SiteId::Danbooru, "cum", 600_000),
                (catalog::SiteId::Yandere, "cum", 40_000),
                (catalog::SiteId::Safebooru, "cum", 10),
                (catalog::SiteId::Pixiv, "精液", 50_000),
                (catalog::SiteId::Pixiv, "ザーメン", 20_000),
            ],
            &[("zh", "精液"), ("ja", "ザーメン")],
        );
        cat.test_add_hyponym("c_long_hair", "c_very_long_hair");
        engine
    }

    #[tokio::test]
    async fn unified_replay_cum_multi_synonym_and_restrictions() -> Result<()> {
        let engine = seed_unified_replay_engine(Settings {
            consent: true,
            ratings: vec!["general".into(), "r18".into()],
            ..Default::default()
        });
        let seen_urls = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_clone = seen_urls.clone();
        engine.set_test_transport(Arc::new(move |site, url| {
            seen_clone.lock().unwrap().push(format!("{site}:{}", url.as_str()));
            if site == "pixiv" {
                let q = url.query().unwrap_or("");
                if q.contains("%E7%B2%BE%E6%B6%B2") || q.contains("精液") {
                    return Ok(serde_json::to_vec(&json!({
                        "body": {
                            "illustManga": {
                                "total": 1,
                                "data": [{
                                    "id": "501",
                                    "title": "p1",
                                    "url": "https://i.pximg.net/c/250x250_80_a2/img-master/img/501_p0_master1200.jpg",
                                    "width": 800, "height": 800, "xRestrict": 0, "aiType": 1, "pageCount": 1,
                                    "tags": ["精液"]
                                }]
                            }
                        }
                    }))?);
                }
                return Ok(serde_json::to_vec(&json!({
                    "body": {
                        "illustManga": {
                            "total": 1,
                            "data": [{
                                "id": "502",
                                "title": "p2",
                                "url": "https://i.pximg.net/c/250x250_80_a2/img-master/img/502_p0_master1200.jpg",
                                "width": 800, "height": 800, "xRestrict": 0, "aiType": 1, "pageCount": 1,
                                "tags": ["ザーメン"]
                            }]
                        }
                    }
                }))?);
            }
            Ok(b"[]".to_vec())
        }));

        // Suggest returns ONE unified card for 精液 / cum / ザーメン with all 4 sites!
        for q in ["精液", "cum", "ザーメン"] {
            let s = engine.unified_suggest(&json!({"q": q}));
            let arr = s.as_array().unwrap();
            assert_eq!(arr.len(), 1, "query {q} must return exactly 1 unified card");
            assert_eq!(arr[0]["cid"], "c_cum");
            assert_eq!(arr[0]["sites"].as_array().unwrap().len(), 4);
        }

        // Executing c_cum on Pixiv MUST execute BOTH branches (`精液` AND `ザーメン`) and collect BOTH works!
        let feed = engine
            .call(
                "feed",
                json!({
                    "site": "pixiv",
                    "mode": "search",
                    "expr": {
                        "requiredGroups": [{"items": [{"cid": "c_cum"}]}]
                    }
                }),
            )
            .await?;
        let items = feed["items"].as_array().unwrap();
        let ids: HashSet<&str> = items.iter().map(|w| field(w, "remote")).collect();
        assert_eq!(ids, HashSet::from(["501", "502"]));
        assert_eq!(feed["executedBranches"].as_array().unwrap().len(), 2);

        // Adult-only mode restricts Safebooru and unauthenticated Pixiv with explicit `restricted` status!
        let adult_engine = seed_unified_replay_engine(Settings {
            consent: true,
            ratings: vec!["r18".into()],
            ..Default::default()
        });
        let sb_res = adult_engine
            .call("feed", json!({"site": "safebooru", "mode": "search", "expr": {"requiredGroups": [{"items": [{"cid": "c_cum"}]}]}}))
            .await?;
        assert_eq!(sb_res["siteStatus"], "restricted");
        let px_res = adult_engine
            .call("feed", json!({"site": "pixiv", "mode": "search", "expr": {"requiredGroups": [{"items": [{"cid": "c_cum"}]}]}}))
            .await?;
        assert_eq!(px_res["siteStatus"], "restricted");
        Ok(())
    }

    #[tokio::test]
    async fn unified_replay_incomplete_tags_detail_budget_and_duplicate_cursor() -> Result<()> {
        let engine = seed_unified_replay_engine(Settings {
            consent: true,
            ratings: vec!["general".into()],
            ..Default::default()
        });
        let detail_calls = Arc::new(Mutex::new(Vec::<String>::new()));
        let dc_clone = detail_calls.clone();
        engine.set_test_transport(Arc::new(move |site, url| {
            let path = url.path();
            if site == "danbooru" && path.starts_with("/posts/") {
                dc_clone.lock().unwrap().push(path.to_owned());
                let id_num: i64 = path
                    .trim_start_matches("/posts/")
                    .trim_end_matches(".json")
                    .parse()
                    .unwrap_or(0);
                // Even IDs satisfy `headphones`, odd IDs violate it!
                let tag_str = if id_num % 2 == 0 { "headphones 1girl" } else { "1girl" };
                return Ok(serde_json::to_vec(&json!({
                    "id": id_num,
                    "rating": "g",
                    "image_width": 800, "image_height": 800,
                    "preview_file_url": format!("https://cdn.donmai.us/{id_num}.jpg"),
                    "tag_string_general": tag_str
                }))?);
            }
            // Feed page returns 6 works with `tags_incomplete: true` (exceeds per-page detail budget=4!)
            let rows: Vec<Value> = (100..106)
                .map(|id| {
                    json!({
                        "id": id,
                        "rating": "g",
                        "image_width": 800, "image_height": 800,
                        "preview_file_url": format!("https://cdn.donmai.us/{id}.jpg"),
                        "tags_incomplete": true,
                        "tag_string_general": "headphones"
                    })
                })
                .collect();
            Ok(serde_json::to_vec(&rows)?)
        }));

        // Page 1: hydrates at most 4 works (100=ok, 101=no, 102=ok, 103=no), leaves 2 pending (104, 105)
        let p1 = engine
            .call(
                "feed",
                json!({
                    "site": "danbooru",
                    "mode": "search",
                    "expr": {"requiredGroups": [{"items": [{"cid": "c_headphones"}]}]}
                }),
            )
            .await?;
        assert_eq!(detail_calls.lock().unwrap().len(), 4);
        let p1_ids: Vec<&str> = p1["items"].as_array().unwrap().iter().map(|w| field(w, "remote")).collect();
        assert_eq!(p1_ids, vec!["100", "102"]);
        assert_eq!(p1["incompletePending"], 2);
        assert_eq!(p1["more"], true);

        // Page 2 with returned `qs:` cursor hydrates remaining 2 (104=ok, 105=no)
        let cur1 = p1["nextCursor"].as_str().unwrap().to_owned();
        let p2 = engine
            .call(
                "feed",
                json!({
                    "site": "danbooru",
                    "mode": "search",
                    "cursor": cur1,
                    "expr": {"requiredGroups": [{"items": [{"cid": "c_headphones"}]}]}
                }),
            )
            .await?;
        let p2_ids: Vec<&str> = p2["items"].as_array().unwrap().iter().map(|w| field(w, "remote")).collect();
        assert_eq!(p2_ids, vec!["104"]);
        assert_eq!(p2["incompletePending"], 0);
        Ok(())
    }

    #[tokio::test]
    async fn partial_site_requires_every_mapped_group_including_overflow_and_exclusions() -> Result<()> {
        let engine = seed_unified_replay_engine(Settings {
            consent: true, ratings: vec!["general".into()], ..Default::default()
        });
        engine.catalog().retract_site_term(catalog::SiteId::Danbooru, "kimono", "public")?;
        engine.set_test_transport(Arc::new(|_, url| {
            if url.path() != "/posts.json" {
                return Ok(b"[]".to_vec());
            }
            let args: HashMap<_, _> = url.query_pairs().collect();
            assert_eq!(args["limit"], "200");
            assert_eq!(args["tags"].split_whitespace().count(), 2);
            assert!(!args["tags"].contains("kimono"));
            let (id, tags) = match args["page"].as_ref() {
                "1" => (4, "long_hair headphones"),
                "b4" => (3, "long_hair headphones twintails glasses"),
                "b3" => (2, "long_hair headphones twintails"),
                "b2" => return Ok(b"[]".to_vec()),
                other => panic!("unexpected cursor {other}"),
            };
            Ok(serde_json::to_vec(&json!([{
                "id": id, "tag_string": tags, "rating": "g", "image_width": 480, "image_height": 640,
                "preview_file_url": format!("https://cdn.donmai.us/{id}.jpg")
            }]))?)
        }));
        let response = engine.call("feed", json!({
            "site":"danbooru", "mode":"search",
            "expr": {
                "requiredGroups":[
                    {"items":[{"cid":"c_kimono"}]}, {"items":[{"cid":"c_long_hair"}]},
                    {"items":[{"cid":"c_twintails"}]}, {"items":[{"cid":"c_headphones"}]}
                ],
                "excluded":[{"cid":"c_glasses"}]
            }
        })).await?;
        assert_eq!(response["matchedGroups"], 3);
        assert_eq!(response["totalGroups"], 4);
        assert_eq!(response["missingCids"], json!(["c_kimono"]));
        assert_eq!(response["scannedPages"], 4);
        assert_eq!(response["items"].as_array().unwrap().len(), 1);
        assert_eq!(response["items"][0]["remote"], "2");
        assert_eq!(response["siteStatus"], "exhausted");
        Ok(())
    }

    #[tokio::test]
    async fn cooling_preserves_search_position_and_does_not_block_other_sources() -> Result<()> {
        let engine = seed_unified_replay_engine(Settings {
            consent: true, ratings: vec!["general".into()], ..Default::default()
        });
        let attempts = Arc::new(Mutex::new(0));
        let calls = attempts.clone();
        engine.set_test_transport(Arc::new(move |site, url| {
            if site != "pixiv" { return Ok(b"[]".to_vec()); }
            assert!(!url.path().contains("artworks//"));
            let args: HashMap<_, _> = url.query_pairs().collect();
            let mut n = calls.lock().unwrap();
            *n += 1;
            if *n == 2 { return Err(anyhow!("HTTP 429")); }
            let page = if *n == 1 { 1 } else { 2 };
            assert_eq!(args["p"], page.to_string());
            Ok(serde_json::to_vec(&json!({"body":{"illustManga":{"total":61,"data":[{
                "id":page, "url":"https://i.pximg.net/sky.jpg","width":800,"height":800,
                "xRestrict":0,"pageCount":1,"tags":["ヘッドホン"]
            }]}}}))?)
        }));
        let mut request = json!({"mode":"search", "site":"pixiv",
            "expr":{"requiredGroups":[{"items":[{"cid":"c_headphones"}]}]}});
        let first = engine.call("feed", request.clone()).await?;
        assert_eq!(first["siteStatus"], "cooling");
        assert_eq!(first["items"][0]["remote"], "1");
        request["cursor"] = first["nextCursor"].clone();
        request["page"] = first["nextPage"].clone();
        let waiting = engine.call("feed", request.clone()).await?;
        assert_eq!(waiting["nextCursor"], request["cursor"]);
        assert_eq!(waiting["nextPage"], request["page"]);
        assert_eq!(*attempts.lock().unwrap(), 2);
        let mut other = request.clone();
        other["site"] = json!("yandere");
        assert_eq!(engine.call("feed", other).await?["siteStatus"], "exhausted");
        engine.cool.lock().unwrap().clear();
        let last = engine.call("feed", request).await?;
        assert_eq!(last["siteStatus"], "exhausted");
        assert_eq!(last["siteReason"], "");
        assert_eq!(last["items"][0]["remote"], "2");
        assert_eq!(*attempts.lock().unwrap(), 3);
        Ok(())
    }

    #[test]
    fn retry_after_honors_seconds_and_http_dates_and_never_shortens_a_pause() {
        assert_eq!(retry_delay(" 120 "), Some(Duration::from_secs(120)));
        assert_eq!(retry_delay("invalid"), None);
        let date = httpdate::fmt_http_date(std::time::SystemTime::now() + Duration::from_secs(100));
        assert!((98..=100).contains(&retry_delay(&date).unwrap().as_secs()));
        let mut cooldown = HostCooldown::default();
        cooldown.limited(None, 8);
        assert_eq!(cooldown.remaining(), Some(8));
        cooldown.until = None;
        cooldown.limited(None, 8);
        assert_eq!(cooldown.remaining(), Some(16));
        cooldown.limited(retry_delay("120"), 8);
        cooldown.extend(Duration::from_secs(3));
        assert_eq!(cooldown.remaining(), Some(120));
    }

    #[tokio::test]
    async fn unified_replay_budget_2_cooling_duplicate_cursor_and_gap_completion() -> Result<()> {
        let engine = seed_unified_replay_engine(Settings {
            consent: true,
            ratings: vec!["general".into()],
            ..Default::default()
        });

        // 1. Missing mappings are a fact, not an indefinite loading state.
        engine.set_test_transport(Arc::new(|_, _| Err(anyhow!("probe unavailable"))));
        engine
            .catalog()
            .retract_site_term(catalog::SiteId::Yandere, "headphones", "public")?;
        let missing_res = engine
            .call(
                "feed",
                json!({
                    "site": "yandere",
                    "mode": "search",
                    "expr": {"requiredGroups": [{"items": [{"cid": "c_headphones"}]}]}
                }),
            )
            .await?;
        assert_eq!(missing_res["siteStatus"], "missing_mapping");
        assert_eq!(missing_res["missingCids"], json!(["c_headphones"]));

        // 2. Explicit `tags/verify` against mock Yande.re exact tag API restores mapping cleanly!
        engine.set_test_transport(Arc::new(|site, url| {
            if site == "yandere" && url.path() == "/tag.json" {
                return Ok(serde_json::to_vec(&json!([
                    {"id": 777, "name": "headphones", "count": 18500, "type": 0, "ambiguous": false}
                ]))?);
            }
            if site == "danbooru" {
                return Err(anyhow!("站点返回 HTTP 429"));
            }
            // Yande.re post.json returns identical page repeatedly to test duplicate-cursor guard!
            Ok(serde_json::to_vec(&json!([
                {"id": 888, "rating": "s", "width": 800, "height": 800, "preview_url": "https://yande.re/888.jpg", "tags": "headphones 1girl"}
            ]))?)
        }));

        let verify_out = engine
            .call("tags/verify", json!({"cid": "c_headphones", "site": "yandere", "forceRefresh": true}))
            .await?;
        assert_eq!(verify_out["verifiedTerms"], json!(["headphones"]));
        assert_eq!(
            engine.catalog().resolve_site_raw(catalog::SiteId::Yandere, "headphones").as_deref(),
            Some("c_headphones")
        );

        // 3. Danbooru HTTP 429 triggers bounded `cooling` status with `nextRetryAt` (NOT error/exhausted)!
        let dan_cool = engine
            .call(
                "feed",
                json!({
                    "site": "danbooru",
                    "mode": "search",
                    "expr": {"requiredGroups": [{"items": [{"cid": "c_headphones"}]}]}
                }),
            )
            .await?;
        assert_eq!(dan_cool["siteStatus"], "cooling");
        assert!(dan_cool["nextRetryAt"].as_i64().is_some());
        assert_eq!(dan_cool["more"], true);

        // 4. Duplicate cursor on Yande.re pauses cleanly with `duplicate_cursor_paused` (never infinite loop)!
        let yan_dup = engine
            .call(
                "feed",
                json!({
                    "site": "yandere",
                    "mode": "search",
                    "limit": 4,
                    "expr": {"requiredGroups": [{"items": [{"cid": "c_headphones"}]}]}
                }),
            )
            .await?;
        assert_eq!(yan_dup["items"].as_array().unwrap().len(), 1);
        assert!(
            yan_dup["siteStatus"] == "duplicate_cursor_paused" || yan_dup["siteStatus"] == "exhausted",
            "status={}",
            yan_dup["siteStatus"]
        );

        // 5. Explicit include-vs-exclude conflict halts without calling upstream!
        let conflict = engine
            .call(
                "feed",
                json!({
                    "site": "danbooru",
                    "mode": "search",
                    "expr": {
                        "requiredGroups": [{"items": [{"cid": "c_very_long_hair"}]}],
                        "excluded": [{"cid": "c_long_hair", "includeHyponyms": true}]
                    }
                }),
            )
            .await?;
        assert_eq!(conflict["siteStatus"], "conflict");
        assert_eq!(conflict["more"], false);
        Ok(())
    }
}
