#[cfg(feature = "desktop-dev")]
use local_store::DocumentGraphDocument;
use local_store::diagnostics::{EventCode, EventResult};
use local_store::{
    FileEvent, MergeOutcome, OpenWorkFolder, RestoreOutcome, SaveResult, SnapshotInfo,
    SourceSnapshot, WorkFolderPreview, WorkFolderSummary,
};
use serde::Serialize;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::MessageDialogKind;

use crate::diagnostics::{record_command_result, record_diagnostic};
use crate::dialogs::confirm_native_action;
use crate::error::CommandError;
use crate::state::DesktopState;

#[derive(Debug, Serialize)]
pub(crate) struct DeleteResult {
    deleted: bool,
}
#[tauri::command]
pub(crate) async fn list_work_folders(
    state: State<'_, DesktopState>,
) -> Result<Vec<WorkFolderSummary>, CommandError> {
    let library = state.current_library()?;
    crate::error::run_blocking(move || Ok(library.list_work_folders()?)).await
}

#[cfg(feature = "desktop-dev")]
#[tauri::command]
pub(crate) async fn document_graph(
    state: State<'_, DesktopState>,
) -> Result<Vec<DocumentGraphDocument>, CommandError> {
    let library = state.current_library()?;
    crate::error::run_blocking(move || Ok(library.document_graph()?)).await
}

#[tauri::command]
pub(crate) async fn search_library(
    state: State<'_, DesktopState>,
    query: String,
    metadata: Vec<local_store::SearchWorkMetadata>,
    cursor: usize,
) -> Result<local_store::SearchLibraryResult, CommandError> {
    let library = state.current_library()?;
    crate::error::run_blocking(move || {
        Ok(library.search_work_folders_with_metadata_cursor(&query, 30, &metadata, cursor)?)
    })
    .await
}

#[tauri::command]
pub(crate) async fn create_work_folder(
    state: State<'_, DesktopState>,
    name: String,
    kind: String,
) -> Result<OpenWorkFolder, CommandError> {
    let library = state.current_library()?;
    crate::error::run_blocking(move || Ok(library.create_work_folder(&name, &kind)?)).await
}

#[tauri::command]
pub(crate) async fn open_work_folder(
    app: AppHandle,
    state: State<'_, DesktopState>,
    id: String,
) -> Result<OpenWorkFolder, CommandError> {
    let library = state.current_library()?;
    let result = crate::error::run_blocking(move || {
        library.open_work_folder(&id).map_err(CommandError::from)
    })
    .await;
    record_command_result(&app, EventCode::Open, &result);
    result
}

#[tauri::command]
pub(crate) async fn read_work_folder_preview(
    app: AppHandle,
    state: State<'_, DesktopState>,
    id: String,
) -> Result<WorkFolderPreview, CommandError> {
    let library = state.current_library()?;
    let result = crate::error::run_blocking(move || {
        library
            .read_work_folder_preview(&id)
            .map_err(CommandError::from)
    })
    .await;
    record_command_result(&app, EventCode::Render, &result);
    result
}

#[tauri::command]
pub(crate) async fn read_source_snapshot(
    state: State<'_, DesktopState>,
    id: String,
) -> Result<SourceSnapshot, CommandError> {
    let library = state.current_library()?;
    crate::error::run_blocking(move || Ok(library.read_source_snapshot(&id)?)).await
}

#[tauri::command]
pub(crate) async fn rename_work_folder(
    state: State<'_, DesktopState>,
    id: String,
    name: String,
) -> Result<WorkFolderSummary, CommandError> {
    let library = state.current_library()?;
    crate::error::run_blocking(move || Ok(library.rename_work_folder(&id, &name)?)).await
}

