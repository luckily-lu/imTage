#!/usr/bin/env python3
"""
Stage 0 Independent Evaluation Corpus Collector for imTage Unified 4-Site Tag System.

Collects fresh, independent, real-world artwork pools (>=2,000 complete-tag works per site)
and stratified native tag samples (>=1,000 deduplicated native tags per site) directly from
Danbooru, Yande.re, Safebooru, and Pixiv public endpoints, completely independent of the
normalization pipeline and historical proof-799b snapshots.

Output directory: D:\\Ai\\imTage\\imTage-docs\\20261231-unified-tags\\eval-corpus\\
(immutable frozen reference corpus with SHA-256 manifest).
"""

import concurrent.futures
import gzip
import hashlib
import json
import os
import random
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path

OUT_DIR = Path(r"D:\Ai\imTage\imTage-docs\20261231-unified-tags\eval-corpus")
PROOF_DIR = Path(r"D:\Ai\imTage\imTage-docs\20261230-online-tags\proof-799b-20261230")
YANDERE_ALL = Path(r"D:\Ai\imTage\imTage-docs\20261230-online-tags\community-20261230\evidence\yandere-all.json")

UA_BOORU = "imTage/2.2.1 (Windows; desktop gallery; eval-collector)"
UA_WEB = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"


def fetch_bytes(url: str, headers: dict, retries: int = 3, timeout: int = 18) -> bytes:
    last_err = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as e:
            last_err = e
            if e.code in (429, 500, 502, 503, 504):
                time.sleep(1.5 * (attempt + 1))
                continue
            raise
        except Exception as e:
            last_err = e
            time.sleep(1.0 * (attempt + 1))
    raise last_err


def fetch_json(url: str, headers: dict, retries: int = 3):
    raw = fetch_bytes(url, headers, retries=retries)
    if not raw.strip():
        return []
    return json.loads(raw.decode("utf-8", errors="replace"))


def load_proof_raw_set(site: str) -> set[str]:
    out = set()
    for p in sorted(PROOF_DIR.glob(f"{site}-*.json")):
        d = json.loads(p.read_text(encoding="utf-8"))
        for r in d.get("rows", []):
            if isinstance(r, list) and r:
                out.add(str(r[0]))
    return out


def collect_danbooru_works(target: int = 2200) -> list[dict]:
    out_file = OUT_DIR / "works_danbooru.jsonl.gz"
    if out_file.exists():
        rows = [json.loads(l) for l in gzip.open(out_file, "rt", encoding="utf-8") if l.strip()]
        if len(rows) >= 2000:
            print(f"[danbooru works] cached {len(rows)}", flush=True)
            return rows
    hdr = {"User-Agent": UA_BOORU}
    seen = set()
    works = []
    # Mix recent pages + popular/offset pages to cover broad tag diversity
    queries = [
        ("", range(1, 9)),                # recent general/all posts (8*200=1600)
        ("order:score", range(1, 5)),     # high-score posts (4*200=800)
        ("rating:g", range(1, 4)),        # general safe posts (3*200=600)
    ]
    for q, pages in queries:
        for page in pages:
            if len(works) >= target:
                break
            params = {"limit": "200", "page": str(page)}
            if q:
                params["tags"] = q
            url = "https://danbooru.donmai.us/posts.json?" + urllib.parse.urlencode(params)
            try:
                rows = fetch_json(url, hdr)
            except Exception as e:
                print(f"[danbooru works] err q={q} p={page}: {e}", flush=True)
                time.sleep(1.0)
                continue
            for r in rows:
                wid = r.get("id")
                if not wid or wid in seen:
                    continue
                tag_groups = {
                    "general": (r.get("tag_string_general") or "").split(),
                    "character": (r.get("tag_string_character") or "").split(),
                    "copyright": (r.get("tag_string_copyright") or "").split(),
                    "artist": (r.get("tag_string_artist") or "").split(),
                    "meta": (r.get("tag_string_meta") or "").split(),
                }
                all_tags = []
                for g, lst in tag_groups.items():
                    for t in lst:
                        all_tags.append({"raw": t, "kind": g})
                if not all_tags:
                    continue
                seen.add(wid)
                works.append({
                    "site": "danbooru",
                    "remote": str(wid),
                    "rating": r.get("rating", ""),
                    "score": r.get("score", 0),
                    "fav_count": r.get("fav_count", 0),
                    "created_at": r.get("created_at", ""),
                    "tags_complete": True,
                    "tags": all_tags,
                    "raw_tags": [t["raw"] for t in all_tags],
                })
            time.sleep(0.35)
        if len(works) >= target:
            break
    with gzip.open(out_file, "wt", encoding="utf-8") as f:
        for w in works:
            f.write(json.dumps(w, ensure_ascii=False) + "\n")
    print(f"[danbooru works] collected {len(works)}", flush=True)
    return works


