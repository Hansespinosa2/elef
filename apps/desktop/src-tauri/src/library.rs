use std::fs;
use std::path::{Path, PathBuf};

use local_store::{AuthoringRegistries, Library, LibraryConfig, WorkFolderSummary};
use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;

use crate::error::CommandError;
use crate::state::DesktopState;

#[derive(Debug, Serialize)]
pub(crate) struct LibraryStatus {
    root: String,
    library_generation: u64,
    work_folders: Vec<WorkFolderSummary>,
    config: LibraryConfig,
    config_notice: Option<String>,
}

#[derive(Debug, Serialize)]
pub(crate) struct VersionedAuthoringRegistries {
    #[serde(flatten)]
    registries: AuthoringRegistries,
    library_generation: u64,
}

pub(crate) fn library_status(
    library: &Library,
    root: &Path,
    library_generation: u64,
) -> Result<LibraryStatus, CommandError> {
    let (config, config_notice) = match library.read_config() {
        Ok(config) => (config, None),
        Err(_) => (
            LibraryConfig::default(),
            Some("Library settings could not be read; defaults are in use.".into()),
        ),
    };
    Ok(LibraryStatus {
        root: root.to_string_lossy().into_owned(),
        library_generation,
        work_folders: library.list_work_folders()?,
        config,
        config_notice,
    })
}

fn switch_library_root(
    state: &DesktopState,
    path: PathBuf,
    cache_file: Option<PathBuf>,
    persist: impl FnOnce(&str) -> Result<(), CommandError>,
) -> Result<LibraryStatus, CommandError> {
    state.use_library_with_cache_before_commit(path, cache_file, |status| persist(&status.root))
}

#[derive(Debug, Serialize)]
pub(crate) struct AuthoringRegistryWriteResult {
    content_hash: String,
}

fn derived_library_cache_file(app: &AppHandle, root: &Path) -> Option<PathBuf> {
    let canonical_root = fs::canonicalize(root).ok()?;
    let app_cache = app.path().app_cache_dir().ok()?;
    let root_key = local_store::sha256_hex(canonical_root.to_string_lossy().as_bytes());
    Some(
        app_cache
            .join("library-index")
            .join(format!("{root_key}.json")),
    )
}

#[tauri::command]
pub(crate) async fn choose_library_root(
    app: AppHandle,
) -> Result<Option<LibraryStatus>, CommandError> {
    let dialog_app = app.clone();
    let selection = crate::error::run_blocking(move || {
        Ok(dialog_app
            .dialog()
            .file()
            .set_title("Choose your Elef library folder")
            .blocking_pick_folder())
    })
    .await?;
    let Some(selection) = selection else {
        return Ok(None);
    };
    let path = selection
        .into_path()
        .map_err(|_| CommandError::new("invalid_input", "Choose a local folder.", false))?;
    let cache_file = derived_library_cache_file(&app, &path);
    crate::error::run_blocking(move || {
        let state = app.state::<DesktopState>();
        switch_library_root(&state, path, cache_file, |root| {
            persist_library_root(&app, root)
        })
        .map(Some)
    })
    .await
}

