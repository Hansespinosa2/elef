const REQUEST_TIMEOUT_MS = 500
const WORKER_SPECIFIER = "workers/draft_operation_order_worker"
const SHARED_WORKER_TIMEOUT = Object.freeze({ kind: "sharedWorkerTimeout" })

export function createDraftOperationOrderClient(createWorker, timeoutMs = REQUEST_TIMEOUT_MS) {
  let port = null
  let unavailable = false
  let nextRequestId = 0
  const pending = new Map()

  const settle = (id, order) => {
    const resolve = pending.get(id)
    if (!resolve) return
    pending.delete(id)
    resolve(order)
  }

  const failPending = () => {
    unavailable = true
    for (const resolve of pending.values()) resolve(null)
    pending.clear()
    port = null
  }

  const connect = () => {
    if (port || unavailable) return port
    try {
      const worker = createWorker()
      port = worker.port
      port.addEventListener("message", event => {
        const reply = event.data
        if (typeof reply?.id !== "number") return
        const order = reply.order
        settle(reply.id, order && typeof order.generation === "string" &&
          Number.isSafeInteger(order.workerEpoch) && order.workerEpoch > 0 &&
          Number.isSafeInteger(order.sequence) && order.sequence > 0 &&
          Number.isFinite(order.reservedAt)
          ? order
          : null)
      })
      port.addEventListener("messageerror", failPending)
      worker.addEventListener("error", failPending)
      port.start?.()
      return port
    } catch (_error) {
      unavailable = true
      return null
    }
  }

  return key => {
    const channel = connect()
    if (!channel || typeof key !== "string" || key.length === 0) return Promise.resolve(null)
    const id = ++nextRequestId
    return new Promise(resolve => {
      const timer = setTimeout(() => settle(id, SHARED_WORKER_TIMEOUT), timeoutMs)
      pending.set(id, order => {
        clearTimeout(timer)
        resolve(order === SHARED_WORKER_TIMEOUT
          ? SHARED_WORKER_TIMEOUT
          : order ? { kind: "sharedWorker", ...order } : null)
      })
      try {
        channel.postMessage({ id, key })
      } catch (_error) {
        settle(id, null)
      }
    })
  }
}

export function createSharedDraftOperationOrderClient() {
  if (typeof globalThis.SharedWorker !== "function") return () => Promise.resolve(null)
  return createDraftOperationOrderClient(() => {
    const workerUrl = import.meta.resolve(WORKER_SPECIFIER)
    return new globalThis.SharedWorker(workerUrl, { name: "elef-draft-operation-order", type: "module" })
  })
}

const reserveWithSharedWorker = createSharedDraftOperationOrderClient()

export function reserveSharedDraftOperationOrder(key) {
  return reserveWithSharedWorker(key)
}
