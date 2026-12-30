#!/usr/bin/env python3
"""
Stage 1 Resumable 4-Site Evidence Acquisition & Warehouse Builder.

Builds an auditable SQLite Evidence Warehouse containing ONLY verified site usage evidence
(never unverified third-party dictionary rows):
  - Danbooru: proof-799b + live /tags.json (count & date strata), /tag_aliases.json (active),
              /tag_implications.json (active parent->child hierarchy), /wiki_pages.json (other_names)
  - Yande.re: yandere-all.json (full active dump) + yande-summary.json (all official aliases)
              + live /tag.json?order=date delta + verified-site-aliases.jsonl
  - Safebooru: proof-799b + live DAPI s=tag (count & date strata) + targeted exact verification
               for high-frequency Danbooru/Yande.re candidates
  - Pixiv: proof-799b + live rankings + live s_mode=s_tag_full exact verification of top cross-site
           Japanese candidates (from Danbooru Wiki other_names, wangjue520, ffdkj-Pixiv frequency clues),
           passively harvesting verified tags + official tagTranslation + co-occurrence from every real work!

STRICT ANTI-LEAKAGE: Never reads eval-corpus or ground-truth-v1 files.
"""

import argparse
import concurrent.futures
import csv
import hashlib
import http.client
import json
import re
import socket
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

socket.setdefaulttimeout(12)

COMM_DIR = Path(r"D:\Ai\imTage\imTage-docs\20261230-online-tags\community-20261230")
PROOF_DIR = Path(r"D:\Ai\imTage\imTage-docs\20261230-online-tags\proof-799b-20261230")
BUILD_DIR = Path(r"D:\Ai\imTage\imTage-temp\20261231-unified-tags\build")
WAREHOUSE_DB = BUILD_DIR / "evidence_warehouse.sqlite3"

UA_BOORU = "imTage/2.1.1 (Windows; desktop gallery; tag-warehouse)"
UA_WEB = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

CJK_RE = re.compile(r"[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]")
KANA_RE = re.compile(r"[\u3040-\u30ff]")


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def norm_key(s: str) -> str:
    return re.sub(r"\s+", " ", s.strip().replace("_", " ")).lower()


def fetch_bytes(url: str, headers: dict, retries: int = 3, timeout: int = 10) -> bytes:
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
            time.sleep(0.7 * (attempt + 1))
    raise last_err


def fetch_json(url: str, headers: dict, retries: int = 3):
    raw = fetch_bytes(url, headers, retries=retries)
    if not raw.strip():
        return []
    return json.loads(raw.decode("utf-8", errors="replace"))


SCHEMA_SQL = """
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS sources (
    source_id TEXT PRIMARY KEY,
    site TEXT NOT NULL,
    source_family TEXT NOT NULL,
    license TEXT NOT NULL,
    shippable INTEGER NOT NULL DEFAULT 1,
    location TEXT NOT NULL,
    sha256 TEXT,
    fetched_at TEXT NOT NULL,
    checkpoint_json TEXT
);

CREATE TABLE IF NOT EXISTS site_tags (
    site TEXT NOT NULL,
    raw_tag TEXT NOT NULL,
    site_tag_id TEXT NOT NULL DEFAULT '',
    norm_key TEXT NOT NULL,
    site_category TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'unknown',
    post_count INTEGER NOT NULL DEFAULT 0,
    ambiguous INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    evidence_type TEXT NOT NULL,
    evidence_ref TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'public',
    verified_at TEXT NOT NULL,
    source_id TEXT NOT NULL,
    PRIMARY KEY (site, raw_tag)
);
CREATE INDEX IF NOT EXISTS idx_site_tags_norm ON site_tags(site, norm_key);
CREATE INDEX IF NOT EXISTS idx_site_tags_kind ON site_tags(site, kind);
CREATE INDEX IF NOT EXISTS idx_site_tags_count ON site_tags(site, post_count DESC);

CREATE TABLE IF NOT EXISTS site_tag_collisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    site TEXT NOT NULL,
    raw_tag TEXT NOT NULL,
    existing_tag_id TEXT,
    incoming_tag_id TEXT,
    existing_kind TEXT,
    incoming_kind TEXT,
    source_id TEXT,
    detected_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS site_aliases (
    site TEXT NOT NULL,
    alias_raw TEXT NOT NULL,
    target_raw TEXT NOT NULL,
    site_alias_id TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    source_id TEXT NOT NULL,
    verified_at TEXT NOT NULL,
    PRIMARY KEY (site, alias_raw, target_raw)
);
CREATE INDEX IF NOT EXISTS idx_site_aliases_target ON site_aliases(site, target_raw);

CREATE TABLE IF NOT EXISTS site_implications (
    site TEXT NOT NULL,
    child_raw TEXT NOT NULL,
    parent_raw TEXT NOT NULL,
    site_impl_id TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    source_id TEXT NOT NULL,
    verified_at TEXT NOT NULL,
    PRIMARY KEY (site, child_raw, parent_raw)
);
CREATE INDEX IF NOT EXISTS idx_site_impl_parent ON site_implications(site, parent_raw);

CREATE TABLE IF NOT EXISTS danbooru_wiki_other_names (
    title TEXT NOT NULL,
    other_name TEXT NOT NULL,
    source_id TEXT NOT NULL,
    PRIMARY KEY (title, other_name)
);
CREATE INDEX IF NOT EXISTS idx_wiki_other ON danbooru_wiki_other_names(other_name);

CREATE TABLE IF NOT EXISTS pixiv_tag_translations (
    raw_tag TEXT PRIMARY KEY,
    en_name TEXT NOT NULL DEFAULT '',
    zh_name TEXT NOT NULL DEFAULT '',
    romaji TEXT NOT NULL DEFAULT '',
    source_id TEXT NOT NULL,
    verified_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pixiv_checked_candidates (
    raw_tag TEXT PRIMARY KEY,
    found INTEGER NOT NULL,
    total_works INTEGER NOT NULL DEFAULT 0,
    sample_illust TEXT NOT NULL DEFAULT '',
    checked_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pixiv_cooccurrence (
    tag_a TEXT NOT NULL,
    tag_b TEXT NOT NULL,
    co_count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (tag_a, tag_b)
);

CREATE TABLE IF NOT EXISTS checkpoints (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
"""


def init_db(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(db_path))
    con.executescript(SCHEMA_SQL)
    return con


def register_source(con: sqlite3.Connection, source_id: str, site: str, family: str,
                    license_str: str, shippable: int, location: str, sha256: str = ""):
    con.execute(
        "INSERT OR REPLACE INTO sources (source_id, site, source_family, license, shippable, location, sha256, fetched_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (source_id, site, family, license_str, shippable, location, sha256, utc_now()),
    )


def get_checkpoint(con: sqlite3.Connection, key: str, default: str = "") -> str:
    row = con.execute("SELECT value FROM checkpoints WHERE key = ?", (key,)).fetchone()
    return row[0] if row else default


