fn main() {
    const CORE_COMMANDS: &[&str] = &[
        "choose_library_root",
        "get_library_status",
        "read_library_config",
        "write_library_config",
        "read_authoring_registries",
        "write_authoring_registry",
        "list_work_folders",
        "create_work_folder",
        "open_work_folder",
        "read_work_folder_preview",
        "read_source_snapshot",
        "rename_work_folder",
        "delete_work_folder",
        "save_source",
        "poll_file_events",
        "take_snapshot",
        "list_snapshots",
        "restore_snapshot",
        "merge_external_change",
        "upload_asset",
        "list_media",
        "search_library",
        "stream_search_source",
        "cancel_search_source_stream",
        "find_asset_owner",
        "remove_media",
        "import_elef_bytes",
        "export_elef",
        "save_pptx_bytes",
        "read_pptx_asset",
        "fetch_remote_image",
        "import_elef",
        "import_opened_elef",
        "pending_open_elef_count",
        "resolve_import_conflict",
        "confirm_app_ready",
        "confirm_discard_unsaved_changes",
        "export_diagnostics",
        "print_work",
        "record_preview_failure",
        "record_bootstrap_failure",
    ];
    // Test-only commands never ship in production builds, and the Dev-only
    // document graph never ships without the desktop-dev feature. The
    // architecture checker asserts this split: the core list matches the
    // production capability, document_graph matches only the Dev capability,
    // install_update matches only the macOS updater capability plus the Dev
    // WebDriver harness, and the fixture matches only the E2E capability.
    let desktop_dev = std::env::var_os("CARGO_FEATURE_DESKTOP_DEV").is_some();
    let webdriver = std::env::var_os("CARGO_FEATURE_WEBDRIVER").is_some();
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let has_update_command = target_os == "macos" || (desktop_dev && webdriver);
    let mut app_commands = CORE_COMMANDS.to_vec();
    if desktop_dev {
        app_commands.push("document_graph");
    }
    if has_update_command {
        app_commands.push("install_update");
    }
    if webdriver {
        app_commands.push("export_diagnostics_fixture");
    }
    // tauri-build requires a static slice; this build-script process exits
    // after generating permissions, so the bounded list can live until exit.
    let app_commands: &'static [&'static str] = Box::leak(app_commands.into_boxed_slice());
    let attributes = tauri_build::Attributes::new()
        .app_manifest(tauri_build::AppManifest::new().commands(app_commands));
    tauri_build::try_build(attributes).expect("failed to build Tauri application manifest");
}
