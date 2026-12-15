import builtInRegistry from "../../../../apps/web/app/javascript/data/default_authoring_registry.json"
import { applyAuthoringRegistryToEditor, mergeAuthoringRegistryEntries } from "@elef/editor-runtime"

export function createDesktopAuthoringRegistryLoader({ readAuthoringRegistries }) {
  let currentRegistry = builtInRegistry

  function apply(entries) {
    currentRegistry = entries
    applyAuthoringRegistryToEditor(entries)
  }

  return {
    desktopAuthoringRegistry() {
      return currentRegistry
    },
    async loadDesktopAuthoringRegistry() {
      let custom = { snippets: [], math_shortcuts: [] }
      try {
        custom = await readAuthoringRegistries()
      } catch (_error) {
        // The editor can start before a library is selected; built-ins still work.
      }
      const registry = mergeAuthoringRegistryEntries(
        builtInRegistry,
        custom.snippets || [],
        custom.math_shortcuts || []
      )
      apply(registry)
      return registry
    }
  }
}
