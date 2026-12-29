use anyhow::{Context, Result, bail};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use rustls::{
    ServerConfig,
    pki_types::{CertificateDer, PrivatePkcs8KeyDer},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::File,
    ops::Deref,
    path::{Path, PathBuf},
    sync::{
        Arc, Condvar, Mutex, MutexGuard, OnceLock, RwLock,
        atomic::{AtomicBool, AtomicI64, Ordering},
    },
    time::{SystemTime, UNIX_EPOCH},
};

pub type Shared = Arc<Host>;
pub const CURRENT_SCHEMA_VERSION: i64 = 11;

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

struct ReadPoolState {
    idle: Vec<Connection>,
    opened: usize,
}

pub struct ReadPool {
    path: PathBuf,
    max: usize,
    state: Mutex<ReadPoolState>,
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
            let mut st = self.pool.state.lock().unwrap_or_else(|e| e.into_inner());
            st.idle.push(conn);
            self.pool.cv.notify_one();
        }
    }
}

impl ReadPool {
    fn open_one(path: &Path) -> Result<Connection> {
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let db = Connection::open_with_flags(path, flags)?;
        db.set_prepared_statement_cache_capacity(128);
        db.execute_batch(
            "pragma query_only=ON;
             pragma busy_timeout=15000;
             pragma temp_store=MEMORY;
             pragma cache_size=-32768;
             pragma mmap_size=268435456;",
        )?;
        Ok(db)
    }

    fn open(path: &Path, max: usize) -> Result<Self> {
        // Open only 1 connection at boot for fast startup; expand lazily up to `max` under load.
        let first = Self::open_one(path)?;
        let mut idle = Vec::with_capacity(max);
        idle.push(first);
        Ok(Self {
            path: path.to_path_buf(),
            max: max.max(1),
            state: Mutex::new(ReadPoolState { idle, opened: 1 }),
            cv: Condvar::new(),
        })
    }

    pub fn acquire(&self) -> Result<ReadGuard<'_>> {
        let mut st = self
            .state
            .lock()
            .map_err(|_| anyhow::anyhow!("read pool poisoned"))?;
        loop {
            if let Some(conn) = st.idle.pop() {
                return Ok(ReadGuard { pool: self, conn: Some(conn) });
            }
            if st.opened < self.max {
                st.opened += 1;
                drop(st);
                match Self::open_one(&self.path) {
                    Ok(conn) => return Ok(ReadGuard { pool: self, conn: Some(conn) }),
                    Err(err) => {
                        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                        st.opened -= 1;
                        self.cv.notify_one();
                        return Err(err);
                    }
                }
            }
            st = self
                .cv
                .wait(st)
                .map_err(|_| anyhow::anyhow!("read pool poisoned"))?;
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TagDictEntry {
    pub zh: String,
    pub model_category: String,
    pub category: String,
    pub subcategory: String,
}

pub fn load_tag_dict_from_path(path: &Path) -> Result<(HashMap<String, TagDictEntry>, String)> {
    load_tag_dict_inner(path, true)
}

fn load_tag_dict_inner(
    path: &Path,
    need_hash: bool,
) -> Result<(HashMap<String, TagDictEntry>, String)> {
    let bytes = std::fs::read(path)?;
    let short_hash = if need_hash {
        hex::encode(Sha256::digest(&bytes))[..12].to_owned()
    } else {
        String::new()
    };
    let mut dict = HashMap::with_capacity(110_000);
    let mut csv = csv::Reader::from_reader(bytes.as_slice());
    let mut r = csv::StringRecord::new();
    while csv.read_record(&mut r)? {
        if r.len() >= 6 {
            dict.insert(
                r[1].to_owned(),
                TagDictEntry {
                    zh: r[3].to_owned(),
                    model_category: r[2].to_owned(),
                    category: r[4].to_owned(),
                    subcategory: r[5].to_owned(),
                },
            );
        }
    }
    Ok((dict, short_hash))
}

fn file_stamp_str(path: &Path) -> Option<String> {
    let meta = path.metadata().ok()?;
    let mtime = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_nanos();
    Some(format!("{}:{mtime}", meta.len()))
}

fn normalize_tag_key(raw: &str) -> String {
    raw.trim().to_lowercase().replace('_', " ")
}

pub fn lookup_dict<'a>(
    dict: &'a HashMap<String, TagDictEntry>,
    tag_id: &str,
) -> Option<&'a TagDictEntry> {
    if let Some(entry) = dict.get(tag_id) {
        return Some(entry);
    }
    let norm = normalize_tag_key(tag_id);
    if norm != tag_id {
        return dict.get(&norm);
    }
    None
}

pub struct Taxonomy {
    pub version: String,
    pub category_order: Vec<String>,
    pub subcategory_order: HashMap<String, Vec<String>>,
    model_categories: HashMap<String, (String, String)>,
}

