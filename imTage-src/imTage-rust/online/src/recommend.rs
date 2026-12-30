//! On-device personalized recommendation engine for imTage online mode.
//! Combines read-only local library tag affinities with online interactions
//! (favorites, downloads, viewer opens, searches, negative exclusions) —
//! zero local file paths or private library dumps ever leave the machine.

use super::*;
use rand::{Rng, SeedableRng, rngs::StdRng};
use serde::{Deserialize, Serialize};
use sources::{ExcludedMatcher, norm, translate};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_ONLINE_TAGS: usize = 600;
const MAX_ARTISTS: usize = 250;
const MAX_PIXIV_SEEDS: usize = 40;
const MAX_SEEN: usize = 2000;
const HALF_LIFE_SECS: f64 = 30.0 * 86400.0;

const STOP_TAGS: &[&str] = &[
    "1girl",
    "1boy",
    "2girls",
    "multiple girls",
    "multiple boys",
    "solo",
    "solo focus",
    "highres",
    "absurdres",
    "incredibly absurdres",
    "lowres",
    "looking at viewer",
    "simple background",
    "white background",
    "transparent background",
    "commentary request",
    "commentary",
    "translated",
    "translation request",
    "bad id",
    "bad pixiv id",
    "bad link",
    "jpeg artifacts",
    "monochrome",
    "greyscale",
    "comic",
    "tagme",
    "long hair",
    "short hair",
    "medium hair",
    "very long hair",
    "smile",
    "blush",
    "open mouth",
    "closed mouth",
    "breasts",
    "large breasts",
    "medium breasts",
    "small breasts",
    "flat chest",
    "skirt",
    "dress",
    "shirt",
    "thighhighs",
    "gloves",
    "ribbon",
    "bow",
    "hair ornament",
    "jewelry",
    "earrings",
    "bangs",
    "blunt bangs",
    "upper body",
    "portrait",
    "full body",
    "cowboy shot",
    "standing",
    "sitting",
    "outdoors",
    "indoors",
    "day",
    "night",
    "sky",
    "cloud",
    "blue eyes",
    "red eyes",
    "brown eyes",
    "green eyes",
    "yellow eyes",
    "purple eyes",
    "blonde hair",
    "brown hair",
    "black hair",
    "original",
    "r-18",
    "r18",
    "r-18g",
    "r18g",
    "nsfw",
    "sfw",
    "uncensored",
    "censored",
    "bar censor",
    "mosaic censoring",
    "ai-generated",
    "ai generated",
    "ai-assisted",
    "virtual youtuber",
];

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

