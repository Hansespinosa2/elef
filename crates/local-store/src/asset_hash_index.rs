//! Disposable media fingerprints stored outside portable work folders.
//!
//! The file metadata key is derived from the asset path, change time, identity,
//! and size. A missing, corrupt, or full cache only causes the asset to be
//! hashed again; it never changes the bytes stored in the work folder.

use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rusqlite::{
    Connection, ErrorCode, OptionalExtension, Transaction, TransactionBehavior, params,
};
use sha2::{Digest, Sha256};

use crate::derived_index::FileMetadataKey;
use crate::types::CoreError;

const SCHEMA_VERSION: i64 = 3;
const MAX_ENTRIES: usize = 1_000_000;
const MAX_DATABASE_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_DATABASE_PAGES: i64 = (MAX_DATABASE_BYTES / 4096) as i64;
const PENDING_BATCH_SIZE: usize = 512;
const MAX_PROCESS_VERIFIED_ENTRIES: usize = 250_000;
const PRUNE_HEADROOM_ENTRIES: usize = 10_000;
const MAX_CACHE_OPEN_ATTEMPTS: usize = 4;
const CACHE_OPEN_WAIT_BUDGET: Duration = Duration::from_secs(5);

struct PendingHash {
    path: String,
    digest: String,
    last_used: i64,
}

struct VerifiedEntry {
    path: String,
    last_used: i64,
}

/// A bounded SQLite cache so listings of a large, stable media library do not
/// churn through the smaller in-process source/hash LRU on every traversal.
pub(crate) struct AssetHashIndex {
    connection: Connection,
    enabled: bool,
    clock: i64,
    entry_count: usize,
    max_entries: usize,
    #[cfg(test)]
    prune_count: usize,
    pending_hashes: HashMap<String, PendingHash>,
    pending_touches: HashMap<String, i64>,
    verified_this_process: HashMap<String, VerifiedEntry>,
    verified_lru: BTreeSet<(i64, String)>,
    max_verified_entries: usize,
}

impl AssetHashIndex {
    pub(crate) fn open(cache_file: Option<PathBuf>) -> Result<Self, CoreError> {
        let database_file = cache_file.map(|path| path.with_extension("asset-hashes.sqlite3"));
        if let Some(path) = &database_file {
            if let Some(parent) = path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            if let Some(connection) = open_persistent_connection(path) {
                return Ok(Self::from_connection(connection, MAX_ENTRIES));
            }
        }

        let mut connection = Connection::open_in_memory().map_err(sql_error)?;
        initialize(&mut connection).map_err(sql_error)?;
        Ok(Self::from_connection(connection, MAX_ENTRIES))
    }

    fn from_connection(connection: Connection, max_entries: usize) -> Self {
        let clock = connection
            .query_row(
                "SELECT COALESCE(MAX(last_used), 0) FROM asset_hashes",
                [],
                |row| row.get(0),
            )
            .unwrap_or(0);
        let entry_count = connection
            .query_row(
                "SELECT entry_count FROM asset_hash_index_state WHERE id = 1",
                [],
                |row| row.get::<_, i64>(0),
            )
            .map(|count| usize::try_from(count).unwrap_or(usize::MAX))
            .unwrap_or_default();
        Self {
            connection,
            enabled: true,
            clock,
            entry_count,
            max_entries,
            #[cfg(test)]
            prune_count: 0,
            pending_hashes: HashMap::new(),
            pending_touches: HashMap::new(),
            verified_this_process: HashMap::new(),
            verified_lru: BTreeSet::new(),
            max_verified_entries: MAX_PROCESS_VERIFIED_ENTRIES,
        }
    }

