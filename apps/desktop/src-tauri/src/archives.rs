use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use local_store::diagnostics::EventCode;
use local_store::{CoreError, ImportResolution, ImportResult, Library, MAX_ARCHIVE_FILE_BYTES};
use tauri::ipc::{InvokeBody, Request as IpcRequest};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

use crate::binary_transfer::stage_raw_body;
use crate::diagnostics::{record_bool_command_result, record_command_result};
use crate::dialogs::confirm_native_action_with_owned;
use crate::error::CommandError;
use crate::state::{
    DesktopState, PendingImport, discard_pending_import, store_pending_import, take_pending_import,
};

struct ImportWorkOutcome {
    result: Result<Option<ImportResult>, CommandError>,
    pending: Option<PendingImport>,
}

struct ImportGuard(Arc<AtomicBool>);

impl Drop for ImportGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

struct PendingImportRestore {
    pending_slot: Arc<std::sync::Mutex<Option<PendingImport>>>,
    pending: Option<PendingImport>,
}

impl PendingImportRestore {
    fn new(state: &DesktopState, pending: PendingImport) -> Self {
        Self {
            pending_slot: Arc::clone(&state.pending_import),
            pending: Some(pending),
        }
    }

    fn pending(&self) -> &PendingImport {
        self.pending
            .as_ref()
            .expect("pending import restore is armed")
    }

    fn disarm(&mut self) {
        self.pending.take();
    }

    fn restore_to_slot(&mut self, state: &DesktopState) -> Result<(), CommandError> {
        let Some(pending) = self.pending.take() else {
            return Ok(());
        };
        let mut slot = state
            .pending_import
            .lock()
            .expect("pending import lock poisoned");
        if slot.is_some() {
            self.pending = Some(pending);
            return Err(CommandError::new(
                "import_pending",
                "Finish or cancel the import that is already waiting for a choice.",
                false,
            ));
        }
        *slot = Some(pending);
        Ok(())
    }

    fn update_existing_name(&mut self, existing_name: String) {
        self.pending
            .as_mut()
            .expect("pending import restore is armed")
            .existing_name = Some(existing_name);
    }
}

impl Drop for PendingImportRestore {
    fn drop(&mut self) {
        if let Some(pending) = self.pending.take() {
            let mut slot = self
                .pending_slot
                .lock()
                .expect("pending import lock poisoned");
            if slot.is_none() {
                *slot = Some(pending);
            } else if slot
                .as_ref()
                .is_some_and(|existing| existing.path == pending.path)
            {
                // Another owner already restored this same staged archive.
            } else {
                discard_pending_import(&pending);
            }
        }
    }
}

fn try_import_guard(state: &DesktopState) -> Option<ImportGuard> {
    let guard = Arc::clone(&state.import_in_flight);
    guard
        .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
        .ok()
        .map(|_| ImportGuard(guard))
}

fn pending_import_exists(state: &DesktopState) -> bool {
    state
        .pending_import
        .lock()
        .expect("pending import lock poisoned")
        .is_some()
}

async fn export_elef_impl(
    app: AppHandle,
    state: State<'_, DesktopState>,
    id: String,
    use_native_dialog: bool,
) -> Result<bool, CommandError> {
    let result = export_elef_inner(&app, state, id, use_native_dialog).await;
    record_bool_command_result(&app, EventCode::Export, &result);
    result
}

async fn export_elef_inner(
    app: &AppHandle,
    state: State<'_, DesktopState>,
    id: String,
    use_native_dialog: bool,
) -> Result<bool, CommandError> {
    let library = state.current_library()?;
    let summary_library = library.clone();
    let summary_id = id.clone();
    let work_folder =
        crate::error::run_blocking(move || Ok(summary_library.work_folder_summary(&summary_id)?))
            .await?;
    #[cfg(feature = "webdriver")]
    if !use_native_dialog && let Some(destination) = std::env::var_os("ELEF_E2E_EXPORT_PATH") {
        return crate::error::run_blocking(move || {
            export_elef_to_path(&library, &id, PathBuf::from(destination))?;
            Ok(true)
        })
        .await;
    }
    #[cfg(not(feature = "webdriver"))]
    let _ = use_native_dialog;
    let dialog_app = app.clone();
    let file_name = format!("{}.elef", work_folder.name);
    let selection = crate::error::run_blocking(move || {
        Ok(dialog_app
            .dialog()
            .file()
            .set_title("Export Elef Work")
            .set_file_name(file_name)
            .add_filter("Elef Work", &["elef"])
            .blocking_save_file())
    })
    .await?;
    let Some(selection) = selection else {
        return Ok(false);
    };
    let destination = selection
        .into_path()
        .map_err(|_| CommandError::new("invalid_input", "Choose a local file.", false))?;
    crate::error::run_blocking(move || {
        export_elef_to_path(&library, &id, destination)?;
        Ok(true)
    })
    .await
}

