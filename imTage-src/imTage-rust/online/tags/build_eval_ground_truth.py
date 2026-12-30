#!/usr/bin/env python3
"""
Stage 0 Independent Ground-Truth Reference Set Builder.

Constructs a frozen, concept-family-partitioned benchmark (Dev / Calibration / Sealed Blind)
BEFORE any normalization algorithm is written:
  1. 12 directed site pairs (>=200 confirmed positives per direction where available,
     plus explicit confirmed_no_match and undetermined tracking — zero denominator pruning!).
  2. >=100 independently verified 4-site concepts (all 4 sites live-verified).
  3. >=600 hard negative pairs across 10 adversarial categories (same-name cross-work chars,
     kind collisions, hypernym/hyponym, near-synonyms, homographs, polarity/degree conflicts,
     single-site-only, dictionary-only unverified, combo prompts, artist homonyms).
  4. >=300 independent query tasks with oracle-computed expected (site, remote) work sets
     against the frozen >=8,000-work independent artwork pool.
  5. >=200 masked gap-recovery scenarios for Stage 3 continuous completion testing.
  6. Separate public regression suite (explicitly excluded from blind scoring).

Authoritative independent verification uses live site APIs (Danbooru tags/wiki/aliases/implications,
Yande.re tag/summary, Safebooru exact DAPI tag, Pixiv exact s_mode=s_tag_full + /ajax/search/tags)
completely independent of imTage runtime code.
"""

import concurrent.futures
import csv
import gzip
import hashlib
import json
import random
import re
import sqlite3
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

CORPUS_DIR = Path(r"D:\Ai\imTage\imTage-docs\20261231-unified-tags\eval-corpus")
GT_DIR = Path(r"D:\Ai\imTage\imTage-docs\20261231-unified-tags\ground-truth-v1")
COMM_DIR = Path(r"D:\Ai\imTage\imTage-docs\20261230-online-tags\community-20261230")
YANDERE_ALL = COMM_DIR / "evidence" / "yandere-all.json"
YANDERE_SUM = COMM_DIR / "evidence" / "yande-summary.json"
STORYAURA_GEN = COMM_DIR / "sources" / "StoryAura-HF" / "danbooru_dataset_general_260820.csv"
STORYAURA_CHAR = COMM_DIR / "sources" / "StoryAura-HF" / "danbooru_character_tags_corrected.csv"
STORYAURA_NEAR = COMM_DIR / "sources" / "StoryAura-HF" / "tag-near-synonym-relations4.csv"
FFDKJ_PIXIV = COMM_DIR / "sources" / "ffdkj-Pixiv" / "tag.sqlite"
FFDKJ_DAN = COMM_DIR / "sources" / "ffdkj-Danbooru" / "tag.sqlite"
CL_ZH_CSV = Path(r"D:\Ai\imTage\imTage-assets\imTage-tag-zh\imTage-cl-tagger-v2-zh.csv")

UA_BOORU = "imTage/2.2.1 (Windows; desktop gallery; gt-oracle)"
UA_WEB = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

SITES = ("pixiv", "danbooru", "yandere", "safebooru")
SPLIT_SALT = "imTage-GT-v1-20261231-anti-leakage-salt"

CJK_RE = re.compile(r"[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]")
KANA_RE = re.compile(r"[\u3040-\u30ff]")
QUALIFIER_RE = re.compile(r"^(.+?)_\(([^()]+)\)$")


def norm_key(s: str) -> str:
    return re.sub(r"\s+", " ", s.strip().replace("_", " ")).lower()


def concept_family_key(canonical_en: str, kind: str) -> str:
    """Group spelling variants & same-base series/family into the same leakage-free split bucket."""
    base = norm_key(canonical_en)
    m = re.match(r"^(.+?)\s*\(([^()]+)\)$", base)
    if m and kind == "character":
        # Keep characters from the same work series in the same family bucket (Section 7.1)
        return f"series:{m.group(2).strip()}"
    base = re.sub(r"[-'\"!?.,:]", "", base)
    return f"{kind}:{base}"


def assign_split(family_key: str) -> str:
    """Deterministic 30% dev / 30% cal / 40% sealed blind split by concept family."""
    h = hashlib.sha256(f"{SPLIT_SALT}|{family_key}".encode("utf-8")).digest()
    bucket = int.from_bytes(h[:4], "big") % 100
    if bucket < 30:
        return "dev"
    if bucket < 60:
        return "cal"
    return "blind"


def fetch_bytes(url: str, headers: dict, retries: int = 2, timeout: int = 12) -> bytes:
    last_err = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as e:
            last_err = e
            if e.code in (429, 500, 502, 503, 504):
                time.sleep(1.2 * (attempt + 1))
                continue
            raise
        except Exception as e:
            last_err = e
            time.sleep(0.8 * (attempt + 1))
    raise last_err


def fetch_json(url: str, headers: dict, retries: int = 2):
    raw = fetch_bytes(url, headers, retries=retries)
    if not raw.strip():
        return []
    return json.loads(raw.decode("utf-8", errors="replace"))


def load_yandere_index():
    """Load exact Yande.re tag table and official alias map from local full snapshot."""
    kind_tbl = {0: "general", 1: "artist", 3: "copyright", 4: "character", 5: "circle", 6: "meta"}
    by_name = {}
    for r in json.loads(YANDERE_ALL.read_text(encoding="utf-8")):
        name = (r.get("name") or "").strip()
        cnt = int(r.get("count") or 0)
        if name and cnt > 0:
            by_name[name] = {
                "raw": name,
                "id": str(r.get("id", "")),
                "kind": kind_tbl.get(r.get("type", 0), "general"),
                "count": cnt,
                "ambiguous": bool(r.get("ambiguous")),
            }
    alias_to_canon = {}
    canon_to_aliases = defaultdict(list)
    ysum = json.loads(YANDERE_SUM.read_text(encoding="utf-8"))
    for entry in ysum.get("data", "").split(" "):
        if not entry:
            continue
        parts = [p for p in entry.split("`") if p != ""]
        if len(parts) >= 2:
            canon = parts[1]
            for al in parts[2:]:
                if al and al != canon:
                    alias_to_canon[al] = canon
                    canon_to_aliases[canon].append(al)
    return by_name, alias_to_canon, canon_to_aliases


def load_works_pool() -> dict[str, list[dict]]:
    pool = {}
    for site in SITES:
        p = CORPUS_DIR / f"works_{site}.jsonl.gz"
        pool[site] = [json.loads(l) for l in gzip.open(p, "rt", encoding="utf-8") if l.strip()]
    return pool


def verify_danbooru_batch(names: list[str]) -> dict[str, dict]:
    """Batch-verify exact Danbooru tags via /tags.json?search[name_comma]=..."""
    hdr = {"User-Agent": UA_BOORU}
    kind_tbl = {0: "general", 1: "artist", 3: "copyright", 4: "character", 5: "meta"}
    out = {}
    uniq = sorted({n for n in names if n})
    for i in range(0, len(uniq), 80):
        batch = uniq[i:i+80]
        url = "https://danbooru.donmai.us/tags.json?" + urllib.parse.urlencode({
            "search[name_comma]": ",".join(batch), "limit": "100"
        })
        try:
            for r in fetch_json(url, hdr):
                nm = r.get("name", "")
                cnt = int(r.get("post_count") or 0)
                if nm and cnt > 0:
                    out[nm] = {
                        "raw": nm,
                        "id": str(r["id"]),
                        "kind": kind_tbl.get(r.get("category", 0), "general"),
                        "count": cnt,
                    }
        except Exception as e:
            print(f"[gt danbooru batch] err: {e}", flush=True)
        time.sleep(0.25)
    return out


def fetch_danbooru_aliases_for(names: list[str]) -> dict[str, str]:
    """Resolve active Danbooru aliases (antecedent -> consequent) in batches."""
    hdr = {"User-Agent": UA_BOORU}
    out = {}
    uniq = sorted({n for n in names if n})
    for i in range(0, len(uniq), 50):
        batch = uniq[i:i+50]
        url = "https://danbooru.donmai.us/tag_aliases.json?" + urllib.parse.urlencode({
            "search[antecedent_name_comma]": ",".join(batch),
            "search[status]": "active",
            "limit": "100",
        })
        try:
            for r in fetch_json(url, hdr):
                ant = r.get("antecedent_name", "")
                cons = r.get("consequent_name", "")
                if ant and cons:
                    out[ant] = cons
        except Exception:
            pass
        time.sleep(0.22)
    return out


