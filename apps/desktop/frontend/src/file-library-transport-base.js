import { createExportTransport } from "./export-transport.js"

export function createBaseFileLibraryTransport({ invoke, pptxSeams } = {}) {
  const pptxExport = createExportTransport({ invoke, ...pptxSeams })
  return {
    getLibraryStatus: () => invoke("get_library_status"),
    listWorkFolders: () => invoke("list_work_folders"),
    chooseLibraryRoot: () => invoke("choose_library_root"),
    createWorkFolder: (name, kind, libraryGeneration) => invoke("create_work_folder", { name, kind, libraryGeneration }),
    renameWorkFolder: (id, name, libraryGeneration) => invoke("rename_work_folder", { id, name, libraryGeneration }),
    deleteWorkFolder: id => invoke("delete_work_folder", { id }),
    readSourcePreview: (id, libraryGeneration) => invoke("read_work_folder_preview", { id, libraryGeneration }),
    readAuthoringRegistries: () => invoke("read_authoring_registries"),
    writeAuthoringRegistry: payload => invoke("write_authoring_registry", payload),
    readLibraryConfig: libraryGeneration => invoke("read_library_config", { libraryGeneration }),
    writeLibraryConfig: (config, libraryGeneration) => invoke("write_library_config", { config, libraryGeneration }),
    exportElef: id => invoke("export_elef", { id }),
    exportPptx: (workId, input) => pptxExport.exportPresentationPptx(workId, input),
    // Desktop PDF delivery: the Rust print_work command handles direct Save PDF
    // export on macOS (via WKWebView NSPrintOperation) and opens the configured
    // platform print dialog for File -> Print. Script window.print() never reaches
    // that pipeline from the Tauri webviews, so it stays only a fallback.
    printWork: payload => (payload ? invoke("print_work", payload) : invoke("print_work")),
    importElef: () => invoke("import_elef"),
    importOpenedElef: () => invoke("import_opened_elef"),
    resolveImportConflict: resolution => invoke("resolve_import_conflict", { resolution }),
    pendingOpenedElefCount: () => invoke("pending_open_elef_count"),
    confirmAppReady: () => invoke("confirm_app_ready"),
    confirmDiscardUnsavedChanges: () => invoke("confirm_discard_unsaved_changes"),
    exportDiagnostics: () => invoke("export_diagnostics")
  }
}
