use crate::store::Shared;
use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    time::Duration,
};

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
}

#[derive(Default, Serialize, Deserialize)]
pub struct Summary {
    pub tags: HashMap<i64, Tally>,
    pub categories: BTreeMap<String, BTreeMap<String, Tally>>,
}

impl Summary {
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
        let mut lookup = db.prepare_cached(
            "select payload from folder_tag_summaries where folder=? and payload is not null",
        )?;
        for folder in folders {
            let bytes: Option<Vec<u8>> = lookup.query_row([folder], |r| r.get(0)).optional()?;
            let summary = match bytes {
                Some(bytes) => serde_json::from_slice(&bytes)?,
                None => build(db, *folder, |_, _| Ok(()))?,
            };
            result.merge(summary);
        }
        Ok(result)
    }
}

struct Groups {
    names: BTreeMap<(String, String), usize>,
    memberships: HashMap<i64, Vec<usize>>,
}

fn load_groups(db: &Connection) -> Result<Groups> {
    // Intern branch names once. Keep only one counter/cover per tag or branch.
    let mut groups = BTreeMap::new();
    let mut memberships: HashMap<i64, Vec<usize>> = HashMap::new();
    let mut stmt = db.prepare(
        "select t.tid, coalesce(c.cat,'其他'), coalesce(c.sub,'未分类')
        from tags t left join categories c on c.tid=t.tid where t.hidden=0",
    )?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let cat: String = row.get(1)?;
        let sub: String = row.get(2)?;
        let member = memberships.entry(row.get(0)?).or_default();
        for key in [(cat.clone(), String::new()), (cat, sub)] {
            let next = groups.len();
            let group = *groups.entry(key).or_insert(next);
            if !member.contains(&group) {
                member.push(group);
            }
        }
    }
    Ok(Groups {
        names: groups,
        memberships,
    })
}

fn build_part(db: &Connection, folder: i64, block: i64, groups: &Groups) -> Result<Summary> {
    let mut totals = vec![Tally::default(); groups.names.len()];
    let mut result = Summary::default();
    // The outer ordered scan visits each photo once, then its assignments together.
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
        let Some(branches) = groups.memberships.get(&tid) else {
            continue;
        };
        let (photo, imported, thumb, weight) = (r.get(0)?, r.get(1)?, r.get(2)?, r.get(4)?);
        result
            .tags
            .entry(tid)
            .or_default()
            .observe(photo, weight, imported, thumb);
        for &i in branches {
            totals[i].observe(photo, weight, imported, thumb);
        }
    }
    for ((cat, sub), &i) in &groups.names {
        if totals[i].count > 0 {
            result
                .categories
                .entry(cat.clone())
                .or_default()
                .insert(sub.clone(), totals[i]);
        }
    }
    Ok(result)
}

fn build(
    db: &Connection,
    folder: i64,
    mut save: impl FnMut(i64, &Summary) -> Result<()>,
) -> Result<Summary> {
    let mut blocks = db.prepare_cached(
        "select distinct (id >> 13) from photos indexed by by_active_folder_import
        where folder=? and archived=0 and recycled=0 and missing=0",
    )?;
    let mut lookup =
        db.prepare_cached("select payload from folder_tag_parts where folder=? and block=?")?;
    let mut groups = None;
    let mut result = Summary::default();
    for block in blocks.query_map([folder], |r| r.get::<_, i64>(0))? {
        let block = block?;
        let cached: Option<Vec<u8>> = lookup.query_row([folder, block], |r| r.get(0)).optional()?;
        let part = match cached {
            Some(bytes) => serde_json::from_slice(&bytes)?,
            None => {
                if groups.is_none() {
                    groups = Some(load_groups(db)?);
                }
                let part = build_part(db, folder, block, groups.as_ref().unwrap())?;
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
    let folder: Option<i64> = host.read_db()?.query_row(
        "select fs.folder from folder_stats fs left join folder_tag_summaries s on s.folder=fs.folder
         where fs.active_count>0 and (s.payload is null or not exists(select 1 from folder_tag_parts p where p.folder=fs.folder))
         order by fs.active_count desc limit 1",
        [], |r| r.get(0)).optional()?;
    let Some(folder) = folder else {
        return Ok(false);
    };
    let token = crate::store::secret();
    host.db()?.execute(
        "insert into folder_tag_summaries(folder,token) values(?,?) on conflict(folder) do update set token=excluded.token",
        params![folder, token],
    )?;
    let mut parts = Vec::new();
    let bytes = {
        let db = host.read_db()?;
        let snapshot = db.unchecked_transaction()?;
        serde_json::to_vec(&build(&snapshot, folder, |block, summary| {
            parts.push((block, serde_json::to_vec(summary)?));
            Ok(())
        })?)?
    };
    // A concurrent edit deletes the reservation, so an older result cannot replace it.
    let mut db = host.db()?;
    let tx = db.transaction()?;
    let published = tx.execute(
        "update folder_tag_summaries set payload=? where folder=? and token=?",
        params![bytes, folder, token],
    )?;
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