def set_checkpoint(con: sqlite3.Connection, key: str, value: str):
    con.execute(
        "INSERT OR REPLACE INTO checkpoints (key, value, updated_at) VALUES (?, ?, ?)",
        (key, value, utc_now()),
    )


def upsert_site_tags(con: sqlite3.Connection, rows: list[tuple]):
    """
    rows: (site, raw_tag, site_tag_id, norm_key, site_category, kind, post_count, ambiguous,
           status, evidence_type, evidence_ref, visibility, verified_at, source_id)
    Preserves highest verified post_count and known non-unknown kind/site_tag_id while logging ID/kind collisions.
    """
    if not rows:
        return
    con.executemany(
        """
        INSERT INTO site_tags (
            site, raw_tag, site_tag_id, norm_key, site_category, kind, post_count, ambiguous,
            status, evidence_type, evidence_ref, visibility, verified_at, source_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(site, raw_tag) DO UPDATE SET
            site_tag_id = CASE WHEN excluded.site_tag_id != '' THEN excluded.site_tag_id ELSE site_tags.site_tag_id END,
            site_category = CASE WHEN excluded.site_category != '' THEN excluded.site_category ELSE site_tags.site_category END,
            kind = CASE WHEN excluded.kind != 'unknown' THEN excluded.kind ELSE site_tags.kind END,
            post_count = MAX(site_tags.post_count, excluded.post_count),
            ambiguous = MAX(site_tags.ambiguous, excluded.ambiguous),
            status = excluded.status,
            evidence_type = CASE WHEN excluded.post_count >= site_tags.post_count THEN excluded.evidence_type ELSE site_tags.evidence_type END,
            evidence_ref = CASE WHEN excluded.post_count >= site_tags.post_count THEN excluded.evidence_ref ELSE site_tags.evidence_ref END,
            verified_at = excluded.verified_at
        """,
        rows,
    )


def ingest_local_verified_archives(con: sqlite3.Connection):
    """Ingest all pre-verified official site archives already on disk (Yande.re dump/summary + proof-799b + verified aliases)."""
    if get_checkpoint(con, "local_archives_done") == "1":
        print("[stage1] local verified archives already ingested", flush=True)
        return
    now = utc_now()

    # 1. Yande.re full active tag dump + official summary aliases
    yall_path = COMM_DIR / "evidence" / "yandere-all.json"
    ysum_path = COMM_DIR / "evidence" / "yande-summary.json"
    yall_sha = hashlib.sha256(yall_path.read_bytes()).hexdigest()
    ysum_sha = hashlib.sha256(ysum_path.read_bytes()).hexdigest()
    register_source(con, "yandere_all_20261230", "yandere", "yandere_official", "site_public_api", 1, str(yall_path), yall_sha)
    register_source(con, "yandere_summary_20261230", "yandere", "yandere_official", "site_public_api", 1, str(ysum_path), ysum_sha)

    y_kind_tbl = {0: "general", 1: "artist", 3: "copyright", 4: "character", 5: "circle", 6: "meta"}
    y_rows = []
    for r in json.loads(yall_path.read_text(encoding="utf-8")):
        raw = (r.get("name") or "").strip()
        cnt = int(r.get("count") or 0)
        if not raw or cnt <= 0:
            continue
        t = int(r.get("type", 0))
        y_rows.append((
            "yandere", raw, str(r.get("id", "")), norm_key(raw), str(t),
            y_kind_tbl.get(t, "general"), cnt, 1 if r.get("ambiguous") else 0,
            "active", "site_tag_dump", f"yandere:tag:{r.get('id','')}", "public", now, "yandere_all_20261230"
        ))
    upsert_site_tags(con, y_rows)
    print(f"[stage1] ingested yandere-all: {len(y_rows)} active tags", flush=True)

    # Parse yande-summary.json official aliases
    ysum = json.loads(ysum_path.read_text(encoding="utf-8"))
    y_aliases = []
    for entry in ysum.get("data", "").split(" "):
        if not entry:
            continue
        parts = [p for p in entry.split("`") if p != ""]
        if len(parts) >= 3:
            canon = parts[1]
            for al in parts[2:]:
                if al and al != canon:
                    y_aliases.append(("yandere", al, canon, "", "active", "yandere_summary_20261230", now))
    con.executemany(
        "INSERT OR IGNORE INTO site_aliases (site, alias_raw, target_raw, site_alias_id, status, source_id, verified_at) VALUES (?,?,?,?,?,?,?)",
        y_aliases,
    )
    print(f"[stage1] ingested yande-summary: {len(y_aliases)} official aliases", flush=True)

    # 2. proof-799b-20261230 verified site batches (danbooru, safebooru, pixiv)
    b_kind_tbl = {"0": "general", "1": "artist", "3": "copyright", "4": "character", "5": "meta"}
    for site in ("danbooru", "safebooru", "pixiv"):
        sid = f"proof_799b_{site}_20261230"
        register_source(con, sid, site, f"{site}_official", "site_public_api", 1, str(PROOF_DIR / f"{site}-*.json"))
        batch_rows = []
        for p in sorted(PROOF_DIR.glob(f"{site}-*.json")):
            d = json.loads(p.read_text(encoding="utf-8"))
            at = d.get("at") or now
            for r in d.get("rows", []):
                if not isinstance(r, list) or not r or not str(r[0]).strip():
                    continue
                raw = str(r[0]).strip()
                tag_id = str(r[1]) if len(r) > 1 and r[1] else ""
                cat_raw = str(r[2]) if len(r) > 2 and r[2] != "" else ""
                ev_t = str(r[3]) if len(r) > 3 else "positive"
                ev_ref = str(r[4]) if len(r) > 4 else tag_id
                kind = b_kind_tbl.get(cat_raw, "unknown") if site != "pixiv" else "unknown"
                ev_type = "pixiv_post_tag" if site == "pixiv" else "site_tag_api"
                batch_rows.append((
                    site, raw, tag_id, norm_key(raw), cat_raw, kind, 1, 0,
                    "active", ev_type, f"{site}:{ev_t}:{ev_ref}", "public", at, sid
                ))
        upsert_site_tags(con, batch_rows)
        print(f"[stage1] ingested proof-799b {site}: {len(batch_rows)} records", flush=True)

    # 3. verified-site-aliases.jsonl (Danbooru & Yande.re official aliases)
    va_path = COMM_DIR / "evidence" / "verified-site-aliases.jsonl"
    register_source(con, "verified_site_aliases_20261230", "multi", "site_official", "site_public_api", 1, str(va_path))
    va_rows = []
    for line in va_path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        obj = json.loads(line)
        s = obj.get("site", "")
        al = (obj.get("alias") or "").strip()
        tgt = (obj.get("target") or "").strip()
        if s and al and tgt and al != tgt:
            va_rows.append((s, al, tgt, str(obj.get("alias_id", "")), "active", "verified_site_aliases_20261230", now))
    con.executemany(
        "INSERT OR IGNORE INTO site_aliases (site, alias_raw, target_raw, site_alias_id, status, source_id, verified_at) VALUES (?,?,?,?,?,?,?)",
        va_rows,
    )
    print(f"[stage1] ingested verified-site-aliases: {len(va_rows)} aliases", flush=True)

    set_checkpoint(con, "local_archives_done", "1")
    con.commit()


