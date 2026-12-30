//! Stage 3 Continuous Completion & Live Exact Site Verification Worker.
//!
//! Strictly implements Implementation Plan §4.1, §4.2, §4.3:
//! - Enforces per-site max 1 in-flight completion request and global max 2 in-flight.
//! - Checks at most 2 high-confidence candidate native forms per missing site per selection,
//!   preserving remaining candidates in the persistent queue.
//! - Verifies exact site usage evidence ONLY (Danbooru /tags.json + active /tag_aliases.json,
//!   Yande.re /tag.json exact name & !ambiguous, Safebooru exact DAPI s=tag, Pixiv exact
//!   s_mode=s_tag_full work verification + /ajax/search/tags metadata).
//! - Separates verified usage evidence from verified semantic equivalence.
//! - 24-hour negative cache invalidated immediately on new work discovery or explicit refresh.
//! - Never deletes valid existing mappings on transient network/rate-limit errors.

use super::*;
use crate::catalog::SiteId;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::Arc;
use tokio::sync::Semaphore;

const NEGATIVE_CACHE_TTL_SECS: i64 = 24 * 3600;
const MAX_CANDIDATES_PER_TURN: usize = 2;

pub(crate) struct CompletionCoordinator {
    global_slots: Arc<Semaphore>,
    site_slots: HashMap<SiteId, Arc<Semaphore>>,
    inflight_keys: Mutex<HashSet<String>>,
}