#[tauri::command]
pub(crate) async fn get_library_status(
    app: AppHandle,
) -> Result<Option<LibraryStatus>, CommandError> {
    crate::error::run_blocking(move || {
        let state = app.state::<DesktopState>();
        #[cfg(feature = "webdriver")]
        if state
            .root
            .read()
            .expect("root state lock poisoned")
            .is_none()
            && let Some(root) = std::env::var_os("ELEF_E2E_LIBRARY_ROOT")
        {
            let path = PathBuf::from(root);
            let cache_file = derived_library_cache_file(&app, &path);
            state.use_library_with_cache_if_unset(path, cache_file)?;
        }
        #[cfg(not(feature = "webdriver"))]
        let _ = &state;
        if state
            .root
            .read()
            .expect("root state lock poisoned")
            .is_none()
        {
            restore_library_root(&app, &state);
        }
        let Ok((library, library_generation)) = state.current_library_versioned() else {
            return Ok(None);
        };
        let root = library.root().to_path_buf();
        Ok(Some(library_status(&library, &root, library_generation)?))
    })
    .await
}
#[tauri::command]
pub(crate) async fn read_library_config(
    app: AppHandle,
    state: State<'_, DesktopState>,
    library_generation: Option<u64>,
) -> Result<LibraryConfig, CommandError> {
    let (_, current_generation) = state.current_library_versioned()?;
    let expected_generation = library_generation.unwrap_or(current_generation);
    let blocking_app = app.clone();
    crate::error::run_blocking(move || {
        let state = blocking_app.state::<DesktopState>();
        state.with_library_generation(expected_generation, |library| Ok(library.read_config()?))
    })
    .await
}