def acquire_danbooru_live(con: sqlite3.Connection, max_tag_pages: int = 110, max_alias_pages: int = 45,
                          max_impl_pages: int = 45, max_wiki_pages: int = 25):
    """Acquire verified Danbooru tags (top ~110k + newest), active aliases, active implications, and wiki other_names."""
    hdr = {"User-Agent": UA_BOORU}
    kind_tbl = {0: "general", 1: "artist", 3: "copyright", 4: "character", 5: "meta"}
    sid_tags = "danbooru_live_tags_20261231"
    sid_alias = "danbooru_live_aliases_20261231"
    sid_impl = "danbooru_live_implications_20261231"
    sid_wiki = "danbooru_live_wiki_20261231"
    register_source(con, sid_tags, "danbooru", "danbooru_official", "site_public_api", 1, "https://danbooru.donmai.us/tags.json")
    register_source(con, sid_alias, "danbooru", "danbooru_official", "site_public_api", 1, "https://danbooru.donmai.us/tag_aliases.json")
    register_source(con, sid_impl, "danbooru", "danbooru_official", "site_public_api", 1, "https://danbooru.donmai.us/tag_implications.json")
    register_source(con, sid_wiki, "danbooru", "danbooru_official", "site_public_api", 1, "https://danbooru.donmai.us/wiki_pages.json")

    # 1. Danbooru top tags by count (limit=1000/page)
    start_p = int(get_checkpoint(con, "dan_tags_count_page", "0")) + 1
    if start_p <= max_tag_pages:
        print(f"[stage1 danbooru] fetching tags pages {start_p}..{max_tag_pages} (limit=1000)", flush=True)
        for p in range(start_p, max_tag_pages + 1):
            url = f"https://danbooru.donmai.us/tags.json?search[order]=count&search[hide_empty]=yes&limit=1000&page={p}"
            try:
                rows = fetch_json(url, hdr)
            except Exception as e:
                print(f"[stage1 danbooru] tags p={p} err: {e}", flush=True)
                time.sleep(1.5)
                continue
            if not rows:
                set_checkpoint(con, "dan_tags_count_page", str(max_tag_pages))
                break
            now = utc_now()
            batch = []
            for r in rows:
                raw = (r.get("name") or "").strip()
                cnt = int(r.get("post_count") or 0)
                if not raw or cnt <= 0:
                    continue
                cat = int(r.get("category", 0))
                batch.append((
                    "danbooru", raw, str(r["id"]), norm_key(raw), str(cat),
                    kind_tbl.get(cat, "general"), cnt, 0,
                    "active", "site_tag_api", f"danbooru:tag:{r['id']}", "public", now, sid_tags
                ))
            upsert_site_tags(con, batch)
            set_checkpoint(con, "dan_tags_count_page", str(p))
            if p % 15 == 0:
                con.commit()
                print(f"  [stage1 danbooru] tags p={p}/{max_tag_pages}, batch={len(batch)}", flush=True)
            time.sleep(0.22)
        con.commit()

    # 1b. Danbooru newest tags by date (pages 1..25)
    if get_checkpoint(con, "dan_tags_date_pages", "0") != "25":
        for p in range(1, 26):
            url = f"https://danbooru.donmai.us/tags.json?search[order]=date&search[hide_empty]=yes&limit=1000&page={p}"
            try:
                rows = fetch_json(url, hdr)
                now = utc_now()
                batch = []
                for r in rows:
                    raw = (r.get("name") or "").strip()
                    cnt = int(r.get("post_count") or 0)
                    if raw and cnt > 0:
                        cat = int(r.get("category", 0))
                        batch.append((
                            "danbooru", raw, str(r["id"]), norm_key(raw), str(cat),
                            kind_tbl.get(cat, "general"), cnt, 0,
                            "active", "site_tag_api", f"danbooru:tag:{r['id']}", "public", now, sid_tags
                        ))
                upsert_site_tags(con, batch)
            except Exception as e:
                print(f"[stage1 danbooru date] p={p} err: {e}", flush=True)
            time.sleep(0.22)
        set_checkpoint(con, "dan_tags_date_pages", "25")
        con.commit()

    # 2. Danbooru active official tag aliases (crucial for Yande.re/Safebooru cross-spelling bridge!)
    start_a = int(get_checkpoint(con, "dan_aliases_page", "0")) + 1
    if start_a <= max_alias_pages:
        print(f"[stage1 danbooru] fetching active aliases pages {start_a}..{max_alias_pages}", flush=True)
        for p in range(start_a, max_alias_pages + 1):
            url = f"https://danbooru.donmai.us/tag_aliases.json?search[status]=active&search[order]=tag_count&limit=1000&page={p}"
            try:
                rows = fetch_json(url, hdr)
            except Exception as e:
                print(f"[stage1 danbooru alias] p={p} err: {e}", flush=True)
                time.sleep(1.5)
                continue
            if not rows:
                set_checkpoint(con, "dan_aliases_page", str(max_alias_pages))
                break
            now = utc_now()
            batch = []
            for r in rows:
                ant = (r.get("antecedent_name") or "").strip()
                cons = (r.get("consequent_name") or "").strip()
                if ant and cons and ant != cons:
                    batch.append(("danbooru", ant, cons, str(r.get("id", "")), "active", sid_alias, now))
            con.executemany(
                "INSERT OR IGNORE INTO site_aliases (site, alias_raw, target_raw, site_alias_id, status, source_id, verified_at) VALUES (?,?,?,?,?,?,?)",
                batch,
            )
            set_checkpoint(con, "dan_aliases_page", str(p))
            if p % 15 == 0:
                con.commit()
                print(f"  [stage1 danbooru] aliases p={p}/{max_alias_pages}", flush=True)
            time.sleep(0.22)
        con.commit()

    # 3. Danbooru active official tag implications (true parent-child hierarchy + merge blocker!)
    start_i = int(get_checkpoint(con, "dan_impl_page", "0")) + 1
    if start_i <= max_impl_pages:
        print(f"[stage1 danbooru] fetching active implications pages {start_i}..{max_impl_pages}", flush=True)
        for p in range(start_i, max_impl_pages + 1):
            url = f"https://danbooru.donmai.us/tag_implications.json?search[status]=active&limit=1000&page={p}"
            try:
                rows = fetch_json(url, hdr)
            except Exception as e:
                print(f"[stage1 danbooru impl] p={p} err: {e}", flush=True)
                time.sleep(1.5)
                continue
            if not rows:
                set_checkpoint(con, "dan_impl_page", str(max_impl_pages))
                break
            now = utc_now()
            batch = []
            for r in rows:
                ant = (r.get("antecedent_name") or "").strip()
                cons = (r.get("consequent_name") or "").strip()
                if ant and cons and ant != cons:
                    batch.append(("danbooru", ant, cons, str(r.get("id", "")), "active", sid_impl, now))
            con.executemany(
                "INSERT OR IGNORE INTO site_implications (site, child_raw, parent_raw, site_impl_id, status, source_id, verified_at) VALUES (?,?,?,?,?,?,?)",
                batch,
            )
            set_checkpoint(con, "dan_impl_page", str(p))
            if p % 15 == 0:
                con.commit()
                print(f"  [stage1 danbooru] implications p={p}/{max_impl_pages}", flush=True)
            time.sleep(0.22)
        con.commit()

    # 4. Danbooru Wiki pages with other_names (especially copyrights + top general/characters)
    start_w = int(get_checkpoint(con, "dan_wiki_page", "0")) + 1
    if start_w <= max_wiki_pages:
        print(f"[stage1 danbooru] fetching wiki other_names pages {start_w}..{max_wiki_pages}", flush=True)
        for p in range(start_w, max_wiki_pages + 1):
            url = f"https://danbooru.donmai.us/wiki_pages.json?search[other_names_present]=yes&search[is_deleted]=false&search[order]=post_count&limit=1000&page={p}"
            try:
                rows = fetch_json(url, hdr)
            except Exception as e:
                print(f"[stage1 danbooru wiki] p={p} err: {e}", flush=True)
                time.sleep(1.5)
                continue
            if not rows:
                set_checkpoint(con, "dan_wiki_page", str(max_wiki_pages))
                break
            batch = []
            for r in rows:
                title = (r.get("title") or "").strip()
                ons = r.get("other_names") or []
                if title and ons:
                    for on in ons:
                        on = str(on).strip()
                        if on:
                            batch.append((title, on, sid_wiki))
            con.executemany(
                "INSERT OR IGNORE INTO danbooru_wiki_other_names (title, other_name, source_id) VALUES (?,?,?)",
                batch,
            )
            set_checkpoint(con, "dan_wiki_page", str(p))
            if p % 10 == 0:
                con.commit()
                print(f"  [stage1 danbooru] wiki p={p}/{max_wiki_pages}, pairs={len(batch)}", flush=True)
            time.sleep(0.25)
        con.commit()