    pub(crate) fn cached_hash(
        &mut self,
        key: &FileMetadataKey,
        require_process_verification: bool,
    ) -> Option<String> {
        if !self.enabled || !key.is_cacheable() {
            return None;
        }
        let cache_key = key.cache_identity();
        if require_process_verification {
            let path = self
                .verified_this_process
                .get(&cache_key)
                .map(|entry| entry.path.clone())?;
            let used_at = self.tick();
            self.mark_verified(cache_key.clone(), path, used_at);
        }
        if self.pending_hashes.contains_key(&cache_key) {
            let used_at = self.tick();
            let entry = self.pending_hashes.get_mut(&cache_key)?;
            entry.last_used = used_at;
            return Some(entry.digest.clone());
        }
        let cached = self
            .connection
            .query_row(
                "SELECT path, digest, integrity FROM asset_hashes WHERE cache_key = ?1",
                [&cache_key],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                },
            )
            .optional();
        let (path, digest, integrity) = match cached {
            Ok(Some(cached)) => cached,
            Ok(None) => return None,
            Err(_) => {
                self.enabled = false;
                self.pending_hashes.clear();
                self.pending_touches.clear();
                return None;
            }
        };
        if path != key.path()
            || !is_digest(&digest)
            || integrity != integrity_for(&cache_key, &path, &digest)
        {
            if self
                .connection
                .execute(
                    "DELETE FROM asset_hashes WHERE cache_key = ?1",
                    [&cache_key],
                )
                .is_ok_and(|deleted| deleted > 0)
            {
                self.entry_count = self.entry_count.saturating_sub(1);
            }
            return None;
        }
        let used_at = self.tick();
        self.pending_touches.insert(cache_key.clone(), used_at);
        self.flush_if_full();
        Some(digest)
    }

    pub(crate) fn cache_hash(&mut self, key: FileMetadataKey, digest: String) {
        if !self.enabled || !key.is_cacheable() || !is_digest(&digest) {
            return;
        }
        let cache_key = key.cache_identity();
        let last_used = self.tick();
        self.pending_touches.remove(&cache_key);
        self.pending_hashes.insert(
            cache_key.clone(),
            PendingHash {
                path: key.path().to_owned(),
                digest,
                last_used,
            },
        );
        self.mark_verified(cache_key, key.path().to_owned(), last_used);
        self.flush_if_full();
    }

    pub(crate) fn invalidate_path(&mut self, path: &std::path::Path) {
        let path = path.to_string_lossy().into_owned();
        self.pending_hashes.retain(|_, entry| entry.path != path);
        let invalidated = self
            .verified_this_process
            .iter()
            .filter(|(_, entry)| entry.path == path)
            .map(|(cache_key, entry)| (cache_key.clone(), entry.last_used))
            .collect::<Vec<_>>();
        for (cache_key, last_used) in invalidated {
            self.verified_this_process.remove(&cache_key);
            self.verified_lru.remove(&(last_used, cache_key));
        }
        if self.enabled {
            match self
                .connection
                .execute("DELETE FROM asset_hashes WHERE path = ?1", [&path])
            {
                Ok(deleted) => self.entry_count = self.entry_count.saturating_sub(deleted),
                Err(_) => self.enabled = false,
            }
        }
    }

    pub(crate) fn flush(&mut self) {
        if !self.enabled || (self.pending_hashes.is_empty() && self.pending_touches.is_empty()) {
            return;
        }
        if self.flush_pending().is_err() {
            // A full cache is disposable. Evict old entries and retry once;
            // if storage is unavailable, hashing remains correct without it.
            if self.prune_oldest().is_err() || self.flush_pending().is_err() {
                self.enabled = false;
                self.pending_hashes.clear();
                self.pending_touches.clear();
            }
        }
    }

    fn flush_if_full(&mut self) {
        if self.pending_hashes.len() + self.pending_touches.len() >= PENDING_BATCH_SIZE {
            self.flush();
        }
    }

    fn flush_pending(&mut self) -> Result<(), rusqlite::Error> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        enum Change<'a> {
            Hash(&'a str, &'a PendingHash),
            Touch(&'a str, i64),
        }
        let mut changes = self
            .pending_hashes
            .iter()
            .map(|(cache_key, entry)| {
                (
                    entry.last_used,
                    cache_key.as_str(),
                    Change::Hash(cache_key, entry),
                )
            })
            .chain(
                self.pending_touches
                    .iter()
                    .filter_map(|(cache_key, last_used)| {
                        (!self.pending_hashes.contains_key(cache_key)).then_some((
                            *last_used,
                            cache_key.as_str(),
                            Change::Touch(cache_key, *last_used),
                        ))
                    }),
            )
            .collect::<Vec<_>>();
        changes.sort_by(|left, right| (left.0, left.1).cmp(&(right.0, right.1)));
        for (_, _, change) in changes {
            match change {
                Change::Hash(cache_key, entry) => {
                    let integrity = integrity_for(cache_key, &entry.path, &entry.digest);
                    transaction.execute(
                        "INSERT INTO asset_hashes(cache_key, path, digest, integrity, last_used)
                         VALUES (?1, ?2, ?3, ?4, ?5)
                         ON CONFLICT(cache_key) DO UPDATE SET
                           path = excluded.path,
                           digest = excluded.digest,
                           integrity = excluded.integrity,
                           last_used = MAX(asset_hashes.last_used, excluded.last_used)",
                        params![
                            cache_key,
                            entry.path,
                            entry.digest,
                            integrity,
                            entry.last_used
                        ],
                    )?;
                }
                Change::Touch(cache_key, last_used) => {
                    transaction.execute(
                        "UPDATE asset_hashes SET last_used = MAX(last_used, ?2) WHERE cache_key = ?1",
                        params![cache_key, last_used],
                    )?;
                }
            }
        }
        let current_count = transaction.query_row(
            "SELECT entry_count FROM asset_hash_index_state WHERE id = 1",
            [],
            |row| row.get::<_, i64>(0),
        )?;
        let mut entry_count = usize::try_from(current_count).unwrap_or(usize::MAX);
        let pruned = entry_count > self.max_entries;
        if pruned {
            let target =
                self.max_entries
                    .saturating_sub(if self.max_entries > PRUNE_HEADROOM_ENTRIES {
                        PRUNE_HEADROOM_ENTRIES
                    } else {
                        0
                    });
            entry_count = prune_to_target(&transaction, target)?;
        }
        transaction.commit()?;
        self.entry_count = entry_count;
        #[cfg(test)]
        if pruned {
            self.prune_count = self.prune_count.saturating_add(1);
        }
        self.pending_hashes.clear();
        self.pending_touches.clear();
        Ok(())
    }

    fn prune_oldest(&mut self) -> Result<(), rusqlite::Error> {
        let transaction = self.connection.transaction()?;
        let count = self.max_entries / 10;
        let deleted = transaction.execute(
            "DELETE FROM asset_hashes WHERE cache_key IN (
               SELECT cache_key FROM asset_hashes ORDER BY last_used ASC, cache_key ASC LIMIT ?1
             )",
            [i64::try_from(count.max(1)).unwrap_or(i64::MAX)],
        )?;
        transaction.commit()?;
        self.entry_count = self.entry_count.saturating_sub(deleted);
        #[cfg(test)]
        if deleted > 0 {
            self.prune_count = self.prune_count.saturating_add(1);
        }
        Ok(())
    }

    fn tick(&mut self) -> i64 {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
            .min(i64::MAX as u128) as i64;
        self.clock = now.max(self.clock.saturating_add(1));
        self.clock
    }

    fn mark_verified(&mut self, cache_key: String, path: String, last_used: i64) {
        if let Some(previous) = self.verified_this_process.remove(&cache_key) {
            self.verified_lru
                .remove(&(previous.last_used, cache_key.clone()));
        }
        self.verified_lru.insert((last_used, cache_key.clone()));
        self.verified_this_process
            .insert(cache_key, VerifiedEntry { path, last_used });
        while self.verified_this_process.len() > self.max_verified_entries {
            let Some((oldest_used, oldest_key)) = self.verified_lru.pop_first() else {
                break;
            };
            self.verified_this_process.remove(&oldest_key);
            debug_assert!(oldest_used <= last_used);
        }
    }

    #[cfg(test)]
    fn set_max_entries(&mut self, max_entries: usize) {
        self.max_entries = max_entries;
    }

    #[cfg(test)]
    fn set_max_verified_entries(&mut self, max_entries: usize) {
        self.max_verified_entries = max_entries;
        while self.verified_this_process.len() > max_entries {
            let Some((last_used, cache_key)) = self.verified_lru.pop_first() else {
                break;
            };
            self.verified_this_process.remove(&cache_key);
            let _ = last_used;
        }
    }

    #[cfg(test)]
    fn entry_count(&self) -> usize {
        self.connection
            .query_row("SELECT COUNT(*) FROM asset_hashes", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap() as usize
    }

    #[cfg(test)]
    fn prune_count(&self) -> usize {
        self.prune_count
    }
}

