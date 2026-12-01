use anyhow::{Context, Result, bail};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use rustls::{
    ServerConfig,
    pki_types::{CertificateDer, PrivatePkcs8KeyDer},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    fs::File,
    ops::Deref,
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex, MutexGuard, RwLock, atomic::AtomicBool},
    time::{SystemTime, UNIX_EPOCH},
};

pub type Shared = Arc<Host>;

const DISPLAY_VERSION: &str = if cfg!(feature = "rtx4070s") {
    concat!(env!("CARGO_PKG_VERSION"), "-RTX")
} else {
    env!("CARGO_PKG_VERSION")
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TagBackend {
    Cuda,
    TensorRtMixed,
    TensorRtFp32,
    DirectMl,
    NvidiaDirectMl,
    AutoDirectMl,
}

impl TagBackend {
    pub fn parse(value: &str) -> Result<Self> {
        match value.trim() {
            "cuda" => Ok(Self::Cuda),
            "tensorrt-mixed" => Ok(Self::TensorRtMixed),
            "tensorrt-fp32" => Ok(Self::TensorRtFp32),
            "directml" => Ok(Self::DirectMl),
            "directml-nvidia" => Ok(Self::NvidiaDirectMl),
            "directml-auto" => Ok(Self::AutoDirectMl),
            _ => bail!("未知的推理后端：{value}"),
        }
    }

    pub fn key(self) -> &'static str {
        match self {
            Self::Cuda => "cuda",
            Self::TensorRtMixed => "tensorrt-mixed",
            Self::TensorRtFp32 => "tensorrt-fp32",
            Self::DirectMl => "directml",
            Self::NvidiaDirectMl => "directml-nvidia",
            Self::AutoDirectMl => "directml-auto",
        }
    }

    pub fn runtime_dir(self) -> &'static str {
        match self {
            Self::Cuda => "runtime",
            Self::TensorRtMixed | Self::TensorRtFp32 => "runtime-tensorrt",
            Self::DirectMl | Self::NvidiaDirectMl | Self::AutoDirectMl => "runtime-directml",
        }
    }

    pub fn runtime_available(self, dir: &Path) -> bool {
        let provider = match self {
            Self::Cuda => "onnxruntime_providers_cuda.dll",
            Self::TensorRtMixed | Self::TensorRtFp32 => "onnxruntime_providers_tensorrt.dll",
            Self::DirectMl | Self::NvidiaDirectMl | Self::AutoDirectMl => "DirectML.dll",
        };
        dir.join("onnxruntime.dll").is_file() && dir.join(provider).is_file()
    }
}

pub struct ReadPool {
    state: Mutex<Vec<Connection>>,
    cv: Condvar,
}

pub struct ReadGuard<'a> {
    pool: &'a ReadPool,
    conn: Option<Connection>,
}

impl Deref for ReadGuard<'_> {
    type Target = Connection;
    fn deref(&self) -> &Self::Target {
        self.conn.as_ref().expect("read connection present")
    }
}

impl Drop for ReadGuard<'_> {
    fn drop(&mut self) {
        if let Some(conn) = self.conn.take() {
            let mut list = self.pool.state.lock().unwrap_or_else(|e| e.into_inner());
            list.push(conn);
            self.pool.cv.notify_one();
        }
    }
}

impl ReadPool {
    fn open(path: &Path, size: usize) -> Result<Self> {
        let mut conns = Vec::with_capacity(size);
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        for _ in 0..size {
            let db = Connection::open_with_flags(path, flags)?;
            db.execute_batch(
                "pragma query_only=ON;
                 pragma busy_timeout=15000;
                 pragma temp_store=MEMORY;
                 pragma cache_size=-32768;
                 pragma mmap_size=268435456;",
            )?;
            conns.push(db);
        }
        Ok(Self {
            state: Mutex::new(conns),
            cv: Condvar::new(),
        })
    }

    pub fn acquire(&self) -> Result<ReadGuard<'_>> {
        let mut list = self
            .state
            .lock()
            .map_err(|_| anyhow::anyhow!("read pool poisoned"))?;
        loop {
            if let Some(conn) = list.pop() {
                return Ok(ReadGuard {
                    pool: self,
                    conn: Some(conn),
                });
            }
            list = self
                .cv
                .wait(list)
                .map_err(|_| anyhow::anyhow!("read pool poisoned"))?;
        }
    }
}

struct PatternRule {
    category: String,
    subcategory: String,
    phrases: Vec<String>,
    suffixes: Vec<String>,
    exclude: Vec<String>,
}

pub struct Taxonomy {
    pub version: String,
    pub category_order: Vec<String>,
    pub subcategory_order: HashMap<String, Vec<String>>,
    model_categories: HashMap<String, (String, String)>,
    exact: HashMap<String, Vec<(String, String)>>,
    paren_rules: Vec<(String, String, String)>,
    patterns: Vec<PatternRule>,
    fallback_parens: Vec<(String, String, String)>,
}

fn normalize_tag_key(raw: &str) -> String {
    raw.trim().to_lowercase().replace('_', " ")
}

