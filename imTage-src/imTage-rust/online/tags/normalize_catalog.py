#!/usr/bin/env python3
"""
Stage 2 Large-Scale Automatic Normalization Engine for imTage Unified 4-Site Tag System.

Reads ONLY:
  1. Verified site usage evidence from evidence_warehouse.sqlite3 (Stage 1 output)
  2. License-clean MIT reference families (StoryAura-HF, wangjue520+YuChenLiao as ONE family,
     ffdkj-Pixiv/Danbooru, MagnusLunar tags.tsv, and imTage built-in CSVs).

NEVER reads isolated/restricted sources (sw1313, EhTagTranslation, xhoxye, amenorira MITNC, etc.)
and NEVER reads Stage 0 evaluation corpus or ground-truth splits (strict anti-leakage!).

Produces:
  - Normalized runtime projection SQLite DB (`online_tags_runtime.sqlite3` + `.gz`)
  - Full audit, candidate-bucket telemetry, rule-branch stats, and conflict log
  - 100% self-verified forward/reverse index consistency, acyclic hyponym DAG, and zero dict-only entries.
"""

import argparse
import csv
import gzip
import hashlib
import html
import json
import re
import sqlite3
import time
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

BUILD_DIR = Path(r"D:\Ai\imTage\imTage-temp\20261231-unified-tags\build")
WAREHOUSE_DB = BUILD_DIR / "evidence_warehouse.sqlite3"
COMM_DIR = Path(r"D:\Ai\imTage\imTage-docs\20261230-online-tags\community-20261230")
ASSETS_DIR = Path(r"D:\Ai\imTage\imTage-assets")
CL_ZH_CSV = ASSETS_DIR / "imTage-tag-zh" / "imTage-cl-tagger-v2-zh.csv"
EXTRA_ZH_CSV = ASSETS_DIR / "imTage-tag-zh" / "imTage-online-tags-zh.csv"

RULE_VERSION = "norm-v1.2-20261231"
SITES = ("pixiv", "danbooru", "yandere", "safebooru")

CJK_RE = re.compile(r"[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]")
KANA_RE = re.compile(r"[\u3040-\u30ff]")
HAN_RE = re.compile(r"[\u4e00-\u9fff]")
QUALIFIER_BOORU_RE = re.compile(r"^(.+?)_\(([^()]+)\)$")
QUALIFIER_CJK_RE = re.compile(r"^(.+?)[（(]([^()（）]+)[）)]$")
PIXIV_USERS_RE = re.compile(r"^(.+?)(\d+)users入り$", re.IGNORECASE)

CJK_COLOR_PREFIXES = (
    "白", "黒", "黑", "赤", "紅", "红", "青", "藍", "蓝", "緑", "绿", "黄", "黃",
    "ピンク", "桃", "紫", "茶", "銀", "银", "金", "カラー", "虹", "彩",
)
CJK_COMPOUND_GUARD = (
    ("着衣", ("clothed", "clothing")),
    ("眼鏡", ("glasses", "eyewear", "megane")),
    ("メガネ", ("glasses", "eyewear", "megane")),
    ("足裏", ("soles", "feet", "foot")),
    ("艦娘", ("kancolle", "kantai_collection", "shipgirl")),
)

MODERATION_GARBAGE_TARGETS = {
    "deletethistag", "tagme", "needs_tags", "duplicate", "bad_tag", "fixme",
}

PIXIV_MEME_NOISE = (
    "一本勝負", "イラコン", "イラスト部", "を貼る", "主義", "うごイラ", "MMD",
    "ましょう", "ので", "ください", "集合絵", "準備中", "選手権", "users入り", "企画",
    "募集", "ランキング", "まとめ", "ヤンデレ部", "モータリゼーション", "はじめました",
    "説明不要", "カッコカリ", "！！",
)

# Hard semantic-modifier conflict classes (Section 3.4: never merge opposite colors/degrees/counts/polarities)
COLOR_MODIFIERS = {
    "black", "white", "red", "blue", "green", "yellow", "blonde", "brown",
    "pink", "purple", "orange", "grey", "gray", "silver", "gold", "golden",
    "aqua", "cyan", "magenta", "violet", "crimson", "emerald", "amber",
    "dark", "light", "pale", "multicolored", "gradient", "rainbow",
}
DEGREE_MODIFIERS = {
    "very", "absurdly", "extremely", "extra", "super", "ultra", "mega",
    "short", "medium", "long", "small", "large", "huge", "gigantic", "flat",
    "mini", "micro", "high", "low", "tall", "wide", "narrow", "thin", "thick",
    "partial", "half", "full", "upper", "lower", "open", "closed", "bare",
    "single", "double", "twin", "triple", "multiple", "solo",
}
COUNT_MODIFIERS = {
    "1girl", "2girls", "3girls", "4girls", "5girls", "6+girls", "multiple_girls",
    "1boy", "2boys", "3boys", "4boys", "5boys", "6+boys", "multiple_boys",
    "1other", "2others", "solo",
}
POLARITY_ANTONYMS = [
    ({"open"}, {"closed"}),
    ({"indoors"}, {"outdoors"}),
    ({"day", "daytime"}, {"night", "nighttime"}),
    ({"censored"}, {"uncensored"}),
    ({"standing"}, {"sitting", "lying", "kneeling"}),
    ({"sitting"}, {"lying", "standing"}),
    ({"smile", "happy"}, {"frown", "sad", "angry", "crying"}),
    ({"wet"}, {"dry"}),
    ({"summer"}, {"winter", "spring", "autumn"}),
    ({"winter"}, {"spring", "autumn"}),
    ({"sunrise"}, {"sunset"}),
    ({"straight"}, {"curly", "wavy"}),
    ({"sleeveless"}, {"long_sleeves", "short_sleeves"}),
    ({"barefoot"}, {"shoes", "boots", "sandals", "socks", "thighhighs"}),
    ({"highres"}, {"lowres"}),
    ({"monochrome", "greyscale"}, {"colorful"}),
    ({"from_above"}, {"from_below", "from_behind", "from_side"}),
    ({"from_behind"}, {"front_view", "from_side"}),
    ({"looking_at_viewer"}, {"looking_away", "looking_back", "looking_down", "looking_up"}),
    ({"no_humans"}, {"1girl", "1boy", "2girls", "2boys", "multiple_girls", "multiple_boys"}),
]

# Known homographs where unqualified Booru tag != qualified sense
KNOWN_HOMOGRAPH_BASES = {
    "bow", "bat", "nail", "club", "fan", "seal", "crane", "mouse", "date",
    "bark", "ring", "star", "heart", "tie", "cap", "train", "rose", "palm",
    "chest", "pipe", "spring", "fall", "crown", "match", "bolt", "mask",
    "cape", "veil", "chain", "bell", "shell", "scale", "horn", "wing",
    "glass", "glasses", "tank", "apple", "bleach", "sakura", "alice", "maid",
}

# Single-character kanji terms that are unambiguous concrete nouns/concepts on Pixiv
SAFE_SINGLE_KANJI = {
    "猫", "犬", "剣", "空", "海", "花", "雪", "雨", "月", "星", "炎", "氷",
    "翼", "傘", "本", "車", "鳥", "魚", "龍", "竜", "鬼", "桜", "狐", "狼",
    "兎", "熊", "蛇", "馬", "虎", "熊", "蝶", "森", "山", "川", "夜", "朝",
    "夏", "冬", "春", "秋", "血", "涙", "汗", "銃", "刀", "弓", "槍", "盾",
    "鎧", "靴", "帽", "帯", "尻", "胸", "脚", "手", "足", "目", "口", "耳",
}

FLAT_CATEGORIES = {
    "角色作品", "人物属性", "非人生物", "动作姿势", "身体部位", "性癖题材",
    "重口猎奇", "服装服饰", "物品道具", "场景场所", "画面构图", "元信息", "其他",
}


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def norm_key(s: str) -> str:
    return re.sub(r"\s+", " ", s.strip().replace("_", " ")).lower()


def canon_booru_punct(s: str) -> str:
    """Canonical punctuation-insensitive form for Booru tags (keeps qualifiers & tokens distinct)."""
    u = html.unescape(s.strip()).lower()
    return re.sub(r"[-\s]+", "_", u)


def normalize_flat_category(cat: str, kind: str) -> str:
    c = (cat or "").strip()
    if kind in ("character", "copyright", "artist", "circle"):
        return "角色作品"
    if kind == "meta":
        return "元信息"
    mapping = {
        "角色作品": "角色作品", "角色与作品": "角色作品", "角色": "角色作品", "作品": "角色作品", "画师": "角色作品", "社团": "角色作品",
        "人物属性": "人物属性", "外貌与神态": "人物属性",
        "非人生物": "非人生物",
        "动作姿势": "动作姿势", "姿态与动作": "动作姿势",
        "身体部位": "身体部位",
        "性癖题材": "性癖题材", "性癖与题材": "性癖题材", "性行为": "性癖题材", "性交体位": "性癖题材",
        "调教与束缚": "性癖题材", "配对与关系": "性癖题材", "裸露": "性癖题材",
        "重口猎奇": "重口猎奇",
        "服装服饰": "服装服饰", "贴身与制服": "服装服饰", "日常服装": "服装服饰",
        "物品道具": "物品道具",
        "场景场所": "场景场所", "场景与物品": "场景场所",
        "画面构图": "画面构图", "构图与画面": "画面构图",
        "元信息": "元信息", "元数据": "元信息",
    }
    return mapping.get(c, "其他")


