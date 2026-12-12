use crate::store::Host;
use anyhow::{Result, ensure};
use rusqlite::Connection;
use std::collections::{HashMap, VecDeque};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};

type Key = (String, String);
#[derive(Default)]
struct State {
    active: HashMap<Key, Arc<AtomicBool>>,
    early: VecDeque<(Key, Instant)>,
}
#[derive(Default)]
pub struct Registry(Mutex<State>);

fn key(client: &str, id: &str) -> Result<Key> {
    ensure!(
        id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()),
        "无效请求编号"
    );
    Ok((client.to_owned(), id.to_owned()))
}

impl State {
    fn check(&mut self, key: &Key) -> Result<()> {
        self.early.retain(|(_, t)| t.elapsed() < Duration::from_secs(30));
        if let Some(index) = self.early.iter().position(|(k, _)| k == key) {
            self.early.remove(index);
            anyhow::bail!("QUERY_CANCELLED");
        }
        ensure!(!self.active.contains_key(key), "重复请求编号");
        Ok(())
    }
}

impl Registry {
    pub fn check_cached(&self, client: &str, id: &str) -> Result<()> {
        self.0.lock().unwrap_or_else(|p| p.into_inner()).check(&key(client, id)?)
    }

    pub fn cancel(&self, client: &str, id: &str) -> Result<()> {
        let key = key(client, id)?;
        let mut s = self.0.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(flag) = s.active.get(&key) {
            flag.store(true, Ordering::Relaxed);
        } else {
            // A cancel can reach the host before its read has acquired a connection.
            if s.early.len() >= 256 {
                s.early.pop_front();
            }
            s.early.push_back((key, Instant::now()));
        }
        Ok(())
    }
    pub fn read<T>(
        &self,
        host: &Host,
        client: &str,
        id: Option<&str>,
        f: impl FnOnce(&Connection) -> Result<T>,
    ) -> Result<T> {
        let db = host.read_db()?;
        let Some(id) = id else { return f(&db) };
        let key = key(client, id)?;
        let flag = Arc::new(AtomicBool::new(false));
        {
            let mut s = self.0.lock().unwrap_or_else(|p| p.into_inner());
            s.check(&key)?;
            s.active.insert(key.clone(), flag.clone());
        }
        struct Running<'a>(&'a Registry, &'a Connection, Key);
        impl Drop for Running<'_> {
            fn drop(&mut self) {
                self.1.progress_handler(0, None::<fn() -> bool>);
                self.0
                    .0
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .active
                    .remove(&self.2);
            }
        }
        let _running = Running(self, &db, key);
        db.progress_handler(5000, Some(move || flag.load(Ordering::Relaxed)));
        f(&db)
    }
}

#[test]
fn cache_hits_honor_early_cancellation_once_per_client() -> Result<()> {
    let registry = Registry::default();
    let id = "abcde12345678900abcde12345678900";
    assert!(registry.check_cached("a", "bad").is_err());
    registry.cancel("a", id)?;
    registry.check_cached("b", id)?;
    assert_eq!(registry.check_cached("a", id).unwrap_err().to_string(), "QUERY_CANCELLED");
    registry.check_cached("a", id)
}
