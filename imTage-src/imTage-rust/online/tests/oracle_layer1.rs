//! Stage 4 & Stage 6 Layer-1 Independent Rust Engine Oracle, UX Latency Benchmarks,
//! 12 Mandatory §8.2 Scenarios, and §10.1 / §10.2 Migration & Rollback Drills.
//!
//! Run with:
//!   cargo test -p imtage-online --test oracle_layer1 -- --nocapture
//!
//! Environment variables:
//!   IMTAGE_ORACLE_SPLITS     Comma-separated splits (default: "dev,cal"; set "blind" ONLY after Stage 6 freeze!)
//!   IMTAGE_ONLINE_TAGS_DB    Path to Stage 2/6 runtime SQLite DB for Mode B + perf benchmark
//!   IMTAGE_ORACLE_REPORT_OUT Output JSON path for structured metrics

use flate2::read::GzDecoder;
use imtage_online::catalog::{ALL_SITES, ObservedRawTag, SiteId, UnifiedCatalog};
use imtage_online::config;
use imtage_online::filter::{
    FilterGroup, GlobalExclusionRule, MatchVerdict, QueryExpr, RelatedTagAccumulator,
    SitePlanStatus, TagRef,
};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::Instant;

const GT_DIR: &str = r"D:\Ai\imTage\imTage-docs\20261231-unified-tags\ground-truth-v1";
const CORPUS_DIR: &str = r"D:\Ai\imTage\imTage-docs\20261231-unified-tags\eval-corpus";
const DEFAULT_RUNTIME_DB: &str =
    r"D:\Ai\imTage\imTage-temp\20261231-unified-tags\build\online_tags_runtime.sqlite3";

