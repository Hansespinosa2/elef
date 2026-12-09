import type { Application } from "@hotwired/stimulus"

export type EnsureMediaPersisted = (controller: unknown) => Promise<boolean>
export type MediaUploadHeaders = () => Record<string, string>

const persistenceByApplication = new WeakMap<Application, EnsureMediaPersisted>()
const uploadHeadersByApplication = new WeakMap<Application, MediaUploadHeaders>()

export function configureRuntimeMediaPersistence(
  application: Application,
  ensureMediaPersisted: EnsureMediaPersisted,
  mediaUploadHeaders: MediaUploadHeaders = () => ({}),
): void {
  persistenceByApplication.set(application, ensureMediaPersisted)
  uploadHeadersByApplication.set(application, mediaUploadHeaders)
}

export function runtimeMediaUploadHeaders(application: Application): Record<string, string> {
  return uploadHeadersByApplication.get(application)?.() ?? {}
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