#[cfg(feature = "webdriver")]
#[tauri::command]
pub(crate) async fn export_elef(
    app: AppHandle,
    state: State<'_, DesktopState>,
    id: String,
    use_native_dialog: Option<bool>,
) -> Result<bool, CommandError> {
    export_elef_impl(app, state, id, use_native_dialog.unwrap_or(false)).await
}

#[cfg(not(feature = "webdriver"))]
#[tauri::command]
pub(crate) async fn export_elef(
    app: AppHandle,
    state: State<'_, DesktopState>,
    id: String,
) -> Result<bool, CommandError> {
    export_elef_impl(app, state, id, false).await
}

fn export_elef_to_path(
    library: &Library,
    id: &str,
    mut destination: PathBuf,
) -> Result<(), CommandError> {
    match destination.extension().and_then(|value| value.to_str()) {
        None => {
            destination.set_extension("elef");
        }
        Some(extension) if extension.eq_ignore_ascii_case("elef") => {}
        Some(_) => {
            return Err(CommandError::new(
                "invalid_input",
                "The exported Work must use the .elef extension.",
                false,
            ));
        }
    }
    write_elef_archive(library, id, &destination)?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn import_elef(
    app: AppHandle,
    state: State<'_, DesktopState>,
) -> Result<Option<ImportResult>, CommandError> {
    let guard = try_import_guard(&state).ok_or_else(|| {
        CommandError::new(
            "conflict",
            "Another import is already being processed.",
            true,
        )
    })?;
    if pending_import_exists(&state) {
        return Err(CommandError::new(
            "conflict",
            "Resolve the pending import before importing another Work.",
            false,
        ));
    }
    let dialog_app = app.clone();
    let (selection, guard) = crate::error::run_blocking(move || {
        let selection = dialog_app
            .dialog()
            .file()
            .set_title("Import Elef Work")
            .add_filter("Elef Work", &["elef"])
            .blocking_pick_file();
        Ok((selection, guard))
    })
    .await?;
    let Some(selection) = selection else {
        record_command_result(&app, EventCode::Import, &Ok(None::<ImportResult>));
        return Ok(None);
    };
    let archive_path = selection
        .into_path()
        .map_err(|_| CommandError::new("invalid_input", "Choose a local file.", false))?;
    let blocking_app = app.clone();
    let result = crate::error::run_blocking(move || {
        let _guard = guard;
        let state = blocking_app.state::<DesktopState>();
        with_active_library(&state, |library| {
            let outcome = import_archive_work(library, archive_path, false);
            if let Some(pending) = outcome.pending {
                store_pending_import(
                    &state,
                    pending.path,
                    pending.staged,
                    pending.library_root,
                    pending.existing_name,
                )?;
            }
            Ok(outcome.result)
        })
    })
    .await?;
    record_command_result(&app, EventCode::Import, &result);
    result
}

#[tauri::command]
pub(crate) async fn import_opened_elef(
    app: AppHandle,
    state: State<'_, DesktopState>,
) -> Result<Option<ImportResult>, CommandError> {
    let Some(guard) = try_import_guard(&state) else {
        return Ok(None);
    };
    if state
        .open_files
        .lock()
        .expect("opened file queue poisoned")
        .is_empty()
    {
        return Ok(None);
    }
    if state
        .pending_import
        .lock()
        .expect("pending import lock poisoned")
        .is_some()
    {
        return Ok(None);
    }
    let blocking_app = app.clone();
    let result = crate::error::run_blocking(move || {
        let _guard = guard;
        let state = blocking_app.state::<DesktopState>();
        Ok(
            match with_next_opened_file(&state, |library, archive_path| {
                let outcome = import_archive_work(library, archive_path, false);
                if let Some(pending) = outcome.pending {
                    store_pending_import(
                        &state,
                        pending.path,
                        pending.staged,
                        pending.library_root,
                        pending.existing_name,
                    )?;
                }
                Ok(outcome.result)
            })? {
                Some(result) => result,
                None => Ok(None),
            },
        )
    })
    .await?;
    record_command_result(&app, EventCode::Import, &result);
    result
}

#[tauri::command]
pub(crate) fn pending_open_elef_count(state: State<'_, DesktopState>) -> usize {
    state
        .open_files
        .lock()
        .expect("opened file queue poisoned")
        .len()
}

fn import_archive_work(
    library: &Library,
    archive_path: PathBuf,
    staged: bool,
) -> ImportWorkOutcome {
    match library.import_elef(&archive_path, None) {
        Ok(result) => ImportWorkOutcome {
            result: Ok(Some(result)),
            pending: None,
        },
        Err(CoreError::ImportConflict {
            incoming_name,
            existing_name,
        }) => {
            let result_error = CommandError::from(CoreError::ImportConflict {
                incoming_name,
                existing_name: existing_name.clone(),
            });
            ImportWorkOutcome {
                result: Err(result_error),
                pending: Some(PendingImport {
                    path: archive_path,
                    staged,
                    library_root: library.root().to_path_buf(),
                    existing_name: Some(existing_name),
                }),
            }
        }
        Err(error) => ImportWorkOutcome {
            result: Err(error.into()),
            pending: None,
        },
    }
}

fn complete_pending_import(
    library: &Library,
    pending: &PendingImport,
    choice: ImportResolution,
) -> Result<Option<ImportResult>, CommandError> {
    if library.root() != pending.library_root {
        return Err(CommandError::new(
            "conflict",
            "The selected library changed while this import was pending.",
            false,
        ));
    }
    let result = library.import_elef_with_expected_existing_name(
        &pending.path,
        Some(choice),
        (choice == ImportResolution::Replace)
            .then_some(pending.existing_name.as_deref())
            .flatten(),
    )?;
    discard_pending_import(pending);
    Ok(Some(result))
}

fn complete_pending_import_for_active_library(
    state: &DesktopState,
    library: &Library,
    choice: ImportResolution,
    pending_restore: &mut PendingImportRestore,
) -> Result<Option<ImportResult>, CommandError> {
    let _binding = state
        .library_binding
        .read()
        .expect("library binding lock poisoned");
    let active_library = state.current_library()?;
    if active_library.root() != pending_restore.pending().library_root
        || active_library.root() != library.root()
        || !std::ptr::eq(Arc::as_ref(&active_library), library)
    {
        pending_restore.restore_to_slot(state)?;
        return Err(CommandError::new(
            "conflict",
            "The selected library changed while this import was pending.",
            false,
        ));
    }
    let result = complete_pending_import(library, pending_restore.pending(), choice);
    if result.is_ok() {
        pending_restore.disarm();
    } else {
        pending_restore.restore_to_slot(state)?;
    }
    result
}

fn with_active_library<T>(
    state: &DesktopState,
    operation: impl FnOnce(&Library) -> Result<T, CommandError>,
) -> Result<T, CommandError> {
    let _binding = state
        .library_binding
        .read()
        .expect("library binding lock poisoned");
    let library = state.current_library()?;
    operation(&library)
}

fn with_active_library_generation<T>(
    state: &DesktopState,
    expected_generation: u64,
    operation: impl FnOnce(&Library) -> Result<T, CommandError>,
) -> Result<T, CommandError> {
    let _binding = state
        .library_binding
        .read()
        .expect("library binding lock poisoned");
    let library = state.current_library()?;
    let generation = state
        .library_generation
        .load(std::sync::atomic::Ordering::Acquire);
    if generation != expected_generation {
        return Err(CommandError::new(
            "library_changed",
            "The selected library changed before the archive could be imported.",
            true,
        ));
    }
    operation(&library)
}

fn with_next_opened_file<T>(
    state: &DesktopState,
    operation: impl FnOnce(&Library, PathBuf) -> Result<T, CommandError>,
) -> Result<Option<T>, CommandError> {
    let _binding = state
        .library_binding
        .read()
        .expect("library binding lock poisoned");
    let library = match state.current_library() {
        Ok(library) => library,
        // OS-opened archives can arrive before library selection. Leave the
        // path queued; the frontend retries after the user chooses a library.
        Err(error) if error.code == "not_found" => return Ok(None),
        Err(error) => return Err(error),
    };
    let archive_path = state
        .open_files
        .lock()
        .expect("opened file queue poisoned")
        .pop_front();
    let Some(archive_path) = archive_path else {
        return Ok(None);
    };
    operation(&library, archive_path).map(Some)
}

#[tauri::command]
pub(crate) async fn resolve_import_conflict(
    app: AppHandle,
    state: State<'_, DesktopState>,
    resolution: String,
) -> Result<Option<ImportResult>, CommandError> {
    let result = resolve_import_conflict_inner(&app, state, resolution).await;
    record_command_result(&app, EventCode::Import, &result);
    result
}

async fn resolve_import_conflict_inner(
    app: &AppHandle,
    state: State<'_, DesktopState>,
    resolution: String,
) -> Result<Option<ImportResult>, CommandError> {
    let mut guard = try_import_guard(&state).ok_or_else(|| {
        CommandError::new(
            "conflict",
            "Another import is already being processed.",
            true,
        )
    })?;
    if resolution == "cancel" {
        if let Some(pending) = take_pending_import(&state) {
            let restore = PendingImportRestore::new(&state, pending);
            crate::error::run_blocking(move || {
                let _guard = guard;
                let mut restore = restore;
                discard_pending_import(restore.pending());
                restore.disarm();
                Ok(())
            })
            .await?;
        } else {
            drop(guard);
        }
        return Ok(None);
    }
    let choice = match resolution.as_str() {
        "replace" => ImportResolution::Replace,
        "keep_both" => ImportResolution::KeepBoth,
        _ => {
            return Err(CommandError::new(
                "invalid_input",
                "Choose replace, keep both, or cancel.",
                false,
            ));
        }
    };
    let library = state.current_library()?;
    let mut pending_restore =
        PendingImportRestore::new(&state, take_pending_import_for_library(&state, &library)?);
    let mut pending = pending_restore.pending().clone();
    if choice == ImportResolution::Replace {
        let preview_app = app.clone();
        let pending_root = pending.library_root.clone();
        let pending_path = pending.path.clone();
        let preview = crate::error::run_blocking(move || {
            let state = preview_app.state::<DesktopState>();
            let _binding = state
                .library_binding
                .read()
                .expect("library binding lock poisoned");
            let preview_library = state.current_library()?;
            if preview_library.root() != pending_root {
                return Err(CommandError::new(
                    "conflict",
                    "The selected library changed while this import was pending.",
                    false,
                ));
            }
            preview_library
                .import_conflict_existing_name(pending_path)?
                .ok_or_else(|| CommandError::from(CoreError::NotFound))
        })
        .await?;
        pending.existing_name = Some(preview.clone());
        pending_restore.update_existing_name(preview.clone());
        let (confirmed, (returned_guard, returned_pending_restore)) =
            confirm_native_action_with_owned(
                app,
                format!(
                    "Move “{preview}” to the system Trash and replace it with the imported Work?"
                ),
                "Replace existing Work",
                MessageDialogKind::Warning,
                MessageDialogButtons::OkCancel,
                (guard, pending_restore),
            )
            .await?;
        guard = returned_guard;
        pending_restore = returned_pending_restore;
        if !confirmed {
            let mut restore = pending_restore;
            crate::error::run_blocking(move || {
                let _guard = guard;
                discard_pending_import(restore.pending());
                restore.disarm();
                Ok(())
            })
            .await?;
            return Ok(None);
        }
    }
    let app = app.clone();
    crate::error::run_blocking(move || {
        let _guard = guard;
        let state = app.state::<DesktopState>();
        let result = complete_pending_import_for_active_library(
            &state,
            &library,
            choice,
            &mut pending_restore,
        );
        Ok(result)
    })
    .await?
}

fn take_pending_import_for_library(
    state: &DesktopState,
    library: &Library,
) -> Result<PendingImport, CommandError> {
    let mut pending = state
        .pending_import
        .lock()
        .expect("pending import lock poisoned");
    let Some(value) = pending.as_ref() else {
        return Err(CommandError::new(
            "not_found",
            "There is no import waiting for a choice.",
            false,
        ));
    };
    if value.library_root != library.root() {
        return Err(CommandError::new(
            "conflict",
            "Choose the library that received this import before resolving its conflict.",
            false,
        ));
    }
    Ok(pending.take().expect("pending import exists"))
}

fn write_elef_archive(
    library: &Library,
    work_id: &str,
    destination: &Path,
) -> Result<(), CommandError> {
    let parent = destination.parent().ok_or_else(|| {
        CommandError::new("path_rejected", "Choose a valid export folder.", false)
    })?;
    let parent = fs::canonicalize(parent)
        .map_err(|_| CommandError::new("path_rejected", "Choose a valid export folder.", false))?;
    let file_name = destination.file_name().ok_or_else(|| {
        CommandError::new("path_rejected", "Choose a valid export file name.", false)
    })?;
    let destination = parent.join(file_name);
    if let Ok(metadata) = fs::symlink_metadata(&destination)
        && (metadata.file_type().is_symlink() || !metadata.is_file())
    {
        return Err(CommandError::new(
            "path_rejected",
            "The selected export destination is not a regular file.",
            false,
        ));
    }
    let mut temporary = tempfile::Builder::new()
        .prefix(".elef-export-")
        .suffix(".tmp")
        .tempfile_in(&parent)
        .map_err(CoreError::Io)?;
    library.export_elef(work_id, &mut temporary)?;
    temporary.as_file().sync_all().map_err(CoreError::Io)?;
    temporary
        .persist(&destination)
        .map_err(|error| CoreError::Io(error.error))?;
    File::open(parent)
        .and_then(|directory| directory.sync_all())
        .map_err(CoreError::Io)?;
    Ok(())
}
#[tauri::command]
pub(crate) async fn import_elef_bytes(
    app: AppHandle,
    state: State<'_, DesktopState>,
    request: IpcRequest<'_>,
) -> Result<Option<ImportResult>, CommandError> {
    let guard = try_import_guard(&state).ok_or_else(|| {
        CommandError::new(
            "conflict",
            "Another import is already being processed.",
            true,
        )
    })?;
    if pending_import_exists(&state) {
        return Err(CommandError::new(
            "conflict",
            "Resolve the pending import before importing another Work.",
            false,
        ));
    }
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err(CommandError::new(
            "invalid_input",
            "Choose an .elef archive to import.",
            false,
        ));
    };
    validate_import_payload_size(bytes.len())?;
    if bytes.is_empty() {
        return Err(CommandError::new(
            "invalid_input",
            "Choose an .elef archive to import.",
            false,
        ));
    }
    let (_, library_generation) = state.current_library_versioned()?;
    let staged = stage_raw_body(bytes, "elef-import-", ".elef").await?;
    let blocking_app = app.clone();
    let result = crate::error::run_blocking(move || {
        let _guard = guard;
        let state = blocking_app.state::<DesktopState>();
        with_active_library_generation(&state, library_generation, |library| {
            let outcome = import_elef_staged_work(library, staged)?;
            if let Some(pending) = outcome.pending {
                store_pending_import(
                    &state,
                    pending.path,
                    pending.staged,
                    pending.library_root,
                    pending.existing_name,
                )?;
            }
            Ok(outcome.result)
        })
    })
    .await?;
    record_command_result(&app, EventCode::Import, &result);
    result
}

