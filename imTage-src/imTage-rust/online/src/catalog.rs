//! Unified 4-site tag catalog, evidence store, forward/reverse indexes,
//! acyclic hyponym DAG, multilingual search, and transactional user/account overlay.
//!
//! Design invariants (Implementation Plan §3.2, §4.1, §7.4, §10.1):
//! - Forward index `(cid, site) -> Vec<SiteTerm>` and reverse index `(site, raw) -> cid`
//!   are ALWAYS derived from the exact same approved mapping snapshot and updated in the
//!   same transaction.
//! - Zero unverified / dictionary-only concepts appear in active runtime queries or catalogs.
//! - Logged-in / account-scoped evidence stays isolated inside its visibility scope and never
//!   contaminates the public base catalog.
//! - Supports external DB path override (`IMTAGE_ONLINE_TAGS_DB`), atomic shadow base swaps,
//!   and instant rollback without touching local library `tid` or downloaded `imTageOL` files.

use anyhow::{Context, Result, ensure};
use flate2::read::GzDecoder;
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque},
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::{Mutex, RwLock},
    time::{SystemTime, UNIX_EPOCH},
};

pub const ALL_SITES: [SiteId; 4] = [
    SiteId::Pixiv,
    SiteId::Danbooru,
    SiteId::Yandere,
    SiteId::Safebooru,
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SiteId {
    Pixiv,
    Danbooru,
    Yandere,
    Safebooru,
}

impl SiteId {
    pub fn parse(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "pixiv" => Some(Self::Pixiv),
            "danbooru" => Some(Self::Danbooru),
            "yandere" | "yande.re" => Some(Self::Yandere),
            "safebooru" => Some(Self::Safebooru),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pixiv => "pixiv",
            Self::Danbooru => "danbooru",
            Self::Yandere => "yandere",
            Self::Safebooru => "safebooru",
        }
    }

    pub const fn bit(self) -> u8 {
        match self {
            Self::Pixiv => 1,
            Self::Danbooru => 2,
            Self::Yandere => 4,
            Self::Safebooru => 8,
        }
    }
}