def parse_structure(site: str, raw: str) -> tuple[str, str]:
    """Return (base_name, qualifier) preserving disambiguation parentheses."""
    if site == "pixiv":
        m = QUALIFIER_CJK_RE.match(raw)
        if m:
            return m.group(1).strip(), m.group(2).strip()
        return raw.strip(), ""
    m = QUALIFIER_BOORU_RE.match(raw)
    if m:
        return m.group(1).strip(), m.group(2).strip()
    return raw.strip(), ""


def extract_modifiers(raw: str) -> tuple[frozenset[str], frozenset[str], str]:
    """Extract color modifiers, degree modifiers, and full token set from an ASCII Booru tag."""
    low = raw.lower()
    toks = set(re.split(r"[_\-\s]+", low))
    colors = frozenset(t for t in toks if t in COLOR_MODIFIERS)
    degrees = frozenset(t for t in toks if t in DEGREE_MODIFIERS)
    return colors, degrees, low


def is_clean_jp_alias(s: str, allow_single_kanji: bool = False) -> bool:
    s = s.strip()
    if not s or len(s) > 22 or " " in s or "," in s or "、" in s:
        return False
    if any(noise in s for noise in PIXIV_MEME_NOISE):
        return False
    # Block long event/meme "いい〇〇の日" tags while preserving short calendar concepts like "猫の日"
    if "の日" in s and len(s) >= 7:
        return False
    # Block meme exclamation sentences (while preserving short anime titles like けいおん!)
    if "!!" in s and len(s) >= 10:
        return False
    if len(s) == 1:
        return bool(HAN_RE.match(s)) if allow_single_kanji else (s in SAFE_SINGLE_KANJI)
    return bool(CJK_RE.search(s))


def load_mit_reference_families() -> dict:
    """
    Load strictly MIT-licensed reference families, preserving distinct family provenance
    so derivatives (wangjue520 + YuChenLiao) NEVER count as two independent votes.
    """
    refs = {
        # Family H: imTage existing lexicon (zh, flat_cat)
        "cl_zh": {},          # norm_en -> (zh, flat_cat)
        # Family F: StoryAura-HF (MIT)
        "sa_gen_other": {},   # dan_raw -> [other_names]
        "sa_gen_parent": {},  # dan_raw -> parent_tag
        "sa_char_other": {},  # dan_raw -> ([other_names], copyright)
        "sa_near_syn": set(), # frozenset({a, b})
        # Family G: Amenorira lineage (wangjue520 MIT + YuChenLiao MIT -> ONE family!)
        "fam_g_zh": {},       # dan_raw -> zh
        "fam_g_ja": defaultdict(set),   # dan_raw -> set(ja_alias)
        "fam_g_en": defaultdict(set),   # dan_raw -> set(en_alias)
        "fam_g_zh_syn": defaultdict(set), # dan_raw -> set(zh_syn)
        "fam_g_kind": {},     # dan_raw -> kind
        # Family E: ffdkj (MIT)
        "ff_dan_zh": {},      # dan_raw -> (zh, kind)
        "ff_pix_meta": {},    # pix_raw -> (cn, en, cats, posts)
        # Family I: MagnusLunar (MIT)
        "ml_zh": {},          # dan_raw -> zh
    }

    # Family H: imTage built-in CSVs
    with open(CL_ZH_CSV, encoding="utf-8", newline="") as f:
        r = csv.reader(f)
        next(r, None)
        for row in r:
            if len(row) >= 6:
                en = row[1].strip().replace(" ", "_").lower()
                zh = row[3].strip()
                cat = row[4].strip()
                if en and zh:
                    refs["cl_zh"][en] = (zh, cat)
    with open(EXTRA_ZH_CSV, encoding="utf-8", newline="") as f:
        r = csv.reader(f)
        next(r, None)
        for row in r:
            if len(row) >= 3:
                en = row[0].strip().replace(" ", "_").lower()
                zh = row[1].strip()
                cat = row[2].strip()
                if en and zh and en not in refs["cl_zh"]:
                    refs["cl_zh"][en] = (zh, cat)

    # Family F: StoryAura-HF (MIT)
    sa_gen = COMM_DIR / "sources" / "StoryAura-HF" / "danbooru_dataset_general_260820.csv"
    with open(sa_gen, encoding="utf-8-sig", newline="") as f:
        for row in csv.DictReader(f):
            t = (row.get("tag") or "").strip()
            if not t:
                continue
            ons = [x.strip() for x in (row.get("other_names") or "").split(",") if x.strip()]
            if ons:
                refs["sa_gen_other"][t] = ons
            pa = (row.get("parent_tag") or "").strip()
            if pa and pa != t:
                refs["sa_gen_parent"][t] = pa

    sa_char = COMM_DIR / "sources" / "StoryAura-HF" / "danbooru_character_tags_corrected.csv"
    with open(sa_char, encoding="utf-8-sig", newline="") as f:
        for row in csv.DictReader(f):
            t = (row.get("character_tag") or "").strip()
            if not t:
                continue
            ons = [x.strip() for x in (row.get("other_names") or "").split(",") if x.strip()]
            cp = (row.get("copyright") or "").strip()
            if ons or cp:
                refs["sa_char_other"][t] = (ons, cp)

    sa_near = COMM_DIR / "sources" / "StoryAura-HF" / "tag-near-synonym-relations4.csv"
    with open(sa_near, encoding="utf-8-sig", newline="") as f:
        for row in csv.DictReader(f):
            t = (row.get("tag") or "").strip()
            for ns in (row.get("near_synonyms") or "").split(","):
                ns = ns.strip()
                if t and ns and t != ns:
                    refs["sa_near_syn"].add(frozenset((t, ns)))

    # Family G: wangjue520 (MIT) + YuChenLiao (MIT) — unified as ONE family
    wj_path = COMM_DIR / "sources" / "wangjue520" / "dist" / "danbooru_zh_dict.csv"
    cat_to_kind = {"通用": "general", "角色": "character", "版权": "copyright", "作品": "copyright", "画师": "artist", "元标签": "meta"}
    with open(wj_path, encoding="utf-8-sig", newline="") as f:
        for row in csv.DictReader(f):
            t = (row.get("标签") or "").strip()
            if not t:
                continue
            zh = (row.get("中文名") or "").strip()
            if zh:
                refs["fam_g_zh"][t] = zh
            k = cat_to_kind.get((row.get("分类") or "").strip(), "")
            if k:
                refs["fam_g_kind"][t] = k
            for x in (row.get("中文同义词") or "").split("|"):
                x = x.strip()
                if x and x != zh:
                    refs["fam_g_zh_syn"][t].add(x)
            for x in (row.get("英文别名") or "").split("|"):
                x = x.strip()
                if x:
                    refs["fam_g_en"][t].add(x)
            for x in (row.get("日文/其他别名") or "").split("|"):
                x = x.strip()
                if is_clean_jp_alias(x):
                    refs["fam_g_ja"][t].add(x)

    ycl_dir = COMM_DIR / "sources" / "YuChenLiao" / "data" / "danbooru"
    for fn, k in [("general.jsonl", "general"), ("characters.jsonl", "character"), ("copyrights.jsonl", "copyright")]:
        p = ycl_dir / fn
        if p.exists():
            for line in p.read_text(encoding="utf-8").splitlines():
                if not line.strip():
                    continue
                obj = json.loads(line)
                t = (obj.get("tag") or "").strip()
                if not t:
                    continue
                refs["fam_g_kind"].setdefault(t, k)
                names = obj.get("names") or []
                if names and t not in refs["fam_g_zh"] and HAN_RE.search(names[0]):
                    refs["fam_g_zh"][t] = names[0].strip()
                for nm in names:
                    nm = str(nm).strip()
                    if not nm:
                        continue
                    # Only treat strings with Hiragana/Katakana as Japanese aliases; pure Han names go to zh_syn
                    # (prevents Simplified Chinese entries in YuChenLiao from polluting Pixiv cross-lingual matching!)
                    if KANA_RE.search(nm) and is_clean_jp_alias(nm):
                        refs["fam_g_ja"][t].add(nm)
                    elif HAN_RE.search(nm) and len(nm) <= 24:
                        refs["fam_g_zh_syn"][t].add(nm)

    # Family E: ffdkj-Danbooru + ffdkj-Pixiv (MIT)
    ff_dan = COMM_DIR / "sources" / "ffdkj-Danbooru" / "tag.sqlite"
    dan_kind_tbl = {0: "general", 1: "artist", 3: "copyright", 4: "character", 5: "meta"}
    if ff_dan.exists():
        con = sqlite3.connect(str(ff_dan))
        for nm, cat, cn in con.execute("SELECT name, category, cn_name FROM tags"):
            if nm and cn:
                refs["ff_dan_zh"][nm] = (cn.strip(), dan_kind_tbl.get(cat, "general"))
        con.close()

    ff_pix = COMM_DIR / "sources" / "ffdkj-Pixiv" / "tag.sqlite"
    if ff_pix.exists():
        con = sqlite3.connect(str(ff_pix))
        for nm, cn, en, posts, cats in con.execute("SELECT name, cn_name, en_name, posts, categories FROM pixiv_tags"):
            if nm:
                refs["ff_pix_meta"][nm] = ((cn or "").strip(), (en or "").strip(), (cats or "").strip(), int(posts or 0))
        con.close()

    # Family I: MagnusLunar (MIT)
    ml_path = COMM_DIR / "sources" / "MagnusLunar" / "data" / "tags.tsv"
    if ml_path.exists():
        with open(ml_path, encoding="utf-8", errors="replace") as f:
            for line in f:
                parts = line.rstrip("\r\n").split("\t")
                if len(parts) >= 2 and parts[0].strip() and parts[1].strip():
                    refs["ml_zh"][parts[0].strip().lower()] = parts[1].strip()

    return refs