fn strip_parens(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut depth = 0usize;
    let mut last_space = false;
    for ch in text.chars() {
        if ch == '(' {
            depth += 1;
            continue;
        }
        if ch == ')' {
            if depth > 0 {
                depth -= 1;
            }
            if !last_space && !out.is_empty() {
                out.push(' ');
                last_space = true;
            }
            continue;
        }
        if depth == 0 {
            if ch.is_whitespace() {
                if !last_space && !out.is_empty() {
                    out.push(' ');
                    last_space = true;
                }
            } else {
                out.push(ch);
                last_space = false;
            }
        }
    }
    out.trim().to_owned()
}

fn is_left_boundary(b: u8) -> bool {
    matches!(b, b' ' | b'-' | b'/')
}

fn is_right_boundary(b: u8) -> bool {
    matches!(b, b' ' | b'-' | b'/' | b'\'')
}

fn contains_phrase(text: &str, phrase: &str) -> bool {
    if phrase.is_empty() || phrase.len() > text.len() {
        return false;
    }
    let bytes = text.as_bytes();
    let plen = phrase.len();
    let mut start = 0usize;
    while let Some(rel) = text[start..].find(phrase) {
        let idx = start + rel;
        let left_ok = idx == 0 || is_left_boundary(bytes[idx - 1]);
        let right = idx + plen;
        let right_ok = right == bytes.len() || is_right_boundary(bytes[right]);
        if left_ok && right_ok {
            return true;
        }
        start = idx + 1;
    }
    false
}

fn ends_with_word(text: &str, suffix: &str) -> bool {
    if suffix.is_empty() || !text.ends_with(suffix) {
        return false;
    }
    if text.len() == suffix.len() {
        return true;
    }
    matches!(
        text.as_bytes()[text.len() - suffix.len() - 1],
        b' ' | b'-' | b'/'
    )
}

impl Taxonomy {
    pub fn from_json_str(raw: &str) -> Result<Self> {
        let doc: Value = serde_json::from_str(raw)?;
        let version = doc["version"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("imtage-tag-categories-v1")
            .to_owned();

        let mut exact: HashMap<String, Vec<(String, String)>> = HashMap::new();
        if let Some(rules) = doc["rules"].as_array() {
            for rule in rules {
                let cat = rule["category"].as_str().unwrap_or_default().to_owned();
                let sub = rule["subcategory"].as_str().unwrap_or_default().to_owned();
                if cat.is_empty() || sub.is_empty() {
                    continue;
                }
                if let Some(names) = rule["names"].as_array() {
                    for tag in names.iter().filter_map(|v| v.as_str()) {
                        let key = normalize_tag_key(tag);
                        let list = exact.entry(key).or_default();
                        let pair = (cat.clone(), sub.clone());
                        if !list.contains(&pair) {
                            list.push(pair);
                        }
                    }
                }
            }
        }

        let parse_parens = |arr: Option<&Vec<Value>>| -> Vec<(String, String, String)> {
            let mut out = Vec::new();
            if let Some(list) = arr {
                for row in list {
                    if let Some(triple) = row.as_array() {
                        if triple.len() >= 3 {
                            if let (Some(needle), Some(cat), Some(sub)) = (
                                triple[0].as_str(),
                                triple[1].as_str(),
                                triple[2].as_str(),
                            ) {
                                out.push((
                                    normalize_tag_key(needle),
                                    cat.to_owned(),
                                    sub.to_owned(),
                                ));
                            }
                        }
                    }
                }
            }
            out
        };

        let paren_rules = parse_parens(doc["paren_rules"].as_array());
        let fallback_parens = parse_parens(doc["fallback_parens"].as_array());

        let mut patterns = Vec::new();
        if let Some(list) = doc["patterns"].as_array() {
            for item in list {
                let category = item["category"].as_str().unwrap_or_default().to_owned();
                let subcategory = item["subcategory"].as_str().unwrap_or_default().to_owned();
                if category.is_empty() || subcategory.is_empty() {
                    continue;
                }
                let collect = |key: &str| -> Vec<String> {
                    item[key]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|v| v.as_str())
                        .map(normalize_tag_key)
                        .filter(|s| !s.is_empty())
                        .collect()
                };
                patterns.push(PatternRule {
                    category,
                    subcategory,
                    phrases: collect("phrases"),
                    suffixes: collect("suffixes"),
                    exclude: collect("exclude"),
                });
            }
        }

        let category_order: Vec<String> = doc["category_order"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str())
            .map(str::to_owned)
            .collect();

        let mut subcategory_order: HashMap<String, Vec<String>> = HashMap::new();
        if let Some(obj) = doc["subcategory_order"].as_object() {
            for (cat, list) in obj {
                let subs: Vec<String> = list
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|v| v.as_str())
                    .map(str::to_owned)
                    .collect();
                if !subs.is_empty() {
                    subcategory_order.insert(cat.clone(), subs);
                }
            }
        }

        let mut model_categories: HashMap<String, (String, String)> = HashMap::from([
            ("Character".into(), ("角色与作品".into(), "角色".into())),
            ("Copyright".into(), ("角色与作品".into(), "作品".into())),
            ("Quality".into(), ("画面与画风".into(), "元信息与审查".into())),
            ("Meta".into(), ("画面与画风".into(), "元信息与审查".into())),
        ]);
        if let Some(obj) = doc["model_categories"].as_object() {
            for (k, v) in obj {
                if let Some(arr) = v.as_array() {
                    if arr.len() >= 2 {
                        if let (Some(cat), Some(sub)) = (arr[0].as_str(), arr[1].as_str()) {
                            model_categories.insert(k.clone(), (cat.to_owned(), sub.to_owned()));
                        }
                    }
                }
            }
        }

