use crate::store::Shared;
use anyhow::{Context, Result, bail};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    time::Duration,
};

const BIN_MAGIC: &[u8; 5] = b"IMFS\x01";

#[derive(Clone, Copy, Default, Serialize, Deserialize)]
pub struct Tally {
    pub count: usize,
    // Lexicographic order is the scoped cover tie-break.
    pub cover: Option<(i64, i64, i64, i64)>, // weight, imported, photo, thumb
    #[serde(skip)]
    last: Option<i64>,
}

impl Tally {
    fn observe(&mut self, photo: i64, weight: i64, imported: i64, thumb: i64) {
        if self.last != Some(photo) {
            self.count += 1;
            self.last = Some(photo);
        }
        if thumb > 0 {
            self.cover = self.cover.max(Some((weight, imported, photo, thumb)));
        }
    }

    fn merge(&mut self, other: Self) {
        self.count += other.count;
        self.cover = self.cover.max(other.cover);
    }

    fn write_bin(&self, out: &mut Vec<u8>) {
        out.extend_from_slice(&(self.count as u32).to_le_bytes());
        match self.cover {
            Some((w, imp, pid, tv)) => {
                out.push(1);
                out.extend_from_slice(&w.to_le_bytes());
                out.extend_from_slice(&imp.to_le_bytes());
                out.extend_from_slice(&pid.to_le_bytes());
                out.extend_from_slice(&tv.to_le_bytes());
            }
            None => out.push(0),
        }
    }

    fn read_bin(cur: &mut &[u8]) -> Result<Self> {
        let count = read_u32(cur)? as usize;
        let has = read_u8(cur)?;
        let cover = if has != 0 {
            Some((read_i64(cur)?, read_i64(cur)?, read_i64(cur)?, read_i64(cur)?))
        } else {
            None
        };
        Ok(Self { count, cover, last: None })
    }
}

fn read_u8(cur: &mut &[u8]) -> Result<u8> {
    let (&b, rest) = cur.split_first().context("truncated summary")?;
    *cur = rest;
    Ok(b)
}
fn read_u16(cur: &mut &[u8]) -> Result<u16> {
    let (h, rest) = cur.split_at_checked(2).context("truncated summary")?;
    *cur = rest;
    Ok(u16::from_le_bytes([h[0], h[1]]))
}
fn read_u32(cur: &mut &[u8]) -> Result<u32> {
    let (h, rest) = cur.split_at_checked(4).context("truncated summary")?;
    *cur = rest;
    Ok(u32::from_le_bytes([h[0], h[1], h[2], h[3]]))
}
fn read_i64(cur: &mut &[u8]) -> Result<i64> {
    let (h, rest) = cur.split_at_checked(8).context("truncated summary")?;
    *cur = rest;
    Ok(i64::from_le_bytes(h.try_into().unwrap()))
}
fn read_str(cur: &mut &[u8]) -> Result<String> {
    let len = read_u16(cur)? as usize;
    let (h, rest) = cur.split_at_checked(len).context("truncated summary")?;
    *cur = rest;
    Ok(std::str::from_utf8(h)?.to_owned())
}

#[derive(Default, Serialize, Deserialize)]
pub struct Summary {
    pub tags: HashMap<i64, Tally>,
    pub categories: BTreeMap<String, BTreeMap<String, Tally>>,
}

impl Summary {
    pub fn to_blob(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(16 + self.tags.len() * 44 + self.categories.len() * 128);
        out.extend_from_slice(BIN_MAGIC);
        out.extend_from_slice(&(self.tags.len() as u32).to_le_bytes());
        for (&tid, tally) in &self.tags {
            out.extend_from_slice(&tid.to_le_bytes());
            tally.write_bin(&mut out);
        }
        out.extend_from_slice(&(self.categories.len() as u32).to_le_bytes());
        for (cat, subs) in &self.categories {
            let cb = cat.as_bytes();
            out.extend_from_slice(&(cb.len() as u16).to_le_bytes());
            out.extend_from_slice(cb);
            out.extend_from_slice(&(subs.len() as u32).to_le_bytes());
            for (sub, tally) in subs {
                let sb = sub.as_bytes();
                out.extend_from_slice(&(sb.len() as u16).to_le_bytes());
                out.extend_from_slice(sb);
                tally.write_bin(&mut out);
            }
        }
        out
    }