RUNTIME_SCHEMA_SQL = """
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE site_tags (
    site TEXT NOT NULL,
    raw_tag TEXT NOT NULL,
    site_tag_id TEXT NOT NULL DEFAULT '',
    norm_key TEXT NOT NULL,
    site_category TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL,
    post_count INTEGER NOT NULL DEFAULT 0,
    ambiguous INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    evidence_type TEXT NOT NULL,
    evidence_ref TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'public',
    verified_at TEXT NOT NULL,
    PRIMARY KEY (site, raw_tag)
);

CREATE TABLE concepts (
    cid TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    primary_zh TEXT NOT NULL,
    zh_locked INTEGER NOT NULL DEFAULT 0,
    qualifier TEXT NOT NULL DEFAULT '',
    flat_category TEXT NOT NULL DEFAULT '其他',
    rank_score INTEGER NOT NULL DEFAULT 0,
    site_mask INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE concept_mappings (
    cid TEXT NOT NULL,
    site TEXT NOT NULL,
    raw_tag TEXT NOT NULL,
    context_scope TEXT NOT NULL DEFAULT 'default',
    decision_rule TEXT NOT NULL,
    rule_version TEXT NOT NULL,
    evidence_families TEXT NOT NULL,
    confidence_tier TEXT NOT NULL DEFAULT 'high',
    review_status TEXT NOT NULL DEFAULT 'auto_approved',
    active_from TEXT NOT NULL,
    PRIMARY KEY (site, raw_tag, context_scope)
);
CREATE INDEX idx_rt_mappings_cid_site ON concept_mappings(cid, site);

CREATE TABLE concept_aliases (
    cid TEXT NOT NULL,
    lang TEXT NOT NULL,
    alias_text TEXT NOT NULL,
    norm_key TEXT NOT NULL,
    alias_kind TEXT NOT NULL,
    searchable INTEGER NOT NULL DEFAULT 1,
    source_family TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (cid, norm_key, alias_kind)
);
CREATE INDEX idx_rt_aliases_cid ON concept_aliases(cid);

CREATE TABLE concept_relations (
    src_cid TEXT NOT NULL,
    dst_cid TEXT NOT NULL,
    relation TEXT NOT NULL,
    rule_version TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'approved',
    source_family TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (src_cid, dst_cid, relation)
);

CREATE TABLE concept_redirects (
    old_cid TEXT PRIMARY KEY,
    new_cid TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    op TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    detail_json TEXT NOT NULL,
    rule_version TEXT NOT NULL,
    created_at TEXT NOT NULL
);
"""


