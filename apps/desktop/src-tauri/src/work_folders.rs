#[cfg(feature = "desktop-dev")]
use local_store::DocumentGraphDocument;
use local_store::diagnostics::{EventCode, EventResult};
use local_store::{
    FileEvent, Library, MergeOutcome, OpenWorkFolder, RestoreOutcome, SaveResult, SnapshotInfo,
    SourceSnapshot, WorkFolderPreview, WorkFolderSummary,
};
use serde::Serialize;
use std::sync::Arc;
use tauri::{AppHandle, Manager, State, ipc::Channel};
use tauri_plugin_dialog::MessageDialogKind;

use crate::diagnostics::{record_command_result, record_diagnostic};
use crate::dialogs::confirm_native_action;
use crate::error::CommandError;
use crate::state::DesktopState;

#[derive(Debug, Serialize)]
pub(crate) struct DeleteResult {
    deleted: bool,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "status",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub(crate) enum SearchLibraryCommandResponse {
    NeedsMetadata {
        library_generation: u64,
        epoch: u64,
        works: Vec<local_store::SearchWorkSource>,
        include_prior_metadata: bool,
        next_cursor: usize,
        metadata_hits: Vec<local_store::WorkSearchHit>,
    },
    Complete {
        library_generation: u64,
        epoch: u64,
        hits: Vec<local_store::WorkSearchHit>,
        metadata_hits: Vec<local_store::WorkSearchHit>,
    },
    LibraryChanged {
        library_generation: u64,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SearchSourceStreamEvent {
    chunk: String,
    done: bool,
}

#[derive(Debug, Serialize)]
pub(crate) struct VersionedOpenWorkFolder {
    #[serde(flatten)]
    work_folder: OpenWorkFolder,
    library_generation: u64,
}

impl SearchLibraryCommandResponse {
    fn library_changed(library_generation: u64) -> Self {
        Self::LibraryChanged { library_generation }
    }

    fn new(result: local_store::SearchLibraryResult, library_generation: u64) -> Self {
        match result {
            local_store::SearchLibraryResult::NeedsMetadata {
                epoch,
                works,
                include_prior_metadata,
                next_cursor,
                metadata_hits,
            } => Self::NeedsMetadata {
                library_generation,
                epoch,
                works,
                include_prior_metadata,
                next_cursor,
                metadata_hits,
            },
            local_store::SearchLibraryResult::Complete {
                epoch,
                hits,
                metadata_hits,
            } => Self::Complete {
                library_generation,
                epoch,
                hits,
                metadata_hits,
            },
        }
    }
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
) -> Result<SearchLibraryCommandResponse, CommandError> {
    let (library, library_generation) = state.current_library_versioned()?;
    let response = crate::error::run_blocking(move || {
        let result =
            library.search_work_folders_with_metadata_cursor(&query, 30, &metadata, cursor)?;
        Ok(SearchLibraryCommandResponse::new(
            result,
            library_generation,
        ))
    })
    .await?;
    let (_, current_generation) = state.current_library_versioned()?;
    if current_generation != library_generation {
        return Ok(SearchLibraryCommandResponse::library_changed(
            current_generation,
        ));
    }
    Ok(response)
}

#[tauri::command]
pub(crate) async fn stream_search_source(
    state: State<'_, DesktopState>,
    work_id: String,
    fingerprint: String,
    library_generation: u64,
    on_chunk: Channel<SearchSourceStreamEvent>,
) -> Result<(), CommandError> {
    let (library, current_generation) = state.current_library_versioned()?;
    if current_generation != library_generation {
        return Err(CommandError::new(
            "library_changed",
            "The selected library changed during search.",
            true,
        ));
    }
    crate::error::run_blocking(move || {
        let unchanged = library
            .stream_search_source(&work_id, &fingerprint, |chunk| {
                on_chunk
                    .send(SearchSourceStreamEvent {
                        chunk: chunk.to_owned(),
                        done: false,
                    })
                    .map_err(|error| {
                        local_store::CoreError::Io(std::io::Error::other(error.to_string()))
                    })
            })
            .map_err(CommandError::from)?;
        if !unchanged {
            return Err(CommandError::new(
                "library_changed",
                "The Work changed during search.",
                true,
            ));
        }
        on_chunk
            .send(SearchSourceStreamEvent {
                chunk: String::new(),
                done: true,
            })
            .map_err(|error| {
                CommandError::from(local_store::CoreError::Io(std::io::Error::other(
                    error.to_string(),
                )))
            })
    })
    .await?;
    let (_, current_generation) = state.current_library_versioned()?;
    if current_generation != library_generation {
        return Err(CommandError::new(
            "library_changed",
            "The selected library changed during search.",
            true,
        ));
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn create_work_folder(
    app: AppHandle,
    name: String,
    kind: String,
    library_generation: u64,
) -> Result<VersionedOpenWorkFolder, CommandError> {
    let blocking_app = app.clone();
    crate::error::run_blocking(move || {
        let state = blocking_app.state::<DesktopState>();
        state.with_library_generation(library_generation, |library| {
            Ok(VersionedOpenWorkFolder {
                work_folder: library.create_work_folder(&name, &kind)?,
                library_generation,
            })
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn open_work_folder(
    app: AppHandle,
    state: State<'_, DesktopState>,
    id: String,
    library_generation: Option<u64>,
) -> Result<VersionedOpenWorkFolder, CommandError> {
    let (_, current_generation) = state.current_library_versioned()?;
    let expected_generation = library_generation.unwrap_or(current_generation);
    let blocking_app = app.clone();
    let result = crate::error::run_blocking(move || {
        let state = blocking_app.state::<DesktopState>();
        state.with_library_generation(expected_generation, |library| {
            Ok(VersionedOpenWorkFolder {
                work_folder: library.open_work_folder(&id)?,
                library_generation: expected_generation,
            })
        })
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
    app: AppHandle,
    id: String,
    name: String,
    library_generation: u64,
) -> Result<WorkFolderSummary, CommandError> {
    let blocking_app = app.clone();
    crate::error::run_blocking(move || {
        let state = blocking_app.state::<DesktopState>();
        state.with_library_generation(library_generation, |library| {
            Ok(library.rename_work_folder(&id, &name)?)
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn delete_work_folder(
    app: AppHandle,
    state: State<'_, DesktopState>,
    id: String,
) -> Result<DeleteResult, CommandError> {
    let (library, library_generation) = state.current_library_versioned()?;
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
    let blocking_app = app.clone();
    crate::error::run_blocking(move || {
        let state = blocking_app.state::<DesktopState>();
        delete_work_folder_from_snapshot(&state, &library, library_generation, &id)
    })
    .await
}

fn delete_work_folder_from_snapshot(
    state: &DesktopState,
    expected_library: &Arc<Library>,
    expected_generation: u64,
    id: &str,
) -> Result<DeleteResult, CommandError> {
    let _binding = state
        .library_binding
        .read()
        .expect("library binding lock poisoned");
    let active_library = state.current_library()?;
    let active_generation = state
        .library_generation
        .load(std::sync::atomic::Ordering::Acquire);
    if active_generation != expected_generation || !Arc::ptr_eq(&active_library, expected_library) {
        return Err(CommandError::new(
            "conflict",
            "The selected library changed while deletion was waiting for confirmation.",
            false,
        ));
    }
    active_library.delete_work_folder(id)?;
    Ok(DeleteResult { deleted: true })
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
    id: String,
    source: String,
    base_hash: String,
    library_generation: u64,
) -> Result<SaveResult, CommandError> {
    let blocking_app = app.clone();
    let result = crate::error::run_blocking(move || {
        let state = blocking_app.state::<DesktopState>();
        state.with_library_generation(library_generation, |library| {
            library
                .save_source(&id, &source, &base_hash)
                .map_err(CommandError::from)
        })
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

#[cfg(test)]
mod tests {
    use super::{SearchLibraryCommandResponse, delete_work_folder_from_snapshot};
    use crate::state::DesktopState;
    use local_store::SearchLibraryResult;
    use std::sync::atomic::Ordering;

    #[test]
    fn search_response_serializes_the_library_generation() {
        let response = SearchLibraryCommandResponse::new(
            SearchLibraryResult::Complete {
                epoch: 4,
                hits: Vec::new(),
                metadata_hits: Vec::new(),
            },
            9,
        );

        let value = serde_json::to_value(response).unwrap();
        assert_eq!(value["status"], "complete");
        assert_eq!(value["epoch"], 4);
        assert_eq!(value["libraryGeneration"], 9);
    }

    #[test]
    fn changed_search_response_serializes_the_current_generation() {
        let response = SearchLibraryCommandResponse::library_changed(10);
        let value = serde_json::to_value(response).unwrap();

        assert_eq!(value["status"], "library_changed");
        assert_eq!(value["libraryGeneration"], 10);
    }

    #[test]
    fn deletion_revalidates_the_library_after_confirmation() {
        let temp = tempfile::TempDir::new().unwrap();
        let first_root = temp.path().join("first-library");
        let second_root = temp.path().join("second-library");
        std::fs::create_dir(&first_root).unwrap();
        std::fs::create_dir(&second_root).unwrap();
        let state = DesktopState::default();
        state.use_library(first_root).unwrap();
        let original_library = state.current_library().unwrap();
        let work = original_library
            .create_work_folder("Work", "document")
            .unwrap();
        let original_generation = state.library_generation.load(Ordering::Acquire);

        state.use_library(second_root).unwrap();
        let error = delete_work_folder_from_snapshot(
            &state,
            &original_library,
            original_generation,
            &work.id,
        )
        .unwrap_err();

        assert_eq!(error.code, "conflict");
        assert!(original_library.work_folder_summary(&work.id).is_ok());
    }
}