fn validate_import_payload_size(byte_len: usize) -> Result<(), CommandError> {
    if byte_len as u64 > MAX_ARCHIVE_FILE_BYTES {
        return Err(CommandError::from(CoreError::TooLarge));
    }
    Ok(())
}

#[cfg(test)]
fn import_elef_bytes_impl(
    state: &DesktopState,
    bytes: &[u8],
) -> Result<Option<ImportResult>, CommandError> {
    with_active_library(state, |library| {
        let outcome = import_elef_bytes_work(library, bytes)?;
        if let Some(pending) = outcome.pending {
            store_pending_import(
                state,
                pending.path,
                pending.staged,
                pending.library_root,
                pending.existing_name,
            )?;
        }
        outcome.result
    })
}

#[cfg(test)]
fn import_elef_bytes_work(
    library: &Library,
    bytes: &[u8],
) -> Result<ImportWorkOutcome, CommandError> {
    if bytes.is_empty() {
        return Err(CommandError::new(
            "invalid_input",
            "Choose an .elef archive to import.",
            false,
        ));
    }
    let staged = tempfile::Builder::new()
        .prefix("elef-import-")
        .suffix(".elef")
        .tempfile()
        .map_err(|_| CommandError::new("io_error", "The archive could not be staged.", true))?;
    std::io::Write::write_all(&mut &staged, bytes)
        .map_err(|_| CommandError::new("io_error", "The archive could not be staged.", true))?;
    import_elef_staged_work(library, staged.into_temp_path())
}

