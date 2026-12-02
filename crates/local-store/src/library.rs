//! The `Library` handle and its record helpers.

use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::RwLock;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use crate::asset_hash_index::AssetHashIndex;
use crate::consts::{MAX_ASSET_BYTES, MAX_SEARCH_SOURCE_BYTES};
use crate::derived_index::{DerivedIndex, FileMetadataKey, SearchFields, build_search_fields};
use crate::io::{file_name, system_time_ms};
use crate::io::{read_regular_file_limited, sha256};
use crate::search_index::SearchIndex;
use crate::types::{CoreError, WorkFolderRecord, WorkFolderSummary};
use crate::watch::WatchState;
use crate::work_folders::{name_warnings, normalized_name};

pub struct Library {
    pub(crate) root: PathBuf,
    pub(crate) records: RwLock<HashMap<String, WorkFolderRecord>>,
    pub(crate) write_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    pub(crate) file_watcher: Mutex<Option<WatchState>>,
    pub(crate) derived_index: DerivedIndex,
    pub(crate) asset_hash_index: Mutex<AssetHashIndex>,
    pub(crate) search_index: Mutex<SearchIndex>,
    pub(crate) search_watch_epoch: Arc<AtomicU64>,
    search_snapshot: RwLock<Option<Arc<SearchSnapshot>>>,
    #[cfg(test)]
    pub(crate) search_full_scan_count: AtomicU64,
    #[cfg(test)]
    pub(crate) search_after_list_hook: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    #[cfg(test)]
    pub(crate) search_fields_after_read_hook: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    #[cfg(test)]
    pub(crate) asset_hash_read_count: AtomicU64,
    pub(crate) asset_owner_index: Mutex<Option<AssetOwnerIndex>>,
    pub(crate) asset_owner_index_epoch: Arc<AtomicU64>,
}

pub(crate) struct SearchSnapshot {
    pub(crate) epoch: u64,
    scanned_at: Instant,
    pub(crate) ready: bool,
    pub(crate) summaries: Arc<Vec<WorkFolderSummary>>,
    pub(crate) summary_by_id: Option<Arc<HashMap<String, (usize, WorkFolderSummary)>>>,
    pub(crate) unindexed: std::collections::HashSet<String>,
}

pub(crate) struct AssetOwnerIndex {
    pub(crate) by_digest: HashMap<String, Vec<AssetOwnerCandidate>>,
    pub(crate) disabled: bool,
    pub(crate) epoch: u64,
}

#[derive(Clone)]
pub(crate) struct AssetOwnerCandidate {
    pub(crate) work_id: String,
    pub(crate) path: PathBuf,
    pub(crate) content_type: &'static str,
}

impl Library {
    const IDLE_WRITE_LOCK_LIMIT: usize = 256;

    pub fn open(root: impl AsRef<Path>) -> Result<Self, CoreError> {
        Self::open_with_cache(root, None)
    }

    /// Opens a library with an optional cache file in the application's cache
    /// directory. Cached data is disposable; Markdown work folders remain the
    /// source of truth.
    pub fn open_with_cache(
        root: impl AsRef<Path>,
        cache_file: Option<PathBuf>,
    ) -> Result<Self, CoreError> {
        let root = fs::canonicalize(root).map_err(|_| CoreError::InvalidLibrary)?;
        if !root.is_dir() {
            return Err(CoreError::InvalidLibrary);
        }

        let search_index_file = cache_file
            .as_ref()
            .map(|path| path.with_extension("search.sqlite3"));
        let search_index = SearchIndex::open(search_index_file)?;
        let asset_hash_index = AssetHashIndex::open(cache_file.clone())?;

        Ok(Self {
            root,
            records: RwLock::new(HashMap::new()),
            write_locks: Mutex::new(HashMap::new()),
            file_watcher: Mutex::new(None),
            derived_index: DerivedIndex::new(cache_file),
            asset_hash_index: Mutex::new(asset_hash_index),
            search_index: Mutex::new(search_index),
            search_watch_epoch: Arc::new(AtomicU64::new(0)),
            search_snapshot: RwLock::new(None),
            #[cfg(test)]
            search_full_scan_count: AtomicU64::new(0),
            #[cfg(test)]
            search_after_list_hook: Mutex::new(None),
            #[cfg(test)]
            search_fields_after_read_hook: Mutex::new(None),
            #[cfg(test)]
            asset_hash_read_count: AtomicU64::new(0),
            asset_owner_index: Mutex::new(None),
            asset_owner_index_epoch: Arc::new(AtomicU64::new(0)),
        })
    }

