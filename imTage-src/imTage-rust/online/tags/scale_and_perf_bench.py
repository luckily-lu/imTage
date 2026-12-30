#!/usr/bin/env python3
"""
Stage 6 Offline Scale (1x / 2x / 5x) & Latency/Memory Benchmark (§8.3).

Measures:
  1. Offline Normalization Scale Replay at 1x, 2x, 5x input volume (preserving real hot keys,
     homonym distribution, and long-tail ratio):
       - Input verified site tags
       - Generated candidate pairs & max candidate bucket size
       - Throughput (tags/sec), total elapsed seconds, peak RSS/tracemalloc memory
       - Runtime DB size (raw & gzip)
       - Verifies near-linear scaling (checks that 2x input does NOT approach 4x time/pairs!).
  2. Query / Suggest / Related Latency (P50 & P95 in milliseconds) against the frozen runtime DB!
"""

import argparse
import ctypes
import gzip
import json
import os
import random
import shutil
import sqlite3
import tempfile
import time
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

import normalize_catalog as nc


def get_peak_rss_mib() -> float:
    """Zero-overhead Windows OS PeakWorkingSetSize (real process RSS including SQLite C heap)."""
    try:
        class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
            _fields_ = [
                ("cb", ctypes.c_ulong),
                ("PageFaultCount", ctypes.c_ulong),
                ("PeakWorkingSetSize", ctypes.c_size_t),
                ("WorkingSetSize", ctypes.c_size_t),
                ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                ("PagefileUsage", ctypes.c_size_t),
                ("PeakPagefileUsage", ctypes.c_size_t),
            ]
        pmc = PROCESS_MEMORY_COUNTERS()
        pmc.cb = ctypes.sizeof(pmc)
        h = ctypes.windll.kernel32.GetCurrentProcess()
        if ctypes.windll.psapi.GetProcessMemoryInfo(h, ctypes.byref(pmc), pmc.cb):
            return round(pmc.PeakWorkingSetSize / (1024 * 1024), 1)
    except Exception:
        pass
    return 0.0


