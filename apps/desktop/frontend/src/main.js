import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { getCurrentWindow } from "@tauri-apps/api/window"
import { getVersion } from "@tauri-apps/api/app"
import { createTauriCommandClient } from "./tauri-command-client.js"
import { completeBootstrap } from "./bootstrap-flow.js"
import { createCloseFlow } from "./close-flow.js"
import { createDiagnosticFailures } from "./diagnostic-failures.js"
import { installDesktopDropGuard } from "./desktop-drop-guard.js"
import { createTransportAdapter } from "./transport-adapter.js"
import { createMediaFetch, mediaUrlsForWorkFolder } from "./media-transport.js"
import { createPreviewFetch } from "./preview-transport.js"
import { createIdleUpdateCheck } from "./update-flow.js"
import { createFileLibraryTransport } from "#desktop/file-library-transport"
import { createDesktopUpdateRuntime } from "#desktop/update-runtime"
import { presentationEditorRuntime, registerEditorRuntime } from "#desktop/editor-runtime"
import { documentGraphRuntime } from "#desktop/document-graph-runtime"
import { desktopFeatureFlags, desktopFeatures, desktopProfile } from "./desktop-profile.js"
import { createTauriHost } from "./tauri-host.js"
import { createTauriAuthoringTransport } from "./tauri-authoring-transport.js"
import builtInRegistry from "../../../../apps/web/app/javascript/data/default_authoring_registry.json"
import { mergeAuthoringRegistryEntries } from "@elef/editor-runtime"
import { startFileLibraryApplication } from "./file-library/application.js"
import { createQuietSavePolicy } from "./quiet-save-policy.js"
import { createDesktopAuthoringRegistryLoader } from "./authoring-registry-loader.js"
import "../../../../apps/web/app/assets/stylesheets/application.css"

const command = createTauriCommandClient(invoke)
const fileLibrary = createFileLibraryTransport({ invoke: command })
const updateRuntime = createDesktopUpdateRuntime({ invoke: command })
const diagnosticFailures = createDiagnosticFailures(command)
const authoringRegistryLoader = createDesktopAuthoringRegistryLoader({
  readAuthoringRegistries: fileLibrary.readAuthoringRegistries
})
globalThis.__ELEF_PYTHON_RUNTIME_BASE__ = "elefpython://localhost/"
installDesktopDropGuard()

startFileLibraryApplication({
  fileLibrary,
  profile: desktopProfile,
  features: desktopFeatures,
  featureFlags: desktopFeatureFlags,
  documentGraphRuntime,
  presentationEditorRuntime,
  updateRuntime,
  updateEnabled: updateRuntime.enabled,
  createLibraryHost: (initialStatus) => createTauriHost({ invoke: command, initialStatus, updaterEnabled: updateRuntime.enabled }),
  listen,
  getCurrentWindow,
  getAppVersion: getVersion,
  completeBootstrap,
  createCloseFlow,
  createTransportAdapter: options => createTransportAdapter({ invoke: command, ...options }),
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
  desktopAuthoringRegistry: authoringRegistryLoader.desktopAuthoringRegistry,
  loadDesktopAuthoringRegistry: authoringRegistryLoader.loadDesktopAuthoringRegistry,
  authoringTransport: createTauriAuthoringTransport({
    invoke: command,
    builtInEntries: builtInRegistry,
    mergeEntries: mergeAuthoringRegistryEntries
  }),
  updaterSeam: updateRuntime.updaterSeam,
  quietSavePolicy: createQuietSavePolicy(),
  recordBootstrapFailure: diagnosticFailures.recordBootstrapFailure,
  registerEditorRuntime: async fetchImpl => { registerEditorRuntime({ fetchImpl }) }
})