    pub(crate) fn cached_file_hash(&self, path: &Path) -> Result<(u64, String), CoreError> {
        self.file_hash(path, false)
    }

    pub(crate) fn verified_cached_file_hash(
        &self,
        path: &Path,
    ) -> Result<(u64, String), CoreError> {
        self.file_hash(path, true)
    }

    fn file_hash(
        &self,
        path: &Path,
        require_process_verification: bool,
    ) -> Result<(u64, String), CoreError> {
        for _ in 0..2 {
            let key = FileMetadataKey::read(path)?;
            let cached = if require_process_verification {
                self.derived_index.cached_verified_hash(&key)
            } else {
                self.derived_index.cached_hash(&key)
            };
            if let Some(digest) = cached {
                return Ok((key.size, digest));
            }
            if let Some(digest) = self
                .asset_hash_index
                .lock()
                .expect("asset hash index poisoned")
                .cached_hash(&key, require_process_verification)
            {
                return Ok((key.size, digest));
            }
            #[cfg(test)]
            self.asset_hash_read_count.fetch_add(1, Ordering::Relaxed);
            let bytes = read_regular_file_limited(path, MAX_ASSET_BYTES as u64)?;
            let digest = sha256(&bytes);
            let current_key = FileMetadataKey::read(path)?;
            if key == current_key && bytes.len() as u64 == key.size {
                self.derived_index.cache_hash(key.clone(), digest.clone());
                self.asset_hash_index
                    .lock()
                    .expect("asset hash index poisoned")
                    .cache_hash(key, digest.clone());
                return Ok((bytes.len() as u64, digest));
            }
        }
        Err(CoreError::Io(std::io::Error::other(
            "file changed while its derived hash was being calculated",
        )))
    }

    pub(crate) fn cached_search_fields_for_fingerprint(
        &self,
        path: &Path,
        heading_text: &str,
        heading_checkpoints: &[crate::types::SearchHeadingOffsetCheckpoint],
        aliases: &[String],
        expected_fingerprint: &str,
    ) -> Result<Option<(SearchFields, FileMetadataKey)>, CoreError> {
        self.calculate_search_fields(
            path,
            heading_text,
            heading_checkpoints,
            aliases,
            Some(expected_fingerprint),
        )
    }

    fn calculate_search_fields(
        &self,
        path: &Path,
        heading_text: &str,
        heading_checkpoints: &[crate::types::SearchHeadingOffsetCheckpoint],
        aliases: &[String],
        expected_fingerprint: Option<&str>,
    ) -> Result<Option<(SearchFields, FileMetadataKey)>, CoreError> {
        for _ in 0..2 {
            let key = FileMetadataKey::read(path)?;
            if expected_fingerprint.is_some_and(|expected| {
                serde_json::to_string(&key).is_ok_and(|fingerprint| fingerprint != expected)
            }) {
                return Ok(None);
            }
            if let Some(fields) = self.derived_index.cached_search_fields(&key) {
                return Ok(Some(((*fields).clone(), key)));
            }
            let bytes = read_regular_file_limited(path, MAX_SEARCH_SOURCE_BYTES)?;
            let source = String::from_utf8(bytes).map_err(|_| CoreError::InvalidInput)?;
            let fields = build_search_fields(source, heading_text, heading_checkpoints, aliases);
            #[cfg(test)]
            if let Some(hook) = self
                .search_fields_after_read_hook
                .lock()
                .expect("search fields hook lock poisoned")
                .take()
            {
                hook();
            }
            let current_key = FileMetadataKey::read(path)?;
            let fingerprint_matches = expected_fingerprint.is_none_or(|expected| {
                serde_json::to_string(&current_key).is_ok_and(|fingerprint| fingerprint == expected)
            });
            if key == current_key && fields.source.len() as u64 == key.size && fingerprint_matches {
                let result = fields.clone();
                self.derived_index
                    .cache_search_fields(key.clone(), fields.clone());
                return Ok(Some((result, current_key)));
            }
            if !fingerprint_matches {
                return Ok(None);
            }
        }
        Err(CoreError::Io(std::io::Error::other(
            "source changed while its search index was being calculated",
        )))
    }

