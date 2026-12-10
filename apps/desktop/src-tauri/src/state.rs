use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use local_store::Library;

use crate::error::CommandError;
use crate::library::{LibraryStatus, library_status};

#[derive(Default)]
pub(crate) struct DesktopState {
    pub(crate) library: RwLock<Option<Arc<Library>>>,
    pub(crate) root: RwLock<Option<PathBuf>>,
    pub(crate) library_generation: std::sync::atomic::AtomicU64,
    // Serializes library replacement against pending-import commits. Readers
    // may complete work against the active root while a switch waits.
    pub(crate) library_binding: RwLock<()>,
    pub(crate) pending_import: Arc<std::sync::Mutex<Option<PendingImport>>>,
    pub(crate) open_files: std::sync::Mutex<VecDeque<PathBuf>>,
    pub(crate) import_in_flight: Arc<std::sync::atomic::AtomicBool>,
    search_source_streams: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    #[cfg(any(
        target_os = "macos",
        all(feature = "desktop-dev", feature = "webdriver")
    ))]
    pub(crate) update_installing: std::sync::atomic::AtomicBool,
    #[cfg(any(
        target_os = "macos",
        all(feature = "desktop-dev", feature = "webdriver")
    ))]
    pub(crate) prepared_update: std::sync::Mutex<Option<crate::updates::PreparedUpdate>>,
    pub(crate) app_ready: std::sync::atomic::AtomicBool,
}

/// An archive waiting for an import-conflict choice. Byte imports stage the
/// archive in a temp file owned by the app; dialog imports reference the
/// user's file, which the app must never delete.
#[derive(Clone, Debug)]
pub(crate) struct PendingImport {
    pub(crate) path: PathBuf,
    pub(crate) staged: bool,
    pub(crate) library_root: PathBuf,
    pub(crate) existing_name: Option<String>,
}

/// Keeps a native source stream cancellable for as long as its blocking
/// reader is alive, even if Tauri drops the async command future.
pub(crate) struct SearchSourceStreamLease {
    stream_id: String,
    cancelled: Arc<AtomicBool>,
    registry: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
}

impl SearchSourceStreamLease {
    pub(crate) fn cancellation_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.cancelled)
    }
}

impl Drop for SearchSourceStreamLease {
    fn drop(&mut self) {
        let mut streams = self
            .registry
            .lock()
            .expect("search stream registry poisoned");
        if streams
            .get(&self.stream_id)
            .is_some_and(|active| Arc::ptr_eq(active, &self.cancelled))
        {
            streams.remove(&self.stream_id);
        }
    }
}

pub(crate) fn store_pending_import(
    state: &DesktopState,
    path: PathBuf,
    staged: bool,
    library_root: PathBuf,
    existing_name: Option<String>,
) -> Result<(), CommandError> {
    let mut slot = state
        .pending_import
        .lock()
        .expect("pending import lock poisoned");
    if slot.is_some() {
        if staged {
            let _ = fs::remove_file(path);
        }
        return Err(CommandError::new(
            "import_pending",
            "Finish or cancel the import that is already waiting for a choice.",
            false,
        ));
    }
    *slot = Some(PendingImport {
        path,
        staged,
        library_root,
        existing_name,
    });
    Ok(())
}

pub(crate) fn take_pending_import(state: &DesktopState) -> Option<PendingImport> {
    state
        .pending_import
        .lock()
        .expect("pending import lock poisoned")
        .take()
}

pub(crate) fn discard_pending_import(pending: &PendingImport) {
    if pending.staged {
        let _ = fs::remove_file(&pending.path);
    }
}