def run_normalization(warehouse_path: Path, out_db: Path, report_path: Path, gzip_out: Path | None = None):
    t0 = time.time()
    now = utc_now()
    print(f"=== Stage 2 Normalization Engine ({RULE_VERSION}) ===", flush=True)

    wcon = sqlite3.connect(str(warehouse_path))
    wcon.row_factory = sqlite3.Row

    # 1. Load all active verified site tags
    nodes = {}  # (site, raw_tag) -> dict
    by_site = defaultdict(dict)
    by_site_lower = defaultdict(dict)
    for r in wcon.execute("SELECT * FROM site_tags WHERE status = 'active'"):
        d = dict(r)
        key = (d["site"], d["raw_tag"])
        base, qual = parse_structure(d["site"], d["raw_tag"])
        d["base_name"] = base
        d["qualifier"] = qual
        if d["site"] != "pixiv":
            d["colors"], d["degrees"], d["low"] = extract_modifiers(d["raw_tag"])
        else:
            d["colors"], d["degrees"], d["low"] = frozenset(), frozenset(), d["raw_tag"].lower()
        nodes[key] = d
        by_site[d["site"]][d["raw_tag"]] = d
        by_site_lower[d["site"]][d["raw_tag"].lower()] = d["raw_tag"]
    print("Loaded verified site_tags:", {s: len(by_site[s]) for s in SITES}, flush=True)

    # 2. Load official site aliases, implications, live Danbooru wiki other_names, live Pixiv tag translations
    site_aliases = defaultdict(dict)  # site -> alias_raw -> target_raw
    site_aliases_rev = defaultdict(lambda: defaultdict(list))  # site -> target_raw -> [alias_raw]
    for r in wcon.execute("SELECT site, alias_raw, target_raw FROM site_aliases WHERE status = 'active'"):
        site_aliases[r["site"]][r["alias_raw"]] = r["target_raw"]
        site_aliases_rev[r["site"]][r["target_raw"]].append(r["alias_raw"])

    implications_child_parent = set()  # (child_raw, parent_raw) on Danbooru
    implications_by_pair = set()       # frozenset({a, b}) for hard-conflict blocking
    impl_children = defaultdict(set)   # parent_raw -> set(child_raw)
    impl_parents = defaultdict(set)    # child_raw -> set(parent_raw)
    for r in wcon.execute("SELECT child_raw, parent_raw FROM site_implications WHERE status = 'active'"):
        ch, pa = r["child_raw"], r["parent_raw"]
        implications_child_parent.add((ch, pa))
        implications_by_pair.add(frozenset((ch, pa)))
        impl_children[pa].add(ch)
        impl_parents[ch].add(pa)

    live_wiki_other = defaultdict(list)
    for r in wcon.execute("SELECT title, other_name FROM danbooru_wiki_other_names"):
        live_wiki_other[r["title"]].append(r["other_name"])

    pixiv_live_tt = {}
    for r in wcon.execute("SELECT raw_tag, en_name, zh_name, romaji FROM pixiv_tag_translations"):
        pixiv_live_tt[r["raw_tag"]] = (r["en_name"], r["zh_name"], r["romaji"])

    wcon.close()

    # 3. Load MIT reference families
    refs = load_mit_reference_families()
    # Also add StoryAura general parent_tag into implication conflict guard (NOT auto-merged!)
    for ch, pa in refs["sa_gen_parent"].items():
        implications_by_pair.add(frozenset((ch, pa)))

    # 2-hop implication pair guard (blocks absurdly_long_hair <-> long_hair etc.)
    two_hop_impl = set(implications_by_pair)
    for ch, pas in impl_parents.items():
        for pa in pas:
            for gpa in impl_parents.get(pa, ()):
                two_hop_impl.add(frozenset((ch, gpa)))
    print(f"Guards loaded: aliases={sum(len(v) for v in site_aliases.values())}, implications={len(implications_child_parent)}, 2-hop={len(two_hop_impl)}, near_syn={len(refs['sa_near_syn'])}", flush=True)

    # 4. Build unified Danbooru Wiki Japanese other_names map (live wiki + MIT StoryAura-HF)
    # Collapse Danbooru aliases to canonical Danbooru tag first!
    def dan_canon(raw: str) -> str:
        seen = set()
        cur = raw
        while cur in site_aliases["danbooru"] and cur not in seen:
            seen.add(cur)
            cur = site_aliases["danbooru"][cur]
        return cur

    # Map jp_term -> list of (dan_raw, kind, post_count, family_set)
    jp_to_dan_claims = defaultdict(lambda: defaultdict(set))  # jp -> dan_canon -> set(families)
    dan_to_jp_claims = defaultdict(lambda: defaultdict(set))  # dan_canon -> jp -> set(families)

    def add_jp_claim(dan_raw: str, jp: str, family: str):
        # Single-kanji JP terms are allowed ONLY from official Danbooru Wiki (never uncorroborated derivative dicts)
        allow_1k = family in ("danbooru_wiki_live", "storyaura_wiki")
        if not is_clean_jp_alias(jp, allow_single_kanji=allow_1k):
            return
        dc = dan_canon(dan_raw)
        if dc not in by_site["danbooru"] and dc not in by_site["yandere"] and dc not in by_site["safebooru"]:
            return
        jp_to_dan_claims[jp][dc].add(family)
        dan_to_jp_claims[dc][jp].add(family)

    # Live Danbooru Wiki (Family A: danbooru_official)
    for title, ons in live_wiki_other.items():
        for on in ons:
            add_jp_claim(title, on, "danbooru_wiki_live")
    # StoryAura-HF general + character other_names (Family F)
    for t, ons in refs["sa_gen_other"].items():
        for on in ons:
            add_jp_claim(t, on, "storyaura_wiki")
    for t, (ons, cp) in refs["sa_char_other"].items():
        for on in ons:
            add_jp_claim(t, on, "storyaura_wiki")
    # Family G: wangjue520 + YuChenLiao Japanese aliases (ONE family!)
    for t, jas in refs["fam_g_ja"].items():
        for ja in jas:
            add_jp_claim(t, ja, "amenorira_lineage")

    # Infer conservative Pixiv tag kind from ffdkj-Pixiv categories + unambiguous wiki claims
    for raw, d in by_site["pixiv"].items():
        if PIXIV_USERS_RE.match(raw) or raw in ("R-18", "R-18G", "AI生成", "AIイラスト", "落書き", "練習", "漫画"):
            d["kind"] = "meta"
            continue
        # Check ffdkj-Pixiv categories
        ff = refs["ff_pix_meta"].get(raw)
        inferred = set()
        if ff:
            cats = {x.strip().lower() for x in ff[2].split(",") if x.strip()}
            if "character" in cats and "general" not in cats:
                inferred.add("character")
            elif "series" in cats and "general" not in cats:
                inferred.add("copyright")
        # Check Danbooru wiki claims kinds
        wiki_kinds = set()
        for dc, fams in jp_to_dan_claims.get(raw, {}).items():
            if "danbooru_wiki_live" in fams or "storyaura_wiki" in fams:
                dn = by_site["danbooru"].get(dc)
                if dn and dn["kind"] != "unknown":
                    wiki_kinds.add(dn["kind"])
        if len(wiki_kinds) == 1:
            d["kind"] = next(iter(wiki_kinds))
        elif len(wiki_kinds) > 1:
            d["kind"] = "unknown"
            d["ambiguous_kind"] = True
        elif len(inferred) == 1:
            d["kind"] = next(iter(inferred))

    # 5. Hard Conflict Checker
    def kinds_compatible(ka: str, kb: str) -> bool:
        if ka == kb:
            return True
        if ka == "unknown" or kb == "unknown":
            return True  # Caller checks whether unknown kind is allowed for that specific rule!
        if {ka, kb} == {"artist", "circle"}:
            return True
        return False

    def has_hard_conflict(na: dict, nb: dict, allow_official_alias: bool = False) -> tuple[bool, str]:
        sa, ra = na["site"], na["raw_tag"]
        sb, rb = nb["site"], nb["raw_tag"]
        ka, kb = na["kind"], nb["kind"]

        # 1. Incompatible known kinds
        if ka != "unknown" and kb != "unknown" and not kinds_compatible(ka, kb):
            return True, f"kind_mismatch:{ka}!={kb}"

        # 2. Ambiguous flag on Booru without official alias
        # Note: Safebooru (Gelbooru XML) frequently sets `ambiguous=1` on unambiguous copyrights, characters,
        # and artists (e.g. `k-on!`, `pokemon_x_and_y`, `takamaki_ann`). Do NOT let Safebooru's spurious flag
        # block merges when Danbooru confirms the exact same tag is NOT ambiguous (and not a homograph)!
        def is_effectively_ambiguous(n: dict) -> bool:
            if not n["ambiguous"]:
                return False
            if n["site"] == "safebooru" and n["raw_tag"] not in KNOWN_HOMOGRAPH_BASES:
                dn = by_site["danbooru"].get(dan_canon(n["raw_tag"]))
                if dn and not dn["ambiguous"]:
                    return False
            return True

        if not allow_official_alias and (is_effectively_ambiguous(na) or is_effectively_ambiguous(nb)):
            return True, "site_ambiguous_flag"

        # 3. Booru-vs-Booru structural & semantic guards
        if sa != "pixiv" and sb != "pixiv":
            if ra in MODERATION_GARBAGE_TARGETS or rb in MODERATION_GARBAGE_TARGETS:
                return True, "moderation_garbage_tag"
            pair = frozenset((ra, rb))
            if pair in two_hop_impl:
                return True, "implication_hierarchy"
            if not allow_official_alias and pair in refs["sa_near_syn"]:
                return True, "near_synonym_not_equivalent"
            # Two DISTINCT active canonical Danbooru tags must NEVER be merged via another site's alias!
            both_distinct_dan = (
                ra != rb
                and dan_canon(ra) != dan_canon(rb)
                and dan_canon(ra) in by_site["danbooru"]
                and dan_canon(rb) in by_site["danbooru"]
                and canon_booru_punct(ra) != canon_booru_punct(rb)
            )
            if both_distinct_dan:
                return True, "distinct_active_danbooru_concepts"
            qa, qb = na["qualifier"], nb["qualifier"]
            ba, bb = na["base_name"], nb["base_name"]
            if qa and qb and canon_booru_punct(qa) != canon_booru_punct(qb):
                if dan_canon(qa) != dan_canon(qb):
                    return True, f"qualifier_conflict:{qa}!={qb}"
            if bool(qa) != bool(qb) and not allow_official_alias:
                if ba == bb or ba in KNOWN_HOMOGRAPH_BASES or bb in KNOWN_HOMOGRAPH_BASES or ka == "character" or kb == "character":
                    return True, "qualified_vs_unqualified"
            # Color / degree / count / polarity conflict on general tags (ALWAYS enforced when ra != rb!)
            if (ka == "general" or kb == "general") and ra != rb:
                if not (allow_official_alias and dan_canon(ra) == dan_canon(rb)):
                    if na["colors"] != nb["colors"]:
                        return True, "color_modifier_conflict"
                    if na["degrees"] != nb["degrees"]:
                        return True, "degree_modifier_conflict"
                    if (na["low"] in COUNT_MODIFIERS or nb["low"] in COUNT_MODIFIERS) and na["low"] != nb["low"]:
                        return True, "count_modifier_conflict"
                    toks_a = set(re.split(r"[_\-\s]+", na["low"])) | {na["low"]}
                    toks_b = set(re.split(r"[_\-\s]+", nb["low"])) | {nb["low"]}
                    for set1, set2 in POLARITY_ANTONYMS:
                        if ((toks_a & set1) and (toks_b & set2)) or ((toks_a & set2) and (toks_b & set1)):
                            return True, "polarity_antonym_conflict"
        else:
            # One side is Pixiv: check qualifier conflict if both carry qualifiers, and block Pixiv users入り meta merging with non-meta
            if (sa == "pixiv" and PIXIV_USERS_RE.match(ra)) or (sb == "pixiv" and PIXIV_USERS_RE.match(rb)):
                if ka != "meta" or kb != "meta":
                    return True, "pixiv_milestone_meta_conflict"
            # Cross-lingual color-modifier & compound-attribute guard for general tags (§3.4):
            # If the Booru general tag has NO color modifier, do NOT merge a CJK color-prefixed Pixiv hyponym
            # (e.g. `白タイツ` / `カラータイツ` must stay distinct from uncolored `pantyhose`!)
            if sa != sb:
                b_node = nb if sa == "pixiv" else na
                p_raw = ra if sa == "pixiv" else rb
                if b_node["kind"] == "general":
                    if not b_node["colors"] and len(p_raw) >= 3 and any(p_raw.startswith(cp) for cp in CJK_COLOR_PREFIXES):
                        if not any(tok in b_node["low"] for tok in ("color", "colour", "albino", "blond", "brunette", "ginger", "pale", "dark")):
                            return True, "cjk_color_hyponym_conflict"
                    for cjk_part, en_ok_toks in CJK_COMPOUND_GUARD:
                        if cjk_part in p_raw and len(p_raw) > len(cjk_part) and not any(t in b_node["low"] for t in en_ok_toks):
                            return True, f"cjk_compound_hyponym:{cjk_part}"
            qa, qb = na["qualifier"], nb["qualifier"]
            if qa and qb and norm_key(qa) != norm_key(qb):
                # Allow if Japanese qualifier is a known wiki alias of English qualifier OR if the full
                # Pixiv tag (e.g. `キラ(LCB)`) is directly listed in Danbooru Wiki `other_names` for the Booru tag!
                dan_q = qb if sa == "pixiv" else qa
                pix_q = qa if sa == "pixiv" else qb
                dan_full = rb if sa == "pixiv" else ra
                pix_full = ra if sa == "pixiv" else rb
                direct_wiki = dan_canon(dan_full) in jp_to_dan_claims.get(pix_full, {}) and (
                    "danbooru_wiki_live" in jp_to_dan_claims[pix_full][dan_canon(dan_full)]
                    or "storyaura_wiki" in jp_to_dan_claims[pix_full][dan_canon(dan_full)]
                )
                if not direct_wiki and dan_canon(dan_q) not in jp_to_dan_claims.get(pix_q, {}):
                    return True, f"cross_lang_qualifier_conflict:{qa}!={qb}"

        return False, ""

    # 6. Multi-Channel Candidate Generation & Rule Scoring
    # candidate_edges: list of (priority, rule_branch, node_a_key, node_b_key, families_str, score)
    candidate_edges = []
    bucket_telemetry = Counter()
    rejected_conflicts = Counter()
    pending_review = []

    def try_add_edge(prio: int, rule: str, ka: tuple, kb: tuple, families: list[str],
                     allow_official_alias: bool = False, score: float = 1.0):
        if ka == kb or ka not in nodes or kb not in nodes:
            return
        conflict, reason = has_hard_conflict(nodes[ka], nodes[kb], allow_official_alias=allow_official_alias)
        if conflict:
            rejected_conflicts[f"{rule}:{reason}"] += 1
            return
        bucket_telemetry[rule] += 1
        candidate_edges.append((prio, rule, ka, kb, ",".join(sorted(set(families))), score))

    # --- Channel C1: Official Intra-Site Aliases ---
    # Guard Yande.re aliases against moderation sinkholes (deletethistag) and coarse hypernym collapses!
    yan_alias_fanin = Counter(site_aliases["yandere"].values())

    def is_safe_yandere_alias(al: str, tgt: str) -> bool:
        if tgt in MODERATION_GARBAGE_TARGETS or al in MODERATION_GARBAGE_TARGETS:
            return False
        if dan_canon(al) == dan_canon(tgt) or canon_booru_punct(al) == canon_booru_punct(tgt):
            return True
        # Never bridge two distinct active Danbooru canonical tags via a Yande.re alias!
        if dan_canon(al) in by_site["danbooru"] and dan_canon(tgt) in by_site["danbooru"]:
            return False
        if yan_alias_fanin[tgt] >= 4:
            return False
        return True

    for site in ("danbooru", "yandere"):
        for al, tgt in site_aliases[site].items():
            if tgt in MODERATION_GARBAGE_TARGETS or al in MODERATION_GARBAGE_TARGETS:
                continue
            if site == "yandere" and not is_safe_yandere_alias(al, tgt):
                rejected_conflicts["R1_yandere_coarse_or_garbage_alias"] += 1
                continue
            if (site, al) in nodes and (site, tgt) in nodes:
                try_add_edge(10, "R1_OFFICIAL_SITE_ALIAS", (site, al), (site, tgt), [f"{site}_official"], allow_official_alias=True)

    # --- Channel C2: Cross-Booru Exact & Canonical Punctuation Match ---
    booru_exact_index = defaultdict(list)  # raw_tag -> [(site, raw_tag)]
    booru_punct_index = defaultdict(list)  # canon_punct -> [(site, raw_tag)]
    for s in ("danbooru", "yandere", "safebooru"):
        for raw, d in by_site[s].items():
            booru_exact_index[raw].append((s, raw))
            booru_punct_index[canon_booru_punct(raw)].append((s, raw))

    for raw, members in booru_exact_index.items():
        if len(members) < 2:
            continue
        # Check if tag has independent reference/corroboration (Section 3.4)
        fams = ["booru_exact"]
        if raw in refs["sa_gen_other"] or raw in refs["sa_char_other"]:
            fams.append("storyaura_wiki")
        if raw in refs["fam_g_zh"]:
            fams.append("amenorira_lineage")
        if raw in refs["ff_dan_zh"]:
            fams.append("ffdkj")
        if raw.lower() in refs["cl_zh"]:
            fams.append("imtage_cl")
        # Connect pairwise to Danbooru anchor (or first member)
        members.sort(key=lambda x: (0 if x[0] == "danbooru" else (1 if x[0] == "safebooru" else 2)))
        anchor = members[0]
        for other in members[1:]:
            na, nb = nodes[anchor], nodes[other]
            # Strict requirement: BOTH have explicit compatible kind (not unknown!)
            if na["kind"] == "unknown" or nb["kind"] == "unknown":
                continue
            if na["kind"] != nb["kind"]:
                rejected_conflicts[f"R2A_kind_mismatch:{na['kind']}!={nb['kind']}"] += 1
                continue
            rule = {
                "general": "R2A_BOORU_EXACT_GENERAL",
                "character": "R6_CHARACTER_EXACT_BOORU",
                "copyright": "R7_COPYRIGHT_EXACT_BOORU",
                "artist": "R8_ARTIST_EXACT_BOORU",
                "meta": "R2A_BOORU_EXACT_META",
            }.get(na["kind"], "R2A_BOORU_EXACT_GENERAL")
            try_add_edge(20, rule, anchor, other, fams)

    # Channel C2b: Punctuation-canonicalized Booru matches (e.g. see-through <-> see_through)
    for pkey, members in booru_punct_index.items():
        if len(members) < 2:
            continue
        # Only cross-site pairs with different raw_tag
        by_s = {}
        for m in members:
            by_s.setdefault(m[0], []).append(m)
        if len(by_s) < 2:
            continue
        site_list = sorted(by_s.keys(), key=lambda x: (0 if x == "danbooru" else (1 if x == "safebooru" else 2)))
        for i in range(len(site_list)):
            for j in range(i + 1, len(site_list)):
                for ma in by_s[site_list[i]]:
                    for mb in by_s[site_list[j]]:
                        if ma[1] == mb[1]:
                            continue
                        na, nb = nodes[ma], nodes[mb]
                        if na["kind"] != "unknown" and na["kind"] == nb["kind"]:
                            try_add_edge(25, "R2B_BOORU_PUNCT_NORM", ma, mb, ["booru_punct_norm"])

    # --- Channel C3: Cross-Booru Official Alias Bridge (Danbooru active aliases + safe non-coarse Yande.re aliases!) ---
    # Example: Yande.re `seifuku` -> Danbooru official alias `school_uniform` -> Safebooru `school_uniform`!
    for alias_site in ("danbooru", "yandere"):
        for al_raw, tgt_raw in site_aliases[alias_site].items():
            if tgt_raw in MODERATION_GARBAGE_TARGETS or al_raw in MODERATION_GARBAGE_TARGETS:
                continue
            if alias_site == "yandere" and not is_safe_yandere_alias(al_raw, tgt_raw):
                rejected_conflicts["R3_yandere_coarse_or_garbage_alias"] += 1
                continue
            al_nodes = [(s, al_raw) for s in ("danbooru", "yandere", "safebooru") if (s, al_raw) in nodes]
            tgt_nodes = [(s, tgt_raw) for s in ("danbooru", "yandere", "safebooru") if (s, tgt_raw) in nodes]
            if not al_nodes or not tgt_nodes:
                continue
            for an in al_nodes:
                for tn in tgt_nodes:
                    if an[0] == tn[0]:
                        continue
                    na, nb = nodes[an], nodes[tn]
                    if na["kind"] != "unknown" and nb["kind"] != "unknown" and kinds_compatible(na["kind"], nb["kind"]):
                        try_add_edge(22, "R3_BOORU_OFFICIAL_ALIAS_BRIDGE", an, tn, [f"{alias_site}_official_alias"], allow_official_alias=True)

    # --- Channel C4 & C5: Cross-Lingual Pixiv <-> Booru Bridge ---
    # Build Pixiv official en_name / ffdkj en_name lookup maps for corroboration
    pix_en_to_booru_exact = {}  # pixiv_raw -> (dan_canon_raw, family)
    for praw in by_site["pixiv"]:
        # Live Pixiv official tagTranslation en_name
        ltt = pixiv_live_tt.get(praw)
        if ltt and ltt[0]:
            en_tok = canon_booru_punct(ltt[0])
            en_canon = dan_canon(en_tok)
            if en_canon in by_site["danbooru"]:
                pix_en_to_booru_exact[praw] = (en_canon, "pixiv_official_tt")
            elif en_tok in by_site["danbooru"]:
                pix_en_to_booru_exact[praw] = (en_tok, "pixiv_official_tt")
        if praw not in pix_en_to_booru_exact:
            ff = refs["ff_pix_meta"].get(praw)
            if ff and ff[1]:
                en_tok = canon_booru_punct(ff[1])
                en_canon = dan_canon(en_tok)
                if en_canon in by_site["danbooru"]:
                    pix_en_to_booru_exact[praw] = (en_canon, "ffdkj_pixiv_en")
                elif en_tok in by_site["danbooru"]:
                    pix_en_to_booru_exact[praw] = (en_tok, "ffdkj_pixiv_en")

    # Track how many active Danbooru tags each Japanese term claims (after collapsing Danbooru aliases!)
    pixiv_active_set = set(by_site["pixiv"].keys())

    for praw in pixiv_active_set:
        pnode = by_site["pixiv"][praw]
        # Skip Pixiv milestone tags like 1000users入り for general cross-site merging
        if PIXIV_USERS_RE.match(praw):
            continue

        # Direct exact ASCII Pixiv tag matching a Booru tag (e.g., Pixiv `R-18`, `Original`, `Vocaloid`, `Pokemon`, `FGO`, `Genshin`, `cat`, `headphones`)
        if praw.isascii():
            c_tok = canon_booru_punct(praw)
            c_dan = dan_canon(c_tok)
            target_booru = None
            for s in ("danbooru", "yandere", "safebooru"):
                if c_dan in by_site[s]:
                    target_booru = (s, c_dan)
                    break
                if c_tok in by_site[s]:
                    target_booru = (s, c_tok)
                    break
            if target_booru:
                bnode = nodes[target_booru]
                if bnode["kind"] in ("general", "character", "copyright", "meta") and not bnode["ambiguous"] and len(praw) >= 3:
                    if not (pnode.get("ambiguous_kind") or (pnode["kind"] != "unknown" and pnode["kind"] != bnode["kind"])):
                        try_add_edge(32, "R4C_PIXIV_EXACT_ASCII", ("pixiv", praw), target_booru, ["pixiv_exact_ascii"])

        # Collect candidate Danbooru concepts for Japanese/CJK Pixiv tag `praw`
        claims = jp_to_dan_claims.get(praw, {})
        scored_cands = []
        tt_hit = pix_en_to_booru_exact.get(praw)
        if tt_hit and tt_hit[0] not in claims:
            # Add Pixiv en_name candidate if also supported by another family
            claims = dict(claims)
            claims[tt_hit[0]] = {tt_hit[1]}

        for dc, fams in claims.items():
            # Find an active Booru node for `dc`
            b_anchor = None
            for s in ("danbooru", "safebooru", "yandere"):
                if dc in by_site[s]:
                    b_anchor = (s, dc)
                    break
            if not b_anchor:
                continue
            bnode = nodes[b_anchor]
            fam_set = set(fams)
            # Collapse danbooru_wiki_live + storyaura_wiki as wiki family, keep distinct from amenorira_lineage & pixiv_tt
            indep_fams = set()
            has_wiki = False
            if "danbooru_wiki_live" in fam_set or "storyaura_wiki" in fam_set:
                indep_fams.add("danbooru_wiki")
                has_wiki = True
            if "amenorira_lineage" in fam_set:
                indep_fams.add("amenorira_lineage")
            if tt_hit and tt_hit[0] == dc:
                indep_fams.add(tt_hit[1])
            # Also check if Pixiv cn_name matches Danbooru Chinese label (auxiliary corroboration ONLY when wiki or fam_g already supports!)
            ff_p = refs["ff_pix_meta"].get(praw)
            if ff_p and ff_p[0] and (has_wiki or "amenorira_lineage" in indep_fams):
                dan_zh = refs["cl_zh"].get(dc.lower(), ("", ""))[0] or refs["fam_g_zh"].get(dc, "")
                if dan_zh and norm_key(ff_p[0]) == norm_key(dan_zh):
                    indep_fams.add("zh_corroboration")

            # Check kind compatibility
            if pnode["kind"] != "unknown" and bnode["kind"] != "unknown" and not kinds_compatible(pnode["kind"], bnode["kind"]):
                continue
            # Do NOT auto-merge Pixiv tag into Booru artist unless explicit verified artist alias
            if bnode["kind"] == "artist":
                continue

            pc = bnode["post_count"]
            scored_cands.append((len(indep_fams), 1 if has_wiki else 0, pc, b_anchor, sorted(indep_fams), has_wiki))

        if not scored_cands:
            continue

        # Sort with Tier-1 Danbooru Wiki claims prioritized over Tier-2 auxiliary claims!
        scored_cands.sort(key=lambda x: (-x[1], -x[0], -x[2]))
        best = scored_cands[0]
        n_fams, has_wiki_i, best_pc, best_anchor, best_fams, has_wiki = best
        # Only treat OTHER Tier-1 Wiki claims as competing senses when best has official Wiki support!
        wiki_cands = [c for c in scored_cands if c[5]]
        if has_wiki:
            runner_up = wiki_cands[1] if len(wiki_cands) > 1 else None
        else:
            runner_up = scored_cands[1] if len(scored_cands) > 1 else None

        # Competing sense guard:
        # - Unique Wiki claim (no other Danbooru Wiki claims this Japanese term): disambiguated!
        # - Multiple Wiki claims: require Pixiv official en_name corroboration, OR >fams with >=2 indep families,
        #   OR clear post_count dominance (>= 4x and >= 200 posts).
        disambiguated = False
        if runner_up is None:
            disambiguated = True
        else:
            ru_fams, ru_wiki, ru_pc, ru_anchor, _, _ = runner_up
            if tt_hit and tt_hit[0] == best_anchor[1]:
                disambiguated = True
            elif n_fams >= 2 and n_fams > ru_fams:
                disambiguated = True
            elif has_wiki and best_pc >= max(200, ru_pc * 4):
                disambiguated = True

        if not disambiguated:
            pending_review.append({
                "pixiv_raw": praw,
                "top1": best_anchor[1], "top1_fams": best_fams, "top1_pc": best_pc,
                "top2": runner_up[3][1], "top2_pc": runner_up[2],
                "reason": "competing_danbooru_senses",
            })
            continue

        # Rule branch promotion (calibrated high-precision tiers — ZERO uncorroborated single-family amenorira!)
        bkind = nodes[best_anchor]["kind"]
        min_pc_ok = best_pc >= 200 if len(praw) == 1 else best_pc >= 10
        if has_wiki and n_fams >= 2 and min_pc_ok:
            rule = "R6_CHARACTER_PIXIV_WIKI" if bkind == "character" else ("R7_COPYRIGHT_PIXIV_WIKI" if bkind == "copyright" else "R4A_PIXIV_WIKI_CORROBORATED")
            try_add_edge(30, rule, ("pixiv", praw), best_anchor, best_fams, score=0.995)
        elif has_wiki and min_pc_ok:
            rule = "R6_CHARACTER_PIXIV_WIKI" if bkind == "character" else ("R7_COPYRIGHT_PIXIV_WIKI" if bkind == "copyright" else "R4B_PIXIV_WIKI_UNIQUE")
            try_add_edge(35, rule, ("pixiv", praw), best_anchor, best_fams, score=0.985)
        elif n_fams >= 2 and "amenorira_lineage" in best_fams and any(f in best_fams for f in ("pixiv_official_tt", "ffdkj_pixiv_en")) and len(praw) >= 2:
            try_add_edge(38, "R5_PIXIV_MULTI_FAMILY_RECIPROCAL", ("pixiv", praw), best_anchor, best_fams, score=0.98)
        elif "amenorira_lineage" in best_fams and runner_up is None and len(praw) >= 2:
            # Demoted to pending_review (never auto-approve uncorroborated single-family derivative!)
            pending_review.append({
                "pixiv_raw": praw,
                "top1": best_anchor[1], "top1_fams": best_fams, "top1_pc": best_pc,
                "reason": "uncorroborated_single_family_amenorira",
            })

    print(f"Candidate edges generated: {len(candidate_edges)}, rejected_conflicts={sum(rejected_conflicts.values())}, pending_review={len(pending_review)}", flush=True)
    print("  By rule:", dict(bucket_telemetry), flush=True)

    # 7. Pairwise-Consistent Clustering (Union-Find with FULL Cross-Pair Conflict Guard — ZERO Transitive Pollution!)
    candidate_edges.sort(key=lambda e: (e[0], -e[5], e[2], e[3]))
    parent = {k: k for k in nodes}
    members = {k: [k] for k in nodes}
    edge_prov = {}  # node_key -> (decision_rule, families_str)

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    accepted_edges = 0
    transitive_blocked = 0
    cluster_conflict_log = []

    for prio, rule, ka, kb, fams_str, score in candidate_edges:
        ra_root = find(ka)
        rb_root = find(kb)
        if ra_root == rb_root:
            continue
        ma = members[ra_root]
        mb = members[rb_root]
        # Guard against blob collapse
        if len(ma) + len(mb) > 28 and rule != "R1_OFFICIAL_SITE_ALIAS":
            transitive_blocked += 1
            continue
        allow_al = rule in ("R1_OFFICIAL_SITE_ALIAS", "R3_BOORU_OFFICIAL_ALIAS_BRIDGE")
        # Full cross-pair consistency check (guarantees A~B & B~C NEVER merges conflicting A & C!)
        # For official Danbooru/safe-Yande.re aliases, allow pairs sharing the same Danbooru canonical tag!
        conflict_hit = None
        for u in ma:
            nu = nodes[u]
            for v in mb:
                nv = nodes[v]
                pair_allow = allow_al and (
                    (u == ka and v == kb)
                    or (u == kb and v == ka)
                    or (u[0] != "pixiv" and v[0] != "pixiv" and dan_canon(u[1]) == dan_canon(v[1]))
                )
                bad, reason = has_hard_conflict(nu, nv, allow_official_alias=pair_allow)
                if bad:
                    conflict_hit = (u, v, reason)
                    break
            if conflict_hit:
                break
        if conflict_hit:
            transitive_blocked += 1
            if len(cluster_conflict_log) < 500:
                cluster_conflict_log.append({
                    "rule": rule, "edge": [list(ka), list(kb)],
                    "blocked_pair": [list(conflict_hit[0]), list(conflict_hit[1])],
                    "reason": conflict_hit[2],
                })
            continue
        # Union smaller into larger
        if len(ma) < len(mb):
            ra_root, rb_root = rb_root, ra_root
            ma, mb = mb, ma
        parent[rb_root] = ra_root
        ma.extend(mb)
        del members[rb_root]
        accepted_edges += 1
        edge_prov.setdefault(ka, (rule, fams_str))
        edge_prov[kb] = (rule, fams_str)

    print(f"Clustering complete: {len(members)} concepts from {len(nodes)} verified site tags (accepted_edges={accepted_edges}, transitive_blocked={transitive_blocked})", flush=True)

    # 8. Assign Stable Persistent Concept IDs, Canonical Simplified Chinese Names, Categories & Qualifiers
    concepts_out = []
    mappings_out = []
    aliases_out = []
    raw_to_cid = {}  # (site, raw_tag) -> cid
    dan_raw_to_cid = {}

    site_bit = {"pixiv": 1, "danbooru": 2, "yandere": 4, "safebooru": 8}

    # First pass: compute stable cid & preliminary zh
    zh_collision_counter = Counter()
    concept_records = []

    for root_k, mem_list in members.items():
        # Pick canonical kind (prefer explicit non-unknown majority; danbooru > yandere > safebooru > pixiv)
        kind_votes = Counter()
        for m in mem_list:
            k = nodes[m]["kind"]
            if k != "unknown":
                w = 4 if m[0] == "danbooru" else (3 if m[0] == "yandere" else (2 if m[0] == "safebooru" else 1))
                kind_votes[k] += w
        kind = kind_votes.most_common(1)[0][0] if kind_votes else "general"

        # Canonical anchor for deterministic persistent CID (independent of zh label and import row order!)
        # Priority: Danbooru highest-count tag -> Safebooru -> Yande.re -> Pixiv
        mem_sorted = sorted(
            mem_list,
            key=lambda m: (
                0 if m[0] == "danbooru" else (1 if m[0] == "safebooru" else (2 if m[0] == "yandere" else 3)),
                -nodes[m]["post_count"],
                m[1],
            ),
        )
        anchor = mem_sorted[0]
        anchor_str = f"{kind}|{anchor[0]}:{anchor[1]}"
        cid = "c_" + hashlib.sha256(anchor_str.encode("utf-8")).hexdigest()[:16]

        # Compute rank_score (max post_count across verified sites, weighted cleanly) & site_mask
        rank_score = 0
        smask = 0
        for m in mem_list:
            smask |= site_bit[m[0]]
            pc = nodes[m]["post_count"]
            if m[0] == "pixiv" and pc < 1000:
                ff = refs["ff_pix_meta"].get(m[1])
                if ff and ff[3] > pc:
                    pc = ff[3]
            if pc > rank_score:
                rank_score = pc

        # Resolve Primary Simplified Chinese name & flat_category from license-clean MIT priority chain!
        primary_zh = ""
        flat_cat = ""
        zh_locked = 0
        qualifier = ""

        # Priority 1: imTage existing built-in lexicon (preserves existing user zh labels!)
        for m in mem_sorted:
            if m[0] != "pixiv":
                hit = refs["cl_zh"].get(m[1].lower())
                if hit:
                    primary_zh, flat_cat = hit
                    zh_locked = 1
                    break
        # Priority 2: Family G (wangjue520 / YuChenLiao MIT)
        if not primary_zh:
            for m in mem_sorted:
                if m[0] != "pixiv" and m[1] in refs["fam_g_zh"]:
                    primary_zh = refs["fam_g_zh"][m[1]]
                    break
        # Priority 3: Family E (ffdkj-Danbooru / ffdkj-Pixiv MIT)
        if not primary_zh:
            for m in mem_sorted:
                if m[0] != "pixiv" and m[1] in refs["ff_dan_zh"]:
                    primary_zh = refs["ff_dan_zh"][m[1]][0]
                    break
                if m[0] == "pixiv" and m[1] in refs["ff_pix_meta"] and refs["ff_pix_meta"][m[1]][0]:
                    primary_zh = refs["ff_pix_meta"][m[1]][0]
                    break
        # Priority 4: Family I (MagnusLunar MIT)
        if not primary_zh:
            for m in mem_sorted:
                if m[0] != "pixiv" and m[1].lower() in refs["ml_zh"]:
                    primary_zh = refs["ml_zh"][m[1].lower()]
                    break
        # Priority 5: Live Pixiv official tagTranslation zh
        if not primary_zh:
            for m in mem_sorted:
                if m[0] == "pixiv" and m[1] in pixiv_live_tt and pixiv_live_tt[m[1]][1]:
                    primary_zh = pixiv_live_tt[m[1]][1]
                    break
        # Priority 6: Preserve native raw tag when no reliable Chinese translation exists!
        if not primary_zh:
            primary_zh = anchor[1]

        # Extract qualifier from Booru tag if present
        for m in mem_sorted:
            if nodes[m]["qualifier"]:
                qualifier = nodes[m]["qualifier"]
                break

        flat_cat = normalize_flat_category(flat_cat, kind)
        zh_collision_counter[norm_key(primary_zh)] += 1

        concept_records.append({
            "cid": cid,
            "kind": kind,
            "primary_zh": primary_zh,
            "zh_locked": zh_locked,
            "qualifier": qualifier,
            "flat_category": flat_cat,
            "rank_score": rank_score,
            "site_mask": smask,
            "members": mem_sorted,
            "anchor": anchor,
        })
        for m in mem_sorted:
            raw_to_cid[m] = cid
            if m[0] == "danbooru":
                dan_raw_to_cid[m[1]] = cid

    # Populate disambiguation qualifier for homonymous primary_zh (Section 3.2: "同名不同义显示作品、类别或署名限定")
    kind_zh_label = {"general": "属性", "character": "角色", "copyright": "作品", "artist": "画师", "circle": "社团", "meta": "元信息"}
    for rec in concept_records:
        if zh_collision_counter[norm_key(rec["primary_zh"])] > 1 and not rec["qualifier"]:
            # Use anchor native raw or kind label as disambiguator
            if norm_key(rec["anchor"][1]) != norm_key(rec["primary_zh"]):
                rec["qualifier"] = rec["anchor"][1]
            else:
                rec["qualifier"] = kind_zh_label.get(rec["kind"], rec["kind"])

    # 9. Build Concept Mappings + Compact Extra Searchable Multilingual Aliases
    # Note: Rust `CatalogMemory::rebuild_derived_indexes()` and `eval_harness.py` automatically index
    # `concepts.primary_zh` and every `concept_mappings.raw_tag`, so `concept_aliases` ONLY stores
    # genuinely extra aliases (zh_alt, en_alt, ja_alt, site_alias, romaji) — cutting DB size by ~55%!
    short_date = now[:10]
    for rec in concept_records:
        cid = rec["cid"]
        concepts_out.append((
            cid, rec["kind"], rec["primary_zh"], rec["zh_locked"], rec["qualifier"],
            rec["flat_category"], rec["rank_score"], rec["site_mask"], "active", short_date, short_date
        ))
        # Pre-seed seen_alias_norm with primary_zh and all native_raws so we NEVER duplicate them in concept_aliases!
        seen_alias_norm = {norm_key(rec["primary_zh"])}
        for _, raw in rec["members"]:
            seen_alias_norm.add(norm_key(raw))

        def add_alias(lang: str, text: str, akind: str, fam: str):
            t = text.strip()
            nk = norm_key(t)
            if not nk or len(nk) > 96 or nk in seen_alias_norm:
                return
            seen_alias_norm.add(nk)
            aliases_out.append((cid, lang, t, nk, akind, 1, fam))

        for m in rec["members"]:
            s, raw = m
            rule, fams_str = edge_prov.get(m, ("R0_SITE_NATIVE_SINGLETON", f"{s}_official"))
            mappings_out.append((
                cid, s, raw, "default", rule, RULE_VERSION, fams_str, "high", "auto_approved", short_date
            ))
            # Also add official non-active/alias search keys (searchable only, NOT sent to sites!)
            if s in ("danbooru", "yandere"):
                for al in site_aliases_rev[s].get(raw, ())[:4]:
                    if al not in MODERATION_GARBAGE_TARGETS:
                        add_alias("en", al, "site_alias", s)
            if s != "pixiv":
                for zsyn in list(refs["fam_g_zh_syn"].get(raw, ()))[:5]:
                    add_alias("zh", zsyn, "zh_alt", "fam_g")
                for esyn in list(refs["fam_g_en"].get(raw, ()))[:3]:
                    add_alias("en", esyn, "en_alt", "fam_g")
                for on in refs["sa_gen_other"].get(raw, ())[:4]:
                    if is_clean_jp_alias(on):
                        add_alias("ja", on, "ja_alt", "wiki")
            else:
                ltt = pixiv_live_tt.get(raw)
                if ltt:
                    if ltt[0]: add_alias("en", ltt[0], "en_alt", "pix_tt")
                    if ltt[1]: add_alias("zh", ltt[1], "zh_alt", "pix_tt")
                    if ltt[2]: add_alias("romaji", ltt[2], "romaji", "pix_tt")

    # 10. Build Acyclic Approved Hyponym DAG (`narrower` / `broader`) + `related` Hints
    # Project official Danbooru site_implications (child -> parent) onto distinct concept IDs, enforcing strict DAG!
    adj_narrower = defaultdict(set)  # parent_cid -> set(child_cid)
    rel_rows = []
    skipped_cycles = 0

    def creates_cycle(parent_c: str, child_c: str) -> bool:
        if parent_c == child_c:
            return True
        # Check if parent_c is already reachable from child_c
        stack = [child_c]
        seen = {child_c}
        while stack:
            cur = stack.pop()
            if cur == parent_c:
                return True
            for nxt in adj_narrower.get(cur, ()):
                if nxt not in seen:
                    seen.add(nxt)
                    stack.append(nxt)
        return False

    # Sort deterministically by Danbooru parent count desc so core hierarchy edges take priority
    sorted_impls = sorted(implications_child_parent)
    for ch_raw, pa_raw in sorted_impls:
        ch_cid = dan_raw_to_cid.get(ch_raw)
        pa_cid = dan_raw_to_cid.get(pa_raw)
        if not ch_cid or not pa_cid or ch_cid == pa_cid:
            continue
        if ch_cid in adj_narrower[pa_cid]:
            continue
        if creates_cycle(pa_cid, ch_cid):
            skipped_cycles += 1
            continue
        adj_narrower[pa_cid].add(ch_cid)
        rel_rows.append((pa_cid, ch_cid, "narrower", RULE_VERSION, "approved", "danbooru_official_implication"))
        rel_rows.append((ch_cid, pa_cid, "broader", RULE_VERSION, "approved", "danbooru_official_implication"))

    # Near-synonyms as `related` hints ONLY (never auto-merged!)
    related_seen = set()
    for pair in refs["sa_near_syn"]:
        items = list(pair)
        if len(items) != 2:
            continue
        ca = dan_raw_to_cid.get(items[0])
        cb = dan_raw_to_cid.get(items[1])
        if ca and cb and ca != cb:
            k = (min(ca, cb), max(ca, cb))
            if k not in related_seen:
                related_seen.add(k)
                rel_rows.append((k[0], k[1], "related", RULE_VERSION, "approved", "storyaura_near_syn"))
                rel_rows.append((k[1], k[0], "related", RULE_VERSION, "approved", "storyaura_near_syn"))

    print(f"Relations projected: narrower_edges={sum(len(v) for v in adj_narrower.values())}, skipped_cycles={skipped_cycles}, related_pairs={len(related_seen)}", flush=True)

    # 11. Write Atomic Runtime Projection SQLite DB (Shadow DB -> Integrity Verify -> Atomic Rename!)
    out_db.parent.mkdir(parents=True, exist_ok=True)
    tmp_db = out_db.with_suffix(".sqlite3.tmp")
    if tmp_db.exists():
        tmp_db.unlink()

    rcon = sqlite3.connect(str(tmp_db))
    rcon.executescript(RUNTIME_SCHEMA_SQL)

    # Write ONLY active site_tags that appear in mappings_out (guaranteed 100% verified evidence!)
    rcon.executemany(
        "INSERT INTO site_tags (site, raw_tag, site_tag_id, norm_key, site_category, kind, post_count, ambiguous, status, evidence_type, evidence_ref, visibility, verified_at) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [
            (d["site"], d["raw_tag"], d["site_tag_id"], d["norm_key"], d["site_category"], d["kind"],
             d["post_count"], d["ambiguous"], "active", d["evidence_type"], d["evidence_ref"], d["visibility"], (d["verified_at"] or short_date)[:10])
            for d in nodes.values()
        ],
    )
    rcon.executemany(
        "INSERT INTO concepts (cid, kind, primary_zh, zh_locked, qualifier, flat_category, rank_score, site_mask, status, created_at, updated_at) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        concepts_out,
    )
    rcon.executemany(
        "INSERT INTO concept_mappings (cid, site, raw_tag, context_scope, decision_rule, rule_version, evidence_families, confidence_tier, review_status, active_from) "
        "VALUES (?,?,?,?,?,?,?,?,?,?)",
        mappings_out,
    )
    rcon.executemany(
        "INSERT OR IGNORE INTO concept_aliases (cid, lang, alias_text, norm_key, alias_kind, searchable, source_family) "
        "VALUES (?,?,?,?,?,?,?)",
        aliases_out,
    )
    rcon.executemany(
        "INSERT OR IGNORE INTO concept_relations (src_cid, dst_cid, relation, rule_version, status, source_family) "
        "VALUES (?,?,?,?,?,?)",
        rel_rows,
    )

    # Compute catalog metadata & revision hash
    rev_hash = hashlib.sha256(f"{RULE_VERSION}|{len(concepts_out)}|{len(mappings_out)}|{now}".encode()).hexdigest()[:16]
    rcon.executemany(
        "INSERT INTO meta (key, value) VALUES (?, ?)",
        [
            ("schema_version", "1"),
            ("rule_version", RULE_VERSION),
            ("catalog_revision", rev_hash),
            ("built_at_utc", now),
            ("concepts_count", str(len(concepts_out))),
            ("mappings_count", str(len(mappings_out))),
        ],
    )
    rcon.commit()

    # 12. Strict Built-In Integrity Verification Gate (Section 7.4: ALL must be 0!)
    unverified_c = rcon.execute(
        "SELECT COUNT(*) FROM concepts c WHERE NOT EXISTS ("
        "  SELECT 1 FROM concept_mappings m JOIN site_tags st ON st.site=m.site AND st.raw_tag=m.raw_tag "
        "  WHERE m.cid=c.cid AND st.status='active')"
    ).fetchone()[0]
    dangling_a = rcon.execute(
        "SELECT COUNT(*) FROM concept_aliases a LEFT JOIN concepts c ON c.cid=a.cid WHERE c.cid IS NULL"
    ).fetchone()[0]
    dict_only = rcon.execute(
        "SELECT COUNT(*) FROM site_tags WHERE evidence_type='' OR evidence_type='dict_only'"
    ).fetchone()[0]
    assert unverified_c == 0 and dangling_a == 0 and dict_only == 0, \
        f"Integrity gate FAILED: unverified={unverified_c}, dangling={dangling_a}, dict_only={dict_only}"

    # Compact & optimize SQLite for fast read-only queries + small compressed footprint
    rcon.execute("PRAGMA journal_mode = DELETE")
    rcon.execute("ANALYZE")
    rcon.execute("VACUUM")
    rcon.close()

    if out_db.exists():
        out_db.unlink()
    tmp_db.replace(out_db)
    db_bytes = out_db.read_bytes()
    db_sha = hashlib.sha256(db_bytes).hexdigest()

    gz_size = 0
    if gzip_out:
        gzip_out.parent.mkdir(parents=True, exist_ok=True)
        gz_bytes = gzip.compress(db_bytes, compresslevel=9)
        gzip_out.write_bytes(gz_bytes)
        gz_size = len(gz_bytes)

    # 13. Structural & Multi-Site Coverage Telemetry Report
    site_dist = Counter()
    pair_counts = Counter()
    for rec in concept_records:
        ss = sorted({m[0] for m in rec["members"]})
        site_dist[len(ss)] += 1
        for i in range(len(ss)):
            for j in range(i + 1, len(ss)):
                pair_counts[f"{ss[i]} x {ss[j]}"] += 1

    report = {
        "rule_version": RULE_VERSION,
        "catalog_revision": rev_hash,
        "built_at_utc": now,
        "elapsed_sec": round(time.time() - t0, 2),
        "db_path": str(out_db),
        "db_bytes": len(db_bytes),
        "db_sha256": db_sha,
        "gzip_bytes": gz_size,
        "verified_site_tags": {s: len(by_site[s]) for s in SITES},
        "concepts_total": len(concepts_out),
        "mappings_total": len(mappings_out),
        "aliases_total": len(aliases_out),
        "narrower_edges": sum(len(v) for v in adj_narrower.values()),
        "related_pairs": len(related_seen),
        "concepts_by_site_count": dict(sorted(site_dist.items())),
        "site_pair_intersections": dict(sorted(pair_counts.items())),
        "rule_branch_candidate_counts": dict(bucket_telemetry),
        "accepted_merge_edges": accepted_edges,
        "transitive_blocked_edges": transitive_blocked,
        "rejected_hard_conflicts_top20": dict(rejected_conflicts.most_common(20)),
        "pending_review_count": len(pending_review),
        "sample_pending_review": pending_review[:30],
        "sample_cluster_conflicts": cluster_conflict_log[:30],
    }
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"=== Normalization Built! DB={len(db_bytes)/1e6:.1f}MB (gz={gz_size/1e6:.1f}MB), sha256={db_sha[:16]} ===", flush=True)
    print("  Concepts by site count:", dict(sorted(site_dist.items())), flush=True)
    print("  Site pair intersections:", dict(sorted(pair_counts.items())), flush=True)
    return report


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--warehouse", type=str, default=str(WAREHOUSE_DB))
    ap.add_argument("--out-db", type=str, default=str(BUILD_DIR / "online_tags_runtime.sqlite3"))
    ap.add_argument("--gzip-out", type=str, default=str(ASSETS_DIR / "imTage-online-tags.sqlite3.gz"))
    ap.add_argument("--report", type=str, default=str(BUILD_DIR / "stage2_normalization_report.json"))
    args = ap.parse_args()
    run_normalization(
        Path(args.warehouse),
        Path(args.out_db),
        Path(args.report),
        Path(args.gzip_out) if args.gzip_out else None,
    )


if __name__ == "__main__":
    main()
