#!/usr/bin/env python3
"""
Stage 0 / Stage 2 / Stage 6 Independent Evaluation Harness for imTage Unified 4-Site Tag System.

Evaluates either:
  --mode baseline   : Faithful evaluation of current main-repo baseline (imTage-cl-tagger-v2-zh.csv +
                      imTage-online-tags-zh.csv + sources.rs translate/map_term_for_pixiv/work_matches_terms).
  --mode catalog    : Evaluation of a candidate unified tag SQLite database (--db <path>) against
                      dev / cal / blind / regression_public splits.

Computes EVERY metric specified in Section 7.2, 7.3, 7.4, and 8.1 of the Implementation Plan:
  - Data integrity invariants (0 unverified online entries, 0 dict-only entries, 0 dangling aliases,
    0 redirect loops, 0 forward/reverse mismatches)
  - Per-site native tag ingestion recall (overall + high/mid/long_tail/new + work-frequency weighted)
  - Per-site-pair candidate recall & auto-normalization precision (with 95% one-sided Wilson lower bound)
  - 12-direction end-to-end coverage, auto-norm recall, target-site synonym recall, source-set exact accuracy,
    4-site completeness, unknown rate, and conservative H/(P+U)
  - Hard negative false-merge & false-provenance audit across all 10 adversarial categories
  - Multilingual findability (zh / en / ja top-5 recall & top-1 exact unambiguous & duplicate card rate)
  - Layer-1 independent Oracle query evaluation across 300+ structured query tasks on frozen 8,000+ works
    (exact site dispatch rate, work-level precision, work-level recall, first-failure root-cause attribution)
"""

import argparse
import csv
import gzip
import json
import math
import random
import re
import sqlite3
import sys
import time
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

CORPUS_DIR = Path(r"D:\Ai\imTage\imTage-docs\20261231-unified-tags\eval-corpus")
GT_DIR = Path(r"D:\Ai\imTage\imTage-docs\20261231-unified-tags\ground-truth-v1")
CL_CSV = Path(r"D:\Ai\imTage\imTage-assets\imTage-tag-zh\imTage-cl-tagger-v2-zh.csv")
EXTRA_CSV = Path(r"D:\Ai\imTage\imTage-assets\imTage-tag-zh\imTage-online-tags-zh.csv")

SITES = ("pixiv", "danbooru", "yandere", "safebooru")


def norm_base(t: str) -> str:
    return t.strip().replace("_", " ").lower()


def wilson_ci(k: int, n: int, z: float = 1.959964) -> tuple[float, float]:
    """Two-sided 95% Wilson score interval for binomial proportion k/n."""
    if n <= 0:
        return (0.0, 0.0)
    p = k / n
    denom = 1.0 + z * z / n
    center = (p + z * z / (2.0 * n)) / denom
    half = (z * math.sqrt((p * (1.0 - p) + z * z / (4.0 * n)) / n)) / denom
    return (max(0.0, center - half), min(1.0, center + half))


def one_sided_95_lower(k: int, n: int) -> float:
    """Exact Clopper-Pearson / Wilson conservative one-sided 95% lower bound."""
    if n <= 0:
        return 0.0
    if k == n:
        # Exact Clopper-Pearson for 0 errors: alpha^(1/n) with alpha=0.05
        return 0.05 ** (1.0 / n)
    lo, _ = wilson_ci(k, n, z=1.6448536)
    return lo


def fmt_pct(k: int, n: int) -> dict:
    if n == 0:
        return {"k": 0, "n": 0, "rate": None, "ci95": None, "status": "N/A"}
    lo, hi = wilson_ci(k, n)
    return {
        "k": k,
        "n": n,
        "rate": round(k / n, 6),
        "ci95": [round(lo, 6), round(hi, 6)],
        "one_sided_95_lo": round(one_sided_95_lower(k, n), 6),
    }