pub fn norm_tag_key(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_space = true;
    for ch in s.trim().chars() {
        if ch == '_' || ch.is_whitespace() {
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

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptRecord {
    pub cid: String,
    pub kind: String,
    pub primary_zh: String,
    pub zh_locked: bool,
    pub qualifier: String,
    pub flat_category: String,
    pub rank_score: i64,
    pub site_mask: u8,
    pub status: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SiteTerm {
    pub site: SiteId,
    pub raw: String,
    pub site_tag_id: String,
    pub kind: String,
    pub post_count: i64,
    pub ambiguous: bool,
    pub evidence_type: String,
    pub evidence_ref: String,
    pub visibility: String,
    pub decision_rule: String,
    pub review_status: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogTagView {
    pub cid: String,
    pub id: String,
    pub raw: String,
    pub name: String,
    pub qualifier: String,
    pub kind: String,
    pub category: String,
    pub count: i64,
    pub site: String,
    pub sites: Vec<String>,
    pub site_terms: BTreeMap<String, Vec<String>>,
    pub hyponym_count: usize,
    pub mapping_status: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardResolution {
    /// Planning estimate from this site only, never a displayed result count.
    #[serde(skip)]
    pub(crate) post_count: i64,
    pub cid: String,
    pub site: String,
    pub primary_terms: Vec<String>,
    pub hyponym_terms: Vec<String>,
    pub expanded_cids: Vec<String>,
    pub all_terms: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservedRawTag {
    pub raw: String,
    pub kind: String,
    pub translated_name: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObserveOutcome {
    pub observed: usize,
    pub newly_discovered: usize,
    pub auto_linked: usize,
    pub new_native_cids: Vec<String>,
    pub revision_bumped: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionTaskRecord {
    pub task_key: String,
    pub cid: String,
    pub site: SiteId,
    pub candidate_raws: Vec<String>,
    pub visibility: String,
    pub reason: String,
    pub priority: i32,
    pub attempts: i32,
    pub next_retry_at: i64,
    pub status: String,
    pub last_error: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntegrityReport {
    pub ok: bool,
    pub concepts_active: usize,
    pub mappings_active: usize,
    pub unverified_concepts: usize,
    pub dict_only_site_tags: usize,
    pub forward_reverse_mismatches: usize,
    pub redirect_loops: usize,
    pub hyponym_cycles: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwapDiffReport {
    pub old_revision: String,
    pub new_revision: String,
    pub old_concepts: usize,
    pub new_concepts: usize,
    pub site_mapping_deltas: BTreeMap<String, i64>,
    pub integrity: IntegrityReport,
}

struct SearchRow {
    cid: String,
    norm_keys: Vec<String>,
    rank_score: i64,
    flat_category: String,
    site_mask: u8,
}

#[derive(Default)]
struct CatalogMemory {
    base_revision: String,
    rule_version: String,
    active_visibility: String,
    revision: u64,
    concepts: HashMap<String, ConceptRecord>,
    // Forward: (cid, site) -> ordered verified SiteTerms
    forward: HashMap<(String, SiteId), Vec<SiteTerm>>,
    // Reverse: (site, exact_raw) -> cid AND (site, lower_raw) -> cid
    reverse_exact: HashMap<(SiteId, String), String>,
    reverse_lower: HashMap<(SiteId, String), String>,
    // Active verified site_tags: (site, lower_raw) -> SiteTerm
    site_tags: HashMap<(SiteId, String), SiteTerm>,
    // Acyclic hyponym graph: parent_cid -> child_cids
    narrower: HashMap<String, Vec<String>>,
    broader: HashMap<String, Vec<String>>,
    related: HashMap<String, Vec<String>>,
    forbid_merge: HashSet<(String, String)>,
    redirects: HashMap<String, String>,
    // Search index
    alias_exact: HashMap<String, Vec<String>>,
    // Concept -> searchable aliases (for candidate generation in Stage 3 completion!)
    concept_aliases: HashMap<String, Vec<(String, String)>>, // cid -> Vec<(lang, alias_text)>
    search_rows: Vec<SearchRow>,
    // Bigram inverted index over search_rows indices for <3ms P95 multilingual suggest
    bigrams: HashMap<u16, Vec<u32>>,
    // Pre-sorted active concept IDs by rank_score DESC for instant catalog browsing
    ranked_cids: Vec<String>,
}

impl CatalogMemory {
    fn bigram_keys(text: &str) -> impl Iterator<Item = u16> + '_ {
        text.as_bytes()
            .windows(2)
            .enumerate()
            .filter(move |(i, _)| text.is_char_boundary(*i))
            .map(|(_, pair)| u16::from_be_bytes([pair[0], pair[1]]))
    }

    fn resolve_cid<'a>(&'a self, mut cid: &'a str) -> &'a str {
        let mut hops = 0;
        while let Some(next) = self.redirects.get(cid) {
            cid = next.as_str();
            hops += 1;
            if hops > 16 {
                break;
            }
        }
        cid
    }

    fn rebuild_derived_indexes(&mut self) {
        self.bigrams.clear();
        self.search_rows.clear();
        self.ranked_cids.clear();

        let mut active: Vec<&ConceptRecord> = self
            .concepts
            .values()
            .filter(|c| c.status == "active" && c.site_mask != 0)
            .collect();
        active.sort_by(|a, b| {
            b.rank_score
                .cmp(&a.rank_score)
                .then_with(|| a.cid.cmp(&b.cid))
        });

        self.ranked_cids = active.iter().map(|c| c.cid.clone()).collect();
        self.search_rows.reserve(active.len());

        for (row_idx, c) in active.into_iter().enumerate() {
            let mut keys = Vec::new();
            let mut seen = HashSet::new();
            let mut push_k = |raw: &str| {
                let nk = norm_tag_key(raw);
                if !nk.is_empty() && seen.insert(nk.clone()) {
                    let vec = self.alias_exact.entry(nk.clone()).or_default();
                    if !vec.iter().any(|x| x == &c.cid) {
                        vec.push(c.cid.clone());
                    }
                    keys.push(nk);
                }
            };
            push_k(&c.primary_zh);
            if let Some(als) = self.concept_aliases.get(&c.cid) {
                for (_, a) in als {
                    push_k(a);
                }
            }
            for s in ALL_SITES {
                if let Some(terms) = self.forward.get(&(c.cid.clone(), s)) {
                    for t in terms {
                        push_k(&t.raw);
                    }
                }
            }
            let r_u32 = row_idx as u32;
            for k in &keys {
                for bg in Self::bigram_keys(k) {
                    let list = self.bigrams.entry(bg).or_default();
                    if list.last() != Some(&r_u32) {
                        list.push(r_u32);
                    }
                }
            }
            self.search_rows.push(SearchRow {
                cid: c.cid.clone(),
                norm_keys: keys,
                rank_score: c.rank_score,
                flat_category: c.flat_category.clone(),
                site_mask: c.site_mask,
            });
        }
    }

    fn index_single_concept_incremental(&mut self, cid: &str) {
        let Some(c) = self.concepts.get(cid).cloned() else {
            return;
        };
        if c.status != "active" || c.site_mask == 0 {
            return;
        }
        let mut keys = Vec::new();
        let mut seen = HashSet::new();
        let mut push_k = |raw: &str| {
            let nk = norm_tag_key(raw);
            if !nk.is_empty() && seen.insert(nk.clone()) {
                keys.push(nk);
            }
        };
        push_k(&c.primary_zh);
        if let Some(als) = self.concept_aliases.get(cid) {
            for (_, a) in als {
                push_k(a);
            }
        }
        for s in ALL_SITES {
            if let Some(terms) = self.forward.get(&(cid.to_owned(), s)) {
                for t in terms {
                    push_k(&t.raw);
                }
            }
        }
        for k in &keys {
            let vec = self.alias_exact.entry(k.clone()).or_default();
            if !vec.iter().any(|x| x == cid) {
                vec.push(cid.to_owned());
            }
        }
        // Update or append search_row
        if let Some(pos) = self.search_rows.iter().position(|r| r.cid == cid) {
            let r_u32 = pos as u32;
            self.search_rows[pos].site_mask = c.site_mask;
            self.search_rows[pos].rank_score = c.rank_score;
            for k in &keys {
                if !self.search_rows[pos].norm_keys.contains(k) {
                    self.search_rows[pos].norm_keys.push(k.clone());
                    for bg in Self::bigram_keys(k) {
                        let list = self.bigrams.entry(bg).or_default();
                        if list.last() != Some(&r_u32) {
                            list.push(r_u32);
                        }
                    }
                }
            }
        } else {
            let r_u32 = self.search_rows.len() as u32;
            for k in &keys {
                for bg in Self::bigram_keys(k) {
                    let list = self.bigrams.entry(bg).or_default();
                    if list.last() != Some(&r_u32) {
                        list.push(r_u32);
                    }
                }
            }
            self.search_rows.push(SearchRow {
                cid: cid.to_owned(),
                norm_keys: keys,
                rank_score: c.rank_score,
                flat_category: c.flat_category,
                site_mask: c.site_mask,
            });
            self.ranked_cids.push(cid.to_owned());
        }
    }

    fn expand_hyponyms(&self, cid: &str) -> Vec<String> {
        let root = self.resolve_cid(cid);
        let mut visited = BTreeSet::new();
        let mut queue = VecDeque::new();
        if let Some(children) = self.narrower.get(root) {
            for ch in children {
                queue.push_back(self.resolve_cid(ch).to_owned());
            }
        }
        while let Some(cur) = queue.pop_front() {
            if cur == root || !visited.insert(cur.clone()) {
                continue;
            }
            if visited.len() >= 128 {
                break;
            }
            if let Some(children) = self.narrower.get(&cur) {
                for ch in children {
                    let resolved = self.resolve_cid(ch).to_owned();
                    if !visited.contains(&resolved) && resolved != root {
                        queue.push_back(resolved);
                    }
                }
            }
        }
        visited.into_iter().collect()
    }

    fn build_tag_view(&self, cid: &str, preferred_site: Option<SiteId>) -> Option<CatalogTagView> {
        let cid = self.resolve_cid(cid);
        let c = self.concepts.get(cid)?;
        if c.status != "active" {
            return None;
        }
        let mut sites = Vec::new();
        let mut site_terms = BTreeMap::new();
        let mut primary_site = String::new();
        let mut primary_raw = String::new();
        let mut max_count = 0i64;

        for s in ALL_SITES {
            if let Some(terms) = self.forward.get(&(cid.to_owned(), s))
                && !terms.is_empty()
            {
                let s_str = s.as_str().to_owned();
                sites.push(s_str.clone());
                let raws: Vec<String> = terms.iter().map(|t| t.raw.clone()).collect();
                for t in terms {
                    if t.post_count > max_count {
                        max_count = t.post_count;
                    }
                }
                if preferred_site == Some(s) {
                    primary_site = s_str.clone();
                    primary_raw = raws[0].clone();
                } else if primary_raw.is_empty() {
                    primary_site = s_str.clone();
                    primary_raw = raws[0].clone();
                }
                site_terms.insert(s_str, raws);
            }
        }
        if sites.is_empty() {
            return None;
        }
        // Prefer Danbooru -> Safebooru -> Yande.re -> Pixiv as display fallback raw if preferred_site unset
        if preferred_site.is_none() {
            for s in [SiteId::Danbooru, SiteId::Safebooru, SiteId::Yandere, SiteId::Pixiv] {
                if let Some(raws) = site_terms.get(s.as_str())
                    && let Some(first) = raws.first()
                {
                    primary_site = s.as_str().to_owned();
                    primary_raw = first.clone();
                    break;
                }
            }
        }
        let hyponym_count = self.narrower.get(cid).map_or(0, Vec::len);
        let mapping_status = if sites.len() == 4 {
            "verified"
        } else if sites.len() >= 2 {
            "partial"
        } else {
            "native_only"
        };
        Some(CatalogTagView {
            cid: cid.to_owned(),
            id: cid.to_owned(),
            raw: primary_raw,
            name: c.primary_zh.clone(),
            qualifier: c.qualifier.clone(),
            kind: c.kind.clone(),
            category: c.flat_category.clone(),
            count: max_count.max(c.rank_score),
            site: primary_site,
            sites,
            site_terms,
            hyponym_count,
            mapping_status: mapping_status.to_owned(),
        })
    }

    fn verify_integrity(&self) -> IntegrityReport {
        let mut unverified_concepts = 0usize;
        let mut concepts_active = 0usize;
        for c in self.concepts.values() {
            if c.status != "active" {
                continue;
            }
            concepts_active += 1;
            let has_any = ALL_SITES.iter().any(|&s| {
                self.forward
                    .get(&(c.cid.clone(), s))
                    .is_some_and(|v| !v.is_empty())
            });
            if !has_any {
                unverified_concepts += 1;
            }
        }
        let mut dict_only_site_tags = 0usize;
        for st in self.site_tags.values() {
            if st.evidence_type.is_empty() || st.evidence_type == "dict_only" {
                dict_only_site_tags += 1;
            }
        }
        let mut forward_reverse_mismatches = 0usize;
        let mut mappings_active = 0usize;
        for ((cid, s), terms) in &self.forward {
            for t in terms {
                mappings_active += 1;
                if self.reverse_exact.get(&(*s, t.raw.clone())).map(String::as_str)
                    != Some(cid.as_str())
                {
                    forward_reverse_mismatches += 1;
                }
            }
        }
        for ((s, raw), cid) in &self.reverse_exact {
            let ok = self
                .forward
                .get(&(cid.clone(), *s))
                .is_some_and(|v| v.iter().any(|t| t.raw == *raw));
            if !ok {
                forward_reverse_mismatches += 1;
            }
        }
        let mut redirect_loops = 0usize;
        for old_c in self.redirects.keys() {
            let mut seen = HashSet::new();
            let mut cur = old_c.as_str();
            while let Some(nxt) = self.redirects.get(cur) {
                if !seen.insert(cur) {
                    redirect_loops += 1;
                    break;
                }
                cur = nxt.as_str();
            }
        }
        let mut hyponym_cycles = 0usize;
        let mut color: HashMap<&str, u8> = HashMap::new(); // 1=visiting, 2=done
        fn dfs<'a>(
            u: &'a str,
            adj: &'a HashMap<String, Vec<String>>,
            color: &mut HashMap<&'a str, u8>,
            cycles: &mut usize,
        ) {
            color.insert(u, 1);
            if let Some(children) = adj.get(u) {
                for v in children {
                    match color.get(v.as_str()).copied().unwrap_or(0) {
                        1 => *cycles += 1,
                        0 => dfs(v.as_str(), adj, color, cycles),
                        _ => {}
                    }
                }
            }
            color.insert(u, 2);
        }
        for u in self.narrower.keys() {
            if color.get(u.as_str()).copied().unwrap_or(0) == 0 {
                dfs(u.as_str(), &self.narrower, &mut color, &mut hyponym_cycles);
            }
        }
        let ok = unverified_concepts == 0
            && dict_only_site_tags == 0
            && forward_reverse_mismatches == 0
            && redirect_loops == 0
            && hyponym_cycles == 0;
        IntegrityReport {
            ok,
            concepts_active,
            mappings_active,
            unverified_concepts,
            dict_only_site_tags,
            forward_reverse_mismatches,
            redirect_loops,
            hyponym_cycles,
        }
    }
}

const OVERLAY_SCHEMA_SQL: &str = r#"
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS overlay_concepts (
    cid TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    primary_zh TEXT NOT NULL,
    qualifier TEXT NOT NULL DEFAULT '',
    flat_category TEXT NOT NULL DEFAULT '其他',
    rank_score INTEGER NOT NULL DEFAULT 0,
    visibility TEXT NOT NULL DEFAULT 'public',
    status TEXT NOT NULL DEFAULT 'active',
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS overlay_site_tags (
    site TEXT NOT NULL,
    raw_tag TEXT NOT NULL,
    site_tag_id TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'unknown',
    post_count INTEGER NOT NULL DEFAULT 0,
    ambiguous INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    evidence_type TEXT NOT NULL,
    evidence_ref TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'public',
    verified_at INTEGER NOT NULL,
    PRIMARY KEY (site, raw_tag, visibility)
);

CREATE TABLE IF NOT EXISTS overlay_mappings (
    cid TEXT NOT NULL,
    site TEXT NOT NULL,
    raw_tag TEXT NOT NULL,
    decision_rule TEXT NOT NULL,
    review_status TEXT NOT NULL DEFAULT 'auto_approved',
    visibility TEXT NOT NULL DEFAULT 'public',
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (site, raw_tag, visibility)
);

CREATE TABLE IF NOT EXISTS overlay_redirects (
    old_cid TEXT PRIMARY KEY,
    new_cid TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS negative_cache (
    site TEXT NOT NULL,
    candidate_raw TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'public',
    checked_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (site, candidate_raw, visibility)
);

CREATE TABLE IF NOT EXISTS completion_tasks (
    task_key TEXT PRIMARY KEY,
    cid TEXT NOT NULL,
    site TEXT NOT NULL,
    candidates_json TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'public',
    reason TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_retry_at INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',
    last_error TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS overlay_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    op TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    detail_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
"#;

pub struct UnifiedCatalog {
    dir: PathBuf,
    base_db_path: Mutex<Option<PathBuf>>,
    /// Kept open ONLY for empty-dir in-memory tests; on disk we open per-transaction so Windows never holds stale file locks.
    in_memory_overlay: Mutex<Option<Connection>>,
    overlay_lock: Mutex<()>,
    mem: RwLock<CatalogMemory>,
}

impl UnifiedCatalog {
    fn open_disk_overlay(dir: &Path, create: bool) -> Result<Option<Connection>> {
        if dir.as_os_str().is_empty() {
            return Ok(None);
        }
        let path = dir.join("online-tags-overlay.sqlite3");
        if !create && !path.is_file() {
            return Ok(None);
        }
        fs::create_dir_all(dir)?;
        let conn = Connection::open(&path)?;
        conn.busy_timeout(std::time::Duration::from_secs(2))?;
        conn.execute_batch(OVERLAY_SCHEMA_SQL)?;
        Ok(Some(conn))
    }

    fn with_overlay<R>(&self, create: bool, f: impl FnOnce(&mut Connection) -> Result<R>) -> Result<Option<R>> {
        let _guard = self.overlay_lock.lock().unwrap();
        if self.dir.as_os_str().is_empty() {
            let mut mem_conn = self.in_memory_overlay.lock().unwrap();
            if let Some(conn) = mem_conn.as_mut() {
                return Ok(Some(f(conn)?));
            }
            return Ok(None);
        }
        let Some(mut conn) = Self::open_disk_overlay(&self.dir, create)? else {
            return Ok(None);
        };
        let res = f(&mut conn)?;
        Ok(Some(res))
    }

    /// Open the unified catalog from (in order):
    /// 1. `IMTAGE_ONLINE_TAGS_DB` env var (for isolated evaluation, replay, masked drills)
    /// 2. `<data_dir>/online-tags-active.sqlite3` (upgraded base)
    /// 3. Decompressed embedded base asset (when present)
    /// Plus transactional `<data_dir>/online-tags-overlay.sqlite3`.
    pub fn open(dir: &Path) -> Result<Self> {
        let env_db = std::env::var("IMTAGE_ONLINE_TAGS_DB")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from);
        #[cfg(test)]
        if dir.as_os_str().is_empty() && env_db.is_none() {
            return Ok(Self::empty_for_test());
        }
        let active_db = if !dir.as_os_str().is_empty() {
            let p = dir.join("online-tags-active.sqlite3");
            p.is_file().then_some(p)
        } else {
            None
        };
        let base_path = if let Some(p) = env_db {
            Some(p)
        } else if let Some(p) = active_db {
            Some(p)
        } else {
            Self::ensure_embedded_base(dir)?
        };
        Self::open_with_paths(dir, base_path.as_deref())
    }

    pub fn open_with_paths(dir: &Path, base_db: Option<&Path>) -> Result<Self> {
        let in_memory_overlay = if dir.as_os_str().is_empty() {
            let conn = Connection::open_in_memory()?;
            conn.execute_batch(OVERLAY_SCHEMA_SQL)?;
            Some(conn)
        } else {
            None
        };

        let mut mem = CatalogMemory {
            active_visibility: "public".into(),
            revision: 1,
            ..Default::default()
        };
        if let Some(path) = base_db
            && path.is_file()
        {
            Self::load_base_into(&mut mem, path)?;
        }
        if let Some(ref conn) = in_memory_overlay {
            Self::apply_overlay_into(&mut mem, conn, "public")?;
        } else if let Some(conn) = Self::open_disk_overlay(dir, false)? {
            Self::apply_overlay_into(&mut mem, &conn, "public")?;
        }
        mem.rebuild_derived_indexes();

        Ok(Self {
            dir: dir.to_path_buf(),
            base_db_path: Mutex::new(base_db.map(Path::to_path_buf)),
            in_memory_overlay: Mutex::new(in_memory_overlay),
            overlay_lock: Mutex::new(()),
            mem: RwLock::new(mem),
        })
    }

    /// Empty in-memory catalog for isolated unit tests.
    pub fn empty_for_test() -> Self {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(OVERLAY_SCHEMA_SQL).unwrap();
        Self {
            dir: PathBuf::new(),
            base_db_path: Mutex::new(None),
            in_memory_overlay: Mutex::new(Some(conn)),
            overlay_lock: Mutex::new(()),
            mem: RwLock::new(CatalogMemory {
                base_revision: "test-empty".into(),
                rule_version: "test".into(),
                active_visibility: "public".into(),
                revision: 1,
                ..Default::default()
            }),
        }
    }

    fn ensure_embedded_base(dir: &Path) -> Result<Option<PathBuf>> {
        // Locate `imTage-assets/imTage-online-tags.sqlite3.gz` or embedded bytes once built.
        // We check adjacent runtime file first, then workspace relative path for dev builds.
        let mut candidates = Vec::new();
        if let Ok(exe) = std::env::current_exe()
            && let Some(parent) = exe.parent()
        {
            candidates.push(parent.join("online-tags.sqlite3"));
            candidates.push(parent.join("online-tags.sqlite3.gz"));
        }
        let manifest_assets = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../imTage-assets/imTage-online-tags.sqlite3.gz");
        candidates.push(manifest_assets);

        for cand in candidates {
            if !cand.is_file() {
                continue;
            }
            if cand.extension().is_some_and(|e| e == "sqlite3") {
                return Ok(Some(cand));
            }
            if cand.extension().is_some_and(|e| e == "gz") {
                let gz_bytes = fs::read(&cand)?;
                return Self::materialize_gz(dir, &gz_bytes).map(Some);
            }
        }
        Ok(None)
    }

    fn materialize_gz(dir: &Path, gz_bytes: &[u8]) -> Result<PathBuf> {
        use sha2::{Digest, Sha256};
        let hash = hex::encode(&Sha256::digest(gz_bytes)[..8]);
        let target_dir = if !dir.as_os_str().is_empty() {
            fs::create_dir_all(dir)?;
            dir.to_path_buf()
        } else {
            std::env::temp_dir().join("imtage-online-tags-cache")
        };
        fs::create_dir_all(&target_dir)?;
        let out_path = target_dir.join(format!("online-tags-base-{hash}.sqlite3"));
        if out_path.is_file() {
            return Ok(out_path);
        }
        let mut dec = GzDecoder::new(gz_bytes);
        let mut raw = Vec::new();
        dec.read_to_end(&mut raw).context("解压在线标签库失败")?;
        let tmp = out_path.with_extension(format!("{:08x}.tmp", rand::random::<u32>()));
        fs::write(&tmp, &raw)?;
        if fs::rename(&tmp, &out_path).is_err() {
            let _ = fs::remove_file(&tmp);
            ensure!(out_path.is_file(), "写入在线标签库失败");
        }
        Ok(out_path)
    }

    fn load_base_into(mem: &mut CatalogMemory, path: &Path) -> Result<()> {
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .with_context(|| format!("无法打开统一标签库 {}", path.display()))?;
        let meta_get = |k: &str| -> String {
            conn.query_row("SELECT value FROM meta WHERE key = ?1", [k], |r| r.get(0))
                .unwrap_or_default()
        };
        mem.base_revision = meta_get("catalog_revision");
        mem.rule_version = meta_get("rule_version");

        // Load site_tags (active verified evidence only)
        {
            let mut stmt = conn.prepare(
                "SELECT site, raw_tag, site_tag_id, kind, post_count, ambiguous, evidence_type, evidence_ref, visibility \
                 FROM site_tags WHERE status = 'active'",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, i64>(5)? != 0,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, String>(8)?,
                ))
            })?;
            for row in rows {
                let (s_str, raw, tag_id, kind, count, ambig, ev_t, ev_r, vis) = row?;
                let Some(site) = SiteId::parse(&s_str) else {
                    continue;
                };
                if ev_t.is_empty() || ev_t == "dict_only" {
                    continue;
                }
                let lower = raw.to_lowercase();
                mem.site_tags.insert(
                    (site, lower),
                    SiteTerm {
                        site,
                        raw,
                        site_tag_id: tag_id,
                        kind,
                        post_count: count,
                        ambiguous: ambig,
                        evidence_type: ev_t,
                        evidence_ref: ev_r,
                        visibility: vis,
                        decision_rule: String::new(),
                        review_status: "auto_approved".into(),
                    },
                );
            }
        }

        // Load concepts
        {
            let mut stmt = conn.prepare(
                "SELECT cid, kind, primary_zh, zh_locked, qualifier, flat_category, rank_score, site_mask, status FROM concepts",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok(ConceptRecord {
                    cid: r.get(0)?,
                    kind: r.get(1)?,
                    primary_zh: r.get(2)?,
                    zh_locked: r.get::<_, i64>(3)? != 0,
                    qualifier: r.get(4)?,
                    flat_category: r.get(5)?,
                    rank_score: r.get(6)?,
                    site_mask: r.get::<_, i64>(7)? as u8,
                    status: r.get(8)?,
                })
            })?;
            for row in rows {
                let c = row?;
                mem.concepts.insert(c.cid.clone(), c);
            }
        }

        // Load redirects
        {
            let mut stmt = conn.prepare("SELECT old_cid, new_cid FROM concept_redirects")?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            for row in rows {
                let (old_c, new_c) = row?;
                mem.redirects.insert(old_c, new_c);
            }
        }

        // Load approved concept_mappings -> build BOTH forward and reverse in lockstep!
        {
            let mut stmt = conn.prepare(
                "SELECT cid, site, raw_tag, decision_rule, review_status \
                 FROM concept_mappings WHERE review_status IN ('auto_approved', 'manual_approved')",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                ))
            })?;
            for row in rows {
                let (cid, s_str, raw, rule, rstat) = row?;
                let Some(site) = SiteId::parse(&s_str) else {
                    continue;
                };
                let lower = raw.to_lowercase();
                let Some(mut term) = mem.site_tags.get(&(site, lower.clone())).cloned() else {
                    continue;
                };
                term.raw = raw.clone();
                term.decision_rule = rule;
                term.review_status = rstat;
                let fwd = mem.forward.entry((cid.clone(), site)).or_default();
                if !fwd.iter().any(|t| t.raw == raw) {
                    fwd.push(term);
                }
                mem.reverse_exact.insert((site, raw), cid.clone());
                mem.reverse_lower.insert((site, lower), cid);
            }
        }
        for terms in mem.forward.values_mut() {
            terms.sort_by(|a, b| b.post_count.cmp(&a.post_count).then_with(|| a.raw.cmp(&b.raw)));
        }

        // Load approved relations (narrower, broader, related, forbid_merge)
        {
            let mut stmt = conn.prepare(
                "SELECT src_cid, dst_cid, relation FROM concept_relations WHERE status = 'approved'",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?;
            for row in rows {
                let (src, dst, rel) = row?;
                match rel.as_str() {
                    "narrower" => mem.narrower.entry(src).or_default().push(dst),
                    "broader" => mem.broader.entry(src).or_default().push(dst),
                    "related" => mem.related.entry(src).or_default().push(dst),
                    "forbid_merge" => {
                        let (a, b) = if src < dst { (src, dst) } else { (dst, src) };
                        mem.forbid_merge.insert((a, b));
                    }
                    _ => {}
                }
            }
        }

        // Load searchable multilingual aliases
        {
            let mut stmt = conn.prepare(
                "SELECT cid, lang, alias_text, norm_key FROM concept_aliases WHERE searchable = 1",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })?;
            for row in rows {
                let (cid, lang, alias_text, nk) = row?;
                let vec = mem.alias_exact.entry(nk).or_default();
                if !vec.iter().any(|x| x == &cid) {
                    vec.push(cid.clone());
                }
                mem.concept_aliases
                    .entry(cid)
                    .or_default()
                    .push((lang, alias_text));
            }
        }

        Ok(())
    }

    fn apply_overlay_into(mem: &mut CatalogMemory, conn: &Connection, visibility: &str) -> Result<()> {
        // Apply redirects
        {
            let mut stmt = conn.prepare("SELECT old_cid, new_cid FROM overlay_redirects")?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            for row in rows {
                let (o, n) = row?;
                mem.redirects.insert(o, n);
            }
        }
        // Apply overlay concepts (scoped by visibility: always load 'public' + requested visibility)
        {
            let mut stmt = conn.prepare(
                "SELECT cid, kind, primary_zh, qualifier, flat_category, rank_score, status \
                 FROM overlay_concepts WHERE visibility = 'public' OR visibility = ?1",
            )?;
            let rows = stmt.query_map([visibility], |r| {
                Ok(ConceptRecord {
                    cid: r.get(0)?,
                    kind: r.get(1)?,
                    primary_zh: r.get(2)?,
                    zh_locked: false,
                    qualifier: r.get(3)?,
                    flat_category: r.get(4)?,
                    rank_score: r.get(5)?,
                    site_mask: 0,
                    status: r.get(6)?,
                })
            })?;
            for row in rows {
                let c = row?;
                mem.concepts.entry(c.cid.clone()).or_insert(c);
            }
        }
        // Apply overlay site tags
        {
            let mut stmt = conn.prepare(
                "SELECT site, raw_tag, site_tag_id, kind, post_count, ambiguous, status, evidence_type, evidence_ref, visibility \
                 FROM overlay_site_tags WHERE visibility = 'public' OR visibility = ?1",
            )?;
            let rows = stmt.query_map([visibility], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, i64>(5)? != 0,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, String>(8)?,
                    r.get::<_, String>(9)?,
                ))
            })?;
            for row in rows {
                let (s_str, raw, tag_id, kind, count, ambig, status, ev_t, ev_r, vis) = row?;
                let Some(site) = SiteId::parse(&s_str) else {
                    continue;
                };
                let lower = raw.to_lowercase();
                if status == "retracted" {
                    // Retract this site term cleanly without breaking other sites!
                    mem.site_tags.remove(&(site, lower.clone()));
                    if let Some(old_cid) = mem.reverse_exact.remove(&(site, raw.clone())) {
                        mem.reverse_lower.remove(&(site, lower));
                        if let Some(list) = mem.forward.get_mut(&(old_cid.clone(), site)) {
                            list.retain(|t| t.raw != raw);
                        }
                        Self::recompute_site_mask(mem, &old_cid);
                    }
                    continue;
                }
                mem.site_tags.insert(
                    (site, lower),
                    SiteTerm {
                        site,
                        raw,
                        site_tag_id: tag_id,
                        kind,
                        post_count: count,
                        ambiguous: ambig,
                        evidence_type: ev_t,
                        evidence_ref: ev_r,
                        visibility: vis,
                        decision_rule: "overlay_verified".into(),
                        review_status: "auto_approved".into(),
                    },
                );
            }
        }
        // Apply overlay mappings
        {
            let mut stmt = conn.prepare(
                "SELECT cid, site, raw_tag, decision_rule, review_status \
                 FROM overlay_mappings WHERE review_status IN ('auto_approved', 'manual_approved') \
                 AND (visibility = 'public' OR visibility = ?1)",
            )?;
            let rows = stmt.query_map([visibility], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                ))
            })?;
            for row in rows {
                let (cid, s_str, raw, rule, rstat) = row?;
                let Some(site) = SiteId::parse(&s_str) else {
                    continue;
                };
                let lower = raw.to_lowercase();
                let Some(mut term) = mem.site_tags.get(&(site, lower.clone())).cloned() else {
                    continue;
                };
                term.raw = raw.clone();
                term.decision_rule = rule;
                term.review_status = rstat;
                Self::attach_mapping_mem(mem, &cid, term);
            }
        }
        Ok(())
    }

    fn recompute_site_mask(mem: &mut CatalogMemory, cid: &str) {
        let mut mask = 0u8;
        for s in ALL_SITES {
            if mem
                .forward
                .get(&(cid.to_owned(), s))
                .is_some_and(|v| !v.is_empty())
            {
                mask |= s.bit();
            }
        }
        if let Some(c) = mem.concepts.get_mut(cid) {
            c.site_mask = mask;
            if mask == 0 {
                c.status = "retracted".into();
            }
        }
    }

    fn attach_mapping_mem(mem: &mut CatalogMemory, cid: &str, term: SiteTerm) {
        let cid = mem.resolve_cid(cid).to_owned();
        let site = term.site;
        let raw = term.raw.clone();
        let lower = raw.to_lowercase();
        // If (site, raw) previously pointed to another cid, detach cleanly first so reverse==forward!
        if let Some(prev_cid) = mem.reverse_exact.get(&(site, raw.clone())).cloned()
            && prev_cid != cid
        {
            if let Some(list) = mem.forward.get_mut(&(prev_cid.clone(), site)) {
                list.retain(|t| t.raw != raw);
            }
            Self::recompute_site_mask(mem, &prev_cid);
        }
        let fwd = mem.forward.entry((cid.clone(), site)).or_default();
        if let Some(existing) = fwd.iter_mut().find(|t| t.raw == raw) {
            if term.post_count > existing.post_count {
                existing.post_count = term.post_count;
            }
        } else {
            fwd.push(term);
            fwd.sort_by(|a, b| b.post_count.cmp(&a.post_count).then_with(|| a.raw.cmp(&b.raw)));
        }
        mem.reverse_exact.insert((site, raw), cid.clone());
        mem.reverse_lower.insert((site, lower), cid.clone());
        Self::recompute_site_mask(mem, &cid);
    }

    pub fn revision(&self) -> u64 {
        self.mem.read().unwrap().revision
    }

    pub fn active_visibility(&self) -> String {
        self.mem.read().unwrap().active_visibility.clone()
    }

    /// Switch active overlay visibility scope (e.g. `"public"` vs `"account:pixiv:<uid>"`).
    /// Reloads from base + visibility-filtered overlay so account-scoped evidence never leaks
    /// across accounts or into public scope (§4.1 / §4.2).
    pub fn set_visibility(&self, visibility: &str) -> Result<()> {
        let target = if visibility.trim().is_empty() {
            "public"
        } else {
            visibility.trim()
        };
        if self.mem.read().unwrap().active_visibility == target {
            return Ok(());
        }
        let base_path = self.base_db_path.lock().unwrap().clone();
        let mut next = CatalogMemory {
            active_visibility: target.to_owned(),
            ..Default::default()
        };
        if let Some(ref path) = base_path
            && path.is_file()
        {
            Self::load_base_into(&mut next, path)?;
        }
        let _ = self.with_overlay(false, |conn| {
            Self::apply_overlay_into(&mut next, conn, target)
        })?;
        next.rebuild_derived_indexes();
        let mut cur = self.mem.write().unwrap();
        next.revision = cur.revision.saturating_add(1);
        *cur = next;
        Ok(())
    }

    pub fn base_revision(&self) -> String {
        self.mem.read().unwrap().base_revision.clone()
    }

    pub fn is_loaded(&self) -> bool {
        !self.mem.read().unwrap().concepts.is_empty()
    }

    pub fn verify_integrity(&self) -> IntegrityReport {
        self.mem.read().unwrap().verify_integrity()
    }

    pub fn resolve_cid(&self, cid: &str) -> String {
        self.mem.read().unwrap().resolve_cid(cid).to_owned()
    }

    pub fn concept(&self, cid: &str) -> Option<ConceptRecord> {
        let mem = self.mem.read().unwrap();
        let resolved = mem.resolve_cid(cid);
        mem.concepts.get(resolved).cloned()
    }

    pub fn resolve_site_raw(&self, site: SiteId, raw: &str) -> Option<String> {
        let mem = self.mem.read().unwrap();
        let cid = mem
            .reverse_exact
            .get(&(site, raw.to_owned()))
            .or_else(|| mem.reverse_lower.get(&(site, raw.trim().to_lowercase())))?;
        Some(mem.resolve_cid(cid).to_owned())
    }

    pub fn tag_view(&self, cid: &str, preferred_site: Option<SiteId>) -> Option<CatalogTagView> {
        self.mem.read().unwrap().build_tag_view(cid, preferred_site)
    }

    pub fn forward_terms(
        &self,
        cid: &str,
        site: SiteId,
        include_hyponyms: bool,
    ) -> ForwardResolution {
        let mem = self.mem.read().unwrap();
        let root = mem.resolve_cid(cid).to_owned();
        let terms = mem.forward.get(&(root.clone(), site)).map(Vec::as_slice).unwrap_or_default();
        let mut post_count = terms.iter().map(|t| t.post_count).max().unwrap_or_default();
        let primary_terms: Vec<String> = terms.iter().map(|t| t.raw.clone()).collect();
        let mut all_terms = primary_terms.clone();
        let mut hyponym_terms = Vec::new();
        let mut expanded_cids = Vec::new();
        if include_hyponyms {
            let mut seen: HashSet<String> = primary_terms.iter().cloned().collect();
            for ch in mem.expand_hyponyms(&root) {
                expanded_cids.push(ch.clone());
                if let Some(terms) = mem.forward.get(&(ch, site)) {
                    for t in terms {
                        if seen.insert(t.raw.clone()) {
                            post_count = post_count.max(t.post_count);
                            hyponym_terms.push(t.raw.clone());
                            all_terms.push(t.raw.clone());
                        }
                    }
                }
            }
        }
        ForwardResolution {
            post_count,
            cid: root,
            site: site.as_str().to_owned(),
            primary_terms,
            hyponym_terms,
            expanded_cids,
            all_terms,
        }
    }

    pub fn hyponym_views(&self, cid: &str) -> Vec<CatalogTagView> {
        let mem = self.mem.read().unwrap();
        mem.expand_hyponyms(cid)
            .into_iter()
            .filter_map(|ch| mem.build_tag_view(&ch, None))
            .collect()
    }

    /// Resolve a user's tag string, legacy tag ID, or concept ID into unified concept candidate(s).
    /// Returns exact hits first; preserves homonym candidates so UI can offer explicit disambiguation.
    pub fn resolve_input(
        &self,
        input: &str,
        origin_site: Option<SiteId>,
    ) -> Vec<CatalogTagView> {
        let trimmed = input.trim();
        if trimmed.is_empty() {
            return Vec::new();
        }
        let mem = self.mem.read().unwrap();
        // 1. Direct concept ID (including redirect!)
        if trimmed.starts_with("c_") || mem.concepts.contains_key(trimmed) || mem.redirects.contains_key(trimmed) {
            let resolved = mem.resolve_cid(trimmed);
            if let Some(v) = mem.build_tag_view(resolved, origin_site) {
                return vec![v];
            }
        }
        // 2. Exact native raw on origin_site
        if let Some(site) = origin_site
            && let Some(cid) = mem
                .reverse_exact
                .get(&(site, trimmed.to_owned()))
                .or_else(|| mem.reverse_lower.get(&(site, trimmed.to_lowercase())))
            && let Some(v) = mem.build_tag_view(cid, Some(site))
        {
            return vec![v];
        }
        // 3. Exact native raw on any site (preferring Danbooru/Safebooru/Yande.re/Pixiv)
        let mut exact_cids = Vec::new();
        let mut seen = HashSet::new();
        let lower = trimmed.to_lowercase();
        let underscored = lower.replace(' ', "_");
        for s in ALL_SITES {
            for cand in [trimmed, lower.as_str(), underscored.as_str()] {
                if let Some(cid) = mem
                    .reverse_exact
                    .get(&(s, cand.to_owned()))
                    .or_else(|| mem.reverse_lower.get(&(s, cand.to_lowercase())))
                {
                    let r = mem.resolve_cid(cid).to_owned();
                    if seen.insert(r.clone()) {
                        exact_cids.push(r);
                    }
                }
            }
        }
        // 4. Exact multilingual alias match
        let nk = norm_tag_key(trimmed);
        if let Some(cids) = mem.alias_exact.get(&nk) {
            for cid in cids {
                let r = mem.resolve_cid(cid).to_owned();
                if seen.insert(r.clone()) {
                    exact_cids.push(r);
                }
            }
        }
        let mut views: Vec<CatalogTagView> = exact_cids
            .into_iter()
            .filter_map(|cid| mem.build_tag_view(&cid, origin_site))
            .collect();
        views.sort_by(|a, b| b.sites.len().cmp(&a.sites.len()).then_with(|| b.count.cmp(&a.count)));
        views
    }

    /// Generate high-confidence candidate native forms for Stage 3 gap completion on a missing `target_site`.
    /// Never leaks unverified dict dumps; derives candidates strictly from the concept's verified aliases & cross-site native forms.
    pub fn completion_candidates_for(&self, cid: &str, target_site: SiteId) -> Vec<String> {
        let mem = self.mem.read().unwrap();
        let root = mem.resolve_cid(cid);
        let mut cands = Vec::new();
        let mut seen = HashSet::new();
        let mut push_c = |s: &str| {
            let t = s.trim();
            if !t.is_empty() && t.len() <= 64 && seen.insert(t.to_lowercase()) {
                cands.push(t.to_owned());
            }
        };
        if target_site == SiteId::Pixiv {
            // Prefer verified Japanese aliases / wiki other_names, then primary_zh if non-ASCII
            if let Some(als) = mem.concept_aliases.get(root) {
                for (lang, text) in als {
                    if lang == "ja" {
                        push_c(text);
                    }
                }
            }
            if let Some(c) = mem.concepts.get(root)
                && !c.primary_zh.is_ascii()
                && !c.primary_zh.contains('（')
                && !c.primary_zh.contains(' ')
            {
                push_c(&c.primary_zh);
            }
        } else {
            // Booru target: prefer exact native forms already verified on sibling Boorus (Danbooru > Safebooru > Yande.re)
            for sibling in [SiteId::Danbooru, SiteId::Safebooru, SiteId::Yandere] {
                if sibling == target_site {
                    continue;
                }
                if let Some(terms) = mem.forward.get(&(root.to_owned(), sibling)) {
                    for t in terms {
                        push_c(&t.raw);
                        if t.raw.contains('-') {
                            push_c(&t.raw.replace('-', "_"));
                        } else if t.raw.contains('_') {
                            push_c(&t.raw.replace('_', "-"));
                        }
                    }
                }
            }
            if let Some(als) = mem.concept_aliases.get(root) {
                for (lang, text) in als {
                    if lang == "en" && text.is_ascii() {
                        push_c(&text.to_lowercase().replace(' ', "_"));
                    }
                }
            }
        }
        cands
    }

    /// Fast (<5ms P95) multilingual suggestion search over verified multi-site concepts.
    /// Zero duplicate cards for synonyms; filters to concepts active on at least one requested site.
    pub fn suggest(
        &self,
        q: &str,
        category: Option<&str>,
        active_sites: &[SiteId],
        limit: usize,
    ) -> Vec<CatalogTagView> {
        let nk = norm_tag_key(q);
        if nk.is_empty() || limit == 0 {
            return Vec::new();
        }
        let site_mask: u8 = if active_sites.is_empty() {
            0x0F
        } else {
            active_sites.iter().fold(0u8, |acc, s| acc | s.bit())
        };
        let target_cat = category.map(str::trim).filter(|c| !c.is_empty());
        let mem = self.mem.read().unwrap();

        let mut tier0: Vec<(i64, String)> = Vec::new(); // exact match
        let mut tier1: Vec<(i64, String)> = Vec::new(); // prefix match
        let mut tier2: Vec<(i64, String)> = Vec::new(); // substring match
        let mut seen = HashSet::new();

        // Tier 0 fast exact alias hit
        if let Some(cids) = mem.alias_exact.get(&nk) {
            for cid in cids {
                let r = mem.resolve_cid(cid);
                if let Some(c) = mem.concepts.get(r)
                    && c.status == "active"
                    && (c.site_mask & site_mask) != 0
                    && target_cat.is_none_or(|tc| c.flat_category == tc)
                    && seen.insert(r.to_owned())
                {
                    let bonus = (c.site_mask.count_ones() as i64) * 50_000;
                    tier0.push((c.rank_score + bonus, r.to_owned()));
                }
            }
        }

        // Bigram narrowing for prefix & substring matches
        let rarest_postings = CatalogMemory::bigram_keys(&nk)
            .filter_map(|bg| mem.bigrams.get(&bg))
            .min_by_key(|v| v.len());

        let mut consider_row = |row: &SearchRow| -> usize {
            if (row.site_mask & site_mask) == 0 {
                return tier0.len() + tier1.len();
            }
            if target_cat.is_some_and(|tc| row.flat_category != tc) {
                return tier0.len() + tier1.len();
            }
            if seen.contains(&row.cid) {
                return tier0.len() + tier1.len();
            }
            let mut best_tier = 3u8;
            for k in &row.norm_keys {
                if k == &nk {
                    best_tier = 0;
                    break;
                } else if k.starts_with(&nk) {
                    best_tier = best_tier.min(1);
                } else if best_tier > 2 && k.contains(&nk) {
                    best_tier = 2;
                }
            }
            if best_tier < 3 && seen.insert(row.cid.clone()) {
                let bonus = (row.site_mask.count_ones() as i64) * 20_000;
                let sc = row.rank_score + bonus;
                match best_tier {
                    0 => tier0.push((sc, row.cid.clone())),
                    1 => tier1.push((sc, row.cid.clone())),
                    _ => tier2.push((sc, row.cid.clone())),
                }
            }
            tier0.len() + tier1.len()
        };

        if let Some(rows) = rarest_postings {
            for &idx in rows {
                if let Some(row) = mem.search_rows.get(idx as usize) {
                    let _ = consider_row(row);
                }
            }
        } else {
            // Single-character query (e.g. "猫" or "a"): scan top ranked search_rows
            for row in mem.search_rows.iter().take(40_000) {
                if consider_row(row) >= limit * 4 {
                    break;
                }
            }
        }

        tier0.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        tier1.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        tier2.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));

        let pref_site = (active_sites.len() == 1).then(|| active_sites[0]);
        tier0
            .into_iter()
            .chain(tier1)
            .chain(tier2)
            .take(limit)
            .filter_map(|(_, cid)| mem.build_tag_view(&cid, pref_site))
            .collect()
    }

    /// Paginated full-catalog browse over verified concepts (respecting active sites & category).
    pub fn browse_page(
        &self,
        active_sites: &[SiteId],
        category: Option<&str>,
        sort: &str,
        page: usize,
        page_size: usize,
    ) -> (Vec<CatalogTagView>, bool) {
        let site_mask: u8 = if active_sites.is_empty() {
            0x0F
        } else {
            active_sites.iter().fold(0u8, |acc, s| acc | s.bit())
        };
        let target_cat = category.map(str::trim).filter(|c| !c.is_empty());
        let pref_site = (active_sites.len() == 1).then(|| active_sites[0]);
        let mem = self.mem.read().unwrap();
        let skip = page.saturating_sub(1).saturating_mul(page_size);

        let mut filtered: Vec<&str> = mem
            .ranked_cids
            .iter()
            .filter_map(|cid| {
                let c = mem.concepts.get(cid)?;
                if c.status != "active" || (c.site_mask & site_mask) == 0 {
                    return None;
                }
                if target_cat.is_some_and(|tc| c.flat_category != tc) {
                    return None;
                }
                if target_cat.is_none() && c.kind == "meta" {
                    return None;
                }
                Some(cid.as_str())
            })
            .collect();

        if sort == "name" {
            filtered.sort_by(|a, b| {
                let ca = &mem.concepts[*a];
                let cb = &mem.concepts[*b];
                ca.primary_zh.cmp(&cb.primary_zh)
            });
        }

        let has_more = filtered.len() > skip + page_size;
        let items = filtered
            .into_iter()
            .skip(skip)
            .take(page_size)
            .filter_map(|cid| mem.build_tag_view(cid, pref_site))
            .collect();
        (items, has_more)
    }

    /// Stage 3 Browser Reverse Discovery: observe real raw tags returned on an authorized artwork.
    /// - Records verified site usage evidence (strictly scoped by `visibility`)
    /// - Auto-attaches to an existing concept ONLY if unambiguous & conflict-free
    /// - Otherwise creates a usable native-only concept immediately so the user can search/filter by raw tag
    /// - Invalidates any stale negative cache entry for `(site, raw)`
    pub fn observe_work_tags(
        &self,
        site: SiteId,
        remote: &str,
        tags: &[ObservedRawTag],
        visibility: &str,
    ) -> ObserveOutcome {
        let mut outcome = ObserveOutcome::default();
        if tags.is_empty() || remote.is_empty() {
            return outcome;
        }
        // Fast check under read lock: collect only genuinely new raw tags not yet active on `site`
        let missing: Vec<&ObservedRawTag> = {
            let mem = self.mem.read().unwrap();
            tags.iter()
                .filter(|t| {
                    let r = t.raw.trim();
                    !r.is_empty()
                        && r.len() <= 128
                        && !mem.reverse_exact.contains_key(&(site, r.to_owned()))
                        && !mem.reverse_lower.contains_key(&(site, r.to_lowercase()))
                })
                .collect()
        };
        outcome.observed = tags.len();
        if missing.is_empty() {
            return outcome;
        }

        let now = now_unix();
        let ev_ref = format!("{}:work:{remote}", site.as_str());
        let mut to_persist: Vec<(String, SiteTerm, Option<ConceptRecord>)> = Vec::new();

        {
            let mut mem = self.mem.write().unwrap();
            for item in missing {
                let raw = item.raw.trim().to_owned();
                let lower = raw.to_lowercase();
                if mem.reverse_exact.contains_key(&(site, raw.clone()))
                    || mem.reverse_lower.contains_key(&(site, lower.clone()))
                {
                    continue;
                }
                let kind = if item.kind.is_empty() {
                    "unknown".to_owned()
                } else {
                    item.kind.clone()
                };

                // Check if an existing active concept unambiguously matches via exact alias / sibling Booru form
                let mut linked_cid: Option<String> = None;
                let nk = norm_tag_key(&raw);
                if let Some(cands) = mem.alias_exact.get(&nk)
                    && cands.len() == 1
                {
                    let cand_cid = mem.resolve_cid(&cands[0]).to_owned();
                    if let Some(c) = mem.concepts.get(&cand_cid)
                        && c.status == "active"
                        && (kind == "unknown" || c.kind == kind)
                    {
                        linked_cid = Some(cand_cid);
                    }
                }

                let (cid, new_concept) = if let Some(existing_cid) = linked_cid {
                    outcome.auto_linked += 1;
                    (existing_cid, None)
                } else {
                    // Create immediate native-only concept so the user can filter by this exact tag right away!
                    use sha2::{Digest, Sha256};
                    let digest = Sha256::digest(format!("native|{}|{}", site.as_str(), raw));
                    let new_cid = format!("c_nat_{}", hex::encode(&digest[..8]));
                    let display_name = if !item.translated_name.trim().is_empty() {
                        item.translated_name.trim().to_owned()
                    } else {
                        raw.clone()
                    };
                    let flat_cat = match kind.as_str() {
                        "character" | "copyright" | "artist" | "circle" => "角色作品",
                        "meta" => "元信息",
                        _ => "其他",
                    }
                    .to_owned();
                    let crec = ConceptRecord {
                        cid: new_cid.clone(),
                        kind: if kind == "unknown" { "general".into() } else { kind.clone() },
                        primary_zh: display_name,
                        zh_locked: false,
                        qualifier: String::new(),
                        flat_category: flat_cat,
                        rank_score: 1,
                        site_mask: site.bit(),
                        status: "active".into(),
                    };
                    mem.concepts.insert(new_cid.clone(), crec.clone());
                    outcome.new_native_cids.push(new_cid.clone());
                    (new_cid, Some(crec))
                };

                let term = SiteTerm {
                    site,
                    raw: raw.clone(),
                    site_tag_id: String::new(),
                    kind,
                    post_count: 1,
                    ambiguous: false,
                    evidence_type: "runtime_work_tag".into(),
                    evidence_ref: ev_ref.clone(),
                    visibility: visibility.to_owned(),
                    decision_rule: if new_concept.is_none() {
                        "R_RUNTIME_OBSERVE_ALIAS".into()
                    } else {
                        "R0_RUNTIME_NATIVE".into()
                    },
                    review_status: "auto_approved".into(),
                };
                mem.site_tags.insert((site, lower), term.clone());
                Self::attach_mapping_mem(&mut mem, &cid, term.clone());
                mem.index_single_concept_incremental(&cid);
                to_persist.push((cid, term, new_concept));
                outcome.newly_discovered += 1;
            }
            if !to_persist.is_empty() {
                mem.revision = mem.revision.saturating_add(1);
                outcome.revision_bumped = true;
            }
        }

        // Persist transactionally into overlay DB & invalidate stale negative cache
        if !to_persist.is_empty() {
            let _ = self.with_overlay(true, |conn| {
                let tx = conn.transaction()?;
                for (cid, term, new_concept) in &to_persist {
                    if let Some(c) = new_concept {
                        let _ = tx.execute(
                            "INSERT OR IGNORE INTO overlay_concepts (cid, kind, primary_zh, qualifier, flat_category, rank_score, visibility, status, updated_at) \
                             VALUES (?1,?2,?3,?4,?5,?6,?7,'active',?8)",
                            params![c.cid, c.kind, c.primary_zh, c.qualifier, c.flat_category, c.rank_score, visibility, now],
                        );
                    }
                    let _ = tx.execute(
                        "INSERT OR REPLACE INTO overlay_site_tags (site, raw_tag, site_tag_id, kind, post_count, ambiguous, status, evidence_type, evidence_ref, visibility, verified_at) \
                         VALUES (?1,?2,?3,?4,?5,?6,'active',?7,?8,?9,?10)",
                        params![
                            term.site.as_str(),
                            term.raw,
                            term.site_tag_id,
                            term.kind,
                            term.post_count,
                            i64::from(term.ambiguous),
                            term.evidence_type,
                            term.evidence_ref,
                            visibility,
                            now
                        ],
                    );
                    let _ = tx.execute(
                        "INSERT OR REPLACE INTO overlay_mappings (cid, site, raw_tag, decision_rule, review_status, visibility, updated_at) \
                         VALUES (?1,?2,?3,?4,'auto_approved',?5,?6)",
                        params![cid, term.site.as_str(), term.raw, term.decision_rule, visibility, now],
                    );
                    let _ = tx.execute(
                        "DELETE FROM negative_cache WHERE site = ?1 AND lower(candidate_raw) = lower(?2)",
                        params![term.site.as_str(), term.raw],
                    );
                }
                tx.commit()?;
                Ok(())
            });
        }
        outcome
    }

    /// Stage 3 Atomic Verified Completion Commit:
    /// Records verified site usage evidence AND (if `semantic_confirmed`) links `(site, raw_tag)` to `cid`
    /// so forward and reverse indexes become visible in the exact same transaction (§4.2 #4).
    /// If `semantic_confirmed == false`, creates a site-native independent entry only (usage vs meaning separation!).
    #[allow(clippy::too_many_arguments)]
    pub fn commit_verified_completion(
        &self,
        target_cid: &str,
        site: SiteId,
        raw_tag: &str,
        site_tag_id: &str,
        kind: &str,
        post_count: i64,
        ambiguous: bool,
        evidence_type: &str,
        evidence_ref: &str,
        visibility: &str,
        semantic_confirmed: bool,
        rule: &str,
    ) -> Result<String> {
        let raw = raw_tag.trim();
        ensure!(!raw.is_empty() && post_count > 0, "缺少有效站内使用证据");
        ensure!(!evidence_type.is_empty() && evidence_type != "dict_only", "不允许写入纯词典条目");
        let now = now_unix();

        let (final_cid, new_concept) = {
            let mut mem = self.mem.write().unwrap();
            let resolved_target = mem.resolve_cid(target_cid).to_owned();
            let link_to_target = semantic_confirmed
                && !ambiguous
                && mem.concepts.get(&resolved_target).is_some_and(|c| {
                    c.status == "active"
                        && (kind == "unknown" || kind.is_empty() || c.kind == kind)
                });
            let (cid, created_rec) = if link_to_target {
                (resolved_target, None)
            } else {
                use sha2::{Digest, Sha256};
                let digest = Sha256::digest(format!("native|{}|{}", site.as_str(), raw));
                let nat_cid = format!("c_nat_{}", hex::encode(&digest[..8]));
                let rec = ConceptRecord {
                    cid: nat_cid.clone(),
                    kind: if kind.is_empty() || kind == "unknown" {
                        "general".into()
                    } else {
                        kind.to_owned()
                    },
                    primary_zh: raw.to_owned(),
                    zh_locked: false,
                    qualifier: String::new(),
                    flat_category: "其他".into(),
                    rank_score: post_count,
                    site_mask: site.bit(),
                    status: "active".into(),
                };
                mem.concepts.entry(nat_cid.clone()).or_insert_with(|| rec.clone());
                (nat_cid, Some(rec))
            };

            let term = SiteTerm {
                site,
                raw: raw.to_owned(),
                site_tag_id: site_tag_id.to_owned(),
                kind: kind.to_owned(),
                post_count,
                ambiguous,
                evidence_type: evidence_type.to_owned(),
                evidence_ref: evidence_ref.to_owned(),
                visibility: visibility.to_owned(),
                decision_rule: rule.to_owned(),
                review_status: "auto_approved".into(),
            };
            mem.site_tags.insert((site, raw.to_lowercase()), term.clone());
            Self::attach_mapping_mem(&mut mem, &cid, term);
            mem.index_single_concept_incremental(&cid);
            mem.revision = mem.revision.saturating_add(1);
            (cid, created_rec)
        };

        let _ = self.with_overlay(true, |conn| {
            let tx = conn.transaction()?;
            if let Some(c) = &new_concept {
                tx.execute(
                    "INSERT OR IGNORE INTO overlay_concepts (cid, kind, primary_zh, qualifier, flat_category, rank_score, visibility, status, updated_at) \
                     VALUES (?1,?2,?3,?4,?5,?6,?7,'active',?8)",
                    params![c.cid, c.kind, c.primary_zh, c.qualifier, c.flat_category, c.rank_score, visibility, now],
                )?;
            }
            tx.execute(
                "INSERT OR REPLACE INTO overlay_site_tags (site, raw_tag, site_tag_id, kind, post_count, ambiguous, status, evidence_type, evidence_ref, visibility, verified_at) \
                 VALUES (?1,?2,?3,?4,?5,?6,'active',?7,?8,?9,?10)",
                params![site.as_str(), raw, site_tag_id, kind, post_count, i64::from(ambiguous), evidence_type, evidence_ref, visibility, now],
            )?;
            tx.execute(
                "INSERT OR REPLACE INTO overlay_mappings (cid, site, raw_tag, decision_rule, review_status, visibility, updated_at) \
                 VALUES (?1,?2,?3,?4,'auto_approved',?5,?6)",
                params![final_cid, site.as_str(), raw, rule, visibility, now],
            )?;
            tx.execute(
                "DELETE FROM negative_cache WHERE site = ?1 AND lower(candidate_raw) = lower(?2)",
                params![site.as_str(), raw],
            )?;
            tx.execute(
                "INSERT INTO overlay_audit_log (op, entity_id, detail_json, created_at) VALUES ('completion_commit', ?1, ?2, ?3)",
                params![
                    final_cid,
                    json!({"site": site.as_str(), "raw": raw, "semanticConfirmed": semantic_confirmed, "rule": rule}).to_string(),
                    now
                ],
            )?;
            tx.commit()?;
            Ok(())
        })?;
        Ok(final_cid)
    }

    /// Explicit site retraction (§4.3): retracts ONLY the retracted site term without deleting other sites.
    /// When the last site source of a concept is retracted, the concept exits active catalog cleanly.
    pub fn retract_site_term(&self, site: SiteId, raw_tag: &str, visibility: &str) -> Result<bool> {
        let now = now_unix();
        let lower = raw_tag.trim().to_lowercase();
        let affected_cid = {
            let mut mem = self.mem.write().unwrap();
            let Some(cid) = mem
                .reverse_exact
                .remove(&(site, raw_tag.trim().to_owned()))
                .or_else(|| mem.reverse_lower.get(&(site, lower.clone())).cloned())
            else {
                return Ok(false);
            };
            mem.reverse_lower.remove(&(site, lower.clone()));
            mem.site_tags.remove(&(site, lower));
            if let Some(list) = mem.forward.get_mut(&(cid.clone(), site)) {
                list.retain(|t| !t.raw.eq_ignore_ascii_case(raw_tag.trim()));
            }
            Self::recompute_site_mask(&mut mem, &cid);
            mem.revision = mem.revision.saturating_add(1);
            cid
        };
        let _ = self.with_overlay(true, |conn| {
            let tx = conn.transaction()?;
            tx.execute(
                "INSERT OR REPLACE INTO overlay_site_tags (site, raw_tag, site_tag_id, kind, post_count, ambiguous, status, evidence_type, evidence_ref, visibility, verified_at) \
                 VALUES (?1,?2,'','unknown',0,0,'retracted','site_retraction','explicit',?3,?4)",
                params![site.as_str(), raw_tag.trim(), visibility, now],
            )?;
            tx.execute(
                "DELETE FROM overlay_mappings WHERE site = ?1 AND lower(raw_tag) = lower(?2) AND visibility = ?3",
                params![site.as_str(), raw_tag.trim(), visibility],
            )?;
            tx.execute(
                "INSERT INTO overlay_audit_log (op, entity_id, detail_json, created_at) VALUES ('site_retract', ?1, ?2, ?3)",
                params![affected_cid, json!({"site": site.as_str(), "raw": raw_tag.trim()}).to_string(), now],
            )?;
            tx.commit()?;
            Ok(())
        })?;
        Ok(true)
    }

    pub fn is_negative_cached(&self, site: SiteId, candidate_raw: &str, visibility: &str) -> bool {
        let now = now_unix();
        self.with_overlay(false, |conn| {
            let exp: Option<i64> = conn
                .query_row(
                    "SELECT expires_at FROM negative_cache WHERE site = ?1 AND lower(candidate_raw) = lower(?2) AND visibility = ?3",
                    params![site.as_str(), candidate_raw.trim(), visibility],
                    |r| r.get::<_, i64>(0),
                )
                .optional()?;
            Ok(exp.is_some_and(|e| e > now))
        })
        .ok()
        .flatten()
        .unwrap_or(false)
    }

    pub fn mark_negative_cache(&self, site: SiteId, candidate_raw: &str, visibility: &str, ttl_secs: i64) {
        let now = now_unix();
        let _ = self.with_overlay(true, |conn| {
            conn.execute(
                "INSERT OR REPLACE INTO negative_cache (site, candidate_raw, visibility, checked_at, expires_at) VALUES (?1,?2,?3,?4,?5)",
                params![site.as_str(), candidate_raw.trim(), visibility, now, now + ttl_secs.max(60)],
            )?;
            Ok(())
        });
    }

    pub fn invalidate_negative_cache(&self, site: Option<SiteId>) {
        let _ = self.with_overlay(false, |conn| {
            if let Some(s) = site {
                conn.execute("DELETE FROM negative_cache WHERE site = ?1", [s.as_str()])?;
            } else {
                conn.execute("DELETE FROM negative_cache", [])?;
            }
            Ok(())
        });
    }

    pub fn enqueue_completion_task(
        &self,
        cid: &str,
        site: SiteId,
        candidates: &[String],
        visibility: &str,
        reason: &str,
        priority: i32,
    ) -> Result<bool> {
        let root_cid = self.resolve_cid(cid);
        if candidates.is_empty() {
            return Ok(false);
        }
        let task_key = format!("{}|{}|{}", root_cid, site.as_str(), visibility);
        let now = now_unix();
        let cands_json = serde_json::to_string(candidates)?;
        let res = self.with_overlay(true, |conn| {
            let existing: Option<(String, i64)> = conn
                .query_row(
                    "SELECT status, next_retry_at FROM completion_tasks WHERE task_key = ?1",
                    [&task_key],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            if let Some((status, retry_at)) = existing
                && (status == "running" || (status == "done" && retry_at > now))
            {
                return Ok(false);
            }
            conn.execute(
                "INSERT INTO completion_tasks (task_key, cid, site, candidates_json, visibility, reason, priority, attempts, next_retry_at, status, last_error, created_at, updated_at) \
                 VALUES (?1,?2,?3,?4,?5,?6,?7,0,0,'pending','',?8,?8) \
                 ON CONFLICT(task_key) DO UPDATE SET \
                   candidates_json = excluded.candidates_json, \
                   priority = MAX(completion_tasks.priority, excluded.priority), \
                   status = CASE WHEN completion_tasks.status = 'running' THEN 'running' ELSE 'pending' END, \
                   updated_at = excluded.updated_at",
                params![task_key, root_cid, site.as_str(), cands_json, visibility, reason, priority, now],
            )?;
            Ok(true)
        })?;
        Ok(res.unwrap_or(false))
    }

    pub fn completion_queue_summary(&self) -> Value {
        self.with_overlay(false, |conn| {
            let count_st = |st: &str| -> i64 {
                conn.query_row("SELECT COUNT(*) FROM completion_tasks WHERE status = ?1", [st], |r| r.get(0))
                    .unwrap_or(0)
            };
            let oldest_pending: Option<i64> = conn
                .query_row(
                    "SELECT MIN(created_at) FROM completion_tasks WHERE status = 'pending'",
                    [],
                    |r| r.get(0),
                )
                .optional()
                .ok()
                .flatten();
            Ok(json!({
                "pending": count_st("pending"),
                "running": count_st("running"),
                "done": count_st("done"),
                "failed": count_st("failed"),
                "oldestPendingAgeSec": oldest_pending.map(|t| (now_unix() - t).max(0)),
            }))
        })
        .ok()
        .flatten()
        .unwrap_or_else(|| json!({"pending": 0, "running": 0, "done": 0, "failed": 0, "oldestPendingAgeSec": Value::Null}))
    }

    /// Stage 6 Shadow Validation & Atomic Base Swap:
    /// Loads `new_db_path` into a fresh shadow memory snapshot, verifies 100% integrity (0 errors),
    /// computes site-mapping deltas, and swaps atomically while preserving user overlay!
    pub fn shadow_swap_base(&self, new_db_path: &Path) -> Result<SwapDiffReport> {
        ensure!(new_db_path.is_file(), "新版本标签库文件不存在");
        let active_vis = self.active_visibility();
        let mut shadow = CatalogMemory {
            active_visibility: active_vis.clone(),
            ..Default::default()
        };
        Self::load_base_into(&mut shadow, new_db_path)?;
        let _ = self.with_overlay(false, |conn| {
            Self::apply_overlay_into(&mut shadow, conn, &active_vis)
        })?;
        shadow.rebuild_derived_indexes();
        let integrity = shadow.verify_integrity();
        ensure!(integrity.ok, "影子标签库完整性检查未通过: {integrity:?}");

        let mut cur = self.mem.write().unwrap();
        let old_rev = cur.base_revision.clone();
        let new_rev = shadow.base_revision.clone();
        let old_concepts = cur.concepts.len();
        let new_concepts = shadow.concepts.len();
        let mut deltas = BTreeMap::new();
        for s in ALL_SITES {
            let old_n = cur.forward.keys().filter(|(_, site)| *site == s).count() as i64;
            let new_n = shadow.forward.keys().filter(|(_, site)| *site == s).count() as i64;
            deltas.insert(s.as_str().to_owned(), new_n - old_n);
        }
        shadow.revision = cur.revision.saturating_add(1);
        *cur = shadow;
        drop(cur);

        // Persist active base copy atomically if dir is configured
        if !self.dir.as_os_str().is_empty() {
            let active_dst = self.dir.join("online-tags-active.sqlite3");
            let backup_dst = self.dir.join("online-tags-previous.sqlite3");
            if active_dst.is_file() {
                let _ = fs::copy(&active_dst, &backup_dst);
            }
            let tmp = self.dir.join(format!("online-tags-swap-{:08x}.tmp", rand::random::<u32>()));
            fs::copy(new_db_path, &tmp)?;
            fs::rename(&tmp, &active_dst)?;
            *self.base_db_path.lock().unwrap() = Some(active_dst);
        } else {
            *self.base_db_path.lock().unwrap() = Some(new_db_path.to_path_buf());
        }

        Ok(SwapDiffReport {
            old_revision: old_rev,
            new_revision: new_rev,
            old_concepts,
            new_concepts,
            site_mapping_deltas: deltas,
            integrity,
        })
    }

    pub fn rollback_base(&self) -> Result<SwapDiffReport> {
        let backup = self.dir.join("online-tags-previous.sqlite3");
        ensure!(backup.is_file(), "没有可回退的上一版本标签库");
        self.shadow_swap_base(&backup)
    }

    /// Helper for tests and fixtures: seed an approved concept, site terms, and hyponym edge directly.
    #[cfg(test)]
    pub fn test_seed_concept(
        &self,
        cid: &str,
        kind: &str,
        zh: &str,
        cat: &str,
        terms: &[(SiteId, &str, i64)],
        aliases: &[(&str, &str)],
    ) {
        let mut mem = self.mem.write().unwrap();
        let mut mask = 0u8;
        let mut max_cnt = 1i64;
        for &(s, _raw, cnt) in terms {
            mask |= s.bit();
            max_cnt = max_cnt.max(cnt);
        }
        mem.concepts.insert(
            cid.to_owned(),
            ConceptRecord {
                cid: cid.to_owned(),
                kind: kind.to_owned(),
                primary_zh: zh.to_owned(),
                zh_locked: true,
                qualifier: String::new(),
                flat_category: cat.to_owned(),
                rank_score: max_cnt,
                site_mask: mask,
                status: "active".into(),
            },
        );
        for &(s, raw, cnt) in terms {
            let t = SiteTerm {
                site: s,
                raw: raw.to_owned(),
                site_tag_id: String::new(),
                kind: kind.to_owned(),
                post_count: cnt,
                ambiguous: false,
                evidence_type: "test_verified".into(),
                evidence_ref: "test:1".into(),
                visibility: "public".into(),
                decision_rule: "R_TEST".into(),
                review_status: "auto_approved".into(),
            };
            mem.site_tags.insert((s, raw.to_lowercase()), t.clone());
            Self::attach_mapping_mem(&mut mem, cid, t);
        }
        for &(lang, al) in aliases {
            mem.concept_aliases
                .entry(cid.to_owned())
                .or_default()
                .push((lang.to_owned(), al.to_owned()));
        }
        mem.index_single_concept_incremental(cid);
        mem.revision = mem.revision.saturating_add(1);
    }

    #[cfg(test)]
    pub fn test_add_hyponym(&self, parent_cid: &str, child_cid: &str) {
        let mut mem = self.mem.write().unwrap();
        mem.narrower
            .entry(parent_cid.to_owned())
            .or_default()
            .push(child_cid.to_owned());
        mem.broader
            .entry(child_cid.to_owned())
            .or_default()
            .push(parent_cid.to_owned());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forward_reverse_hyponyms_observe_and_retract_invariants() -> Result<()> {
        let cat = UnifiedCatalog::empty_for_test();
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
            &[("zh", "长发"), ("ja", "ロングヘア")],
        );
        cat.test_seed_concept(
            "c_very_long_hair",
            "general",
            "超长发",
            "人物属性",
            &[
                (SiteId::Danbooru, "very_long_hair", 900_000),
                (SiteId::Safebooru, "very_long_hair", 400_000),
                (SiteId::Pixiv, "超ロングヘア", 30_000),
            ],
            &[("zh", "超长发")],
        );
        cat.test_add_hyponym("c_long_hair", "c_very_long_hair");

        assert!(cat.verify_integrity().ok);
        // Same concept from ALL 4 sites!
        assert_eq!(cat.resolve_site_raw(SiteId::Pixiv, "ロングヘア").as_deref(), Some("c_long_hair"));
        assert_eq!(cat.resolve_site_raw(SiteId::Yandere, "long_hair").as_deref(), Some("c_long_hair"));

        // Default: NO hyponym expansion
        let no_hyp = cat.forward_terms("c_long_hair", SiteId::Danbooru, false);
        assert_eq!(no_hyp.all_terms, vec!["long_hair"]);
        // With hyponym enabled: includes child!
        let with_hyp = cat.forward_terms("c_long_hair", SiteId::Danbooru, true);
        assert_eq!(with_hyp.all_terms, vec!["long_hair", "very_long_hair"]);
        // Child does NOT expand upward to parent!
        let child_hyp = cat.forward_terms("c_very_long_hair", SiteId::Danbooru, true);
        assert_eq!(child_hyp.all_terms, vec!["very_long_hair"]);

        // Retracting one site leaves other 3 sites intact
        assert!(cat.retract_site_term(SiteId::Yandere, "long_hair", "public")?);
        assert!(cat.resolve_site_raw(SiteId::Yandere, "long_hair").is_none());
        assert_eq!(cat.forward_terms("c_long_hair", SiteId::Danbooru, false).all_terms, vec!["long_hair"]);
        assert!(cat.verify_integrity().ok);

        // Runtime completion restores Yande.re atomically
        let committed = cat.commit_verified_completion(
            "c_long_hair",
            SiteId::Yandere,
            "long_hair",
            "123",
            "general",
            400_000,
            false,
            "site_tag_api",
            "yandere:tag:123",
            "public",
            true,
            "R_COMPLETION",
        )?;
        assert_eq!(committed, "c_long_hair");
        assert_eq!(cat.resolve_site_raw(SiteId::Yandere, "long_hair").as_deref(), Some("c_long_hair"));
        assert!(cat.verify_integrity().ok);

        // Browser reverse discovery adds brand-new tag as native-only concept immediately
        let obs = cat.observe_work_tags(
            SiteId::Pixiv,
            "999999",
            &[ObservedRawTag {
                raw: "新出オリジナルタグ".into(),
                kind: "unknown".into(),
                translated_name: String::new(),
            }],
            "public",
        );
        assert_eq!(obs.newly_discovered, 1);
        assert!(cat.resolve_site_raw(SiteId::Pixiv, "新出オリジナルタグ").is_some());
        assert!(cat.verify_integrity().ok);
        Ok(())
    }
}