def acquire_yandere_delta(con: sqlite3.Connection):
    """Fetch newest Yande.re tags since yandere-all.json snapshot."""
    if get_checkpoint(con, "yandere_delta_done") == "1":
        return
    hdr = {"User-Agent": UA_BOORU, "Referer": "https://yande.re/"}
    kind_tbl = {0: "general", 1: "artist", 3: "copyright", 4: "character", 5: "circle", 6: "meta"}
    sid = "yandere_live_delta_20261231"
    register_source(con, sid, "yandere", "yandere_official", "site_public_api", 1, "https://yande.re/tag.json?order=date")
    total = 0
    for p in range(1, 11):
        url = f"https://yande.re/tag.json?order=date&limit=500&page={p}"
        try:
            rows = fetch_json(url, hdr)
            now = utc_now()
            batch = []
            for r in rows:
                raw = (r.get("name") or "").strip()
                cnt = int(r.get("count") or 0)
                if raw and cnt > 0:
                    t = int(r.get("type", 0))
                    batch.append((
                        "yandere", raw, str(r["id"]), norm_key(raw), str(t),
                        kind_tbl.get(t, "general"), cnt, 1 if r.get("ambiguous") else 0,
                        "active", "site_tag_api", f"yandere:tag:{r['id']}", "public", now, sid
                    ))
            upsert_site_tags(con, batch)
            total += len(batch)
        except Exception as e:
            print(f"[stage1 yandere delta] p={p} err: {e}", flush=True)
        time.sleep(0.25)
    set_checkpoint(con, "yandere_delta_done", "1")
    con.commit()
    print(f"[stage1 yandere] live delta: {total} active tags", flush=True)


def parse_safebooru_xml(raw_bytes: bytes) -> list[dict]:
    kind_tbl = {0: "general", 1: "artist", 3: "copyright", 4: "character", 5: "meta"}
    out = []
    try:
        root = ET.fromstring(raw_bytes)
        for el in root.findall("tag"):
            name = el.attrib.get("name", "").strip()
            cnt = int(el.attrib.get("count", "0") or 0)
            if not name or cnt <= 0:
                continue
            t = int(el.attrib.get("type", "0") or 0)
            out.append({
                "raw": name,
                "id": str(el.attrib.get("id", "")),
                "cat": str(t),
                "kind": kind_tbl.get(t, "general"),
                "count": cnt,
                "ambiguous": 1 if el.attrib.get("ambiguous", "false") == "true" else 0,
            })
    except Exception:
        pass
    return out


