import builtInRegistry from "../../../../apps/web/app/javascript/data/default_authoring_registry.json"
import { mergeAuthoringRegistryEntries } from "@elef/editor-runtime"
import { createDiagnosticFailures } from "./diagnostic-failures.js"
import { createFileLibraryTransport } from "#desktop/file-library-transport"
import { createDesktopAuthoringRegistryLoader } from "./authoring-registry-loader.js"
import { createTauriAuthoringTransport } from "./tauri-authoring-transport.js"
import { createTauriHost } from "./tauri-host.js"
import { createTauriCommandClient } from "./tauri-command-client.js"
import { createTransportAdapter } from "./transport-adapter.js"
import { createDesktopUpdateRuntime } from "#desktop/update-runtime"

export function createDesktopTauriAdapters(invoke) {
  const command = createTauriCommandClient(invoke)
  const fileLibrary = createFileLibraryTransport({ invoke: command })
  const updateRuntime = createDesktopUpdateRuntime({ invoke: command })
  const diagnosticFailures = createDiagnosticFailures(command)
  const authoringRegistryLoader = createDesktopAuthoringRegistryLoader({
    readAuthoringRegistries: fileLibrary.readAuthoringRegistries
  })

  return {
    command,
    fileLibrary,
    updateRuntime,
    diagnosticFailures,
    createLibraryHost(initialStatus) {
      return createTauriHost({ invoke: command, initialStatus, updaterEnabled: updateRuntime.enabled })
    },
    createTransportAdapter(options) {
      return createTransportAdapter({ invoke: command, ...options })
    },
    desktopAuthoringRegistry: authoringRegistryLoader.desktopAuthoringRegistry,
    loadDesktopAuthoringRegistry: authoringRegistryLoader.loadDesktopAuthoringRegistry,
    authoringTransport: createTauriAuthoringTransport({
      invoke: command,
      builtInEntries: builtInRegistry,
      mergeEntries: mergeAuthoringRegistryEntries
    })
  }
}
