export function reserveSharedDraftOperationOrder(key) {
  return globalThis.window?.reserveDraftOperationOrder?.(key) ?? Promise.resolve(null)
}
