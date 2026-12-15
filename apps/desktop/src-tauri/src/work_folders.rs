#[cfg(feature = "desktop-dev")]
use local_store::DocumentGraphDocument;
use local_store::diagnostics::{EventCode, EventResult};
use local_store::{
    FileEvent, Library, MergeOutcome, OpenWorkFolder, RestoreOutcome, SaveResult, SnapshotInfo,
    SourceSnapshot, WorkFolderPreview, WorkFolderSummary,
};
use serde::Serialize;
use std::sync::Arc;
use std::sync::atomic::Ordering;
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
    too_large: bool,
    started: bool,
    cancelled: bool,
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
    stream_id: String,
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
    let stream_lease = state.begin_search_source_stream(stream_id)?;
    let cancellation = stream_lease.cancellation_flag();
    on_chunk
        .send(SearchSourceStreamEvent {
            chunk: String::new(),
            done: false,
            too_large: false,
            started: true,
            cancelled: false,
        })
        .map_err(|error| {
            CommandError::from(local_store::CoreError::Io(std::io::Error::other(
                error.to_string(),
            )))
        })?;
    crate::error::run_blocking(move || {
        let _stream_lease = stream_lease;
        let stream_result = library.stream_search_source_cancellable(
            &work_id,
            &fingerprint,
            || cancellation.load(Ordering::Acquire),
            |chunk| {
                if cancellation.load(Ordering::Acquire) {
                    return Err(local_store::CoreError::Io(std::io::Error::from(
                        std::io::ErrorKind::Interrupted,
                    )));
                }
                on_chunk
                    .send(SearchSourceStreamEvent {
                        chunk: chunk.to_owned(),
                        done: false,
                        too_large: false,
                        started: false,
                        cancelled: false,
                    })
                    .map_err(|error| {
                        local_store::CoreError::Io(std::io::Error::other(error.to_string()))
                    })
            },
        );
        let (cancelled, too_large, still_current) = match stream_result {
            Ok(Some(still_current)) => (false, false, Some(still_current)),
            Ok(None) => (true, false, None),
            Err(local_store::CoreError::TooLarge) => (false, true, None),
            Err(local_store::CoreError::Io(error))
                if error.kind() == std::io::ErrorKind::Interrupted
                    && cancellation.load(Ordering::Acquire) =>
            {
                (true, false, None)
            }
            Err(error) => return Err(CommandError::from(error)),
        };
        if cancelled || cancellation.load(Ordering::Acquire) {
            return on_chunk
                .send(SearchSourceStreamEvent {
                    chunk: String::new(),
                    done: true,
                    too_large: false,
                    started: false,
                    cancelled: true,
                })
                .map_err(|error| {
                    CommandError::from(local_store::CoreError::Io(std::io::Error::other(
                        error.to_string(),
                    )))
                });
        }
        if still_current == Some(false) {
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
                too_large,
                started: false,
                cancelled: false,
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
pub(crate) fn cancel_search_source_stream(
    state: State<'_, DesktopState>,
    stream_id: String,
) -> Result<(), CommandError> {
    state.cancel_search_source_stream(&stream_id);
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
    id: String,
    library_generation: u64,
) -> Result<WorkFolderPreview, CommandError> {
    let blocking_app = app.clone();
    let result = crate::error::run_blocking(move || {
        let state = blocking_app.state::<DesktopState>();
        read_work_folder_preview_for_generation(&state, library_generation, &id)
    })
    .await;
    record_command_result(&app, EventCode::Render, &result);
    result
}

fn read_work_folder_preview_for_generation(
    state: &DesktopState,
    library_generation: u64,
    id: &str,
) -> Result<WorkFolderPreview, CommandError> {
    state.with_library_generation(library_generation, |library| {
        library
            .read_work_folder_preview(id)
            .map_err(CommandError::from)
    })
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

fn take_snapshot_for_generation(
    state: &DesktopState,
    library_generation: u64,
    id: &str,
    reason: &str,
    source: Option<&str>,
) -> Result<SnapshotInfo, CommandError> {
    state.with_library_generation(library_generation, |library| {
        library
            .take_snapshot(id, reason, source)
            .map_err(CommandError::from)
    })
}

fn restore_snapshot_for_generation(
    state: &DesktopState,
    library_generation: u64,
    id: &str,
    snapshot_id: &str,
) -> Result<RestoreOutcome, CommandError> {
    state.with_library_generation(library_generation, |library| {
        library
            .restore_snapshot(id, snapshot_id)
            .map_err(CommandError::from)
    })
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
    id: String,
    reason: String,
    source: Option<String>,
    library_generation: u64,
) -> Result<SnapshotInfo, CommandError> {
    let blocking_app = app.clone();
    let result = crate::error::run_blocking(move || {
        let state = blocking_app.state::<DesktopState>();
        take_snapshot_for_generation(&state, library_generation, &id, &reason, source.as_deref())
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
    id: String,
    snapshot_id: String,
    library_generation: u64,
) -> Result<RestoreOutcome, CommandError> {
    let blocking_app = app.clone();
    let result = crate::error::run_blocking(move || {
        let state = blocking_app.state::<DesktopState>();
        restore_snapshot_for_generation(&state, library_generation, &id, &snapshot_id)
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
    use super::{
        SearchLibraryCommandResponse, delete_work_folder_from_snapshot,
        read_work_folder_preview_for_generation, restore_snapshot_for_generation,
        take_snapshot_for_generation,
    };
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

    #[test]
    fn snapshot_rejects_a_stale_library_generation_before_writing_source() {
        use std::fs;
        fn copy_directory(source: &std::path::Path, target: &std::path::Path) {
            fs::create_dir_all(target).unwrap();
            for entry in fs::read_dir(source).unwrap() {
                let entry = entry.unwrap();
                let destination = target.join(entry.file_name());
                if entry.file_type().unwrap().is_dir() {
                    copy_directory(&entry.path(), &destination);
                } else {
                    fs::copy(entry.path(), destination).unwrap();
                }
            }
        }

        let temp = tempfile::TempDir::new().unwrap();
        let first_root = temp.path().join("first-library");
        let second_root = temp.path().join("second-library");
        fs::create_dir(&first_root).unwrap();
        fs::create_dir(&second_root).unwrap();
        let state = DesktopState::default();
        state.use_library(first_root).unwrap();
        let first_library = state.current_library().unwrap();
        let work = first_library
            .create_work_folder("Same Work", "document")
            .unwrap();
        let first_generation = state.library_generation.load(Ordering::Acquire);
        let summary = first_library.work_folder_summary(&work.id).unwrap();
        copy_directory(
            std::path::Path::new(&summary.path),
            &second_root.join("Same Work"),
        );

        state.use_library(second_root).unwrap();
        let second_library = state.current_library().unwrap();
        assert!(second_library.work_folder_summary(&work.id).is_ok());
        let error = take_snapshot_for_generation(
            &state,
            first_generation,
            &work.id,
            "pre-merge",
            Some("unsaved source from the former library"),
        )
        .unwrap_err();

        assert_eq!(error.code, "library_changed");
        assert!(second_library.list_snapshots(&work.id).unwrap().is_empty());
        assert!(first_library.list_snapshots(&work.id).unwrap().is_empty());
    }

    #[test]
    fn snapshot_restore_rejects_a_stale_library_generation_for_a_copied_work_id() {
        use std::fs;

        fn copy_directory(source: &std::path::Path, target: &std::path::Path) {
            fs::create_dir_all(target).unwrap();
            for entry in fs::read_dir(source).unwrap() {
                let entry = entry.unwrap();
                let destination = target.join(entry.file_name());
                if entry.file_type().unwrap().is_dir() {
                    copy_directory(&entry.path(), &destination);
                } else {
                    fs::copy(entry.path(), destination).unwrap();
                }
            }
        }

        let temp = tempfile::TempDir::new().unwrap();
        let first_root = temp.path().join("first-library");
        let second_root = temp.path().join("second-library");
        fs::create_dir(&first_root).unwrap();
        fs::create_dir(&second_root).unwrap();
        let state = DesktopState::default();
        state.use_library(first_root.clone()).unwrap();
        let first_library = state.current_library().unwrap();
        let work = first_library
            .create_work_folder("Same Work", "document")
            .unwrap();
        first_library
            .save_source(&work.id, "# Snapshot source", &work.content_hash)
            .unwrap();
        let snapshot = first_library
            .take_snapshot(&work.id, "manual", None)
            .unwrap();
        let first_generation = state.library_generation.load(Ordering::Acquire);
        let summary = first_library.work_folder_summary(&work.id).unwrap();
        copy_directory(
            std::path::Path::new(&summary.path),
            &second_root.join("Same Work"),
        );
        copy_directory(
            &first_root.join(".elef-history"),
            &second_root.join(".elef-history"),
        );

        state.use_library(second_root).unwrap();
        let second_library = state.current_library().unwrap();
        let copied_work = second_library.open_work_folder(&work.id).unwrap();
        second_library
            .save_source(
                &work.id,
                "# Current second library",
                &copied_work.content_hash,
            )
            .unwrap();
        assert_eq!(
            second_library
                .read_work_folder_preview(&work.id)
                .unwrap()
                .source,
            "# Current second library"
        );

        let error =
            restore_snapshot_for_generation(&state, first_generation, &work.id, &snapshot.id)
                .unwrap_err();

        assert_eq!(error.code, "library_changed");
        assert_eq!(
            second_library
                .read_work_folder_preview(&work.id)
                .unwrap()
                .source,
            "# Current second library"
        );
    }

    #[test]
    fn card_preview_rejects_a_stale_library_generation_for_a_copied_work_id() {
        use std::fs;

        fn copy_directory(source: &std::path::Path, target: &std::path::Path) {
            fs::create_dir_all(target).unwrap();
            for entry in fs::read_dir(source).unwrap() {
                let entry = entry.unwrap();
                let destination = target.join(entry.file_name());
                if entry.file_type().unwrap().is_dir() {
                    copy_directory(&entry.path(), &destination);
                } else {
                    fs::copy(entry.path(), destination).unwrap();
                }
            }
        }

        let temp = tempfile::TempDir::new().unwrap();
        let first_root = temp.path().join("first-library");
        let second_root = temp.path().join("second-library");
        fs::create_dir(&first_root).unwrap();
        fs::create_dir(&second_root).unwrap();
        let state = DesktopState::default();
        state.use_library(first_root).unwrap();
        let first_library = state.current_library().unwrap();
        let work = first_library
            .create_work_folder("Same Work", "document")
            .unwrap();
        first_library
            .save_source(&work.id, "# First library", &work.content_hash)
            .unwrap();
        let first_generation = state.library_generation.load(Ordering::Acquire);
        let summary = first_library.work_folder_summary(&work.id).unwrap();
        copy_directory(
            std::path::Path::new(&summary.path),
            &second_root.join("Same Work"),
        );

        state.use_library(second_root).unwrap();
        let second_library = state.current_library().unwrap();
        let copied_work = second_library.open_work_folder(&work.id).unwrap();
        second_library
            .save_source(&work.id, "# Second library", &copied_work.content_hash)
            .unwrap();
        let second_generation = state.library_generation.load(Ordering::Acquire);
        assert_eq!(
            read_work_folder_preview_for_generation(&state, second_generation, &work.id)
                .unwrap()
                .source,
            "# Second library"
        );

        let error = read_work_folder_preview_for_generation(&state, first_generation, &work.id)
            .unwrap_err();
        assert_eq!(error.code, "library_changed");
    }
}