const RUNTIME_SCHEMA: &str = r#"
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE site_tags (
    site TEXT NOT NULL, raw_tag TEXT NOT NULL, site_tag_id TEXT NOT NULL DEFAULT '',
    norm_key TEXT NOT NULL, site_category TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL,
    post_count INTEGER NOT NULL DEFAULT 0, ambiguous INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active', evidence_type TEXT NOT NULL,
    evidence_ref TEXT NOT NULL, visibility TEXT NOT NULL DEFAULT 'public',
    verified_at TEXT NOT NULL, PRIMARY KEY (site, raw_tag)
);
CREATE TABLE concepts (
    cid TEXT PRIMARY KEY, kind TEXT NOT NULL, primary_zh TEXT NOT NULL,
    zh_locked INTEGER NOT NULL DEFAULT 0, qualifier TEXT NOT NULL DEFAULT '',
    flat_category TEXT NOT NULL DEFAULT '其他', rank_score INTEGER NOT NULL DEFAULT 0,
    site_mask INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE concept_mappings (
    cid TEXT NOT NULL, site TEXT NOT NULL, raw_tag TEXT NOT NULL,
    context_scope TEXT NOT NULL DEFAULT 'default', decision_rule TEXT NOT NULL,
    rule_version TEXT NOT NULL, evidence_families TEXT NOT NULL,
    confidence_tier TEXT NOT NULL DEFAULT 'high', review_status TEXT NOT NULL DEFAULT 'auto_approved',
    active_from TEXT NOT NULL, PRIMARY KEY (site, raw_tag, context_scope)
);
CREATE TABLE concept_aliases (
    cid TEXT NOT NULL, lang TEXT NOT NULL, alias_text TEXT NOT NULL,
    norm_key TEXT NOT NULL, alias_kind TEXT NOT NULL, searchable INTEGER NOT NULL DEFAULT 1,
    source_family TEXT NOT NULL DEFAULT '', PRIMARY KEY (cid, norm_key, alias_kind)
);
CREATE TABLE concept_relations (
    src_cid TEXT NOT NULL, dst_cid TEXT NOT NULL, relation TEXT NOT NULL,
    rule_version TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'approved',
    source_family TEXT NOT NULL DEFAULT '', PRIMARY KEY (src_cid, dst_cid, relation)
);
CREATE TABLE concept_redirects (
    old_cid TEXT PRIMARY KEY, new_cid TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
);
"#;

struct WorkRec {
    remote: String,
    raw_tags: Vec<String>,
}

fn load_eval_works() -> HashMap<SiteId, Vec<WorkRec>> {
    let mut out = HashMap::new();
    for s in ALL_SITES {
        let p = Path::new(CORPUS_DIR).join(format!("works_{}.jsonl.gz", s.as_str()));
        let f = File::open(&p).unwrap_or_else(|e| panic!("open {}: {e}", p.display()));
        let reader = BufReader::new(GzDecoder::new(f));
        let mut list = Vec::new();
        for line in reader.lines() {
            let line = line.unwrap();
            if line.trim().is_empty() {
                continue;
            }
            let v: Value = serde_json::from_str(&line).unwrap();
            let remote = v["remote"].as_str().unwrap_or("").to_owned();
            let raw_tags = v["raw_tags"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default();
            list.push(WorkRec { remote, raw_tags });
        }
        out.insert(s, list);
    }
    out
}

fn parse_splits() -> HashSet<String> {
    let s = std::env::var("IMTAGE_ORACLE_SPLITS").unwrap_or_else(|_| "dev,cal".into());
    s.split(',')
        .map(|x| x.trim().to_owned())
        .filter(|x| !x.is_empty())
        .collect()
}

fn temp_dir(tag: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!(
        "imtage-oracle-{tag}-{:08x}",
        rand::random::<u32>()
    ));
    fs::create_dir_all(&p).unwrap();
    p
}

fn build_gt_sqlite_db(
    dir: &Path,
    gt_concepts: &[Value],
    gt_hyponyms: &serde_json::Map<String, Value>,
) -> PathBuf {
    let db_path = dir.join("gt-oracle-base.sqlite3");
    let conn = Connection::open(&db_path).unwrap();
    conn.execute_batch("PRAGMA synchronous=OFF; PRAGMA journal_mode=MEMORY;").unwrap();
    conn.execute_batch(RUNTIME_SCHEMA).unwrap();
    conn.execute_batch("BEGIN;").unwrap();
    conn.execute(
        "INSERT INTO meta VALUES ('catalog_revision','gt-mode-a'),('rule_version','gt-fixed')",
        [],
    )
    .unwrap();

    let mut seen_site_raw: HashSet<(String, String)> = HashSet::new();
    for c in gt_concepts {
        let cid = c["gt_id"].as_str().unwrap();
        let kind = c["kind"].as_str().unwrap_or("general");
        let cname = c["canonical_ref"].as_str().unwrap_or(cid);
        let mut smask = 0i64;
        for s in ALL_SITES {
            let terms = c["sites"][s.as_str()]["terms"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            let mut site_inserted = false;
            for tv in terms {
                let raw = tv.as_str().unwrap_or("");
                if raw.is_empty() {
                    continue;
                }
                if !seen_site_raw.insert((s.as_str().to_owned(), raw.to_lowercase())) {
                    continue;
                }
                site_inserted = true;
                conn.execute(
                    "INSERT OR IGNORE INTO site_tags VALUES (?1,?2,'',?3,'',?4,100,0,'active','gt_live','gt:1','public','2026-12-31')",
                    params![s.as_str(), raw, raw.to_lowercase(), kind],
                ).unwrap();
                conn.execute(
                    "INSERT OR IGNORE INTO concept_mappings VALUES (?1,?2,?3,'default','R_GT','gt','gt','high','auto_approved','2026-12-31')",
                    params![cid, s.as_str(), raw],
                ).unwrap();
                conn.execute(
                    "INSERT OR IGNORE INTO concept_aliases VALUES (?1,'en',?2,?3,'native_raw',1,'gt')",
                    params![cid, raw, raw.to_lowercase()],
                ).unwrap();
            }
            if site_inserted {
                smask |= s.bit() as i64;
            }
        }
        if smask > 0 {
            conn.execute(
                "INSERT OR IGNORE INTO concepts VALUES (?1,?2,?3,1,'','其他',1000,?4,'active','2026-12-31','2026-12-31')",
                params![cid, kind, cname, smask],
            ).unwrap();
        }
    }
    for (parent_cid, children) in gt_hyponyms {
        if let Some(arr) = children.as_array() {
            for ch in arr {
                if let Some(ch_cid) = ch.as_str() {
                    conn.execute(
                        "INSERT OR IGNORE INTO concept_relations VALUES (?1,?2,'narrower','gt','approved','gt')",
                        params![parent_cid, ch_cid],
                    ).unwrap();
                }
            }
        }
    }
    conn.execute_batch("COMMIT;").unwrap();
    db_path
}

fn task_to_expr(
    task: &Value,
    gt_by_id: &HashMap<String, &Value>,
    catalog: &UnifiedCatalog,
    use_gt_cid_directly: bool,
) -> QueryExpr {
    let entry_str = task["entry_site"].as_str().unwrap_or("danbooru");
    let make_ref = |cond: &Value| -> TagRef {
        let gt_id = cond["gt_id"].as_str().unwrap();
        let inc_hyp = cond["include_hyponyms"].as_bool().unwrap_or(false);
        let gt_c = gt_by_id[gt_id];
        let entry_terms = gt_c["sites"][entry_str]["terms"].as_array();
        let src_site = if entry_terms.is_some_and(|a| !a.is_empty()) {
            entry_str
        } else {
            gt_c["positive_sites"]
                .as_array()
                .and_then(|a| a.first())
                .and_then(|v| v.as_str())
                .unwrap_or("danbooru")
        };
        let src_raw = gt_c["sites"][src_site]["terms"][0]
            .as_str()
            .unwrap_or("")
            .to_owned();
        let cid = if use_gt_cid_directly {
            gt_id.to_owned()
        } else {
            SiteId::parse(src_site)
                .and_then(|s| catalog.resolve_site_raw(s, &src_raw))
                .unwrap_or_default()
        };
        TagRef {
            cid,
            id: String::new(),
            raw: src_raw.clone(),
            name: gt_c["canonical_ref"].as_str().unwrap_or("").to_owned(),
            site_scope: None, // Provenance NEVER locks site_scope!
            origin_site: Some(src_site.to_owned()),
            origin_raw: Some(src_raw),
            include_hyponyms: inc_hyp,
        }
    };

    let required_groups = task["expr"]["required_groups"]
        .as_array()
        .map(|grps| {
            grps.iter()
                .map(|g| FilterGroup {
                    items: g
                        .as_array()
                        .map(|arr| arr.iter().map(&make_ref).collect())
                        .unwrap_or_default(),
                })
                .collect()
        })
        .unwrap_or_default();
    let excluded = task["expr"]["excluded"]
        .as_array()
        .map(|arr| arr.iter().map(&make_ref).collect())
        .unwrap_or_default();

    QueryExpr {
        required_groups,
        excluded,
        free_terms: Vec::new(),
        global_excluded: Vec::new(),
    }
}

fn eval_rust_engine_on_tasks(
    catalog: &UnifiedCatalog,
    tasks: &[Value],
    gt_by_id: &HashMap<String, &Value>,
    works: &HashMap<SiteId, Vec<WorkRec>>,
    use_gt_cid_directly: bool,
) -> Value {
    let mut dispatch_ok = 0usize;
    let mut dispatch_total = 0usize;
    let mut dispatch_by_site: BTreeMap<String, (usize, usize)> = BTreeMap::new();
    let mut work_tp = 0usize;
    let mut work_fp = 0usize;
    let mut work_fn = 0usize;
    let mut work_by_site: BTreeMap<String, (usize, usize, usize)> = BTreeMap::new();
    let mut exact_task_sites = 0usize;
    let mut total_task_sites = 0usize;
    let mut mismatch_samples: Vec<Value> = Vec::new();

    for task in tasks {
        let expr = task_to_expr(task, gt_by_id, catalog, use_gt_cid_directly);
        let cq = expr.canonicalize(catalog);
        let target_sites: Vec<SiteId> = task["target_sites"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().and_then(SiteId::parse))
                    .collect()
            })
            .unwrap_or_else(|| ALL_SITES.to_vec());

        for s in target_sites {
            total_task_sites += 1;
            let expected: BTreeSet<String> = task["expected_by_site"][s.as_str()]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default();

            let gt_exec = task["expr"]["required_groups"]
                .as_array()
                .unwrap()
                .iter()
                .all(|g| {
                    g.as_array().unwrap().iter().any(|c| {
                        let gid = c["gt_id"].as_str().unwrap();
                        !gt_by_id[gid]["sites"][s.as_str()]["terms"]
                            .as_array()
                            .map(|a| a.is_empty())
                            .unwrap_or(true)
                    })
                });

            let budget = match s {
                SiteId::Danbooru => 2,
                SiteId::Yandere => 6,
                SiteId::Safebooru => 16,
                SiteId::Pixiv => 1,
            };
            let plan = cq.plan_for_site(catalog, s, budget, None);
            let dispatched = matches!(
                plan.status,
                SitePlanStatus::Executable | SitePlanStatus::PartialOrCoverage
            ) && !plan.branches.is_empty();

            if gt_exec {
                dispatch_total += 1;
                let ent = dispatch_by_site.entry(s.as_str().into()).or_default();
                ent.1 += 1;
                if dispatched {
                    dispatch_ok += 1;
                    ent.0 += 1;
                }
            }

            let mut pred: BTreeSet<String> = BTreeSet::new();
            if dispatched {
                // Simulate upstream multi-branch execution + strict Rust tri-state client verification!
                for w in &works[&s] {
                    let wtags_lower: HashSet<String> =
                        w.raw_tags.iter().map(|t| t.to_lowercase()).collect();
                    // Check if work would be returned by at least one planned branch
                    let branch_hit = plan.branches.iter().any(|b| {
                        b.server_tokens.iter().all(|tok| {
                            if let Some(neg) = tok.strip_prefix('-') {
                                !wtags_lower.contains(&neg.to_lowercase())
                            } else {
                                wtags_lower.contains(&tok.to_lowercase())
                            }
                        })
                    });
                    if !branch_hit {
                        continue;
                    }
                    // Strict Rust tri-state verification (tags_complete = true on frozen pool)
                    if matches!(
                        cq.verify_work(catalog, s, &w.raw_tags, true),
                        MatchVerdict::Satisfied
                    ) {
                        pred.insert(w.remote.clone());
                    }
                }
            }

            let tp = pred.intersection(&expected).count();
            let fp = pred.difference(&expected).count();
            let fn_ = expected.difference(&pred).count();
            if fp == 0 && fn_ == 0 {
                exact_task_sites += 1;
            } else if mismatch_samples.len() < 15 {
                mismatch_samples.push(json!({
                    "task_id": task["task_id"],
                    "site": s.as_str(),
                    "status": plan.status,
                    "tp": tp, "fp": fp, "fn": fn_,
                    "branches": plan.branches.len(),
                }));
            }
            work_tp += tp;
            work_fp += fp;
            work_fn += fn_;
            let w_ent = work_by_site.entry(s.as_str().into()).or_default();
            w_ent.0 += tp;
            w_ent.1 += fp;
            w_ent.2 += fn_;
        }
    }

    let prec = if work_tp + work_fp > 0 {
        work_tp as f64 / (work_tp + work_fp) as f64
    } else {
        1.0
    };
    let rec = if work_tp + work_fn > 0 {
        work_tp as f64 / (work_tp + work_fn) as f64
    } else {
        1.0
    };
    let disp = if dispatch_total > 0 {
        dispatch_ok as f64 / dispatch_total as f64
    } else {
        1.0
    };

    json!({
        "tasks_evaluated": tasks.len(),
        "exact_task_site_match": { "k": exact_task_sites, "n": total_task_sites, "rate": exact_task_sites as f64 / total_task_sites.max(1) as f64 },
        "dispatch": { "k": dispatch_ok, "n": dispatch_total, "rate": disp },
        "dispatch_by_site": dispatch_by_site.into_iter().map(|(k,(ok,tot))| (k, json!({"k": ok, "n": tot, "rate": ok as f64 / tot.max(1) as f64}))).collect::<serde_json::Map<_,_>>(),
        "work_precision": { "tp": work_tp, "fp": work_fp, "rate": prec },
        "work_recall": { "tp": work_tp, "fn": work_fn, "rate": rec },
        "work_by_site": work_by_site.into_iter().map(|(k,(tp,fp,fn_))| (k, json!({
            "tp": tp, "fp": fp, "fn": fn_,
            "precision": if tp+fp > 0 { tp as f64 / (tp+fp) as f64 } else { 1.0 },
            "recall": if tp+fn_ > 0 { tp as f64 / (tp+fn_) as f64 } else { 1.0 },
        }))).collect::<serde_json::Map<_,_>>(),
        "mismatch_samples": mismatch_samples,
    })
}