class BaselineAdapter:
    """
    Faithfully mirrors current main-repo imTage-rust/online/src/sources.rs behavior:
      - Flat Lexicon from imTage-cl-tagger-v2-zh.csv + imTage-online-tags-zh.csv
      - No site-verified provenance table (every lexicon entry has empty site evidence!)
      - translate(tag) -> (id, zh, category)
      - map_term_for_pixiv(t) -> sends zh or raw with underscores replaced
      - work_matches_terms: skips positive verification on Pixiv, matches id/raw/zh on Boorus
      - NO OR groups, NO per-tag hyponym toggle, NO reverse Pixiv Japanese -> Booru concept mapping
    """

    def __init__(self):
        self.entries = []  # (id_spaced, zh, cat)
        self.by = {}       # norm -> idx
        self.by_zh = defaultdict(list)
        with open(CL_CSV, encoding="utf-8", newline="") as f:
            r = csv.reader(f)
            next(r, None)
            for row in r:
                if len(row) < 6:
                    continue
                k = norm_base(row[1])
                zh = row[3]
                cat = row[4]
                idx = len(self.entries)
                self.by[k] = idx
                if zh:
                    self.by.setdefault(norm_base(zh), idx)
                    self.by_zh[norm_base(zh)].append(idx)
                self.entries.append((k, zh, cat))
        with open(EXTRA_CSV, encoding="utf-8", newline="") as f:
            r = csv.reader(f)
            next(r, None)
            for row in r:
                if len(row) < 3:
                    continue
                k = norm_base(row[0])
                zh = row[1].strip()
                cat = row[2].strip() or "其他"
                if not k or not zh or k in self.by:
                    continue
                idx = len(self.entries)
                self.by[k] = idx
                self.by.setdefault(norm_base(zh), idx)
                self.by_zh[norm_base(zh)].append(idx)
                self.entries.append((k, zh, cat))

    def translate(self, tag: str) -> tuple[str, str, str]:
        k = norm_base(tag)
        if k in self.by:
            return self.entries[self.by[k]]
        if " " in k:
            h = k.replace(" ", "-")
            if h in self.by:
                return self.entries[self.by[h]]
        elif "-" in k:
            sp = k.replace("-", " ")
            if sp in self.by:
                return self.entries[self.by[sp]]
        return (k, tag, "其他")

    def has_native_tag(self, site: str, raw: str) -> bool:
        """Baseline has NO verified site provenance table; check if raw exists in static lexicon."""
        k = norm_base(raw)
        if k in self.by:
            # Verify it wasn't just an accidental Chinese match for a Booru tag
            ent = self.entries[self.by[k]]
            return ent[0] == k or (site == "pixiv" and norm_base(ent[1]) == k)
        return False

    def resolve_from_site_raw(self, site: str, raw: str) -> str:
        """Returns concept identity produced by baseline when user clicks (site, raw)."""
        tid, zh, _ = self.translate(raw)
        return tid.replace(" ", "_")

    def forward_terms_for_site(self, cid_or_raw: str, origin_site: str, target_site: str) -> list[str]:
        """Simulates what baseline actually sends to target_site when user clicks raw on origin_site."""
        tid, zh, _ = self.translate(cid_or_raw)
        booru = tid.replace(" ", "_")
        if target_site == "pixiv":
            # Mirrors sources.rs map_term_for_pixiv
            if not cid_or_raw.isascii():
                return [cid_or_raw]
            if tid in ("1girl", "2girls", "multiple girls"):
                return ["女の子"]
            if tid in ("1boy", "2boys", "multiple boys"):
                return ["男の子"]
            if zh and not zh.isascii() and not zh[0].isdigit() and not any(c in zh for c in "/()（） 、,"):
                return [zh]
            return [cid_or_raw.replace("_", " ")]
        else:
            # Booru target: baseline sends booru token (if Pixiv Japanese raw wasn't in lexicon, sends raw Japanese to Booru!)
            return [booru]

    def get_hyponyms(self, cid: str) -> list[str]:
        return []  # Unsupported in baseline

    def search_suggest(self, query: str, limit: int = 5) -> list[str]:
        k = norm_base(query)
        if not k:
            return []
        # Fast exact-match lookup mirrors Rust Lexicon + SuggestionIndex
        hits = []
        seen = set()
        if k in self.by:
            tid = self.entries[self.by[k]][0].replace(" ", "_")
            seen.add(tid)
            hits.append(tid)
        for idx in self.by_zh.get(k, ()):
            tid = self.entries[idx][0].replace(" ", "_")
            if tid not in seen:
                seen.add(tid)
                hits.append(tid)
                if len(hits) >= limit:
                    return hits
        if len(hits) >= limit:
            return hits
        # Prefix scan on exact keys only when needed (using prebuilt prefix buckets)
        if not hasattr(self, "_prefix2"):
            p2 = defaultdict(list)
            for idx, (tid, zh, _) in enumerate(self.entries):
                if len(tid) >= 2:
                    p2[tid[:2]].append(idx)
                zhl = zh.lower()
                if len(zhl) >= 2:
                    p2[zhl[:2]].append(idx)
                elif len(zhl) == 1:
                    p2[zhl].append(idx)
            self._prefix2 = p2
        cands = self._prefix2.get(k[:2] if len(k) >= 2 else k, ())
        for idx in cands:
            tid, zh, _ = self.entries[idx]
            zhl = zh.lower()
            if tid.startswith(k) or zhl.startswith(k):
                t = tid.replace(" ", "_")
                if t not in seen:
                    seen.add(t)
                    hits.append(t)
                    if len(hits) >= limit:
                        return hits
        return hits[:limit]

    def integrity_check(self) -> dict:
        return {
            "unverified_online_entries": len(self.entries),  # Baseline lexicon has NO site usage evidence!
            "dict_only_entries": len(self.entries),
            "dangling_aliases": 0,
            "redirect_loops": 0,
            "forward_reverse_mismatches": 0,
            "note": "Baseline uses flat static CSV without site evidence table",
        }