impl Default for CompletionCoordinator {
    fn default() -> Self {
        let mut site_slots = HashMap::new();
        for s in catalog::ALL_SITES {
            site_slots.insert(s, Arc::new(Semaphore::new(1)));
        }
        Self {
            global_slots: Arc::new(Semaphore::new(2)),
            site_slots,
            inflight_keys: Mutex::new(HashSet::new()),
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct VerifiedSiteProbe {
    pub raw_tag: String,
    pub site_tag_id: String,
    pub kind: String,
    pub post_count: i64,
    pub ambiguous: bool,
    pub evidence_type: String,
    pub evidence_ref: String,
    pub semantic_confirmed: bool,
    pub rule: String,
}

impl Engine {
    pub(crate) fn mapping_pending(&self, cid: &str, site: SiteId) -> bool {
        let key = format!("{}|{}", self.catalog.resolve_cid(cid), site.as_str());
        self.completion.inflight_keys.lock().unwrap().contains(&key)
    }

    /// Schedule non-blocking background completion for missing `(cid, site)` pairs (§4.2).
    pub(crate) fn schedule_missing_completions(
        self: &Arc<Self>,
        missing_cids: &[String],
        site: SiteId,
        reason: &str,
    ) {
        if missing_cids.is_empty() || self.cool_remaining_secs(site.as_str()).is_some() {
            return;
        }
        let settings = self.settings();
        if settings.disabled.iter().any(|d| d == site.as_str()) {
            return;
        }
        let visibility = "public".to_owned();
        for cid in missing_cids.iter().take(4) {
            let root_cid = self.catalog.resolve_cid(cid);
            // Skip if mapping already exists now
            if !self.catalog.forward_terms(&root_cid, site, false).primary_terms.is_empty() {
                continue;
            }
            let cands: Vec<String> = self
                .catalog
                .completion_candidates_for(&root_cid, site)
                .into_iter()
                .filter(|c| !self.catalog.is_negative_cached(site, c, &visibility))
                .collect();
            if cands.is_empty() {
                continue;
            }
            let inflight_key = format!("{}|{}", root_cid, site.as_str());
            {
                let mut guard = self.completion.inflight_keys.lock().unwrap();
                if !guard.insert(inflight_key.clone()) {
                    continue;
                }
            }
            let _ = self
                .catalog
                .enqueue_completion_task(&root_cid, site, &cands, &visibility, reason, 10);

            let engine = self.clone();
            let vis = visibility.clone();
            tokio::spawn(async move {
                let _ = engine
                    .run_single_completion(&root_cid, site, &cands, &vis)
                    .await;
                engine
                    .completion
                    .inflight_keys
                    .lock()
                    .unwrap()
                    .remove(&inflight_key);
            });
        }
    }

    /// Execute exact live verification for up to `MAX_CANDIDATES_PER_TURN` candidates on `site`.
    /// Also callable directly from `/tags/verify` for explicit user refresh or Stage 3 tests!
    pub(crate) async fn run_single_completion(
        &self,
        cid: &str,
        site: SiteId,
        candidates: &[String],
        visibility: &str,
    ) -> Result<Value> {
        let _global_permit = self.completion.global_slots.acquire().await?;
        let site_sem = self
            .completion
            .site_slots
            .get(&site)
            .cloned()
            .context("未知站点")?;
        let _site_permit = site_sem.acquire().await?;

        let concept = self.catalog.concept(cid);
        let expected_kind = concept.as_ref().map_or("unknown", |c| c.kind.as_str());
        let mut verified_terms: Vec<String> = Vec::new();
        let mut checked = 0usize;
        let mut errors: Vec<String> = Vec::new();

        for cand in candidates.iter().take(MAX_CANDIDATES_PER_TURN) {
            if self.catalog.is_negative_cached(site, cand, visibility) {
                continue;
            }
            checked += 1;
            match self.probe_exact_site_tag(site, cand, expected_kind).await {
                Ok(Some(probe)) => {
                    let committed_cid = self.catalog.commit_verified_completion(
                        cid,
                        site,
                        &probe.raw_tag,
                        &probe.site_tag_id,
                        &probe.kind,
                        probe.post_count,
                        probe.ambiguous,
                        &probe.evidence_type,
                        &probe.evidence_ref,
                        visibility,
                        probe.semantic_confirmed,
                        &probe.rule,
                    )?;
                    if committed_cid == self.catalog.resolve_cid(cid) {
                        verified_terms.push(probe.raw_tag);
                    }
                }
                Ok(None) => {
                    self.catalog.mark_negative_cache(
                        site,
                        cand,
                        visibility,
                        NEGATIVE_CACHE_TTL_SECS,
                    );
                }
                Err(e) => {
                    // Transient error: do NOT negative-cache and do NOT delete existing valid mappings!
                    errors.push(format!("{e:#}"));
                }
            }
        }

        Ok(json!({
            "cid": self.catalog.resolve_cid(cid),
            "site": site.as_str(),
            "checked": checked,
            "verifiedTerms": verified_terms,
            "catalogRevision": self.catalog.revision(),
            "errors": errors,
        }))
    }

    /// Exact site-specific verification probe (§4.2 #3).
    pub(crate) async fn probe_exact_site_tag(
        &self,
        site: SiteId,
        candidate: &str,
        expected_kind: &str,
    ) -> Result<Option<VerifiedSiteProbe>> {
        let cand = candidate.trim();
        if cand.is_empty() {
            return Ok(None);
        }
        match site {
            SiteId::Danbooru => self.probe_danbooru_exact(cand, expected_kind).await,
            SiteId::Yandere => self.probe_yandere_exact(cand, expected_kind).await,
            SiteId::Safebooru => self.probe_safebooru_exact(cand, expected_kind).await,
            SiteId::Pixiv => self.probe_pixiv_exact(cand, expected_kind).await,
        }
    }

    async fn probe_danbooru_exact(
        &self,
        cand: &str,
        expected_kind: &str,
    ) -> Result<Option<VerifiedSiteProbe>> {
        let mut url = Url::parse("https://danbooru.donmai.us/tags.json?limit=5")?;
        url.query_pairs_mut().append_pair("search[name]", cand);
        let bytes = self.fetch("danbooru", url, true, 1 << 20, None).await?;
        let arr: Vec<Value> = serde_json::from_slice(&bytes)?;
        if let Some(hit) = arr
            .iter()
            .find(|r| field(r, "name").eq_ignore_ascii_case(cand) && number(&r["post_count"]) > 0)
        {
            let kind = match number(&hit["category"]) {
                1 => "artist",
                3 => "copyright",
                4 => "character",
                5 => "meta",
                _ => "general",
            };
            let kind_ok = expected_kind == "unknown" || expected_kind == kind;
            return Ok(Some(VerifiedSiteProbe {
                raw_tag: field(hit, "name").to_owned(),
                site_tag_id: number(&hit["id"]).to_string(),
                kind: kind.to_owned(),
                post_count: number(&hit["post_count"]),
                ambiguous: false,
                evidence_type: "live_site_tag_api".into(),
                evidence_ref: format!("danbooru:tag:{}", number(&hit["id"])),
                semantic_confirmed: kind_ok,
                rule: "R_COMPLETION_DANBOORU_EXACT".into(),
            }));
        }
        // Fallback: check active official Danbooru alias redirect (e.g. china_dress -> qipao)
        let mut aurl = Url::parse(
            "https://danbooru.donmai.us/tag_aliases.json?search[status]=active&limit=1",
        )?;
        aurl.query_pairs_mut()
            .append_pair("search[antecedent_name]", cand);
        if let Ok(ab) = self.fetch("danbooru", aurl, true, 512 * 1024, None).await
            && let Ok(aarr) = serde_json::from_slice::<Vec<Value>>(&ab)
            && let Some(first) = aarr.first()
        {
            let target = field(first, "consequent_name");
            if !target.is_empty() && !target.eq_ignore_ascii_case(cand) {
                return Box::pin(self.probe_danbooru_exact(target, expected_kind)).await;
            }
        }
        Ok(None)
    }

    async fn probe_yandere_exact(
        &self,
        cand: &str,
        expected_kind: &str,
    ) -> Result<Option<VerifiedSiteProbe>> {
        let mut url = Url::parse("https://yande.re/tag.json?order=count&limit=20")?;
        url.query_pairs_mut().append_pair("name", cand);
        let bytes = self.fetch("yandere", url, true, 1 << 20, None).await?;
        let arr: Vec<Value> = serde_json::from_slice(&bytes)?;
        if let Some(hit) = arr
            .iter()
            .find(|r| field(r, "name").eq_ignore_ascii_case(cand) && number(&r["count"]) > 0)
        {
            let kind = match number(&hit["type"]) {
                1 => "artist",
                3 => "copyright",
                4 => "character",
                5 => "circle",
                6 => "meta",
                _ => "general",
            };
            let ambiguous = hit["ambiguous"] == true;
            let kind_ok = !ambiguous
                && (expected_kind == "unknown"
                    || expected_kind == kind
                    || (expected_kind == "artist" && kind == "circle"));
            return Ok(Some(VerifiedSiteProbe {
                raw_tag: field(hit, "name").to_owned(),
                site_tag_id: number(&hit["id"]).to_string(),
                kind: kind.to_owned(),
                post_count: number(&hit["count"]),
                ambiguous,
                evidence_type: "live_site_tag_api".into(),
                evidence_ref: format!("yandere:tag:{}", number(&hit["id"])),
                semantic_confirmed: kind_ok,
                rule: "R_COMPLETION_YANDERE_EXACT".into(),
            }));
        }
        Ok(None)
    }

    async fn probe_safebooru_exact(
        &self,
        cand: &str,
        expected_kind: &str,
    ) -> Result<Option<VerifiedSiteProbe>> {
        let mut url = Url::parse("https://safebooru.org/index.php?page=dapi&s=tag&q=index")?;
        url.query_pairs_mut().append_pair("name", cand);
        let bytes = self.fetch("safebooru", url, true, 1 << 20, None).await?;
        let text = String::from_utf8_lossy(&bytes);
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
            let Some(name) = attr("name") else {
                continue;
            };
            if !name.eq_ignore_ascii_case(cand) {
                continue;
            }
            let count = attr("count")
                .and_then(|c| c.parse::<i64>().ok())
                .unwrap_or(0);
            if count <= 0 {
                continue;
            }
            let tag_id = attr("id").unwrap_or_default();
            let ambiguous = attr("ambiguous").as_deref() == Some("true");
            let kind = match attr("type").and_then(|t| t.parse::<i64>().ok()).unwrap_or(0) {
                1 => "artist",
                3 => "copyright",
                4 => "character",
                5 => "meta",
                _ => "general",
            };
            let kind_ok = !ambiguous && (expected_kind == "unknown" || expected_kind == kind);
            return Ok(Some(VerifiedSiteProbe {
                raw_tag: name,
                site_tag_id: tag_id.clone(),
                kind: kind.to_owned(),
                post_count: count,
                ambiguous,
                evidence_type: "live_site_tag_api".into(),
                evidence_ref: format!("safebooru:tag:{tag_id}"),
                semantic_confirmed: kind_ok,
                rule: "R_COMPLETION_SAFEBOORU_EXACT".into(),
            }));
        }
        Ok(None)
    }

    async fn probe_pixiv_exact(
        &self,
        cand: &str,
        expected_kind: &str,
    ) -> Result<Option<VerifiedSiteProbe>> {
        let mut url = Url::parse("https://www.pixiv.net/ajax/search/artworks/")?;
        {
            let mut segs = url.path_segments_mut().map_err(|_| anyhow!("无效 URL"))?;
            segs.push(cand);
        }
        url.query_pairs_mut().extend_pairs([
            ("word", cand),
            ("order", "date_d"),
            ("mode", "all"),
            ("p", "1"),
            ("s_mode", "s_tag_full"),
            ("type", "all"),
        ]);
        let bytes = self.fetch("pixiv", url, true, 4 << 20, None).await?;
        let v: Value = serde_json::from_slice(&bytes)?;
        let im = &v["body"]["illustManga"];
        let total = number(&im["total"]);
        let mut sample_id = String::new();
        if let Some(arr) = im["data"].as_array() {
            for item in arr {
                let id_str = field(item, "id");
                if id_str.is_empty() {
                    continue;
                }
                let exact_hit = item["tags"]
                    .as_array()
                    .is_some_and(|tags| tags.iter().any(|t| t.as_str() == Some(cand)));
                if exact_hit {
                    sample_id = id_str.to_owned();
                    break;
                }
            }
        }
        if total <= 0 && sample_id.is_empty() {
            return Ok(None);
        }
        // Usage evidence confirmed on live Pixiv!
        // Candidate came from concept's verified Japanese aliases / wiki other_names, so confirm
        // semantic match when not a conflicting artist/meta kind.
        let semantic_confirmed = expected_kind != "artist";
        Ok(Some(VerifiedSiteProbe {
            raw_tag: cand.to_owned(),
            site_tag_id: String::new(),
            kind: if expected_kind == "unknown" {
                "general".into()
            } else {
                expected_kind.to_owned()
            },
            post_count: total.max(1),
            ambiguous: false,
            evidence_type: "live_pixiv_s_tag_full".into(),
            evidence_ref: format!(
                "pixiv:exact:{}",
                if sample_id.is_empty() {
                    total.to_string()
                } else {
                    sample_id
                }
            ),
            semantic_confirmed,
            rule: "R_COMPLETION_PIXIV_EXACT".into(),
        }))
    }
}
