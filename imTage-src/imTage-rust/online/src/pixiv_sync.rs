//! Implicit bidirectional Pixiv bookmark sync (no user toggle / no settings UI).
//!
//! Guarantees:
//! - Outbox-first: pending local favorite/unfavorite actions push to Pixiv before any pull.
//! - First-sync union: pre-existing local Pixiv favorites not yet on Pixiv are pushed up
//!   rather than erased.
//! - Full auto-ingest: remote Pixiv bookmarks (public + private) missing locally are queued
//!   in small gentle batches (<= 4 works at a time) through the verified imTageOL pipeline.
//! - Non-destructive unbookmark: removing a bookmark on Pixiv clears local favorite status
//!   while keeping downloaded files intact on disk.

use super::*;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_PAGES_PER_RESTRICT: usize = 100;
const AUTO_BATCH_WORKS: usize = 4;

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct OutboxOp {
    pub bookmarked: bool,
    pub updated_at: i64,
    pub retries: u32,
}

impl Default for OutboxOp {
    fn default() -> Self {
        Self {
            bookmarked: false,
            updated_at: 0,
            retries: 0,
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct SyncLedger {
    pub schema: u32,
    pub user_id: i64,
    pub outbox: BTreeMap<String, OutboxOp>,
    pub known_remote: BTreeSet<String>,
    pub skipped_remote: HashMap<String, String>,
    pub last_full_sync: i64,
}

fn ledger_path(dir: &Path) -> PathBuf {
    if dir.as_os_str().is_empty() {
        PathBuf::new()
    } else {
        dir.join("pixiv_sync.json")
    }
}

fn read_ledger(dir: &Path) -> SyncLedger {
    let p = ledger_path(dir);
    if !p.as_os_str().is_empty()
        && p.is_file()
        && let Ok(bytes) = fs::read(&p)
        && let Ok(mut parsed) = serde_json::from_slice::<SyncLedger>(&bytes)
        && parsed.schema == 1
    {
        parsed.schema = 1;
        return parsed;
    }
    SyncLedger {
        schema: 1,
        ..Default::default()
    }
}

fn write_ledger(dir: &Path, ledger: &SyncLedger) -> Result<()> {
    let p = ledger_path(dir);
    if p.as_os_str().is_empty() {
        return Ok(());
    }
    config::atomic(&p, &serde_json::to_vec(ledger)?)
}

/// Safe to invoke even before the online Tokio engine has started (e.g. from local mode).
pub fn enqueue_offline_outbox(dir: &Path, remote: &str, bookmarked: bool) -> Result<()> {
    if !config::has_pixiv_credentials(dir) {
        return Ok(());
    }
    if remote.is_empty() || remote.len() > 20 || !remote.bytes().all(|b| b.is_ascii_digit()) {
        return Ok(());
    }
    let mut ledger = read_ledger(dir);
    ledger.outbox.insert(
        remote.to_owned(),
        OutboxOp {
            bookmarked,
            updated_at: now_unix(),
            retries: 0,
        },
    );
    write_ledger(dir, &ledger)
}

pub(crate) struct SyncCoordinator {
    dir: PathBuf,
    ledger: Mutex<SyncLedger>,
    run_lock: AsyncMutex<()>,
}

impl SyncCoordinator {
    pub(crate) fn open(dir: &Path) -> Self {
        let ledger = read_ledger(dir);
        Self {
            dir: dir.to_path_buf(),
            ledger: Mutex::new(ledger),
            run_lock: AsyncMutex::new(()),
        }
    }

    pub(crate) fn enqueue_local(&self, remote: &str, bookmarked: bool) -> Result<()> {
        let mut guard = self.ledger.lock().unwrap();
        self.merge_disk_outbox_locked(&mut guard);
        guard.outbox.insert(
            remote.to_owned(),
            OutboxOp {
                bookmarked,
                updated_at: now_unix(),
                retries: 0,
            },
        );
        if bookmarked {
            guard.skipped_remote.remove(remote);
        }
        write_ledger(&self.dir, &guard)
    }

    pub(crate) fn reset_account(&self) {
        let mut guard = self.ledger.lock().unwrap();
        *guard = SyncLedger {
            schema: 1,
            ..Default::default()
        };
        let _ = write_ledger(&self.dir, &guard);
    }

    fn merge_disk_outbox_locked(&self, mem: &mut SyncLedger) {
        let disk = read_ledger(&self.dir);
        for (remote, op) in disk.outbox {
            let replace = mem
                .outbox
                .get(&remote)
                .is_none_or(|cur| op.updated_at > cur.updated_at);
            if replace {
                mem.outbox.insert(remote, op);
            }
        }
    }
}

#[derive(Clone, Debug)]
struct LocalPixivWork {
    favorite: bool,
    saved_pages: HashSet<i64>,
    total: i64,
    all_trashed: bool,
}

#[derive(Default, Debug, PartialEq, Eq)]
struct SyncPlan {
    push_add: Vec<String>,
    local_fav: Vec<String>,
    local_unfav: Vec<String>,
    download: Vec<String>,
    skip_reasons: Vec<(String, String)>,
}

fn compute_sync_plan(
    ledger: &SyncLedger,
    remote_works: &BTreeMap<String, Value>,
    local_works: &HashMap<String, LocalPixivWork>,
) -> SyncPlan {
    let mut plan = SyncPlan::default();

    // 1. Inspect every remote Pixiv bookmark.
    for (remote, raw) in remote_works {
        if ledger.outbox.contains_key(remote) {
            continue;
        }
        if raw["visible"] == false {
            plan.skip_reasons.push((remote.clone(), "deleted".into()));
            continue;
        }
        let is_ugoira = field(raw, "type") == "ugoira" || number(&raw["illust_type"]) == 2;
        if is_ugoira {
            plan.skip_reasons.push((remote.clone(), "ugoira".into()));
            continue;
        }
        let remote_total = number(&raw["page_count"]).max(1);
        if let Some(loc) = local_works.get(remote) {
            if loc.all_trashed {
                plan.skip_reasons.push((remote.clone(), "trashed".into()));
                continue;
            }
            let expected = remote_total.max(loc.total).max(1);
            let missing_any = (0..expected).any(|p| !loc.saved_pages.contains(&p));
            if missing_any {
                plan.download.push(remote.clone());
            } else if !loc.favorite {
                plan.local_fav.push(remote.clone());
            }
        } else {
            plan.download.push(remote.clone());
        }
    }

    // 2. Inspect locally favorited Pixiv artworks missing from remote_works.
    for (remote, loc) in local_works {
        if !loc.favorite || loc.all_trashed || remote_works.contains_key(remote) {
            continue;
        }
        if ledger.outbox.contains_key(remote) {
            continue;
        }
        if ledger.known_remote.contains(remote) {
            // Previously synced from Pixiv, now unbookmarked on Pixiv -> clear local favorite (keep files).
            plan.local_unfav.push(remote.clone());
        } else {
            // Pre-existing local favorite never seen remotely (first-sync union) -> push up to Pixiv!
            plan.push_add.push(remote.clone());
        }
    }

    plan.push_add.sort();
    plan.local_fav.sort();
    plan.local_unfav.sort();
    plan.download.sort();
    plan
}

impl Engine {
    pub(crate) async fn run_pixiv_sync_once(self: &Arc<Self>) {
        let Ok(_guard) = self.sync.run_lock.try_lock() else {
            return;
        };
        let settings = self.settings();
        if settings.disabled.iter().any(|s| s == "pixiv") {
            return;
        }
        let Ok(acc) = config::accounts(&settings) else {
            return;
        };
        if field(&acc, "token").is_empty() && field(&acc, "refresh").is_empty() {
            return;
        }

        // Phase 1: Flush local outbox to Pixiv FIRST.
        let outbox_ok = self.flush_pixiv_outbox().await;
        if !outbox_ok {
            return;
        }

        // Phase 2: Pull Pixiv bookmarks and reconcile with local imTageOL.
        if self.host.is_none() || settings.root.as_os_str().is_empty() {
            return;
        }
        let Ok(uid) = self.pixiv_user_id().await else {
            return;
        };
        {
            let mut ledger = self.sync.ledger.lock().unwrap();
            self.sync.merge_disk_outbox_locked(&mut ledger);
            if !ledger.outbox.is_empty() {
                return;
            }
            if ledger.user_id > 0 && ledger.user_id != uid {
                ledger.known_remote.clear();
                ledger.skipped_remote.clear();
            }
            ledger.user_id = uid;
            let _ = write_ledger(&self.sync.dir, &ledger);
        }

        let Some(remote_works) = self.fetch_all_pixiv_bookmarks(uid).await else {
            return;
        };

        let Ok(local_resp) = self
            .host_call(
                "POST",
                "/v1/admin/artwork",
                Some(json!({"op": "pixiv_sync_state"})),
            )
            .await
        else {
            return;
        };
        let mut local_works = HashMap::new();
        if let Some(arr) = local_resp["items"].as_array() {
            for item in arr {
                let remote = field(item, "remote").to_owned();
                if remote.is_empty() {
                    continue;
                }
                let saved_pages: HashSet<i64> = item["savedPages"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_i64)
                    .collect();
                local_works.insert(
                    remote,
                    LocalPixivWork {
                        favorite: item["favorite"] == true,
                        saved_pages,
                        total: number(&item["total"]).max(1),
                        all_trashed: item["allTrashed"] == true,
                    },
                );
            }
        }

        let plan = {
            let mut ledger = self.sync.ledger.lock().unwrap();
            self.sync.merge_disk_outbox_locked(&mut ledger);
            compute_sync_plan(&ledger, &remote_works, &local_works)
        };

        // Record non-downloadable skip reasons (ugoira / deleted / trashed).
        if !plan.skip_reasons.is_empty() {
            let mut ledger = self.sync.ledger.lock().unwrap();
            for (r, reason) in &plan.skip_reasons {
                ledger.skipped_remote.insert(r.clone(), reason.clone());
            }
            let _ = write_ledger(&self.sync.dir, &ledger);
        }

        // First-sync union: push pre-existing local Pixiv favorites up to Pixiv.
        for remote in &plan.push_add {
            let _ = self.sync.enqueue_local(remote, true);
        }
        if !plan.push_add.is_empty() {
            let _ = self.flush_pixiv_outbox().await;
        }

        // Apply local favorite updates without touching files on disk.
        for remote in &plan.local_fav {
            let _ = self
                .host_call(
                    "POST",
                    "/v1/admin/artwork",
                    Some(json!({"op": "sync_favorite", "site": "pixiv", "remote": remote, "value": true})),
                )
                .await;
        }
        for remote in &plan.local_unfav {
            let _ = self
                .host_call(
                    "POST",
                    "/v1/admin/artwork",
                    Some(json!({"op": "sync_favorite", "site": "pixiv", "remote": remote, "value": false})),
                )
                .await;
        }

        // Queue missing remote bookmarks in small gentle batches through imTageOL.
        let mut remaining_downloads = 0usize;
        let mut enqueued_works = 0usize;
        for remote in &plan.download {
            if self.has_queued_work("pixiv", remote) {
                continue;
            }
            if enqueued_works >= AUTO_BATCH_WORKS || self.active_download_count() >= 6 {
                remaining_downloads += 1;
                continue;
            }
            let Some(raw) = remote_works.get(remote) else {
                continue;
            };
            let Some(converted) = self.convert_unfiltered("pixiv", raw) else {
                continue;
            };
            if converted["animated"] == true {
                continue;
            }
            let total = number(&converted["total"]).max(1);
            let pages_arr = converted["pages"].as_array().map(Vec::as_slice).unwrap_or(&[]);
            if pages_arr.len() < total as usize {
                continue;
            }
            let saved_set = local_works
                .get(remote)
                .map(|w| &w.saved_pages);
            let missing_pages: Vec<i64> = (0..total)
                .filter(|p| {
                    saved_set.is_none_or(|s| !s.contains(p))
                        && !field(&pages_arr[*p as usize], "original").is_empty()
                })
                .collect();
            if missing_pages.is_empty() {
                continue;
            }
            let payload = json!({
                "work": converted,
                "pages": missing_pages,
                "heart": true,
                "autoSync": true,
                "selected": false,
                "redownload": false,
            });
            if self.jobs("downloads/submit", &payload).await.is_ok() {
                enqueued_works += 1;
            }
        }

        // Update known_remote snapshot ONLY after complete pull.
        {
            let mut ledger = self.sync.ledger.lock().unwrap();
            let mut next_known: BTreeSet<String> = remote_works.keys().cloned().collect();
            for r in &plan.push_add {
                if !ledger.outbox.contains_key(r) {
                    next_known.insert(r.clone());
                }
            }
            ledger.known_remote = next_known;
            ledger.last_full_sync = now_unix();
            let _ = write_ledger(&self.sync.dir, &ledger);
        }

        // If more remote bookmarks remain to be batched into imTageOL, schedule gentle continuation.
        if remaining_downloads > 0 {
            let engine = self.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(25)).await;
                engine.spawn_pixiv_sync();
            });
        }
    }