def acquire_safebooru_live(con: sqlite3.Connection, max_pages: int = 110):
    """Acquire verified Safebooru tags via live DAPI s=tag (count + date strata)."""
    hdr = {"User-Agent": UA_BOORU}
    sid = "safebooru_live_tags_20261231"
    register_source(con, sid, "safebooru", "safebooru_official", "site_public_api", 1, "https://safebooru.org/index.php?page=dapi&s=tag&q=index")

    start_pid = int(get_checkpoint(con, "safe_tags_pid", "-1")) + 1
    if start_pid < max_pages:
        print(f"[stage1 safebooru] fetching tags pid {start_pid}..{max_pages-1} (limit=1000)", flush=True)
        for pid in range(start_pid, max_pages):
            url = f"https://safebooru.org/index.php?page=dapi&s=tag&q=index&order=count&direction=desc&limit=1000&pid={pid}"
            try:
                raw = fetch_bytes(url, hdr)
                parsed = parse_safebooru_xml(raw)
            except Exception as e:
                print(f"[stage1 safebooru] pid={pid} err: {e}", flush=True)
                time.sleep(1.5)
                continue
            if not parsed:
                set_checkpoint(con, "safe_tags_pid", str(max_pages))
                break
            now = utc_now()
            batch = [
                ("safebooru", r["raw"], r["id"], norm_key(r["raw"]), r["cat"], r["kind"],
                 r["count"], r["ambiguous"], "active", "site_tag_api", f"safebooru:tag:{r['id']}", "public", now, sid)
                for r in parsed
            ]
            upsert_site_tags(con, batch)
            set_checkpoint(con, "safe_tags_pid", str(pid))
            if (pid + 1) % 15 == 0:
                con.commit()
                print(f"  [stage1 safebooru] pid={pid}/{max_pages}, batch={len(batch)}", flush=True)
            time.sleep(0.22)
        con.commit()

    # Also grab newest Safebooru tags (order=date, 15 pages = 15,000 newest active tags)
    if get_checkpoint(con, "safe_tags_date_pages", "0") != "15":
        for pid in range(0, 15):
            url = f"https://safebooru.org/index.php?page=dapi&s=tag&q=index&order=date&direction=desc&limit=1000&pid={pid}"
            try:
                parsed = parse_safebooru_xml(fetch_bytes(url, hdr))
                now = utc_now()
                batch = [
                    ("safebooru", r["raw"], r["id"], norm_key(r["raw"]), r["cat"], r["kind"],
                     r["count"], r["ambiguous"], "active", "site_tag_api", f"safebooru:tag:{r['id']}", "public", now, sid)
                    for r in parsed
                ]
                upsert_site_tags(con, batch)
            except Exception as e:
                print(f"[stage1 safebooru date] pid={pid} err: {e}", flush=True)
            time.sleep(0.22)
        set_checkpoint(con, "safe_tags_date_pages", "15")
        con.commit()

    # Targeted exact Safebooru check for high-post-count Danbooru tags (>=1500 posts) missing from Safebooru
    # (strictly selected by Danbooru post_count; NEVER reads eval-corpus or ground-truth!)
    if get_checkpoint(con, "safe_targeted_dan_1500", "0") != "1":
        missing_dan = [
            r[0] for r in con.execute(
                "SELECT d.raw_tag FROM site_tags d WHERE d.site='danbooru' AND d.status='active' AND d.post_count >= 1500 "
                "AND NOT EXISTS (SELECT 1 FROM site_tags s WHERE s.site='safebooru' AND s.raw_tag=d.raw_tag) "
                "ORDER BY d.post_count DESC LIMIT 1200"
            )
        ]
        print(f"[stage1 safebooru] targeted exact lookup for {len(missing_dan)} Danbooru>=1500 tags...", flush=True)
        def check_safe_one(tag: str):
            url = "https://safebooru.org/index.php?" + urllib.parse.urlencode({
                "page": "dapi", "s": "tag", "q": "index", "name": tag
            })
            try:
                parsed = parse_safebooru_xml(fetch_bytes(url, hdr, retries=2, timeout=10))
                for r in parsed:
                    if r["raw"] == tag:
                        return r
            except Exception:
                pass
            return None
        found_batch = []
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
            futs = [ex.submit(check_safe_one, t) for t in missing_dan]
            for fut in concurrent.futures.as_completed(futs):
                r = fut.result()
                if r:
                    now = utc_now()
                    found_batch.append((
                        "safebooru", r["raw"], r["id"], norm_key(r["raw"]), r["cat"], r["kind"],
                        r["count"], r["ambiguous"], "active", "site_tag_api", f"safebooru:tag:{r['id']}", "public", now, sid
                    ))
        upsert_site_tags(con, found_batch)
        set_checkpoint(con, "safe_targeted_dan_1500", "1")
        con.commit()
        print(f"[stage1 safebooru] targeted lookup verified {len(found_batch)} additional tags", flush=True)


