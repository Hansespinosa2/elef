const generation = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
const DATABASE_NAME = "elef-drafts"
const STORE_NAME = "drafts"
const WORKER_EPOCH_KEY = "__elef_draft_worker_epoch__"
const DATABASE_SEQUENCE_PREFIX = "__elef_draft_sequence__:"

function reserveWorkerEpoch() {
  if (!globalThis.indexedDB) return Promise.resolve(null)

  return new Promise((resolve, reject) => {
    let request
    try {
      request = globalThis.indexedDB.open(DATABASE_NAME)
    } catch (error) {
      reject(error)
      return
    }
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME, { keyPath: "key" })
      }
    }
    request.onerror = () => reject(request.error || new Error("Could not open browser draft storage."))
    request.onblocked = () => reject(new Error("Browser draft storage upgrade is blocked."))
    request.onsuccess = () => {
      const database = request.result
      let transaction
      let worker = null
      try {
        transaction = database.transaction(STORE_NAME, "readwrite")
        const store = transaction.objectStore(STORE_NAME)
        const read = store.get(WORKER_EPOCH_KEY)
        read.onsuccess = () => {
          const epoch = (Number(read.result?.epoch) || 0) + 1
          worker = { generation, epoch }
          store.put({ key: WORKER_EPOCH_KEY, ...worker, updatedAt: Date.now() })
        }
        read.onerror = () => {
          try { transaction.abort() } catch {}
        }
        transaction.oncomplete = () => {
          resolve(worker ? { ...worker, database } : null)
        }
        transaction.onabort = transaction.onerror = () => {
          database.close()
          reject(new Error("Could not reserve a browser draft worker epoch."))
        }
      } catch (error) {
        database.close()
        reject(error)
      }
    }
  })
}

const workerEpoch = reserveWorkerEpoch().catch(() => null)

function reserveWorkerOrder(database, worker, key, reservedAt) {
  return new Promise(resolve => {
    let transaction
    let order = null
    try {
      transaction = database.transaction(STORE_NAME, "readwrite")
      const store = transaction.objectStore(STORE_NAME)
      const sequenceKey = `${DATABASE_SEQUENCE_PREFIX}${encodeURIComponent(key)}`
      let epochRecord = null
      let sequenceRecord = null
      let draftRecord = null
      let reads = 0
      const allocate = () => {
        reads += 1
        if (reads !== 3) return
        if (epochRecord?.epoch !== worker.epoch || epochRecord?.generation !== worker.generation) return
        const existingOrder = draftRecord?.operationOrder
        const existingFence = draftRecord?.operationFence
        const isIndexedDbOrder = order => order?.kind === "indexedDB" || order?.kind === "indexedDBLocked"
        const sequenceHighWater = Math.max(
          Number(sequenceRecord?.sequence) || 0,
          isIndexedDbOrder(existingOrder) ? Number(existingOrder.sequence) || 0 : 0,
          isIndexedDbOrder(existingFence) ? Number(existingFence.sequence) || 0 : 0,
          existingOrder?.workerEpoch === worker.epoch && existingOrder?.generation === worker.generation
            ? Number(existingOrder.sequence) || 0
            : 0,
          existingFence?.workerEpoch === worker.epoch && existingFence?.generation === worker.generation
            ? Number(existingFence.sequence) || 0
            : 0
        )
        const sequence = sequenceHighWater + 1
        store.put({ key: sequenceKey, sequence, updatedAt: reservedAt })
        order = { generation: worker.generation, workerEpoch: worker.epoch, sequence, reservedAt }
      }
      const epochRequest = store.get(WORKER_EPOCH_KEY)
      epochRequest.onsuccess = () => { epochRecord = epochRequest.result; allocate() }
      epochRequest.onerror = () => { try { transaction.abort() } catch {} }
      const sequenceRequest = store.get(sequenceKey)
      sequenceRequest.onsuccess = () => { sequenceRecord = sequenceRequest.result; allocate() }
      sequenceRequest.onerror = () => { try { transaction.abort() } catch {} }
      const draftRequest = store.get(key)
      draftRequest.onsuccess = () => { draftRecord = draftRequest.result; allocate() }
      draftRequest.onerror = () => { try { transaction.abort() } catch {} }
      transaction.oncomplete = () => resolve(order)
      transaction.onabort = transaction.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

self.addEventListener("connect", event => {
  const port = event.ports[0]
  if (!port) return

  port.addEventListener("message", async messageEvent => {
    const request = messageEvent.data
    if (typeof request?.id !== "number" || typeof request.key !== "string" || request.key.length === 0) return
    const reservedAt = Date.now()
    const epoch = await workerEpoch
    const order = epoch?.database
      ? await reserveWorkerOrder(epoch.database, epoch, request.key, reservedAt)
      : null
    port.postMessage({
      id: request.id,
      order
    })
  })
  port.start()
})