fn open_persistent_connection(path: &std::path::Path) -> Option<Connection> {
    open_persistent_connection_with_budget(path, CACHE_OPEN_WAIT_BUDGET)
}

fn open_persistent_connection_with_budget(
    path: &std::path::Path,
    wait_budget: Duration,
) -> Option<Connection> {
    let mut connection = Connection::open(path).ok()?;
    let deadline = Instant::now() + wait_budget;
    for attempt in 0..MAX_CACHE_OPEN_ATTEMPTS {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return None;
        }
        connection.busy_timeout(remaining).ok()?;
        match initialize(&mut connection) {
            Ok(()) => return Some(connection),
            Err(error) if is_cache_corruption(&error) => {
                drop(connection);
                remove_cache_files(path);
                let mut connection = Connection::open(path).ok()?;
                connection
                    .busy_timeout(deadline.saturating_duration_since(Instant::now()))
                    .ok()?;
                initialize(&mut connection).ok()?;
                return Some(connection);
            }
            Err(error) if is_transient_lock(&error) && attempt + 1 < MAX_CACHE_OPEN_ATTEMPTS => {
                // Several Libraries can start against the same sidecar at
                // once. Initialization is atomic, so a busy result is safe
                // to retry before falling back to an in-memory cache.
                let backoff = Duration::from_millis(10_u64 << attempt);
                std::thread::sleep(backoff.min(deadline.saturating_duration_since(Instant::now())));
            }
            // Full, permission, and I/O errors leave shared cache files
            // untouched. The caller falls back to memory and can rehash.
            Err(_) => return None,
        }
    }
    None
}

