import type { Application } from "@hotwired/stimulus"

export type EnsureMediaPersisted = (controller: unknown) => Promise<boolean>

const persistenceByApplication = new WeakMap<Application, EnsureMediaPersisted>()

export function configureRuntimeMediaPersistence(
  application: Application,
  ensureMediaPersisted: EnsureMediaPersisted,
): void {
  persistenceByApplication.set(application, ensureMediaPersisted)
}

export async function ensureRuntimeMediaPersisted(
  application: Application,
  controller: unknown,
): Promise<boolean> {
  const ensureMediaPersisted = persistenceByApplication.get(application)
  if (!ensureMediaPersisted) {
    throw new Error("Save this Work before uploading media.")
  }
  return ensureMediaPersisted(controller)
}