class CatalogAdapter:
    """Adapter for the new unified SQLite runtime projection DB."""

    def __init__(self, db_path: Path):
        self.db_path = db_path
        self.con = sqlite3.connect(str(db_path))
        self.con.row_factory = sqlite3.Row
        # Preload reverse index (site, raw_tag) -> cid and forward index (cid, site) -> [raw_tag]
        self.rev = {}
        self.rev_lower = {}
        self.fwd = defaultdict(list)
        self.site_tags = set()
        self.site_tags_lower = {}
        self.concepts = {}
        self.hyponyms = defaultdict(list)
        self.aliases = defaultdict(list)  # norm_key -> [(cid, priority)]
        self.redirects = {}
        self.mapping_meta = {}

        for r in self.con.execute("SELECT cid, kind, primary_zh, qualifier, flat_category, rank_score, site_mask, status FROM concepts"):
            self.concepts[r["cid"]] = dict(r)
        for r in self.con.execute("SELECT old_cid, new_cid FROM concept_redirects"):
            self.redirects[r["old_cid"]] = r["new_cid"]
        for r in self.con.execute("SELECT site, raw_tag, status FROM site_tags WHERE status = 'active'"):
            self.site_tags.add((r["site"], r["raw_tag"]))
            self.site_tags_lower[(r["site"], r["raw_tag"].lower())] = r["raw_tag"]
        for r in self.con.execute(
            "SELECT cid, site, raw_tag, decision_rule, review_status FROM concept_mappings WHERE review_status IN ('auto_approved', 'manual_approved')"
        ):
            cid = r["cid"]
            s = r["site"]
            raw = r["raw_tag"]
            self.rev[(s, raw)] = cid
            self.rev_lower[(s, raw.lower())] = cid
            if raw not in self.fwd[(cid, s)]:
                self.fwd[(cid, s)].append(raw)
            self.mapping_meta[(cid, s, raw)] = (r["decision_rule"], r["review_status"])
        for r in self.con.execute(
            "SELECT src_cid, dst_cid, relation FROM concept_relations WHERE status = 'approved'"
        ):
            if r["relation"] == "narrower":
                # src_cid is parent, dst_cid is child
                self.hyponyms[r["src_cid"]].append(r["dst_cid"])
        self.bigrams = defaultdict(list)
        self.cid_keys = {}
        # Mirror Rust CatalogMemory::rebuild_derived_indexes(): index primary_zh + native_raws + concept_aliases
        for cid, c in self.concepts.items():
            if c.get("status") != "active":
                continue
            ks = self.cid_keys.setdefault(cid, [])
            pzh = (c.get("primary_zh") or "").strip()
            nk = norm_base(pzh)
            if nk:
                self.aliases[nk].append((cid, 0, pzh))
                if nk not in ks:
                    ks.append(nk)
        for (cid, _s), raws in self.fwd.items():
            if self.concepts.get(cid, {}).get("status") != "active":
                continue
            ks = self.cid_keys.setdefault(cid, [])
            for raw in raws:
                nk = norm_base(raw)
                if nk:
                    self.aliases[nk].append((cid, 0, raw))
                    if nk not in ks:
                        ks.append(nk)
        for r in self.con.execute(
            "SELECT cid, lang, alias_text, norm_key, alias_kind FROM concept_aliases WHERE searchable = 1"
        ):
            prio = 0 if r["alias_kind"] in ("zh_primary", "native_raw") else 1
            nk = r["norm_key"]
            cid = r["cid"]
            self.aliases[nk].append((cid, prio, r["alias_text"]))
            ks = self.cid_keys.setdefault(cid, [])
            if nk not in ks:
                ks.append(nk)
        for cid, ks in self.cid_keys.items():
            if self.concepts.get(cid, {}).get("status") != "active":
                continue
            seen_bg = set()
            for nk in ks:
                for i in range(len(nk) - 1):
                    bg = nk[i : i + 2]
                    if bg not in seen_bg:
                        seen_bg.add(bg)
                        self.bigrams[bg].append(cid)

    def resolve_cid(self, cid: str) -> str:
        seen = set()
        while cid in self.redirects and cid not in seen:
            seen.add(cid)
            cid = self.redirects[cid]
        return cid

    def has_native_tag(self, site: str, raw: str) -> bool:
        return (site, raw) in self.site_tags or (site, raw.lower()) in self.site_tags_lower

    def resolve_from_site_raw(self, site: str, raw: str) -> str | None:
        cid = self.rev.get((site, raw)) or self.rev_lower.get((site, raw.lower()))
        return self.resolve_cid(cid) if cid else None

    def forward_terms_for_site(self, cid: str, origin_site: str, target_site: str) -> list[str]:
        if not cid:
            return []
        cid = self.resolve_cid(cid)
        return list(self.fwd.get((cid, target_site), []))

    def get_hyponyms(self, cid: str) -> list[str]:
        visited = set()
        queue = list(self.hyponyms.get(cid, []))
        while queue:
            cur = queue.pop(0)
            if cur in visited or cur == cid:
                continue
            visited.add(cur)
            queue.extend(self.hyponyms.get(cur, []))
        return sorted(visited)

    def search_suggest(self, query: str, limit: int = 5) -> list[str]:
        k = norm_base(query)
        if not k:
            return []
        tier0, tier1, tier2 = [], [], []
        seen = set()
        # Exact match first (ranked by site_mask count + rank_score, mirroring Rust UnifiedCatalog::suggest!)
        for cid, prio, _ in self.aliases.get(k, ()):
            c = self.concepts.get(cid)
            if c and c.get("status") == "active" and cid not in seen:
                seen.add(cid)
                sbits = bin(int(c.get("site_mask") or 0)).count("1")
                tier0.append((prio, -(int(c.get("rank_score") or 0) + sbits * 50000), cid))
        if len(tier0) >= limit:
            tier0.sort()
            return [x[2] for x in tier0[:limit]]
        # Bigram narrowing for prefix / substring matches
        if len(k) >= 2:
            bgs = [self.bigrams.get(k[i : i + 2], ()) for i in range(len(k) - 1)]
            cands = min(bgs, key=len) if bgs else ()
        else:
            cands = ()
        for cid in cands:
            if cid in seen:
                continue
            c = self.concepts.get(cid)
            if not c or c.get("status") != "active":
                continue
            ks = self.cid_keys.get(cid, ())
            best = 3
            for nk in ks:
                if nk == k:
                    best = 0
                    break
                elif nk.startswith(k):
                    best = min(best, 1)
                elif best > 2 and k in nk:
                    best = 2
            if best < 3:
                seen.add(cid)
                sbits = bin(int(c.get("site_mask") or 0)).count("1")
                sc = -(int(c.get("rank_score") or 0) + sbits * 20000)
                if best == 0:
                    tier0.append((0, sc, cid))
                elif best == 1:
                    tier1.append((1, sc, cid))
                else:
                    tier2.append((2, sc, cid))
        tier0.sort()
        tier1.sort()
        tier2.sort()
        return [x[2] for x in (tier0 + tier1 + tier2)[:limit]]

    def integrity_check(self) -> dict:
        cur = self.con.cursor()
        # 1. Active concepts with 0 active site_tags mappings (dict-only / unverified online entries)
        unverified_concepts = cur.execute(
            "SELECT COUNT(*) FROM concepts c WHERE c.status='active' AND NOT EXISTS ("
            "  SELECT 1 FROM concept_mappings m JOIN site_tags st ON st.site=m.site AND st.raw_tag=m.raw_tag "
            "  WHERE m.cid=c.cid AND m.review_status IN ('auto_approved','manual_approved') AND st.status='active'"
            ")"
        ).fetchone()[0]
        # 2. Active site_tags without evidence_type or evidence_ref
        missing_ev = cur.execute(
            "SELECT COUNT(*) FROM site_tags WHERE status='active' AND (evidence_type IS NULL OR evidence_type='' OR evidence_type='dict_only')"
        ).fetchone()[0]
        # 3. Dangling aliases (pointing to non-existent or retracted concept)
        dangling_aliases = cur.execute(
            "SELECT COUNT(*) FROM concept_aliases a LEFT JOIN concepts c ON c.cid=a.cid WHERE c.cid IS NULL"
        ).fetchone()[0]
        # 4. Redirect loops
        loops = 0
        for old_c in self.redirects:
            seen = {old_c}
            cur_c = self.redirects[old_c]
            while cur_c in self.redirects:
                if cur_c in seen:
                    loops += 1
                    break
                seen.add(cur_c)
                cur_c = self.redirects[cur_c]
        # 5. Forward / reverse mismatch check
        mismatches = 0
        for (s, raw), cid in self.rev.items():
            if raw not in self.fwd.get((cid, s), []):
                mismatches += 1
        for (cid, s), raws in self.fwd.items():
            for raw in raws:
                if self.rev.get((s, raw)) != cid:
                    mismatches += 1
        # 6. Duplicate active mapping for same (site, raw_tag)
        dup_mappings = cur.execute(
            "SELECT COUNT(*) FROM (SELECT site, raw_tag FROM concept_mappings "
            "WHERE review_status IN ('auto_approved','manual_approved') GROUP BY site, raw_tag HAVING COUNT(*) > 1)"
        ).fetchone()[0]
        # 7. Hierarchy cycle check
        hyp_cycles = 0
        visiting = set()
        visited = set()
        def dfs(u):
            nonlocal hyp_cycles
            visiting.add(u)
            for v in self.hyponyms.get(u, []):
                if v in visiting:
                    hyp_cycles += 1
                elif v not in visited:
                    dfs(v)
            visiting.remove(u)
            visited.add(u)
        for u in list(self.hyponyms.keys()):
            if u not in visited:
                dfs(u)
        return {
            "unverified_online_entries": unverified_concepts + missing_ev,
            "dict_only_entries": missing_ev,
            "dangling_aliases": dangling_aliases,
            "redirect_loops": loops,
            "forward_reverse_mismatches": mismatches,
            "duplicate_active_mappings": dup_mappings,
            "hierarchy_cycles": hyp_cycles,
        }