    pub(crate) fn persist_derived_index(&self) {
        self.derived_index.persist();
        self.asset_hash_index
            .lock()
            .expect("asset hash index poisoned")
            .flush();
    }

    pub(crate) fn invalidate_asset_owner_index(&self) {
        self.asset_owner_index_epoch.fetch_add(1, Ordering::AcqRel);
        *self
            .asset_owner_index
            .lock()
            .expect("asset owner index poisoned") = None;
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub(crate) fn record(&self, id: &str) -> Result<WorkFolderRecord, CoreError> {
        self.records
            .read()
            .expect("work folder index lock poisoned")
            .get(id)
            .cloned()
            .ok_or(CoreError::NotFound)
    }

    pub(crate) fn refresh_record(&self, record: WorkFolderRecord) {
        let mut records = self
            .records
            .write()
            .expect("work folder index lock poisoned");
        records.retain(|_, existing| existing.path != record.path);
        records.insert(record.id.clone(), record);
        self.search_watch_epoch.fetch_add(1, Ordering::AcqRel);
    }

    pub(crate) fn cached_search_snapshot(&self) -> Option<Arc<SearchSnapshot>> {
        self.cached_search_state().filter(|snapshot| snapshot.ready)
    }

    pub(crate) fn cached_search_progress(&self) -> Option<Arc<SearchSnapshot>> {
        let snapshot = self
            .search_snapshot
            .read()
            .expect("search snapshot lock poisoned")
            .clone()?;
        let epoch = self.search_watch_epoch.load(Ordering::Acquire);
        (!snapshot.ready
            && snapshot.epoch == epoch
            && snapshot.scanned_at.elapsed() < Duration::from_secs(30))
        .then_some(snapshot)
    }

    pub(crate) fn search_watcher_enabled(&self) -> bool {
        self.file_watcher
            .lock()
            .expect("watcher lock poisoned")
            .is_some()
    }

    fn cached_search_state(&self) -> Option<Arc<SearchSnapshot>> {
        if self
            .file_watcher
            .lock()
            .expect("watcher lock poisoned")
            .is_none()
        {
            return None;
        }
        let snapshot = self
            .search_snapshot
            .read()
            .expect("search snapshot lock poisoned")
            .clone()?;
        let epoch = self.search_watch_epoch.load(Ordering::Acquire);
        (snapshot.epoch == epoch && snapshot.scanned_at.elapsed() < Duration::from_secs(30))
            .then_some(snapshot)
    }

    pub(crate) fn remember_search_progress(
        &self,
        summaries: Arc<Vec<WorkFolderSummary>>,
        unindexed: std::collections::HashSet<String>,
        epoch: u64,
    ) {
        if self.search_watch_epoch.load(Ordering::Acquire) != epoch {
            return;
        }
        *self
            .search_snapshot
            .write()
            .expect("search snapshot lock poisoned") = Some(Arc::new(SearchSnapshot {
            epoch,
            scanned_at: Instant::now(),
            ready: false,
            summaries,
            summary_by_id: None,
            unindexed,
        }));
    }

    pub(crate) fn remember_search_snapshot(
        &self,
        summaries: Arc<Vec<WorkFolderSummary>>,
        unindexed: std::collections::HashSet<String>,
        epoch: u64,
    ) {
        if self.search_watch_epoch.load(Ordering::Acquire) != epoch {
            return;
        }
        let summary_by_id = summaries
            .iter()
            .enumerate()
            .map(|(position, summary)| (summary.id.clone(), (position, summary.clone())))
            .collect();
        *self
            .search_snapshot
            .write()
            .expect("search snapshot lock poisoned") = Some(Arc::new(SearchSnapshot {
            epoch,
            scanned_at: Instant::now(),
            ready: true,
            summaries,
            summary_by_id: Some(Arc::new(summary_by_id)),
            unindexed,
        }));
    }

    pub(crate) fn summary(&self, record: &WorkFolderRecord) -> WorkFolderSummary {
        let metadata = fs::symlink_metadata(&record.source_path)
            .ok()
            .or_else(|| fs::metadata(&record.path).ok());
        let preview_version = FileMetadataKey::read(&record.source_path)
            .map(|key| key.preview_version())
            .unwrap_or_else(|_| {
                metadata
                    .as_ref()
                    .map(|metadata| {
                        format!(
                            "{}:{}",
                            metadata.len(),
                            metadata
                                .modified()
                                .ok()
                                .and_then(system_time_ms)
                                .unwrap_or_default()
                        )
                    })
                    .unwrap_or_default()
            });
        let modified_ms = metadata
            .as_ref()
            .and_then(|metadata| metadata.modified().ok())
            .and_then(system_time_ms)
            .unwrap_or_default();
        let mut warnings = name_warnings(&file_name(&record.path));
        warnings.extend(record.notices.clone());
        WorkFolderSummary {
            id: record.id.clone(),
            name: file_name(&record.path),
            path: record.path.to_string_lossy().into_owned(),
            modified_ms,
            preview_version,
            source_file: record.source_file.clone(),
            kind: if record.source_file == "document.md" {
                "document"
            } else {
                "presentation"
            }
            .into(),
            warnings,
        }
    }

    pub(crate) fn validate_work_folder_path(&self, path: &Path) -> Result<(), CoreError> {
        let metadata = fs::symlink_metadata(path).map_err(|_| CoreError::NotFound)?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err(CoreError::PathRejected);
        }
        let canonical = fs::canonicalize(path).map_err(|_| CoreError::PathRejected)?;
        if canonical.parent() != Some(self.root.as_path()) {
            return Err(CoreError::PathRejected);
        }
        Ok(())
    }