#[tauri::command]
pub(crate) async fn write_library_config(
    app: AppHandle,
    config: LibraryConfig,
    library_generation: u64,
) -> Result<(), CommandError> {
    let blocking_app = app.clone();
    crate::error::run_blocking(move || {
        let state = blocking_app.state::<DesktopState>();
        state.with_library_generation(library_generation, |library| {
            library.write_config(&config)?;
            Ok(())
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn read_authoring_registries(
    app: AppHandle,
    state: State<'_, DesktopState>,
) -> Result<VersionedAuthoringRegistries, CommandError> {
    let (_, library_generation) = state.current_library_versioned()?;
    let blocking_app = app.clone();
    crate::error::run_blocking(move || {
        let state = blocking_app.state::<DesktopState>();
        state.with_library_generation(library_generation, |library| {
            Ok(VersionedAuthoringRegistries {
                registries: library.read_authoring_registries()?,
                library_generation,
            })
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn write_authoring_registry(
    app: AppHandle,
    registry: String,
    entries: Vec<serde_json::Value>,
    base_hash: String,
    library_generation: u64,
) -> Result<AuthoringRegistryWriteResult, CommandError> {
    let blocking_app = app.clone();
    crate::error::run_blocking(move || {
        let state = blocking_app.state::<DesktopState>();
        state.with_library_generation(library_generation, |library| {
            let content_hash = library.write_authoring_registry(&registry, &entries, &base_hash)?;
            Ok(AuthoringRegistryWriteResult { content_hash })
        })
    })
    .await
}
fn persisted_root_path(app: &AppHandle) -> Result<PathBuf, tauri::Error> {
    Ok(app.path().app_data_dir()?.join("library-root.json"))
}

pub(crate) fn persist_library_root(app: &AppHandle, root: &str) -> Result<(), CommandError> {
    let path = persisted_root_path(app).map_err(|_| {
        CommandError::new("io_error", "Could not store the library preference.", true)
    })?;
    let parent = path.parent().ok_or_else(|| {
        CommandError::new("io_error", "Could not store the library preference.", true)
    })?;
    fs::create_dir_all(parent).map_err(|_| {
        CommandError::new("io_error", "Could not store the library preference.", true)
    })?;
    let bytes = serde_json::to_vec(&serde_json::json!({ "library_root": root })).map_err(|_| {
        CommandError::new("internal", "Could not store the library preference.", false)
    })?;
    fs::write(path, bytes)
        .map_err(|_| CommandError::new("io_error", "Could not store the library preference.", true))
}

fn read_persisted_library_root(path: &Path) -> Option<PathBuf> {
    let bytes = fs::read(path).ok()?;
    let config = serde_json::from_slice::<serde_json::Value>(&bytes).ok()?;
    let root = config.get("library_root")?.as_str()?;
    Some(PathBuf::from(root))
}

pub(crate) fn restore_library_root(app: &AppHandle, state: &DesktopState) {
    let Ok(path) = persisted_root_path(app) else {
        return;
    };
    let Some(root) = read_persisted_library_root(&path) else {
        return;
    };
    let cache_file = derived_library_cache_file(app, &root);
    let _ = state.use_library_with_cache_if_unset(root, cache_file);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chooser_persistence_failure_keeps_the_current_library_active() {
        let current_root = tempfile::tempdir().expect("create current library");
        let selected_root = tempfile::tempdir().expect("create selected library");
        let state = DesktopState::default();
        state
            .use_library(current_root.path().to_path_buf())
            .expect("open current library");
        let (_, generation_before) = state
            .current_library_versioned()
            .expect("read current library generation");

        let result = switch_library_root(&state, selected_root.path().to_path_buf(), None, |_| {
            Err(CommandError::new(
                "io_error",
                "Could not store the library preference.",
                true,
            ))
        });

        assert_eq!(result.unwrap_err().code, "io_error");
        let (active_library, generation_after) = state
            .current_library_versioned()
            .expect("current library remains available");
        assert_eq!(
            active_library.root(),
            fs::canonicalize(current_root.path()).unwrap().as_path()
        );
        assert_eq!(generation_after, generation_before);
    }

    #[test]
    fn pre_release_app_state_fixture_restores_existing_library_without_resetting_selection() {
        const LIBRARY_ROOT_TOKEN: &str = "${ELEF_RELEASE_FIXTURE_LIBRARY_ROOT}";
        const LEGACY_WORK_ID: &str = "550e8400-e29b-41d4-a716-446655440000";
        let fixture_root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../apps/web/test/fixtures/desktop/release/pre-release-app-state");
        let temp = tempfile::tempdir().expect("create isolated legacy app-state fixture");
        let library_root = temp.path().join("Selected library");
        let legacy_work = library_root.join("Legacy presentation");
        fs::create_dir_all(&legacy_work).expect("create fixture work directory");
        fs::copy(
            fixture_root.join("Selected library/Legacy presentation/presentation.md"),
            legacy_work.join("presentation.md"),
        )
        .expect("copy legacy presentation source");
        fs::copy(
            fixture_root.join("Selected library/Legacy presentation/elef.json"),
            legacy_work.join("elef.json"),
        )
        .expect("copy legacy work identity");

        let app_data_dir = temp.path().join("com.elef.desktop");
        fs::create_dir_all(&app_data_dir).expect("create Stable app-data fixture");
        let state_path = app_data_dir.join("library-root.json");
        let template = fs::read_to_string(fixture_root.join("library-root.json.template"))
            .expect("read pre-release Stable state template");
        assert!(template.contains(LIBRARY_ROOT_TOKEN));
        let serialized_state =
            template.replace(LIBRARY_ROOT_TOKEN, &library_root.to_string_lossy());
        fs::write(&state_path, serialized_state.as_bytes()).expect("seed pre-release Stable state");

        let restored_root = read_persisted_library_root(&state_path)
            .expect("restore the existing selected-library preference");
        assert_eq!(restored_root, library_root);
        let state = DesktopState::default();
        state
            .use_library(restored_root.clone())
            .expect("open the library selected by the previous Stable release");
        let canonical_library_root =
            fs::canonicalize(&library_root).expect("canonicalize the opened library root");
        assert_eq!(
            state
                .root
                .read()
                .expect("read selected library root")
                .as_ref(),
            Some(&canonical_library_root)
        );
        let library = state.current_library().expect("restored library is active");
        let work = library
            .open_work_folder(LEGACY_WORK_ID)
            .expect("open the existing presentation without migrating its identity");
        let expected_source = fs::read_to_string(
            fixture_root.join("Selected library/Legacy presentation/presentation.md"),
        )
        .expect("read expected presentation source");
        assert_eq!(work.source, expected_source);
        assert_eq!(
            fs::read(&state_path).expect("read persisted selection after launch"),
            serialized_state.as_bytes(),
            "launch must not reset or rewrite the existing app-state file"
        );
    }
}