    async fn flush_pixiv_outbox(&self) -> bool {
        let pending: Vec<(String, OutboxOp)> = {
            let mut ledger = self.sync.ledger.lock().unwrap();
            self.sync.merge_disk_outbox_locked(&mut ledger);
            let mut items: Vec<_> = ledger
                .outbox
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            items.sort_by_key(|(_, op)| op.updated_at);
            items
        };
        if pending.is_empty() {
            return true;
        }
        for (remote, op) in pending {
            let (path, form) = if op.bookmarked {
                (
                    "/v2/illust/bookmark/add",
                    vec![
                        ("illust_id", remote.clone()),
                        ("restrict", "public".to_owned()),
                    ],
                )
            } else {
                (
                    "/v1/illust/bookmark/delete",
                    vec![("illust_id", remote.clone())],
                )
            };
            match self.post_pixiv_form(path, &form).await {
                Ok(_) => {
                    let mut ledger = self.sync.ledger.lock().unwrap();
                    if ledger
                        .outbox
                        .get(&remote)
                        .is_some_and(|cur| cur.updated_at <= op.updated_at)
                    {
                        ledger.outbox.remove(&remote);
                        if op.bookmarked {
                            ledger.known_remote.insert(remote);
                        } else {
                            ledger.known_remote.remove(&remote);
                        }
                        let _ = write_ledger(&self.sync.dir, &ledger);
                    }
                }
                Err(err) => {
                    let msg = format!("{err:#}");
                    let terminal = (!op.bookmarked && msg.contains("HTTP 404"))
                        || msg.contains("HTTP 400");
                    let mut ledger = self.sync.ledger.lock().unwrap();
                    if terminal {
                        ledger.outbox.remove(&remote);
                        let _ = write_ledger(&self.sync.dir, &ledger);
                        continue;
                    }
                    if let Some(cur) = ledger.outbox.get_mut(&remote) {
                        cur.retries = cur.retries.saturating_add(1);
                    }
                    let _ = write_ledger(&self.sync.dir, &ledger);
                    return false;
                }
            }
            tokio::time::sleep(Duration::from_millis(350)).await;
        }
        true
    }