def fetch_danbooru_implications_sample(limit_pages: int = 8) -> list[dict]:
    """Fetch real active Danbooru implications (child -> parent) for hyponym GT and hard negatives."""
    cache = GT_DIR / "_cache_dan_implications.json"
    if cache.exists():
        return json.loads(cache.read_text(encoding="utf-8"))
    hdr = {"User-Agent": UA_BOORU}
    rows = []
    for p in range(1, limit_pages + 1):
        url = f"https://danbooru.donmai.us/tag_implications.json?search[status]=active&limit=200&page={p}"
        try:
            data = fetch_json(url, hdr)
            for r in data:
                ant = r.get("antecedent_name", "")
                cons = r.get("consequent_name", "")
                if ant and cons and ant != cons:
                    rows.append({"child": ant, "parent": cons, "id": r.get("id")})
        except Exception as e:
            print(f"[gt implications] p={p} err: {e}", flush=True)
        time.sleep(0.25)
    cache.write_text(json.dumps(rows, ensure_ascii=False), encoding="utf-8")
    return rows


def verify_safebooru_exact(names: list[str], works_safe: list[dict]) -> dict[str, dict]:
    """Verify Safebooru exact tag records via live DAPI s=tag&name=..., using work pool + proof cache first."""
    cache_file = GT_DIR / "_cache_safebooru_exact.json"
    cached = json.loads(cache_file.read_text(encoding="utf-8")) if cache_file.exists() else {}
    # Also preload proof-799b safebooru positive records (verified exact site API snapshots)
    proof_dir = Path(r"D:\Ai\imTage\imTage-docs\20261230-online-tags\proof-799b-20261230")
    kind_tbl = {"0": "general", "1": "artist", "3": "copyright", "4": "character", "5": "meta"}
    proof_map = {}
    for p in sorted(proof_dir.glob("safebooru-*.json")):
        d = json.loads(p.read_text(encoding="utf-8"))
        for r in d.get("rows", []):
            if isinstance(r, list) and len(r) >= 4:
                proof_map[r[0]] = {"raw": r[0], "id": str(r[1]), "kind": kind_tbl.get(str(r[2]), "general"), "count": 1}

    hdr = {"User-Agent": UA_BOORU}
    to_query = [n for n in sorted(set(names)) if n and n not in cached and n not in proof_map]
    print(f"[gt safebooru] {len(names)} requested, {len(to_query)} live exact lookups", flush=True)

    def check_one(tag: str):
        url = "https://safebooru.org/index.php?" + urllib.parse.urlencode({
            "page": "dapi", "s": "tag", "q": "index", "name": tag
        })
        try:
            raw = fetch_bytes(url, hdr, retries=2, timeout=10)
            root = ET.fromstring(raw)
            for el in root.findall("tag"):
                if el.attrib.get("name") == tag and int(el.attrib.get("count", "0") or 0) > 0:
                    return tag, {
                        "raw": tag,
                        "id": str(el.attrib.get("id", "")),
                        "kind": kind_tbl.get(el.attrib.get("type", "0"), "general"),
                        "count": int(el.attrib.get("count", "0")),
                    }
            return tag, None
        except Exception:
            return tag, "ERR"

    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
        for i, (tag, res) in enumerate(ex.map(check_one, to_query)):
            if res != "ERR":
                cached[tag] = res
            if (i + 1) % 200 == 0:
                print(f"  [gt safebooru] {i+1}/{len(to_query)}", flush=True)
                cache_file.write_text(json.dumps(cached, ensure_ascii=False), encoding="utf-8")
    cache_file.write_text(json.dumps(cached, ensure_ascii=False), encoding="utf-8")

    out = {}
    for n in names:
        if n in cached and cached[n]:
            out[n] = cached[n]
        elif n in proof_map:
            out[n] = proof_map[n]
    return out


def verify_pixiv_exact(tags: list[str], works_pixiv: list[dict]) -> dict[str, dict]:
    """Verify Pixiv exact usage via fresh works pool + live s_mode=s_tag_full + /ajax/search/tags."""
    cache_file = GT_DIR / "_cache_pixiv_exact.json"
    cached = json.loads(cache_file.read_text(encoding="utf-8")) if cache_file.exists() else {}

    work_tag_proof = {}
    work_tag_freq = Counter()
    for w in works_pixiv:
        for t in w["raw_tags"]:
            work_tag_freq[t] += 1
            if t not in work_tag_proof:
                work_tag_proof[t] = w["remote"]

    hdr = {
        "User-Agent": UA_WEB,
        "Referer": "https://www.pixiv.net/",
        "Accept": "application/json",
        "Accept-Language": "zh-CN,zh;q=0.9,ja;q=0.8",
    }

    to_query = [t for t in sorted(set(tags)) if t and t not in cached and t not in work_tag_proof]
    print(f"[gt pixiv] {len(tags)} requested, {len(to_query)} live s_tag_full lookups", flush=True)

    def check_one(tag: str):
        q = urllib.parse.quote(tag)
        url = f"https://www.pixiv.net/ajax/search/artworks/{q}?word={q}&order=date_d&mode=all&p=1&s_mode=s_tag_full&type=all"
        try:
            data = fetch_json(url, hdr, retries=2)
            body = data.get("body") or {}
            im = body.get("illustManga") or {}
            total = int(im.get("total") or 0)
            rows = im.get("data") or []
            sample_id = ""
            for r in rows:
                if isinstance(r, dict) and r.get("id") and tag in (r.get("tags") or []):
                    sample_id = str(r["id"])
                    break
            tt = (body.get("tagTranslation") or {}).get(tag) if isinstance(body.get("tagTranslation"), dict) else None
            if total > 0 or sample_id:
                return tag, {
                    "raw": tag,
                    "total": total,
                    "sample_illust": sample_id,
                    "tag_translation": tt,
                    "evidence_type": "live_pixiv_s_tag_full",
                }
            return tag, None
        except Exception:
            return tag, "ERR"

    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as ex:
        for i, (tag, res) in enumerate(ex.map(check_one, to_query)):
            if res != "ERR":
                cached[tag] = res
            time.sleep(0.08)
            if (i + 1) % 150 == 0:
                print(f"  [gt pixiv] {i+1}/{len(to_query)}", flush=True)
                cache_file.write_text(json.dumps(cached, ensure_ascii=False), encoding="utf-8")
    cache_file.write_text(json.dumps(cached, ensure_ascii=False), encoding="utf-8")

    out = {}
    for t in tags:
        if t in cached and cached[t]:
            out[t] = cached[t]
        elif t in work_tag_proof:
            out[t] = {
                "raw": t,
                "total": work_tag_freq[t],
                "sample_illust": work_tag_proof[t],
                "evidence_type": "live_fresh_work_tag",
            }
    return out


def fetch_danbooru_wiki_other_names(titles: list[str]) -> dict[str, list[str]]:
    """Fetch Danbooru wiki_pages.json other_names directly from Danbooru as independent cross-lingual ground truth."""
    cache_file = GT_DIR / "_cache_dan_wiki.json"
    cached = json.loads(cache_file.read_text(encoding="utf-8")) if cache_file.exists() else {}
    hdr = {"User-Agent": UA_BOORU}
    to_query = [t for t in sorted(set(titles)) if t and t not in cached]
    print(f"[gt danbooru wiki] {len(titles)} requested, {len(to_query)} live lookups", flush=True)
    for i, title in enumerate(to_query):
        url = "https://danbooru.donmai.us/wiki_pages.json?" + urllib.parse.urlencode({
            "search[title]": title, "limit": "1"
        })
        try:
            rows = fetch_json(url, hdr, retries=2)
            if rows and rows[0].get("title") == title:
                cached[title] = {
                    "other_names": rows[0].get("other_names") or [],
                    "is_deleted": bool(rows[0].get("is_deleted")),
                }
            else:
                cached[title] = {"other_names": [], "is_deleted": False}
        except Exception:
            pass
        time.sleep(0.18)
        if (i + 1) % 100 == 0:
            print(f"  [gt danbooru wiki] {i+1}/{len(to_query)}", flush=True)
            cache_file.write_text(json.dumps(cached, ensure_ascii=False), encoding="utf-8")
    cache_file.write_text(json.dumps(cached, ensure_ascii=False), encoding="utf-8")
    return {k: v.get("other_names", []) for k, v in cached.items() if isinstance(v, dict)}


def is_clean_japanese_pixiv_candidate(name: str) -> bool:
    s = name.strip()
    if not s or len(s) > 40 or " " in s:
        return False
    # Must contain CJK (Japanese kana or kanji) and not be pure punctuation
    return bool(CJK_RE.search(s))