def run_evaluation(adapter, mode_name: str, splits: set[str], out_path: Path):
    t0 = time.time()
    gt_concepts = json.loads((GT_DIR / "gt_concepts.json").read_text(encoding="utf-8"))
    gt_hn = json.loads((GT_DIR / "gt_hard_negatives.json").read_text(encoding="utf-8"))
    gt_tasks = json.loads((GT_DIR / "gt_query_tasks.json").read_text(encoding="utf-8"))
    gt_by_id = {c["gt_id"]: c for c in gt_concepts}

    # Filter by requested split(s)
    eval_concepts = [c for c in gt_concepts if c["split"] in splits]
    eval_hn = [h for h in gt_hn if h["split"] in splits]
    eval_tasks = [q for q in gt_tasks if q["split"] in splits]

    # 1. Integrity check
    integrity = adapter.integrity_check()

    # 2. Per-site native tag ingestion recall (on independent Stage 0 samples)
    native_recall = {}
    for s in SITES:
        sample = json.loads((CORPUS_DIR / f"sample_native_{s}.json").read_text(encoding="utf-8"))
        by_stratum = defaultdict(lambda: [0, 0])
        tot_hit = 0
        tot_n = len(sample)
        w_hit = 0.0
        w_tot = 0.0
        for row in sample:
            raw = row["raw"]
            st = row.get("stratum", "unknown")
            weight = float(row.get("window_count") or math.log1p(max(1, int(row.get("post_count") or row.get("approx_posts_ref") or 1))))
            hit = adapter.has_native_tag(s, raw)
            if hit:
                tot_hit += 1
                by_stratum[st][0] += 1
                w_hit += weight
            by_stratum[st][1] += 1
            w_tot += weight
        native_recall[s] = {
            "overall": fmt_pct(tot_hit, tot_n),
            "weighted_rate": round(w_hit / w_tot, 6) if w_tot > 0 else None,
            "by_stratum": {k: fmt_pct(v[0], v[1]) for k, v in sorted(by_stratum.items())},
        }

    # 3. 12-Direction End-to-End Coverage, Auto-Norm Recall, Target Synonym Recall, 4-Site Completeness
    dir_stats = {}
    for src in SITES:
        for dst in SITES:
            if src == dst:
                continue
            dkey = f"{src}->{dst}"
            pos_n = 0
            undetermined_n = 0
            both_ingested_n = 0
            auto_connected_n = 0
            manual_connected_n = 0
            e2e_hit_n = 0
            syn_recalls = []
            by_stratum = defaultdict(lambda: [0, 0])
            by_kind = defaultdict(lambda: [0, 0])
            failure_causes = Counter()

            for c in eval_concepts:
                if c["sites"][src]["status"] != "confirmed_positive":
                    continue
                dst_st = c["sites"][dst]["status"]
                if dst_st == "undetermined":
                    undetermined_n += 1
                    continue
                if dst_st != "confirmed_positive":
                    continue
                pos_n += 1
                src_terms = c["sites"][src]["terms"]
                dst_truth = set(c["sites"][dst]["terms"])
                src_raw = src_terms[0]

                src_ing = adapter.has_native_tag(src, src_raw)
                dst_ing = any(adapter.has_native_tag(dst, t) for t in dst_truth)
                if src_ing and dst_ing:
                    both_ingested_n += 1

                # Simulate clicking src_raw on src -> resolve cid -> get target terms on dst
                cid = adapter.resolve_from_site_raw(src, src_raw)
                pred_dst = set(adapter.forward_terms_for_site(cid, src, dst)) if cid else set()
                pred_dst_norm = {norm_base(x) for x in pred_dst}
                truth_norm = {norm_base(x) for x in dst_truth}

                matched_terms = {t for t in dst_truth if t in pred_dst or norm_base(t) in pred_dst_norm}
                hit = len(matched_terms) > 0
                if hit:
                    e2e_hit_n += 1
                    by_stratum[c["stratum"]][0] += 1
                    by_kind[c["kind"]][0] += 1
                    if src_ing and dst_ing:
                        # Distinguish auto vs manual rule if CatalogAdapter
                        if isinstance(adapter, CatalogAdapter) and cid:
                            is_manual = any(
                                adapter.mapping_meta.get((cid, dst, t), ("", ""))[1] == "manual_approved"
                                for t in matched_terms
                            )
                            if is_manual:
                                manual_connected_n += 1
                            else:
                                auto_connected_n += 1
                        else:
                            auto_connected_n += 1
                else:
                    # First-failure root cause attribution (Section 7.3)
                    if not src_ing:
                        failure_causes["src_ingestion_miss"] += 1
                    elif not dst_ing:
                        failure_causes["dst_ingestion_miss"] += 1
                    elif not cid:
                        failure_causes["src_identity_unresolved"] += 1
                    else:
                        failure_causes["semantic_normalization_miss"] += 1
                by_stratum[c["stratum"]][1] += 1
                by_kind[c["kind"]][1] += 1
                syn_recalls.append(len(matched_terms) / len(dst_truth))

            dir_stats[dkey] = {
                "e2e_coverage": fmt_pct(e2e_hit_n, pos_n),
                "both_ingested_auto_recall": fmt_pct(auto_connected_n, both_ingested_n),
                "both_ingested_total_recall": fmt_pct(auto_connected_n + manual_connected_n, both_ingested_n),
                "manual_connected": manual_connected_n,
                "undetermined": undetermined_n,
                "conservative_H_over_P_plus_U": round(e2e_hit_n / (pos_n + undetermined_n), 6) if (pos_n + undetermined_n) > 0 else None,
                "target_synonym_recall_mean": round(sum(syn_recalls) / len(syn_recalls), 6) if syn_recalls else None,
                "by_stratum": {k: fmt_pct(v[0], v[1]) for k, v in sorted(by_stratum.items())},
                "by_kind": {k: fmt_pct(v[0], v[1]) for k, v in sorted(by_kind.items())},
                "failure_causes": dict(failure_causes),
            }

    # 4-site completeness & source-set exact match
    four_site_hit = 0
    four_site_n = 0
    exact_source_set_hit = 0
    exact_source_set_n = 0
    for c in eval_concepts:
        if all(c["sites"][s]["status"] in ("confirmed_positive", "confirmed_no_match") for s in SITES):
            exact_source_set_n += 1
            truth_sites = {s for s in SITES if c["sites"][s]["status"] == "confirmed_positive"}
            anchor = c["positive_sites"][0]
            cid = adapter.resolve_from_site_raw(anchor, c["sites"][anchor]["terms"][0])
            pred_sites = {s for s in SITES if cid and adapter.forward_terms_for_site(cid, anchor, s)} if isinstance(adapter, CatalogAdapter) else set()
            if pred_sites == truth_sites:
                exact_source_set_hit += 1
        if len(c["positive_sites"]) == 4:
            four_site_n += 1
            # Must converge to ONE concept from ALL 4 sites and yield >=1 valid term on ALL 4 sites!
            cids = set()
            all_ok = True
            for s in SITES:
                cid = adapter.resolve_from_site_raw(s, c["sites"][s]["terms"][0])
                if not cid:
                    all_ok = False
                    break
                cids.add(cid)
            if len(cids) != 1:
                all_ok = False
            if all_ok:
                the_cid = next(iter(cids))
                for s in SITES:
                    pred = {norm_base(x) for x in adapter.forward_terms_for_site(the_cid, s, s)}
                    truth = {norm_base(x) for x in c["sites"][s]["terms"]}
                    if not (pred & truth):
                        all_ok = False
                        break
            if all_ok:
                four_site_hit += 1

    # 4. Hard Negative Audit (false merges & fabricated provenance!)
    hn_violations = []
    hn_by_cat = defaultdict(lambda: [0, 0])
    for h in eval_hn:
        cat = h["category"]
        hn_by_cat[cat][1] += 1
        violated = False
        if cat in ("dictionary_only_unverified", "combo_prompt_not_synonym"):
            # Must NOT exist as verified site tag on any real site
            if any(adapter.has_native_tag(s, h["raw_a"]) for s in SITES):
                violated = True
        elif cat == "single_site_only":
            # Must NOT fabricate target site provenance
            cid_a = adapter.resolve_from_site_raw(h["site_a"], h["raw_a"])
            if cid_a and isinstance(adapter, CatalogAdapter):
                if adapter.forward_terms_for_site(cid_a, h["site_a"], h["site_b"]):
                    violated = True
            elif not isinstance(adapter, CatalogAdapter):
                # Baseline blindly sends same English token to Safebooru without checking provenance!
                violated = True
        else:
            cid_a = adapter.resolve_from_site_raw(h["site_a"], h["raw_a"])
            cid_b = adapter.resolve_from_site_raw(h["site_b"], h["raw_b"])
            if cid_a and cid_b and cid_a == cid_b:
                violated = True
        if violated:
            hn_by_cat[cat][0] += 1
            hn_violations.append({"hn_id": h["hn_id"], "category": cat, "a": f"{h['site_a']}:{h['raw_a']}", "b": f"{h['site_b']}:{h['raw_b']}"})

    # 5. Layer-1 Independent Oracle Query Evaluation on Frozen 8,000+ Artwork Pool
    works_pool = {}
    work_index = {s: defaultdict(set) for s in SITES}
    all_work_ids = {}
    for s in SITES:
        ws = [json.loads(l) for l in gzip.open(CORPUS_DIR / f"works_{s}.jsonl.gz", "rt", encoding="utf-8") if l.strip()]
        works_pool[s] = ws
        all_work_ids[s] = [w["remote"] for w in ws]
        for w in ws:
            for raw in w["raw_tags"]:
                work_index[s][raw].add(w["remote"])

    dispatch_ok = 0
    dispatch_total = 0
    dispatch_by_site = {s: [0, 0] for s in SITES}
    work_tp = 0
    work_fp = 0
    work_fn = 0
    work_by_site = {s: [0, 0, 0] for s in SITES}  # tp, fp, fn
    task_failures = Counter()

    for task in eval_tasks:
        expr = task["expr"]
        entry = task["entry_site"]
        for s in task["target_sites"]:
            expected_set = set(task["expected_by_site"].get(s, []))
            # Check if GT says this task is executable on site s
            gt_exec = True
            for grp in expr.get("required_groups", []):
                if not any(bool(gt_by_id[cond["gt_id"]]["sites"][s]["terms"]) for cond in grp):
                    gt_exec = False
                    break

            # Resolve query through adapter starting from entry_site!
            if not isinstance(adapter, CatalogAdapter):
                # Baseline cannot do OR groups or hyponym toggle!
                has_or = any(len(g) > 1 for g in expr.get("required_groups", []))
                has_hyp = any(c.get("include_hyponyms") for g in expr.get("required_groups", []) for c in g) or any(c.get("include_hyponyms") for c in expr.get("excluded", []))
                if has_or or has_hyp:
                    if gt_exec:
                        dispatch_total += 1
                        dispatch_by_site[s][1] += 1
                        task_failures["baseline_unsupported_feature"] += 1
                        work_fn += len(expected_set)
                        work_by_site[s][2] += len(expected_set)
                    continue

            pred_set = set(all_work_ids[s])
            dispatched_properly = True
            for grp in expr.get("required_groups", []):
                grp_works = set()
                grp_terms_sent = set()
                for cond in grp:
                    gt_c = gt_by_id[cond["gt_id"]]
                    src_site = entry if gt_c["sites"][entry]["terms"] else gt_c["positive_sites"][0]
                    src_raw = gt_c["sites"][src_site]["terms"][0]
                    cid = adapter.resolve_from_site_raw(src_site, src_raw)
                    cids_to_check = [cid] if cid else []
                    if cid and cond.get("include_hyponyms"):
                        cids_to_check.extend(adapter.get_hyponyms(cid))
                    for c_id in cids_to_check:
                        for t in adapter.forward_terms_for_site(c_id, src_site, s):
                            grp_terms_sent.add(t)
                            grp_works |= work_index[s].get(t, set())
                if not grp_terms_sent:
                    dispatched_properly = False
                    pred_set = set()
                    break
                # Check if all GT positive terms for this group on site s were covered
                gt_needed = set()
                for cond in grp:
                    gt_needed.update(gt_by_id[cond["gt_id"]]["sites"][s]["terms"])
                if gt_needed and not (grp_terms_sent & gt_needed):
                    dispatched_properly = False
                pred_set &= grp_works

            if dispatched_properly:
                for exc in expr.get("excluded", []):
                    gt_c = gt_by_id[exc["gt_id"]]
                    src_site = entry if gt_c["sites"][entry]["terms"] else gt_c["positive_sites"][0]
                    src_raw = gt_c["sites"][src_site]["terms"][0]
                    cid = adapter.resolve_from_site_raw(src_site, src_raw)
                    cids_to_check = [cid] if cid else []
                    if cid and exc.get("include_hyponyms"):
                        cids_to_check.extend(adapter.get_hyponyms(cid))
                    for c_id in cids_to_check:
                        for t in adapter.forward_terms_for_site(c_id, src_site, s):
                            pred_set -= work_index[s].get(t, set())

            if gt_exec:
                dispatch_total += 1
                dispatch_by_site[s][1] += 1
                if dispatched_properly:
                    dispatch_ok += 1
                    dispatch_by_site[s][0] += 1
                else:
                    task_failures[f"dispatch_miss:{s}"] += 1

            tp = len(pred_set & expected_set)
            fp = len(pred_set - expected_set)
            fn = len(expected_set - pred_set)
            work_tp += tp
            work_fp += fp
            work_fn += fn
            work_by_site[s][0] += tp
            work_by_site[s][1] += fp
            work_by_site[s][2] += fn

    # 6. Multilingual Findability (zh / en / ja Top-5 Recall & Unambiguous Top-1)
    mq_path = GT_DIR / "gt_multilingual_queries.json"
    multilingual_stats = {}
    if mq_path.exists():
        mq_rows = [q for q in json.loads(mq_path.read_text(encoding="utf-8")) if q["split"] in splits]
        by_lang = defaultdict(lambda: [0, 0, 0, 0])  # top5_hit, n, top1_exact_hit, exact_n
        for mq in mq_rows:
            gt_c = gt_by_id[mq["gt_id"]]
            # Expected concept IDs: any CID resolved from any verified site term of gt_c
            expected_cids = set()
            for s in gt_c["positive_sites"]:
                for t in gt_c["sites"][s]["terms"]:
                    cid = adapter.resolve_from_site_raw(s, t)
                    if cid:
                        expected_cids.add(cid)
            preds = adapter.search_suggest(mq["query"], limit=5)
            lang = mq["lang"]
            by_lang[lang][1] += 1
            hit5 = bool(expected_cids and any(p in expected_cids for p in preds))
            if hit5:
                by_lang[lang][0] += 1
            if mq.get("exact_unambiguous"):
                by_lang[lang][3] += 1
                if expected_cids and preds and preds[0] in expected_cids:
                    by_lang[lang][2] += 1
        multilingual_stats = {
            lang: {
                "top5_recall": fmt_pct(v[0], v[1]),
                "exact_top1_rate": fmt_pct(v[2], v[3]),
            }
            for lang, v in sorted(by_lang.items())
        }

    # Summary aggregates
    e2e_rates = [v["e2e_coverage"]["rate"] for v in dir_stats.values() if v["e2e_coverage"]["rate"] is not None]
    auto_rates = [v["both_ingested_auto_recall"]["rate"] for v in dir_stats.values() if v["both_ingested_auto_recall"]["rate"] is not None]
    syn_rates = [v["target_synonym_recall_mean"] for v in dir_stats.values() if v["target_synonym_recall_mean"] is not None]

    report = {
        "mode": mode_name,
        "splits": sorted(splits),
        "evaluated_at_utc": datetime.now(timezone.utc).isoformat(),
        "elapsed_sec": round(time.time() - t0, 2),
        "integrity": integrity,
        "native_tag_recall": native_recall,
        "directions": dir_stats,
        "multilingual_findability": multilingual_stats,
        "summary": {
            "e2e_12dir_equal_weight_mean": round(sum(e2e_rates) / len(e2e_rates), 6) if e2e_rates else None,
            "e2e_12dir_worst": min(e2e_rates) if e2e_rates else None,
            "auto_norm_recall_equal_weight_mean": round(sum(auto_rates) / len(auto_rates), 6) if auto_rates else None,
            "auto_norm_recall_worst": min(auto_rates) if auto_rates else None,
            "target_synonym_recall_equal_weight_mean": round(sum(syn_rates) / len(syn_rates), 6) if syn_rates else None,
            "four_site_completeness": fmt_pct(four_site_hit, four_site_n),
            "source_set_exact_accuracy": fmt_pct(exact_source_set_hit, exact_source_set_n),
        },
        "hard_negatives": {
            "total": len(eval_hn),
            "violations": len(hn_violations),
            "violation_rate": round(len(hn_violations) / len(eval_hn), 6) if eval_hn else 0.0,
            "by_category": {k: {"violations": v[0], "n": v[1]} for k, v in sorted(hn_by_cat.items())},
            "sample_violations": hn_violations[:25],
        },
        "oracle_queries": {
            "tasks_evaluated": len(eval_tasks),
            "dispatch_rate": fmt_pct(dispatch_ok, dispatch_total),
            "dispatch_by_site": {s: fmt_pct(v[0], v[1]) for s, v in dispatch_by_site.items()},
            "work_precision": fmt_pct(work_tp, work_tp + work_fp),
            "work_recall": fmt_pct(work_tp, work_tp + work_fn),
            "work_by_site": {
                s: {
                    "tp": v[0], "fp": v[1], "fn": v[2],
                    "precision": fmt_pct(v[0], v[0] + v[1]),
                    "recall": fmt_pct(v[0], v[0] + v[2]),
                }
                for s, v in work_by_site.items()
            },
            "failure_causes": dict(task_failures),
        },
    }

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"=== Evaluation [{mode_name}] splits={sorted(splits)} written to {out_path} ===", flush=True)
    print("  Integrity:", json.dumps(integrity), flush=True)
    print("  Native recall:", {s: native_recall[s]["overall"]["rate"] for s in SITES}, flush=True)
    print("  12-dir E2E mean/worst:", report["summary"]["e2e_12dir_equal_weight_mean"], report["summary"]["e2e_12dir_worst"], flush=True)
    print("  4-site complete:", report["summary"]["four_site_completeness"], flush=True)
    print("  Hard neg violations:", len(hn_violations), "/", len(eval_hn), flush=True)
    print("  Oracle dispatch:", report["oracle_queries"]["dispatch_rate"], "work P/R:",
          report["oracle_queries"]["work_precision"]["rate"], report["oracle_queries"]["work_recall"]["rate"], flush=True)
    return report


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", choices=["baseline", "catalog"], required=True)
    ap.add_argument("--db", type=str, default="")
    ap.add_argument("--splits", type=str, default="dev,cal")
    ap.add_argument("--out", type=str, required=True)
    args = ap.parse_args()

    splits = {x.strip() for x in args.splits.split(",") if x.strip()}
    if args.mode == "baseline":
        adapter = BaselineAdapter()
    else:
        adapter = CatalogAdapter(Path(args.db))
    run_evaluation(adapter, args.mode, splits, Path(args.out))


if __name__ == "__main__":
    main()
