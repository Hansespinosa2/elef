import type { Application } from "@hotwired/stimulus";
import type { RegistryEntry } from "../lib/authoring_registry_merge.js";

const registries = new WeakMap<object, RegistryEntry[]>()

function registryEntries(entries: unknown): RegistryEntry[] {
  if (!Array.isArray(entries)) return []
  const isEntry = (entry: unknown): entry is RegistryEntry =>
    typeof entry === "object" && entry !== null && !Array.isArray(entry)
  if (entries.every(isEntry)) return entries as RegistryEntry[]
  return entries.filter(isEntry)
}

export function authoringRegistryFor(element: Element): RegistryEntry[] {
  if (!registries.has(element)) {
    try {
      registries.set(element, registryEntries(JSON.parse((element as HTMLElement).dataset.authoringRegistry || "[]")))
    } catch (_error) {
      registries.set(element, [])
    }
  }
  return registries.get(element) ?? []
}

export function setAuthoringRegistryFor(element: Element, entries: unknown): RegistryEntry[] {
  const registry = registryEntries(entries)
  registries.set(element, registry)
  return registry
}

interface RegistryConsumer {
  registry: unknown[] | undefined;
}

export function applyAuthoringRegistryToEditor(entries: unknown, {
  root = globalThis.document,
  application = globalThis.Stimulus
}: {
  root?: Document | null;
  application?: Application | null;
} = {}): RegistryEntry[] {
  const field = root?.querySelector<HTMLElement>(".source-field")
  if (!field) return registryEntries(entries)

  const registry = setAuthoringRegistryFor(field, entries)
  field.dataset.authoringRegistry = JSON.stringify(registry)
  for (const identifier of ["snippet-palette", "math-shortcut-palette"]) {
    const controller = application?.getControllerForElementAndIdentifier(field, identifier)
    if (controller) (controller as typeof controller & RegistryConsumer).registry = registry
  }
  return registry
}