fn is_cache_corruption(error: &rusqlite::Error) -> bool {
    matches!(
        error,
        rusqlite::Error::SqliteFailure(code, _)
            if matches!(code.code, ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase)
    )
}

fn is_transient_lock(error: &rusqlite::Error) -> bool {
    matches!(
        error,
        rusqlite::Error::SqliteFailure(code, _)
            if matches!(code.code, ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
    )
}

fn initialize(connection: &mut Connection) -> Result<(), rusqlite::Error> {
    connection.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")?;
    {
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let version =
            transaction.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))?;
        if version != SCHEMA_VERSION {
            transaction.execute_batch(
                "DROP TABLE IF EXISTS asset_hashes;
                 DROP TABLE IF EXISTS asset_hash_index_state;",
            )?;
        }
        transaction.execute_batch(
            "CREATE TABLE IF NOT EXISTS asset_hashes (
           cache_key TEXT PRIMARY KEY NOT NULL,
           path TEXT NOT NULL,
           digest TEXT NOT NULL,
           integrity TEXT NOT NULL,
           last_used INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS asset_hash_index_state (
           id INTEGER PRIMARY KEY CHECK (id = 1),
           entry_count INTEGER NOT NULL
         );
         INSERT OR IGNORE INTO asset_hash_index_state(id, entry_count)
           SELECT 1, (SELECT COUNT(*) FROM asset_hashes)
           WHERE NOT EXISTS (SELECT 1 FROM asset_hash_index_state WHERE id = 1);
         CREATE TRIGGER IF NOT EXISTS asset_hashes_count_insert
           AFTER INSERT ON asset_hashes
           BEGIN
             UPDATE asset_hash_index_state SET entry_count = entry_count + 1 WHERE id = 1;
           END;
         CREATE TRIGGER IF NOT EXISTS asset_hashes_count_delete
           AFTER DELETE ON asset_hashes
           BEGIN
             UPDATE asset_hash_index_state SET entry_count = MAX(0, entry_count - 1) WHERE id = 1;
           END;
         CREATE INDEX IF NOT EXISTS index_asset_hashes_by_path ON asset_hashes(path);
         CREATE INDEX IF NOT EXISTS index_asset_hashes_by_lru ON asset_hashes(last_used, cache_key);",
        )?;
        transaction.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        transaction.commit()?;
    }
    connection.execute_batch("PRAGMA temp_store = MEMORY;")?;
    connection.pragma_update(None, "max_page_count", MAX_DATABASE_PAGES)?;
    Ok(())
}