impl Taxonomy {
    pub fn from_json_str(raw: &str) -> Result<Self> {
        let doc: Value = serde_json::from_str(raw)?;
        let version = doc["version"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("imtage-tag-categories-v4-nsfw")
            .to_owned();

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

        let mut model_categories: HashMap<String, (String, String)> = HashMap::new();
        if let Some(obj) = doc["model_categories"].as_object() {
            for (k, v) in obj {
                if let Some(arr) = v.as_array()
                    && arr.len() >= 2
                    && let (Some(cat), Some(sub)) = (arr[0].as_str(), arr[1].as_str())
                {
                    model_categories.insert(k.clone(), (cat.to_owned(), sub.to_owned()));
                }
            }
        }

        Ok(Self {
            version,
            category_order,
            subcategory_order,
            model_categories,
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
        if let Some(list) = self.subcategory_order.get(cat)
            && let Some(idx) = list.iter().position(|s| s == sub)
        {
            return (idx, sub);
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

    pub fn classify(
        &self,
        tag_id: &str,
        model_category: &str,
        dict: &HashMap<String, TagDictEntry>,
    ) -> Vec<(String, String)> {
        if let Some(entry) = lookup_dict(dict, tag_id)
            && !entry.category.is_empty()
        {
            return vec![(entry.category.clone(), entry.subcategory.clone())];
        }
        if let Some((a, b)) = self.model_categories.get(model_category) {
            return vec![(a.clone(), b.clone())];
        }
        vec![("其他".into(), String::new())]
    }
}

pub fn sync_tag_categories_if_needed(
    db: &mut Connection,
    dict: &HashMap<String, TagDictEntry>,
    taxonomy: &Taxonomy,
    dict_hash: &str,
) -> Result<bool> {
    let sync_version = if dict_hash.is_empty() {
        taxonomy.version.clone()
    } else {
        format!("{}:{}", taxonomy.version, dict_hash)
    };
    let current = setting(db, "category_rules_version").ok();
    if current.as_deref() == Some(sync_version.as_str()) {
        return Ok(false);
    }

    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let existing_model_cats: HashMap<i64, Vec<(String, String)>> = if dict.is_empty() {
        let mut out: HashMap<i64, Vec<(String, String)>> = HashMap::new();
        let mut stmt = tx.prepare("select tid, cat, sub from categories")?;
        let mut rows = stmt.query([])?;
        while let Some(r) = rows.next()? {
            let tid: i64 = r.get(0)?;
            let cat: String = r.get(1)?;
            let sub: String = r.get(2)?;
            let mapped = match (cat.as_str(), sub.as_str()) {
                ("角色与作品", "角色") | ("角色作品", _) => Some("Character"),
                ("角色与作品", "作品") => Some("Copyright"),
                ("构图与画面属性", "质量") | ("元信息", "画质") => Some("Quality"),
                ("构图与画面属性", "元信息")
                | ("画面与画风", "元信息与审查")
                | ("元信息", _) => Some("Meta"),
                _ => None,
            };
            if let Some(mc) = mapped {
                out.insert(tid, taxonomy.classify("", mc, dict));
            }
        }
        out
    } else {
        HashMap::new()
    };

    let all_tags: Vec<(i64, String, String)> = {
        let mut stmt = tx.prepare("select tid, id, name from tags")?;
        stmt.query_map([], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?
    };

    if !dict.is_empty() {
        let mut upd_name =
            tx.prepare_cached("update tags set name=?, version=version+1 where tid=?")?;
        for (tid, id, old_name) in &all_tags {
            if let Some(entry) = lookup_dict(dict, id)
                && !entry.zh.is_empty()
                && entry.zh != *old_name
            {
                upd_name.execute(params![entry.zh, tid])?;
            }
        }
    }

    tx.execute("delete from categories", [])?;
    {
        let mut ins =
            tx.prepare_cached("insert or ignore into categories(tid,cat,sub) values(?,?,?)")?;
        for (tid, id, _) in all_tags {
            let model_cat = lookup_dict(dict, &id)
                .map(|x| x.model_category.as_str())
                .unwrap_or("");
            let cs = if model_cat.is_empty() && dict.is_empty() {
                existing_model_cats
                    .get(&tid)
                    .cloned()
                    .unwrap_or_else(|| taxonomy.classify(&id, model_cat, dict))
            } else {
                taxonomy.classify(&id, model_cat, dict)
            };
            for (a, b) in cs {
                ins.execute(params![tid, a, b])?;
            }
        }
    }
    crate::stats::rebuild_category_stats(&tx)?;
    set(&tx, "category_rules_version", &sync_version)?;
    bump(&tx)?;
    tx.commit()?;
    Ok(true)
}

#[derive(Default)]
pub struct PageCache<T, const CAP: usize>(Mutex<hashlink::LinkedHashMap<String, T>>);

impl<T: Clone, const CAP: usize> PageCache<T, CAP> {
    pub fn get(&self, key: &str) -> Option<T> {
        self.0.lock().unwrap().to_back(key).map(|value| value.clone())
    }

    pub fn put(&self, key: String, value: T) {
        let mut entries = self.0.lock().unwrap();
        entries.insert(key, value);
        if entries.len() > CAP {
            entries.pop_front();
        }
    }
}

pub type RandomRanksCache = Option<(String, Arc<Vec<(u64, i64)>>)>;
pub type TidCategoriesMap = HashMap<i64, Arc<[(String, String)]>>;
pub type FolderSubtreesCache = (i64, HashMap<i64, Arc<[i64]>>);

pub struct Host {
    db: Mutex<Connection>,
    reads: ReadPool,
    pub data: PathBuf,
    pub worker: PathBuf,
    pub scan_cancels: Mutex<HashMap<i64, Arc<AtomicBool>>>,
    pub tagger: Arc<crate::tagging::Tagger>,
    pub model: PathBuf,
    pub runtime: PathBuf,
    pub tag_backend: TagBackend,
    pub token: String,
    tls_cert: Vec<u8>,
    tls_key: Vec<u8>,
    tls: OnceLock<Arc<ServerConfig>>,
    pub fingerprint: String,
    pub lan_port: u16,
    pub discovery_port: u16,
    pub cert_name: String,
    pub pair: Mutex<Option<(String, i64, u8)>>,
    pub sharing: tokio::sync::watch::Sender<bool>,
    pub keep_running: AtomicBool,
    pub shutdown: tokio::sync::watch::Sender<bool>,
    dict_path: Option<PathBuf>,
    dict: OnceLock<HashMap<String, TagDictEntry>>,
    pub taxonomy: Taxonomy,
    pub aliases: HashMap<String, Vec<String>>,
    pub tag_cache: RwLock<HashMap<String, i64>>,
    pub tid_cats: RwLock<TidCategoriesMap>,
    pub device_tokens: RwLock<HashMap<String, String>>,
    pub pack_readers: RwLock<HashMap<i64, (Arc<File>, u64)>>,
    pub rev: AtomicI64,
    pub tag_rev: AtomicI64,
    pub folder_rev: AtomicI64,
    pub folders_cache: Mutex<Option<(i64, Arc<str>)>>,
    pub folder_subtrees: Mutex<FolderSubtreesCache>,
    pub tag_catalogs: Mutex<[Option<Arc<crate::browse::TagCatalog>>; 3]>,
    pub tag_meta_cache: Mutex<Option<Arc<crate::browse::TagIndex>>>,
    pub session_cover_seed: u64,
    pub queries: crate::query_cancel::Registry,
    pub random_ranks: Mutex<RandomRanksCache>,
    pub tags_page_cache: PageCache<Arc<str>, 24>,
    pub response_cache: PageCache<bytes::Bytes, 32>,
    pub pack_writer: Mutex<crate::import::PackWriter>,
    pub verified_model_stamp: Mutex<Option<(u64, i64)>>,
    pub preview_cache: crate::preview::PreviewCache,
    pub missing_cleanup: Mutex<crate::missing_thumbs::CleanupProgress>,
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
    let mut stmt = db.prepare_cached("select val from settings where key=?")?;
    Ok(stmt.query_row([key], |r| r.get(0))?)
}
pub fn set(db: &Connection, key: &str, val: &str) -> Result<()> {
    let mut stmt = db.prepare_cached(
        "insert into settings(key,val) values(?1,?2) on conflict(key) do update set val=excluded.val",
    )?;
    stmt.execute(params![key, val])?;
    Ok(())
}
pub fn revision(db: &Connection) -> Result<i64> {
    Ok(setting(db, "revision")?.parse()?)
}
pub fn bump(db: &Connection) -> Result<i64> {
    let mut stmt = db.prepare_cached(
        "update settings set val=cast(val as integer)+1 where key='revision' returning cast(val as integer)",
    )?;
    Ok(stmt.query_row([], |r| r.get(0))?)
}

pub fn configure_write_db(db: &Connection) -> Result<()> {
    db.set_prepared_statement_cache_capacity(128);
    db.execute_batch(
        "pragma journal_mode=WAL;
         pragma synchronous=NORMAL;
         pragma busy_timeout=15000;
         pragma temp_store=MEMORY;
         pragma cache_size=-65536;
         pragma mmap_size=268435456;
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
    if user_version == CURRENT_SCHEMA_VERSION {
        return Ok(());
    }
    let has_photos: bool = db.query_row(
        "select exists(select 1 from sqlite_master where type='table' and name='photos')",
        [],
        |r| r.get(0),
    )?;
    if !has_photos {
        db.execute_batch(include_str!("schema.sql"))?;
        db.execute_batch(&format!("pragma user_version={CURRENT_SCHEMA_VERSION};"))?;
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
                              when a.manual=1 and a.score is null then 10001
                              when a.manual>=0 and a.score is not null then cast(round(min(1.0, max(0.0, a.score)) * 10000.0) as integer)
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
    }
    if user_version < 4 {
        let tx = db.transaction()?;
        tx.execute_batch(include_str!("schema.sql"))?;
        tx.execute_batch(
            "insert into tags_text_fts(tags_text_fts) values('rebuild'); pragma user_version=4;",
        )?;
        tx.commit()?;
    }
    if user_version < 5 {
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        tx.execute_batch(
            "drop index if exists by_thumb_upgrade;
             drop trigger if exists tag_part_photo_au;
             drop trigger if exists tag_part_photo_bd;
             drop trigger if exists tag_part_assignment_ai;
             drop trigger if exists tag_part_assignment_ad;
             drop trigger if exists tag_part_assignment_au;
             drop trigger if exists tag_part_category_ai;
             drop trigger if exists tag_part_category_ad;
             drop trigger if exists tag_part_category_au;
             drop trigger if exists tag_part_visibility_au;
             drop trigger if exists summary_photo_au;
             drop trigger if exists summary_photo_bd;
             drop trigger if exists summary_assignment_ai;
             drop trigger if exists summary_assignment_ad;
             drop trigger if exists summary_assignment_au;
             drop trigger if exists summary_category_ai;
             drop trigger if exists summary_category_ad;
             drop trigger if exists summary_category_au;
             drop trigger if exists summary_visibility_au;",
        )?;
        tx.execute_batch(include_str!("schema.sql"))?;
        tx.execute_batch("pragma user_version=5;")?;
        tx.commit()?;
    }
    if user_version < 6 {
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        tx.execute_batch(
            "create index if not exists by_tags_bm_ver on tags(tid) where hidden=0 and (bookmark>0 or version>1);
             create index if not exists by_tag_stats_cover on tag_stats(cover_weight_q desc,cover_imported desc,cover_photo desc,tid) where cover_photo is not null;",
        )?;
        tx.execute_batch("pragma user_version=6;")?;
        tx.commit()?;
    }
    if user_version < 7 {
        let tx = db.unchecked_transaction()?;
        tx.execute_batch(include_str!("schema.sql"))?;
        tx.execute_batch("pragma user_version=7;")?;
        tx.commit()?;
    }
    if user_version < 8 {
        ensure_column(db, "artworks", "rating", "text not null default ''")?;
        ensure_column(db, "artworks", "gore", "integer not null default 0")?;
        ensure_column(db, "artworks", "ai", "integer not null default 0")?;
        db.execute_batch("pragma user_version=8;")?;
    }
    if user_version < 9 {
        ensure_column(db, "photos", "animated", "integer not null default 0")?;
        db.execute_batch("pragma user_version=9;")?;
    }
    if user_version < 10 {
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        tx.execute_batch(
            "create index if not exists assignments_manual_only
             on assignments(photo,tid) where weight_q = 10001;",
        )?;
        let mut affected_tids = std::collections::HashSet::<i64>::new();

        // 1. Re-project artwork representatives whose tags currently hold weight_q = 10001
        //    so overlapping (manual=1 + local model score_q) tags use the model's score_q.
        let art_works: Vec<i64> = tx
            .prepare(
                "select distinct ap.work
                 from assignments a
                 join art_pages ap on ap.photo=a.photo
                 where a.weight_q=10001",
            )?
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        for work in art_works {
            for trash in [false, true] {
                let rep: Option<i64> = tx
                    .prepare_cached(
                        "select m.photo
                         from art_pages m cross join photos p on p.id=m.photo
                         where m.work=?1 and (p.recycled>0)=?2 and p.archived=0 and p.missing=0
                         order by m.page limit 1",
                    )?
                    .query_row(params![work, trash], |r| r.get(0))
                    .optional()?;
                let Some(rep) = rep else {
                    continue;
                };
                let changed: Vec<(i64, i64)> = tx
                    .prepare_cached(
                        "with proj as (
                           select a.tid,
                             coalesce(
                               max(case when a.manual>=0 then a.score_q end),
                               max(case when a.manual=1 then 10001 end)
                             ) as new_wq
                           from art_pages m cross join photos p on p.id=m.photo
                           cross join assignments a on a.photo=m.photo
                           where m.work=?1 and (p.recycled>0)=?2 and p.archived=0 and p.missing=0
                           group by a.tid
                         )
                         select p.tid, p.new_wq
                         from proj p
                         join assignments cur on cur.photo=?3 and cur.tid=p.tid
                         where p.new_wq is not null and cur.weight_q is not p.new_wq",
                    )?
                    .query_map(params![work, trash, rep], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<rusqlite::Result<_>>()?;
                let mut upd = tx.prepare_cached(
                    "update assignments set weight_q=?1 where photo=?2 and tid=?3",
                )?;
                for (tid, new_wq) in changed {
                    upd.execute(params![new_wq, rep, tid])?;
                    affected_tids.insert(tid);
                }
            }
        }

        // 2. Downgrade non-artwork overlapping rows (manual=1 and score_q is not null)
        //    from weight_q=10001 to their local model score_q.
        let non_art_overlaps: Vec<(i64, i64, i64)> = tx
            .prepare(
                "select a.photo, a.tid, a.score_q
                 from assignments a
                 where a.weight_q=10001 and a.manual=1 and a.score_q is not null
                   and not exists(select 1 from art_pages ap where ap.photo=a.photo)",
            )?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<rusqlite::Result<_>>()?;
        {
            let mut upd = tx.prepare_cached(
                "update assignments set weight_q=?1 where photo=?2 and tid=?3",
            )?;
            for (photo, tid, sq) in non_art_overlaps {
                upd.execute(params![sq, photo, tid])?;
                affected_tids.insert(tid);
            }
        }

        // 3. Recompute cover weights for affected tags and their categories.
        if !affected_tids.is_empty() {
            let mut affected_cats = std::collections::HashSet::<(String, String)>::new();
            let mut cat_stmt = tx.prepare_cached("select cat, sub from categories where tid=?")?;
            for &tid in &affected_tids {
                crate::stats::recompute_tag_cover(&tx, tid)?;
                let rows = cat_stmt
                    .query_map([tid], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                for (cat, sub) in rows {
                    affected_cats.insert((cat.clone(), String::new()));
                    if !sub.is_empty() {
                        affected_cats.insert((cat, sub));
                    }
                }
            }
            for (cat, sub) in affected_cats {
                crate::stats::recompute_category_cover(&tx, &cat, &sub)?;
            }
            let _ = bump(&tx)?;
        }

        tx.execute_batch("pragma user_version=10;")?;
        tx.commit()?;
    }
    if user_version < 11 {
        ensure_column(db, "folder_stats", "ignored_count", "integer not null default 0")?;
        db.execute_batch(
            "create index if not exists by_cl_ignored
             on photos(id desc) where archived=0 and missing=0 and recycled=0 and cl_done=-2;
             pragma user_version=11;",
        )?;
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

    pub fn dict(&self) -> &HashMap<String, TagDictEntry> {
        self.dict.get_or_init(|| {
            self.dict_path
                .as_deref()
                .and_then(|p| load_tag_dict_inner(p, false).ok())
                .map(|(d, _)| d)
                .unwrap_or_default()
        })
    }

    pub fn tls_config(&self) -> Result<Arc<ServerConfig>> {
        if let Some(cfg) = self.tls.get() {
            return Ok(cfg.clone());
        }
        let cfg = Arc::new(
            ServerConfig::builder()
                .with_no_client_auth()
                .with_single_cert(
                    vec![CertificateDer::from(self.tls_cert.clone())],
                    PrivatePkcs8KeyDer::from(self.tls_key.clone()).into(),
                )?,
        );
        let _ = self.tls.set(cfg.clone());
        Ok(cfg)
    }

    pub fn current_revision(&self) -> i64 {
        self.rev.load(Ordering::Acquire)
    }

    pub fn note_change(&self, new_rev: i64, tags_changed: bool, folders_changed: bool) {
        if tags_changed {
            self.tag_rev.fetch_add(1, Ordering::AcqRel);
        }
        if folders_changed {
            self.folder_rev.fetch_add(1, Ordering::AcqRel);
        }
        self.rev.fetch_max(new_rev, Ordering::AcqRel);
    }

    pub fn checkpoint_passive(&self) {
        if let Ok(db) = self.db() {
            let _ = db.execute_batch("pragma wal_checkpoint(PASSIVE);");
        }
    }

    fn get_pack_reader(&self, pack: i64, min_end: u64) -> Option<Arc<File>> {
        if let Some((file, len)) = self.pack_readers.read().unwrap().get(&pack)
            && min_end <= *len
        {
            return Some(file.clone());
        }
        // A writer may have appended to a cached pack. Release the read guard
        // before taking the write lock, including when refreshing its length.
        let mut readers = self.pack_readers.write().unwrap();
        if let Some((file, len)) = readers.get_mut(&pack) {
            if min_end > *len {
                *len = file.metadata().ok()?.len();
            }
            if min_end <= *len {
                return Some(file.clone());
            }
        }
        let file = Arc::new(File::open(crate::import::pack_path(&self.data, pack)).ok()?);
        let len = file.metadata().ok()?.len();
        if min_end > len {
            return None;
        }
        readers.insert(pack, (file.clone(), len));
        Some(file)
    }

    #[cfg(windows)]
    fn read_exact_at(file: &File, mut off: u64, mut buf: &mut [u8]) -> bool {
        use std::os::windows::fs::FileExt;
        while !buf.is_empty() {
            match file.seek_read(buf, off) {
                Ok(0) | Err(_) => return false,
                Ok(n) => {
                    off += n as u64;
                    buf = &mut buf[n..];
                }
            }
        }
        true
    }

    #[cfg(not(windows))]
    fn read_exact_at(file: &File, off: u64, buf: &mut [u8]) -> bool {
        use std::os::unix::fs::FileExt;
        file.read_exact_at(buf, off).is_ok()
    }

    pub fn read_pack_slice(&self, pack: i64, off: u64, len: usize) -> Option<Vec<u8>> {
        let end = off.checked_add(len as u64)?;
        let file = self.get_pack_reader(pack, end)?;
        let mut buf = vec![0u8; len];
        if !Self::read_exact_at(&file, off, &mut buf) {
            return None;
        }
        crate::preview::valid_webp_bytes(&buf).then_some(buf)
    }

    pub fn check_pack_record(&self, pack: i64, off: u64, len: u64) -> bool {
        if pack < 0 || len < 12 {
            return false;
        }
        let Some(end) = off.checked_add(len) else {
            return false;
        };
        let Some(file) = self.get_pack_reader(pack, end) else {
            return false;
        };
        let mut hdr = [0u8; 12];
        if !Self::read_exact_at(&file, off, &mut hdr) {
            return false;
        }
        if &hdr[0..4] != b"RIFF" || &hdr[8..12] != b"WEBP" {
            return false;
        }
        let riff_size = u32::from_le_bytes([hdr[4], hdr[5], hdr[6], hdr[7]]) as u64;
        riff_size + 8 == len || riff_size + 8 + (riff_size & 1) == len
    }

    pub fn invalidate_pack(&self, pack: i64) {
        self.pack_readers.write().unwrap().remove(&pack);
    }

    pub fn clear_pack_readers(&self) {
        self.pack_readers.write().unwrap().clear();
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

    #[allow(clippy::too_many_arguments)]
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
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let mut db = Connection::open_with_flags(&file, flags)?;
        configure_write_db(&db)?;
        migrate_if_needed(&mut db)?;
        crate::artworks::flush_dirty(&db);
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
        let identity: Option<(Vec<u8>, Vec<u8>)> = db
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
            db.execute("insert into identity values(1,?,?)", params![cert, key])?;
            (cert, key)
        };
        if let Err(err) = crate::missing_thumbs::reap_unused_packs(&db, &data) {
            eprintln!("缩略图旧卷待下次清理：{err:#}");
        }
        crate::import::audit_packs(&mut db, &data)?;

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
        let resolved_dict = dict_path
            .filter(|p| p.is_file())
            .or_else(|| fallback.is_file().then_some(fallback));

        let taxonomy = Taxonomy::from_json_str(include_str!(
            "../../../../imTage-assets/imTage-tag-categories.json"
        ))?;
        let aliasfile: Value = serde_json::from_str(include_str!(
            "../../../../imTage-assets/imTage-tag-aliases.json"
        ))?;
        let aliases = serde_json::from_value(aliasfile["aliases"].clone())?;

        // Fast startup path: skip reading/hashing/parsing the 8.6 MB CSV unless its file stamp
        // or taxonomy rules version changed. Dictionary loads lazily on first unknown tag insert.
        let dict_cell: OnceLock<HashMap<String, TagDictEntry>> = OnceLock::new();
        let stored_rules = setting(&db, "category_rules_version").ok();
        let stored_stamp = setting(&db, "dict_file_stamp").ok();
        let current_stamp = resolved_dict.as_deref().and_then(file_stamp_str);
        let rules_prefix = format!("{}:", taxonomy.version);
        let skip_dict_load = match (&resolved_dict, &current_stamp, &stored_stamp, &stored_rules) {
            (Some(_), Some(cur), Some(prev), Some(rules)) => {
                cur == prev && rules.starts_with(&rules_prefix)
            }
            (None, _, _, Some(rules)) => rules == &taxonomy.version,
            _ => false,
        };
        if !skip_dict_load {
            let (loaded, hash) = if let Some(path) = resolved_dict.as_deref() {
                load_tag_dict_from_path(path)?
            } else {
                (HashMap::new(), String::new())
            };
            sync_tag_categories_if_needed(&mut db, &loaded, &taxonomy, &hash)?;
            if let Some(stamp) = current_stamp {
                set(&db, "dict_file_stamp", &stamp)?;
            }
            let _ = dict_cell.set(loaded);
        }

        let initial_next_pack = setting(&db, "next_pack")
            .ok()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        let initial_rev = revision(&db).unwrap_or(0);
        let initial_sharing = setting(&db, "sharing")? == "1";
        let initial_keep = setting(&db, "keepRunning")? == "1";

        let max_readers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(6)
            .clamp(6, 12);
        let reads = ReadPool::open(&file, max_readers)?;

        let fingerprint = hex::encode(Sha256::digest(&cert));
        let sharing = tokio::sync::watch::channel(initial_sharing).0;
        let shutdown = tokio::sync::watch::channel(false).0;
        let preview_cache = crate::preview::PreviewCache::new(data.join("preview-cache"));
        Ok(Arc::new(Host {
            db: Mutex::new(db),
            reads,
            scan_cancels: Mutex::new(HashMap::new()),
            tagger: Arc::new(crate::tagging::Tagger::new()),
            data,
            worker,
            model,
            runtime,
            tag_backend,
            token,
            tls_cert: cert,
            tls_key: key,
            tls: OnceLock::new(),
            fingerprint,
            lan_port,
            discovery_port,
            cert_name: "imTage".into(),
            sharing,
            keep_running: AtomicBool::new(initial_keep),
            shutdown,
            pair: Mutex::new(None),
            dict_path: resolved_dict,
            dict: dict_cell,
            taxonomy,
            aliases,
            tag_cache: RwLock::new(HashMap::new()),
            tid_cats: RwLock::new(HashMap::new()),
            device_tokens: RwLock::new(HashMap::new()),
            pack_readers: RwLock::new(HashMap::new()),
            rev: AtomicI64::new(initial_rev),
            tag_rev: AtomicI64::new(1),
            folder_rev: AtomicI64::new(1),
            folders_cache: Mutex::new(None),
            folder_subtrees: Mutex::new((0, HashMap::new())),
            tag_catalogs: Mutex::new(Default::default()),
            tag_meta_cache: Mutex::new(None),
            session_cover_seed: rand::random::<u64>(),
            queries: Default::default(),
            random_ranks: Mutex::new(None),
            tags_page_cache: PageCache::default(),
            response_cache: PageCache::default(),
            pack_writer: Mutex::new(crate::import::PackWriter::new(initial_next_pack)),
            verified_model_stamp: Mutex::new(None),
            preview_cache,
            missing_cleanup: Mutex::new(crate::missing_thumbs::CleanupProgress::default()),
            _lock: lock,
        }))
    }

    pub fn categories_for_tid(
        &self,
        db: &Connection,
        tid: i64,
    ) -> Result<Arc<[(String, String)]>> {
        if let Some(cached) = self.tid_cats.read().unwrap().get(&tid) {
            return Ok(cached.clone());
        }
        let mut stmt = db.prepare_cached("select cat, sub from categories where tid=?")?;
        let rows: Arc<[(String, String)]> = stmt
            .query_map([tid], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?
            .into();
        if db.is_autocommit() {
            self.tid_cats.write().unwrap().insert(tid, rows.clone());
        }
        Ok(rows)
    }

    /// Resolves a user-entered manual tag (Chinese display name, underscore form, or alias)
    /// to an existing canonical tag ID before creating a brand-new custom tag.
    pub fn resolve_manual_tag_id(&self, db: &Connection, raw: &str) -> Result<String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Ok(String::new());
        }
        if self.tag_cache.read().unwrap().contains_key(trimmed) {
            return Ok(trimmed.to_owned());
        }
        if let Some(exact) = db
            .prepare_cached("select id from tags where id=? and hidden=0 limit 1")?
            .query_row([trimmed], |r| r.get::<_, String>(0))
            .optional()?
        {
            return Ok(exact);
        }
        let norm = normalize_tag_key(trimmed);
        if norm != trimmed {
            if self.tag_cache.read().unwrap().contains_key(&norm) {
                return Ok(norm);
            }
            if let Some(found) = db
                .prepare_cached("select id from tags where id=? and hidden=0 limit 1")?
                .query_row([&norm], |r| r.get::<_, String>(0))
                .optional()?
            {
                return Ok(found);
            }
        }
        // Match existing tags by exact Chinese display name (preferring the most-used tag).
        if let Some(by_name) = db
            .prepare_cached(
                "select t.id from tags t left join tag_stats ts on ts.tid=t.tid
                 where lower(t.name)=lower(?) and t.hidden=0
                 order by coalesce(ts.photo_count, 0) desc, t.tid asc limit 1",
            )?
            .query_row([trimmed], |r| r.get::<_, String>(0))
            .optional()?
        {
            return Ok(by_name);
        }
        // Check dictionary by normalized English key or exact Chinese display name.
        let dict = self.dict();
        if dict.contains_key(&norm) {
            return Ok(norm);
        }
        let lower = trimmed.to_lowercase();
        let mut dict_zh_hit: Option<&str> = None;
        for (key, entry) in dict {
            if !entry.zh.is_empty() && entry.zh.to_lowercase() == lower {
                if dict_zh_hit.is_none_or(|prev| key.len() < prev.len() || (key.len() == prev.len() && key.as_str() < prev)) {
                    dict_zh_hit = Some(key.as_str());
                }
            }
        }
        if let Some(canon) = dict_zh_hit {
            return Ok(canon.to_owned());
        }
        Ok(if trimmed.is_ascii() && trimmed.contains('_') {
            norm
        } else {
            trimmed.to_owned()
        })
    }

    /// Registers a tag inside `db`, returning `(tid, inserted_new)`.
    pub fn register_tag_tracked(&self, db: &Connection, name: &str, category: &str) -> Result<(i64, bool)> {
        if let Some(&tid) = self.tag_cache.read().unwrap().get(name) {
            return Ok((tid, false));
        }
        let mut sel = db.prepare_cached("select tid from tags where id=?")?;
        if let Some(tid) = sel.query_row([name], |r| r.get::<_, i64>(0)).optional()? {
            if db.is_autocommit() {
                let _ = self.cache_tags_from_db(db, &[name.to_owned()]);
            }
            return Ok((tid, false));
        }
        let dict = self.dict();
        let entry = lookup_dict(dict, name);
        let zh = entry
            .map(|x| x.zh.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(name);
        let cat = entry
            .map(|x| x.model_category.as_str())
            .unwrap_or(category);
        let aliases = self
            .aliases
            .get(name)
            .map(|a| a.join(" "))
            .unwrap_or_default();
        let hidden = cat == "Rating";
        db.prepare_cached("insert or ignore into tags(id,name,aliases,hidden) values(?,?,?,?)")?
            .execute(params![name, zh, aliases, hidden])?;
        let tid: i64 = sel.query_row([name], |r| r.get(0))?;
        let cs = self.taxonomy.classify(name, cat, dict);
        {
            let mut ins = db.prepare_cached("insert or ignore into categories(tid,cat,sub) values(?,?,?)")?;
            for (a, b) in &cs {
                ins.execute(params![tid, a, b])?;
            }
        }
        db.prepare_cached("insert or ignore into tag_stats(tid) values(?)")?
            .execute([tid])?;
        if db.is_autocommit() {
            self.tag_cache.write().unwrap().insert(name.to_owned(), tid);
            self.tid_cats.write().unwrap().insert(tid, cs.into());
        }
        Ok((tid, true))
    }

    pub fn cache_tags_from_db(&self, db: &Connection, names: &[String]) -> Result<()> {
        if names.is_empty() {
            return Ok(());
        }
        let missing: Vec<&String> = {
            let map = self.tag_cache.read().unwrap();
            names.iter().filter(|n| !map.contains_key(*n)).collect()
        };
        if missing.is_empty() {
            return Ok(());
        }
        let mut t_stmt = db.prepare_cached("select tid from tags where id=?")?;
        let mut c_stmt = db.prepare_cached("select cat, sub from categories where tid=?")?;
        let mut fetched = Vec::with_capacity(missing.len());
        for name in missing {
            if let Some(tid) = t_stmt.query_row([name], |r| r.get::<_, i64>(0)).optional()? {
                let cats: Arc<[(String, String)]> = c_stmt
                    .query_map([tid], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                    .collect::<rusqlite::Result<Vec<_>>>()?
                    .into();
                fetched.push((name.clone(), tid, cats));
            }
        }
        if !fetched.is_empty() {
            let mut t_map = self.tag_cache.write().unwrap();
            let mut c_map = self.tid_cats.write().unwrap();
            for (name, tid, cats) in fetched {
                t_map.insert(name, tid);
                c_map.insert(tid, cats);
            }
        }
        Ok(())
    }

    pub fn cl_details(&self) -> (bool, bool, bool, bool) {
        let model = self.model.join("model.onnx").is_file()
            && self.model.join("model.onnx.data").is_file()
            && self.model.join("model_vocabulary.json").is_file();
        let runtime = self.tag_backend.runtime_available(&self.runtime);
        let worker = self.worker.is_file();
        #[cfg(feature = "model-consent")]
        let consent = model && crate::model_consent::accepted(&self.worker);
        #[cfg(not(feature = "model-consent"))]
        let consent = true;
        (model, runtime, worker, consent)
    }

    pub fn cl_ready(&self) -> bool {
        let (model, runtime, worker, consent) = self.cl_details();
        model && runtime && worker && consent
    }

    pub fn status(&self) -> Result<Value> {
        let db = self.read_db()?;
        let (photos, sources, trash, archived, scans, missing, tagged, pending, failed) = db
            .prepare_cached(
                "select coalesce(sum(fs.active_count),0),
                        (select count(*) from sources where removed=0),
                        coalesce(sum(fs.trash_count),0),
                        coalesce((select sum(archived_count) from folder_stats),0),
                        (select count(*) from tasks where state in ('queued','counting','running')),
                        coalesce(sum(fs.missing_count),0),
                        coalesce(sum(fs.tagged_count),0),
                        coalesce(sum(fs.pending_count),0),
                        coalesce(sum(fs.failed_count),0)
                 from folder_stats fs join folders f on f.id=fs.folder join sources s on s.id=f.source where s.removed=0",
            )?
            .query_row([], |r| Ok((
                r.get(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?,
                r.get::<_, i64>(4)?, r.get::<_, i64>(5)?, r.get(6)?, r.get(7)?, r.get(8)?,
            )))?;
        let devices = db
            .prepare_cached("select id,name from devices order by rowid desc")?
            .query_map([], |r| {
                Ok(json!({"id": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?}))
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
        // O(1) in-memory counter instead of re-statting up to 12,000 files in preview-cache/.
        let preview_bytes = self.preview_cache.total_bytes();
        let db_bytes = [
            self.data.join("rust-library.sqlite3"),
            self.data.join("rust-library.sqlite3-wal"),
        ]
        .into_iter()
        .filter_map(|p| std::fs::metadata(p).ok().map(|m| m.len()))
        .sum::<u64>();
        let tagging = self.tagger.brief(photos, tagged, pending, failed);
        let (missing_reclaimable_count, missing_reclaimable_bytes) = if missing > 0 {
            let (by_source, bytes) = crate::missing_thumbs::reclaimable(self, &db)?;
            (by_source.values().sum::<i64>(), bytes)
        } else {
            (0, 0)
        };
        let missing_cleanup = self
            .missing_cleanup
            .lock()
            .map(|p| p.to_json())
            .unwrap_or_else(|_| crate::missing_thumbs::CleanupProgress::default().to_json());
        Ok(json!({
            "version": DISPLAY_VERSION,
            "photoCount": photos,
            "sourceCount": sources,
            "trashCount": trash,
            "archivedCount": archived,
            "activeScans": scans,
            "missingCount": missing,
            "missingReclaimableCount": missing_reclaimable_count,
            "missingReclaimableBytes": missing_reclaimable_bytes,
            "missingCleanup": missing_cleanup,
            "sharing": *self.sharing.borrow(),
            "keepRunning": self.keep_running.load(Ordering::Acquire),
            "dataDir": self.data,
            "packBytes": pack_bytes,
            "previewBytes": preview_bytes,
            "dbBytes": db_bytes,
            "clReady": self.cl_ready(),
            "tagging": tagging,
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

    fn load_dict() -> (HashMap<String, TagDictEntry>, String) {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../imTage-assets/imTage-tag-zh/imTage-cl-tagger-v2-zh.csv");
        load_tag_dict_from_path(&path).expect("tag dict csv valid")
    }

    #[test]
    fn taxonomy_handles_normalization_nsfw_and_guards() {
        let tax = load_taxonomy();
        let (dict, _) = load_dict();
        assert_eq!(tax.classify("long_hair", "General", &dict), vec![("人物属性".into(), "".into())]);
        assert_eq!(tax.classify("long hair", "General", &dict), vec![("人物属性".into(), "".into())]);
        assert_eq!(tax.classify("cum", "General", &dict), vec![("性癖题材".into(), "".into())]);
        assert_eq!(tax.classify("fellatio", "General", &dict), vec![("性癖题材".into(), "".into())]);
        assert_eq!(tax.classify("bondage", "General", &dict), vec![("性癖题材".into(), "".into())]);
        assert_eq!(tax.classify("bar censor", "General", &dict), vec![("画面构图".into(), "".into())]);
        assert_eq!(tax.classify("nude", "General", &dict), vec![("性癖题材".into(), "".into())]);
        assert_eq!(tax.classify("bikini", "General", &dict), vec![("服装服饰".into(), "".into())]);
        assert_eq!(tax.classify("thighhighs", "General", &dict), vec![("服装服饰".into(), "".into())]);
        assert_eq!(tax.classify("feet", "General", &dict), vec![("身体部位".into(), "".into())]);
        assert_eq!(tax.classify("0109 (artist)", "General", &dict), vec![("角色作品".into(), "".into())]);
        assert_eq!(tax.classify("masterpiece", "Quality", &dict), vec![("元信息".into(), "".into())]);
        assert_eq!(tax.classify("highres", "Meta", &dict), vec![("元信息".into(), "".into())]);
        assert_eq!(tax.classify("custom_user_tag_not_in_vocab", "General", &dict), vec![("其他".into(), "".into())]);
    }

    #[test]
    fn sync_tag_categories_migrates_legacy_db_and_rebuilds_stats() -> Result<()> {
        let mut db = Connection::open_in_memory()?;
        configure_write_db(&db)?;
        migrate_if_needed(&mut db)?;
        crate::artworks::flush_dirty(&db);
        db.execute("insert into sources(id,path,label,auto_tag,auto_vector) values(1,'d:/s','s',1,0)", [])?;
        db.execute("insert into folders(id,source,rel) values(1,1,'a')", [])?;
        db.execute(
            "insert into photos(id,folder,path,name,width,height,bytes,format,mtime,imported,version,thumb_version,cl_done)
             values(1,1,'d:/s/a/1.jpg','1.jpg',100,100,10,'jpg',1,100,1,1,1)",
            [],
        )?;
        db.execute("insert into tags(tid,id,name) values(1,'cum','旧译精液'),(2,'miku','初音未来'),(3,'highres','高分辨率')", [])?;
        db.execute("insert into categories(tid,cat,sub) values(1,'其他','未分类'),(2,'角色与作品','角色'),(3,'构图与画面属性','元信息')", [])?;
        db.execute("insert into assignments(photo,tid,score_q,manual,weight_q) values(1,1,9000,0,9000),(1,2,9500,0,9500),(1,3,9200,0,9200)", [])?;

        let tax = load_taxonomy();
        let mut dict = HashMap::new();
        dict.insert("cum".into(), TagDictEntry { zh: "精液".into(), model_category: "General".into(), category: "性癖题材".into(), subcategory: "".into() });
        dict.insert("miku".into(), TagDictEntry { zh: "初音未来".into(), model_category: "Character".into(), category: "角色作品".into(), subcategory: "".into() });
        dict.insert("highres".into(), TagDictEntry { zh: "高分辨率".into(), model_category: "Meta".into(), category: "元信息".into(), subcategory: "".into() });

        assert!(sync_tag_categories_if_needed(&mut db, &dict, &tax, "testhash123")?);
        assert!(!sync_tag_categories_if_needed(&mut db, &dict, &tax, "testhash123")?);

        let cum_name: String = db.query_row("select name from tags where tid=1", [], |r| r.get(0))?;
        assert_eq!(cum_name, "精液");
        let cum_cat: (String, String) = db.query_row("select cat, sub from categories where tid=1", [], |r| Ok((r.get(0)?, r.get(1)?)))?;
        assert_eq!(cum_cat, ("性癖题材".into(), "".into()));
        let miku_cat: (String, String) = db.query_row("select cat, sub from categories where tid=2", [], |r| Ok((r.get(0)?, r.get(1)?)))?;
        assert_eq!(miku_cat, ("角色作品".into(), "".into()));
        let meta_cat: (String, String) = db.query_row("select cat, sub from categories where tid=3", [], |r| Ok((r.get(0)?, r.get(1)?)))?;
        assert_eq!(meta_cat, ("元信息".into(), "".into()));
        let stat_cnt: i64 = db.query_row("select photo_count from category_stats where cat='性癖题材' and sub=''", [], |r| r.get(0))?;
        assert_eq!(stat_cnt, 1);
        assert_eq!(setting(&db, "category_rules_version")?, format!("{}:testhash123", tax.version));
        Ok(())
    }
}