    async fn fetch_all_pixiv_bookmarks(&self, uid: i64) -> Option<BTreeMap<String, Value>> {
        let mut works: BTreeMap<String, Value> = BTreeMap::new();
        for restrict in ["public", "private"] {
            let mut next_url = format!(
                "https://app-api.pixiv.net/v1/user/bookmarks/illust?user_id={uid}&restrict={restrict}&filter=for_android"
            );
            for page_idx in 0..MAX_PAGES_PER_RESTRICT {
                if page_idx > 0 {
                    tokio::time::sleep(Duration::from_millis(1100)).await;
                }
                let Ok(url) = Url::parse(&next_url) else {
                    break;
                };
                if url.scheme() != "https" || url.host_str() != Some("app-api.pixiv.net") {
                    break;
                }
                match self.fetch("pixiv", url, true, 12 << 20, None).await {
                    Ok(bytes) => {
                        let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
                            return None;
                        };
                        let Some(arr) = body["illusts"].as_array() else {
                            return None;
                        };
                        for item in arr {
                            let id = number(&item["id"]);
                            if id > 0 {
                                works.entry(id.to_string()).or_insert_with(|| item.clone());
                            }
                        }
                        let nxt = field(&body, "next_url");
                        if nxt.is_empty() {
                            break;
                        }
                        next_url = nxt.to_owned();
                    }
                    Err(err) => {
                        let msg = format!("{err:#}");
                        // Private bookmarks may return 403/404 for certain token types; keep public sync intact.
                        if restrict == "private" && (msg.contains("HTTP 403") || msg.contains("HTTP 404")) {
                            break;
                        }
                        return None;
                    }
                }
            }
        }
        Some(works)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_remote(id: &str, pages: i64, kind: &str, visible: bool) -> Value {
        json!({
            "id": id.parse::<i64>().unwrap(),
            "type": kind,
            "page_count": pages,
            "visible": visible,
        })
    }