fn percentile_ms(samples: &mut [f64], p: f64) -> f64 {
    if samples.is_empty() {
        return 0.0;
    }
    samples.sort_by(|a, b| a.total_cmp(b));
    let idx = ((samples.len() as f64 * p).ceil() as usize)
        .saturating_sub(1)
        .min(samples.len() - 1);
    (samples[idx] * 1000.0).round() / 1000.0
}

#[test]
fn stage4_mode_a_gt_mapping_exact_oracle() {
    let splits = parse_splits();
    let gt_concepts: Vec<Value> = serde_json::from_str(
        &fs::read_to_string(Path::new(GT_DIR).join("gt_concepts.json")).unwrap(),
    )
    .unwrap();
    let gt_hyponyms: serde_json::Map<String, Value> = serde_json::from_str(
        &fs::read_to_string(Path::new(GT_DIR).join("gt_hyponyms.json")).unwrap(),
    )
    .unwrap();
    let all_tasks: Vec<Value> = serde_json::from_str(
        &fs::read_to_string(Path::new(GT_DIR).join("gt_query_tasks.json")).unwrap(),
    )
    .unwrap();
    let tasks: Vec<Value> = all_tasks
        .into_iter()
        .filter(|t| splits.contains(t["split"].as_str().unwrap_or("")))
        .collect();
    let gt_by_id: HashMap<String, &Value> = gt_concepts
        .iter()
        .map(|c| (c["gt_id"].as_str().unwrap().to_owned(), c))
        .collect();

    let dir = temp_dir("mode-a");
    let db_path = build_gt_sqlite_db(&dir, &gt_concepts, &gt_hyponyms);
    let catalog = UnifiedCatalog::open_with_paths(&dir, Some(&db_path)).unwrap();
    let integ = catalog.verify_integrity();
    assert!(integ.ok, "GT DB integrity failed: {integ:?}");

    let works = load_eval_works();
    let res = eval_rust_engine_on_tasks(&catalog, &tasks, &gt_by_id, &works, true);
    println!(
        "[Mode A Fixed-GT Rust Engine Oracle ({splits:?})]: {}",
        serde_json::to_string_pretty(&res).unwrap()
    );

    let fp = res["work_precision"]["fp"].as_u64().unwrap();
    let fn_ = res["work_recall"]["fn"].as_u64().unwrap();
    let _ = fs::remove_dir_all(&dir);
    assert_eq!(fp, 0, "Mode A Rust engine must have 0 FP on fixed GT mapping");
    assert_eq!(fn_, 0, "Mode A Rust engine must have 0 FN on fixed GT mapping");
}