def acquire_pixiv_live(con: sqlite3.Connection, max_exact_checks: int = 1600):
    """
    Build massive, 100% live-verified Pixiv tag evidence + official tagTranslations + co-occurrence:
      1. Harvest all public Pixiv ranking streams (daily/weekly/monthly/rookie/original/male/female).
      2. Rank cross-site Japanese tag candidates from Danbooru Wiki other_names (live + StoryAura-HF),
         wangjue520 Japanese aliases, and top ffdkj-Pixiv frequency clues.
      3. Run respectful concurrent s_mode=s_tag_full exact verification on top candidates:
         each call verifies the candidate itself AND harvests up to 60 real works' tags + official tagTranslation!
    """
    hdr = {
        "User-Agent": UA_WEB,
        "Referer": "https://www.pixiv.net/",
        "Accept": "application/json",
        "Accept-Language": "zh-CN,zh;q=0.9,ja;q=0.8",
    }
    sid = "pixiv_live_verified_20261231"
    register_source(con, sid, "pixiv", "pixiv_official", "site_public_api", 1, "https://www.pixiv.net/ajax/search/artworks")

    # 1. Public rankings harvest
    if get_checkpoint(con, "pixiv_rankings_done") != "1":
        print("[stage1 pixiv] harvesting public rankings...", flush=True)
        tag_proof = {}
        tag_freq = Counter()
        for mode in ("daily", "weekly", "monthly", "rookie", "original", "male", "female"):
            for p in range(1, 7):
                url = f"https://www.pixiv.net/ranking.php?mode={mode}&format=json&p={p}"
                try:
                    data = fetch_json(url, hdr, retries=2)
                    for r in data.get("contents", []):
                        wid = str(r.get("illust_id", ""))
                        for t in (r.get("tags") or []):
                            t = str(t).strip()
                            if t:
                                tag_freq[t] += 1
                                tag_proof.setdefault(t, wid)
                except Exception:
                    pass
                time.sleep(0.25)
        now = utc_now()
        batch = [
            ("pixiv", t, "", norm_key(t), "", "unknown", cnt, 0, "active",
             "pixiv_post_tag", f"pixiv:illust:{tag_proof[t]}", "public", now, sid)
            for t, cnt in tag_freq.items()
        ]
        upsert_site_tags(con, batch)
        set_checkpoint(con, "pixiv_rankings_done", "1")
        con.commit()
        print(f"[stage1 pixiv] rankings harvested {len(batch)} verified tags", flush=True)

    # 2. Build prioritized Japanese candidate queue from MIT/official clues (NEVER from eval-corpus!)
    # Priority order:
    #   (A) Danbooru wiki other_names (from live danbooru_wiki_other_names + StoryAura-HF) weighted by Danbooru post_count
    #   (B) wangjue520 Japanese aliases weighted by Danbooru post_count
    #   (C) Top ffdkj-Pixiv tags by post frequency
    # Note: rpc/cps.php skips R-18 and low-traffic tags (marking sample_illust='cps', found=0).
    # Allow s_tag_full exact search to check those! Only skip tags already checked by s_tag_full itself.
    already_checked_exact = {
        r[0] for r in con.execute(
            "SELECT raw_tag FROM pixiv_checked_candidates WHERE sample_illust != 'cps'"
        )
    }
    already_pixiv = {r[0] for r in con.execute("SELECT raw_tag FROM site_tags WHERE site='pixiv' AND status='active'")}
    dan_counts = dict(con.execute("SELECT raw_tag, post_count FROM site_tags WHERE site='danbooru'"))

    MEME_BAD_SUBSTRS = (
        "一本勝負", "イラコン", "イラスト部", "を貼る", "の日", "主義", "うごイラ", "MMD",
        "コレクション", "まとめ", "企画", "募集", "ランキング", "ましょう", "ので", "ください",
        "users入り", "して", "です", "ます",
    )
    def is_concise_jp(s: str) -> bool:
        s = s.strip()
        if not s or len(s) > 20 or " " in s or "," in s or "、" in s:
            return False
        if not CJK_RE.search(s):
            return False
        return not any(b in s for b in MEME_BAD_SUBSTRS)

    # Group clean JP other_names per Danbooru tag so EVERY Danbooru concept gets its top 1-2 clean JP candidates checked
    # BEFORE checking 10+ long variants of one popular tag!
    dan_wiki_cands = defaultdict(list)
    for title, on in con.execute("SELECT title, other_name FROM danbooru_wiki_other_names"):
        on = on.strip()
        if is_concise_jp(on):
            if on not in dan_wiki_cands[title]:
                dan_wiki_cands[title].append(on)
    # From StoryAura-HF general + character (MIT)
    for csv_path, col_t, col_on in [
        (COMM_DIR / "sources" / "StoryAura-HF" / "danbooru_dataset_general_260820.csv", "tag", "other_names"),
        (COMM_DIR / "sources" / "StoryAura-HF" / "danbooru_character_tags_corrected.csv", "character_tag", "other_names"),
    ]:
        if csv_path.exists():
            with open(csv_path, encoding="utf-8-sig", newline="") as f:
                for r in csv.DictReader(f):
                    t = (r.get(col_t) or "").strip()
                    if dan_counts.get(t, 0) < 20:
                        continue
                    for on in (r.get(col_on) or "").split(","):
                        on = on.strip()
                        if is_concise_jp(on) and on not in dan_wiki_cands[t]:
                            dan_wiki_cands[t].append(on)

    cand_score = Counter()
    for title, ons in dan_wiki_cands.items():
        pc = dan_counts.get(title, 0)
        has_verified_pix = any(o in already_pixiv for o in ons)
        # Massive boost for Danbooru concepts that currently have ZERO verified Pixiv tag!
        zero_pix_boost = 5_000_000 if not has_verified_pix else 0
        # Sort concise names first (shortest non-1-char first, then remaining)
        ons_sorted = sorted(ons, key=lambda x: (1 if len(x) == 1 else 0, len(x)))
        for idx, on in enumerate(ons_sorted[:3]):
            tier_bonus = 1_000_000 if idx == 0 else (200_000 if idx == 1 else 0)
            sc = zero_pix_boost + tier_bonus + pc
            if sc > cand_score[on]:
                cand_score[on] = sc
    # From ffdkj-Pixiv frequency clues (MIT)
    ff_db = COMM_DIR / "sources" / "ffdkj-Pixiv" / "tag.sqlite"
    if ff_db.exists():
        fcon = sqlite3.connect(str(ff_db))
        for name, posts in fcon.execute("SELECT name, posts FROM pixiv_tags WHERE posts >= 1000 ORDER BY posts DESC LIMIT 8000"):
            name = (name or "").strip()
            if name and len(name) <= 24 and " " not in name:
                if (posts or 0) > cand_score[name]:
                    cand_score[name] = posts or 0
        fcon.close()

    # Select unverified candidates NOT already verified on Pixiv and NOT already checked by s_tag_full!
    ordered = [t for t, _ in cand_score.most_common() if t not in already_checked_exact and t not in already_pixiv]
    to_check = ordered[:max_exact_checks]
    print(f"[stage1 pixiv] running polite s_tag_full verification on {len(to_check)} prioritized R-18/long-tail candidates (already_exact={len(already_checked_exact)}, already_pixiv={len(already_pixiv)})", flush=True)

    def verify_one(tag: str):
        q = urllib.parse.quote(tag)
        url = f"https://www.pixiv.net/ajax/search/artworks/{q}?word={q}&order=date_d&mode=all&p=1&s_mode=s_tag_full&type=all"
        try:
            data = fetch_json(url, hdr, retries=2)
            body = data.get("body") or {}
            im = body.get("illustManga") or {}
            total = int(im.get("total") or 0)
            rows = im.get("data") or []
            tt = body.get("tagTranslation") if isinstance(body.get("tagTranslation"), dict) else {}
            harvested_works = []
            sample_id = ""
            for r in rows:
                if not isinstance(r, dict) or r.get("isAdContainer"):
                    continue
                wid = str(r.get("id") or "")
                wtags = [str(x).strip() for x in (r.get("tags") or []) if str(x).strip()]
                if wid and wtags:
                    if not sample_id and tag in wtags:
                        sample_id = wid
                    harvested_works.append((wid, wtags))
            return tag, total, sample_id, harvested_works, tt, None
        except Exception as e:
            return tag, 0, "", [], {}, str(e)

    batch_tags = {}
    batch_tt = {}
    batch_checked = []
    cooc = Counter()
    done_cnt = 0
    err_cnt = 0

    if max_exact_checks <= 0:
        pix_total = con.execute("SELECT COUNT(*) FROM site_tags WHERE site='pixiv'").fetchone()[0]
        print(f"[stage1 pixiv] skipping additional checks (max_exact_checks=0), verified pixiv tags={pix_total}", flush=True)
        return

    consec_errs = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as ex:
        for i in range(0, len(to_check), 20):
            if consec_errs >= 8:
                print(f"  [stage1 pixiv] stopping early due to rate-limit ({consec_errs} consecutive errors)", flush=True)
                break
            chunk = to_check[i : i + 20]
            futs = [ex.submit(verify_one, t) for t in chunk]
            for fut in concurrent.futures.as_completed(futs):
                res = fut.result()
                tag, total, sample_id, works, tt, err = res
                done_cnt += 1
                now = utc_now()
                if err:
                    err_cnt += 1
                    consec_errs += 1
                    continue
                consec_errs = 0
                found = 1 if (total > 0 or sample_id) else 0
                batch_checked.append((tag, found, total, sample_id or "exact_0", now))
                if found:
                    prev = batch_tags.get(tag)
                    if prev is None or total > prev[0]:
                        batch_tags[tag] = (max(total, 1), f"pixiv:exact:{sample_id or total}", "pixiv_exact_search")
                for wid, wtags in works:
                    for wt in wtags:
                        if wt not in batch_tags:
                            batch_tags[wt] = (1, f"pixiv:illust:{wid}", "pixiv_post_tag")
                        else:
                            cnt, ref, et = batch_tags[wt]
                            if et == "pixiv_post_tag":
                                batch_tags[wt] = (cnt + 1, ref, et)
                    if tag in wtags:
                        for wt in wtags[:12]:
                            if wt != tag and len(wt) <= 28:
                                cooc[(tag, wt)] += 1
                for k, v in tt.items():
                    if isinstance(v, dict):
                        batch_tt[k] = (v.get("en") or "", v.get("zh") or "", v.get("romaji") or "")

                if done_cnt % 60 == 0:
                    upsert_site_tags(con, [
                        ("pixiv", t, "", norm_key(t), "", "unknown", cnt, 0, "active", et, ref, "public", now, sid)
                        for t, (cnt, ref, et) in batch_tags.items()
                    ])
                    con.executemany(
                        "INSERT OR REPLACE INTO pixiv_checked_candidates (raw_tag, found, total_works, sample_illust, checked_at) VALUES (?,?,?,?,?)",
                        batch_checked,
                    )
                    con.executemany(
                        "INSERT OR REPLACE INTO pixiv_tag_translations (raw_tag, en_name, zh_name, romaji, source_id, verified_at) VALUES (?,?,?,?,?,?)",
                        [(k, en, zh, rm, sid, now) for k, (en, zh, rm) in batch_tt.items()],
                    )
                    con.commit()
                    pix_total = con.execute("SELECT COUNT(*) FROM site_tags WHERE site='pixiv'").fetchone()[0]
                    print(f"  [stage1 pixiv] {done_cnt}/{len(to_check)} (errs={err_cnt}) -> total verified pixiv tags={pix_total}, tt={len(batch_tt)}", flush=True)
                    batch_tags.clear()
                    batch_checked.clear()
                time.sleep(0.22)

    # Final flush
    now = utc_now()
    if batch_tags:
        upsert_site_tags(con, [
            ("pixiv", t, "", norm_key(t), "", "unknown", cnt, 0, "active", et, ref, "public", now, sid)
            for t, (cnt, ref, et) in batch_tags.items()
        ])
    if batch_checked:
        con.executemany(
            "INSERT OR REPLACE INTO pixiv_checked_candidates (raw_tag, found, total_works, sample_illust, checked_at) VALUES (?,?,?,?,?)",
            batch_checked,
        )
    if batch_tt:
        con.executemany(
            "INSERT OR REPLACE INTO pixiv_tag_translations (raw_tag, en_name, zh_name, romaji, source_id, verified_at) VALUES (?,?,?,?,?,?)",
            [(k, en, zh, rm, sid, now) for k, (en, zh, rm) in batch_tt.items()],
        )
    # Persist top co-occurrence edges (count >= 3)
    cooc_rows = [(a, b, c) for (a, b), c in cooc.items() if c >= 3]
    con.executemany(
        "INSERT INTO pixiv_cooccurrence (tag_a, tag_b, co_count) VALUES (?,?,?) "
        "ON CONFLICT(tag_a, tag_b) DO UPDATE SET co_count = co_count + excluded.co_count",
        cooc_rows,
    )
    con.commit()
    pix_total = con.execute("SELECT COUNT(*) FROM site_tags WHERE site='pixiv'").fetchone()[0]
    print(f"[stage1 pixiv] DONE! total verified pixiv tags={pix_total}, cooc_edges={len(cooc_rows)}", flush=True)