        Ok(Self {
            version,
            category_order,
            subcategory_order,
            model_categories,
            exact,
            paren_rules,
            patterns,
            fallback_parens,
        })
    }

    pub fn category_rank<'a>(&self, cat: &'a str) -> (usize, &'a str) {
        if let Some(idx) = self.category_order.iter().position(|c| c == cat) {
            return (idx, cat);
        }
        if cat == "其他" {
            return (usize::MAX, cat);
        }
        (self.category_order.len(), cat)
    }

    pub fn subcategory_rank<'a>(&self, cat: &str, sub: &'a str) -> (usize, &'a str) {
        if let Some(list) = self.subcategory_order.get(cat) {
            if let Some(idx) = list.iter().position(|s| s == sub) {
                return (idx, sub);
            }
        }
        (usize::MAX, sub)
    }

    pub fn primary_category<'a>(&self, cats: &'a [(String, String)]) -> &'a str {
        cats.iter()
            .filter(|(c, _)| c != "其他")
            .min_by_key(|(c, _)| self.category_rank(c.as_str()))
            .or_else(|| cats.first())
            .map(|(c, _)| c.as_str())
            .unwrap_or("其他")
    }

    pub fn classify(&self, tag_id: &str, model_category: &str) -> Vec<(String, String)> {
        if let Some((a, b)) = self.model_categories.get(model_category) {
            return vec![(a.clone(), b.clone())];
        }

        let norm = normalize_tag_key(tag_id);
        if let Some(exact) = self.exact.get(&norm) {
            return exact.clone();
        }
        for (needle, cat, sub) in &self.paren_rules {
            if norm.contains(needle.as_str()) {
                return vec![(cat.clone(), sub.clone())];
            }
        }
        let base = strip_parens(&norm);
        if !base.is_empty() {
            for rule in &self.patterns {
                if rule.exclude.iter().any(|ex| contains_phrase(&base, ex)) {
                    continue;
                }
                if rule.phrases.iter().any(|p| contains_phrase(&base, p))
                    || rule.suffixes.iter().any(|s| ends_with_word(&base, s))
                {
                    return vec![(rule.category.clone(), rule.subcategory.clone())];
                }
            }
        }
        for (needle, cat, sub) in &self.fallback_parens {
            if norm.contains(needle.as_str()) {
                return vec![(cat.clone(), sub.clone())];
            }
        }
        vec![("其他".into(), "未分类".into())]
    }
}

pub fn sync_tag_categories_if_needed(
    db: &mut Connection,
    dict: &HashMap<String, (String, String)>,
    taxonomy: &Taxonomy,
) -> Result<bool> {
    let current = setting(db, "category_rules_version").ok();
    if current.as_deref() == Some(taxonomy.version.as_str()) {
        return Ok(false);
    }

    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let existing_model_cats: HashMap<i64, Vec<(String, String)>> = {
        let mut out: HashMap<i64, Vec<(String, String)>> = HashMap::new();
        let mut stmt = tx.prepare("select tid, cat, sub from categories")?;
        let mut rows = stmt.query([])?;
        while let Some(r) = rows.next()? {
            let tid: i64 = r.get(0)?;
            let cat: String = r.get(1)?;
            let sub: String = r.get(2)?;
            let mapped = match (cat.as_str(), sub.as_str()) {
                ("角色与作品", "角色") => Some("Character"),
                ("角色与作品", "作品") => Some("Copyright"),
                ("构图与画面属性", "质量") => Some("Quality"),
                ("构图与画面属性", "元信息") | ("画面与画风", "元信息与审查") => Some("Meta"),
                _ => None,
            };
            if let Some(mc) = mapped {
                out.insert(tid, taxonomy.classify("", mc));
            }
        }
        out
    };

    let all_tags: Vec<(i64, String)> = {
        let mut stmt = tx.prepare("select tid, id from tags")?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };

    tx.execute("delete from categories", [])?;
    {
        let mut ins =
            tx.prepare_cached("insert or ignore into categories(tid,cat,sub) values(?,?,?)")?;
        for (tid, id) in all_tags {
            let model_cat = dict.get(&id).map(|x| x.1.as_str()).unwrap_or("");
            let cs = if model_cat.is_empty() && dict.is_empty() {
                existing_model_cats
                    .get(&tid)
                    .cloned()
                    .unwrap_or_else(|| taxonomy.classify(&id, model_cat))
            } else {
                taxonomy.classify(&id, model_cat)
            };
            for (a, b) in cs {
                ins.execute(params![tid, a, b])?;
            }
        }
    }
    crate::stats::rebuild_category_stats(&tx)?;
    set(&tx, "category_rules_version", &taxonomy.version)?;
    bump(&tx)?;
    tx.commit()?;
    Ok(true)
}