#[test]
fn stage4_mode_b_frozen_catalog_oracle_and_ux_perf() {
    let db_path = PathBuf::from(
        std::env::var("IMTAGE_ONLINE_TAGS_DB").unwrap_or_else(|_| DEFAULT_RUNTIME_DB.into()),
    );
    if !db_path.is_file() {
        println!(
            "Skipping Mode B test because runtime DB not found at {}",
            db_path.display()
        );
        return;
    }

    let splits = parse_splits();
    let gt_concepts: Vec<Value> = serde_json::from_str(
        &fs::read_to_string(Path::new(GT_DIR).join("gt_concepts.json")).unwrap(),
    )
    .unwrap();
    let all_tasks: Vec<Value> = serde_json::from_str(
        &fs::read_to_string(Path::new(GT_DIR).join("gt_query_tasks.json")).unwrap(),
    )
    .unwrap();
    let tasks: Vec<Value> = all_tasks
        .into_iter()
        .filter(|t| splits.contains(t["split"].as_str().unwrap_or("")))
        .collect();
    let gt_by_id: HashMap<String, &Value> = gt_concepts
        .iter()
        .map(|c| (c["gt_id"].as_str().unwrap().to_owned(), c))
        .collect();

    let dir = temp_dir("mode-b");
    let t_open = Instant::now();
    let catalog = UnifiedCatalog::open_with_paths(&dir, Some(&db_path)).unwrap();
    let cold_open_ms = t_open.elapsed().as_secs_f64() * 1000.0;
    let integ = catalog.verify_integrity();
    assert!(integ.ok, "Frozen catalog integrity failed: {integ:?}");

    let works = load_eval_works();
    let oracle_res = eval_rust_engine_on_tasks(&catalog, &tasks, &gt_by_id, &works, false);

    // Benchmark 1: Hot multilingual suggest P95 (Gate: <= 100ms per §8.3!)
    let mq_all: Vec<Value> = serde_json::from_str(
        &fs::read_to_string(Path::new(GT_DIR).join("gt_multilingual_queries.json")).unwrap(),
    )
    .unwrap();
    let sample_queries: Vec<String> = mq_all
        .iter()
        .filter(|q| splits.contains(q["split"].as_str().unwrap_or("")))
        .take(240)
        .filter_map(|q| q["query"].as_str().map(str::to_owned))
        .collect();
    // Warmup
    for q in sample_queries.iter().take(10) {
        let _ = catalog.suggest(q, None, &ALL_SITES, 20);
    }
    let mut suggest_ms = Vec::with_capacity(sample_queries.len());
    for q in &sample_queries {
        let t = Instant::now();
        let _ = catalog.suggest(q, None, &ALL_SITES, 20);
        suggest_ms.push(t.elapsed().as_secs_f64() * 1000.0);
    }
    let suggest_p50 = percentile_ms(&mut suggest_ms.clone(), 0.50);
    let suggest_p95 = percentile_ms(&mut suggest_ms.clone(), 0.95);
    let suggest_p99 = percentile_ms(&mut suggest_ms.clone(), 0.99);

    // Benchmark 2: Incremental RelatedTagAccumulator update + rank P95 over 1,200 works (Gate: <= 200ms!)
    let mut acc = RelatedTagAccumulator::default();
    let excl = HashSet::new();
    let mut related_ms = Vec::new();
    let mut batch_works: Vec<(SiteId, &WorkRec)> = Vec::new();
    for s in ALL_SITES {
        for w in works[&s].iter().take(300) {
            batch_works.push((s, w));
        }
    }
    for chunk in batch_works.chunks(40) {
        let t = Instant::now();
        for &(s, w) in chunk {
            let cids: Vec<String> = w
                .raw_tags
                .iter()
                .filter_map(|r| catalog.resolve_site_raw(s, r))
                .collect();
            acc.add_work(s, &w.remote, cids);
        }
        let _ = acc.rank_related(&catalog, &excl, None, 60);
        related_ms.push(t.elapsed().as_secs_f64() * 1000.0);
    }
    let related_p50 = percentile_ms(&mut related_ms.clone(), 0.50);
    let related_p95 = percentile_ms(&mut related_ms.clone(), 0.95);

    let full_report = json!({
        "splits": splits.into_iter().collect::<Vec<_>>(),
        "db_path": db_path.display().to_string(),
        "integrity": integ,
        "cold_open_ms": (cold_open_ms * 10.0).round() / 10.0,
        "oracle_mode_b": oracle_res,
        "ux_perf": {
            "suggest_queries": sample_queries.len(),
            "suggest_p50_ms": suggest_p50,
            "suggest_p95_ms": suggest_p95,
            "suggest_p99_ms": suggest_p99,
            "suggest_p95_gate_le_100ms": suggest_p95 <= 100.0,
            "related_batches": related_ms.len(),
            "related_total_works": acc.total_works(),
            "related_p50_ms": related_p50,
            "related_p95_ms": related_p95,
            "related_p95_gate_le_200ms": related_p95 <= 200.0,
        }
    });
    println!(
        "[Mode B Frozen-Catalog Rust Engine Oracle + UX Perf]: {}",
        serde_json::to_string_pretty(&full_report).unwrap()
    );
    if let Ok(out_p) = std::env::var("IMTAGE_ORACLE_REPORT_OUT")
        && !out_p.trim().is_empty()
    {
        if let Some(parent) = Path::new(&out_p).parent() {
            let _ = fs::create_dir_all(parent);
        }
        fs::write(&out_p, serde_json::to_string_pretty(&full_report).unwrap()).unwrap();
    }
    let _ = fs::remove_dir_all(&dir);
    assert!(
        suggest_p95 <= 100.0,
        "Rust hot suggest P95 ({suggest_p95}ms) exceeded 100ms gate!"
    );
    assert!(
        related_p95 <= 200.0,
        "Rust incremental related-tag update P95 ({related_p95}ms) exceeded 200ms gate!"
    );
}

