const generation = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
const sequenceByKey = new Map()
const DATABASE_NAME = "elef-drafts"
const STORE_NAME = "drafts"
const WORKER_EPOCH_KEY = "__elef_draft_worker_epoch__"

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
      let epoch = null
      try {
        transaction = database.transaction(STORE_NAME, "readwrite")
        const store = transaction.objectStore(STORE_NAME)
        const read = store.get(WORKER_EPOCH_KEY)
        read.onsuccess = () => {
          epoch = (Number(read.result?.epoch) || 0) + 1
          store.put({ key: WORKER_EPOCH_KEY, epoch })
        }
        read.onerror = () => {
          try { transaction.abort() } catch {}
        }
        transaction.oncomplete = () => {
          database.close()
          resolve(epoch)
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

self.addEventListener("connect", event => {
  const port = event.ports[0]
  if (!port) return

  port.addEventListener("message", async messageEvent => {
    const request = messageEvent.data
    if (typeof request?.id !== "number" || typeof request.key !== "string" || request.key.length === 0) return
    const sequence = (sequenceByKey.get(request.key) || 0) + 1
    sequenceByKey.set(request.key, sequence)
    const epoch = await workerEpoch
    port.postMessage({
      id: request.id,
      order: { generation, workerEpoch: epoch, sequence }
    })
  })
  port.start()
})
