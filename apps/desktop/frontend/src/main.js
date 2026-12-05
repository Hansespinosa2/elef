import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { getCurrentWindow } from "@tauri-apps/api/window"
import { getVersion } from "@tauri-apps/api/app"
import { completeBootstrap } from "./bootstrap-flow.js"
import { createCloseFlow } from "./close-flow.js"
import { installDesktopDropGuard } from "./desktop-drop-guard.js"
import { createMediaFetch, mediaUrlsForWorkFolder } from "./media-transport.js"
import { createPreviewFetch } from "./preview-transport.js"
import { createIdleUpdateCheck } from "./update-flow.js"
import { presentationEditorRuntime, registerEditorRuntime } from "#desktop/editor-runtime"
import { documentGraphRuntime } from "#desktop/document-graph-runtime"
import { desktopFeatureFlags, desktopFeatures, desktopProfile } from "./desktop-profile.js"
import { startFileLibraryApplication } from "./file-library/application.js"
import { installDesktopZoom } from "./tauri-host.js"
import { createQuietSavePolicy } from "./quiet-save-policy.js"
import { createDesktopTauriAdapters } from "./tauri-adapters.js"
import "../../../../apps/web/app/assets/stylesheets/application.css"

const {
  command, fileLibrary, updateRuntime, diagnosticFailures, createLibraryHost,
  createTransportAdapter, desktopAuthoringRegistry, loadDesktopAuthoringRegistry, authoringTransport
} = createDesktopTauriAdapters(invoke)
globalThis.__ELEF_PYTHON_RUNTIME_BASE__ = "elefpython://localhost/"
installDesktopDropGuard()
void installDesktopZoom(window)
startFileLibraryApplication({
  fileLibrary,
  profile: desktopProfile,
  features: desktopFeatures,
  featureFlags: desktopFeatureFlags,
  documentGraphRuntime,
  presentationEditorRuntime,
  updateRuntime,
  updateEnabled: updateRuntime.enabled,
  createLibraryHost,
  listen,
  getCurrentWindow,
  getAppVersion: getVersion,
  completeBootstrap,
  createCloseFlow,
  createTransportAdapter,
  installFetchTransport: options => {
    const mediaFetch = createMediaFetch({ invoke: command, fetchImpl: globalThis.fetch.bind(globalThis) })
    const previewTrace = []
    if (__ELEF_E2E__) globalThis.__elefPreviewTrace = previewTrace
    const fetchImpl = createPreviewFetch({
      ...options,
      fetchImpl: mediaFetch,
      onFailure: diagnosticFailures.recordPreviewFailure,
      onEvent: __ELEF_E2E__ ? event => {
        previewTrace.push(event)
        if (previewTrace.length > 512) previewTrace.shift()
      } : undefined
    })
    return { fetchImpl, readTrace: () => previewTrace.slice() }
  },
  mediaUrlsForWorkFolder,
  checkForUpdate: updateRuntime.checkForUpdate,
  createIdleUpdateCheck,
  desktopAuthoringRegistry,
  loadDesktopAuthoringRegistry,
  authoringTransport,
  updaterSeam: updateRuntime.updaterSeam,
  quietSavePolicy: createQuietSavePolicy(),
  recordBootstrapFailure: diagnosticFailures.recordBootstrapFailure,
  registerEditorRuntime: async fetchImpl => { registerEditorRuntime({ fetchImpl }) }
})