fn prune_to_target(
    transaction: &Transaction<'_>,
    target_entries: usize,
) -> Result<usize, rusqlite::Error> {
    let entry_count = transaction.query_row(
        "SELECT entry_count FROM asset_hash_index_state WHERE id = 1",
        [],
        |row| row.get::<_, i64>(0),
    )?;
    let total = usize::try_from(entry_count).unwrap_or(usize::MAX);
    let excess = total.saturating_sub(target_entries);
    if excess > 0 {
        transaction.execute(
            "DELETE FROM asset_hashes WHERE cache_key IN (
               SELECT cache_key FROM asset_hashes ORDER BY last_used ASC, cache_key ASC LIMIT ?1
             )",
            [i64::try_from(excess).unwrap_or(i64::MAX)],
        )?;
    }
    Ok(total.saturating_sub(excess))
}

fn integrity_for(cache_key: &str, path: &str, digest: &str) -> String {
    let mut hasher = Sha256::new();
    for value in [cache_key, path, digest] {
        hasher.update((value.len() as u64).to_le_bytes());
        hasher.update(value.as_bytes());
    }
    hex::encode(hasher.finalize())
}

fn is_digest(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn remove_cache_files(path: &std::path::Path) {
    let _ = fs::remove_file(path);
    let mut wal = path.as_os_str().to_os_string();
    wal.push("-wal");
    let _ = fs::remove_file(PathBuf::from(wal));
    let mut shm = path.as_os_str().to_os_string();
    shm.push("-shm");
    let _ = fs::remove_file(PathBuf::from(shm));
}

fn sql_error(error: rusqlite::Error) -> CoreError {
    CoreError::Io(std::io::Error::other(error))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(index: usize) -> FileMetadataKey {
        FileMetadataKey::test_key(
            format!("/library/work/images/{index:064x}.png"),
            index as u64,
        )
    }

    #[test]
    fn persistent_cache_keeps_more_than_the_old_hash_lru_capacity() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("asset-hashes.sqlite3");
        let mut index = AssetHashIndex::open(Some(path.clone())).unwrap();
        let first = key(0);
        let first_digest = format!("{:064x}", 0x1234);
        index.cache_hash(first.clone(), first_digest.clone());
        for value in 1..50_001 {
            index.cache_hash(key(value), format!("{value:064x}"));
        }
        index.flush();
        drop(index);

        let mut reopened = AssetHashIndex::open(Some(path)).unwrap();
        assert_eq!(reopened.cached_hash(&first, false), Some(first_digest));
        assert_eq!(reopened.entry_count(), 50_001);
    }

    #[test]
    fn bounded_cache_evicts_the_least_recently_used_fingerprint() {
        let mut index = AssetHashIndex::open(None).unwrap();
        index.set_max_entries(2);
        let oldest = key(1);
        let recent = key(2);
        let inserted = key(3);
        index.cache_hash(oldest.clone(), format!("{:064x}", 1));
        index.cache_hash(recent.clone(), format!("{:064x}", 2));
        index.flush();
        assert_eq!(
            index.cached_hash(&oldest, false),
            Some(format!("{:064x}", 1))
        );
        index.cache_hash(inserted.clone(), format!("{:064x}", 3));
        index.flush();

        assert_eq!(index.entry_count(), 2);
        assert!(index.cached_hash(&oldest, false).is_some());
        assert!(index.cached_hash(&inserted, false).is_some());
        assert!(index.cached_hash(&recent, false).is_none());
    }

    #[test]
    fn corrupted_cache_rows_miss_and_are_recomputed() {
        let mut index = AssetHashIndex::open(None).unwrap();
        let key = key(5);
        index.cache_hash(key.clone(), format!("{:064x}", 5));
        index.flush();
        index
            .connection
            .execute(
                "UPDATE asset_hashes SET digest = ?2 WHERE cache_key = ?1",
                params![key.cache_identity(), format!("{:064x}", 6)],
            )
            .unwrap();

        assert_eq!(index.cached_hash(&key, false), None);
    }

    #[test]
    fn process_verification_uses_bounded_lru_eviction() {
        let mut index = AssetHashIndex::open(None).unwrap();
        index.set_max_verified_entries(2);
        let first = key(10);
        let second = key(11);
        let third = key(12);
        for item in [&first, &second] {
            index.cache_hash(item.clone(), format!("{:064x}", item.size));
        }
        index.flush();
        assert!(index.cached_hash(&first, true).is_some());
        index.cache_hash(third.clone(), format!("{:064x}", third.size));

        assert!(index.cached_hash(&first, true).is_some());
        assert!(index.cached_hash(&second, true).is_none());
        assert!(index.cached_hash(&third, true).is_some());
    }

    #[test]
    fn invalidating_one_path_preserves_verification_for_other_assets() {
        let mut index = AssetHashIndex::open(None).unwrap();
        let first = key(20);
        let second = key(21);
        index.cache_hash(first.clone(), format!("{:064x}", first.size));
        index.cache_hash(second.clone(), format!("{:064x}", second.size));
        index.flush();

        index.invalidate_path(std::path::Path::new(first.path()));

        assert!(index.cached_hash(&first, true).is_none());
        assert!(index.cached_hash(&second, true).is_some());
    }

    #[test]
    fn held_reader_does_not_unlink_a_busy_persistent_cache() {
        let directory = tempfile::tempdir().unwrap();
        let cache_config = directory.path().join("cache.json");
        let cache_file = cache_config.with_extension("asset-hashes.sqlite3");
        let cached = key(30);
        {
            let mut index = AssetHashIndex::open(Some(cache_config.clone())).unwrap();
            index.cache_hash(cached.clone(), format!("{:064x}", cached.size));
            index.flush();
        }

        let holder = Connection::open(&cache_file).unwrap();
        holder
            .execute_batch("PRAGMA journal_mode = DELETE;")
            .unwrap();
        holder
            .execute_batch("BEGIN; SELECT cache_key FROM asset_hashes;")
            .unwrap();
        let file_before = fs::read(&cache_file).unwrap();
        let fallback = AssetHashIndex::open(Some(cache_config)).unwrap();
        let file_after = fs::read(&cache_file).unwrap();

        assert_eq!(file_after, file_before);
        assert_eq!(
            holder
                .query_row("SELECT COUNT(*) FROM asset_hashes", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            1
        );
        let fallback_database_path = fallback
            .connection
            .query_row("PRAGMA database_list", [], |row| row.get::<_, String>(2))
            .unwrap();
        assert!(fallback_database_path.is_empty());
        holder.execute_batch("ROLLBACK;").unwrap();
    }

    #[test]
    fn cache_pruning_uses_headroom_instead_of_counting_every_batch() {
        let mut index = AssetHashIndex::open(None).unwrap();
        index.set_max_entries(10_500);
        for value in 0..10_752 {
            index.cache_hash(key(value), format!("{value:064x}"));
        }
        index.flush();

        assert_eq!(index.entry_count(), 500);
        assert_eq!(index.prune_count(), 1);

        for value in 20_000..29_000 {
            index.cache_hash(key(value), format!("{value:064x}"));
        }
        index.flush();

        assert_eq!(index.entry_count(), 9_500);
        assert_eq!(index.prune_count(), 1);
        let plan = index
            .connection
            .prepare(
                "EXPLAIN QUERY PLAN SELECT cache_key FROM asset_hashes
                 ORDER BY last_used ASC, cache_key ASC LIMIT 1",
            )
            .unwrap()
            .query_map([], |row| row.get::<_, String>(3))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .join(" ");
        assert!(plan.contains("index_asset_hashes_by_lru"), "{plan}");
    }

    #[test]
    fn shared_cache_capacity_uses_the_transactional_cross_connection_count() {
        let directory = tempfile::tempdir().unwrap();
        let cache_config = directory.path().join("cache.json");
        let mut first = AssetHashIndex::open(Some(cache_config.clone())).unwrap();
        let mut second = AssetHashIndex::open(Some(cache_config)).unwrap();
        first.set_max_entries(2);
        second.set_max_entries(2);

        for value in 0..20 {
            let index = if value % 2 == 0 {
                &mut first
            } else {
                &mut second
            };
            index.cache_hash(key(value), format!("{value:064x}"));
            index.flush();
        }

        assert!(first.entry_count() <= 2);
        assert_eq!(
            first
                .connection
                .query_row(
                    "SELECT entry_count FROM asset_hash_index_state WHERE id = 1",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
            i64::try_from(first.entry_count()).unwrap()
        );
    }

    #[test]
    fn durable_lru_touches_from_stale_connections_keep_the_latest_entry() {
        let directory = tempfile::tempdir().unwrap();
        let cache_config = directory.path().join("cache.json");
        let mut writer = AssetHashIndex::open(Some(cache_config.clone())).unwrap();
        let mut stale_writer = AssetHashIndex::open(Some(cache_config)).unwrap();
        writer.set_max_entries(20);
        stale_writer.set_max_entries(20);
        let keys = (0..21).map(key).collect::<Vec<_>>();

        for (index, cache_key) in keys.iter().take(20).enumerate() {
            writer.cache_hash(cache_key.clone(), format!("{index:064x}"));
            writer.flush();
        }
        let most_recent = &keys[19];
        assert_eq!(
            stale_writer.cached_hash(most_recent, false),
            Some(format!("{:064x}", 19))
        );
        stale_writer.flush();

        writer.cache_hash(keys[20].clone(), format!("{:064x}", 20));
        writer.flush();

        assert_eq!(
            stale_writer.cached_hash(most_recent, false),
            Some(format!("{:064x}", 19))
        );
        assert!(stale_writer.cached_hash(&keys[0], false).is_none());
    }

    #[test]
    fn reverse_flush_order_does_not_make_an_older_access_look_newer() {
        let directory = tempfile::tempdir().unwrap();
        let cache_config = directory.path().join("cache.json");
        let mut first = AssetHashIndex::open(Some(cache_config.clone())).unwrap();
        first.set_max_entries(2);
        let older = key(101);
        let newer = key(102);
        let next = key(103);
        first.cache_hash(older.clone(), format!("{:064x}", 101));
        first.cache_hash(newer.clone(), format!("{:064x}", 102));
        first.flush();
        drop(first);

        let mut stale = AssetHashIndex::open(Some(cache_config.clone())).unwrap();
        let mut recent = AssetHashIndex::open(Some(cache_config)).unwrap();
        recent.set_max_entries(2);
        assert!(stale.cached_hash(&older, false).is_some());
        std::thread::sleep(Duration::from_millis(2));
        assert!(recent.cached_hash(&newer, false).is_some());
        recent.flush();
        stale.flush();

        recent.cache_hash(next.clone(), format!("{:064x}", 103));
        recent.flush();

        assert!(recent.cached_hash(&newer, false).is_some());
        assert!(recent.cached_hash(&next, false).is_some());
        assert!(recent.cached_hash(&older, false).is_none());
    }

    #[test]
    fn persistent_cache_open_retries_share_one_wait_budget() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("asset-hashes.sqlite3");
        let holder = Connection::open(&path).unwrap();
        holder
            .execute_batch("PRAGMA journal_mode = WAL; BEGIN IMMEDIATE;")
            .unwrap();

        let started = Instant::now();
        let opened = open_persistent_connection_with_budget(&path, Duration::from_millis(50));

        assert!(opened.is_none());
        assert!(started.elapsed() < Duration::from_millis(300));
        holder.execute_batch("ROLLBACK;").unwrap();
    }

    #[test]
    fn concurrent_cache_open_initializes_schema_and_count_in_one_transaction() {
        let directory = tempfile::tempdir().unwrap();
        let cache_config = directory.path().join("cache.json");
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
        let workers = (0..8)
            .map(|index| {
                let path = cache_config.clone();
                let barrier = std::sync::Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    let mut cache = AssetHashIndex::open(Some(path)).unwrap();
                    cache.cache_hash(key(index), format!("{index:064x}"));
                    cache.flush();
                })
            })
            .collect::<Vec<_>>();
        for worker in workers {
            worker.join().unwrap();
        }

        let index = AssetHashIndex::open(Some(cache_config)).unwrap();

        assert_eq!(index.entry_count(), 8);
        assert_eq!(
            index
                .connection
                .query_row(
                    "SELECT entry_count FROM asset_hash_index_state WHERE id = 1",
                    [],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
            8
        );
    }
}