#[test]
fn stage6_twelve_mandatory_scenarios_and_migration_rollback_drill() {
    let dir = temp_dir("scenarios-drill");

    // Create two versioned base DBs (v1 and v2) to verify shadow swap + instant rollback (§10.2)
    let make_base = |path: &Path, rev: &str, include_yandere_headphones: bool| {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch("PRAGMA synchronous=OFF; PRAGMA journal_mode=MEMORY;").unwrap();
        conn.execute_batch(RUNTIME_SCHEMA).unwrap();
        conn.execute_batch("BEGIN;").unwrap();
        conn.execute(
            "INSERT INTO meta VALUES ('catalog_revision', ?1), ('rule_version', 'norm-v1.1')",
            [rev],
        ).unwrap();
        let concepts = [
            ("c_headphones", "general", "耳机", "物品道具", 250000, 15),
            ("c_kimono", "general", "和服", "服装服饰", 400000, 15),
            ("c_long_hair", "general", "长发", "人物属性", 6000000, 11),
            ("c_very_long_hair", "general", "超长发", "人物属性", 900000, 11),
            ("c_twintails", "general", "双马尾", "人物属性", 1800000, 11),
            ("c_glasses", "general", "眼镜", "物品道具", 800000, 15),
            ("c_cum", "general", "精液", "性癖题材", 600000, 15),
        ];
        for (cid, kind, zh, cat, rank, mask) in concepts {
            conn.execute(
                "INSERT INTO concepts VALUES (?1,?2,?3,1,'',?4,?5,?6,'active','2026-12-31','2026-12-31')",
                params![cid, kind, zh, cat, rank, mask],
            ).unwrap();
            conn.execute(
                "INSERT INTO concept_aliases VALUES (?1,'zh',?2,?3,'zh_primary',1,'imtage')",
                params![cid, zh, zh.to_lowercase()],
            ).unwrap();
        }
        let mut terms: Vec<(&str, &str, &str, &str)> = vec![
            ("c_headphones", "danbooru", "headphones", "general"),
            ("c_headphones", "safebooru", "headphones", "general"),
            ("c_headphones", "pixiv", "ヘッドホン", "general"),
            ("c_headphones", "pixiv", "ヘッドフォン", "general"),
            ("c_kimono", "danbooru", "kimono", "general"),
            ("c_kimono", "yandere", "kimono", "general"),
            ("c_kimono", "safebooru", "kimono", "general"),
            ("c_kimono", "pixiv", "着物", "general"),
            ("c_kimono", "pixiv", "和服", "general"),
            ("c_long_hair", "danbooru", "long_hair", "general"),
            ("c_long_hair", "safebooru", "long_hair", "general"),
            ("c_long_hair", "pixiv", "ロングヘア", "general"),
            ("c_very_long_hair", "danbooru", "very_long_hair", "general"),
            ("c_very_long_hair", "safebooru", "very_long_hair", "general"),
            ("c_very_long_hair", "pixiv", "超ロングヘア", "general"),
            ("c_twintails", "danbooru", "twintails", "general"),
            ("c_twintails", "safebooru", "twintails", "general"),
            ("c_twintails", "pixiv", "ツインテール", "general"),
            ("c_glasses", "danbooru", "glasses", "general"),
            ("c_glasses", "yandere", "megane", "general"),
            ("c_glasses", "safebooru", "glasses", "general"),
            ("c_glasses", "pixiv", "眼鏡", "general"),
            ("c_cum", "danbooru", "cum", "general"),
            ("c_cum", "yandere", "cum", "general"),
            ("c_cum", "safebooru", "cum", "general"),
            ("c_cum", "pixiv", "精液", "general"),
            ("c_cum", "pixiv", "ザーメン", "general"),
        ];
        if include_yandere_headphones {
            terms.push(("c_headphones", "yandere", "headphones", "general"));
        }
        for (cid, site, raw, kind) in terms {
            conn.execute(
                "INSERT INTO site_tags VALUES (?1,?2,'',?3,'',?4,1000,0,'active','site_tag_api','ref:1','public','2026-12-31')",
                params![site, raw, raw.to_lowercase(), kind],
            ).unwrap();
            conn.execute(
                "INSERT INTO concept_mappings VALUES (?1,?2,?3,'default','R_TEST','v1.1','wiki','high','auto_approved','2026-12-31')",
                params![cid, site, raw],
            ).unwrap();
            conn.execute(
                "INSERT OR IGNORE INTO concept_aliases VALUES (?1,'en',?2,?3,'native_raw',1,?4)",
                params![cid, raw, raw.to_lowercase(), site],
            ).unwrap();
        }
        conn.execute(
            "INSERT INTO concept_relations VALUES ('c_long_hair','c_very_long_hair','narrower','v1.1','approved','danbooru_impl')",
            [],
        ).unwrap();
        conn.execute_batch("COMMIT;").unwrap();
    };

    let base_v1 = dir.join("base-v1.sqlite3");
    let base_v2 = dir.join("base-v2.sqlite3");
    make_base(&base_v1, "rev-v1", true);
    make_base(&base_v2, "rev-v2", true);

    let data_dir = dir.join("user-data");
    fs::create_dir_all(&data_dir).unwrap();
    let active_db = data_dir.join("online-tags-active.sqlite3");
    fs::copy(&base_v1, &active_db).unwrap();
    let cat = UnifiedCatalog::open_with_paths(&data_dir, Some(&active_db)).unwrap();
    assert!(cat.verify_integrity().ok);

    // Scenario 1: Single-tag 4-site search from Chinese (`耳机`) + multi-synonym Pixiv (`ヘッドホン`, `ヘッドフォン`)
    let sug = cat.suggest("耳机", None, &ALL_SITES, 5);
    assert_eq!(sug[0].cid, "c_headphones");
    let expr1 = QueryExpr {
        required_groups: vec![FilterGroup {
            items: vec![TagRef {
                cid: "c_headphones".into(),
                origin_site: Some("yandere".into()), // Provenance NEVER locks site_scope!
                origin_raw: Some("headphones".into()),
                ..Default::default()
            }],
        }],
        ..Default::default()
    };
    let cq1 = expr1.canonicalize(&cat);
    for s in ALL_SITES {
        let p = cq1.plan_for_site(&cat, s, if s == SiteId::Pixiv { 1 } else { 2 }, None);
        assert_eq!(p.status, SitePlanStatus::Executable, "site {} must execute", s.as_str());
    }
    let pix_plan1 = cq1.plan_for_site(&cat, SiteId::Pixiv, 1, None);
    assert_eq!(pix_plan1.branches.len(), 2, "Pixiv must plan BOTH synonym branches!");

    // Scenario 2 & 3: Multi-tag AND + Danbooru 2-tag cap overflow + NOT exclusion evaluated last
    let expr2 = QueryExpr {
        required_groups: vec![
            FilterGroup { items: vec![TagRef { cid: "c_long_hair".into(), ..Default::default() }] },
            FilterGroup { items: vec![TagRef { cid: "c_headphones".into(), ..Default::default() }] },
            FilterGroup { items: vec![TagRef { cid: "c_kimono".into(), ..Default::default() }] },
        ],
        excluded: vec![TagRef { cid: "c_glasses".into(), ..Default::default() }],
        ..Default::default()
    };
    let cq2 = expr2.canonicalize(&cat);
    let dan_p2 = cq2.plan_for_site(&cat, SiteId::Danbooru, 2, None);
    assert_eq!(dan_p2.branches[0].server_tokens.len(), 2);
    assert!(dan_p2.branches[0].needs_client_filter);
    assert_eq!(
        cq2.verify_work(&cat, SiteId::Danbooru, &["long_hair".into(), "headphones".into(), "kimono".into()], true),
        MatchVerdict::Satisfied
    );
    assert!(matches!(
        cq2.verify_work(&cat, SiteId::Danbooru, &["long_hair".into(), "headphones".into(), "kimono".into(), "glasses".into()], true),
        MatchVerdict::Violated(_)
    ));

    // Scenario 4 & 5: OR group + per-tag hyponym toggle (default OFF vs ON)
    let expr_hyp_off = QueryExpr {
        required_groups: vec![FilterGroup {
            items: vec![TagRef { cid: "c_long_hair".into(), include_hyponyms: false, ..Default::default() }],
        }],
        ..Default::default()
    };
    assert!(matches!(
        expr_hyp_off.canonicalize(&cat).verify_work(&cat, SiteId::Danbooru, &["very_long_hair".into()], true),
        MatchVerdict::Violated(_)
    ));
    let expr_hyp_on = QueryExpr {
        required_groups: vec![FilterGroup {
            items: vec![TagRef { cid: "c_long_hair".into(), include_hyponyms: true, ..Default::default() }],
        }],
        ..Default::default()
    };
    assert_eq!(
        expr_hyp_on.canonicalize(&cat).verify_work(&cat, SiteId::Danbooru, &["very_long_hair".into()], true),
        MatchVerdict::Satisfied
    );

    // Scenario 6: Incomplete tags (`tags_complete=false`) NEVER passed early!
    assert!(matches!(
        cq1.verify_work(&cat, SiteId::Pixiv, &["ヘッドホン".into()], false),
        MatchVerdict::InsufficientInfo(_)
    ));

    // Scenario 7: Conflict detection (same concept required AND excluded)
    let expr_conf = QueryExpr {
        required_groups: vec![FilterGroup { items: vec![TagRef { cid: "c_kimono".into(), ..Default::default() }] }],
        excluded: vec![TagRef { cid: "c_kimono".into(), ..Default::default() }],
        ..Default::default()
    };
    let cq_conf = expr_conf.canonicalize(&cat);
    assert!(!cq_conf.conflicts.is_empty());
    assert_eq!(cq_conf.plan_for_site(&cat, SiteId::Danbooru, 2, None).status, SitePlanStatus::Conflict);

    // Scenario 8: Browser reverse discovery + visibility isolation (account vs public)
    cat.set_visibility("account:test_u1").unwrap();
    let obs = cat.observe_work_tags(
        SiteId::Pixiv,
        "12345678",
        &[ObservedRawTag { raw: "R18専用新タグ".into(), kind: "unknown".into(), translated_name: String::new() }],
        "account:test_u1",
    );
    assert_eq!(obs.newly_discovered, 1);
    assert!(cat.resolve_site_raw(SiteId::Pixiv, "R18専用新タグ").is_some());
    // Switch back to public -> private account tag MUST NOT leak!
    cat.set_visibility("public").unwrap();
    assert!(cat.resolve_site_raw(SiteId::Pixiv, "R18専用新タグ").is_none());

    // Scenario 9: Negative cache 24h TTL + manual invalidation
    cat.mark_negative_cache(SiteId::Yandere, "nonexistent_tag_xyz", "public", 86_400);
    assert!(cat.is_negative_cached(SiteId::Yandere, "nonexistent_tag_xyz", "public"));
    cat.invalidate_negative_cache(Some(SiteId::Yandere));
    assert!(!cat.is_negative_cached(SiteId::Yandere, "nonexistent_tag_xyz", "public"));

    // Scenario 10: Dynamic RelatedTagAccumulator order-invariance & intersection cover
    let mut acc_a = RelatedTagAccumulator::default();
    let mut acc_b = RelatedTagAccumulator::default();
    acc_a.add_work(SiteId::Danbooru, "1", ["c_headphones".into(), "c_kimono".into()]);
    acc_a.add_work(SiteId::Pixiv, "2", ["c_headphones".into(), "c_twintails".into()]);
    acc_b.add_work(SiteId::Pixiv, "2", ["c_headphones".into(), "c_twintails".into()]);
    acc_b.add_work(SiteId::Danbooru, "1", ["c_headphones".into(), "c_kimono".into()]);
    let excl_hp: HashSet<String> = ["c_headphones".into()].into_iter().collect();
    let ra = acc_a.rank_related(&cat, &excl_hp, None, 20);
    let rb = acc_b.rank_related(&cat, &excl_hp, None, 20);
    assert_eq!(ra.len(), rb.len());
    assert_eq!(ra[0].view.cid, rb[0].view.cid);

    // Scenario 11 (§10.1): Legacy online.json upgrade preserves legacy single-site scopes!
    let legacy_json = json!({
        "route": "system",
        "rating": "all",
        "excludedTags": ["danbooru:guro", "loli"],
        "bookmarkedTags": [
            { "id": "legacy_dan", "raw": "guro", "name": "猎奇", "site": "danbooru", "siteScope": "danbooru" }
        ]
    });
    fs::write(data_dir.join("online.json"), serde_json::to_string_pretty(&legacy_json).unwrap()).unwrap();
    let loaded: config::Settings =
        serde_json::from_str(&fs::read_to_string(data_dir.join("online.json")).unwrap()).unwrap();
    assert!(loaded.excluded_tags.iter().any(|x| x == "danbooru:guro"));
    assert_eq!(loaded.bookmarked_tags[0].site_scope.as_deref(), Some("danbooru"));
    let parsed_rules: Vec<GlobalExclusionRule> = loaded
        .excluded_tags
        .iter()
        .map(|raw| {
            if let Some((site, rest)) = raw.split_once(':') {
                GlobalExclusionRule {
                    cid: String::new(),
                    raw: rest.to_owned(),
                    name: rest.to_owned(),
                    site_scope: Some(site.to_owned()),
                    include_hyponyms: false,
                }
            } else {
                GlobalExclusionRule {
                    cid: String::new(),
                    raw: raw.clone(),
                    name: raw.clone(),
                    site_scope: None,
                    include_hyponyms: false,
                }
            }
        })
        .collect();
    assert_eq!(parsed_rules[0].site_scope.as_deref(), Some("danbooru"));
    assert_eq!(parsed_rules[1].site_scope, None);

    // Scenario 12 (§10.2): Atomic Shadow Base Swap + Instant Rollback + Corrupted Base Rejection!
    let swap_rep = cat.shadow_swap_base(&base_v2).unwrap();
    assert_eq!(swap_rep.old_revision, "rev-v1");
    assert_eq!(swap_rep.new_revision, "rev-v2");
    assert!(swap_rep.integrity.ok);

    // Corrupted/invalid base MUST be rejected WITHOUT breaking live active catalog!
    let bad_base = dir.join("corrupted.sqlite3");
    fs::write(&bad_base, b"not a valid sqlite database").unwrap();
    assert!(cat.shadow_swap_base(&bad_base).is_err());
    assert_eq!(cat.resolve_site_raw(SiteId::Pixiv, "ヘッドホン").as_deref(), Some("c_headphones"));

    // Instant rollback back to rev-v1
    let rb_rep = cat.rollback_base().unwrap();
    assert_eq!(rb_rep.new_revision, "rev-v1");
    assert!(rb_rep.integrity.ok);

    let _ = fs::remove_dir_all(&dir);
}
