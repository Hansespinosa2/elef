use std::collections::VecDeque;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};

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
    pub(crate) pending_import: std::sync::Mutex<Option<PendingImport>>,
    pub(crate) open_files: std::sync::Mutex<VecDeque<PathBuf>>,
    pub(crate) import_in_flight: std::sync::atomic::AtomicBool,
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

pub(crate) fn store_pending_import(
    state: &DesktopState,
    path: PathBuf,
    staged: bool,
    library_root: PathBuf,
    existing_name: Option<String>,
) {
    *state
        .pending_import
        .lock()
        .expect("pending import lock poisoned") = Some(PendingImport {
        path,
        staged,
        library_root,
        existing_name,
    });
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
        let status = library_status(&library, &root)?;
        before_commit(&status)?;
        *self.library.write().expect("library state lock poisoned") = Some(library);
        *self.root.write().expect("root state lock poisoned") = Some(root.clone());
        self.library_generation
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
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
        library_status(&library, &root)?;
        *self.library.write().expect("library state lock poisoned") = Some(library);
        *self.root.write().expect("root state lock poisoned") = Some(root);
        self.library_generation
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        Ok(true)
    }

    pub(crate) fn current_library(&self) -> Result<Arc<Library>, CommandError> {
        self.library
            .read()
            .expect("library state lock poisoned")
            .clone()
            .ok_or_else(|| CommandError::new("not_found", "Choose a library folder first.", false))
    }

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
        let first_path = first_root.path().to_path_buf();
        let second_path = second_root.path().to_path_buf();
        let first = Arc::new(Library::open(first_root.path()).unwrap());
        let second = Arc::new(Library::open(second_root.path()).unwrap());
        let state = Arc::new(DesktopState::default());
        {
            let _binding = state.library_binding.write().unwrap();
            *state.library.write().unwrap() = Some(first);
            *state.root.write().unwrap() = Some(first_root.path().to_path_buf());
        }

        let (switched_sender, switched_receiver) = mpsc::channel();
        let (continue_sender, continue_receiver) = mpsc::channel();
        let writer_state = state.clone();
        let writer = thread::spawn(move || {
            let _binding = writer_state.library_binding.write().unwrap();
            *writer_state.library.write().unwrap() = Some(second);
            switched_sender.send(()).unwrap();
            continue_receiver.recv().unwrap();
            *writer_state.root.write().unwrap() = Some(second_path);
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
        assert_eq!(root, second_root.path());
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

        assert_eq!(first_library.root(), first_root.path());
        assert_eq!(second_library.root(), second_root.path());
        assert!(second_generation > first_generation);
    }
}