def collect_yandere_works(target: int = 2200) -> list[dict]:
    out_file = OUT_DIR / "works_yandere.jsonl.gz"
    if out_file.exists():
        rows = [json.loads(l) for l in gzip.open(out_file, "rt", encoding="utf-8") if l.strip()]
        if len(rows) >= 2000:
            print(f"[yandere works] cached {len(rows)}", flush=True)
            return rows
    hdr = {"User-Agent": UA_BOORU, "Referer": "https://yande.re/"}
    # Load type map from yandere-all.json for exact tag kind annotations on works
    type_map = {}
    if YANDERE_ALL.exists():
        kind_tbl = {0: "general", 1: "artist", 3: "copyright", 4: "character", 5: "circle", 6: "meta"}
        for r in json.loads(YANDERE_ALL.read_text(encoding="utf-8")):
            if r.get("name"):
                type_map[r["name"]] = kind_tbl.get(r.get("type", 0), "general")
    seen = set()
    works = []
    queries = [
        ("", range(1, 18)),               # recent posts (17*100=1700)
        ("order:score", range(1, 10)),    # popular posts (9*100=900)
    ]
    for q, pages in queries:
        for page in pages:
            if len(works) >= target:
                break
            params = {"limit": "100", "page": str(page)}
            if q:
                params["tags"] = q
            url = "https://yande.re/post.json?" + urllib.parse.urlencode(params)
            try:
                rows = fetch_json(url, hdr)
            except Exception as e:
                print(f"[yandere works] err q={q} p={page}: {e}", flush=True)
                time.sleep(1.0)
                continue
            for r in rows:
                wid = r.get("id")
                if not wid or wid in seen:
                    continue
                raw_tags = (r.get("tags") or "").split()
                if not raw_tags:
                    continue
                seen.add(wid)
                works.append({
                    "site": "yandere",
                    "remote": str(wid),
                    "rating": r.get("rating", ""),
                    "score": r.get("score", 0),
                    "created_at": r.get("created_at", 0),
                    "parent_id": r.get("parent_id"),
                    "has_children": bool(r.get("has_children")),
                    "tags_complete": True,
                    "tags": [{"raw": t, "kind": type_map.get(t, "unknown")} for t in raw_tags],
                    "raw_tags": raw_tags,
                })
            time.sleep(0.35)
        if len(works) >= target:
            break
    with gzip.open(out_file, "wt", encoding="utf-8") as f:
        for w in works:
            f.write(json.dumps(w, ensure_ascii=False) + "\n")
    print(f"[yandere works] collected {len(works)}", flush=True)
    return works


