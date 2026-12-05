// Narrow host API for the shared Stimulus editor shell. Hosts may use this
// barrel and explicit package subpaths, but never deep-import controllers or
// lib files; Rails pins the bundled entry and desktop resolves exports at build.
export { registerEditorRuntime } from "./lib/editor_runtime.js";
export { mountEditorHosts } from "./lib/editor_view.js";
export {
  configureEditorKind,
  enableVisualModeFromInstalledPreview,
  focusOpenedEditor,
  renderEditorView,
} from "./lib/editor_view.js";
// Neutral client-mount tokens (`data-client-mount`): hosts boot the same
// mounts without naming the Stimulus controllers behind them.
export {
  clientMountController,
  startClientMounts,
  translateClientMounts,
} from "./lib/client_mounts.js";
// Shared Stimulus application instance (Rails lazy-loads its remaining host
// controllers onto it; the desktop registers the shell onto it).
export { application } from "./controllers/application.js";
// Web-worker bootstrap entry (desktop renderer worker).
export { renderWorkerMessage } from "./lib/renderer_worker.js";
// Registry merge injected into both hosts' authoring transports.
export { mergeAuthoringRegistryEntries } from "./lib/authoring_registry_merge.js";
// Registry application injected into the desktop authoring transport.
export { applyAuthoringRegistryToEditor } from "./controllers/authoring_registry.js";
// Thin host-adapter seams kept in the web host.
export { editorFor } from "./lib/editor_controller_lookup.js";
export { applyEditorSource } from "./lib/editor_source.js";
export { waitForEditorController } from "./lib/editor_ready.js";
export { presentConflictDialog } from "./lib/conflict_dialog.js";
export { mountHostPresentationEditor } from "./lib/presentation_editor_host.js";
// Graph cache factory for the desktop Dev document-graph runtime (the
// profile-selected module assembles build + cache + view pieces that the
// Stable entry omits entirely). Web and Stable hosts never import this.
export { createDocumentGraphCache } from "./lib/document_graph_cache.js";