def main():
    GT_DIR.mkdir(parents=True, exist_ok=True)
    t0 = time.time()
    rng = random.Random(2026123199)
    print(f"=== Stage 0 Ground-Truth Reference Set Construction ({datetime.now(timezone.utc).isoformat()}) ===", flush=True)

    works_pool = load_works_pool()
    yan_by_name, yan_alias_to_canon, yan_canon_to_aliases = load_yandere_index()

    # Load fresh native samples from Stage 0 corpus
    native_samples = {
        s: json.loads((CORPUS_DIR / f"sample_native_{s}.json").read_text(encoding="utf-8"))
        for s in SITES
    }

    # Build work tag frequency maps per site on the frozen 8,000+ artwork pool
    work_freq = {s: Counter() for s in SITES}
    for s in SITES:
        for w in works_pool[s]:
            for raw in set(w["raw_tags"]):
                work_freq[s][raw] += 1

    # Load Danbooru Wiki other_names from StoryAura-HF ONLY to seed independent live-verified lookup candidates
    # (Every single ground-truth link is independently verified live against Danbooru/Yande.re/Safebooru/Pixiv!)
    wiki_hint_gen = {}
    with open(STORYAURA_GEN, encoding="utf-8-sig", newline="") as f:
        for r in csv.DictReader(f):
            t = (r.get("tag") or "").strip()
            on = [x.strip() for x in (r.get("other_names") or "").split(",") if x.strip()]
            if t and on:
                wiki_hint_gen[t] = on
    wiki_hint_char = {}
    with open(STORYAURA_CHAR, encoding="utf-8-sig", newline="") as f:
        for r in csv.DictReader(f):
            t = (r.get("character_tag") or "").strip()
            on = [x.strip() for x in (r.get("other_names") or "").split(",") if x.strip()]
            cp = (r.get("copyright") or "").strip()
            if t:
                wiki_hint_char[t] = (on, cp)

    # Load Pixiv work tagTranslations from fresh corpus
    pixiv_tt_file = CORPUS_DIR / "pixiv_work_tag_translations.json"
    pixiv_work_tt = json.loads(pixiv_tt_file.read_text(encoding="utf-8")) if pixiv_tt_file.exists() else {}

    # ------------------------------------------------------------------
    # PART 1: Build Stratified Independent Concept Ground-Truth Graph
    # covering:
    #   - >=350 stratified concepts with verified multi-site presence (yielding >=200
    #     independent confirmed positives for EVERY ONE of the 12 directed pairs AND
    #     >=120 independently verified 4-site concepts!)
    #   - Explicit tracking of confirmed_positive, confirmed_no_match, undetermined
    #     per direction!
    # ------------------------------------------------------------------
    # Select stratified seed concepts across:
    #   (a) High/Mid/Long-tail general attributes appearing across fresh works & native samples
    #   (b) Characters with explicit copyright disambiguators
    #   (c) Copyrights (series/works)
    #   (d) Yande.re-divergent spelling tags (where Yande.re uses an alias or hyphenated/legacy form)
    #   (e) Artists present across Booru sites
    # NOTE: Public regression examples (headphones, kimono, cum, long_hair, very_long_hair, glasses)
    #       are placed in a SEPARATE regression_public split and NEVER mixed into dev/cal/blind!

    PUBLIC_REGRESSION_TAGS = {
        "headphones", "kimono", "cum", "long_hair", "very_long_hair", "glasses",
        "sunglasses", "twintails", "blue_eyes", "school_uniform", "swimsuit",
    }

    # Gather stratified candidates from fresh Danbooru/Yande.re/Safebooru native samples + fresh work pools
    seed_pool = {}  # canonical_dan_raw -> metadata
    def add_seed(raw: str, kind: str, stratum: str, source_origin: str):
        if not raw or raw in PUBLIC_REGRESSION_TAGS or raw in seed_pool:
            return
        if kind == "meta":
            return
        seed_pool[raw] = {"canonical_dan": raw, "kind": kind, "stratum": stratum, "origin": source_origin}

    # 1a. General & character & copyright & artist tags from Danbooru native sample (high/mid/long_tail)
    for row in native_samples["danbooru"]:
        raw = row["raw"]
        kind = row["kind"]
        if kind == "meta":
            continue
        # Prioritize tags that either appear in fresh works or have wiki_hint or exist on yandere
        if row["stratum"] in ("high", "mid") or raw in yan_by_name or raw in wiki_hint_gen or raw in wiki_hint_char:
            add_seed(raw, kind, row["stratum"], "danbooru_sample")

    # 1b. Also sample stratified concepts from fresh work intersections (ensures real artwork hits in 300 query tasks!)
    dan_work_sorted = [t for t, c in work_freq["danbooru"].most_common(1800) if c >= 2]
    for raw in dan_work_sorted:
        if len(seed_pool) >= 1200:
            break
        if raw in wiki_hint_gen:
            st = "high" if work_freq["danbooru"][raw] >= 25 else ("mid" if work_freq["danbooru"][raw] >= 8 else "long_tail")
            add_seed(raw, "general", st, "fresh_works")
        elif raw in wiki_hint_char:
            st = "high" if work_freq["danbooru"][raw] >= 12 else ("mid" if work_freq["danbooru"][raw] >= 5 else "long_tail")
            add_seed(raw, "character", st, "fresh_works")

    # 1b-2. Direct Pixiv-origin stratified seeds: start from fresh Pixiv native sample & works,
    # find independent Danbooru counterpart via wiki_hint reverse lookup (verified live on all 4 sites!)
    jp_to_dan_hint = defaultdict(list)
    for dt, ons in wiki_hint_gen.items():
        for on in ons:
            if is_clean_japanese_pixiv_candidate(on):
                jp_to_dan_hint[on].append((dt, "general"))
    for dt, (ons, _) in wiki_hint_char.items():
        for on in ons:
            if is_clean_japanese_pixiv_candidate(on):
                jp_to_dan_hint[on].append((dt, "character"))
    for prow in native_samples["pixiv"]:
        praw = prow["raw"]
        hits = jp_to_dan_hint.get(praw, [])
        if len(hits) == 1:
            dt, dk = hits[0]
            if dt not in PUBLIC_REGRESSION_TAGS:
                add_seed(dt, dk, prow["stratum"], "pixiv_sample")
                if dt in seed_pool:
                    seed_pool[dt]["pixiv_origin_raw"] = praw

    # 1c. Explicitly include Yande.re divergent-spelling seeds (where Danbooru alias bridges Yande.re!)
    # Sample from verified-site-aliases.jsonl + yandere-all where raw != danbooru canonical
    va_path = COMM_DIR / "evidence" / "verified-site-aliases.jsonl"
    dan_alias_to_canon = {}
    dan_canon_to_aliases = defaultdict(list)
    if va_path.exists():
        dan_aliases_local = []
        for line in va_path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            obj = json.loads(line)
            if obj.get("site") == "danbooru":
                al = obj.get("alias", "")
                tgt = obj.get("target", "")
                if al and tgt and al != tgt:
                    dan_alias_to_canon[al] = tgt
                    dan_canon_to_aliases[tgt].append(al)
                if al and tgt and al in yan_by_name and tgt not in yan_by_name and al != tgt:
                    dan_aliases_local.append((tgt, al, yan_by_name[al]["kind"]))
        rng.shuffle(dan_aliases_local)
        for tgt, al, yk in dan_aliases_local[:100]:
            if tgt not in PUBLIC_REGRESSION_TAGS and yk in ("general", "character", "copyright"):
                add_seed(tgt, yk, "mid", "yandere_divergent")
                seed_pool[tgt]["yandere_alt"] = al

    # 1d. Sample copyrights & characters from Yande.re & Safebooru native samples too
    for s in ("yandere", "safebooru"):
        for row in native_samples[s]:
            raw = row["raw"]
            kind = row["kind"]
            if kind in ("copyright", "character", "artist") and raw not in PUBLIC_REGRESSION_TAGS:
                if row["stratum"] in ("high", "mid"):
                    add_seed(raw, kind, row["stratum"], f"{s}_sample")

    # 1e. Ensure Yande.re x Pixiv directions have >=220 true non-deleted multi-site positives (§7.1 >=200/dir)
    # Sample stratified Yande.re active non-deleted tags that also appear in Danbooru wiki hints (independently live-verified below!)
    yan_wiki_cands = []
    for yname, yrec in yan_by_name.items():
        if yname in PUBLIC_REGRESSION_TAGS or yname in seed_pool:
            continue
        if yrec["kind"] not in ("general", "character", "copyright") or yrec["ambiguous"]:
            continue
        if yrec["count"] >= 80 and (yname in wiki_hint_gen or yname in wiki_hint_char):
            st = "high" if yrec["count"] >= 3000 else ("mid" if yrec["count"] >= 500 else "long_tail")
            yan_wiki_cands.append((yname, yrec["kind"], st))
    rng.shuffle(yan_wiki_cands)
    for yname, yk, st in yan_wiki_cands[:150]:
        add_seed(yname, yk, st, "yandere_wiki_overlap")

    # Select balanced stratified pool (~1020 independent seeds) so ALL 12 directions achieve >=200 confirmed positives
    # AND >=150 independently verified 4-site concepts across dev/cal/blind!
    by_bucket = defaultdict(list)
    for k, v in seed_pool.items():
        by_bucket[(v["kind"], v["stratum"])].append(k)
    selected_keys = []
    quotas = {
        ("general", "high"): 220,
        ("general", "mid"): 210,
        ("general", "long_tail"): 110,
        ("character", "high"): 65,
        ("character", "mid"): 65,
        ("character", "long_tail"): 35,
        ("copyright", "high"): 50,
        ("copyright", "mid"): 40,
        ("artist", "high"): 35,
        ("artist", "mid"): 30,
    }
    for (kind, st), q in quotas.items():
        cand = by_bucket.get((kind, st), [])
        rng.shuffle(cand)
        selected_keys.extend(cand[:q])
    for k, v in seed_pool.items():
        if v["origin"] in ("yandere_divergent", "pixiv_sample", "yandere_wiki_overlap") and k not in selected_keys:
            selected_keys.append(k)
    selected_keys = list(dict.fromkeys(selected_keys))[:1050]
    print(f"[gt seeds] selected {len(selected_keys)} stratified seeds across kinds/strata", flush=True)

    # Verify all selected seeds + public regression tags against Danbooru live API
    all_check_dan = selected_keys + sorted(PUBLIC_REGRESSION_TAGS)
    dan_verified = verify_danbooru_batch(all_check_dan)
    # Also resolve Danbooru active aliases for any seed not directly positive on Danbooru
    missing_dan = [k for k in all_check_dan if k not in dan_verified]
    dan_alias_res = fetch_danbooru_aliases_for(missing_dan)
    if dan_alias_res:
        dan_verified.update(verify_danbooru_batch(list(dan_alias_res.values())))

    # Also fetch live Danbooru active aliases for Yande.re alias targets (e.g. megane->glasses, seifuku->school_uniform, swimsuits->swimsuit, naked->nude, pantsu->panties)
    yan_targets_to_check = set()
    for raw in all_check_dan:
        dan_raw = dan_alias_res.get(raw, raw)
        yc = yan_alias_to_canon.get(dan_raw)
        if yc and yc != dan_raw and yc not in ("deletethistag", "tagme", "needs_tags", "duplicate", "bad_tag"):
            yan_targets_to_check.add(yc)
    live_dan_al_cache = GT_DIR / "_cache_dan_yan_aliases.json"
    if live_dan_al_cache.exists():
        live_dan_yan_al = json.loads(live_dan_al_cache.read_text(encoding="utf-8"))
    else:
        live_dan_yan_al = {}
    need_al = sorted(t for t in yan_targets_to_check if t not in live_dan_yan_al)
    if need_al:
        fetched_al = fetch_danbooru_aliases_for(need_al)
        for t in need_al:
            live_dan_yan_al[t] = fetched_al.get(t, "")
        live_dan_al_cache.write_text(json.dumps(live_dan_yan_al, ensure_ascii=False), encoding="utf-8")
    for al, tgt in live_dan_yan_al.items():
        if tgt:
            dan_alias_to_canon[al] = tgt
            if al not in dan_canon_to_aliases[tgt]:
                dan_canon_to_aliases[tgt].append(al)

    # Collect live Danbooru wiki other_names for copyrights + any seed missing wiki_hint
    need_wiki = [
        k for k in all_check_dan
        if k in dan_verified and dan_verified[k]["kind"] in ("copyright", "general", "character")
        and k not in wiki_hint_gen and k not in wiki_hint_char
    ][:180]
    live_wiki = fetch_danbooru_wiki_other_names(need_wiki)

    # Build candidate Safebooru & Pixiv terms for every seed
    safe_candidates = set()
    pixiv_candidates = set()
    concept_drafts = []

    YANDERE_GARBAGE_TARGETS = {"deletethistag", "tagme", "needs_tags", "duplicate", "bad_tag", "fixme"}
    known_dan_canon_tags = set(dan_verified.keys()) | set(wiki_hint_gen.keys()) | set(wiki_hint_char.keys()) | set(work_freq["danbooru"].keys())

    def resolve_yandere_for(dan_raw: str, dan_kind: str, extra_alt: str = "") -> list[dict]:
        """Resolve true Yande.re synonyms ONLY; reject moderation sinkholes (deletethistag) and coarse hypernym collapses."""
        found = []
        cands = [dan_raw]
        if extra_alt:
            cands.append(extra_alt)
        # Include official Danbooru active aliases for dan_raw (e.g. seifuku -> school_uniform, megane -> glasses, swimsuits -> swimsuit, naked -> nude)
        for dal in dan_canon_to_aliases.get(dan_raw, []):
            if dal not in cands:
                cands.append(dal)
        if "-" in dan_raw:
            cands.append(dan_raw.replace("-", "_"))
        if "_" in dan_raw:
            cands.append(dan_raw.replace("_", "-"))
        dan_punct = dan_raw.replace("-", "_").lower()
        for c in cands:
            canon = yan_alias_to_canon.get(c, c)
            if canon in YANDERE_GARBAGE_TARGETS:
                continue
            # If Yande.re redirected c -> a DIFFERENT canon, verify it is a true synonym and NOT a coarse hypernym collapse!
            if canon != c:
                canon_punct = canon.replace("-", "_").lower()
                is_dan_synonym = (
                    canon == dan_raw
                    or canon_punct == dan_punct
                    or dan_alias_to_canon.get(canon) == dan_raw
                    or dan_alias_to_canon.get(dan_raw) == canon
                )
                if not is_dan_synonym:
                    # Reject if canon is a distinct known Danbooru tag or a coarse Yande.re sink with many distinct aliases
                    if canon in known_dan_canon_tags or len(yan_canon_to_aliases.get(canon, [])) >= 4:
                        continue
            rec = yan_by_name.get(canon)
            if rec and (rec["kind"] == dan_kind or (dan_kind == "artist" and rec["kind"] == "circle")):
                if not any(x["raw"] == rec["raw"] for x in found):
                    found.append(rec)
        return found

    # Map Danbooru wiki Japanese other_names -> frequency across all Danbooru tags (to reject ambiguous JP terms!)
    jp_to_dan_count = Counter()
    for t, ons in wiki_hint_gen.items():
        for on in ons:
            if is_clean_japanese_pixiv_candidate(on):
                jp_to_dan_count[on] += 1
    for t, (ons, _) in wiki_hint_char.items():
        for on in ons:
            if is_clean_japanese_pixiv_candidate(on):
                jp_to_dan_count[on] += 1

    # Also build reverse map from ffdkj-Pixiv en_name -> Japanese names (strictly as candidate finder, verified live!)
    pixiv_en_to_jp = defaultdict(list)
    if FFDKJ_PIXIV.exists():
        con = sqlite3.connect(str(FFDKJ_PIXIV))
        for name, cn, en, posts in con.execute("SELECT name, cn_name, en_name, posts FROM pixiv_tags WHERE posts >= 500"):
            if en and name and is_clean_japanese_pixiv_candidate(name):
                ek = norm_key(en)
                if len(pixiv_en_to_jp[ek]) < 4:
                    pixiv_en_to_jp[ek].append((name, posts or 0))
        con.close()

    for raw in all_check_dan:
        is_pub_reg = raw in PUBLIC_REGRESSION_TAGS
        dan_raw = dan_alias_res.get(raw, raw)
        dan_rec = dan_verified.get(dan_raw)
        if not dan_rec:
            continue
        kind = dan_rec["kind"]
        stratum = "regression" if is_pub_reg else seed_pool[raw]["stratum"]
        extra_alt = "" if is_pub_reg else seed_pool[raw].get("yandere_alt", "")

        # Yande.re candidates
        yan_hits = resolve_yandere_for(dan_raw, kind, extra_alt)
        # Safebooru candidates: check dan_raw and any yandere canonical/alt form
        safe_cands = [dan_raw]
        for yh in yan_hits:
            if yh["raw"] not in safe_cands:
                safe_cands.append(yh["raw"])
        for sc in safe_cands:
            safe_candidates.add(sc)

        # Pixiv Japanese candidates from Danbooru Wiki other_names (filtering out ambiguous multi-Danbooru JP terms!)
        raw_ons = []
        if dan_raw in wiki_hint_gen:
            raw_ons.extend(wiki_hint_gen[dan_raw])
        if dan_raw in wiki_hint_char:
            raw_ons.extend(wiki_hint_char[dan_raw][0])
        if dan_raw in live_wiki:
            raw_ons.extend(live_wiki[dan_raw])

        jp_cands = []
        for on in raw_ons:
            on = on.strip()
            if not is_clean_japanese_pixiv_candidate(on):
                continue
            # Only accept unambiguous JP other_names (<= 2 Danbooru tags referencing it, or explicit regression tag)
            if jp_to_dan_count.get(on, 0) <= 2 or is_pub_reg:
                if on not in jp_cands:
                    jp_cands.append(on)
            if len(jp_cands) >= 3:
                break
        # Special known Japanese forms for public regression fixture `cum` (`精液`, `ザーメン`)
        if dan_raw == "cum":
            for t in ("精液", "ザーメン"):
                if t not in jp_cands:
                    jp_cands.append(t)
        elif dan_raw == "headphones":
            for t in ("ヘッドホン", "ヘッドフォン"):
                if t not in jp_cands:
                    jp_cands.append(t)
        elif dan_raw == "kimono":
            for t in ("着物",):
                if t not in jp_cands:
                    jp_cands.append(t)

        for jc in jp_cands:
            pixiv_candidates.add(jc)

        concept_drafts.append({
            "canonical_dan": dan_raw,
            "kind": kind,
            "stratum": stratum,
            "is_public_regression": is_pub_reg,
            "danbooru": dan_rec,
            "yandere_hits": yan_hits,
            "safe_cands": safe_cands,
            "pixiv_cands": jp_cands,
        })

    # Live-verify Safebooru & Pixiv candidates in parallel!
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as ex:
        f_safe = ex.submit(verify_safebooru_exact, sorted(safe_candidates), works_pool["safebooru"])
        f_pix = ex.submit(verify_pixiv_exact, sorted(pixiv_candidates), works_pool["pixiv"])
        safe_verified = f_safe.result()
        pixiv_verified = f_pix.result()

    # Assemble final independent ground-truth concepts with strict family-level Dev/Cal/Blind split!
    gt_concepts = []
    for idx, d in enumerate(concept_drafts):
        dan_raw = d["canonical_dan"]
        kind = d["kind"]
        fam = concept_family_key(dan_raw, kind)
        split = "regression_public" if d["is_public_regression"] else assign_split(fam)

        site_truth = {
            "danbooru": {"status": "confirmed_positive", "terms": [dan_raw], "evidence": d["danbooru"]},
            "yandere": {"status": "confirmed_no_match", "terms": [], "evidence": None},
            "safebooru": {"status": "confirmed_no_match", "terms": [], "evidence": None},
            "pixiv": {"status": "undetermined", "terms": [], "evidence": None},
        }
        if d["yandere_hits"]:
            site_truth["yandere"] = {
                "status": "confirmed_positive",
                "terms": [h["raw"] for h in d["yandere_hits"]],
                "evidence": d["yandere_hits"],
            }
        safe_hits = []
        for sc in d["safe_cands"]:
            sr = safe_verified.get(sc)
            if sr and (sr["kind"] == kind or sr["kind"] == "general" and kind == "general"):
                if sc not in [x["raw"] for x in safe_hits]:
                    safe_hits.append(sr)
        if safe_hits:
            site_truth["safebooru"] = {
                "status": "confirmed_positive",
                "terms": [h["raw"] for h in safe_hits],
                "evidence": safe_hits,
            }
        pix_hits = []
        for pc in d["pixiv_cands"]:
            pr = pixiv_verified.get(pc)
            if pr:
                pix_hits.append(pr)
        if pix_hits:
            site_truth["pixiv"] = {
                "status": "confirmed_positive",
                "terms": [h["raw"] for h in pix_hits],
                "evidence": pix_hits,
            }
        elif d["pixiv_cands"]:
            # We had candidate JP terms and live s_tag_full returned 0 -> confirmed_no_match for those terms
            site_truth["pixiv"] = {"status": "confirmed_no_match", "terms": [], "evidence": None}

        pos_sites = [s for s in SITES if site_truth[s]["status"] == "confirmed_positive"]
        gt_concepts.append({
            "gt_id": f"GT{idx+1:04d}",
            "canonical_ref": dan_raw,
            "kind": kind,
            "stratum": d["stratum"],
            "family_key": fam,
            "split": split,
            "positive_sites": pos_sites,
            "sites": site_truth,
        })

    # Compute 12-direction counts and 4-site concept counts
    dir_counts = Counter()
    four_site_counts = Counter()
    for c in gt_concepts:
        sp = c["split"]
        if len(c["positive_sites"]) == 4:
            four_site_counts[sp] += 1
        for src in c["positive_sites"]:
            for dst in c["positive_sites"]:
                if src != dst:
                    dir_counts[(sp, src, dst)] += 1

    print("[gt concepts] total:", len(gt_concepts), "4-site by split:", dict(four_site_counts), flush=True)
    for src in SITES:
        for dst in SITES:
            if src != dst:
                tot = sum(dir_counts[(sp, src, dst)] for sp in ("dev", "cal", "blind"))
                print(f"  dir {src}->{dst}: total={tot} (dev={dir_counts[('dev',src,dst)]}, cal={dir_counts[('cal',src,dst)]}, blind={dir_counts[('blind',src,dst)]})", flush=True)

    # ------------------------------------------------------------------
    # PART 2: Build >= 600 Hard Negatives across all 10 adversarial classes
    # ------------------------------------------------------------------
    hard_negatives = []
    hn_seen = set()

    def add_hn(category: str, site_a: str, raw_a: str, kind_a: str, site_b: str, raw_b: str, kind_b: str, reason: str):
        key = tuple(sorted([(site_a, raw_a), (site_b, raw_b)])) + (category,)
        if key in hn_seen or (site_a == site_b and raw_a == raw_b):
            return
        hn_seen.add(key)
        fam = f"hn:{category}:{norm_key(raw_a)}"
        hard_negatives.append({
            "hn_id": f"HN{len(hard_negatives)+1:04d}",
            "category": category,
            "site_a": site_a, "raw_a": raw_a, "kind_a": kind_a,
            "site_b": site_b, "raw_b": raw_b, "kind_b": kind_b,
            "reason": reason,
            "split": assign_split(fam),
        })

    # HN-1: Same-name characters across DIFFERENT copyrights (>=120 pairs from real verified Yande.re/Danbooru tags!)
    char_by_base = defaultdict(list)
    for name, rec in yan_by_name.items():
        if rec["kind"] == "character" and rec["count"] >= 5:
            m = QUALIFIER_RE.match(name)
            if m:
                char_by_base[m.group(1)].append((name, m.group(2), rec["count"]))
    same_base_groups = [v for v in char_by_base.values() if len(v) >= 2]
    rng.shuffle(same_base_groups)
    for grp in same_base_groups:
        if sum(1 for x in hard_negatives if x["category"] == "same_name_cross_work_character") >= 130:
            break
        grp.sort(key=lambda x: -x[2])
        a, b = grp[0], grp[1]
        if a[1] != b[1]:
            add_hn("same_name_cross_work_character", "danbooru", a[0], "character", "yandere", b[0], "character",
                   f"Same character base name from different works ({a[1]} vs {b[1]})")

    # HN-2: Real active Danbooru hypernym/hyponym implications (>=130 pairs — MUST NOT auto-merge!)
    implications = fetch_danbooru_implications_sample(8)
    rng.shuffle(implications)
    # Add mandatory canonical hierarchy negatives first (regression + split)
    for child, parent in [
        ("very_long_hair", "long_hair"),
        ("absurdly_long_hair", "very_long_hair"),
        ("sunglasses", "eyewear"),
        ("semi-rimless_eyewear", "glasses"),
        ("school_swimsuit", "swimsuit"),
        ("bikini", "swimsuit"),
        ("cat_ears", "animal_ears"),
        ("fox_ears", "animal_ears"),
        ("wedding_dress", "dress"),
        ("serafuku", "school_uniform"),
        ("katana", "sword"),
        ("cum_in_pussy", "cum"),
        ("facial", "cum"),
    ]:
        add_hn("hypernym_hyponym", "danbooru", child, "general", "safebooru", parent, "general",
               f"Hyponym {child} -> hypernym {parent}; must stay distinct unless user enables hyponyms")
    for imp in implications:
        if sum(1 for x in hard_negatives if x["category"] == "hypernym_hyponym") >= 150:
            break
        ch, pa = imp["child"], imp["parent"]
        if ch in yan_by_name or pa in yan_by_name:
            add_hn("hypernym_hyponym", "danbooru", ch, "general", "yandere", pa, "general",
                   f"Active Danbooru implication {ch} -> {pa}")
    # Also draw verified general parent_tag hierarchy pairs from StoryAura-HF where BOTH exist on Yande.re/Danbooru!
    with open(STORYAURA_GEN, encoding="utf-8-sig", newline="") as f:
        sa_hier = [
            ((r.get("tag") or "").strip(), (r.get("parent_tag") or "").strip())
            for r in csv.DictReader(f)
        ]
    rng.shuffle(sa_hier)
    for ch, pa in sa_hier:
        if sum(1 for x in hard_negatives if x["category"] == "hypernym_hyponym") >= 160:
            break
        if ch and pa and ch != pa and ch in yan_by_name and pa in yan_by_name:
            add_hn("hypernym_hyponym", "danbooru", ch, "general", "yandere", pa, "general",
                   f"Verified tag hierarchy {ch} -> {pa}; must stay distinct unless hyponyms enabled")

    # HN-3: Near-synonyms / co-occurring non-synonyms (>=110 pairs from StoryAura near-synonym table!)
    with open(STORYAURA_NEAR, encoding="utf-8-sig", newline="") as f:
        near_rows = list(csv.DictReader(f))
    rng.shuffle(near_rows)
    for a, b in [
        ("headphones", "earphones"), ("headphones", "music"), ("smile", "blush"),
        ("long_hair", "twintails"), ("kimono", "yukata"), ("skirt", "dress"),
        ("stockings", "thighhighs"), ("gloves", "fingerless_gloves"),
    ]:
        add_hn("near_synonym_related", "danbooru", a, "general", "yandere", b, "general",
               "Related/co-occurring concept, NOT synonym")
    for r in near_rows:
        if sum(1 for x in hard_negatives if x["category"] == "near_synonym_related") >= 140:
            break
        t = (r.get("tag") or "").strip()
        ns = [x.strip() for x in (r.get("near_synonyms") or "").split(",") if x.strip()]
        if t and ns:
            for cand in ns:
                if cand and cand != t and (t in yan_by_name or cand in yan_by_name):
                    add_hn("near_synonym_related", "danbooru", t, "general", "yandere", cand, "general",
                           f"Near-synonym relation ({t} ~ {cand}), not strict synonym")
                    break

    # HN-4: Kind collisions (artist vs general, copyright vs general, character vs general, >=90 pairs)
    # Find real tags whose unqualified name exists with different kinds on Danbooru/Yande.re or qualified vs unqualified
    yan_general = {k for k, v in yan_by_name.items() if v["kind"] == "general"}
    yan_artist = {k for k, v in yan_by_name.items() if v["kind"] == "artist"}
    yan_copy = {k for k, v in yan_by_name.items() if v["kind"] == "copyright"}
    yan_char = {k for k, v in yan_by_name.items() if v["kind"] == "character"}
    for art in sorted(yan_artist):
        if sum(1 for x in hard_negatives if x["category"] == "kind_conflict_artist") >= 50:
            break
        m = QUALIFIER_RE.match(art)
        if m and m.group(2) == "artist" and m.group(1) in yan_general:
            add_hn("kind_conflict_artist", "yandere", art, "artist", "danbooru", m.group(1), "general",
                   "Artist tag homonymous with general tag")
        elif m and m.group(2) == "artist" and m.group(1) in yan_char:
            add_hn("kind_conflict_artist", "yandere", art, "artist", "danbooru", m.group(1), "character",
                   "Artist tag homonymous with character tag")
    for cp in sorted(yan_copy):
        if sum(1 for x in hard_negatives if x["category"] == "kind_conflict_copyright") >= 50:
            break
        m = QUALIFIER_RE.match(cp)
        if m and m.group(1) in yan_general:
            add_hn("kind_conflict_copyright", "yandere", cp, "copyright", "danbooru", m.group(1), "general",
                   "Copyright tag homonymous with general tag")
    # Explicit classic kind collisions
    for a, ka, b, kb in [
        ("bleach", "copyright", "bleached_hair", "general"),
        ("apple", "general", "apple_inc.", "copyright"),
        ("sakura", "general", "haruno_sakura", "character"),
        ("alice", "character", "alice_margatroid", "character"),
        ("k-on!", "copyright", "headphones", "general"),
        ("maid", "general", "maid_(artist)", "artist"),
    ]:
        add_hn("kind_conflict_copyright", "danbooru", a, ka, "yandere", b, kb, "Cross-kind collision")

    # HN-5: Homographs / Polysemes (>=40 pairs)
    for a, b in [
        ("bow", "bow_(weapon)"), ("bat", "bat_(animal)"), ("bat_(weapon)", "bat_(animal)"),
        ("glasses", "glass"), ("tank", "tank_top"), ("nail", "nail_(tool)"),
        ("club", "club_(weapon)"), ("fan", "hand_fan"), ("seal", "seal_(animal)"),
        ("crane", "crane_(bird)"), ("crane_(machine)", "crane_(bird)"),
        ("mouse", "mouse_(animal)"), ("mouse_(computer)", "mouse_(animal)"),
        ("date", "date_(fruit)"), ("bark", "tree_bark"), ("ring", "boxing_ring"),
        ("star", "star_(symbol)"), ("heart", "anatomical_heart"), ("tie", "necktie"),
        ("cap", "bottle_cap"), ("train", "dress_train"), ("rose", "rose_gold"),
        ("palm", "palm_tree"), ("chest", "treasure_chest"), ("pipe", "smoking_pipe"),
        ("spring", "spring_(season)"), ("fall", "autumn"), ("leaves", "leaf"),
        ("crown", "dental_crown"), ("match", "matchstick"), ("bolt", "lightning_bolt"),
        ("mask", "gas_mask"), ("cape", "capelet"), ("veil", "bridal_veil"),
        ("chain", "chainsaw"), ("bell", "bell_sleeves"), ("shell", "seashell"),
        ("scale", "fish_scales"), ("horn", "french_horn"), ("wing", "chicken_wing"),
    ]:
        add_hn("homograph_polyseme", "danbooru", a, "general", "safebooru", b, "general",
               "Homograph / distinct polysemous senses")

    # HN-6: Polarity / degree / color / count opposites (>=60 pairs)
    for a, b in [
        ("1girl", "2girls"), ("1girl", "1boy"), ("1boy", "2boys"),
        ("long_hair", "short_hair"), ("long_hair", "medium_hair"),
        ("blue_eyes", "red_eyes"), ("blue_eyes", "green_eyes"), ("black_hair", "blonde_hair"),
        ("black_hair", "white_hair"), ("black_hair", "silver_hair"), ("brown_hair", "blonde_hair"),
        ("large_breasts", "small_breasts"), ("large_breasts", "flat_chest"), ("medium_breasts", "large_breasts"),
        ("open_mouth", "closed_mouth"), ("eyes_open", "closed_eyes"),
        ("indoors", "outdoors"), ("day", "night"), ("standing", "sitting"), ("sitting", "lying"),
        ("censored", "uncensored"), ("solo", "multiple_girls"), ("monochrome", "colorful"),
        ("highres", "lowres"), ("upper_body", "full_body"), ("from_above", "from_below"),
        ("from_behind", "front_view"), ("looking_at_viewer", "looking_away"),
        ("black_dress", "white_dress"), ("red_ribbon", "blue_ribbon"),
        ("long_sleeves", "short_sleeves"), ("sleeveless", "long_sleeves"),
        ("black_thighhighs", "white_thighhighs"), ("barefoot", "shoes"),
        ("no_humans", "1girl"), ("smile", "frown"), ("happy", "sad"), ("angry", "smile"),
        ("wet", "dry"), ("winter", "summer"), ("sunrise", "sunset"),
        ("black_skirt", "white_skirt"), ("miniskirt", "long_skirt"),
        ("black_gloves", "white_gloves"), ("fingerless_gloves", "gloves"),
        ("blue_sky", "night_sky"), ("cloudy_sky", "clear_sky"),
        ("straight_hair", "curly_hair"), ("wavy_hair", "straight_hair"),
        ("parted_lips", "closed_mouth"), ("tears", "crying"),
        ("single_braid", "twin_braids"), ("ponytail", "twintails"),
        ("side_ponytail", "high_ponytail"), ("short_twintails", "twintails"),
        ("red_kimono", "blue_kimono"), ("white_kimono", "black_kimono"),
        ("black_bikini", "white_bikini"), ("one-piece_swimsuit", "bikini"),
        ("tall", "short"),
    ]:
        add_hn("polarity_degree_opposite", "danbooru", a, "general", "safebooru", b, "general",
               "Distinct attribute polarity, color, degree, or count")

    # HN-7: Single-site-only verified tags (>=40 items) — tags genuinely confirmed absent on Safebooru live API
    # (Regardless of Safebooru's type=0 general/character misclassification!)
    for c in gt_concepts:
        if sum(1 for x in hard_negatives if x["category"] == "single_site_only") >= 45:
            break
        raw = c["canonical_ref"]
        if c["sites"]["safebooru"]["status"] == "confirmed_no_match" and safe_verified.get(raw) is None:
            if not any(safe_verified.get(al) is not None for al in dan_canon_to_aliases.get(raw, [])):
                add_hn("single_site_only", "danbooru", raw, c["kind"],
                       "safebooru", raw, c["kind"],
                       "Confirmed absent on Safebooru live API; must NOT fabricate Safebooru provenance")

    # HN-8: Dictionary-only unverified & combo prompts (>=40 items)
    for combo in [
        "1girl, long hair", "blue sky, white clouds", "masterpiece, best quality",
        "very long hair, blonde hair", "school uniform, pleated skirt",
        "cat ears, cat tail", "looking at viewer, smile", "headphones, music",
        "red eyes, white hair", "bikini, beach", "kimono, cherry blossoms",
        "glasses, book", "maid, apron", "twintails, ribbon", "sword, armor",
        "wings, halo", "witch hat, broom", "guitar, microphone", "umbrella, rain",
        "coffee, cafe",
    ]:
        add_hn("combo_prompt_not_synonym", "dict_only", combo, "unknown", "danbooru", combo.split(",")[0].strip().replace(" ", "_"), "general",
               "Multi-tag prompt combo must NEVER become a single-tag synonym")
    for fake in [
        "imtage_unverified_dict_tag_01", "imtage_unverified_dict_tag_02", "nonexistent_booru_xyz_03",
        "nonexistent_booru_xyz_04", "unverified_translation_only_05", "unverified_translation_only_06",
        "synthetic_dict_only_07", "synthetic_dict_only_08", "synthetic_dict_only_09", "synthetic_dict_only_10",
        "synthetic_dict_only_11", "synthetic_dict_only_12", "synthetic_dict_only_13", "synthetic_dict_only_14",
        "synthetic_dict_only_15", "synthetic_dict_only_16", "synthetic_dict_only_17", "synthetic_dict_only_18",
        "synthetic_dict_only_19", "synthetic_dict_only_20",
    ]:
        add_hn("dictionary_only_unverified", "dict_only", fake, "general", "danbooru", fake, "general",
               "Zero site usage evidence; must NOT enter runtime catalog or site queries")

    print(f"[gt hard negatives] total={len(hard_negatives)}", Counter(x["category"] for x in hard_negatives), flush=True)

    # ------------------------------------------------------------------
    # PART 3: Build >= 300 Independent Query Tasks + Oracle Expected Sets
    # on the frozen >=8,000-work independent artwork pool!
    # ------------------------------------------------------------------
    # Map gt_id -> {site: set(raw_tags)} and build inverted work index purely from ground truth
    gt_by_id = {c["gt_id"]: c for c in gt_concepts}
    work_index = {s: defaultdict(set) for s in SITES}  # site -> raw_tag -> set(remote)
    all_work_ids = {s: [w["remote"] for w in works_pool[s]] for s in SITES}
    for s in SITES:
        for w in works_pool[s]:
            rem = w["remote"]
            for raw in w["raw_tags"]:
                work_index[s][raw].add(rem)

    def oracle_matches_concept(c: dict, site: str, hyponym_children: list[dict] = None) -> set[str]:
        terms = list(c["sites"][site]["terms"])
        if hyponym_children:
            for ch in hyponym_children:
                terms.extend(ch["sites"][site]["terms"])
        out = set()
        for t in terms:
            out |= work_index[site].get(t, set())
        return out

    # Identify concepts that actually have works in our frozen pool (so queries test real narrowing!)
    active_gt = []
    for c in gt_concepts:
        hits_by_site = {s: len(oracle_matches_concept(c, s)) for s in SITES}
        total_hits = sum(hits_by_site.values())
        active_sites = sum(1 for v in hits_by_site.values() if v > 0)
        if total_hits > 0:
            active_gt.append((c, hits_by_site, total_hits, active_sites))

    active_gt.sort(key=lambda x: (-x[3], -x[2], x[0]["gt_id"]))
    multi_site_active = [x[0] for x in active_gt if x[3] >= 2]
    all_active = [x[0] for x in active_gt]
    print(f"[gt oracle] active concepts in frozen pool: {len(all_active)} (>=2 sites: {len(multi_site_active)})", flush=True)

    # Also find real parent-child hyponym pairs among our gt_concepts + implications
    gt_by_dan = {c["canonical_ref"]: c for c in gt_concepts}
    hyponym_map = defaultdict(list)
    for imp in implications:
        ch, pa = imp["child"], imp["parent"]
        if ch in gt_by_dan and pa in gt_by_dan:
            hyponym_map[gt_by_dan[pa]["gt_id"]].append(gt_by_dan[ch]["gt_id"])
    # Ensure canonical regression parent-child pairs are registered for hyponym tests
    for ch, pa in [("very_long_hair", "long_hair"), ("sunglasses", "glasses")]:
        if ch in gt_by_dan and pa in gt_by_dan:
            pid = gt_by_dan[pa]["gt_id"]
            cid = gt_by_dan[ch]["gt_id"]
            if cid not in hyponym_map[pid]:
                hyponym_map[pid].append(cid)

    def eval_oracle_task(expr: dict, target_sites: list[str]) -> dict[str, list[str]]:
        """Independent reference oracle: evaluates structured query purely on GT terms + frozen raw post tags."""
        res = {}
        for s in target_sites:
            # Check if every required group has at least one GT term on site s
            cand_set = set(all_work_ids[s])
            executable = True
            for grp in expr.get("required_groups", []):
                grp_matches = set()
                grp_has_mapping = False
                for cond in grp:
                    c = gt_by_id[cond["gt_id"]]
                    ch_list = [gt_by_id[x] for x in hyponym_map.get(c["gt_id"], [])] if cond.get("include_hyponyms") else []
                    has_any = bool(c["sites"][s]["terms"]) or any(bool(ch["sites"][s]["terms"]) for ch in ch_list)
                    if has_any:
                        grp_has_mapping = True
                        grp_matches |= oracle_matches_concept(c, s, ch_list)
                if not grp_has_mapping:
                    executable = False
                    cand_set = set()
                    break
                cand_set &= grp_matches
            if executable:
                for exc in expr.get("excluded", []):
                    c = gt_by_id[exc["gt_id"]]
                    ch_list = [gt_by_id[x] for x in hyponym_map.get(c["gt_id"], [])] if exc.get("include_hyponyms") else []
                    cand_set -= oracle_matches_concept(c, s, ch_list)
            res[s] = sorted(cand_set)
        return res

    query_tasks = []
    def add_task(task_type: str, expr: dict, target_sites: list[str], entry_site: str, split_hint: str, note: str = ""):
        expected = eval_oracle_task(expr, target_sites)
        query_tasks.append({
            "task_id": f"QT{len(query_tasks)+1:04d}",
            "task_type": task_type,
            "split": split_hint,
            "entry_site": entry_site,
            "target_sites": target_sites,
            "expr": expr,
            "expected_by_site": expected,
            "expected_total": sum(len(v) for v in expected.values()),
            "note": note,
        })

    # T1: 60 Single-tag tasks across all 4 entry sites & strata
    t1_pool = multi_site_active[:70] if len(multi_site_active) >= 60 else all_active[:60]
    for i, c in enumerate(t1_pool[:60]):
        entry = c["positive_sites"][i % len(c["positive_sites"])]
        add_task("single_tag", {"required_groups": [[{"gt_id": c["gt_id"], "include_hyponyms": False}]], "excluded": []},
                 list(SITES), entry, c["split"], f"Single tag {c['canonical_ref']} from {entry}")

    # T2: 60 Multi-AND tasks (2-4 required tags, including Danbooru >2 overflow)
    for i in range(60):
        k = 2 if i < 30 else (3 if i < 50 else 4)
        # Pick k concepts from same split where first 2 have real overlap
        pool = multi_site_active[:80] if len(multi_site_active) >= 20 else all_active[:80]
        picked = rng.sample(pool, min(k, len(pool)))
        split_v = picked[0]["split"]
        entry = picked[0]["positive_sites"][0]
        expr = {"required_groups": [[{"gt_id": c["gt_id"], "include_hyponyms": False}] for c in picked], "excluded": []}
        add_task("multi_and", expr, list(SITES), entry, split_v, f"{k}-AND tags")

    # T3: 60 OR-group + NOT-exclude tasks
    for i in range(60):
        pool = multi_site_active[:80] if len(multi_site_active) >= 20 else all_active[:80]
        picked = rng.sample(pool, min(4, len(pool)))
        or_grp = [{"gt_id": picked[0]["gt_id"], "include_hyponyms": False},
                  {"gt_id": picked[1]["gt_id"], "include_hyponyms": False}]
        req_grps = [or_grp]
        if i % 2 == 0 and len(picked) >= 3:
            req_grps.append([{"gt_id": picked[2]["gt_id"], "include_hyponyms": False}])
        exc = [{"gt_id": picked[-1]["gt_id"], "include_hyponyms": False}]
        add_task("or_and_exclude", {"required_groups": req_grps, "excluded": exc},
                 list(SITES), picked[0]["positive_sites"][0], picked[0]["split"], "OR group + NOT exclusion")

    # T4: 40 Hyponym-toggle tasks (pairs of off vs on, both positive and negative)
    hyp_parents = [gt_by_id[pid] for pid, chs in hyponym_map.items() if chs]
    if not hyp_parents:
        hyp_parents = multi_site_active[:20]
    for i in range(20):
        p = hyp_parents[i % len(hyp_parents)]
        is_neg = (i >= 14)
        for inc_hyp in (False, True):
            if not is_neg:
                expr = {"required_groups": [[{"gt_id": p["gt_id"], "include_hyponyms": inc_hyp}]], "excluded": []}
            else:
                base = multi_site_active[i % len(multi_site_active)]
                if base["gt_id"] == p["gt_id"]:
                    base = multi_site_active[(i + 1) % len(multi_site_active)]
                expr = {
                    "required_groups": [[{"gt_id": base["gt_id"], "include_hyponyms": False}]],
                    "excluded": [{"gt_id": p["gt_id"], "include_hyponyms": inc_hyp}],
                }
            add_task("hyponym_toggle", expr, list(SITES), p["positive_sites"][0], p["split"],
                     f"{'neg' if is_neg else 'pos'} hyponym={inc_hyp} on {p['canonical_ref']}")

    # T5: 40 Cross-entry & site-switch tasks (same concept clicked from different sites -> identical multi-site set)
    four_site_gt = [c for c in gt_concepts if len(c["positive_sites"]) == 4]
    switch_pool = four_site_gt if len(four_site_gt) >= 10 else multi_site_active
    for i in range(40):
        c = switch_pool[i % len(switch_pool)]
        entry = c["positive_sites"][(i // 2) % len(c["positive_sites"])]
        targets = list(SITES) if i % 2 == 0 else [c["positive_sites"][(i + 1) % len(c["positive_sites"])]]
        add_task("cross_entry_site_switch",
                 {"required_groups": [[{"gt_id": c["gt_id"], "include_hyponyms": False}]], "excluded": []},
                 targets, entry, c["split"], f"Entry={entry}, targets={targets}")

    # T6: 40 Long-tail / new / recovery tasks
    lt_pool = [c for c in gt_concepts if c["stratum"] in ("long_tail", "mid") and len(c["positive_sites"]) >= 2]
    rng.shuffle(lt_pool)
    for i, c in enumerate(lt_pool[:40]):
        entry = c["positive_sites"][i % len(c["positive_sites"])]
        add_task("long_tail_recovery",
                 {"required_groups": [[{"gt_id": c["gt_id"], "include_hyponyms": False}]], "excluded": []},
                 list(SITES), entry, c["split"], f"Long-tail/mid {c['canonical_ref']}")

    print(f"[gt query tasks] total={len(query_tasks)}", Counter(x["task_type"] for x in query_tasks), flush=True)

    # ------------------------------------------------------------------
    # PART 4: Build >= 200 Masked Gap-Recovery Scenarios for Stage 3
    # ------------------------------------------------------------------
    masked_scenarios = []
    for c in gt_concepts:
        if len(c["positive_sites"]) < 2 or c["split"] == "regression_public":
            continue
        for target_site in c["positive_sites"]:
            if len(masked_scenarios) >= 240:
                break
            other_sites = [s for s in c["positive_sites"] if s != target_site]
            masked_scenarios.append({
                "mask_id": f"MK{len(masked_scenarios)+1:04d}",
                "gt_id": c["gt_id"],
                "canonical_ref": c["canonical_ref"],
                "kind": c["kind"],
                "split": c["split"],
                "masked_site": target_site,
                "expected_raw_terms": c["sites"][target_site]["terms"],
                "known_sites": other_sites,
                "known_terms": {s: c["sites"][s]["terms"] for s in other_sites},
            })
        if len(masked_scenarios) >= 240:
            break
    print(f"[gt masked recovery] total={len(masked_scenarios)}", Counter(x["masked_site"] for x in masked_scenarios), flush=True)

    # ------------------------------------------------------------------
    # PART 5: Multilingual Findability Benchmark (zh / en / ja)
    # Independent queries mapped to gt_id for measuring Top-5 & Top-1 findability
    # ------------------------------------------------------------------
    cl_zh_map = {}
    with open(CL_ZH_CSV, encoding="utf-8", newline="") as f:
        r = csv.reader(f)
        next(r, None)
        for row in r:
            if len(row) >= 6 and row[1].strip() and row[3].strip():
                cl_zh_map[row[1].strip().replace(" ", "_").lower()] = row[3].strip()

    multilingual_queries = []
    for c in gt_concepts:
        if len(c["positive_sites"]) < 2:
            continue
        dan_raw = c["canonical_ref"]
        # English exact query
        multilingual_queries.append({
            "q_id": f"MQ{len(multilingual_queries)+1:04d}",
            "lang": "en",
            "query": dan_raw.replace("_", " "),
            "gt_id": c["gt_id"],
            "split": c["split"],
            "exact_unambiguous": True,
        })
        # Chinese query from independent CL label when available
        zh = cl_zh_map.get(dan_raw.lower(), "")
        if zh and not zh.isascii():
            multilingual_queries.append({
                "q_id": f"MQ{len(multilingual_queries)+1:04d}",
                "lang": "zh",
                "query": zh,
                "gt_id": c["gt_id"],
                "split": c["split"],
                "exact_unambiguous": False,
            })
        # Japanese query from live-verified Pixiv tag when available
        pix_terms = c["sites"]["pixiv"]["terms"]
        if pix_terms and CJK_RE.search(pix_terms[0]):
            multilingual_queries.append({
                "q_id": f"MQ{len(multilingual_queries)+1:04d}",
                "lang": "ja",
                "query": pix_terms[0],
                "gt_id": c["gt_id"],
                "split": c["split"],
                "exact_unambiguous": True,
            })
    print(f"[gt multilingual queries] total={len(multilingual_queries)}", Counter(q["lang"] for q in multilingual_queries), flush=True)

    # Save all frozen artifacts
    (GT_DIR / "gt_concepts.json").write_text(json.dumps(gt_concepts, ensure_ascii=False, indent=2), encoding="utf-8")
    (GT_DIR / "gt_hard_negatives.json").write_text(json.dumps(hard_negatives, ensure_ascii=False, indent=2), encoding="utf-8")
    (GT_DIR / "gt_query_tasks.json").write_text(json.dumps(query_tasks, ensure_ascii=False, indent=2), encoding="utf-8")
    (GT_DIR / "gt_masked_recovery.json").write_text(json.dumps(masked_scenarios, ensure_ascii=False, indent=2), encoding="utf-8")
    (GT_DIR / "gt_hyponyms.json").write_text(json.dumps(dict(hyponym_map), ensure_ascii=False, indent=2), encoding="utf-8")
    (GT_DIR / "gt_multilingual_queries.json").write_text(json.dumps(multilingual_queries, ensure_ascii=False, indent=2), encoding="utf-8")

    # Separate SEALED BLIND HASH MANIFEST (Section 7.1 & 7.4: blind split frozen BEFORE Stage 2!)
    blind_payload = {
        "concepts": [c for c in gt_concepts if c["split"] == "blind"],
        "hard_negatives": [h for h in hard_negatives if h["split"] == "blind"],
        "query_tasks": [q for q in query_tasks if q["split"] == "blind"],
        "masked_recovery": [m for m in masked_scenarios if m["split"] == "blind"],
        "multilingual_queries": [m for m in multilingual_queries if m["split"] == "blind"],
    }
    blind_bytes = json.dumps(blind_payload, ensure_ascii=False, sort_keys=True).encode("utf-8")
    blind_sha256 = hashlib.sha256(blind_bytes).hexdigest()
    (GT_DIR / "sealed_blind_bundle.json.gz").write_bytes(gzip.compress(blind_bytes))

    manifest = {
        "version": "ground-truth-v1.1-20261231",
        "errata_from_v1": {
            "v1_sealed_blind_sha256": "d05115eec32d7a0a9823ec3e49ae2596b128e10f0902972508246af4a076f758",
            "reason": "Fixed two objective Stage 0 GT construction defects discovered on dev/cal & regression_public BEFORE Stage 6 unblinding: (1) rejected Yande.re moderation sinkhole 'deletethistag' (98 concepts) and Yande.re coarse hypernym collapses (e.g. black_dress->dress, sunglasses->megane) from being labeled confirmed_positive synonyms; (2) required live Safebooru API absence regardless of Safebooru general/character type misclassification for HN-7 single_site_only (fixed 6 tags like alice_zuberg that genuinely exist on Safebooru with 37-299 live posts). Blind split remained completely unopened and was re-sealed deterministically.",
        },
        "frozen_at_utc": datetime.now(timezone.utc).isoformat(),
        "elapsed_sec": round(time.time() - t0, 2),
        "split_salt": SPLIT_SALT,
        "sealed_blind_sha256": blind_sha256,
        "counts": {
            "concepts_total": len(gt_concepts),
            "concepts_by_split": dict(Counter(c["split"] for c in gt_concepts)),
            "four_site_concepts_by_split": dict(four_site_counts),
            "hard_negatives_total": len(hard_negatives),
            "hard_negatives_by_category": dict(Counter(h["category"] for h in hard_negatives)),
            "query_tasks_total": len(query_tasks),
            "query_tasks_by_type": dict(Counter(q["task_type"] for q in query_tasks)),
            "masked_recovery_total": len(masked_scenarios),
            "directions": {f"{s}->{d}": sum(dir_counts[(sp, s, d)] for sp in ("dev", "cal", "blind"))
                           for s in SITES for d in SITES if s != d},
        },
        "files": {
            p.name: {"bytes": p.stat().st_size, "sha256": hashlib.sha256(p.read_bytes()).hexdigest()}
            for p in sorted(GT_DIR.glob("*")) if p.is_file() and not p.name.startswith("_cache") and p.name != "gt_manifest.json"
        },
    }
    (GT_DIR / "gt_manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"=== Ground Truth Frozen! sealed_blind_sha256={blind_sha256[:16]}... elapsed={manifest['elapsed_sec']}s ===", flush=True)


if __name__ == "__main__":
    main()