#[tauri::command]
pub(crate) async fn delete_work_folder(
    app: AppHandle,
    state: State<'_, DesktopState>,
    id: String,
) -> Result<DeleteResult, CommandError> {
    let library = state.current_library()?;
    let summary_library = library.clone();
    let summary_id = id.clone();
    let work_folder_name = crate::error::run_blocking(move || {
        Ok(summary_library.work_folder_summary(&summary_id)?.name)
    })
    .await?;
    let confirmed = confirm_native_action(
        &app,
        format!("Move ‘{work_folder_name}’ to the system Trash?"),
        "Move Work to Trash",
        MessageDialogKind::Warning,
    )
    .await?;
    if !confirmed {
        return Ok(DeleteResult { deleted: false });
    }
    crate::error::run_blocking(move || {
        library.delete_work_folder(&id)?;
        Ok(DeleteResult { deleted: true })
    })
    .await
}

#[tauri::command]
pub(crate) async fn confirm_discard_unsaved_changes(app: AppHandle) -> Result<bool, CommandError> {
    confirm_native_action(
        &app,
        "Elef could not save your latest edits. Quit without saving them?".into(),
        "Quit Without Saving",
        MessageDialogKind::Warning,
    )
    .await
}
#[tauri::command]
pub(crate) async fn save_source(
    app: AppHandle,
    state: State<'_, DesktopState>,
    id: String,
    source: String,
    base_hash: String,
) -> Result<SaveResult, CommandError> {
    let library = state.current_library()?;
    let result = crate::error::run_blocking(move || {
        library
            .save_source(&id, &source, &base_hash)
            .map_err(CommandError::from)
    })
    .await;
    record_command_result(&app, EventCode::Save, &result);
    result
}

#[tauri::command]
pub(crate) async fn poll_file_events(
    state: State<'_, DesktopState>,
) -> Result<Vec<FileEvent>, CommandError> {
    let library = state.current_library()?;
    crate::error::run_blocking(move || Ok(library.poll_file_events())).await
}

#[tauri::command]
pub(crate) async fn take_snapshot(
    app: AppHandle,
    state: State<'_, DesktopState>,
    id: String,
    reason: String,
    source: Option<String>,
) -> Result<SnapshotInfo, CommandError> {
    let library = state.current_library()?;
    let result = crate::error::run_blocking(move || {
        library
            .take_snapshot(&id, &reason, source.as_deref())
            .map_err(CommandError::from)
    })
    .await;
    record_command_result(&app, EventCode::Snapshot, &result);
    result
}

#[tauri::command]
pub(crate) async fn list_snapshots(
    state: State<'_, DesktopState>,
    id: String,
) -> Result<Vec<SnapshotInfo>, CommandError> {
    let library = state.current_library()?;
    crate::error::run_blocking(move || Ok(library.list_snapshots(&id)?)).await
}

#[tauri::command]
pub(crate) async fn restore_snapshot(
    app: AppHandle,
    state: State<'_, DesktopState>,
    id: String,
    snapshot_id: String,
) -> Result<RestoreOutcome, CommandError> {
    let library = state.current_library()?;
    let result = crate::error::run_blocking(move || {
        library
            .restore_snapshot(&id, &snapshot_id)
            .map_err(CommandError::from)
    })
    .await;
    record_command_result(&app, EventCode::SnapshotRestore, &result);
    result
}

#[tauri::command]
pub(crate) async fn merge_external_change(
    app: AppHandle,
    state: State<'_, DesktopState>,
    id: String,
    local_source: String,
) -> Result<MergeOutcome, CommandError> {
    let library = state.current_library()?;
    let result = crate::error::run_blocking(move || {
        library
            .merge_external_change(&id, &local_source)
            .map_err(CommandError::from)
    })
    .await;
    match &result {
        Ok(MergeOutcome::Merged(_)) => {
            record_diagnostic(&app, EventCode::ExternalMerge, EventResult::Success, None);
        }
        Ok(MergeOutcome::Overlap | MergeOutcome::Suspicious) => {
            record_diagnostic(
                &app,
                EventCode::ExternalMerge,
                EventResult::Failure,
                Some("conflict"),
            );
        }
        Err(error) => {
            record_diagnostic(
                &app,
                EventCode::ExternalMerge,
                EventResult::Failure,
                Some(error.code),
            );
        }
    }
    result
}