    pub fn from_blob(bytes: &[u8]) -> Result<Self> {
        if !bytes.starts_with(BIN_MAGIC) {
            return Ok(serde_json::from_slice(bytes)?);
        }
        let mut cur = &bytes[BIN_MAGIC.len()..];
        let tag_len = read_u32(&mut cur)? as usize;
        if tag_len > 2_000_000 {
            bail!("invalid summary tag count");
        }
        let mut tags = HashMap::with_capacity(tag_len);
        for _ in 0..tag_len {
            let tid = read_i64(&mut cur)?;
            tags.insert(tid, Tally::read_bin(&mut cur)?);
        }
        let cat_len = read_u32(&mut cur)? as usize;
        let mut categories = BTreeMap::new();
        for _ in 0..cat_len {
            let cat = read_str(&mut cur)?;
            let sub_len = read_u32(&mut cur)? as usize;
            let mut subs = BTreeMap::new();
            for _ in 0..sub_len {
                let sub = read_str(&mut cur)?;
                subs.insert(sub, Tally::read_bin(&mut cur)?);
            }
            categories.insert(cat, subs);
        }
        Ok(Self { tags, categories })
    }

    fn merge(&mut self, other: Summary) {
        for (tid, tally) in other.tags {
            self.tags.entry(tid).or_default().merge(tally);
        }
        for (name, subs) in other.categories {
            let category = self.categories.entry(name).or_default();
            for (sub, tally) in subs {
                category.entry(sub).or_default().merge(tally);
            }
        }
    }

    pub fn scope(db: &Connection, folders: &[i64]) -> Result<Self> {
        let mut result = Self::default();
        let mut groups = Groups::default();
        let mut lookup = db.prepare_cached(
            "select payload from folder_tag_summaries where folder=? and payload is not null",
        )?;
        for folder in folders {
            let bytes: Option<Vec<u8>> = lookup.query_row([folder], |r| r.get(0)).optional()?;
            let summary = match bytes {
                Some(bytes) => Self::from_blob(&bytes)?,
                None => build(db, *folder, &mut groups, |_, _| Ok(()))?,
            };
            result.merge(summary);
        }
        Ok(result)
    }
}

#[derive(Default)]
struct Groups {
    names: BTreeMap<(String, String), usize>,
    memberships: HashMap<i64, Vec<usize>>,
}

fn build_part(db: &Connection, folder: i64, block: i64, groups: &mut Groups) -> Result<Summary> {
    // Fetch memberships once per distinct tag encountered across the entire subtree.
    let mut categories = db.prepare_cached(
        "select coalesce(c.cat,'其他'), coalesce(c.sub,'')
         from tags t left join categories c on c.tid=t.tid where t.tid=? and t.hidden=0",
    )?;
    let mut totals = vec![Tally::default(); groups.names.len()];
    let mut result = Summary::default();
    let mut stmt = db.prepare_cached(
        "select p.id,p.imported,p.thumb_version,a.tid,a.weight_q
        from photos p not indexed cross join assignments a on a.photo=p.id
        where p.id between ? and ? and p.folder=? and p.archived=0 and p.missing=0 and p.recycled=0
        and a.weight_q is not null order by p.id",
    )?;
    let first = block << 13;
    let mut rows = stmt.query([first, first + 8191, folder])?;
    while let Some(r) = rows.next()? {
        let tid = r.get(3)?;
        let branches = match groups.memberships.entry(tid) {
            std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
            std::collections::hash_map::Entry::Vacant(e) => {
                let mut member = Vec::new();
                let mut cats = categories.query([tid])?;
                while let Some(row) = cats.next()? {
                    let cat: String = row.get(0)?;
                    let sub: String = row.get(1)?;
                    let keys: Vec<(String, String)> = if sub.is_empty() {
                        vec![(cat, String::new())]
                    } else {
                        vec![(cat.clone(), String::new()), (cat, sub)]
                    };
                    for key in keys {
                        let next = groups.names.len();
                        let group = *groups.names.entry(key).or_insert(next);
                        if !member.contains(&group) {
                            member.push(group);
                        }
                    }
                }
                totals.resize(groups.names.len(), Tally::default());
                e.insert(member)
            }
        };
        if branches.is_empty() {
            continue;
        }
        let (photo, imported, thumb, weight) = (r.get(0)?, r.get(1)?, r.get(2)?, r.get(4)?);
        result.tags.entry(tid).or_default().observe(photo, weight, imported, thumb);
        for &i in branches.iter() {
            totals[i].observe(photo, weight, imported, thumb);
        }
    }
    for ((cat, sub), &i) in &groups.names {
        if totals[i].count > 0 {
            result.categories.entry(cat.clone()).or_default().insert(sub.clone(), totals[i]);
        }
    }
    Ok(result)
}