fn import_elef_staged_work(
    library: &Library,
    staged: tempfile::TempPath,
) -> Result<ImportWorkOutcome, CommandError> {
    let path = staged
        .keep()
        .map_err(|_| CommandError::new("io_error", "The archive could not be staged.", true))?;
    match library.import_elef(&path, None) {
        Ok(result) => {
            let _ = fs::remove_file(path);
            Ok(ImportWorkOutcome {
                result: Ok(Some(result)),
                pending: None,
            })
        }
        Err(CoreError::ImportConflict {
            incoming_name,
            existing_name,
        }) => {
            let result_error = CommandError::from(CoreError::ImportConflict {
                incoming_name,
                existing_name: existing_name.clone(),
            });
            Ok(ImportWorkOutcome {
                result: Err(result_error),
                pending: Some(PendingImport {
                    path,
                    staged: true,
                    library_root: library.root().to_path_buf(),
                    existing_name: Some(existing_name),
                }),
            })
        }
        Err(error) => {
            let _ = fs::remove_file(path);
            Ok(ImportWorkOutcome {
                result: Err(error.into()),
                pending: None,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn raw_import_size_is_rejected_before_copy_or_staging() {
        let error = validate_import_payload_size((MAX_ARCHIVE_FILE_BYTES + 1) as usize)
            .expect_err("oversized raw request must be rejected before to_vec");
        assert_eq!(error.code, "too_large");
        assert!(validate_import_payload_size(MAX_ARCHIVE_FILE_BYTES as usize).is_ok());
    }

    #[test]
    fn import_gate_keeps_queued_paths_for_a_second_invocation() {
        let state = DesktopState::default();
        state
            .open_files
            .lock()
            .unwrap()
            .extend([PathBuf::from("first.elef"), PathBuf::from("second.elef")]);

        let active = try_import_guard(&state).expect("first import acquires the gate");
        assert!(try_import_guard(&state).is_none());
        assert_eq!(state.open_files.lock().unwrap().len(), 2);
        drop(active);

        assert!(try_import_guard(&state).is_some());
    }

    #[test]
    fn import_gate_stays_held_while_owned_by_a_blocking_worker() {
        use std::sync::{Arc, mpsc};

        let state = Arc::new(DesktopState::default());
        let guard = try_import_guard(&state).expect("first import acquires the gate");
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let worker = std::thread::spawn(move || {
            let _guard = guard;
            started_tx.send(()).unwrap();
            release_rx.recv().unwrap();
        });

        started_rx.recv().unwrap();
        assert!(try_import_guard(&state).is_none());
        release_tx.send(()).unwrap();
        worker.join().unwrap();
        assert!(try_import_guard(&state).is_some());
    }

    #[test]
    fn opened_archive_stays_queued_until_a_library_is_selected() {
        let state = DesktopState::default();
        let archive = PathBuf::from("opened-before-library.elef");
        state.open_files.lock().unwrap().push_back(archive.clone());

        let waiting: Option<PathBuf> = with_next_opened_file(&state, |_, _| {
            panic!("archive operation must not run without an active library")
        })
        .unwrap();

        assert!(waiting.is_none());
        assert_eq!(state.open_files.lock().unwrap().front(), Some(&archive));

        let library_root = tempfile::TempDir::new().unwrap();
        state
            .use_library(library_root.path().to_path_buf())
            .unwrap();
        let imported = with_next_opened_file(&state, |_, path| Ok(path))
            .unwrap()
            .expect("queued archive is available after library selection");
        assert_eq!(imported, archive);
        assert!(state.open_files.lock().unwrap().is_empty());
    }

    #[test]
    fn pending_import_restore_keeps_staged_archive_after_early_exit() {
        let temp = tempfile::TempDir::new().unwrap();
        let staged_path = temp.path().join("pending.elef");
        fs::write(&staged_path, b"archive").unwrap();
        let state = DesktopState::default();
        let pending = PendingImport {
            path: staged_path.clone(),
            staged: true,
            library_root: temp.path().join("library"),
            existing_name: Some("Existing Work".into()),
        };

        {
            let _restore = PendingImportRestore::new(&state, pending);
        }

        let restored = take_pending_import(&state).expect("early exit restores the pending item");
        assert_eq!(restored.path, staged_path);
        assert_eq!(restored.existing_name.as_deref(), Some("Existing Work"));
        assert!(restored.path.exists());
        discard_pending_import(&restored);
    }

    #[test]
    fn pending_import_restore_can_outlive_its_command_thread() {
        use std::sync::{Arc, mpsc};

        let temp = tempfile::TempDir::new().unwrap();
        let staged_path = temp.path().join("pending.elef");
        fs::write(&staged_path, b"archive").unwrap();
        let state = Arc::new(DesktopState::default());
        let pending = PendingImport {
            path: staged_path.clone(),
            staged: true,
            library_root: temp.path().join("library"),
            existing_name: Some("Existing Work".into()),
        };
        let restore = PendingImportRestore::new(&state, pending);
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let worker = std::thread::spawn(move || {
            let _restore = restore;
            started_tx.send(()).unwrap();
            release_rx.recv().unwrap();
        });

        started_rx.recv().unwrap();
        assert!(take_pending_import(&state).is_none());
        assert!(staged_path.exists());
        release_tx.send(()).unwrap();
        worker.join().unwrap();

        let restored = take_pending_import(&state).expect("worker restores the pending item");
        assert_eq!(restored.path, staged_path);
        discard_pending_import(&restored);
    }

    #[test]
    fn active_library_binding_blocks_switch_until_import_work_finishes() {
        use std::sync::{Arc, mpsc};
        use std::time::Duration;

        let temp = tempfile::TempDir::new().unwrap();
        let first_root = temp.path().join("first-library");
        let second_root = temp.path().join("second-library");
        fs::create_dir(&first_root).unwrap();
        fs::create_dir(&second_root).unwrap();
        let first_root = fs::canonicalize(first_root).unwrap();
        let second_root = fs::canonicalize(second_root).unwrap();
        let state = Arc::new(DesktopState::default());
        state.use_library(first_root.clone()).unwrap();

        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let importing_state = Arc::clone(&state);
        let import = std::thread::spawn(move || {
            with_active_library(&importing_state, |library| {
                entered_tx.send(()).unwrap();
                release_rx.recv().unwrap();
                assert_eq!(library.root(), first_root);
                Ok(())
            })
            .unwrap();
        });
        entered_rx.recv_timeout(Duration::from_secs(1)).unwrap();

        let (attempting_tx, attempting_rx) = mpsc::channel();
        let (switched_tx, switched_rx) = mpsc::channel();
        let switching_state = Arc::clone(&state);
        let second_root_for_thread = second_root.clone();
        let switch = std::thread::spawn(move || {
            attempting_tx.send(()).unwrap();
            switching_state.use_library(second_root_for_thread).unwrap();
            switched_tx.send(()).unwrap();
        });
        attempting_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        let switched_while_importing = switched_rx.recv_timeout(Duration::from_millis(50)).is_ok();

        release_tx.send(()).unwrap();
        import.join().unwrap();
        switched_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        switch.join().unwrap();

        assert!(!switched_while_importing);
        assert_eq!(state.current_library().unwrap().root(), second_root);
    }

    #[test]
    fn pending_import_registration_finishes_before_a_library_switch() {
        use std::sync::{Arc, mpsc};
        use std::time::Duration;

        let temp = tempfile::TempDir::new().unwrap();
        let first_root = temp.path().join("first-library");
        let second_root = temp.path().join("second-library");
        fs::create_dir(&first_root).unwrap();
        fs::create_dir(&second_root).unwrap();
        let first_root = fs::canonicalize(first_root).unwrap();
        let second_root = fs::canonicalize(second_root).unwrap();
        let state = Arc::new(DesktopState::default());
        state.use_library(first_root.clone()).unwrap();

        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let importing_state = Arc::clone(&state);
        let pending_path = first_root.join("conflicting.elef");
        let pending_path_for_import = pending_path.clone();
        let import = std::thread::spawn(move || {
            with_active_library(&importing_state, |library| {
                entered_tx.send(()).unwrap();
                release_rx.recv().unwrap();
                store_pending_import(
                    &importing_state,
                    pending_path_for_import,
                    false,
                    library.root().to_path_buf(),
                    Some("Existing Work".into()),
                )
            })
            .unwrap();
        });
        entered_rx.recv_timeout(Duration::from_secs(1)).unwrap();

        let (switched_tx, switched_rx) = mpsc::channel();
        let switching_state = Arc::clone(&state);
        let second_root_for_switch = second_root.clone();
        let switch = std::thread::spawn(move || {
            switching_state.use_library(second_root_for_switch).unwrap();
            switched_tx.send(()).unwrap();
        });
        assert!(switched_rx.recv_timeout(Duration::from_millis(50)).is_err());
        assert!(state.pending_import.lock().unwrap().is_none());

        release_tx.send(()).unwrap();
        import.join().unwrap();
        switched_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        switch.join().unwrap();

        let pending =
            take_pending_import(&state).expect("import registers before root replacement");
        assert_eq!(pending.path, pending_path);
        assert_eq!(pending.library_root, first_root);
        assert_eq!(state.current_library().unwrap().root(), second_root);
    }

    #[test]
    fn staged_bytes_import_survives_conflict_until_keep_both_resolution() {
        use std::io::Cursor;
        let temp = tempfile::TempDir::new().unwrap();
        let root = temp.path().join("library");
        fs::create_dir(&root).unwrap();
        let state = DesktopState::default();
        state.use_library(root).unwrap();
        let library = state.current_library().unwrap();
        let work_folder = library.create_work_folder("Transfer", "document").unwrap();
        let mut archive = Cursor::new(Vec::new());
        library.export_elef(&work_folder.id, &mut archive).unwrap();
        let bytes = archive.into_inner();
        assert!(!bytes.is_empty());

        // The work folder is still present, so the byte import conflicts and the
        // staged archive becomes the pending import.
        let error = import_elef_bytes_impl(&state, &bytes).unwrap_err();
        assert_eq!(error.code, "import_conflict");
        let staged = take_pending_import(&state).expect("conflict stays pending");
        assert!(staged.staged);
        assert!(staged.path.exists());

        // Resolving through the real completion path re-imports the staged
        // archive instead of failing on the deleted file, then cleans up.
        // Byte imports carry no work-folder-name metadata, so keep_both mints a
        // fresh identity under the staged file's stem, not a name collision.
        let resolved = complete_pending_import(&library, &staged, ImportResolution::KeepBoth)
            .unwrap()
            .unwrap();
        assert_ne!(resolved.work_folder.id, work_folder.id);
        let reread = library.open_work_folder(&resolved.work_folder.id).unwrap();
        assert!(reread.source.contains("# Transfer"));
        assert!(!staged.path.exists());
        assert!(take_pending_import(&state).is_none());
    }

    #[test]
    fn pending_import_conflict_stays_bound_to_the_library_that_created_it() {
        use std::io::Cursor;

        let temp = tempfile::TempDir::new().unwrap();
        let first_root = temp.path().join("first-library");
        let second_root = temp.path().join("second-library");
        fs::create_dir(&first_root).unwrap();
        fs::create_dir(&second_root).unwrap();
        let state = DesktopState::default();
        state.use_library(first_root.clone()).unwrap();
        let first_library = state.current_library().unwrap();
        let work_folder = first_library
            .create_work_folder("Bound Import", "document")
            .unwrap();
        let mut archive = Cursor::new(Vec::new());
        first_library
            .export_elef(&work_folder.id, &mut archive)
            .unwrap();

        let error = import_elef_bytes_impl(&state, &archive.into_inner()).unwrap_err();
        assert_eq!(error.code, "import_conflict");
        let pending_path = state
            .pending_import
            .lock()
            .unwrap()
            .as_ref()
            .expect("conflict remains pending")
            .path
            .clone();

        state.use_library(second_root).unwrap();
        let second_library = state.current_library().unwrap();
        let error = take_pending_import_for_library(&state, &second_library).unwrap_err();

        assert_eq!(error.code, "conflict");
        let pending =
            take_pending_import(&state).expect("mismatched pending import remains available");
        let mut pending_restore = PendingImportRestore::new(&state, pending);
        let error = complete_pending_import_for_active_library(
            &state,
            &first_library,
            ImportResolution::KeepBoth,
            &mut pending_restore,
        )
        .unwrap_err();
        assert_eq!(error.code, "conflict");
        assert_eq!(first_library.list_work_folders().unwrap().len(), 1);
        assert!(second_library.list_work_folders().unwrap().is_empty());
        {
            let pending = state.pending_import.lock().unwrap();
            let pending = pending
                .as_ref()
                .expect("mismatched pending import is retained");
            assert_eq!(pending.library_root, first_library.root());
            assert_eq!(pending.path, pending_path);
            assert!(pending.path.exists());
        }
        discard_pending_import(&take_pending_import(&state).unwrap());
    }
}

#[test]
fn pending_import_reselection_of_the_same_root_does_not_use_a_retired_handle() {
    use std::io::Cursor;

    let temp = tempfile::TempDir::new().unwrap();
    let root = temp.path().join("library");
    fs::create_dir(&root).unwrap();
    let state = DesktopState::default();
    state.use_library(root.clone()).unwrap();
    let first_library = state.current_library().unwrap();
    let work = first_library
        .create_work_folder("Same root import", "document")
        .unwrap();
    let mut archive = Cursor::new(Vec::new());
    first_library.export_elef(&work.id, &mut archive).unwrap();
    let error = import_elef_bytes_impl(&state, &archive.into_inner()).unwrap_err();
    assert_eq!(error.code, "import_conflict");
    let pending = take_pending_import(&state).unwrap();

    state.use_library(root).unwrap();
    let replacement_library = state.current_library().unwrap();
    assert_eq!(replacement_library.root(), first_library.root());
    assert!(!std::ptr::eq(
        Arc::as_ref(&replacement_library),
        first_library.as_ref()
    ));

    let mut pending_restore = PendingImportRestore::new(&state, pending);
    let error = complete_pending_import_for_active_library(
        &state,
        &first_library,
        ImportResolution::KeepBoth,
        &mut pending_restore,
    )
    .unwrap_err();

    assert_eq!(error.code, "conflict");
    assert_eq!(first_library.list_work_folders().unwrap().len(), 1);
    assert_eq!(replacement_library.list_work_folders().unwrap().len(), 1);
    let restored = take_pending_import(&state).expect("the staged archive remains available");
    discard_pending_import(&restored);
}