pub(crate) fn is_stop_tag(tag_norm: &str) -> bool {
    STOP_TAGS.contains(&tag_norm)
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct Signal {
    weight: f64,
    updated: i64,
}

impl Signal {
    fn decayed(&self, now: i64) -> f64 {
        let age = (now - self.updated).max(0) as f64;
        self.weight * 0.5_f64.powf(age / HALF_LIFE_SECS)
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct PersistedTaste {
    schema: u32,
    tags: HashMap<String, Signal>,
    artists: HashMap<String, Signal>,
    pixiv_seeds: VecDeque<String>,
    seen: VecDeque<String>,
}

#[derive(Default)]
pub(crate) struct TasteStore {
    path: PathBuf,
    data: PersistedTaste,
    seen_set: HashSet<String>,
    local_tags: HashMap<String, f64>,
    local_loaded_at: Option<Instant>,
    dirty_ops: usize,
    last_save: Option<Instant>,
}

impl TasteStore {
    pub(crate) fn load(dir: &Path) -> Self {
        let path = if dir.as_os_str().is_empty() {
            PathBuf::new()
        } else {
            dir.join("online_taste.json")
        };
        let mut data = if !path.as_os_str().is_empty()
            && path.is_file()
            && let Ok(bytes) = fs::read(&path)
            && let Ok(parsed) = serde_json::from_slice::<PersistedTaste>(&bytes)
            && parsed.schema == 1
        {
            parsed
        } else {
            PersistedTaste {
                schema: 1,
                ..Default::default()
            }
        };
        data.schema = 1;
        let seen_set = data.seen.iter().cloned().collect();
        Self {
            path,
            data,
            seen_set,
            local_tags: HashMap::new(),
            local_loaded_at: None,
            dirty_ops: 0,
            last_save: None,
        }
    }

    fn persist_if_needed(&mut self, force: bool) {
        if self.path.as_os_str().is_empty() {
            return;
        }
        let due = force
            || self.dirty_ops >= 8
            || self
                .last_save
                .is_none_or(|t| t.elapsed() >= Duration::from_secs(20));
        if !due || self.dirty_ops == 0 {
            return;
        }
        self.trim();
        if let Ok(bytes) = serde_json::to_vec(&self.data)
            && config::atomic(&self.path, &bytes).is_ok()
        {
            self.dirty_ops = 0;
            self.last_save = Some(Instant::now());
        }
    }

    fn trim(&mut self) {
        let now = now_unix();
        if self.data.tags.len() > MAX_ONLINE_TAGS {
            let mut entries: Vec<(String, f64)> = self
                .data
                .tags
                .iter()
                .map(|(k, s)| (k.clone(), s.decayed(now).abs()))
                .collect();
            entries.sort_by(|a, b| b.1.total_cmp(&a.1));
            let keep: HashSet<String> = entries
                .into_iter()
                .take(MAX_ONLINE_TAGS)
                .map(|(k, _)| k)
                .collect();
            self.data.tags.retain(|k, _| keep.contains(k));
        }
        if self.data.artists.len() > MAX_ARTISTS {
            let mut entries: Vec<(String, f64)> = self
                .data
                .artists
                .iter()
                .map(|(k, s)| (k.clone(), s.decayed(now).abs()))
                .collect();
            entries.sort_by(|a, b| b.1.total_cmp(&a.1));
            let keep: HashSet<String> = entries
                .into_iter()
                .take(MAX_ARTISTS)
                .map(|(k, _)| k)
                .collect();
            self.data.artists.retain(|k, _| keep.contains(k));
        }
        while self.data.pixiv_seeds.len() > MAX_PIXIV_SEEDS {
            self.data.pixiv_seeds.pop_front();
        }
        while self.data.seen.len() > MAX_SEEN {
            if let Some(old) = self.data.seen.pop_front() {
                self.seen_set.remove(&old);
            }
        }
    }

    pub(crate) fn set_local_tags(&mut self, map: HashMap<String, f64>) {
        self.local_tags = map;
        self.local_loaded_at = Some(Instant::now());
    }

    pub(crate) fn local_stale(&self) -> bool {
        self.local_loaded_at
            .is_none_or(|t| t.elapsed() >= Duration::from_secs(600))
    }

    fn bump_tag(&mut self, raw: &str, delta: f64, now: i64) {
        let (id, _, _) = translate(raw);
        let key = norm(&id);
        if key.is_empty() || key.len() > 80 {
            return;
        }
        let mult = if is_stop_tag(&key) { 0.2 } else { 1.0 };
        let entry = self.data.tags.entry(key).or_default();
        let current = if entry.updated > 0 {
            entry.decayed(now)
        } else {
            0.0
        };
        entry.weight = (current + delta * mult).clamp(-20.0, 40.0);
        entry.updated = now;
        self.dirty_ops += 1;
    }

    fn bump_artist(&mut self, author: &str, delta: f64, now: i64) {
        let key = norm(author);
        if key.is_empty() || key.len() > 80 {
            return;
        }
        let entry = self.data.artists.entry(key).or_default();
        let current = if entry.updated > 0 {
            entry.decayed(now)
        } else {
            0.0
        };
        entry.weight = (current + delta).clamp(-10.0, 30.0);
        entry.updated = now;
        self.dirty_ops += 1;
    }

    pub(crate) fn record_negative(&mut self, raw: &str) {
        let now = now_unix();
        self.bump_tag(raw, -10.0, now);
        self.persist_if_needed(true);
    }

    pub(crate) fn record_interaction(
        &mut self,
        site: &str,
        remote: &str,
        author: &str,
        tags: &[String],
        kind: &str,
    ) {
        let now = now_unix();
        let (tag_delta, artist_delta) = match kind {
            "heart" => (5.0, 3.0),
            "save" => (3.5, 2.0),
            "open" => (1.2, 0.8),
            "search" => (1.8, 0.0),
            "unheart" => (-1.5, -0.5),
            _ => (0.6, 0.2),
        };
        for t in tags.iter().take(32) {
            self.bump_tag(t, tag_delta, now);
        }
        if !author.is_empty() && artist_delta != 0.0 {
            self.bump_artist(author, artist_delta, now);
        }
        if site == "pixiv"
            && !remote.is_empty()
            && remote.bytes().all(|b| b.is_ascii_digit())
            && matches!(kind, "heart" | "save" | "open")
        {
            self.data.pixiv_seeds.retain(|x| x != remote);
            self.data.pixiv_seeds.push_back(remote.to_owned());
            while self.data.pixiv_seeds.len() > MAX_PIXIV_SEEDS {
                self.data.pixiv_seeds.pop_front();
            }
            self.dirty_ops += 1;
        }
        self.persist_if_needed(matches!(kind, "heart" | "save"));
    }

    pub(crate) fn mark_seen(&mut self, items: &[Value]) {
        for item in items {
            let s = field(item, "site");
            let r = field(item, "remote");
            if s.is_empty() || r.is_empty() {
                continue;
            }
            let key = format!("{s}:{r}");
            if self.seen_set.insert(key.clone()) {
                self.data.seen.push_back(key);
                self.dirty_ops += 1;
            }
        }
        self.trim();
        self.persist_if_needed(false);
    }

    pub(crate) fn merged_tag_weights(&self) -> HashMap<String, f64> {
        let now = now_unix();
        let mut merged = HashMap::with_capacity(self.local_tags.len() + self.data.tags.len());
        for (k, &w) in &self.local_tags {
            if w > 0.0 {
                merged.insert(k.clone(), w);
            }
        }
        for (k, sig) in &self.data.tags {
            let w = sig.decayed(now) * 1.35;
            if w.abs() > 0.05 {
                *merged.entry(k.clone()).or_insert(0.0) += w;
            }
        }
        merged
    }

    pub(crate) fn sample_booru_seed(
        &self,
        excluded: &ExcludedMatcher,
        exclude_gore: bool,
        rng: &mut StdRng,
        avoid_index: usize,
    ) -> Option<String> {
        let merged = self.merged_tag_weights();
        let mut primary: Vec<(String, f64)> = Vec::new();
        let mut fallback: Vec<(String, f64)> = Vec::new();
        for (k, w) in merged {
            if w <= 0.25 {
                continue;
            }
            // Only ASCII Booru-compatible native tag IDs work reliably for Danbooru/Yande.re/Safebooru queries.
            // Never leak unified concept IDs (`c_...`) as upstream search seeds (§6.3)!
            if !k.is_ascii() || k.contains(':') || k.len() > 60 || k.starts_with("c_") || k.starts_with("c ") {
                continue;
            }
            let underscore = k.replace(' ', "_");
            if excluded.matches_tag_fields(&k, &underscore, &k)
                || (exclude_gore && (sources::is_gore_tag_str(&k) || sources::is_gore_tag_str(&underscore)))
            {
                continue;
            }
            if is_stop_tag(&k) {
                fallback.push((underscore, w * 0.2));
            } else {
                primary.push((underscore, w));
            }
        }
        let mut pool = if primary.len() >= 3 { primary } else {
            primary.extend(fallback);
            primary
        };
        if pool.is_empty() {
            return None;
        }
        pool.sort_by(|a, b| b.1.total_cmp(&a.1));
        pool.truncate(45);
        // Rotate slight bias by page/avoid_index so consecutive pages explore different tastes.
        let weights: Vec<f64> = pool
            .iter()
            .enumerate()
            .map(|(i, (_, w))| {
                let rot_penalty = if pool.len() > 4 && i == (avoid_index % pool.len()) {
                    0.35
                } else {
                    1.0
                };
                (w.max(0.1)).powf(0.75) * rot_penalty
            })
            .collect();
        let total: f64 = weights.iter().sum();
        if total <= 0.0 {
            return Some(pool[0].0.clone());
        }
        let mut pick = rng.random_range(0.0..total);
        for ((tag, _), w) in pool.into_iter().zip(weights) {
            if pick <= w {
                return Some(tag);
            }
            pick -= w;
        }
        None
    }

    pub(crate) fn pick_pixiv_seed(&self, rng: &mut StdRng) -> Option<String> {
        if self.data.pixiv_seeds.is_empty() {
            return None;
        }
        let len = self.data.pixiv_seeds.len();
        // Bias toward more recent half of seeds.
        let start = len / 2;
        let idx = rng.random_range(start..len);
        self.data.pixiv_seeds.get(idx).cloned()
    }

    pub(crate) fn score_and_rerank(&self, mut items: Vec<Value>, rng: &mut StdRng) -> Vec<Value> {
        if items.is_empty() {
            return items;
        }
        let now = now_unix();
        let tag_weights = self.merged_tag_weights();
        let mut scored: Vec<(f64, Value)> = items
            .drain(..)
            .map(|mut item| {
                let mut hits: Vec<f64> = Vec::new();
                if let Some(arr) = item["tags"].as_array() {
                    for t in arr {
                        let tid = field(t, "id");
                        let raw = norm(field(t, "raw"));
                        let w = tag_weights
                            .get(tid)
                            .or_else(|| tag_weights.get(&raw))
                            .copied()
                            .unwrap_or(0.0);
                        if w != 0.0 {
                            let damped = if is_stop_tag(tid) { w * 0.25 } else { w };
                            hits.push(damped);
                        }
                    }
                }
                hits.sort_by(|a, b| b.total_cmp(a));
                let top_sum: f64 = hits.iter().take(4).sum();
                let tag_affinity = (top_sum / 8.0).tanh();

                let author_key = norm(field(&item, "author"));
                let artist_w = self
                    .data
                    .artists
                    .get(&author_key)
                    .map(|s| s.decayed(now))
                    .unwrap_or(0.0);
                let artist_affinity = (artist_w / 6.0).tanh();

                let pop = number(&item["popularity"]).max(0) as f64;
                let quality_fresh = ((1.0 + pop).ln() / 10.0).clamp(0.0, 1.0);
                let noise: f64 = rng.random_range(0.0..1.0);

                let seen_key = format!("{}:{}", field(&item, "site"), field(&item, "remote"));
                let seen_penalty = if self.seen_set.contains(&seen_key) {
                    -0.90
                } else {
                    0.0
                };

                let score = 0.55 * tag_affinity
                    + 0.20 * artist_affinity
                    + 0.15 * quality_fresh
                    + 0.10 * noise
                    + seen_penalty;
                item["recScore"] = json!((score * 1000.0).round() / 1000.0);
                (score, item)
            })
            .collect();

        scored.sort_by(|a, b| b.0.total_cmp(&a.0));

        // Author diversity pass: greedily avoid clustering the same artist back-to-back or
        // dominating early slots, without promoting low-scoring or seen items above unseen ones.
        let mut out = Vec::with_capacity(scored.len());
        let mut remaining = scored;
        let mut author_counts: HashMap<String, usize> = HashMap::new();
        let mut last_author = String::new();
        while !remaining.is_empty() {
            let top_score = remaining[0].0;
            let pick_idx = remaining
                .iter()
                .position(|(sc, item)| {
                    if top_score - *sc > 0.55 {
                        return false;
                    }
                    let ak = norm(field(item, "author"));
                    ak.is_empty()
                        || (ak != last_author && *author_counts.get(&ak).unwrap_or(&0) < 2)
                })
                .unwrap_or(0);
            let (_, item) = remaining.remove(pick_idx);
            let ak = norm(field(&item, "author"));
            if !ak.is_empty() {
                *author_counts.entry(ak.clone()).or_insert(0) += 1;
                last_author = ak;
            }
            out.push(item);
        }
        out
    }
}

impl Engine {
    pub(crate) async fn refresh_local_taste(&self) {
        if self.host.is_none() {
            return;
        }
        if !self.taste.lock().unwrap().local_stale() {
            return;
        }
        let Ok(resp) = self.host_call("GET", "/v1/admin/taste-profile", None).await else {
            return;
        };
        let Some(arr) = resp["tags"].as_array() else {
            return;
        };
        let mut map = HashMap::with_capacity(arr.len());
        for item in arr {
            let id = norm(field(item, "id"));
            let w = item["weight"].as_f64().unwrap_or(0.0);
            if !id.is_empty() && w > 0.0 {
                map.insert(id, w);
            }
        }
        self.taste.lock().unwrap().set_local_tags(map);
    }

    pub(crate) fn record_work_taste(&self, work: &Value, kind: &str) {
        let s = field(work, "site");
        let r = field(work, "remote");
        let author = field(work, "author");
        let tags: Vec<String> = work["tags"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|t| {
                let id = field(t, "id");
                let raw = field(t, "raw");
                let name = field(t, "name");
                let chosen = if !id.is_empty() {
                    id
                } else if !raw.is_empty() {
                    raw
                } else {
                    name
                };
                (!chosen.is_empty()).then(|| chosen.to_owned())
            })
            .collect();
        self.taste
            .lock()
            .unwrap()
            .record_interaction(s, r, author, &tags, kind);
    }

    pub(crate) fn record_taste_event(&self, data: &Value) {
        let kind = field(data, "kind");
        if kind == "search" {
            let q = field(data, "q");
            let positive: Vec<String> = q
                .split_whitespace()
                .filter(|w| !w.starts_with('-') && !w.contains(':'))
                .map(str::to_owned)
                .collect();
            if !positive.is_empty() {
                self.taste
                    .lock()
                    .unwrap()
                    .record_interaction("", "", "", &positive, "search");
            }
            return;
        }
        if data["work"].is_object() {
            self.record_work_taste(&data["work"], kind);
        } else {
            let tags: Vec<String> = data["tags"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|t| t.as_str().map(str::to_owned))
                .collect();
            self.taste.lock().unwrap().record_interaction(
                field(data, "site"),
                field(data, "remote"),
                field(data, "author"),
                &tags,
                kind,
            );
        }
    }

    pub(crate) async fn discover_feed(&self, data: &Value) -> Result<Value> {
        let s = site(data)?;
        let page = number(&data["page"]).clamp(1, 10000);
        let limit = sources::default_feed_limit(number(&data["limit"]));
        let cursor = field(data, "cursor");
        let session_seed = number(&data["seed"]) as u64;
        let settings = self.settings();
        let rating_set = config::RatingSet::from_settings(&settings);
        let excluded = ExcludedMatcher::from_list(&settings.excluded_tags);

        // Ensure local library taste profile is warmed once before sampling seeds.
        self.refresh_local_taste().await;

        let mix_seed = session_seed
            .wrapping_mul(0x9e37_79b9_7f4a_7c15)
            .wrapping_add((page as u64).wrapping_mul(0xbf58_476d_1ce4_e5b9))
            .wrapping_add(match s {
                "pixiv" => 11,
                "danbooru" => 23,
                "yandere" => 37,
                _ => 53,
            });
        let mut rng = StdRng::seed_from_u64(if mix_seed == 0 {
            rand::random()
        } else {
            mix_seed
        });

        let (raw_items, more, public, next_cursor) = match s {
            "safebooru" => {
                if !rating_set.general {
                    return Ok(json!({"items":[],"more":false,"unsupported":true}));
                }
                self.discover_safebooru(page, limit, rating_set, &excluded, &mut rng)
                    .await?
            }
            "danbooru" => {
                self.discover_danbooru(page, limit, rating_set, &excluded, &mut rng)
                    .await?
            }
            "yandere" => {
                self.discover_yandere(page, limit, rating_set, &excluded, &mut rng)
                    .await?
            }
            _ => {
                self.discover_pixiv(page, cursor, rating_set, &mut rng)
                    .await?
            }
        };

        if s == "pixiv" && public && rating_set.adult_only() {
            return Ok(json!({"items": [], "more": false, "unsupported": true,
                "siteStatus": "restricted", "siteReason": "当前分级需要登录 Pixiv"}));
        }

        // Deduplicate, score, and apply diversity re-ranking.
        let mut seen_batch = HashSet::new();
        let deduped: Vec<Value> = raw_items
            .into_iter()
            .filter(|v| {
                let k = field(v, "remote").to_owned();
                !k.is_empty() && seen_batch.insert(k)
            })
            .collect();
        let ranked = {
            let mut taste = self.taste.lock().unwrap();
            let out = taste.score_and_rerank(deduped, &mut rng);
            taste.mark_seen(&out);
            out
        };
        Ok(json!({
            "items": ranked,
            "more": more,
            "public": public,
            "nextCursor": next_cursor,
        }))
    }

    async fn discover_pixiv(
        &self,
        page: i64,
        cursor: &str,
        rating_set: config::RatingSet,
        rng: &mut StdRng,
    ) -> Result<(Vec<Value>, bool, bool, Value)> {
        let settings = self.settings();
        let a = config::accounts(&settings)?;
        let public = field(&a, "token").is_empty() && field(&a, "refresh").is_empty();
        let pixiv_premium = !public && config::pixiv_premium_enabled(&settings, &a);
        let excluded = ExcludedMatcher::from_list(&settings.excluded_tags);
        if public {
            if rating_set.adult_only() {
                return Ok((vec![], false, true, Value::Null));
            }
            let modes = ["daily", "weekly", "monthly"];
            let pick_mode = modes[((page as usize).wrapping_add(rng.random_range(0..3))) % 3];
            let rank_page = ((page - 1) % 6) + 1;
            let url = Url::parse(&format!(
                "https://www.pixiv.net/ranking.php?format=json&mode={pick_mode}&p={rank_page}"
            ))?;
            let bytes = self.fetch("pixiv", url, true, 12 << 20, None).await?;
            let result: Value = serde_json::from_slice(&bytes).context("Pixiv 返回格式无效")?;
            let rows = result["contents"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let items: Vec<Value> = rows
                .iter()
                .filter_map(|v| self.convert("pixiv", v))
                .collect();
            return Ok((items, page < 12, true, Value::Null));
        }

        let has_web = !field(&a, "webSession").is_empty();
        let mut collected: Vec<Value> = Vec::new();
        let mut next_cursor = Value::Null;
        let more;

        // Follow opaque cursor if caller passed one.
        if let Some(next_url) = self.resolve_cursor(cursor) {
            let is_web = next_url.host_str() == Some("www.pixiv.net");
            let bytes = if is_web {
                self.fetch_pixiv_web(next_url).await?
            } else {
                self.fetch("pixiv", next_url, true, 12 << 20, None).await?
            };
            let result: Value = serde_json::from_slice(&bytes).context("Pixiv 返回格式无效")?;
            if is_web {
                if let Some(arr) = result["body"]["thumbnails"]["illust"].as_array() {
                    collected.extend(arr.iter().filter_map(|v| self.convert("pixiv", v)));
                }
                // Web discovery returns fresh samples on repeated requests; allow continued paging.
                more = !collected.is_empty() && page < 20;
            } else {
                if let Some(arr) = result["illusts"].as_array() {
                    collected.extend(arr.iter().filter_map(|v| self.convert("pixiv", v)));
                }
                next_cursor = self.cursor_handle(field(&result, "next_url"));
                more = !next_cursor.is_null();
            }
        } else if rating_set.adult_only() {
            let mut got_web = false;
            if has_web && !rating_set.only_gore() {
                let url = Url::parse(
                    "https://www.pixiv.net/ajax/discovery/artworks?mode=r18&limit=60&lang=zh",
                )?;
                if let Ok(bytes) = self.fetch_pixiv_web(url).await
                    && let Ok(result) = serde_json::from_slice::<Value>(&bytes)
                    && let Some(arr) = result["body"]["thumbnails"]["illust"].as_array()
                {
                    collected.extend(arr.iter().filter_map(|v| self.convert("pixiv", v)));
                    got_web = !collected.is_empty();
                }
            }
            if !got_web {
                // Fallback when no PHPSESSID is available or only R-18G requested.
                let r18_mode = if rating_set.only_gore() {
                    "week_r18g"
                } else if page % 2 == 1 {
                    "day_r18"
                } else {
                    "week_r18"
                };
                let offset = ((page - 1) / 2) * 30;
                let url = Url::parse(&format!(
                    "https://app-api.pixiv.net/v1/illust/ranking?mode={r18_mode}&filter=for_android&offset={offset}"
                ))?;
                if let Ok(bytes) = self.fetch("pixiv", url, true, 12 << 20, None).await
                    && let Ok(result) = serde_json::from_slice::<Value>(&bytes)
                    && let Some(arr) = result["illusts"].as_array()
                {
                    collected.extend(arr.iter().filter_map(|v| self.convert("pixiv", v)));
                }
            }
            more = page < 20;
        } else {
            let offset = (page - 1) * 30;
            let url = Url::parse(&format!(
                "https://app-api.pixiv.net/v1/illust/recommended?content_type=illust&include_ranking_illusts=true&filter=for_android&offset={offset}"
            ))?;
            let bytes = self.fetch("pixiv", url, true, 12 << 20, None).await?;
            let result: Value = serde_json::from_slice(&bytes).context("Pixiv 推荐格式无效")?;
            if let Some(arr) = result["illusts"].as_array() {
                collected.extend(arr.iter().filter_map(|v| self.convert("pixiv", v)));
            }
            next_cursor = self.cursor_handle(field(&result, "next_url"));
            more = !next_cursor.is_null() || page < 15;

            // When adult content is enabled alongside general content, enrich with web discovery.
            if rating_set.allows_adult() && has_web && page % 2 == 1 {
                let web_url = Url::parse(
                    "https://www.pixiv.net/ajax/discovery/artworks?mode=all&limit=30&lang=zh",
                )?;
                if let Ok(wb) = self.fetch_pixiv_web(web_url).await
                    && let Ok(wv) = serde_json::from_slice::<Value>(&wb)
                    && let Some(arr) = wv["body"]["thumbnails"]["illust"].as_array()
                {
                    collected.extend(arr.iter().filter_map(|v| self.convert("pixiv", v)));
                }
            }
        }

        // Pixiv Premium boost: inject high-bookmark popularity-sorted works matching the user's taste profile.
        if pixiv_premium && (page % 2 == 1 || collected.len() < 12) {
            let taste_seed = self
                .taste
                .lock()
                .unwrap()
                .sample_booru_seed(&excluded, rating_set.excludes_gore(), rng, page as usize);
            if let Some(seed_tag) = taste_seed {
                let (_, zh, _) = translate(&seed_tag);
                let mut word = if !zh.is_empty()
                    && !zh.is_ascii()
                    && !zh.chars().any(|c| matches!(c, '/' | '(' | ')' | '（' | '）' | ' ' | '、' | ','))
                {
                    zh
                } else {
                    seed_tag.replace('_', " ")
                };
                if rating_set.only_gore() {
                    word.push_str(" R-18G");
                } else if rating_set.adult_only() {
                    word.push_str(" R-18");
                }
                let pop_sort = config::normalize_pixiv_popular_order(&settings.pixiv_popular_order);
                let min_bm = settings.pixiv_min_bookmarks.max(500);
                let offset = ((page - 1) / 2 % 4) * 30;
                if let Ok(mut pop_url) = Url::parse(
                    "https://app-api.pixiv.net/v1/search/illust?search_target=partial_match_for_tags&filter=for_android&include_translated_tag_results=true&merge_plain_keyword_results=true",
                ) {
                    pop_url.query_pairs_mut().extend_pairs([
                        ("word", word.as_str()),
                        ("sort", pop_sort),
                        ("bookmark_num_min", &min_bm.to_string()),
                        ("offset", &offset.to_string()),
                    ]);
                    if settings.ai == "exclude" {
                        pop_url.query_pairs_mut().append_pair("search_ai_type", "1");
                    }
                    if let Ok(pb) = self.fetch("pixiv", pop_url, true, 12 << 20, None).await
                        && let Ok(pv) = serde_json::from_slice::<Value>(&pb)
                        && let Some(arr) = pv["illusts"].as_array()
                    {
                        collected.extend(
                            arr.iter()
                                .take(15)
                                .filter_map(|v| self.convert("pixiv", v)),
                        );
                    }
                }
            }
        }

        // Inject snowball related works from recent interacted Pixiv seeds on alternating pages.
        let seed_id = self.taste.lock().unwrap().pick_pixiv_seed(rng);
        if let Some(seed) = seed_id
            && (page % 2 == 1 || collected.len() < 12)
        {
            let rel_url = Url::parse(&format!(
                "https://app-api.pixiv.net/v1/illust/related?illust_id={seed}&filter=for_android"
            ))?;
            if let Ok(rb) = self.fetch("pixiv", rel_url, true, 12 << 20, None).await
                && let Ok(rv) = serde_json::from_slice::<Value>(&rb)
                && let Some(arr) = rv["illusts"].as_array()
            {
                collected.extend(
                    arr.iter()
                        .take(15)
                        .filter_map(|v| self.convert("pixiv", v)),
                );
            }
        }

        Ok((collected, more, false, next_cursor))
    }

    async fn discover_danbooru(
        &self,
        page: i64,
        limit: i64,
        rating_set: config::RatingSet,
        excluded: &ExcludedMatcher,
        rng: &mut StdRng,
    ) -> Result<(Vec<Value>, bool, bool, Value)> {
        let explore_turn = page % 4 == 0;
        let seed_tag = if explore_turn || rating_set.only_gore() {
            None
        } else {
            self.taste
                .lock()
                .unwrap()
                .sample_booru_seed(excluded, rating_set.excludes_gore(), rng, page as usize)
        };
        let rating_token = if rating_set.only_gore() {
            Some("guro")
        } else if rating_set.adult_only() {
            Some("-rating:g")
        } else if !rating_set.allows_adult() {
            Some("rating:g")
        } else if rating_set.excludes_gore() {
            Some("-guro")
        } else {
            None
        };
        // Strictly honor Danbooru's 2-tag limit.
        let mut tokens: Vec<String> = Vec::with_capacity(2);
        if let Some(tag) = &seed_tag {
            tokens.push(tag.clone());
            if let Some(rt) = rating_token {
                tokens.push(rt.to_owned());
            } else {
                tokens.push("order:rank".to_owned());
            }
        } else {
            tokens.push("order:rank".to_owned());
            if let Some(rt) = rating_token {
                tokens.push(rt.to_owned());
            }
        }
        let target_page = if seed_tag.is_some() {
            rng.random_range(1..=4)
        } else {
            page
        };
        let mut url = Url::parse("https://danbooru.donmai.us/posts.json")?;
        url.query_pairs_mut().extend_pairs([
            ("tags", tokens.join(" ")),
            ("limit", limit.to_string()),
            ("page", target_page.to_string()),
        ]);
        let bytes = self.fetch("danbooru", url, true, 12 << 20, None).await?;
        let arr: Vec<Value> = serde_json::from_slice(&bytes).unwrap_or_default();
        let mut items: Vec<Value> = arr
            .iter()
            .filter_map(|v| self.convert("danbooru", v))
            .collect();

        // Fallback to broad high-rank exploration if targeted seed returned too few items.
        if items.len() < 6 && seed_tag.is_some() {
            let mut fb_tokens = vec!["order:rank".to_owned()];
            if let Some(rt) = rating_token {
                fb_tokens.push(rt.to_owned());
            }
            let mut fb_url = Url::parse("https://danbooru.donmai.us/posts.json")?;
            fb_url.query_pairs_mut().extend_pairs([
                ("tags", fb_tokens.join(" ")),
                ("limit", limit.to_string()),
                ("page", page.to_string()),
            ]);
            if let Ok(fb_bytes) = self.fetch("danbooru", fb_url, true, 12 << 20, None).await
                && let Ok(fb_arr) = serde_json::from_slice::<Vec<Value>>(&fb_bytes)
            {
                items.extend(fb_arr.iter().filter_map(|v| self.convert("danbooru", v)));
            }
        }
        Ok((items, page < 40, false, Value::Null))
    }

    async fn discover_yandere(
        &self,
        page: i64,
        limit: i64,
        rating_set: config::RatingSet,
        excluded: &ExcludedMatcher,
        rng: &mut StdRng,
    ) -> Result<(Vec<Value>, bool, bool, Value)> {
        let explore_turn = page % 4 == 0;
        let seed_tag = if explore_turn || rating_set.only_gore() {
            None
        } else {
            self.taste
                .lock()
                .unwrap()
                .sample_booru_seed(excluded, rating_set.excludes_gore(), rng, page as usize)
        };
        let rating_token = if rating_set.only_gore() {
            Some("guro")
        } else if rating_set.adult_only() {
            Some("rating:e")
        } else if !rating_set.allows_adult() {
            Some("rating:s")
        } else {
            None
        };
        let mut collected: Vec<Value> = Vec::new();

        // Always use paginatable /post.json so Yande.re discover supports infinite scrolling!
        let mut tokens: Vec<String> = Vec::new();
        if let Some(tag) = &seed_tag {
            tokens.push(tag.clone());
            tokens.push(if page % 3 == 0 {
                "order:random".to_owned()
            } else {
                "order:score".to_owned()
            });
        } else {
            tokens.push(if page % 2 == 1 {
                "order:score".to_owned()
            } else {
                "order:random".to_owned()
            });
        }
        if let Some(rt) = rating_token {
            tokens.push(rt.to_owned());
        }
        if rating_set.excludes_gore() {
            tokens.push("-guro".to_owned());
        }
        let target_page = if seed_tag.is_some() {
            rng.random_range(1..=4)
        } else {
            ((page - 1) % 10) + 1
        };
        let mut url = Url::parse("https://yande.re/post.json")?;
        url.query_pairs_mut().extend_pairs([
            ("tags", tokens.join(" ")),
            ("limit", limit.to_string()),
            ("page", target_page.to_string()),
        ]);
        let bytes = self.fetch("yandere", url, true, 12 << 20, None).await?;
        let arr: Vec<Value> = serde_json::from_slice(&bytes).unwrap_or_default();
        collected.extend(arr.iter().filter_map(|v| self.convert("yandere", v)));

        // On page 1 (or if targeted seed was sparse), blend fresh weekly popular_recent posts.
        if page == 1 || collected.len() < 8 {
            let pop_url = Url::parse("https://yande.re/post/popular_recent.json?period=1w")?;
            if let Ok(pb) = self.fetch("yandere", pop_url, true, 12 << 20, None).await
                && let Ok(parr) = serde_json::from_slice::<Vec<Value>>(&pb)
            {
                collected.extend(parr.iter().filter_map(|v| self.convert("yandere", v)));
            }
        }
        Ok((collected, page < 40, false, Value::Null))
    }

    async fn discover_safebooru(
        &self,
        page: i64,
        limit: i64,
        rating_set: config::RatingSet,
        excluded: &ExcludedMatcher,
        rng: &mut StdRng,
    ) -> Result<(Vec<Value>, bool, bool, Value)> {
        let explore_turn = page % 4 == 0;
        let seed_tag = if explore_turn {
            None
        } else {
            self.taste
                .lock()
                .unwrap()
                .sample_booru_seed(excluded, rating_set.excludes_gore(), rng, page as usize)
        };
        let mut tokens: Vec<String> = Vec::new();
        if let Some(tag) = &seed_tag {
            tokens.push(tag.clone());
        }
        if page % 2 == 1 && self.settings.read().unwrap().route != "nosni" {
            tokens.push("sort:score:desc".to_owned());
        }
        if !rating_set.allows_adult() {
            tokens.push("rating:safe".to_owned());
        }
        let pid = if seed_tag.is_some() {
            rng.random_range(0..=3)
        } else {
            (page - 1) + rng.random_range(0..=2)
        };
        let mut url = Url::parse(
            "https://safebooru.org/index.php?page=dapi&s=post&q=index&json=1",
        )?;
        url.query_pairs_mut().extend_pairs([
            ("tags", tokens.join(" ")),
            ("limit", limit.to_string()),
            ("pid", pid.to_string()),
        ]);
        let bytes = self.fetch("safebooru", url, true, 12 << 20, None).await?;
        let arr: Vec<Value> = serde_json::from_slice(&bytes).unwrap_or_default();
        let mut items: Vec<Value> = arr
            .iter()
            .filter_map(|v| self.convert("safebooru", v))
            .collect();

        if items.len() < 6 && seed_tag.is_some() {
            let mut fb_url = Url::parse(
                "https://safebooru.org/index.php?page=dapi&s=post&q=index&json=1",
            )?;
            fb_url.query_pairs_mut().extend_pairs([
                ("tags", "rating:safe".to_owned()),
                ("limit", limit.to_string()),
                ("pid", (page - 1).to_string()),
            ]);
            if let Ok(fb) = self.fetch("safebooru", fb_url, true, 12 << 20, None).await
                && let Ok(farr) = serde_json::from_slice::<Vec<Value>>(&fb)
            {
                items.extend(farr.iter().filter_map(|v| self.convert("safebooru", v)));
            }
        }
        Ok((items, page < 40, false, Value::Null))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn taste_sampling_skips_stopwords_and_excluded() {
        let mut store = TasteStore::load(Path::new(""));
        let mut local = HashMap::new();
        local.insert("1girl".into(), 99.0);
        local.insert("cyberpunk".into(), 6.0);
        local.insert("white hair".into(), 5.0);
        local.insert("guro".into(), 20.0);
        local.insert("blue archive".into(), 8.0);
        store.set_local_tags(local);

        let excluded = ExcludedMatcher::from_list(&["guro".into()]);
        let mut rng = StdRng::seed_from_u64(42);
        for i in 0..20 {
            let seed = store.sample_booru_seed(&excluded, true, &mut rng, i).unwrap();
            assert_ne!(seed, "guro");
            assert_ne!(seed, "1girl");
        }
    }

    #[test]
    fn rerank_promotes_matching_unseen_and_diversifies_authors() {
        let mut store = TasteStore::load(Path::new(""));
        store.record_interaction(
            "pixiv",
            "100",
            "fav_artist",
            &["cyberpunk".into(), "neon".into()],
            "heart",
        );
        let seen_item = json!({"site":"danbooru","remote":"1","author":"other","popularity":500,"tags":[{"id":"cyberpunk","raw":"cyberpunk"}]});
        store.mark_seen(&[seen_item.clone()]);

        let fresh_match = json!({"site":"danbooru","remote":"2","author":"fav_artist","popularity":100,"tags":[{"id":"cyberpunk","raw":"cyberpunk"}]});
        let fresh_same_author_2 = json!({"site":"danbooru","remote":"3","author":"fav_artist","popularity":90,"tags":[{"id":"cyberpunk","raw":"cyberpunk"}]});
        let fresh_other = json!({"site":"danbooru","remote":"4","author":"artist_b","popularity":80,"tags":[{"id":"neon","raw":"neon"}]});

        let mut rng = StdRng::seed_from_u64(7);
        let ranked = store.score_and_rerank(
            vec![seen_item, fresh_same_author_2, fresh_other, fresh_match],
            &mut rng,
        );
        assert_eq!(ranked[0]["remote"], "2");
        // Second item must not be back-to-back same author while artist_b is available.
        assert_eq!(ranked[1]["author"], "artist_b");
        // Seen item should be demoted behind unseen matches.
        assert_eq!(ranked.last().unwrap()["remote"], "1");
    }
}