fn build(
    db: &Connection,
    folder: i64,
    groups: &mut Groups,
    mut save: impl FnMut(i64, &Summary) -> Result<()>,
) -> Result<Summary> {
    let mut blocks = db.prepare_cached(
        "select distinct (id >> 13) from photos indexed by by_active_folder_import
        where folder=? and archived=0 and recycled=0 and missing=0",
    )?;
    let mut lookup =
        db.prepare_cached("select payload from folder_tag_parts where folder=? and block=?")?;
    let mut result = Summary::default();
    for block in blocks.query_map([folder], |r| r.get::<_, i64>(0))? {
        let block = block?;
        let cached: Option<Vec<u8>> = lookup.query_row([folder, block], |r| r.get(0)).optional()?;
        let part = match cached {
            Some(bytes) => Summary::from_blob(&bytes)?,
            None => {
                let part = build_part(db, folder, block, groups)?;
                save(block, &part)?;
                part
            }
        };
        result.merge(part);
    }
    Ok(result)
}

fn prepare_next(host: &Shared) -> Result<bool> {
    if host.tagger.is_running() || crate::import::active(host)? {
        return Ok(false);
    }
    let folder: Option<i64> = host.read_db()?.prepare_cached(
        "select fs.folder from folder_stats fs left join folder_tag_summaries s on s.folder=fs.folder
         where fs.active_count>0 and (s.payload is null or not exists(select 1 from folder_tag_parts p where p.folder=fs.folder))
         order by fs.active_count desc limit 1",
    )?.query_row([], |r| r.get(0)).optional()?;
    let Some(folder) = folder else {
        return Ok(false);
    };
    let token = crate::store::secret();
    host.db()?.prepare_cached(
        "insert into folder_tag_summaries(folder,token) values(?,?) on conflict(folder) do update set token=excluded.token",
    )?.execute(params![folder, token])?;
    let mut parts = Vec::new();
    let bytes = {
        let db = host.read_db()?;
        let snapshot = db.unchecked_transaction()?;
        build(&snapshot, folder, &mut Groups::default(), |block, summary| {
            parts.push((block, summary.to_blob()));
            Ok(())
        })?
        .to_blob()
    };
    let mut db = host.db()?;
    let tx = db.transaction()?;
    let published = tx.prepare_cached(
        "update folder_tag_summaries set payload=? where folder=? and token=?",
    )?.execute(params![bytes, folder, token])?;
    if published != 0 {
        let mut insert = tx.prepare_cached(
            "insert or replace into folder_tag_parts(folder,block,payload) values(?,?,?)",
        )?;
        for (block, payload) in parts {
            insert.execute(params![folder, block, payload])?;
        }
    }
    tx.commit()?;
    Ok(true)
}

pub fn warm(host: Shared) {
    std::thread::spawn(move || {
        let mut delay = Duration::from_secs(2);
        loop {
            std::thread::sleep(delay);
            if *host.shutdown.borrow() {
                break;
            }
            delay = match prepare_next(&host) {
                Ok(true) => Duration::from_millis(100),
                Ok(false) => Duration::from_secs(5),
                Err(err) => {
                    eprintln!("准备文件夹标签摘要失败：{err:#}");
                    Duration::from_secs(15)
                }
            };
        }
    });
}