def acquire_pixiv_cps(con: sqlite3.Connection, max_checks: int = 12000):
    """
    Verify prioritized Danbooru Wiki + MIT StoryAura-HF Japanese/CJK `other_names` via
    Pixiv's official `https://www.pixiv.net/rpc/cps.php` tag-index API (returns exact live
    `tag_name` + `access_count > 0`, ZERO hallucination, ~25 q/s via keep-alive!).
    Strictly driven by Stage 1 Danbooru post_count & official Wiki/MIT clues (NEVER reads eval-corpus or GT!).
    """
    sid = "pixiv_live_cps_20261231"
    register_source(con, sid, "pixiv", "pixiv_official", "site_public_api", 1, "https://www.pixiv.net/rpc/cps.php")

    already_pixiv = {r[0] for r in con.execute("SELECT raw_tag FROM site_tags WHERE site='pixiv' AND status='active'")}
    already_checked = {r[0] for r in con.execute("SELECT raw_tag FROM pixiv_checked_candidates")}
    dan_counts = dict(con.execute("SELECT raw_tag, post_count FROM site_tags WHERE site='danbooru' AND status='active'"))

    MEME_BAD = (
        "一本勝負", "イラコン", "イラスト部", "を貼る", "の日", "主義", "うごイラ", "MMD",
        "ましょう", "ので", "ください", "集合絵", "準備中", "選手権", "users入り", "企画",
        "募集", "ランキング", "まとめ", "!!", "！！",
    )
    def is_concise(s: str) -> bool:
        s = s.strip()
        if not s or len(s) > 22 or " " in s or "," in s or "、" in s:
            return False
        if not CJK_RE.search(s):
            return False
        return not any(b in s for b in MEME_BAD)

    # Collect concise CJK candidates per Danbooru concept from live Danbooru Wiki + MIT StoryAura-HF
    dan_cands = defaultdict(list)
    for title, on in con.execute("SELECT title, other_name FROM danbooru_wiki_other_names"):
        on = on.strip()
        if is_concise(on) and on not in dan_cands[title]:
            dan_cands[title].append(on)
    for csv_path, col_t, col_on in [
        (COMM_DIR / "sources" / "StoryAura-HF" / "danbooru_dataset_general_260820.csv", "tag", "other_names"),
        (COMM_DIR / "sources" / "StoryAura-HF" / "danbooru_character_tags_corrected.csv", "character_tag", "other_names"),
    ]:
        if csv_path.exists():
            with open(csv_path, encoding="utf-8-sig", newline="") as f:
                for r in csv.DictReader(f):
                    t = (r.get(col_t) or "").strip()
                    if dan_counts.get(t, 0) < 5:
                        continue
                    for on in (r.get(col_on) or "").split(","):
                        on = on.strip()
                        if is_concise(on) and on not in dan_cands[t]:
                            dan_cands[t].append(on)

    # Score: prioritize EVERY Danbooru concept lacking a verified Pixiv tag (top-3 concise CJK names per concept!),
    # ordered by Danbooru post_count DESC so high, mid, character, copyright & long-tail concepts are all covered!
    cand_score = Counter()
    for title, ons in dan_cands.items():
        pc = dan_counts.get(title, 0)
        if pc < 5:
            continue
        has_pix = any(o in already_pixiv for o in ons)
        # Concepts with 0 verified Pixiv tags get highest priority across all kinds!
        zero_boost = 10_000_000 if not has_pix else 0
        # Prioritize Japanese (kana-containing) names BEFORE pure-Chinese/1-char names!
        ons_sorted = sorted(ons, key=lambda x: (0 if KANA_RE.search(x) else 1, 1 if len(x) == 1 else 0, len(x)))
        for idx, on in enumerate(ons_sorted[:4]):
            tier = 2_000_000 if idx == 0 else (1_000_000 if idx == 1 else (300_000 if idx == 2 else 0))
            sc = zero_boost + tier + pc
            if sc > cand_score[on]:
                cand_score[on] = sc

    to_check = [t for t, _ in cand_score.most_common() if t not in already_pixiv and t not in already_checked][:max_checks]
    print(f"[stage1 pixiv_cps] verifying {len(to_check)} prioritized CJK wiki candidates via rpc/cps.php (already_pixiv={len(already_pixiv)})", flush=True)
    if not to_check:
        return

    hdr = {
        "User-Agent": UA_WEB,
        "Referer": "https://www.pixiv.net/",
        "Accept": "application/json",
        "Accept-Language": "zh-CN,zh;q=0.9,ja;q=0.8",
    }

    def run_chunk(chunk: list[str]):
        conn = http.client.HTTPSConnection("www.pixiv.net", timeout=10)
        found_tags = {}   # raw_tag -> access_count
        checked = []      # (raw_tag, found, access_count)
        errs = 0
        for kw in chunk:
            ok = False
            for attempt in range(2):
                try:
                    conn.request("GET", "/rpc/cps.php?keyword=" + urllib.parse.quote(kw) + "&lang=zh", headers=hdr)
                    resp = conn.getresponse()
                    body = resp.read()
                    if resp.status == 429:
                        time.sleep(1.5 * (attempt + 1))
                        continue
                    if resp.status != 200:
                        errs += 1
                        break
                    data = json.loads(body.decode("utf-8", errors="replace"))
                    cands = data.get("candidates") or []
                    exact_ac = 0
                    for c in cands:
                        tn = (c.get("tag_name") or "").strip()
                        ac = int(c.get("access_count") or 0)
                        if tn and ac > 0:
                            if ac > found_tags.get(tn, 0):
                                found_tags[tn] = ac
                            if tn == kw:
                                exact_ac = ac
                    checked.append((kw, 1 if exact_ac > 0 else 0, exact_ac))
                    ok = True
                    break
                except Exception:
                    try:
                        conn.close()
                    except Exception:
                        pass
                    conn = http.client.HTTPSConnection("www.pixiv.net", timeout=10)
                    time.sleep(0.3)
            if not ok:
                errs += 1
        try:
            conn.close()
        except Exception:
            pass
        return found_tags, checked, errs

    # Process in waves of 1,200 (6 keep-alive threads x 200) so progress is cleanly checkpointed every ~45s!
    wave_size = 1200
    t0 = time.time()
    total_done = 0
    total_exact = 0
    total_errs = 0
    for start in range(0, len(to_check), wave_size):
        wave = to_check[start : start + wave_size]
        sub_chunks = [wave[i::6] for i in range(6) if wave[i::6]]
        merged_tags = {}
        merged_checked = []
        wave_errs = 0
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
            for ftags, chkd, errs in ex.map(run_chunk, sub_chunks):
                wave_errs += errs
                merged_checked.extend(chkd)
                for tn, ac in ftags.items():
                    if ac > merged_tags.get(tn, 0):
                        merged_tags[tn] = ac
        now = utc_now()
        upsert_site_tags(con, [
            ("pixiv", tn, "", norm_key(tn), "", "unknown", max(1, ac // 1000), 0, "active",
             "site_tag_api", f"pixiv:cps:{ac}", "public", now, sid)
            for tn, ac in merged_tags.items()
        ])
        con.executemany(
            "INSERT OR REPLACE INTO pixiv_checked_candidates (raw_tag, found, total_works, sample_illust, checked_at) VALUES (?,?,?,?,?)",
            [(kw, fnd, ac, "cps", now) for kw, fnd, ac in merged_checked],
        )
        con.commit()
        total_done += len(wave)
        total_exact += sum(1 for _, fnd, _ in merged_checked if fnd)
        total_errs += wave_errs
        pix_total = con.execute("SELECT COUNT(*) FROM site_tags WHERE site='pixiv' AND status='active'").fetchone()[0]
        rate = total_done / max(0.1, time.time() - t0)
        print(f"  [stage1 pixiv_cps] {total_done}/{len(to_check)} ({rate:.1f} q/s, exact={total_exact}, errs={total_errs}) -> total verified pixiv tags={pix_total}", flush=True)
    print(f"[stage1 pixiv_cps] DONE! total_done={total_done}, exact_hits={total_exact}, errs={total_errs}", flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dan-pages", type=int, default=110)
    ap.add_argument("--dan-alias-pages", type=int, default=45)
    ap.add_argument("--dan-impl-pages", type=int, default=45)
    ap.add_argument("--dan-wiki-pages", type=int, default=25)
    ap.add_argument("--safe-pages", type=int, default=110)
    ap.add_argument("--pixiv-checks", type=int, default=1600)
    ap.add_argument("--cps-checks", type=int, default=12000)
    ap.add_argument("--only", type=str, default="all", choices=["all", "local", "danbooru", "yandere", "safebooru", "pixiv", "pixiv_cps"])
    args = ap.parse_args()

    t0 = time.time()
    con = init_db(WAREHOUSE_DB)
    print(f"=== Stage 1 Evidence Acquisition ({utc_now()}) -> {WAREHOUSE_DB} ===", flush=True)

    if args.only in ("all", "local"):
        ingest_local_verified_archives(con)
    if args.only in ("all", "danbooru"):
        acquire_danbooru_live(con, args.dan_pages, args.dan_alias_pages, args.dan_impl_pages, args.dan_wiki_pages)
    if args.only in ("all", "yandere"):
        acquire_yandere_delta(con)
    if args.only in ("all", "safebooru"):
        acquire_safebooru_live(con, args.safe_pages)
    if args.only in ("all", "pixiv"):
        acquire_pixiv_live(con, args.pixiv_checks)
    if args.only in ("all", "pixiv_cps"):
        acquire_pixiv_cps(con, args.cps_checks)

    # Print warehouse summary
    counts = dict(con.execute("SELECT site, COUNT(*) FROM site_tags WHERE status='active' GROUP BY site").fetchall())
    aliases = dict(con.execute("SELECT site, COUNT(*) FROM site_aliases WHERE status='active' GROUP BY site").fetchall())
    impls = con.execute("SELECT COUNT(*) FROM site_implications WHERE status='active'").fetchone()[0]
    wikis = con.execute("SELECT COUNT(*) FROM danbooru_wiki_other_names").fetchone()[0]
    pix_tt = con.execute("SELECT COUNT(*) FROM pixiv_tag_translations").fetchone()[0]
    summary = {
        "updated_at": utc_now(),
        "elapsed_sec": round(time.time() - t0, 2),
        "verified_site_tags": counts,
        "official_site_aliases": aliases,
        "official_implications": impls,
        "danbooru_wiki_other_names": wikis,
        "pixiv_official_translations": pix_tt,
    }
    (BUILD_DIR / "stage1_warehouse_summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    print("=== Stage 1 Warehouse Summary ===", flush=True)
    print(json.dumps(summary, ensure_ascii=False, indent=2), flush=True)
    con.close()


if __name__ == "__main__":
    main()
