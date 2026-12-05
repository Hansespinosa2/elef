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
    pub(crate) pending_import: std::sync::Mutex<Option<PendingImport>>,
    pub(crate) open_files: std::sync::Mutex<VecDeque<PathBuf>>,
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
#[derive(Debug)]
pub(crate) struct PendingImport {
    pub(crate) path: PathBuf,
    pub(crate) staged: bool,
    pub(crate) resolving: bool,
}

impl Drop for PendingImport {
    fn drop(&mut self) {
        if self.staged {
            let _ = fs::remove_file(&self.path);
        }
    }
}

pub(crate) fn store_pending_import(
    state: &DesktopState,
    path: PathBuf,
    staged: bool,
) -> Result<(), CommandError> {
    let mut pending = state
        .pending_import
        .lock()
        .expect("pending import lock poisoned");
    if pending.is_some() {
        return Err(CommandError::new(
            "import_pending",
            "Finish or cancel the import that is already waiting for a choice.",
            false,
        ));
    }
    *pending = Some(PendingImport {
        path,
        staged,
        resolving: false,
    });
    Ok(())
}

pub(crate) fn begin_pending_import_resolution(
    state: &DesktopState,
) -> Result<PathBuf, CommandError> {
    let mut pending = state
        .pending_import
        .lock()
        .expect("pending import lock poisoned");
    let pending = pending.as_mut().ok_or_else(|| {
        CommandError::new(
            "not_found",
            "There is no import waiting for a choice.",
            false,
        )
    })?;
    if pending.resolving {
        return Err(CommandError::new(
            "import_in_progress",
            "The waiting import is already being resolved.",
            true,
        ));
    }
    pending.resolving = true;
    Ok(pending.path.clone())
}

pub(crate) fn release_pending_import_resolution(state: &DesktopState) {
    if let Some(pending) = state
        .pending_import
        .lock()
        .expect("pending import lock poisoned")
        .as_mut()
    {
        pending.resolving = false;
    }
}

pub(crate) fn cancel_pending_import(state: &DesktopState) -> Result<(), CommandError> {
    let mut pending = state
        .pending_import
        .lock()
        .expect("pending import lock poisoned");
    if pending.as_ref().is_some_and(|item| item.resolving) {
        return Err(CommandError::new(
            "import_in_progress",
            "The waiting import is already being resolved.",
            true,
        ));
    }
    drop(pending.take());
    Ok(())
}

pub(crate) fn take_pending_import(state: &DesktopState) -> Option<PendingImport> {
    state
        .pending_import
        .lock()
        .expect("pending import lock poisoned")
        .take()
}

impl DesktopState {
    pub(crate) fn use_library(&self, path: PathBuf) -> Result<LibraryStatus, CommandError> {
        let library = Arc::new(Library::open(path)?);
        library.enable_watching()?;
        let status = library_status(&library, library.root())?;
        *self.library.write().expect("library state lock poisoned") = Some(library);
        Ok(status)
    }

    pub(crate) fn current_library(&self) -> Result<Arc<Library>, CommandError> {
        self.library
            .read()
            .expect("library state lock poisoned")
            .clone()
            .ok_or_else(|| CommandError::new("not_found", "Choose a library folder first.", false))
    }
}
