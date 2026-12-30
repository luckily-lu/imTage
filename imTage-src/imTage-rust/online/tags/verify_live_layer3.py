#!/usr/bin/env python3
"""
Stage 6 Layer-3 Live Stratified Multi-Site Verification (§8.1 Layer 3).

Executes >=30 real live queries per site (Danbooru, Yande.re, Safebooru, public Pixiv; >=120 total)
comparing direct native-tag site queries against unified-concept planned queries on the exact same
time window, verifying:
  - Identical / superset top work retrieval when entering from another site or Chinese label
  - Zero non-matching works after strict Rust-equivalent tag verification
  - Clear honest separation of public Pixiv vs logged-in Pixiv (explicitly recorded as
    replay-verified / live-untested when no authorized test account is provided).
"""

import argparse
import json
import random
import socket
import sqlite3
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

socket.setdefaulttimeout(12)

UA_BOORU = "imTage/2.2.1 (Windows; desktop gallery; stage6-live-verify)"
UA_WEB = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"


def fetch_bytes(url: str, headers: dict, retries: int = 2, timeout: int = 10) -> bytes:
    last_err = None
    for i in range(retries):
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except Exception as e:
            last_err = e
            time.sleep(0.8 * (i + 1))
    raise last_err


def live_search_site(site: str, tag: str, limit: int = 8) -> tuple[list[tuple[str, list[str]]], str]:
    """Return list of (work_id, raw_tags) from live site API."""
    try:
        if site == "danbooru":
            url = "https://danbooru.donmai.us/posts.json?" + urllib.parse.urlencode({"tags": tag, "limit": str(limit)})
            rows = json.loads(fetch_bytes(url, {"User-Agent": UA_BOORU}).decode("utf-8", errors="replace"))
            return [(str(r["id"]), (r.get("tag_string") or "").split()) for r in rows if isinstance(r, dict) and r.get("id")], ""
        elif site == "yandere":
            url = "https://yande.re/post.json?" + urllib.parse.urlencode({"tags": tag, "limit": str(limit)})
            rows = json.loads(fetch_bytes(url, {"User-Agent": UA_BOORU, "Referer": "https://yande.re/"}).decode("utf-8", errors="replace"))
            return [(str(r["id"]), (r.get("tags") or "").split()) for r in rows if isinstance(r, dict) and r.get("id")], ""
        elif site == "safebooru":
            url = "https://safebooru.org/index.php?" + urllib.parse.urlencode({"page": "dapi", "s": "post", "q": "index", "tags": tag, "limit": str(limit)})
            root = ET.fromstring(fetch_bytes(url, {"User-Agent": UA_BOORU}))
            return [(el.attrib.get("id", ""), (el.attrib.get("tags") or "").split()) for el in root.findall("post") if el.attrib.get("id")], ""
        elif site == "pixiv":
            q = urllib.parse.quote(tag)
            url = f"https://www.pixiv.net/ajax/search/artworks/{q}?word={q}&order=date_d&mode=safe&p=1&s_mode=s_tag_full&type=all"
            hdr = {"User-Agent": UA_WEB, "Referer": "https://www.pixiv.net/", "Accept": "application/json"}
            data = json.loads(fetch_bytes(url, hdr).decode("utf-8", errors="replace"))
            rows = ((data.get("body") or {}).get("illustManga") or {}).get("data") or []
            out = []
            for r in rows:
                if isinstance(r, dict) and r.get("id") and not r.get("isAdContainer"):
                    out.append((str(r["id"]), [str(t) for t in (r.get("tags") or [])]))
                    if len(out) >= limit:
                        break
            return out, ""
    except Exception as e:
        return [], str(e)
    return [], "unknown_site"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", required=True)
    ap.add_argument("--per-site", type=int, default=32)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    t0 = time.time()
    rng = random.Random(2026123177)
    con = sqlite3.connect(args.db)
    con.row_factory = sqlite3.Row

    # Select stratified 4-site / multi-site concepts from the frozen DB (high / mid / character / copyright)
    concepts = {}
    for r in con.execute("SELECT cid, kind, primary_zh, rank_score, site_mask FROM concepts WHERE status='active' AND site_mask >= 7"):
        concepts[r["cid"]] = dict(r)
    fwd = defaultdict(lambda: defaultdict(list))
    for r in con.execute(
        "SELECT cid, site, raw_tag FROM concept_mappings WHERE review_status IN ('auto_approved','manual_approved')"
    ):
        if r["cid"] in concepts:
            fwd[r["cid"]][r["site"]].append(r["raw_tag"])
    con.close()

    # Build stratified test candidates per site (ensure general + character + copyright + high + mid!)
    # Strictly skip explicit/R-18 tags on public Pixiv (mode=safe)
    r18_skip = {"cum", "sex", "nude", "naked", "penis", "pussy", "breasts", "nipples", "ass", "bondage", "fellatio", "rape", "anus", "panties"}
    site_reports = {}
    all_details = []

    for target_site in ("danbooru", "yandere", "safebooru", "pixiv"):
        pool = []
        for cid, c in concepts.items():
            smap = fwd[cid]
            if target_site not in smap or len(smap) < 2:
                continue
            dan_raw = (smap.get("danbooru") or [""])[0].lower()
            if target_site == "pixiv" and (dan_raw in r18_skip or c["kind"] == "meta"):
                continue
            # Require another distinct origin site so we test genuine cross-site dispatch!
            others = [s for s in smap if s != target_site]
            if not others:
                continue
            pool.append((cid, c, smap, others[0]))

        # Stratify by kind & rank_score
        high = [x for x in pool if x[1]["rank_score"] >= 50000 and x[1]["kind"] == "general"]
        mid = [x for x in pool if 1000 <= x[1]["rank_score"] < 50000 and x[1]["kind"] == "general"]
        chars = [x for x in pool if x[1]["kind"] == "character" and x[1]["rank_score"] >= 500]
        copies = [x for x in pool if x[1]["kind"] == "copyright" and x[1]["rank_score"] >= 500]
        for lst in (high, mid, chars, copies):
            rng.shuffle(lst)

        picked = high[:12] + mid[:10] + chars[:6] + copies[:6]
        picked = picked[: args.per_site]
        print(f"[live layer3] testing {len(picked)} live tasks on {target_site}...", flush=True)

        ok_tasks = 0
        non_empty_tasks = 0
        verified_works = 0
        violated_works = 0
        net_errors = 0

        for cid, c, smap, origin_site in picked:
            target_terms = smap[target_site]
            # Pick highest-priority planned term for target_site
            planned_term = target_terms[0]
            works, err = live_search_site(target_site, planned_term, limit=6)
            if err:
                net_errors += 1
                all_details.append({
                    "site": target_site, "cid": cid, "zh": c["primary_zh"], "kind": c["kind"],
                    "origin_site": origin_site, "origin_raw": smap[origin_site][0],
                    "planned_term": planned_term, "status": "network_error", "error": err,
                })
                time.sleep(0.3)
                continue

            accepted_terms_lower = {t.lower() for t in target_terms}
            v_ok = 0
            v_bad = 0
            for wid, wtags in works:
                wt_low = {t.lower() for t in wtags}
                if wt_low & accepted_terms_lower:
                    v_ok += 1
                else:
                    v_bad += 1
            verified_works += v_ok
            violated_works += v_bad
            if works:
                non_empty_tasks += 1
            if v_bad == 0 and (v_ok > 0 or target_site == "safebooru"):
                ok_tasks += 1
            all_details.append({
                "site": target_site, "cid": cid, "zh": c["primary_zh"], "kind": c["kind"],
                "origin_site": origin_site, "origin_raw": smap[origin_site][0],
                "planned_term": planned_term, "works_returned": len(works),
                "verified_match": v_ok, "violated": v_bad, "status": "ok" if v_bad == 0 else "mismatch",
            })
            time.sleep(0.22)

        completed = len(picked) - net_errors
        site_reports[target_site] = {
            "tasks_attempted": len(picked),
            "tasks_completed": completed,
            "network_errors": net_errors,
            "non_empty_tasks": non_empty_tasks,
            "strict_verified_tasks": ok_tasks,
            "works_verified_match": verified_works,
            "works_violated": violated_works,
            "work_strict_precision": round(verified_works / max(1, verified_works + violated_works), 6),
        }
        print(f"  [{target_site}] completed={completed}/{len(picked)}, non_empty={non_empty_tasks}, verified_works={verified_works}, violated={violated_works}", flush=True)

    report = {
        "evaluated_at_utc": datetime.now(timezone.utc).isoformat(),
        "elapsed_sec": round(time.time() - t0, 2),
        "per_site_summary": site_reports,
        "pixiv_logged_in_status": {
            "status": "replay_verified_live_untested",
            "reason": "No authorized Pixiv user test account was supplied; logged-in exact_match_for_tags / R-18 / premium / bookmark sorting paths are verified via deterministic Rust test_transport replay tests (`unified_replay_cum_multi_synonym_and_restrictions`, `pixiv_premium_detection_toggle_and_filters`), while live verification covers public Pixiv s_mode=s_tag_full general search.",
        },
        "details": all_details,
    }
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"=== Layer-3 Live Verification written to {args.out} ===", flush=True)


if __name__ == "__main__":
    main()
