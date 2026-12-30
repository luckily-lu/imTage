//! Unified 4-site query expression, conflict resolution, multi-branch per-site planner,
//! strict tri-state work verifier, pagination state, and incremental related-tag accumulator.
//!
//! Strictly implements Implementation Plan §5.1, §5.2, §5.3, §6.2:
//! - Provenance (`origin_site`, `origin_raw`) is strictly separated from site restriction (`site_scope`).
//! - Per-item `include_hyponyms` expansion uses the approved acyclic `narrower` DAG only.
//! - Tri-state work verification (`Satisfied | Violated | InsufficientInfo`) relies ONLY on the
//!   site's actual returned tags (NEVER title/description/image inference!). Works with
//!   `tags_complete == false` are NEVER passed early.
//! - Multi-branch planner covers ALL valid synonym / OR / hyponym branches without silent truncation
//!   or negative-tag budget starvation, scheduling branches round-robin with duplicate-page guards.

use crate::catalog::{CatalogTagView, SiteId, UnifiedCatalog, norm_tag_key};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TagRef {
    /// Unified concept ID (e.g. `c_...`). When absent, resolved via `native_raw` / `id`.
    pub cid: String,
    /// Backward-compatible legacy tag ID.
    pub id: String,
    /// Exact native raw tag (provenance or native-only).
    pub raw: String,
    /// Display name (UI convenience; never controls semantics!).
    pub name: String,
    /// Explicit single-site restriction (ONLY for explicit single-site filter, legacy single-site
    /// bookmark/exclusion, or unmapped native-only tag). `None` means ALL selected sites!
    pub site_scope: Option<String>,
    /// Where the user clicked this tag (provenance ONLY — NEVER restricts target sites!).
    pub origin_site: Option<String>,
    pub origin_raw: Option<String>,
    /// Per-condition hyponym expansion toggle (default `false`!).
    pub include_hyponyms: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct FilterGroup {
    pub items: Vec<TagRef>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct GlobalExclusionRule {
    pub cid: String,
    pub raw: String,
    pub name: String,
    /// Preserves legacy single-site scope on upgrade (`Some("danbooru")` vs `None` for all sites).
    pub site_scope: Option<String>,
    pub include_hyponyms: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct QueryExpr {
    /// Every group must match; within a group, at least one TagRef must match (OR).
    pub required_groups: Vec<FilterGroup>,
    /// None may match (evaluated last; overrides positive matches).
    pub excluded: Vec<TagRef>,
    /// Explicit free-text or site-syntax terms (kept separate from tag-search drafts!).
    pub free_terms: Vec<String>,
    /// Global exclusion rules with explicit site scope & hyponym flag.
    pub global_excluded: Vec<GlobalExclusionRule>,
}

#[derive(Clone, Debug)]
pub struct ResolvedCondition {
    pub primary_cid: Option<String>,
    /// All allowed concept IDs (primary_cid + approved hyponyms if `include_hyponyms == true`).
    pub allowed_cids: BTreeSet<String>,
    /// Explicit single-site scope if restricted.
    pub site_scope: Option<SiteId>,
    /// Exact native raw fallback (used when unmapped on catalog or explicit native-only).
    pub native_raw: Option<String>,
    pub include_hyponyms: bool,
    pub expanded_hyponym_cids: Vec<String>,
    pub display_name: String,
}

#[derive(Clone, Debug)]
pub struct CanonicalQuery {
    pub fingerprint: String,
    pub catalog_revision: u64,
    pub required_groups: Vec<Vec<ResolvedCondition>>,
    pub excluded: Vec<ResolvedCondition>,
    pub free_terms: Vec<String>,
    /// Explicit user-visible conflict explanations (e.g., required group completely excluded).
    pub conflicts: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MatchVerdict {
    Satisfied,
    Violated(String),
    InsufficientInfo(String),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SitePlanStatus {
    Executable,
    PartialOrCoverage,
    MissingMapping,
    Restricted,
    Conflict,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryBranch {
    pub branch_id: String,
    /// Exact upstream query tokens to send to the site API for this branch.
    pub server_tokens: Vec<String>,
    /// Indices of required_groups fully guaranteed by `server_tokens` (still client-verified!).
    pub covered_groups: Vec<usize>,
    /// True if client-side verification must still filter remaining conditions/exclusions.
    pub needs_client_filter: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SiteQueryPlan {
    pub site: SiteId,
    /// Groups with native terms, including those over the server token budget.
    pub matched_groups: Vec<usize>,
    pub status: SitePlanStatus,
    pub reason: String,
    pub branches: Vec<QueryBranch>,
    pub missing_cids: Vec<String>,
    pub missing_exclusion_cids: Vec<String>,
    pub server_tag_budget: usize,
}

impl SiteQueryPlan {
    pub fn signature(&self, fingerprint: &str, sort: &str) -> String {
        let tokens: Vec<_> = self.branches.iter().map(|b| &b.server_tokens).collect();
        let bytes = serde_json::to_vec(&(fingerprint, sort, &self.matched_groups, tokens)).unwrap();
        hex::encode(&Sha256::digest(bytes)[..12])
    }
}

impl QueryExpr {
    /// Parse a QueryExpr from JSON payload, with full backward compatibility for legacy
    /// string `q` queries when `expr` is not provided.
    pub fn from_request_value(data: &Value, catalog: &UnifiedCatalog) -> Self {
        if let Some(expr_val) = data.get("expr").filter(|v| v.is_object())
            && let Ok(parsed) = serde_json::from_value::<QueryExpr>(expr_val.clone())
        {
            return parsed;
        }
        // Backward compatibility: parse legacy flat `q` string into structured TagRefs + free_terms
        let raw_q = data["q"].as_str().unwrap_or("").trim();
        if raw_q.is_empty() {
            return Self::default();
        }
        let origin_site = data["site"].as_str().map(str::to_owned);
        let mut expr = Self::default();
        for tok in raw_q.split_whitespace().take(32) {
            let neg = tok.starts_with('-') && tok.len() > 1;
            let body = if neg { tok.trim_start_matches('-') } else { tok };
            if body.is_empty() {
                continue;
            }
            if body.contains(':') || body.contains('*') || body.starts_with('~') {
                expr.free_terms.push(tok.to_owned());
                continue;
            }
            let resolved = catalog.resolve_input(body, origin_site.as_deref().and_then(SiteId::parse));
            let tref = if let Some(first) = resolved.first() {
                TagRef {
                    cid: first.cid.clone(),
                    id: first.cid.clone(),
                    raw: body.to_owned(),
                    name: first.name.clone(),
                    site_scope: None,
                    origin_site: origin_site.clone(),
                    origin_raw: Some(body.to_owned()),
                    include_hyponyms: false,
                }
            } else {
                TagRef {
                    cid: String::new(),
                    id: body.to_owned(),
                    raw: body.to_owned(),
                    name: body.to_owned(),
                    site_scope: None,
                    origin_site: origin_site.clone(),
                    origin_raw: Some(body.to_owned()),
                    include_hyponyms: false,
                }
            };
            if neg {
                expr.excluded.push(tref);
            } else {
                expr.required_groups.push(FilterGroup { items: vec![tref] });
            }
        }
        expr
    }

    pub fn is_empty(&self) -> bool {
        self.required_groups.iter().all(|g| g.items.is_empty())
            && self.excluded.is_empty()
            && self.free_terms.is_empty()
    }

    pub fn canonicalize(&self, catalog: &UnifiedCatalog) -> CanonicalQuery {
        let rev = catalog.revision();

        let resolve_ref = |t: &TagRef| -> ResolvedCondition {
            let scope = t.site_scope.as_deref().and_then(SiteId::parse);
            let origin = t.origin_site.as_deref().and_then(SiteId::parse);
            let mut primary_cid = if !t.cid.trim().is_empty() {
                let r = catalog.resolve_cid(t.cid.trim());
                catalog.concept(&r).map(|_| r)
            } else {
                None
            };
            if primary_cid.is_none() {
                let lookup_term = if !t.raw.trim().is_empty() {
                    t.raw.trim()
                } else if !t.id.trim().is_empty() {
                    t.id.trim()
                } else {
                    t.name.trim()
                };
                if let Some(s) = scope.or(origin) {
                    primary_cid = catalog.resolve_site_raw(s, lookup_term);
                }
                if primary_cid.is_none() {
                    let hits = catalog.resolve_input(lookup_term, scope.or(origin));
                    if let Some(first) = hits.first() {
                        primary_cid = Some(first.cid.clone());
                    }
                }
            }

            let mut allowed_cids = BTreeSet::new();
            let mut expanded_hyponym_cids = Vec::new();
            if let Some(ref cid) = primary_cid {
                allowed_cids.insert(cid.clone());
                if t.include_hyponyms {
                    let hyps = catalog.hyponym_views(cid);
                    for h in hyps {
                        if allowed_cids.insert(h.cid.clone()) {
                            expanded_hyponym_cids.push(h.cid);
                        }
                    }
                }
            }
            let display_name = primary_cid
                .as_deref()
                .and_then(|cid| catalog.concept(cid).map(|c| c.primary_zh))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| {
                    if !t.name.is_empty() {
                        t.name.clone()
                    } else if !t.raw.is_empty() {
                        t.raw.clone()
                    } else {
                        t.id.clone()
                    }
                });
            let native_raw = if !t.raw.trim().is_empty() {
                Some(t.raw.trim().to_owned())
            } else if !t.id.trim().is_empty() && !t.id.starts_with("c_") {
                Some(t.id.trim().to_owned())
            } else {
                None
            };
            ResolvedCondition {
                primary_cid,
                allowed_cids,
                site_scope: scope,
                native_raw,
                include_hyponyms: t.include_hyponyms,
                expanded_hyponym_cids,
                display_name,
            }
        };

        // 1. Canonicalize & deduplicate required groups
        let mut req_groups: Vec<Vec<ResolvedCondition>> = Vec::new();
        for grp in &self.required_groups {
            let mut deduped: Vec<ResolvedCondition> = Vec::new();
            let mut seen_keys: HashSet<(Option<String>, Option<SiteId>, Option<String>, bool)> =
                HashSet::new();
            for item in &grp.items {
                let rc = resolve_ref(item);
                let key = (
                    rc.primary_cid.clone(),
                    rc.site_scope,
                    rc.primary_cid.is_none().then(|| rc.native_raw.clone()).flatten(),
                    rc.include_hyponyms,
                );
                if seen_keys.insert(key) {
                    deduped.push(rc);
                }
            }
            if !deduped.is_empty() {
                req_groups.push(deduped);
            }
        }

        // 2. Canonicalize local + global exclusions
        let mut excluded: Vec<ResolvedCondition> = Vec::new();
        let mut seen_exc = HashSet::new();
        for item in &self.excluded {
            let rc = resolve_ref(item);
            let k = (
                rc.primary_cid.clone(),
                rc.site_scope,
                rc.native_raw.clone(),
                rc.include_hyponyms,
            );
            if seen_exc.insert(k) {
                excluded.push(rc);
            }
        }
        for ge in &self.global_excluded {
            let tref = TagRef {
                cid: ge.cid.clone(),
                id: ge.raw.clone(),
                raw: ge.raw.clone(),
                name: ge.name.clone(),
                site_scope: ge.site_scope.clone(),
                origin_site: None,
                origin_raw: None,
                include_hyponyms: ge.include_hyponyms,
            };
            let rc = resolve_ref(&tref);
            let k = (
                rc.primary_cid.clone(),
                rc.site_scope,
                rc.native_raw.clone(),
                rc.include_hyponyms,
            );
            if seen_exc.insert(k) {
                excluded.push(rc);
            }
        }

        // 3. Detect explicit include-vs-exclude conflicts (§5.1):
        //    If EVERY branch in a required group is completely subsumed by an unscoped exclusion,
        //    report explicit conflict and halt wasted site queries!
        let mut global_excluded_cids: HashSet<&str> = HashSet::new();
        for ex in &excluded {
            if ex.site_scope.is_none() {
                for cid in &ex.allowed_cids {
                    global_excluded_cids.insert(cid.as_str());
                }
            }
        }
        let mut conflicts = Vec::new();
        for grp in &req_groups {
            let all_subsumed = !grp.is_empty()
                && grp.iter().all(|rc| {
                    !rc.allowed_cids.is_empty()
                        && rc
                            .allowed_cids
                            .iter()
                            .all(|c| global_excluded_cids.contains(c.as_str()))
                });
            if all_subsumed {
                let names: Vec<&str> = grp.iter().map(|r| r.display_name.as_str()).collect();
                conflicts.push(format!(
                    "必选条件「{}」与排除条件完全冲突，无法同时满足",
                    names.join(" 或 ")
                ));
            }
        }

        // 4. Deterministic fingerprint (independent of UI click order or origin provenance!)
        let mut fp_parts: Vec<String> = Vec::new();
        for grp in &req_groups {
            let mut g_parts: Vec<String> = grp
                .iter()
                .map(|r| {
                    format!(
                        "{:?}:{:?}:{:?}:{}",
                        r.primary_cid, r.site_scope, r.native_raw, r.include_hyponyms
                    )
                })
                .collect();
            g_parts.sort();
            fp_parts.push(format!("AND({})", g_parts.join("|")));
        }
        fp_parts.sort();
        let mut e_parts: Vec<String> = excluded
            .iter()
            .map(|r| {
                format!(
                    "NOT({:?}:{:?}:{:?}:{})",
                    r.primary_cid, r.site_scope, r.native_raw, r.include_hyponyms
                )
            })
            .collect();
        e_parts.sort();
        fp_parts.extend(e_parts);
        let mut free_sorted = self.free_terms.clone();
        free_sorted.sort();
        fp_parts.extend(free_sorted);
        let fp = hex::encode(&Sha256::digest(fp_parts.join(";"))[..12]);

        CanonicalQuery {
            fingerprint: fp,
            catalog_revision: rev,
            required_groups: req_groups,
            excluded,
            free_terms: self.free_terms.clone(),
            conflicts,
        }
    }
}

impl CanonicalQuery {
    /// Strict tri-state work verifier (§5.2):
    /// Verifies a single artwork using ONLY its site raw tags mapped through the frozen catalog!
    /// NEVER uses title/description/image heuristics.
    /// NEVER allows incomplete-tag works to pass when any tag condition or exclusion is active.
    pub fn verify_work(
        &self,
        catalog: &UnifiedCatalog,
        site: SiteId,
        raw_tags: &[String],
        tags_complete: bool,
    ) -> MatchVerdict {
        if !self.conflicts.is_empty() {
            return MatchVerdict::Violated(self.conflicts[0].clone());
        }
        let has_any_tag_rule = !self.required_groups.is_empty() || !self.excluded.is_empty();
        if !tags_complete && has_any_tag_rule {
            return MatchVerdict::InsufficientInfo("作品标签列表不完整，待补全详情核验".into());
        }

        // Map raw_tags on `site` via reverse index into unified concept IDs + normalized raw set
        let mut work_cids: HashSet<String> = HashSet::new();
        let mut work_raw_norm: HashSet<String> = HashSet::new();
        for raw in raw_tags {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            work_raw_norm.insert(norm_tag_key(trimmed));
            work_raw_norm.insert(trimmed.to_lowercase());
            if let Some(cid) = catalog.resolve_site_raw(site, trimmed) {
                work_cids.insert(cid);
            }
        }

        let cond_matches = |rc: &ResolvedCondition| -> bool {
            if let Some(scope) = rc.site_scope
                && scope != site
            {
                return false;
            }
            if !rc.allowed_cids.is_empty() {
                if rc.allowed_cids.iter().any(|c| work_cids.contains(c)) {
                    return true;
                }
                // Also check site-native terms of allowed_cids in case of case variance
                for cid in &rc.allowed_cids {
                    let fwd = catalog.forward_terms(cid, site, false);
                    if fwd
                        .primary_terms
                        .iter()
                        .any(|t| work_raw_norm.contains(&t.to_lowercase()))
                    {
                        return true;
                    }
                }
                return false;
            }
            if let Some(ref nr) = rc.native_raw {
                let low = nr.to_lowercase();
                let nk = norm_tag_key(nr);
                return work_raw_norm.contains(&low) || work_raw_norm.contains(&nk);
            }
            false
        };

        // 1. Evaluate ALL exclusions first (exclusion always wins!).
        for ex in &self.excluded {
            if let Some(scope) = ex.site_scope
                && scope != site
            {
                continue;
            }
            if cond_matches(ex) {
                return MatchVerdict::Violated(format!("命中排除标签「{}」", ex.display_name));
            }
            // §5.2 #2: Even when an excluded concept has no verified active mapping on `site`,
            // still reject any work whose exact raw tag matches the exclusion's native raw text
            // (meanwhile `plan_for_site` queues `missing_exclusion_cids` for Stage 3 verification
            // without blocking unrelated works on sites that genuinely lack the excluded tag,
            // e.g. Yande.re which deleted `long_hair` / `blue_eyes`).
            if let Some(ref nr) = ex.native_raw {
                let low = nr.to_lowercase();
                let nk = norm_tag_key(nr);
                if work_raw_norm.contains(&low) || work_raw_norm.contains(&nk) {
                    return MatchVerdict::Violated(format!("命中排除标签「{}」", ex.display_name));
                }
            }
        }

        // 2. Evaluate EVERY required group (every group must have >= 1 match).
        for grp in &self.required_groups {
            let group_hit = grp.iter().any(cond_matches);
            if !group_hit {
                let names: Vec<&str> = grp.iter().map(|r| r.display_name.as_str()).collect();
                return MatchVerdict::Violated(format!("缺少必选条件「{}」", names.join(" 或 ")));
            }
        }

        MatchVerdict::Satisfied
    }

    /// Build a complete, non-truncating multi-branch query plan for `site` respecting `server_tag_budget` (§5.3).
    pub fn plan_for_site(
        &self,
        catalog: &UnifiedCatalog,
        site: SiteId,
        server_tag_budget: usize,
        restricted_reason: Option<String>,
    ) -> SiteQueryPlan {
        if let Some(reason) = restricted_reason {
            return SiteQueryPlan {
                site,
                status: SitePlanStatus::Restricted,
                matched_groups: vec![],
                reason,
                branches: Vec::new(),
                missing_cids: Vec::new(),
                missing_exclusion_cids: Vec::new(),
                server_tag_budget,
            };
        }
        if !self.conflicts.is_empty() {
            return SiteQueryPlan {
                site,
                status: SitePlanStatus::Conflict,
                matched_groups: vec![],
                reason: self.conflicts[0].clone(),
                branches: Vec::new(),
                missing_cids: Vec::new(),
                missing_exclusion_cids: Vec::new(),
                server_tag_budget,
            };
        }

        // Resolve missing exclusion mappings so Stage 3 completion can verify them
        let mut missing_exclusion_cids = Vec::new();
        for ex in &self.excluded {
            if ex.site_scope.is_some_and(|s| s != site) {
                continue;
            }
            if let Some(ref cid) = ex.primary_cid {
                let fwd = catalog.forward_terms(cid, site, ex.include_hyponyms);
                if fwd.all_terms.is_empty() && !missing_exclusion_cids.contains(cid) {
                    missing_exclusion_cids.push(cid.clone());
                }
            }
        }

        if self.required_groups.is_empty() {
            // Free-text or exclude-only query
            let mut toks = Vec::new();
            for ft in &self.free_terms {
                if toks.len() < server_tag_budget {
                    toks.push(ft.clone());
                }
            }
            return SiteQueryPlan {
                site,
                status: SitePlanStatus::Executable,
                matched_groups: vec![],
                reason: String::new(),
                branches: vec![QueryBranch {
                    branch_id: format!("{}:b0", site.as_str()),
                    server_tokens: toks,
                    covered_groups: Vec::new(),
                    needs_client_filter: !self.excluded.is_empty(),
                }],
                missing_cids: Vec::new(),
                missing_exclusion_cids,
                server_tag_budget,
            };
        }

        // For each required group, gather executable native terms on `site` + track missing concepts
        let mut group_terms: Vec<(usize, Vec<String>, i64)> = Vec::new(); // (group_idx, terms, min_count)
        let mut missing_cids: Vec<String> = Vec::new();
        let mut partial_or = false;
        let mut missing_names = Vec::new();

        for (gidx, grp) in self.required_groups.iter().enumerate() {
            let mut terms_for_group: Vec<String> = Vec::new();
            let mut seen_t: HashSet<String> = HashSet::new();
            let mut group_missing: Vec<String> = Vec::new();
            let mut best_min_count = i64::MAX;

            for rc in grp {
                if let Some(scope) = rc.site_scope
                    && scope != site
                {
                    continue;
                }
                if let Some(ref cid) = rc.primary_cid {
                    let fwd = catalog.forward_terms(cid, site, rc.include_hyponyms);
                    if fwd.all_terms.is_empty() {
                        if !group_missing.contains(cid) {
                            group_missing.push(cid.clone());
                        }
                    } else {
                        if fwd.post_count > 0 {
                            best_min_count = best_min_count.min(fwd.post_count);
                        } else if let Some(c) = catalog.concept(cid) {
                            best_min_count = best_min_count.min(c.rank_score.max(1));
                        }
                        for t in fwd.all_terms {
                            if seen_t.insert(t.to_lowercase()) {
                                terms_for_group.push(t);
                            }
                        }
                    }
                } else if let Some(ref nr) = rc.native_raw {
                    // Explicit native-only term (e.g. newly entered raw tag)
                    if seen_t.insert(nr.to_lowercase()) {
                        terms_for_group.push(nr.clone());
                        best_min_count = best_min_count.min(100);
                    }
                }
            }

            if !group_missing.is_empty() {
                partial_or = true;
                for mc in group_missing {
                    if !missing_cids.contains(&mc) {
                        missing_cids.push(mc);
                    }
                }
            }
            if terms_for_group.is_empty() {
                missing_names.push(grp.iter().map(|r| r.display_name.as_str()).collect::<Vec<_>>().join(" 或 "));
            } else {
                group_terms.push((gidx, terms_for_group, best_min_count));
            }
        }

        let matched_groups: Vec<_> = group_terms.iter().map(|g| g.0).collect();
        if matched_groups.is_empty() {
            return SiteQueryPlan {
                site,
                matched_groups,
                status: SitePlanStatus::MissingMapping,
                reason: format!("没有可用的对应标签（{}），本次已跳过", missing_names.join("、")),
                branches: Vec::new(),
                missing_cids,
                missing_exclusion_cids,
                server_tag_budget,
            };
        }

        // Order groups by: single-term groups first (rarest first), then multi-term (OR / multi-synonym / hyponym) groups
        group_terms.sort_by_key(|(gidx, terms, min_cnt)| (terms.len() > 1, terms.len(), *min_cnt, *gidx));

        let single_groups: Vec<&(usize, Vec<String>, i64)> =
            group_terms.iter().filter(|(_, t, _)| t.len() == 1).collect();
        let multi_groups: Vec<&(usize, Vec<String>, i64)> =
            group_terms.iter().filter(|(_, t, _)| t.len() > 1).collect();

        let budget = server_tag_budget.max(1);
        let mut branches: Vec<QueryBranch> = Vec::new();

        // Strategy (§5.3):
        // Case 1: Only single-term required groups -> pick up to `budget` rarest groups for 1 branch,
        //         client-verifying any overflow groups + exclusions.
        if multi_groups.is_empty() {
            let mut toks = Vec::new();
            let mut covered = Vec::new();
            for (gidx, terms, _) in single_groups.iter().take(budget) {
                toks.push(terms[0].clone());
                covered.push(*gidx);
            }
            let needs_client = covered.len() < matched_groups.len() || !self.excluded.is_empty();
            branches.push(QueryBranch {
                branch_id: format!("{}:b0", site.as_str()),
                server_tokens: toks,
                covered_groups: covered,
                needs_client_filter: needs_client,
            });
        } else if !single_groups.is_empty() && budget == 1 {
            // Budget=1 with a common necessary single-term anchor (e.g. `(A OR B) AND C` where C is single-term):
            // Anchor on rarest single-term C and strictly verify `(A OR B)` client-side!
            let (gidx, terms, _) = single_groups[0];
            branches.push(QueryBranch {
                branch_id: format!("{}:anchor0", site.as_str()),
                server_tokens: vec![terms[0].clone()],
                covered_groups: vec![*gidx],
                needs_client_filter: true,
            });
        } else {
            // Expand the smallest multi-term group into explicit parallel/round-robin branches,
            // pairing each branch with up to `budget - 1` rarest single-term anchors!
            // Cap explicit branch fan-out at 16 (preferring single-term anchor fallback if hyponym expansion > 16).
            let (mg_idx, mg_terms, _) = multi_groups[0];
            if mg_terms.len() > 16 && !single_groups.is_empty() {
                let mut toks = Vec::new();
                let mut covered = Vec::new();
                for (gidx, terms, _) in single_groups.iter().take(budget) {
                    toks.push(terms[0].clone());
                    covered.push(*gidx);
                }
                branches.push(QueryBranch {
                    branch_id: format!("{}:anchor_wide", site.as_str()),
                    server_tokens: toks,
                    covered_groups: covered,
                    needs_client_filter: true,
                });
            } else {
                let anchor_slots = budget.saturating_sub(1);
                let anchor_toks: Vec<(usize, String)> = single_groups
                    .iter()
                    .take(anchor_slots)
                    .map(|(gidx, terms, _)| (*gidx, terms[0].clone()))
                    .collect();
                for (b_idx, term) in mg_terms.iter().enumerate() {
                    let mut toks = Vec::with_capacity(1 + anchor_toks.len());
                    let mut covered = Vec::with_capacity(1 + anchor_toks.len());
                    toks.push(term.clone());
                    covered.push(*mg_idx);
                    for (ag, at) in &anchor_toks {
                        toks.push(at.clone());
                        covered.push(*ag);
                    }
                    let needs_client =
                        covered.len() < matched_groups.len() || !self.excluded.is_empty() || !self.free_terms.is_empty();
                    branches.push(QueryBranch {
                        branch_id: format!("{}:b{b_idx}", site.as_str()),
                        server_tokens: toks,
                        covered_groups: covered,
                        needs_client_filter: needs_client,
                    });
                }
            }
        }

        // Append free_terms into available server slots without displacing required positive tags
        for b in &mut branches {
            for ft in &self.free_terms {
                if b.server_tokens.len() < budget && !b.server_tokens.contains(ft) {
                    b.server_tokens.push(ft.clone());
                }
            }
        }

        // Append negative server tokens ONLY into remaining spare slots (never crowding out positive tags!)
        // On Booru sites (not Pixiv free), spare slots accelerate server filtering while client verifier still guarantees exactness.
        if site != SiteId::Pixiv {
            for b in &mut branches {
                for ex in &self.excluded {
                    if b.server_tokens.len() >= budget {
                        break;
                    }
                    if ex.site_scope.is_some_and(|s| s != site) {
                        continue;
                    }
                    if let Some(ref cid) = ex.primary_cid {
                        let fwd = catalog.forward_terms(cid, site, false);
                        if fwd.primary_terms.len() == 1 && !ex.include_hyponyms {
                            let neg_tok = format!("-{}", fwd.primary_terms[0]);
                            if !b.server_tokens.contains(&neg_tok) {
                                b.server_tokens.push(neg_tok);
                            }
                        }
                    }
                }
            }
        }

        SiteQueryPlan {
            site,
            matched_groups,
            status: if partial_or || !missing_names.is_empty() {
                SitePlanStatus::PartialOrCoverage
            } else {
                SitePlanStatus::Executable
            },
            reason: if !missing_names.is_empty() {
                format!("按可用的 {}/{} 组条件筛选，缺少「{}」", group_terms.len(), self.required_groups.len(), missing_names.join("、"))
            } else if partial_or {
                "部分任选标签在本站不可用，已搜索其余选项".into()
            } else {
                String::new()
            },
            branches,
            missing_cids,
            missing_exclusion_cids,
            server_tag_budget,
        }
    }
}

/// Server-side multi-branch pagination cursor state (§5.3).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchCursor {
    pub branch_id: String,
    pub server_tokens: Vec<String>,
    pub page: i64,
    pub upstream_cursor: String,
    pub exhausted: bool,
    pub last_page_sig: String,
    pub dup_page_streak: u8,
    pub executed_pages: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SitePaginationState {
    pub site: SiteId,
    pub expr_fingerprint: String,
    pub catalog_revision: u64,
    pub branches: Vec<BranchCursor>,
    pub next_branch_idx: usize,
    pub seen_remotes: HashSet<String>,
    pub pending_detail_ids: VecDeque<String>,
    #[serde(default)]
    pub filtered_by: BTreeSet<String>,
    pub status: String,
    pub reason: String,
    pub next_retry_at: Option<i64>,
}

impl SitePaginationState {
    pub fn from_plan(plan: &SiteQueryPlan, expr_fp: &str, catalog_rev: u64) -> Self {
        let branches: Vec<BranchCursor> = plan
            .branches
            .iter()
            .map(|b| BranchCursor {
                branch_id: b.branch_id.clone(),
                server_tokens: b.server_tokens.clone(),
                page: 1,
                upstream_cursor: String::new(),
                exhausted: false,
                last_page_sig: String::new(),
                dup_page_streak: 0,
                executed_pages: 0,
            })
            .collect();
        let status = match plan.status {
            SitePlanStatus::Executable | SitePlanStatus::PartialOrCoverage => {
                if branches.is_empty() {
                    "exhausted"
                } else {
                    "active"
                }
            }
            SitePlanStatus::MissingMapping => "missing_mapping",
            SitePlanStatus::Restricted => "restricted",
            SitePlanStatus::Conflict => "exhausted",
        };
        Self {
            site: plan.site,
            expr_fingerprint: expr_fp.to_owned(),
            catalog_revision: catalog_rev,
            branches,
            next_branch_idx: 0,
            seen_remotes: HashSet::new(),
            pending_detail_ids: VecDeque::new(),
            filtered_by: BTreeSet::new(),
            status: status.to_owned(),
            reason: plan.reason.clone(),
            next_retry_at: None,
        }
    }

    /// Pick next non-exhausted branch index in strict round-robin order so no single synonym starves others.
    pub fn pick_next_branch(&mut self) -> Option<usize> {
        let n = self.branches.len();
        if n == 0 {
            return None;
        }
        for offset in 0..n {
            let idx = (self.next_branch_idx + offset) % n;
            if !self.branches[idx].exhausted {
                self.next_branch_idx = (idx + 1) % n;
                return Some(idx);
            }
        }
        None
    }

    pub fn has_remaining_work(&self) -> bool {
        self.branches.iter().any(|b| !b.exhausted) || !self.pending_detail_ids.is_empty()
    }

    /// Record a page signature for duplicate-cursor loop detection (§5.3).
    /// Returns `true` if duplicate cursor threshold reached (should pause boundedly).
    pub fn note_page_signature(&mut self, branch_idx: usize, remote_ids: &[String]) -> bool {
        let sig = remote_ids.join(",");
        if let Some(b) = self.branches.get_mut(branch_idx) {
            b.executed_pages = b.executed_pages.saturating_add(1);
            if !sig.is_empty() && sig == b.last_page_sig {
                b.dup_page_streak = b.dup_page_streak.saturating_add(1);
                if b.dup_page_streak >= 2 {
                    b.exhausted = true;
                    self.status = "duplicate_cursor_paused".into();
                    self.reason = "站点返回重复分页，已自动暂停以避免死循环".into();
                    return true;
                }
            } else {
                b.last_page_sig = sig;
                b.dup_page_streak = 0;
            }
        }
        false
    }
}

/// Dynamic Related Tags Accumulator (§6.2):
/// Computes order-invariant, multi-site-balanced related tag recommendations over ALL verified
/// loaded works (NO 40-work cap, NO 12-tag truncation, NO double-counting multi-page or synonym hits!).
#[derive(Clone, Debug, Default)]
pub struct RelatedTagAccumulator {
    /// work_uid (`site:remote`) -> (site, set of unified cids on that work)
    works: HashMap<String, (SiteId, HashSet<String>)>,
    /// cid -> site -> set of work_uids
    concept_site_works: HashMap<String, HashMap<SiteId, HashSet<String>>>,
    /// site -> total verified works loaded
    site_totals: HashMap<SiteId, usize>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelatedTagItem {
    #[serde(flatten)]
    pub view: CatalogTagView,
    pub result_sites: Vec<String>,
    pub score: f64,
    pub narrowing: bool,
    pub cover_work_key: Option<String>,
}

impl RelatedTagAccumulator {
    pub fn add_work(&mut self, site: SiteId, remote: &str, cids: impl IntoIterator<Item = String>) {
        let uid = format!("{}:{remote}", site.as_str());
        // Remove previous contribution if re-ingesting updated detail
        if let Some((old_site, old_cids)) = self.works.remove(&uid) {
            if let Some(cnt) = self.site_totals.get_mut(&old_site) {
                *cnt = cnt.saturating_sub(1);
            }
            for cid in old_cids {
                if let Some(smap) = self.concept_site_works.get_mut(&cid)
                    && let Some(wset) = smap.get_mut(&old_site)
                {
                    wset.remove(&uid);
                }
            }
        }
        let uniq: HashSet<String> = cids.into_iter().filter(|c| !c.is_empty()).collect();
        *self.site_totals.entry(site).or_insert(0) += 1;
        for cid in &uniq {
            self.concept_site_works
                .entry(cid.clone())
                .or_default()
                .entry(site)
                .or_default()
                .insert(uid.clone());
        }
        self.works.insert(uid, (site, uniq));
    }

    pub fn remove_work(&mut self, site: SiteId, remote: &str) {
        let uid = format!("{}:{remote}", site.as_str());
        if let Some((old_site, old_cids)) = self.works.remove(&uid) {
            if let Some(cnt) = self.site_totals.get_mut(&old_site) {
                *cnt = cnt.saturating_sub(1);
            }
            for cid in old_cids {
                if let Some(smap) = self.concept_site_works.get_mut(&cid)
                    && let Some(wset) = smap.get_mut(&old_site)
                {
                    wset.remove(&uid);
                }
            }
        }
    }

    pub fn total_works(&self) -> usize {
        self.works.len()
    }

    pub fn rank_related(
        &self,
        catalog: &UnifiedCatalog,
        exclude_cids: &HashSet<String>,
        category_filter: Option<&str>,
        limit: usize,
    ) -> Vec<RelatedTagItem> {
        let total = self.works.len();
        if total == 0 || limit == 0 {
            return Vec::new();
        }
        let active_result_sites: Vec<(SiteId, usize)> = self
            .site_totals
            .iter()
            .filter(|&(_, &cnt)| cnt > 0)
            .map(|(&s, &cnt)| (s, cnt))
            .collect();
        let n_result_sites = active_result_sites.len().max(1) as f64;
        let target_cat = category_filter.map(str::trim).filter(|c| !c.is_empty());

        let mut scored: Vec<RelatedTagItem> = Vec::new();

        for (cid, smap) in &self.concept_site_works {
            if exclude_cids.contains(cid) {
                continue;
            }
            let Some(view) = catalog.tag_view(cid, None) else {
                continue;
            };
            if view.kind == "meta" {
                continue;
            }
            if target_cat.is_some_and(|tc| view.category != tc) {
                continue;
            }
            let mut hit_total = 0usize;
            let mut result_sites: Vec<String> = Vec::new();
            let mut balanced_support_sum = 0.0f64;
            let mut cover_work_key: Option<String> = None;

            for &(s, s_tot) in &active_result_sites {
                if let Some(wset) = smap.get(&s)
                    && !wset.is_empty()
                {
                    let h = wset.len();
                    hit_total += h;
                    result_sites.push(s.as_str().to_owned());
                    // Balanced per-site support ratio prevents tag-dense Danbooru from monopolizing!
                    balanced_support_sum += (h as f64) / (s_tot as f64);
                    if cover_work_key.is_none() {
                        // Deterministic work key from intersection of current works & concept (§6.2 #5)
                        cover_work_key = wset.iter().min().cloned();
                    }
                }
            }
            if hit_total == 0 {
                continue;
            }
            let balanced_p = (balanced_support_sum / n_result_sites).clamp(0.0, 1.0);
            let global_p = (hit_total as f64) / (total as f64);
            let narrowing = hit_total < total;

            // Narrowing utility peaks around moderate selectivity, downweights ~100% omnipresent tags
            // and smooths count=1 rare noise (§6.2 #3).
            let selectivity = if !narrowing {
                0.08
            } else {
                (4.0 * global_p * (1.0 - global_p)).clamp(0.05, 1.0)
            };
            let single_smooth = if hit_total == 1 && total >= 6 { 0.45 } else { 1.0 };
            let site_diversity_bonus = 1.0 + 0.35 * ((result_sites.len().saturating_sub(1)) as f64);
            let score = (0.55 * balanced_p + 0.45 * selectivity) * single_smooth * site_diversity_bonus;

            result_sites.sort();
            scored.push(RelatedTagItem {
                view,
                result_sites,
                score: (score * 10_000.0).round() / 10_000.0,
                narrowing,
                cover_work_key,
            });
        }

        // Order-invariant deterministic sort (score desc, narrowing first, cid tiebreak)
        scored.sort_by(|a, b| {
            b.narrowing
                .cmp(&a.narrowing)
                .then_with(|| b.score.total_cmp(&a.score))
                .then_with(|| a.view.cid.cmp(&b.view.cid))
        });
        scored.truncate(limit);
        scored
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seed_test_catalog() -> UnifiedCatalog {
        let cat = UnifiedCatalog::empty_for_test();
        cat.test_seed_concept(
            "c_headphones",
            "general",
            "耳机",
            "物品道具",
            &[
                (SiteId::Danbooru, "headphones", 250_000),
                (SiteId::Yandere, "headphones", 18_000),
                (SiteId::Safebooru, "headphones", 100_000),
                (SiteId::Pixiv, "ヘッドホン", 90_000),
                (SiteId::Pixiv, "ヘッドフォン", 15_000),
            ],
            &[("zh", "耳机"), ("ja", "ヘッドホン")],
        );
        cat.test_seed_concept(
            "c_kimono",
            "general",
            "和服",
            "服装服饰",
            &[
                (SiteId::Danbooru, "kimono", 400_000),
                (SiteId::Yandere, "kimono", 30_000),
                (SiteId::Safebooru, "kimono", 200_000),
                (SiteId::Pixiv, "着物", 300_000),
            ],
            &[("zh", "和服"), ("ja", "着物")],
        );
        cat.test_seed_concept(
            "c_long_hair",
            "general",
            "长发",
            "人物属性",
            &[
                (SiteId::Danbooru, "long_hair", 6_000_000),
                (SiteId::Yandere, "long_hair", 400_000),
                (SiteId::Safebooru, "long_hair", 3_000_000),
                (SiteId::Pixiv, "ロングヘア", 500_000),
            ],
            &[("zh", "长发")],
        );
        cat.test_seed_concept(
            "c_very_long_hair",
            "general",
            "超长发",
            "人物属性",
            &[
                (SiteId::Danbooru, "very_long_hair", 900_000),
                (SiteId::Yandere, "very_long_hair", 50_000),
                (SiteId::Safebooru, "very_long_hair", 400_000),
                (SiteId::Pixiv, "超ロングヘア", 30_000),
            ],
            &[("zh", "超长发")],
        );
        cat.test_seed_concept(
            "c_twintails",
            "general",
            "双马尾",
            "人物属性",
            &[
                (SiteId::Danbooru, "twintails", 1_800_000),
                (SiteId::Yandere, "twintails", 120_000),
                (SiteId::Safebooru, "twintails", 900_000),
                (SiteId::Pixiv, "ツインテール", 400_000),
            ],
            &[("zh", "双马尾")],
        );
        cat.test_seed_concept(
            "c_glasses",
            "general",
            "眼镜",
            "物品道具",
            &[
                (SiteId::Danbooru, "glasses", 800_000),
                (SiteId::Yandere, "glasses", 60_000),
                (SiteId::Safebooru, "glasses", 500_000),
                (SiteId::Pixiv, "眼鏡", 350_000),
            ],
            &[("zh", "眼镜")],
        );
        cat.test_seed_concept(
            "c_cum",
            "general",
            "精液",
            "性癖题材",
            &[
                (SiteId::Danbooru, "cum", 600_000),
                (SiteId::Yandere, "cum", 40_000),
                (SiteId::Safebooru, "cum", 10),
                (SiteId::Pixiv, "精液", 50_000),
                (SiteId::Pixiv, "ザーメン", 20_000),
            ],
            &[("zh", "精液"), ("ja", "ザーメン")],
        );
        cat.test_add_hyponym("c_long_hair", "c_very_long_hair");
        cat
    }

    #[test]
    fn strict_boolean_hyponym_and_incomplete_tag_verification() {
        let cat = seed_test_catalog();
        // (long_hair OR twintails) AND headphones AND NOT glasses
        let expr = QueryExpr {
            required_groups: vec![
                FilterGroup {
                    items: vec![
                        TagRef { cid: "c_long_hair".into(), include_hyponyms: false, ..Default::default() },
                        TagRef { cid: "c_twintails".into(), include_hyponyms: false, ..Default::default() },
                    ],
                },
                FilterGroup {
                    items: vec![TagRef {
                        cid: "c_headphones".into(),
                        origin_site: Some("yandere".into()), // Provenance MUST NOT restrict Pixiv!
                        ..Default::default()
                    }],
                },
            ],
            excluded: vec![TagRef { cid: "c_glasses".into(), ..Default::default() }],
            ..Default::default()
        };
        let q = expr.canonicalize(&cat);
        assert!(q.conflicts.is_empty());

        // Pixiv work with ヘッドホン + ツインテール (no 眼鏡) -> Satisfied!
        assert_eq!(
            q.verify_work(&cat, SiteId::Pixiv, &["ヘッドホン".into(), "ツインテール".into()], true),
            MatchVerdict::Satisfied
        );
        // Incomplete tags MUST return InsufficientInfo (never pass early!)
        assert!(matches!(
            q.verify_work(&cat, SiteId::Pixiv, &["ヘッドホン".into(), "ツインテール".into()], false),
            MatchVerdict::InsufficientInfo(_)
        ));
        // Excluded 眼鏡 -> Violated!
        assert!(matches!(
            q.verify_work(&cat, SiteId::Pixiv, &["ヘッドホン".into(), "ツインテール".into(), "眼鏡".into()], true),
            MatchVerdict::Violated(_)
        ));
        // Only 超ロングヘア (hyponym of long_hair) when include_hyponyms=false -> Violated!
        assert!(matches!(
            q.verify_work(&cat, SiteId::Pixiv, &["ヘッドホン".into(), "超ロングヘア".into()], true),
            MatchVerdict::Violated(_)
        ));

        // Now turn ON include_hyponyms on long_hair -> Satisfied!
        let mut expr_hyp = expr.clone();
        expr_hyp.required_groups[0].items[0].include_hyponyms = true;
        let q_hyp = expr_hyp.canonicalize(&cat);
        assert_eq!(
            q_hyp.verify_work(&cat, SiteId::Pixiv, &["ヘッドホン".into(), "超ロングヘア".into()], true),
            MatchVerdict::Satisfied
        );
    }

    #[test]
    fn multi_branch_planner_covers_all_synonyms_and_or_branches_under_budget_2() {
        let cat = seed_test_catalog();
        // `cum` on Pixiv has TWO verified terms (`精液`, `ザーメン`) -> must produce 2 branches!
        let cum_expr = QueryExpr {
            required_groups: vec![FilterGroup {
                items: vec![TagRef { cid: "c_cum".into(), ..Default::default() }],
            }],
            ..Default::default()
        };
        let cq = cum_expr.canonicalize(&cat);
        let pix_plan = cq.plan_for_site(&cat, SiteId::Pixiv, 1, None);
        assert_eq!(pix_plan.status, SitePlanStatus::Executable);
        assert_eq!(pix_plan.branches.len(), 2);
        let toks: HashSet<&str> = pix_plan.branches.iter().map(|b| b.server_tokens[0].as_str()).collect();
        assert_eq!(toks, HashSet::from(["精液", "ザーメン"]));

        // Danbooru budget=2 with `(long_hair OR twintails) AND headphones AND NOT glasses`:
        // Must create 2 branches paired with anchor `headphones` (`long_hair + headphones`, `twintails + headphones`)!
        let or_expr = QueryExpr {
            required_groups: vec![
                FilterGroup {
                    items: vec![
                        TagRef { cid: "c_long_hair".into(), ..Default::default() },
                        TagRef { cid: "c_twintails".into(), ..Default::default() },
                    ],
                },
                FilterGroup {
                    items: vec![TagRef { cid: "c_headphones".into(), ..Default::default() }],
                },
            ],
            excluded: vec![TagRef { cid: "c_glasses".into(), ..Default::default() }],
            ..Default::default()
        };
        let oq = or_expr.canonicalize(&cat);
        let dan_plan = oq.plan_for_site(&cat, SiteId::Danbooru, 2, None);
        assert_eq!(dan_plan.branches.len(), 2);
        assert!(dan_plan.branches.iter().all(|b| b.server_tokens.len() == 2));
        assert!(dan_plan.branches.iter().all(|b| b.server_tokens.contains(&"headphones".to_owned())));
        // Negative tag MUST NOT displace positive tags when budget=2!
        assert!(dan_plan.branches.iter().all(|b| b.needs_client_filter));
    }

    #[test]
    fn related_tag_accumulator_is_order_invariant_and_includes_post_40_slow_site_works() {
        let cat = seed_test_catalog();
        let mut acc1 = RelatedTagAccumulator::default();
        let mut acc2 = RelatedTagAccumulator::default();

        // 45 Danbooru works with long_hair + kimono, PLUS 5 slow Pixiv works arriving AFTER #40 with headphones!
        let mut events: Vec<(SiteId, String, Vec<String>)> = Vec::new();
        for i in 1..=45 {
            events.push((SiteId::Danbooru, format!("d{i}"), vec!["c_long_hair".into(), "c_kimono".into()]));
        }
        for i in 1..=5 {
            events.push((SiteId::Pixiv, format!("p{i}"), vec!["c_long_hair".into(), "c_headphones".into()]));
        }
        for (s, r, cids) in &events {
            acc1.add_work(*s, r, cids.clone());
        }
        for (s, r, cids) in events.iter().rev() {
            acc2.add_work(*s, r, cids.clone());
        }

        let selected = HashSet::from(["c_long_hair".to_owned()]);
        let r1 = acc1.rank_related(&cat, &selected, None, 20);
        let r2 = acc2.rank_related(&cat, &selected, None, 20);

        // Order invariant!
        let ids1: Vec<&str> = r1.iter().map(|x| x.view.cid.as_str()).collect();
        let ids2: Vec<&str> = r2.iter().map(|x| x.view.cid.as_str()).collect();
        assert_eq!(ids1, ids2);
        // Slow-site post-#40 tag `c_headphones` MUST appear!
        assert!(ids1.contains(&"c_headphones"));
        // Already-selected `c_long_hair` MUST NOT appear!
        assert!(!ids1.contains(&"c_long_hair"));
    }
}
