//! Presence filters for one- and two-character filename searches.
//! Missing blocks are always searched; positive hits are verified against the filename.
use crate::store::Shared;
use anyhow::Result;
use rusqlite::{Connection, params};
use std::time::Duration;

const BLOCK: i64 = 4096;
const BYTES: usize = 8192;
const MAX_BLOCKS: i64 = 16384;

fn key(first: char, second: Option<char>) -> u64 {
    let first = first.to_ascii_lowercase() as u64 + 1;
    let second = second.map_or(0, |c| c.to_ascii_lowercase() as u64 + 1);
    (first << 21) | second
}

fn positions(key: u64) -> [usize; 2] {
    let hash = crate::browse::splitmix64(key);
    [
        hash as usize % (8 * BYTES),
        (hash >> 32) as usize % (8 * BYTES),
    ]
}

fn record(bits: &mut [u8], name: &str) {
    let mut previous = None;
    for c in name.chars() {
        for k in [Some(key(c, None)), previous.map(|p| key(p, Some(c)))]
            .into_iter()
            .flatten()
        {
            for bit in positions(k) {
                bits[bit / 8] |= 1 << (bit % 8);
            }
        }
        previous = Some(c);
    }
}

pub fn candidates(db: &Connection, needle: &str) -> Result<Option<Vec<(i64, i64)>>> {
    let mut chars = needle.chars();
    let Some(first) = chars.next() else {
        return Ok(None);
    };
    let second = chars.next();
    if chars.next().is_some() {
        return Ok(None);
    }
    let max: i64 = db.query_row("select coalesce(max(id),0) from photos", [], |r| r.get(0))?;
    let blocks = max.saturating_add(BLOCK - 1) / BLOCK;
    if blocks > MAX_BLOCKS
        || db.query_row("select exists(select 1 from photos where id<=0)", [], |r| {
            r.get::<_, bool>(0)
        })?
    {
        return Ok(None);
    }
    let wanted = positions(key(first, second));
    let mut possible = vec![true; blocks as usize];
    let mut stmt = db.prepare_cached(
        "select block,bits from short_name_blocks where bits is not null and block>=0 and block<?",
    )?;
    let mut rows = stmt.query([blocks])?;
    while let Some(row) = rows.next()? {
        let block: usize = row.get(0)?;
        let bits = row.get_ref(1)?.as_blob()?;
        if bits.len() == BYTES {
            possible[block] = wanted.iter().all(|&b| bits[b / 8] & (1 << (b % 8)) != 0);
        }
    }
    if possible.iter().filter(|&&v| v).count() * 4 > possible.len() {
        return Ok(None);
    }
    let mut ranges: Vec<(i64, i64)> = Vec::new();
    for (block, _) in possible.iter().enumerate().filter(|(_, yes)| **yes) {
        let low = block as i64 * BLOCK + 1;
        if let Some((_, high)) = ranges.last_mut().filter(|(_, high)| *high == low - 1) {
            *high += BLOCK;
        } else {
            ranges.push((low, low + BLOCK - 1));
        }
    }
    Ok((ranges.len() <= 100).then_some(ranges))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skips_only_blocks_proven_to_lack_a_short_name() -> Result<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(
            "create table photos(id integer primary key,name text);
            create table short_name_blocks(block integer primary key,token text,bits blob);
            insert into photos values(40960,'x');",
        )?;
        for block in 0..10 {
            let mut bits = vec![0; BYTES];
            record(&mut bits, if block == 3 { "aB冬雪" } else { "sample" });
            db.execute(
                "insert into short_name_blocks values(?,'test',?)",
                params![block, bits],
            )?;
        }
        for needle in ["AB", "冬", "冬雪"] {
            assert_eq!(
                candidates(&db, needle)?,
                Some(vec![(3 * BLOCK + 1, 4 * BLOCK)])
            );
        }
        assert_eq!(candidates(&db, "氙氚")?, Some(vec![]));
        assert_eq!(candidates(&db, "sa")?, None);
        db.execute("delete from short_name_blocks where block=4", [])?;
        assert_eq!(
            candidates(&db, "冬雪")?,
            Some(vec![(3 * BLOCK + 1, 5 * BLOCK)])
        );
        Ok(())
    }
}

fn fill_batch(host: &Shared) -> Result<bool> {
    if host.tagger.is_running() || crate::import::active(host)? {
        return Ok(false);
    }
    let reader = host.read_db()?;
    let max: i64 = reader.query_row("select coalesce(max(id),0) from photos", [], |r| r.get(0))?;
    let blocks = max.saturating_add(BLOCK - 1) / BLOCK;
    if blocks == 0 || blocks > MAX_BLOCKS {
        return Ok(false);
    }
    let mut pending = vec![true; blocks as usize];
    let mut stmt = reader.prepare(
        "select block from short_name_blocks where bits is not null and block>=0 and block<?",
    )?;
    for block in stmt.query_map([blocks], |r| r.get::<_, usize>(0))? {
        pending[block?] = false;
    }
    let pending: Vec<_> = pending
        .into_iter()
        .enumerate()
        .filter(|(_, p)| *p)
        .take(24)
        .map(|(b, _)| b as i64)
        .collect();
    if pending.is_empty() {
        return Ok(false);
    }
    let token = crate::store::secret();
    {
        let mut writer = host.db()?;
        let tx = writer.transaction()?;
        for &b in &pending {
            tx.execute(
                "insert or replace into short_name_blocks(block,token,bits) values(?,?,null)",
                params![b, token],
            )?;
        }
        tx.commit()?;
    }
    let mut scan = reader.prepare("select name from photos where id between ? and ?")?;
    for b in pending {
        let mut bits = vec![0; BYTES];
        {
            let mut rows = scan.query([b * BLOCK + 1, (b + 1) * BLOCK])?;
            while let Some(row) = rows.next()? {
                record(&mut bits, row.get_ref(0)?.as_str()?);
            }
        }
        host.db()?.execute(
            "update short_name_blocks set bits=? where block=? and token=?",
            params![bits, b, token],
        )?;
    }
    Ok(true)
}

pub fn warm(host: Shared) {
    std::thread::spawn(move || {
        let mut delay = Duration::from_secs(2);
        loop {
            std::thread::sleep(delay);
            if *host.shutdown.borrow() {
                return;
            }
            delay = match fill_batch(&host) {
                Ok(true) => Duration::from_millis(60),
                Ok(false) => Duration::from_secs(8),
                Err(e) => {
                    eprintln!("准备短词索引失败：{e:#}");
                    Duration::from_secs(15)
                }
            };
        }
    });
}