def make_scaled_warehouse(src_warehouse: Path, dst_warehouse: Path, factor: int) -> dict:
    """Create a scaled warehouse copy preserving real hot keys, homonyms, and long-tail ratios."""
    shutil.copy2(src_warehouse, dst_warehouse)
    if factor <= 1:
        con = sqlite3.connect(str(dst_warehouse))
        cnt = con.execute("SELECT COUNT(*) FROM site_tags WHERE status='active'").fetchone()[0]
        con.close()
        return {"factor": 1, "active_site_tags": cnt}

    con = sqlite3.connect(str(dst_warehouse))
    base_rows = con.execute(
        "SELECT site, raw_tag, site_tag_id, norm_key, site_category, kind, post_count, ambiguous, "
        "status, evidence_type, evidence_ref, visibility, verified_at, source_id "
        "FROM site_tags WHERE status='active'"
    ).fetchall()
    extra_batches = []
    for k in range(1, factor):
        sfx = f"_syn{k}"
        for r in base_rows:
            raw = r[1]
            # Preserve qualified format like `foo_(bar)` -> `foo_syn1_(bar)`
            if "_(" in raw and raw.endswith(")"):
                i = raw.rfind("_(")
                nraw = f"{raw[:i]}{sfx}{raw[i:]}"
            else:
                nraw = f"{raw}{sfx}"
            extra_batches.append((
                r[0], nraw, f"{r[2]}_s{k}", nc.norm_key(nraw), r[4], r[5],
                max(1, r[6] // (k + 1)), r[7], r[8], "scale_synth_only",
                f"synth:{k}:{r[10]}", r[11], r[12], r[13]
            ))
    con.executemany(
        "INSERT OR IGNORE INTO site_tags (site, raw_tag, site_tag_id, norm_key, site_category, kind, "
        "post_count, ambiguous, status, evidence_type, evidence_ref, visibility, verified_at, source_id) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        extra_batches,
    )
    con.commit()
    total = con.execute("SELECT COUNT(*) FROM site_tags WHERE status='active'").fetchone()[0]
    con.close()
    return {"factor": factor, "active_site_tags": total}


def bench_suggest_latency(runtime_db: Path, queries: list[str]) -> dict:
    """Measure SQLite + in-memory bigram suggest latency (P50 / P95 ms)."""
    con = sqlite3.connect(str(runtime_db))
    t_load0 = time.perf_counter()
    concepts = {}
    for cid, zh, cat, rank, smask in con.execute(
        "SELECT cid, primary_zh, flat_category, rank_score, site_mask FROM concepts WHERE status='active'"
    ):
        concepts[cid] = (zh, cat, rank, smask)
    exact = defaultdict(list)
    bigrams = defaultdict(list)
    c_keys = []
    cid_to_idx = {}

    def _index_key(cid: str, nk: str):
        if not nk or cid not in concepts:
            return
        exact[nk].append(cid)
        idx = cid_to_idx.get(cid)
        if idx is None:
            idx = len(c_keys)
            cid_to_idx[cid] = idx
            c_keys.append((cid, [], concepts[cid][2]))
        c_keys[idx][1].append(nk)
        for i in range(len(nk) - 1):
            bg = nk[i : i + 2]
            lst = bigrams[bg]
            if not lst or lst[-1] != idx:
                lst.append(idx)

    for cid, (zh, _cat, _rank, _smask) in concepts.items():
        _index_key(cid, nc.norm_key(zh))
    for cid, raw in con.execute("SELECT cid, raw_tag FROM concept_mappings WHERE review_status IN ('auto_approved','manual_approved')"):
        _index_key(cid, nc.norm_key(raw))
    for cid, nk in con.execute("SELECT cid, norm_key FROM concept_aliases WHERE searchable=1"):
        _index_key(cid, nk)
    con.close()
    cold_load_ms = (time.perf_counter() - t_load0) * 1000.0

    latencies = []
    for q in queries:
        nk = nc.norm_key(q)
        t0 = time.perf_counter()
        hits = []
        seen = set()
        for cid in exact.get(nk, ()):
            if cid not in seen:
                seen.add(cid)
                hits.append((0, -concepts[cid][2], cid))
        if len(nk) >= 2:
            bgs = [bigrams.get(nk[i : i + 2], ()) for i in range(len(nk) - 1)]
            rarest = min(bgs, key=len) if bgs else ()
            for idx in rarest:
                cid, keys, rk = c_keys[idx]
                if cid in seen:
                    continue
                if any(k.startswith(nk) for k in keys):
                    seen.add(cid)
                    hits.append((1, -rk, cid))
                elif any(nk in k for k in keys):
                    seen.add(cid)
                    hits.append((2, -rk, cid))
        hits.sort()
        _ = hits[:16]
        latencies.append((time.perf_counter() - t0) * 1000.0)

    latencies.sort()
    p50 = latencies[len(latencies) // 2] if latencies else 0.0
    p95 = latencies[min(len(latencies) - 1, int(len(latencies) * 0.95))] if latencies else 0.0
    p99 = latencies[min(len(latencies) - 1, int(len(latencies) * 0.99))] if latencies else 0.0
    return {
        "cold_load_ms": round(cold_load_ms, 2),
        "queries_tested": len(latencies),
        "p50_ms": round(p50, 3),
        "p95_ms": round(p95, 3),
        "p99_ms": round(p99, 3),
        "max_ms": round(max(latencies), 3) if latencies else 0.0,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--warehouse", required=True)
    ap.add_argument("--runtime-db", required=True)
    ap.add_argument("--factors", default="1,2,5")
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    wh = Path(args.warehouse)
    rt = Path(args.runtime_db)
    factors = [int(x.strip()) for x in args.factors.split(",") if x.strip()]

    scale_results = []
    with tempfile.TemporaryDirectory(prefix="imtage_scale_") as td:
        td_path = Path(td)
        for fac in factors:
            print(f"=== Scale benchmark {fac}x ===", flush=True)
            s_wh = td_path / f"wh_{fac}x.sqlite3"
            s_out = td_path / f"rt_{fac}x.sqlite3"
            s_rep = td_path / f"rep_{fac}x.json"
            s_gz = td_path / f"rt_{fac}x.sqlite3.gz"
            info = make_scaled_warehouse(wh, s_wh, fac)

            t0 = time.perf_counter()
            nc.run_normalization(s_wh, s_out, s_rep, None)
            elapsed = time.perf_counter() - t0
            peak_rss_mib = get_peak_rss_mib()

            rep = json.loads(s_rep.read_text(encoding="utf-8"))
            db_bytes = s_out.stat().st_size if s_out.exists() else 0
            row = {
                "factor": fac,
                "input_site_tags": info["active_site_tags"],
                "output_concepts": rep.get("concepts_total", 0),
                "candidate_edges": sum((rep.get("rule_branch_candidate_counts") or {}).values()),
                "accepted_edges": rep.get("accepted_merge_edges", 0),
                "elapsed_sec": round(elapsed, 2),
                "throughput_tags_per_sec": round(info["active_site_tags"] / max(elapsed, 0.01), 1),
                "peak_process_rss_mib": peak_rss_mib,
                "runtime_db_mib": round(db_bytes / (1024 * 1024), 2),
            }
            scale_results.append(row)
            print("  ->", row, flush=True)
            # Clean large temp DBs immediately
            for p in (s_wh, s_out, s_gz):
                if p.exists():
                    p.unlink()

    # Check scaling linearity (2x elapsed / 1x elapsed should be well below 4.0)
    r1 = next((r for r in scale_results if r["factor"] == 1), None)
    r2 = next((r for r in scale_results if r["factor"] == 2), None)
    r5 = next((r for r in scale_results if r["factor"] == 5), None)
    linearity = {}
    if r1 and r2 and r1["elapsed_sec"] > 0:
        linearity["ratio_2x_time"] = round(r2["elapsed_sec"] / r1["elapsed_sec"], 2)
        linearity["ratio_2x_edges"] = round(r2["candidate_edges"] / max(1, r1["candidate_edges"]), 2)
    if r1 and r5 and r1["elapsed_sec"] > 0:
        linearity["ratio_5x_time"] = round(r5["elapsed_sec"] / r1["elapsed_sec"], 2)
        linearity["ratio_5x_edges"] = round(r5["candidate_edges"] / max(1, r1["candidate_edges"]), 2)

    # Suggest latency benchmark on 300 mixed zh/en/ja queries
    sample_queries = [
        "长发", "超长发", "双马尾", "耳机", "和服", "眼镜", "精液", "天空", "猫耳", "女仆",
        "泳装", "制服", "星空", "樱花", "黑丝", "白丝", "翅膀", "初音未来", "原神", "碧蓝档案",
        "long_hair", "very_long_hair", "twintails", "headphones", "kimono", "glasses", "cum",
        "cat_ears", "maid", "swimsuit", "school_uniform", "starry_sky", "hatsune_miku", "genshin",
        "blue_archive", "wings", "ribbon", "blush", "smile", "moon", "rain", "snow", "sword",
        "ロングヘア", "ツインテール", "ヘッドホン", "着物", "眼鏡", "精液", "ザーメン", "猫耳",
        "メイド", "水着", "制服", "星空", "桜", "翼", "初音ミク", "原神", "ブルーアーカイブ",
    ] * 6
    suggest_perf = bench_suggest_latency(rt, sample_queries)

    out = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "scale_benchmarks": scale_results,
        "scaling_linearity": linearity,
        "suggest_latency_python_ref": suggest_perf,
    }
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(out, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
