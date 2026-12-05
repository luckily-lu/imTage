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

impl Registry {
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
            s.early
                .retain(|(_, t)| t.elapsed() < Duration::from_secs(30));
            if let Some(index) = s.early.iter().position(|(k, _)| *k == key) {
                s.early.remove(index);
                anyhow::bail!("QUERY_CANCELLED");
            }
            ensure!(!s.active.contains_key(&key), "重复请求编号");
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