    #[test]
    fn first_sync_unions_local_favorites_and_downloads_remote() {
        let ledger = SyncLedger {
            schema: 1,
            ..Default::default()
        };
        let mut remote = BTreeMap::new();
        remote.insert("100".into(), mk_remote("100", 1, "illust", true));
        remote.insert("200".into(), mk_remote("200", 1, "ugoira", true));
        remote.insert("300".into(), mk_remote("300", 2, "illust", true));

        let mut local = HashMap::new();
        // Pre-existing local Pixiv favorite never synced before -> push up, don't erase!
        local.insert(
            "999".into(),
            LocalPixivWork {
                favorite: true,
                saved_pages: HashSet::from([0]),
                total: 1,
                all_trashed: false,
            },
        );
        // Local saved 300 completely but not favorited -> mark favorite without redownload!
        local.insert(
            "300".into(),
            LocalPixivWork {
                favorite: false,
                saved_pages: HashSet::from([0, 1]),
                total: 2,
                all_trashed: false,
            },
        );

        let plan = compute_sync_plan(&ledger, &remote, &local);
        assert_eq!(plan.push_add, vec!["999"]);
        assert_eq!(plan.local_fav, vec!["300"]);
        assert_eq!(plan.download, vec!["100"]);
        assert!(plan.local_unfav.is_empty());
        assert_eq!(plan.skip_reasons, vec![("200".into(), "ugoira".into())]);
    }