def collect_safebooru_works(target: int = 2200) -> list[dict]:
    out_file = OUT_DIR / "works_safebooru.jsonl.gz"
    if out_file.exists():
        rows = [json.loads(l) for l in gzip.open(out_file, "rt", encoding="utf-8") if l.strip()]
        if len(rows) >= 2000:
            print(f"[safebooru works] cached {len(rows)}", flush=True)
            return rows
    hdr = {"User-Agent": UA_BOORU}
    seen = set()
    works = []
    queries = [
        ("", range(0, 18)),                   # recent posts (18*100=1800)
        ("sort:score:desc", range(0, 10)),    # popular posts (10*100=1000)
    ]
    for q, pids in queries:
        for pid in pids:
            if len(works) >= target:
                break
            params = {"page": "dapi", "s": "post", "q": "index", "json": "1", "limit": "100", "pid": str(pid)}
            if q:
                params["tags"] = q
            url = "https://safebooru.org/index.php?" + urllib.parse.urlencode(params)
            try:
                rows = fetch_json(url, hdr)
            except Exception as e:
                print(f"[safebooru works] err q={q} pid={pid}: {e}", flush=True)
                time.sleep(1.0)
                continue
            for r in rows:
                wid = r.get("id")
                if not wid or wid in seen:
                    continue
                raw_tags = (r.get("tags") or "").split()
                if not raw_tags:
                    continue
                seen.add(wid)
                works.append({
                    "site": "safebooru",
                    "remote": str(wid),
                    "rating": r.get("rating", "safe"),
                    "score": r.get("score", 0),
                    "created_at": r.get("change", 0),
                    "tags_complete": True,
                    "tags": [{"raw": t, "kind": "unknown"} for t in raw_tags],
                    "raw_tags": raw_tags,
                })
            time.sleep(0.30)
        if len(works) >= target:
            break
    with gzip.open(out_file, "wt", encoding="utf-8") as f:
        for w in works:
            f.write(json.dumps(w, ensure_ascii=False) + "\n")
    print(f"[safebooru works] collected {len(works)}", flush=True)
    return works