impl DesktopState {
    pub(crate) fn begin_search_source_stream(
        &self,
        stream_id: String,
    ) -> Result<SearchSourceStreamLease, CommandError> {
        if stream_id.is_empty() || stream_id.len() > 128 {
            return Err(CommandError::new(
                "invalid_input",
                "The source stream identifier is invalid.",
                false,
            ));
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        let mut streams = self
            .search_source_streams
            .lock()
            .expect("search stream registry poisoned");
        if streams.contains_key(&stream_id) {
            return Err(CommandError::new(
                "invalid_input",
                "The source stream identifier is already active.",
                false,
            ));
        }
        streams.insert(stream_id.clone(), Arc::clone(&cancelled));
        drop(streams);
        Ok(SearchSourceStreamLease {
            stream_id,
            cancelled,
            registry: Arc::clone(&self.search_source_streams),
        })
    }

    pub(crate) fn cancel_search_source_stream(&self, stream_id: &str) -> bool {
        let streams = self
            .search_source_streams
            .lock()
            .expect("search stream registry poisoned");
        let Some(cancelled) = streams.get(stream_id) else {
            return false;
        };
        cancelled.store(true, Ordering::Release);
        true
    }

    #[cfg(test)]
    pub(crate) fn use_library(&self, path: PathBuf) -> Result<LibraryStatus, CommandError> {
        self.use_library_with_cache(path, None)
    }

    #[cfg(test)]
    pub(crate) fn use_library_with_cache(
        &self,
        path: PathBuf,
        cache_file: Option<PathBuf>,
    ) -> Result<LibraryStatus, CommandError> {
        self.use_library_with_cache_before_commit(path, cache_file, |_| Ok(()))
    }

    pub(crate) fn use_library_with_cache_before_commit<F>(
        &self,
        path: PathBuf,
        cache_file: Option<PathBuf>,
        before_commit: F,
    ) -> Result<LibraryStatus, CommandError>
    where
        F: FnOnce(&LibraryStatus) -> Result<(), CommandError>,
    {
        let _binding = self
            .library_binding
            .write()
            .expect("library binding lock poisoned");
        let library = Arc::new(Library::open_with_cache(path, cache_file)?);
        library.enable_watching()?;
        let root = library.root().to_path_buf();
        let next_generation = self
            .library_generation
            .load(std::sync::atomic::Ordering::Acquire)
            .wrapping_add(1);
        let status = library_status(&library, &root, next_generation)?;
        before_commit(&status)?;
        *self.library.write().expect("library state lock poisoned") = Some(library);
        *self.root.write().expect("root state lock poisoned") = Some(root.clone());
        self.library_generation
            .store(next_generation, std::sync::atomic::Ordering::Release);
        Ok(status)
    }

    pub(crate) fn use_library_with_cache_if_unset(
        &self,
        path: PathBuf,
        cache_file: Option<PathBuf>,
    ) -> Result<bool, CommandError> {
        let _binding = self
            .library_binding
            .write()
            .expect("library binding lock poisoned");
        if self
            .library
            .read()
            .expect("library state lock poisoned")
            .is_some()
        {
            return Ok(false);
        }
        let library = Arc::new(Library::open_with_cache(path, cache_file)?);
        library.enable_watching()?;
        let root = library.root().to_path_buf();
        let next_generation = self
            .library_generation
            .load(std::sync::atomic::Ordering::Acquire)
            .wrapping_add(1);
        library_status(&library, &root, next_generation)?;
        *self.library.write().expect("library state lock poisoned") = Some(library);
        *self.root.write().expect("root state lock poisoned") = Some(root);
        self.library_generation
            .store(next_generation, std::sync::atomic::Ordering::Release);
        Ok(true)
    }

    pub(crate) fn current_library(&self) -> Result<Arc<Library>, CommandError> {
        self.library
            .read()
            .expect("library state lock poisoned")
            .clone()
            .ok_or_else(|| CommandError::new("not_found", "Choose a library folder first.", false))
    }

    #[cfg(test)]
    pub(crate) fn current_library_snapshot(&self) -> Result<(Arc<Library>, PathBuf), CommandError> {
        let _binding = self
            .library_binding
            .read()
            .expect("library binding lock poisoned");
        let library = self.current_library()?;
        let root = library.root().to_path_buf();
        Ok((library, root))
    }

    pub(crate) fn current_library_versioned(&self) -> Result<(Arc<Library>, u64), CommandError> {
        let _binding = self
            .library_binding
            .read()
            .expect("library binding lock poisoned");
        let library = self.current_library()?;
        let generation = self
            .library_generation
            .load(std::sync::atomic::Ordering::Acquire);
        Ok((library, generation))
    }

    /// Run an operation against the selected library while preventing a root
    /// switch from committing between the generation check and the operation.
    pub(crate) fn with_library_generation<T>(
        &self,
        expected_generation: u64,
        operation: impl FnOnce(&Library) -> Result<T, CommandError>,
    ) -> Result<T, CommandError> {
        let _binding = self
            .library_binding
            .read()
            .expect("library binding lock poisoned");
        let library = self.current_library()?;
        let current_generation = self
            .library_generation
            .load(std::sync::atomic::Ordering::Acquire);
        if current_generation != expected_generation {
            return Err(CommandError::new(
                "library_changed",
                "The selected library changed. Reopen this Work before continuing.",
                true,
            ));
        }
        operation(&library)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;

    #[test]
    fn library_status_snapshot_waits_for_an_atomic_library_switch() {
        let first_root = tempfile::tempdir().unwrap();
        let second_root = tempfile::tempdir().unwrap();
        let first_path = fs::canonicalize(first_root.path()).unwrap();
        let second_path = fs::canonicalize(second_root.path()).unwrap();
        let writer_second_path = second_path.clone();
        let first = Arc::new(Library::open(&first_path).unwrap());
        let second = Arc::new(Library::open(&second_path).unwrap());
        let state = Arc::new(DesktopState::default());
        {
            let _binding = state.library_binding.write().unwrap();
            *state.library.write().unwrap() = Some(first);
            *state.root.write().unwrap() = Some(first_path.clone());
        }

        let (switched_sender, switched_receiver) = mpsc::channel();
        let (continue_sender, continue_receiver) = mpsc::channel();
        let writer_state = state.clone();
        let writer = thread::spawn(move || {
            let _binding = writer_state.library_binding.write().unwrap();
            *writer_state.library.write().unwrap() = Some(second);
            switched_sender.send(()).unwrap();
            continue_receiver.recv().unwrap();
            *writer_state.root.write().unwrap() = Some(writer_second_path);
        });
        switched_receiver.recv().unwrap();

        let (snapshot_sender, snapshot_receiver) = mpsc::channel();
        let reader_state = state.clone();
        let reader = thread::spawn(move || {
            snapshot_sender
                .send(reader_state.current_library_snapshot())
                .unwrap();
        });
        assert!(
            snapshot_receiver
                .recv_timeout(Duration::from_millis(25))
                .is_err()
        );
        let restore_state = state.clone();
        let restore =
            thread::spawn(move || restore_state.use_library_with_cache_if_unset(first_path, None));
        continue_sender.send(()).unwrap();
        writer.join().unwrap();
        let (library, root) = snapshot_receiver
            .recv_timeout(Duration::from_secs(1))
            .unwrap()
            .unwrap();
        reader.join().unwrap();
        assert!(!restore.join().unwrap().unwrap());

        assert_eq!(root, library.root());
        assert_eq!(root, second_path);
    }

    #[test]
    fn search_generation_changes_with_the_selected_library() {
        let first_root = tempfile::tempdir().unwrap();
        let second_root = tempfile::tempdir().unwrap();
        let state = DesktopState::default();

        state.use_library(first_root.path().to_path_buf()).unwrap();
        let (first_library, first_generation) = state.current_library_versioned().unwrap();
        state.use_library(second_root.path().to_path_buf()).unwrap();
        let (second_library, second_generation) = state.current_library_versioned().unwrap();

        let expected_first_root = fs::canonicalize(first_root.path()).unwrap();
        let expected_second_root = fs::canonicalize(second_root.path()).unwrap();
        assert_eq!(first_library.root(), expected_first_root.as_path());
        assert_eq!(second_library.root(), expected_second_root.as_path());
        assert!(second_generation > first_generation);
    }

    #[test]
    fn stale_library_generation_cannot_select_the_new_library() {
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let state = DesktopState::default();
        state.use_library(first.path().to_path_buf()).unwrap();
        let first_generation = state
            .library_generation
            .load(std::sync::atomic::Ordering::Acquire);
        state.use_library(second.path().to_path_buf()).unwrap();

        let error = state
            .with_library_generation(first_generation, |_| Ok(()))
            .expect_err("a stale library generation must be rejected");

        assert_eq!(error.code, "library_changed");
        let current_generation = state
            .library_generation
            .load(std::sync::atomic::Ordering::Acquire);
        assert_eq!(
            state
                .with_library_generation(current_generation, |library| {
                    Ok(library.root().to_path_buf())
                })
                .unwrap(),
            fs::canonicalize(second.path()).unwrap()
        );
    }

    #[test]
    fn search_stream_cancellation_survives_until_the_reader_releases_its_lease() {
        let state = Arc::new(DesktopState::default());
        let lease = state
            .begin_search_source_stream("stream-1".to_owned())
            .unwrap();
        let cancelled = lease.cancellation_flag();
        let (ready_tx, ready_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let reader = thread::spawn(move || {
            let _lease = lease;
            ready_tx.send(()).unwrap();
            release_rx.recv().unwrap();
            cancelled.load(Ordering::Acquire)
        });

        ready_rx.recv().unwrap();
        assert!(state.cancel_search_source_stream("stream-1"));
        release_tx.send(()).unwrap();
        assert!(reader.join().unwrap());
        assert!(!state.cancel_search_source_stream("stream-1"));
    }

    #[test]
    fn active_search_stream_ids_cannot_replace_another_stream() {
        let state = DesktopState::default();
        let _lease = state
            .begin_search_source_stream("stream-1".to_owned())
            .unwrap();

        let error = match state.begin_search_source_stream("stream-1".to_owned()) {
            Ok(_) => panic!("an active stream id cannot be reused"),
            Err(error) => error,
        };

        assert_eq!(error.code, "invalid_input");
    }

    #[test]
    fn generation_bound_operation_holds_the_library_binding_until_it_finishes() {
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let state = Arc::new(DesktopState::default());
        state.use_library(first.path().to_path_buf()).unwrap();
        let generation = state
            .library_generation
            .load(std::sync::atomic::Ordering::Acquire);

        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let operation_state = Arc::clone(&state);
        let operation = thread::spawn(move || {
            operation_state
                .with_library_generation(generation, |library| {
                    entered_tx.send(library.root().to_path_buf()).unwrap();
                    release_rx.recv().unwrap();
                    Ok(())
                })
                .unwrap();
        });
        assert_eq!(
            entered_rx.recv().unwrap(),
            fs::canonicalize(first.path()).unwrap()
        );

        let (switched_tx, switched_rx) = mpsc::channel();
        let switching_state = Arc::clone(&state);
        let second_path = second.path().to_path_buf();
        let switch = thread::spawn(move || {
            switching_state.use_library(second_path).unwrap();
            switched_tx.send(()).unwrap();
        });
        assert!(switched_rx.recv_timeout(Duration::from_millis(25)).is_err());

        release_tx.send(()).unwrap();
        operation.join().unwrap();
        switched_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        switch.join().unwrap();
        assert_eq!(
            state.current_library().unwrap().root(),
            fs::canonicalize(second.path()).unwrap()
        );
    }
}