pub struct Host {
    db: Mutex<Connection>,
    reads: ReadPool,
    pub data: PathBuf,
    pub worker: PathBuf,
    pub scan_cancels: Mutex<HashMap<i64, Arc<AtomicBool>>>,
    pub tagger: Arc<crate::tagging::Tagger>,
    pub thumb_rebuilder: Arc<crate::thumb_rebuild::ThumbRebuilder>,
    pub model: PathBuf,
    pub runtime: PathBuf,
    pub tag_backend: TagBackend,
    pub token: String,
    pub tls: Arc<ServerConfig>,
    pub fingerprint: String,
    pub lan_port: u16,
    pub discovery_port: u16,
    pub cert_name: String,
    pub pair: Mutex<Option<(String, i64, u8)>>,
    pub sharing: tokio::sync::watch::Sender<bool>,
    pub shutdown: tokio::sync::watch::Sender<bool>,
    pub dict: HashMap<String, (String, String)>,
    pub taxonomy: Taxonomy,
    pub aliases: HashMap<String, Vec<String>>,
    pub tag_cache: RwLock<HashMap<String, (i64, bool)>>,
    pub tid_cats: RwLock<HashMap<i64, Vec<(String, String)>>>,
    pub folder_tags_cache: Mutex<VecDeque<(String, Value)>>,
    pub pack_writer: Mutex<crate::import::PackWriter>,
    pub verified_model_stamp: Mutex<Option<(u64, i64)>>,
    pub preview_cache: crate::preview::PreviewCache,
    _lock: File,
}

pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
pub fn secret() -> String {
    hex::encode(rand::random::<[u8; 32]>())
}
pub fn digest(s: &str) -> String {
    hex::encode(Sha256::digest(s.as_bytes()))
}
pub fn setting(db: &Connection, key: &str) -> Result<String> {
    Ok(db.query_row("select val from settings where key=?", [key], |r| r.get(0))?)
}
pub fn set(db: &Connection, key: &str, val: &str) -> Result<()> {
    db.execute(
        "insert into settings(key,val) values(?1,?2) on conflict(key) do update set val=excluded.val",
        params![key, val],
    )?;
    Ok(())
}
pub fn revision(db: &Connection) -> Result<i64> {
    Ok(setting(db, "revision")?.parse()?)
}
pub fn bump(db: &Connection) -> Result<i64> {
    db.execute(
        "update settings set val=cast(val as integer)+1 where key='revision'",
        [],
    )?;
    revision(db)
}

pub fn configure_write_db(db: &Connection) -> Result<()> {
    db.execute_batch(
        "pragma journal_mode=WAL;
         pragma synchronous=NORMAL;
         pragma busy_timeout=15000;
         pragma temp_store=MEMORY;
         pragma cache_size=-65536;
         pragma wal_autocheckpoint=4000;
         pragma foreign_keys=ON;",
    )?;
    Ok(())
}

fn ensure_column(db: &Connection, table: &str, column: &str, definition: &str) -> Result<()> {
    let mut stmt = db.prepare(&format!("pragma table_info({table})"))?;
    let exists = stmt
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?
        .iter()
        .any(|name| name == column);
    if !exists {
        db.execute(
            &format!("alter table {table} add column {column} {definition}"),
            [],
        )?;
    }
    Ok(())
}

pub fn migrate_if_needed(db: &mut Connection) -> Result<()> {
    let user_version: i64 = db.query_row("pragma user_version", [], |r| r.get(0))?;
    let has_photos: bool = db.query_row(
        "select exists(select 1 from sqlite_master where type='table' and name='photos')",
        [],
        |r| r.get(0),
    )?;
    if !has_photos {
        db.execute_batch(include_str!("schema.sql"))?;
        db.execute_batch("pragma user_version=3;")?;
        return Ok(());
    }
    if user_version < 2 {
        ensure_column(db, "sources", "removed", "integer not null default 0")?;
        ensure_column(db, "sources", "removed_at", "integer not null default 0")?;
        ensure_column(db, "photos", "archived", "integer not null default 0")?;
        ensure_column(db, "photos", "sha256", "text not null default ''")?;
        ensure_column(db, "photos", "cl_error", "text not null default ''")?;
        ensure_column(db, "photos", "scan_epoch", "integer not null default 0")?;
        ensure_column(db, "photos", "thumb_spec", "integer not null default 1")?;
        ensure_column(db, "tasks", "total", "integer not null default 0")?;
        ensure_column(db, "tasks", "restored", "integer not null default 0")?;
        ensure_column(db, "tasks", "phase", "text not null default 'done'")?;
        ensure_column(db, "tasks", "started_at", "integer not null default 0")?;
        ensure_column(db, "tasks", "finished_at", "integer not null default 0")?;

        // Check whether tags is still v0 (text primary key, no tid column)
        let has_tid: bool = db
            .prepare("pragma table_info(tags)")?
            .query_map([], |r| r.get::<_, String>(1))?
            .collect::<rusqlite::Result<Vec<_>>>()?
            .iter()
            .any(|name| name == "tid");

        db.execute_batch("pragma foreign_keys=OFF;")?;
        {
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            tx.execute_batch(
                "drop view if exists effective;
                 drop table if exists random_items;
                 drop table if exists random_sessions;
                 drop table if exists covers;",
            )?;
            if !has_tid {
                tx.execute_batch(
                    "alter table tags rename to tags_v0;
                     alter table categories rename to categories_v0;
                     alter table assignments rename to assignments_v0;",
                )?;
            }
            tx.execute_batch(include_str!("schema.sql"))?;
            if !has_tid {
                tx.execute_batch(
                    "insert into tags(id,name,aliases,hidden,bookmark,version)
                     select id,name,aliases,hidden,bookmark,version from tags_v0 order by rowid;
                     insert or ignore into categories(tid,cat,sub)
                     select t.tid,c.cat,c.sub from categories_v0 c join tags t on t.id=c.tag;
                     insert into assignments(photo,tid,score_q,manual,weight_q)
                     select a.photo, t.tid,
                            case when a.score is null then null else cast(round(min(1.0, max(0.0, a.score)) * 10000.0) as integer) end,
                            a.manual,
                            case
                              when a.manual=1 then 10001
                              when a.manual=0 and a.score is not null then cast(round(min(1.0, max(0.0, a.score)) * 10000.0) as integer)
                              else null
                            end
                     from assignments_v0 a
                     join tags t on t.id=a.tag
                     where exists(select 1 from photos p where p.id=a.photo);
                     drop table assignments_v0;
                     drop table categories_v0;
                     drop table tags_v0;",
                )?;
            }
            tx.execute(
                "insert into photos_name_fts(photos_name_fts) values('rebuild')",
                [],
            )?;
            crate::stats::rebuild_all_stats(&tx)?;
            tx.execute_batch("pragma user_version=3;")?;
            tx.commit()?;
        }
        db.execute_batch("pragma foreign_keys=ON;")?;
        let _ = db.execute_batch("vacuum;");
        configure_write_db(db)?;
    } else if user_version < 3 {
        ensure_column(db, "photos", "thumb_spec", "integer not null default 1")?;
        db.execute_batch(include_str!("schema.sql"))?;
        db.execute_batch("pragma user_version=3;")?;
    } else {
        db.execute_batch(include_str!("schema.sql"))?;
    }
    Ok(())
}

