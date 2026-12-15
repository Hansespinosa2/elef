import type { Application } from "@hotwired/stimulus"

const fetchByApplication = new WeakMap<Application, typeof fetch>()

export function configureRuntimeFetch(application: Application, fetchImpl: typeof fetch): void {
  fetchByApplication.set(application, fetchImpl)
}

export function runtimeFetch(
  application: Application,
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const fetchImpl = fetchByApplication.get(application) ?? globalThis.fetch.bind(globalThis)
  return fetchImpl(input, init)
}