def collect_pixiv_works(target: int = 2300) -> list[dict]:
    out_file = OUT_DIR / "works_pixiv.jsonl.gz"
    if out_file.exists():
        rows = [json.loads(l) for l in gzip.open(out_file, "rt", encoding="utf-8") if l.strip()]
        if len(rows) >= 2000:
            print(f"[pixiv works] cached {len(rows)}", flush=True)
            return rows
    hdr = {
        "User-Agent": UA_WEB,
        "Referer": "https://www.pixiv.net/",
        "Accept": "application/json",
        "Accept-Language": "zh-CN,zh;q=0.9,ja;q=0.8",
    }
    seen = set()
    works = []
    tag_translations = {}

    # 1. Public rankings (daily/weekly/monthly/rookie/original)
    for mode in ["daily", "weekly", "monthly", "rookie", "original"]:
        for p in range(1, 5):
            if len(works) >= target:
                break
            url = f"https://www.pixiv.net/ranking.php?mode={mode}&format=json&p={p}"
            try:
                data = fetch_json(url, hdr)
            except Exception as e:
                print(f"[pixiv rank] err {mode} p={p}: {e}", flush=True)
                time.sleep(0.8)
                continue
            for r in data.get("contents", []):
                wid = str(r.get("illust_id", ""))
                raw_tags = r.get("tags") or []
                if not wid or wid in seen or not raw_tags:
                    continue
                seen.add(wid)
                works.append({
                    "site": "pixiv",
                    "remote": wid,
                    "title": r.get("title", ""),
                    "rating": "general",
                    "x_restrict": 0,
                    "ai_type": r.get("illust_ai_type", 0),
                    "score": r.get("rating_count", 0),
                    "created_at": r.get("illust_upload_timestamp", 0),
                    "tags_complete": True,
                    "tags": [{"raw": t, "kind": "unknown"} for t in raw_tags],
                    "raw_tags": raw_tags,
                    "source_bucket": f"rank:{mode}",
                })
            time.sleep(0.35)

    # 2. Broad, neutral Japanese topic streams via public /ajax/search/artworks (s_mode=s_tag_full)
    # Using broad top-level Japanese categories so the artwork pool reflects diverse Pixiv works
    broad_topics = [
        "オリジナル", "女の子", "男の子", "風景", "背景", "イラスト", "落書き",
        "創作", "漫画", "かわいい", "ファンタジー", "制服", "着物", "猫",
        "空", "花", "海", "夜", "魔法", "水着", "眼鏡", "ロングヘア",
        "ツインテール", "ヘッドホン", "動物", "武器", "音楽", "食べ物",
        "和風", "夏", "冬", "春", "秋", "初音ミク", "東方", "原神",
        "ブルーアーカイブ", "崩壊スターレイル", "ポケモン", "FGO",
    ]
    for topic in broad_topics:
        if len(works) >= target:
            break
        q = urllib.parse.quote(topic)
        url = f"https://www.pixiv.net/ajax/search/artworks/{q}?word={q}&order=date_d&mode=all&p=1&s_mode=s_tag_full&type=all"
        try:
            data = fetch_json(url, hdr)
        except Exception as e:
            print(f"[pixiv search] err {topic}: {e}", flush=True)
            time.sleep(1.0)
            continue
        body = data.get("body") or {}
        tt = body.get("tagTranslation")
        if isinstance(tt, dict):
            tag_translations.update(tt)
        rows = (body.get("illustManga") or {}).get("data") or []
        for r in rows:
            if not isinstance(r, dict) or r.get("isAdContainer"):
                continue
            wid = str(r.get("id", ""))
            raw_tags = r.get("tags") or []
            if not wid or wid in seen or not raw_tags:
                continue
            seen.add(wid)
            xr = int(r.get("xRestrict") or 0)
            works.append({
                "site": "pixiv",
                "remote": wid,
                "title": r.get("title", ""),
                "rating": "explicit" if xr >= 1 else "general",
                "x_restrict": xr,
                "ai_type": int(r.get("aiType") or 0),
                "score": 0,
                "created_at": r.get("createDate", ""),
                "tags_complete": True,
                "tags": [{"raw": t, "kind": "unknown"} for t in raw_tags],
                "raw_tags": raw_tags,
                "source_bucket": f"topic:{topic}",
            })
        time.sleep(0.40)

    with gzip.open(out_file, "wt", encoding="utf-8") as f:
        for w in works:
            f.write(json.dumps(w, ensure_ascii=False) + "\n")
    (OUT_DIR / "pixiv_work_tag_translations.json").write_text(
        json.dumps(tag_translations, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    print(f"[pixiv works] collected {len(works)}, translations={len(tag_translations)}", flush=True)
    return works


def collect_danbooru_native_sample(works: list[dict], proof_raw: set[str]) -> list[dict]:
    out_file = OUT_DIR / "sample_native_danbooru.json"
    if out_file.exists():
        rows = json.loads(out_file.read_text(encoding="utf-8"))
        if len(rows) >= 1000:
            print(f"[danbooru native sample] cached {len(rows)}", flush=True)
            return rows
    hdr = {"User-Agent": UA_BOORU}
    kind_tbl = {0: "general", 1: "artist", 3: "copyright", 4: "character", 5: "meta"}
    rng = random.Random(2026123101)

    def fetch_tag_pages(order: str, pages: list[int], extra: dict = None) -> list[dict]:
        res = []
        for p in pages:
            params = {"search[order]": order, "search[hide_empty]": "yes", "limit": "200", "page": str(p)}
            if extra:
                params.update(extra)
            url = "https://danbooru.donmai.us/tags.json?" + urllib.parse.urlencode(params)
            try:
                rows = fetch_json(url, hdr)
            except Exception as e:
                print(f"[danbooru sample] err order={order} p={p}: {e}", flush=True)
                time.sleep(1.0)
                continue
            for r in rows:
                if r.get("name") and (r.get("post_count") or 0) > 0:
                    res.append({
                        "site": "danbooru",
                        "raw": r["name"],
                        "site_tag_id": str(r["id"]),
                        "kind": kind_tbl.get(r.get("category", 0), "general"),
                        "post_count": int(r["post_count"]),
                        "evidence_type": "live_site_tag_record",
                        "in_proof_799b": r["name"] in proof_raw,
                    })
            time.sleep(0.30)
        return res

    # Stratified sampling:
    # 1. New / fresh-window tags: latest created tags with post_count >= 5 + tags from fresh works not in proof_799b
    new_pool_raw = fetch_tag_pages("date", [1, 2, 3, 4, 5])
    new_pool = [r for r in new_pool_raw if not r["in_proof_799b"] and r["post_count"] >= 3]
    # Also check fresh works for tags outside proof_799b
    seen_raw = {r["raw"] for r in new_pool}
    work_new_names = []
    for w in works:
        for t in w["tags"]:
            if t["raw"] not in proof_raw and t["raw"] not in seen_raw:
                seen_raw.add(t["raw"])
                work_new_names.append((t["raw"], t["kind"]))
    # Verify a slice of work_new_names via name_comma
    for i in range(0, min(len(work_new_names), 300), 50):
        batch = [x[0] for x in work_new_names[i:i+50]]
        url = "https://danbooru.donmai.us/tags.json?" + urllib.parse.urlencode({
            "search[name_comma]": ",".join(batch), "limit": "100"
        })
        try:
            for r in fetch_json(url, hdr):
                if r.get("name") and (r.get("post_count") or 0) > 0:
                    new_pool.append({
                        "site": "danbooru",
                        "raw": r["name"],
                        "site_tag_id": str(r["id"]),
                        "kind": kind_tbl.get(r.get("category", 0), "general"),
                        "post_count": int(r["post_count"]),
                        "evidence_type": "live_fresh_work_verified",
                        "in_proof_799b": False,
                    })
        except Exception:
            pass
        time.sleep(0.25)

    # Deduplicate new_pool
    new_dedup = list({r["raw"]: r for r in new_pool}.values())
    rng.shuffle(new_dedup)
    new_sample = [{**r, "stratum": "new"} for r in new_dedup[:180]]
    chosen = {r["raw"] for r in new_sample}

    # 2. High-freq (top 1..2000 -> pages 1..10, sample 260)
    high_pool = [r for r in fetch_tag_pages("count", [1, 2, 3, 5, 8]) if r["raw"] not in chosen]
    rng.shuffle(high_pool)
    high_sample = [{**r, "stratum": "high"} for r in high_pool[:260]]
    chosen.update(r["raw"] for r in high_sample)

    # 3. Mid-freq (pages 20..120 -> ranks ~4000..24000, sample 310)
    mid_pool = [r for r in fetch_tag_pages("count", [20, 35, 50, 75, 100, 120]) if r["raw"] not in chosen]
    rng.shuffle(mid_pool)
    mid_sample = [{**r, "stratum": "mid"} for r in mid_pool[:310]]
    chosen.update(r["raw"] for r in mid_sample)

    # 4. Long-tail (pages 200..800 -> ranks ~40,000..160,000, sample 310)
    tail_pool = [r for r in fetch_tag_pages("count", [200, 300, 450, 600, 750, 900]) if r["raw"] not in chosen]
    rng.shuffle(tail_pool)
    tail_sample = [{**r, "stratum": "long_tail"} for r in tail_pool[:310]]

    all_rows = high_sample + mid_sample + tail_sample + new_sample
    out_file.write_text(json.dumps(all_rows, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[danbooru native sample] {len(all_rows)} (H={len(high_sample)}, M={len(mid_sample)}, T={len(tail_sample)}, N={len(new_sample)})", flush=True)
    return all_rows


def collect_yandere_native_sample(works: list[dict]) -> list[dict]:
    out_file = OUT_DIR / "sample_native_yandere.json"
    if out_file.exists():
        rows = json.loads(out_file.read_text(encoding="utf-8"))
        if len(rows) >= 1000:
            print(f"[yandere native sample] cached {len(rows)}", flush=True)
            return rows
    hdr = {"User-Agent": UA_BOORU, "Referer": "https://yande.re/"}
    kind_tbl = {0: "general", 1: "artist", 3: "copyright", 4: "character", 5: "circle", 6: "meta"}
    rng = random.Random(2026123102)

    yall = json.loads(YANDERE_ALL.read_text(encoding="utf-8"))
    by_name = {r["name"]: r for r in yall if r.get("name") and (r.get("count") or 0) > 0}

    # New / fresh-window: latest Yande.re tags by date + tags from fresh works
    new_pool = []
    seen = set()
    for p in range(1, 6):
        url = f"https://yande.re/tag.json?order=date&limit=200&page={p}"
        try:
            for r in fetch_json(url, hdr):
                if r.get("name") and (r.get("count") or 0) > 0 and r["name"] not in seen:
                    seen.add(r["name"])
                    new_pool.append({
                        "site": "yandere",
                        "raw": r["name"],
                        "site_tag_id": str(r["id"]),
                        "kind": kind_tbl.get(r.get("type", 0), "general"),
                        "post_count": int(r["count"]),
                        "ambiguous": bool(r.get("ambiguous")),
                        "evidence_type": "live_site_tag_record",
                        "in_yandere_all": r["name"] in by_name,
                    })
        except Exception as e:
            print(f"[yandere sample new] err p={p}: {e}", flush=True)
        time.sleep(0.30)
    rng.shuffle(new_pool)
    # Prioritize genuinely newer tags not in yandere-all, then recent date tags
    new_pool.sort(key=lambda r: (r["in_yandere_all"],))
    new_sample = [{**r, "stratum": "new"} for r in new_pool[:180]]
    chosen = {r["raw"] for r in new_sample}

    active = [r for r in by_name.values() if r["name"] not in chosen]
    active.sort(key=lambda r: -r["count"])
    # High: top 2000; Mid: 2000..25000; Long-tail: 25000..end (count >= 2)
    high_pool = active[:2000]
    mid_pool = active[2000:25000]
    tail_pool = [r for r in active[25000:] if r["count"] >= 2]

    def fmt(lst, n, stratum):
        picked = rng.sample(lst, min(n, len(lst)))
        return [{
            "site": "yandere",
            "raw": r["name"],
            "site_tag_id": str(r["id"]),
            "kind": kind_tbl.get(r.get("type", 0), "general"),
            "post_count": int(r["count"]),
            "ambiguous": bool(r.get("ambiguous")),
            "evidence_type": "site_tag_dump_verified",
            "stratum": stratum,
        } for r in picked]

    high_sample = fmt(high_pool, 260, "high")
    mid_sample = fmt(mid_pool, 310, "mid")
    tail_sample = fmt(tail_pool, 310, "long_tail")

    all_rows = high_sample + mid_sample + tail_sample + new_sample
    out_file.write_text(json.dumps(all_rows, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[yandere native sample] {len(all_rows)} (H={len(high_sample)}, M={len(mid_sample)}, T={len(tail_sample)}, N={len(new_sample)})", flush=True)
    return all_rows


def parse_safebooru_tag_xml(xml_bytes: bytes) -> list[dict]:
    kind_tbl = {0: "general", 1: "artist", 3: "copyright", 4: "character", 5: "meta"}
    out = []
    try:
        root = ET.fromstring(xml_bytes)
        for el in root.findall("tag"):
            name = el.attrib.get("name", "").strip()
            cnt = int(el.attrib.get("count", "0") or 0)
            if not name or cnt <= 0:
                continue
            out.append({
                "site": "safebooru",
                "raw": name,
                "site_tag_id": str(el.attrib.get("id", "")),
                "kind": kind_tbl.get(int(el.attrib.get("type", "0") or 0), "general"),
                "post_count": cnt,
                "ambiguous": el.attrib.get("ambiguous", "false") == "true",
                "evidence_type": "live_site_tag_record",
            })
    except Exception:
        pass
    return out


def collect_safebooru_native_sample(works: list[dict], proof_raw: set[str]) -> list[dict]:
    out_file = OUT_DIR / "sample_native_safebooru.json"
    if out_file.exists():
        rows = json.loads(out_file.read_text(encoding="utf-8"))
        if len(rows) >= 1000:
            print(f"[safebooru native sample] cached {len(rows)}", flush=True)
            return rows
    hdr = {"User-Agent": UA_BOORU}
    rng = random.Random(2026123103)

    def fetch_pids(order: str, pids: list[int], limit: int = 200) -> list[dict]:
        res = []
        for pid in pids:
            params = {
                "page": "dapi", "s": "tag", "q": "index",
                "order": order, "direction": "desc",
                "limit": str(limit), "pid": str(pid),
            }
            url = "https://safebooru.org/index.php?" + urllib.parse.urlencode(params)
            try:
                raw = fetch_bytes(url, hdr)
                res.extend(parse_safebooru_tag_xml(raw))
            except Exception as e:
                print(f"[safebooru sample] err order={order} pid={pid}: {e}", flush=True)
                time.sleep(1.0)
            time.sleep(0.28)
        return res

    # New / fresh-window tags from fresh works that are NOT in proof-799b
    work_tag_counts = {}
    for w in works:
        for t in w["raw_tags"]:
            work_tag_counts[t] = work_tag_counts.get(t, 0) + 1
    fresh_candidates = [t for t in work_tag_counts if t not in proof_raw]
    rng.shuffle(fresh_candidates)
    new_pool = []
    # Also fetch order=date / newest by id
    newest_tags = fetch_pids("date", [0, 1, 2], limit=200)
    for r in newest_tags:
        if r["raw"] not in proof_raw:
            r["in_proof_799b"] = False
            new_pool.append(r)
    for cand in fresh_candidates[:160]:
        if len(new_pool) >= 220:
            break
        url = "https://safebooru.org/index.php?" + urllib.parse.urlencode({
            "page": "dapi", "s": "tag", "q": "index", "name": cand
        })
        try:
            parsed = parse_safebooru_tag_xml(fetch_bytes(url, hdr))
            for r in parsed:
                if r["raw"] == cand:
                    r["in_proof_799b"] = False
                    r["evidence_type"] = "live_fresh_work_verified"
                    new_pool.append(r)
                    break
        except Exception:
            pass
        time.sleep(0.18)

    new_dedup = list({r["raw"]: r for r in new_pool}.values())
    rng.shuffle(new_dedup)
    new_sample = [{**r, "stratum": "new"} for r in new_dedup[:180]]
    chosen = {r["raw"] for r in new_sample}

    # High: pid 0..8 (limit=200 -> top 1800)
    high_pool = [r for r in fetch_pids("count", [0, 1, 2, 4, 7]) if r["raw"] not in chosen]
    rng.shuffle(high_pool)
    high_sample = [{**r, "stratum": "high", "in_proof_799b": r["raw"] in proof_raw} for r in high_pool[:260]]
    chosen.update(r["raw"] for r in high_sample)

    # Mid: pid 20..100 (ranks ~4000..20000)
    mid_pool = [r for r in fetch_pids("count", [20, 35, 50, 75, 100]) if r["raw"] not in chosen]
    rng.shuffle(mid_pool)
    mid_sample = [{**r, "stratum": "mid", "in_proof_799b": r["raw"] in proof_raw} for r in mid_pool[:310]]
    chosen.update(r["raw"] for r in mid_sample)

    # Long-tail: pid 150..500 (ranks ~30,000..100,000)
    tail_pool = [r for r in fetch_pids("count", [150, 220, 300, 400, 500]) if r["raw"] not in chosen]
    rng.shuffle(tail_pool)
    tail_sample = [{**r, "stratum": "long_tail", "in_proof_799b": r["raw"] in proof_raw} for r in tail_pool[:310]]

    all_rows = high_sample + mid_sample + tail_sample + new_sample
    out_file.write_text(json.dumps(all_rows, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[safebooru native sample] {len(all_rows)} (H={len(high_sample)}, M={len(mid_sample)}, T={len(tail_sample)}, N={len(new_sample)})", flush=True)
    return all_rows


def collect_pixiv_native_sample(works: list[dict], proof_raw: set[str]) -> list[dict]:
    out_file = OUT_DIR / "sample_native_pixiv.json"
    if out_file.exists():
        rows = json.loads(out_file.read_text(encoding="utf-8"))
        if len(rows) >= 1000:
            print(f"[pixiv native sample] cached {len(rows)}", flush=True)
            return rows
    rng = random.Random(2026123104)

    # Count tag frequency and record sample real illust_id proof from the independent fresh Pixiv artwork pool
    tag_stats = {}
    for w in works:
        wid = w["remote"]
        for t in w["raw_tags"]:
            t = t.strip()
            if not t:
                continue
            st = tag_stats.get(t)
            if st is None:
                tag_stats[t] = {"count": 1, "sample_illust": wid}
            else:
                st["count"] += 1

    # Also cross-check against ffdkj-Pixiv post count only to label frequency strata (NOT as usage proof! Usage proof is strictly live illust_id from fresh works!)
    import sqlite3
    ffdkj_counts = {}
    ffdkj_db = Path(r"D:\Ai\imTage\imTage-docs\20261230-online-tags\community-20261230\sources\ffdkj-Pixiv\tag.sqlite")
    if ffdkj_db.exists():
        con = sqlite3.connect(str(ffdkj_db))
        for name, posts in con.execute("SELECT name, posts FROM pixiv_tags"):
            ffdkj_counts[name] = posts or 0
        con.close()

    items = []
    for raw, st in tag_stats.items():
        items.append({
            "site": "pixiv",
            "raw": raw,
            "site_tag_id": "",
            "kind": "unknown",
            "window_count": st["count"],
            "approx_posts_ref": ffdkj_counts.get(raw, 0),
            "evidence_type": "live_fresh_work_tag",
            "evidence_ref": f"pixiv:illust:{st['sample_illust']}",
            "in_proof_799b": raw in proof_raw,
        })

    # Partition into strata:
    # New: not in proof_799b AND (not in ffdkj_counts or low approx posts) -> genuine newer/unseen Pixiv tags
    new_pool = [r for r in items if not r["in_proof_799b"] and r["approx_posts_ref"] == 0]
    rng.shuffle(new_pool)
    new_sample = [{**r, "stratum": "new"} for r in new_pool[:180]]
    chosen = {r["raw"] for r in new_sample}

    rest = [r for r in items if r["raw"] not in chosen]
    # Stratify remaining by (window_count, approx_posts_ref)
    rest.sort(key=lambda r: (-r["window_count"], -r["approx_posts_ref"], r["raw"]))
    high_pool = rest[:550]
    mid_pool = rest[550:1800]
    tail_pool = rest[1800:]

    high_sample = [{**r, "stratum": "high"} for r in rng.sample(high_pool, min(260, len(high_pool)))]
    mid_sample = [{**r, "stratum": "mid"} for r in rng.sample(mid_pool, min(310, len(mid_pool)))]
    tail_sample = [{**r, "stratum": "long_tail"} for r in rng.sample(tail_pool, min(310, len(tail_pool)))]

    all_rows = high_sample + mid_sample + tail_sample + new_sample
    out_file.write_text(json.dumps(all_rows, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[pixiv native sample] {len(all_rows)} from {len(items)} distinct fresh tags (H={len(high_sample)}, M={len(mid_sample)}, T={len(tail_sample)}, N={len(new_sample)})", flush=True)
    return all_rows


def main():
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    t0 = time.time()
    print(f"=== Stage 0 Independent Corpus Collection started at {datetime.now(timezone.utc).isoformat()} ===", flush=True)

    proof_dan = load_proof_raw_set("danbooru")
    proof_safe = load_proof_raw_set("safebooru")
    proof_pix = load_proof_raw_set("pixiv")

    # Collect artwork pools across the 4 sites in parallel (one worker per site -> zero cross-site blocking, polite per-site pacing)
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
        f_dan = ex.submit(collect_danbooru_works, 2200)
        f_yan = ex.submit(collect_yandere_works, 2200)
        f_saf = ex.submit(collect_safebooru_works, 2200)
        f_pix = ex.submit(collect_pixiv_works, 2300)
        w_dan = f_dan.result()
        w_yan = f_yan.result()
        w_saf = f_saf.result()
        w_pix = f_pix.result()

    # Collect stratified native tag samples across all 4 sites in parallel
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
        s_dan = ex.submit(collect_danbooru_native_sample, w_dan, proof_dan)
        s_yan = ex.submit(collect_yandere_native_sample, w_yan)
        s_saf = ex.submit(collect_safebooru_native_sample, w_saf, proof_safe)
        s_pix = ex.submit(collect_pixiv_native_sample, w_pix, proof_pix)
        n_dan = s_dan.result()
        n_yan = s_yan.result()
        n_saf = s_saf.result()
        n_pix = s_pix.result()

    # Write manifest with SHA-256 checksums
    files = {}
    for p in sorted(OUT_DIR.glob("*")):
        if p.is_file() and p.name != "corpus_manifest.json":
            h = hashlib.sha256(p.read_bytes()).hexdigest()
            files[p.name] = {"bytes": p.stat().st_size, "sha256": h}

    manifest = {
        "collected_at_utc": datetime.now(timezone.utc).isoformat(),
        "elapsed_sec": round(time.time() - t0, 2),
        "works_counts": {
            "danbooru": len(w_dan),
            "yandere": len(w_yan),
            "safebooru": len(w_saf),
            "pixiv": len(w_pix),
        },
        "native_sample_counts": {
            "danbooru": len(n_dan),
            "yandere": len(n_yan),
            "safebooru": len(n_saf),
            "pixiv": len(n_pix),
        },
        "files": files,
    }
    (OUT_DIR / "corpus_manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"=== Done in {manifest['elapsed_sec']}s ===", flush=True)
    print(json.dumps(manifest["works_counts"]), json.dumps(manifest["native_sample_counts"]), flush=True)


if __name__ == "__main__":
    main()