    #[test]
    fn subsequent_sync_unfavorites_remotely_removed_and_respects_outbox_and_trash() {
        let mut ledger = SyncLedger {
            schema: 1,
            ..Default::default()
        };
        ledger.known_remote.insert("500".into());
        ledger.known_remote.insert("600".into());
        ledger.outbox.insert(
            "600".into(),
            OutboxOp {
                bookmarked: true,
                updated_at: 100,
                retries: 0,
            },
        );

        let mut remote = BTreeMap::new();
        remote.insert("700".into(), mk_remote("700", 1, "illust", true));

        let mut local = HashMap::new();
        // 500 was known remotely, now removed on Pixiv -> un-favorite locally.
        local.insert(
            "500".into(),
            LocalPixivWork {
                favorite: true,
                saved_pages: HashSet::from([0]),
                total: 1,
                all_trashed: false,
            },
        );
        // 600 has pending outbox add -> must NOT be unfavorited!
        local.insert(
            "600".into(),
            LocalPixivWork {
                favorite: true,
                saved_pages: HashSet::from([0]),
                total: 1,
                all_trashed: false,
            },
        );
        // 700 was explicitly trashed locally -> skip auto redownload.
        local.insert(
            "700".into(),
            LocalPixivWork {
                favorite: false,
                saved_pages: HashSet::new(),
                total: 1,
                all_trashed: true,
            },
        );

        let plan = compute_sync_plan(&ledger, &remote, &local);
        assert_eq!(plan.local_unfav, vec!["500"]);
        assert!(plan.download.is_empty());
        assert_eq!(plan.skip_reasons, vec![("700".into(), "trashed".into())]);
    }
}