impl Host {
    pub fn db(&self) -> Result<MutexGuard<'_, Connection>> {
        self.db
            .lock()
            .map_err(|_| anyhow::anyhow!("database lock poisoned"))
    }

    pub fn read_db(&self) -> Result<ReadGuard<'_>> {
        self.reads.acquire()
    }

    pub fn checkpoint_passive(&self) {
        if let Ok(db) = self.db() {
            let _ = db.execute_batch("pragma wal_checkpoint(PASSIVE);");
        }
    }

    pub fn lock_data_dir(data: &Path) -> Result<File> {
        std::fs::create_dir_all(data)?;
        let lock = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(data.join("host.lock"))?;
        lock.try_lock()
            .context("another host already owns the data directory")?;
        Ok(lock)
    }

    pub fn open_with_lock(
        lock: File,
        data: PathBuf,
        worker: PathBuf,
        model: PathBuf,
        runtime: PathBuf,
        tag_backend: TagBackend,
        lan_port: u16,
        discovery_port: u16,
    ) -> Result<Shared> {
        let file = data.join("rust-library.sqlite3");
        let mut db = Connection::open(&file)?;
        configure_write_db(&db)?;
        migrate_if_needed(&mut db)?;
        db.execute(
            "update tasks set state='interrupted', phase='interrupted', error='主机已重启，请重新扫描来源', finished_at=? where state in ('queued','counting','running')",
            [now()],
        )?;
        let token_path = data.join("local-token");
        let token = match std::fs::read_to_string(&token_path) {
            Ok(x) => x.trim().to_string(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let t = secret();
                std::fs::write(token_path, &t)?;
                t
            }
            Err(e) => return Err(e.into()),
        };
        if token.len() != 64 {
            bail!("invalid local credential")
        }
        let tx = db.transaction()?;
        let identity: Option<(Vec<u8>, Vec<u8>)> = tx
            .query_row("select cert,key from identity where id=1", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .optional()?;
        let (cert, key) = if let Some(x) = identity {
            x
        } else {
            let key = rcgen::KeyPair::generate()?;
            let cp = rcgen::CertificateParams::new(vec![
                "imtage.local".to_string(),
                "localhost".to_string(),
                "127.0.0.1".to_string(),
            ])?;
            let cert = cp.self_signed(&key)?.der().to_vec();
            let key = key.serialize_der();
            tx.execute("insert into identity values(1,?,?)", params![cert, key])?;
            (cert, key)
        };
        tx.commit()?;
        crate::import::audit_packs(&mut db, &data)?;

        let mut dict = HashMap::new();
        let dict_path = std::env::var_os("IMTAGE_TAG_DICTIONARY")
            .map(PathBuf::from)
            .or_else(|| {
                std::env::current_exe()
                    .ok()?
                    .parent()
                    .map(|p| p.join("models/cl/imTage-cl-tagger-v2-zh.csv"))
            });
        let fallback = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../imTage-assets/imTage-tag-zh/imTage-cl-tagger-v2-zh.csv");
        if let Some(path) = dict_path
            .filter(|p| p.is_file())
            .or_else(|| fallback.is_file().then_some(fallback))
        {
            let mut csv = csv::Reader::from_path(path)?;
            for record in csv.records() {
                let r = record?;
                if r.len() >= 5 {
                    dict.insert(r[1].to_owned(), (r[4].to_owned(), r[3].to_owned()));
                }
            }
        }
        let taxonomy = Taxonomy::from_json_str(include_str!(
            "../../../../imTage-assets/imTage-tag-categories.json"
        ))?;
        let aliasfile: Value = serde_json::from_str(include_str!(
            "../../../../imTage-assets/imTage-tag-aliases.json"
        ))?;
        let aliases = serde_json::from_value(aliasfile["aliases"].clone())?;

        sync_tag_categories_if_needed(&mut db, &dict, &taxonomy)?;

        let mut tag_cache_map = HashMap::new();
        {
            let mut stmt = db.prepare("select tid, id, hidden from tags")?;
            let mut rows = stmt.query([])?;
            while let Some(r) = rows.next()? {
                let tid: i64 = r.get(0)?;
                let id: String = r.get(1)?;
                let hidden: bool = r.get::<_, i64>(2)? != 0;
                tag_cache_map.insert(id, (tid, hidden));
            }
        }
        let mut tid_cats_map: HashMap<i64, Vec<(String, String)>> = HashMap::new();
        {
            let mut stmt = db.prepare("select tid, cat, sub from categories")?;
            let mut rows = stmt.query([])?;
            while let Some(r) = rows.next()? {
                tid_cats_map
                    .entry(r.get(0)?)
                    .or_default()
                    .push((r.get(1)?, r.get(2)?));
            }
        }

        let initial_next_pack = setting(&db, "next_pack")
            .ok()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        let reads = ReadPool::open(&file, 6)?;

        let fingerprint = hex::encode(Sha256::digest(&cert));
        let tls = ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(
                vec![CertificateDer::from(cert)],
                PrivatePkcs8KeyDer::from(key).into(),
            )?;
        let sharing = tokio::sync::watch::channel(setting(&db, "sharing")? == "1").0;
        let shutdown = tokio::sync::watch::channel(false).0;
            let preview_cache = crate::preview::PreviewCache::new(data.join("preview-cache"));
            Ok(Arc::new(Host {
            db: Mutex::new(db),
            reads,
            scan_cancels: Mutex::new(HashMap::new()),
            tagger: Arc::new(crate::tagging::Tagger::new()),
            thumb_rebuilder: Arc::new(crate::thumb_rebuild::ThumbRebuilder::new()),
            data,
            worker,
            model,
            runtime,
            tag_backend,
            token,
            tls: Arc::new(tls),
            fingerprint,
            lan_port,
            discovery_port,
            cert_name: "imTage".into(),
            sharing,
            shutdown,
            pair: Mutex::new(None),
            dict,
            taxonomy,
            aliases,
            tag_cache: RwLock::new(tag_cache_map),
            tid_cats: RwLock::new(tid_cats_map),
            folder_tags_cache: Mutex::new(VecDeque::with_capacity(16)),
            pack_writer: Mutex::new(crate::import::PackWriter::new(initial_next_pack)),
            verified_model_stamp: Mutex::new(None),
            preview_cache,
            _lock: lock,
        }))
    }

    #[allow(dead_code)]
    pub fn open(
        data: PathBuf,
        worker: PathBuf,
        model: PathBuf,
        runtime: PathBuf,
        lan_port: u16,
        discovery_port: u16,
    ) -> Result<Shared> {
        let lock = Self::lock_data_dir(&data)?;
        Self::open_with_lock(lock, data, worker, model, runtime, TagBackend::Cuda, lan_port, discovery_port)
    }

    pub fn categories_for_tid(
        &self,
        db: &Connection,
        tid: i64,
    ) -> Result<Vec<(String, String)>> {
        if let Some(cached) = self.tid_cats.read().unwrap().get(&tid) {
            return Ok(cached.clone());
        }
        let mut stmt = db.prepare_cached("select cat, sub from categories where tid=?")?;
        let rows = stmt
            .query_map([tid], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if db.is_autocommit() {
            self.tid_cats.write().unwrap().insert(tid, rows.clone());
        }
        Ok(rows)
    }

    /// Registers a tag inside `db` (which may be an uncommitted transaction), returning its `tid`.
    /// When `db` is an uncommitted transaction, call `cache_tags_from_db` after committing so
    /// rolled-back transactions cannot pollute the in-memory caches.
    pub fn register_tag(&self, db: &Connection, name: &str, category: &str) -> Result<i64> {
        if let Some(&(tid, _)) = self.tag_cache.read().unwrap().get(name) {
            return Ok(tid);
        }
        if let Some(tid) = db
            .query_row("select tid from tags where id=?", [name], |r| r.get::<_, i64>(0))
            .optional()?
        {
            if db.is_autocommit() {
                let _ = self.cache_tags_from_db(db, &[name.to_owned()]);
            }
            return Ok(tid);
        }
        let zh = self
            .dict
            .get(name)
            .map(|x| x.0.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(name);
        let cat = self
            .dict
            .get(name)
            .map(|x| x.1.as_str())
            .unwrap_or(category);
        let aliases = self
            .aliases
            .get(name)
            .map(|a| a.join(" "))
            .unwrap_or_default();
        let hidden = cat == "Rating";
        db.execute(
            "insert or ignore into tags(id,name,aliases,hidden) values(?,?,?,?)",
            params![name, zh, aliases, hidden],
        )?;
        let tid: i64 = db.query_row("select tid from tags where id=?", [name], |r| r.get(0))?;
        let cs = self.taxonomy.classify(name, cat);
        for (a, b) in &cs {
            db.execute(
                "insert or ignore into categories(tid,cat,sub) values(?,?,?)",
                params![tid, a, b],
            )?;
        }
        db.execute("insert or ignore into tag_stats(tid) values(?)", [tid])?;
        if db.is_autocommit() {
            self.tag_cache
                .write()
                .unwrap()
                .insert(name.to_owned(), (tid, hidden));
            self.tid_cats.write().unwrap().insert(tid, cs);
        }
        Ok(tid)
    }

    pub fn cache_tags_from_db(&self, db: &Connection, names: &[String]) -> Result<()> {
        if names.is_empty() {
            return Ok(());
        }
        let mut t_stmt = db.prepare_cached("select tid, hidden from tags where id=?")?;
        let mut c_stmt = db.prepare_cached("select cat, sub from categories where tid=?")?;
        let mut t_map = self.tag_cache.write().unwrap();
        let mut c_map = self.tid_cats.write().unwrap();
        for name in names {
            if t_map.contains_key(name) {
                continue;
            }
            if let Some((tid, hidden)) = t_stmt
                .query_row([name], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)? != 0)))
                .optional()?
            {
                t_map.insert(name.clone(), (tid, hidden));
                let cats = c_stmt
                    .query_map([tid], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                c_map.insert(tid, cats);
            }
        }
        Ok(())
    }

    pub fn cached_folder_tags(&self, key: &str) -> Option<Value> {
        let mut cache = self.folder_tags_cache.lock().unwrap();
        if let Some(pos) = cache.iter().position(|(k, _)| k == key) {
            let entry = cache.remove(pos).unwrap();
            let val = entry.1.clone();
            cache.push_back(entry);
            return Some(val);
        }
        None
    }

    pub fn put_folder_tags(&self, key: String, val: Value) {
        let mut cache = self.folder_tags_cache.lock().unwrap();
        if let Some(pos) = cache.iter().position(|(k, _)| k == &key) {
            cache.remove(pos);
        } else if cache.len() >= 16 {
            cache.pop_front();
        }
        cache.push_back((key, val));
    }

    pub fn cl_details(&self) -> (bool, bool, bool) {
        let model = self.model.join("model.onnx").is_file()
            && self.model.join("model.onnx.data").is_file()
            && self.model.join("model_vocabulary.json").is_file();
        let runtime = self.tag_backend.runtime_available(&self.runtime);
        let worker = self.worker.is_file();
        (model, runtime, worker)
    }

    pub fn cl_ready(&self) -> bool {
        let (model, runtime, worker) = self.cl_details();
        model && runtime && worker
    }

    pub fn status(&self) -> Result<Value> {
        let db = self.read_db()?;
        let counts: (i64, i64, i64, i64, i64) = db.query_row(
            "select coalesce((select sum(fs.active_count) from folder_stats fs join folders f on f.id=fs.folder join sources s on s.id=f.source where s.removed=0),0),
                    (select count(*) from sources where removed=0),
                    coalesce((select sum(fs.trash_count) from folder_stats fs join folders f on f.id=fs.folder join sources s on s.id=f.source where s.removed=0),0),
                    coalesce((select sum(archived_count) from folder_stats),0),
                    (select count(*) from tasks where state in ('queued','counting','running'))",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )?;
        let devices = db
            .prepare("select id,name from devices order by rowid desc")?
            .query_map([], |r| {
                Ok(json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?}))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let pack_bytes = std::fs::read_dir(self.data.join("packs"))
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| e.metadata().ok())
            .map(|m| m.len())
            .sum::<u64>();
        let preview_bytes = std::fs::read_dir(self.data.join("preview-cache"))
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| e.metadata().ok())
            .map(|m| m.len())
            .sum::<u64>();
        let db_bytes = [
            self.data.join("rust-library.sqlite3"),
            self.data.join("rust-library.sqlite3-wal"),
        ]
        .into_iter()
        .filter_map(|p| std::fs::metadata(p).ok().map(|m| m.len()))
        .sum::<u64>();
        let tagging = self.tagger.brief(&db)?;
        let thumb_rebuild = self.thumb_rebuilder.brief(&db, &self.data)?;
        Ok(json!({
            "version": DISPLAY_VERSION,
            "photoCount": counts.0,
            "sourceCount": counts.1,
            "trashCount": counts.2,
            "archivedCount": counts.3,
            "activeScans": counts.4,
            "sharing": setting(&db, "sharing")? == "1",
            "keepRunning": setting(&db, "keepRunning")? == "1",
            "dataDir": self.data,
            "packBytes": pack_bytes,
            "previewBytes": preview_bytes,
            "dbBytes": db_bytes,
            "clReady": self.cl_ready(),
            "vectorReady": false,
            "tagging": tagging,
            "thumbRebuild": thumb_rebuild,
            "devices": devices,
            "port": self.lan_port,
            "fingerprint": self.fingerprint,
            "revision": revision(&db)?,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn load_taxonomy() -> Taxonomy {
        Taxonomy::from_json_str(include_str!(
            "../../../../imTage-assets/imTage-tag-categories.json"
        ))
        .expect("taxonomy json valid")
    }

    #[test]
    fn taxonomy_handles_normalization_nsfw_and_guards() {
        let tax = load_taxonomy();
        assert_eq!(
            tax.classify("long_hair", "General"),
            vec![("人物外貌".into(), "发型".into())]
        );
        assert_eq!(
            tax.classify("long hair", "General"),
            vec![("人物外貌".into(), "发型".into())]
        );
        assert_eq!(
            tax.classify("cum", "General"),
            vec![("性爱行为".into(), "体液".into())]
        );
        assert_eq!(
            tax.classify("fellatio", "General"),
            vec![("性爱行为".into(), "口交与手足乳交".into())]
        );
        assert_eq!(
            tax.classify("bondage", "General"),
            vec![("调教束缚".into(), "捆绑与拘束".into())]
        );
        assert_eq!(
            tax.classify("bar censor", "General"),
            vec![("画面与画风".into(), "元信息与审查".into())]
        );
        assert_eq!(
            tax.classify("ahegao", "General"),
            vec![("性爱行为".into(), "情欲神态".into())]
        );
        assert_eq!(
            tax.classify("nipples", "General"),
            vec![("身体部位".into(), "胸部".into())]
        );
        assert_eq!(
            tax.classify("pussy", "General"),
            vec![("身体部位".into(), "私密部位".into())]
        );
        assert_eq!(
            tax.classify("nude", "General"),
            vec![("内衣与裸露".into(), "全裸与半裸".into())]
        );
        assert_eq!(
            tax.classify("bikini", "General"),
            vec![("内衣与裸露".into(), "泳装".into())]
        );
        assert_eq!(
            tax.classify("thighhighs", "General"),
            vec![("内衣与裸露".into(), "袜与腿饰".into())]
        );
        assert_eq!(
            tax.classify("feet", "General"),
            vec![("身体部位".into(), "足部".into())]
        );
        assert_eq!(
            tax.classify("armpits", "General"),
            vec![("身体部位".into(), "腋下与腰腹".into())]
        );
        assert_eq!(
            tax.classify("0109 (artist)", "General"),
            vec![("角色与作品".into(), "画师与创作者".into())]
        );
        assert_eq!(
            tax.classify("analog clock", "General"),
            vec![("物品".into(), "日用家具".into())]
        );
        assert_eq!(
            tax.classify("peacock", "General"),
            vec![("物品".into(), "动物".into())]
        );
        assert_eq!(
            tax.classify("chicken breast", "General"),
            vec![("物品".into(), "食物饮品".into())]
        );
        assert_eq!(
            tax.classify("cumberland", "General"),
            vec![("其他".into(), "未分类".into())]
        );
        assert_eq!(
            tax.classify("assassin", "General"),
            vec![("服装配饰".into(), "制服与扮装".into())]
        );
        assert_eq!(
            tax.classify("masterpiece", "Quality"),
            vec![("画面与画风".into(), "元信息与审查".into())]
        );
        assert_eq!(
            tax.classify("highres", "Meta"),
            vec![("画面与画风".into(), "元信息与审查".into())]
        );
    }

    #[test]
    fn sync_tag_categories_migrates_legacy_db_and_rebuilds_stats() -> Result<()> {
        let mut db = Connection::open_in_memory()?;
        configure_write_db(&db)?;
        migrate_if_needed(&mut db)?;
        db.execute(
            "insert into sources(id,path,label,auto_tag,auto_vector) values(1,'d:/s','s',1,0)",
            [],
        )?;
        db.execute("insert into folders(id,source,rel) values(1,1,'a')", [])?;
        db.execute(
            "insert into photos(id,folder,path,name,width,height,bytes,format,mtime,imported,version,thumb_version,cl_done)
             values(1,1,'d:/s/a/1.jpg','1.jpg',100,100,10,'jpg',1,100,1,1,1)",
            [],
        )?;
        db.execute(
            "insert into tags(tid,id,name) values(1,'cum','精液'),(2,'miku','初音未来'),(3,'highres','高分辨率')",
            [],
        )?;
        db.execute(
            "insert into categories(tid,cat,sub) values(1,'其他','未分类'),(2,'角色与作品','角色'),(3,'构图与画面属性','元信息')",
            [],
        )?;
        db.execute(
            "insert into assignments(photo,tid,score_q,manual,weight_q) values(1,1,9000,0,9000),(1,2,9500,0,9500),(1,3,9200,0,9200)",
            [],
        )?;

        let tax = load_taxonomy();
        let mut dict = HashMap::new();
        dict.insert("cum".into(), ("精液".into(), "General".into()));
        dict.insert("miku".into(), ("初音未来".into(), "Character".into()));
        dict.insert("highres".into(), ("高分辨率".into(), "Meta".into()));

        assert!(sync_tag_categories_if_needed(&mut db, &dict, &tax)?);
        assert!(!sync_tag_categories_if_needed(&mut db, &dict, &tax)?);

        let cum_cat: (String, String) = db.query_row(
            "select cat, sub from categories where tid=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(cum_cat, ("性爱行为".into(), "体液".into()));

        let miku_cat: (String, String) = db.query_row(
            "select cat, sub from categories where tid=2",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(miku_cat, ("角色与作品".into(), "角色".into()));

        let meta_cat: (String, String) = db.query_row(
            "select cat, sub from categories where tid=3",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(meta_cat, ("画面与画风".into(), "元信息与审查".into()));

        let stat_cnt: i64 = db.query_row(
            "select photo_count from category_stats where cat='性爱行为' and sub='体液'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(stat_cnt, 1);
        assert_eq!(setting(&db, "category_rules_version")?, tax.version);
        Ok(())
    }
}