    pub(crate) fn name_collision_exists(&self, name: &str) -> Result<bool, CoreError> {
        let normalized = normalized_name(name);
        for entry in fs::read_dir(&self.root)? {
            let entry = entry?;
            let file_type = entry.file_type()?;
            if file_type.is_dir()
                && !file_type.is_symlink()
                && normalized_name(&file_name(&entry.path())) == normalized
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// The per-work-folder write lock. Every read-modify-write of an existing
    /// folder's index record (refresh, removal) and every filesystem move of
    /// its folder must hold this guard for the folder's id across the whole
    /// sequence; lock order is always per-id guard first, index lock second.
    /// (Fresh creates mint a new id under no guard; nothing else can name it
    /// yet. Re-lists instead hold the index write lock across discovery so
    /// the whole-index replace is atomic against refresh/remove.)
    pub(crate) fn write_lock(&self, id: &str) -> Arc<Mutex<()>> {
        let mut locks = self.write_locks.lock().expect("write lock table poisoned");
        if locks.len() >= Self::IDLE_WRITE_LOCK_LIMIT {
            // A lock remains in the table only while an operation still owns
            // an Arc to it. This keeps synchronization correct for active ids
            // while bounding idle ids after library churn.
            locks.retain(|_, lock| Arc::strong_count(lock) > 1);
        }
        locks
            .entry(id.to_owned())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn per_work_locks_keep_active_ids_and_bound_idle_ids() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::open(root.path()).unwrap();
        let active = library.write_lock("active");
        let active_guard = active.lock().unwrap();
        for id in 0..2_000 {
            drop(library.write_lock(&format!("work-{id}")));
        }
        let locks = library.write_locks.lock().unwrap();
        assert!(locks.contains_key("active"));
        assert!(locks.len() <= Library::IDLE_WRITE_LOCK_LIMIT);
        drop(locks);
        drop(active_guard);
    }
}
