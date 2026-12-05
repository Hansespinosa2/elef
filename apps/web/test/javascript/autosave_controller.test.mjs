import assert from "node:assert/strict"
import test from "node:test"
import { importTestModule } from "./shared/test_module_loader.mjs"

const autosaveEntry = new URL("../../app/javascript/controllers/autosave_controller.js", import.meta.url)
const autosaveAliases = {
  "@hotwired/stimulus": { path: new URL("./shared/fixtures/stimulus.mjs", import.meta.url) },
  "@elef/editor-runtime": { path: new URL("./shared/fixtures/autosave_editor_runtime.ts", import.meta.url) },
  "draft_operation_order_client": { path: new URL("./shared/fixtures/draft_operation_order_client.mjs", import.meta.url) },
}
const loadAutosaveModule = () => importTestModule(autosaveEntry, { aliases: autosaveAliases })
const autosave = await loadAutosaveModule()
const operationOrderClientEntry = new URL("../../app/javascript/draft_operation_order_client.js", import.meta.url)
const operationOrderClient = await importTestModule(operationOrderClientEntry)
const operationOrderWorkerEntry = new URL("../../app/javascript/workers/draft_operation_order_worker.js", import.meta.url)

function deferred() {
  let resolve
  let reject
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function localStorageFor(records) {
  return {
    get length() { return records.size },
    key(index) { return [...records.keys()][index] ?? null },
    getItem(key) { return records.get(key) || null },
    setItem(key, value) { records.set(key, value) },
    removeItem(key) { records.delete(key) }
  }
}

function indexedDbFor(records = new Map(), beforeGet = async () => {}) {
  let writeQueue = Promise.resolve()
  return {
    records,
    transaction(_storeName, mode = "readonly") {
      const operations = []
      const transaction = {}
      let ended = false
      let releaseWrite
      const ready = mode === "readwrite"
        ? writeQueue
        : Promise.resolve()
      if (mode === "readwrite") {
        writeQueue = new Promise(resolve => { releaseWrite = resolve })
      }
      let running = false
      const finish = () => {
        if (ended) return
        ended = true
        transaction.oncomplete?.()
        releaseWrite?.()
      }
      const schedule = () => {
        if (running || ended) return
        running = true
        void ready.then(() => new Promise(resolve => queueMicrotask(resolve))).then(async () => {
          while (operations.length > 0 && !ended) await operations.shift()()
          finish()
          running = false
        })
      }
      const store = {
        get(key) {
          const request = {}
          operations.push(async () => {
            await beforeGet(key, mode)
            request.result = records.get(key) || null
            request.onsuccess?.()
          })
          schedule()
          return request
        },
        openCursor() {
          const request = {}
          const entries = [...records.entries()]
          let index = 0
          const dispatchCursor = () => {
            if (index >= entries.length) {
              request.result = null
              request.onsuccess?.()
              return
            }
            const [key, value] = entries[index]
            request.result = {
              key,
              value,
              continue() {
                index += 1
                operations.push(dispatchCursor)
                schedule()
              }
            }
            request.onsuccess?.()
          }
          operations.push(dispatchCursor)
          schedule()
          return request
        },
        put(record) {
          operations.push(() => { records.set(record.key, record) })
          schedule()
          return record
        },
        delete(key) {
          operations.push(() => { records.delete(key) })
          schedule()
        }
      }
      transaction.abort = () => {
        if (ended) return
        ended = true
        transaction.onabort?.()
        releaseWrite?.()
      }
      transaction.objectStore = () => store
      return transaction
    }
  }
}

function editorHostWithReadiness() {
  const listeners = new Map()
  return {
    editorController: null,
    addEventListener(name, listener) {
      const handlers = listeners.get(name) || []
      handlers.push(listener)
      listeners.set(name, handlers)
    },
    removeEventListener(name, listener) {
      const handlers = listeners.get(name) || []
      const index = handlers.indexOf(listener)
      if (index >= 0) handlers.splice(index, 1)
      if (handlers.length === 0) listeners.delete(name)
    },
    setEditorController(controller) {
      this.editorController = controller
      for (const listener of listeners.get("elef:editor-ready") || []) listener()
    }
  }
}

function submitEvent(submitter) {
  return {
    submitter,
    preventDefault() {},
    stopImmediatePropagation() {}
  }
}

function assertDraftOperationOrder(order, kind, sequence) {
  assert.equal(order?.kind, kind)
  assert.equal(order?.sequence, sequence)
  assert.equal(order?.startedAt, undefined, "draft ordering does not use a context wall clock")
  if (kind === "localStorage") assert.equal(typeof order?.generation, "string")
}

function submitForm(submitted) {
  const listeners = new Map()
  const form = {
    inert: false,
    querySelector: () => null,
    dispatchEvent() {},
    requestSubmit(submitter) { submitted.push(submitter) },
    addEventListener(name, handler) {
      const handlers = listeners.get(name) || []
      handlers.push(handler)
      listeners.set(name, handlers)
    },
    removeEventListener(name, handler) {
      const handlers = listeners.get(name) || []
      const index = handlers.indexOf(handler)
      if (index >= 0) handlers.splice(index, 1)
      if (handlers.length === 0) listeners.delete(name)
    },
    dispatch(name, event) { for (const handler of listeners.get(name) || []) handler(event) },
    submitEnd(detail, formSubmission) {
      form.dispatch("turbo:submit-end", { detail: { ...detail, formSubmission } })
    }
  }
  return form
}

function connectAutosaveForSubmit(form, flow, saveEnabledValue) {
  const controller = new autosave.default()
  Object.assign(controller, {
    element: form,
    saveEnabledValue,
    hasConflictTarget: false,
    hasWorkKindValue: false,
    hasWorkIdValue: false,
    hasWorkIdentityValue: false,
    newWorkDraftToken: () => "tab-1",
    openDatabase: () => null,
    createSession: () => flow,
    attachSessionToEditor() {},
    restoreLocalDraft: () => Promise.resolve()
  })
  controller.connect()
  return controller
}

test("the Rails transport saves the live editor source without requesting a source commit", async () => {
  const dispatchedEvents = []
  const sourceField = {
    value: "$x.b$",
    dispatchEvent(event) {
      dispatchedEvents.push(event.type)
      if (event.type === "elef:before-save") this.value = "$\\mathbf{x}$"
    }
  }
  const form = {
    action: "/documents/1/autosave",
    dispatchEvent(event) { dispatchedEvents.push(event.type) },
    querySelector: (selector) => selector === ".source-field" ? sourceField : null,
  }
  const controller = new autosave.default()
  Object.assign(controller, {
    element: form,
    fieldTargets: [sourceField],
    active: true,
    saveEnabledValue: true,
    timeoutValue: 10000,
    persistLocalDraft: async () => true,
    updateRevisionTokens: () => {},
    setStatus: () => {},
    synchronizeCanonicalSource: () => {},
    currentSource: () => sourceField.value,
    sourceField: () => sourceField
  })

  const originalFetch = globalThis.fetch
  const originalFormData = globalThis.FormData
  const originalDocument = globalThis.document
  const originalCustomEvent = globalThis.CustomEvent
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ source: "$x.b$" }) })
  globalThis.FormData = class {
    constructor() { this.values = new Map() }
    set(name, value) { this.values.set(name, value) }
  }
  globalThis.document = { querySelector: () => null }
  globalThis.CustomEvent = class { constructor(type) { this.type = type } }

  try {
    const result = await controller.saveToRails("work-1", "$x.b$")
    assert.equal(result.source, "$x.b$")
    assert.equal(result.snapshot, "$x.b$")
  } finally {
    globalThis.fetch = originalFetch
    globalThis.FormData = originalFormData
    globalThis.document = originalDocument
    globalThis.CustomEvent = originalCustomEvent
  }

  assert.equal(sourceField.value, "$x.b$")
  assert.equal(dispatchedEvents.includes("elef:before-save"), false)
})

test("disconnect closes the IndexedDB connection after its open request settles", async () => {
  let closed = 0
  const database = { close() { closed += 1 } }
  const controller = new autosave.default()
  Object.assign(controller, {
    element: { querySelector: () => null },
    active: true,
    database: Promise.resolve(database),
    flow: { dispose() {} },
    editorReadyCleanup: null,
    requestTimeout: null,
    requestController: null,
    hasConflictTarget: false
  })

  controller.disconnect()
  await Promise.resolve()

  assert.equal(closed, 1)
  assert.equal(controller.database, null)
})

test("disconnect keeps an already-requested recovery write alive until it commits", async () => {
  const databaseReady = deferred()
  const session = { dispose() {} }
  const field = { value: "# Latest unsaved edit" }
  let writtenRecord
  const databaseRecords = new Map()
  let closed = 0
  const database = {
    close() { closed += 1 },
    transaction() {
      const transaction = {}
      transaction.objectStore = () => ({
        get(key) {
          const request = {}
          queueMicrotask(() => {
            request.result = databaseRecords.get(key) || null
            request.onsuccess()
          })
          return request
        },
        put(record) {
          databaseRecords.set(record.key, record)
          if (record.key === "document:1:legacy") writtenRecord = record
          queueMicrotask(() => transaction.oncomplete())
        }
      })
      return transaction
    }
  }
  const controller = new autosave.default()
  Object.assign(controller, {
    element: { querySelector: () => null },
    active: true,
    flow: session,
    database: databaseReady.promise,
    localDraftKey: "document:1:legacy",
    fieldTargets: [field],
    requestTimeout: null,
    requestController: null,
    hasConflictTarget: false
  })

  const pendingWrite = controller.persistLocalDraft()
  controller.disconnect()
  await Promise.resolve()
  assert.equal(closed, 0, "disconnect waits while the requested write is waiting for IndexedDB")

  databaseReady.resolve(database)
  assert.equal(await pendingWrite, true)
  await new Promise(resolve => setTimeout(resolve, 0))

  assert.equal(writtenRecord.key, "document:1:legacy")
  assert.equal(writtenRecord.snapshot, "# Latest unsaved edit")
  assert.equal(closed, 1, "disconnect closes the database after the write commits")
})

test("disconnect leaves a legacy draft intact when its restore session becomes stale", async () => {
  let closed = 0
  let writes = 0
  let deletes = 0
  let releaseLegacyRead
  let markLegacyReadStarted
  const legacyReadStarted = new Promise(resolve => { markLegacyReadStarted = resolve })
  const legacyRead = new Promise(resolve => { releaseLegacyRead = resolve })
  const database = { close() { closed += 1 } }
  const controller = new autosave.default()
  Object.assign(controller, {
    element: { querySelector: () => null },
    active: true,
    database: Promise.resolve(database),
    flow: { dispose() {} },
    editorReadyCleanup: null,
    requestTimeout: null,
    requestController: null,
    hasConflictTarget: false,
    isNewWork: true,
    localDraftKey: "document:new:/documents/new:tab-1",
    legacyLocalDraftKey: "document:new:/documents/new",
    snapshot: () => "",
    readDraft: async key => {
      if (key === "document:new:/documents/new:tab-1") return null
      markLegacyReadStarted()
      return legacyRead
    },
    writeDraft: async () => {
      writes += 1
      return true
    },
    deleteDraft: async () => {
      deletes += 1
      return true
    }
  })
  controller.restorePromise = controller.restoreLocalDraft()
  await legacyReadStarted

  controller.disconnect()
  assert.notEqual(controller.database, null)
  assert.equal(closed, 0)

  releaseLegacyRead({ key: "document:new:/documents/new", snapshot: "# Legacy", values: ["# Legacy"], updatedAt: Date.now() })
  await controller.restorePromise
  await new Promise(resolve => setTimeout(resolve, 0))

  assert.equal(writes, 0)
  assert.equal(deletes, 0)
  assert.equal(closed, 1)
  assert.equal(controller.database, null)
})

test("legacy adoption keeps its source until the copied version is applied", async () => {
  const session = {}
  const legacyKey = `document:new:/documents/new:${Date.now()}:adoption-source`
  const tabKey = `${legacyKey}:tab-1`
  const legacy = { key: legacyKey, snapshot: "# Legacy", values: ["# Legacy"], updatedAt: 123 }
  const removedFallback = []
  const storage = new Map()
  const databaseRecords = new Map()
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        get length() { return storage.size },
        key: index => [...storage.keys()][index] ?? null,
        getItem: key => storage.get(key) || null,
        removeItem(key) { removedFallback.push(key); storage.delete(key) },
        setItem(key, value) { storage.set(key, value) }
      }
    }
  })
  const controller = new autosave.default()
  let deleteCall
  const database = {
    transaction() {
      const transaction = {}
      const store = {
        get(key) {
          const request = {}
          queueMicrotask(() => {
            request.result = databaseRecords.get(key) || null
            request.onsuccess()
          })
          return request
        },
        put(record) {
          databaseRecords.set(record.key, record)
          queueMicrotask(() => {
            controller.active = false
            transaction.oncomplete()
          })
          return record
        }
      }
      transaction.objectStore = () => store
      return transaction
    }
  }
  Object.assign(controller, {
    active: true,
    flow: session,
    localDraftKey: tabKey,
    legacyLocalDraftKey: legacyKey,
    database: Promise.resolve(database),
    readDraft: async key => key === legacyKey ? legacy : databaseRecords.get(key) || null,
    deleteDraft: async (key, databasePromise, canDelete, expectedVersion) => {
      deleteCall = { key, databasePromise, canDelete: canDelete(), expectedVersion }
      return true
    }
  })

  try {
    const adopted = await controller.adoptLegacyDraft(session)

    const { operationOrder, ...adoptedRecord } = adopted
    assert.deepEqual(adoptedRecord, {
      ...legacy,
      key: tabKey,
      requestUpdatedAt: 123,
      requestContextId: adopted.requestContextId
    })
    assertDraftOperationOrder(operationOrder, "localStorage", 1)
    assert.equal(typeof adopted.requestContextId, "string")
    assert.equal(controller.active, false)
    assert.equal(deleteCall, undefined, "copying alone does not retire the only source")
    assert.deepEqual(adopted.legacySource, {
      key: legacyKey,
      snapshot: "# Legacy",
      updatedAt: 123,
      requestContextId: undefined,
      values: ["# Legacy"],
      storageUpdatedAt: 123,
      databaseStorageUpdatedAt: 123,
      localStorageUpdatedAt: 123
    })
    assert.deepEqual(removedFallback.filter(key => key.startsWith("elef.draft.")), [])
    const retiredFallbackCopy = JSON.parse(storage.get(`elef.draft.${tabKey}`))
    assert.equal(retiredFallbackCopy.deleted, true, "the fallback copy keeps only ordering metadata")
    assert.equal(retiredFallbackCopy.snapshot, undefined)
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("legacy source cleanup preserves a newer write ordered before cleanup", async () => {
  const suffix = Date.now().toString(36)
  const key = `document:new:/documents/new:${suffix}:shared-source`
  const storageKey = `elef.draft.${key}`
  const generation = `source-cleanup-${suffix}`
  const newerSource = {
    key,
    snapshot: "# New source version",
    values: ["# New source version", "new metadata"],
    updatedAt: 101,
    requestUpdatedAt: 99,
    requestContextId: "another-context",
    operationOrder: { kind: "localStorage", generation, sequence: 2 }
  }
  const records = new Map([[storageKey, JSON.stringify(newerSource)]])
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { localStorage: localStorageFor(records) }
  })
  const controller = new autosave.default()
  const canDelete = () => true
  canDelete.operationOrder = { kind: "localStorage", generation, sequence: 3 }

  try {
    await controller.deleteDraftLocked(key, Promise.resolve(null), canDelete, {
      snapshot: "# Captured source version",
      values: ["# Captured source version", "old metadata"],
      updatedAt: 100,
      requestContextId: "source-context",
      storageUpdatedAt: 100,
      databaseStorageUpdatedAt: 0,
      localStorageUpdatedAt: 100
    })

    assert.deepEqual(JSON.parse(records.get(storageKey)), newerSource)
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("legacy adoption returns a newer target draft that appeared during the copy", async () => {
  const session = {}
  const legacyKey = "document:new:/documents/new:adoption-race"
  const targetKey = `${legacyKey}:tab-1`
  const legacy = { key: legacyKey, snapshot: "# Legacy", values: ["# Legacy"], updatedAt: 100 }
  const newerTarget = { key: targetKey, snapshot: "# Newer tab draft", values: ["# Newer tab draft"], updatedAt: 200 }
  let targetRecord = null
  let deletedLegacy
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { localStorage: localStorageFor(new Map()) }
  })
  const controller = new autosave.default()
  Object.assign(controller, {
    active: true,
    flow: session,
    localDraftKey: targetKey,
    legacyLocalDraftKey: legacyKey,
    database: Promise.resolve(null),
    readDraft: async key => key === legacyKey ? legacy : targetRecord,
    writeDraft: async () => {
      targetRecord = newerTarget
      return true
    },
    deleteDraft: async (key, database, canDelete, expectedVersion) => {
      deletedLegacy = { key, canDelete: canDelete(), expectedVersion }
      return true
    }
  })

  try {
    const adopted = await controller.adoptLegacyDraft(session)

    assert.equal(adopted, newerTarget)
    assert.equal(deletedLegacy, undefined, "a different target draft does not replace the only legacy copy")
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("shared-draft cleanup preserves newer content even when its write started before cleanup", async () => {
  const session = {}
  const suffix = Date.now().toString(36)
  const sharedKey = `document:new:/documents/new:${suffix}:shared`
  const tabKey = `document:new:/documents/new:${suffix}:tab-1`
  const sharedStorageKey = `elef.draft.${sharedKey}`
  const tabStorageKey = `elef.draft.${tabKey}`
  const legacy = {
    key: sharedKey,
    snapshot: "# Captured shared draft",
    values: ["# Captured shared draft"],
    updatedAt: 100,
    requestUpdatedAt: 100,
    requestContextId: "first-writer",
    operationOrder: { kind: "localStorage", generation: "shared-counter", sequence: 1 }
  }
  const newerShared = {
    key: sharedKey,
    snapshot: "# Newer shared draft",
    values: ["# Newer shared draft"],
    updatedAt: 101,
    requestUpdatedAt: 101,
    requestContextId: "second-writer",
    operationOrder: { kind: "localStorage", generation: "shared-counter", sequence: 2 }
  }
  const localRecords = new Map([[sharedStorageKey, JSON.stringify(legacy)]])
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { localStorage: localStorageFor(localRecords) }
  })
  const controller = new autosave.default()
  Object.assign(controller, {
    active: true,
    flow: session,
    localDraftKey: tabKey,
    legacyLocalDraftKey: null,
    sharedLegacyLocalDraftKey: sharedKey,
    database: Promise.resolve(null),
    writeDraftInOrder: async record => {
      localRecords.set(tabStorageKey, JSON.stringify({ ...record, requestUpdatedAt: 100 }))
      // This write began before source cleanup but committed after the initial
      // legacy read. Its newer request version must keep it recoverable.
      localRecords.set(sharedStorageKey, JSON.stringify(newerShared))
      return true
    }
  })

  try {
    const adopted = await controller.adoptLegacyDraft(session, {
      draftKey: tabKey,
      legacyDraftKey: sharedKey,
      requireRecoverableDestination: true
    })

    assert.equal(adopted.snapshot, legacy.snapshot)
    assert.equal((await controller.readDraft(tabKey)).snapshot, legacy.snapshot)
    assert.equal((await controller.readDraft(sharedKey)).snapshot, newerShared.snapshot)
    assert.equal(JSON.parse(localRecords.get(sharedStorageKey)).deleted, undefined)

    const expiredKey = `document:new:/documents/new:${suffix}:expired-shared`
    const expiredStorageKey = `elef.draft.${expiredKey}`
    const newerExpiredKeyContent = {
      key: expiredKey,
      snapshot: "# Refreshed shared draft",
      values: ["# Refreshed shared draft"],
      updatedAt: 300,
      requestUpdatedAt: 300,
      operationOrder: { kind: "localStorage", generation: "shared-counter", sequence: 1 }
    }
    localRecords.set(expiredStorageKey, JSON.stringify(newerExpiredKeyContent))
    const canDelete = () => true
    canDelete.operationOrder = { kind: "localStorage", generation: "shared-counter", sequence: 3 }
    await controller.deleteDraftLocked(expiredKey, Promise.resolve(null), canDelete, {
      snapshot: "# Expired shared draft",
      updatedAt: 100,
      expiresBefore: 200
    })
    assert.equal((await controller.readDraft(expiredKey)).snapshot, newerExpiredKeyContent.snapshot)
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("discarding a conflict clears the captured local draft after accepting disk", async () => {
  const field = { name: "document[source]", value: "# Local version" }
  const deleted = []
  const session = {
    async useDiskVersion() {
      field.value = "# Disk version"
      return true
    }
  }
  const controller = new autosave.default()
  Object.assign(controller, {
    flow: session,
    fieldTargets: [field],
    localDraftKey: "document:1:legacy",
    database: Promise.resolve({ id: "draft database" }),
    materializeEditorEdits() { field.value = "# Projection changes before discard" },
    deleteDraft: async (key, database, canDelete, expectedVersion) => {
      deleted.push({ key, database, canDelete: canDelete(), expectedVersion })
      return true
    }
  })

  await controller.discardLocal()

  assert.equal(deleted.length, 1)
  assert.equal(deleted[0].key, "document:1:legacy")
  assert.equal(deleted[0].canDelete, true)
  assert.deepEqual(deleted[0].expectedVersion, { snapshot: "# Projection changes before discard" })
})

test("a delayed conflict discard can clear its captured version after reconnect", async () => {
  let releaseDelete
  let markDeleteStarted
  const deleteGate = new Promise(resolve => { releaseDelete = resolve })
  const deleteStarted = new Promise(resolve => { markDeleteStarted = resolve })
  const field = { name: "document[source]", value: "# Local version" }
  const oldSession = {
    async useDiskVersion() {
      field.value = "# Disk version"
      return true
    }
  }
  const newSession = {}
  const oldDatabase = Promise.resolve({ id: "old draft database" })
  const removed = []
  const controller = new autosave.default()
  Object.assign(controller, {
    flow: oldSession,
    fieldTargets: [field],
    localDraftKey: "document:1:legacy",
    database: oldDatabase,
    materializeEditorEdits() { field.value = "# Projection changes before discard" },
    async deleteDraft(key, database, canDelete, expectedVersion) {
      markDeleteStarted({ key, database, expectedVersion })
      await deleteGate
      if (canDelete()) removed.push(key)
      return true
    }
  })

  const pendingDiscard = controller.discardLocal()
  const started = await deleteStarted
  controller.flow = newSession
  controller.database = Promise.resolve({ id: "new draft database" })
  field.value = "# Disk version"
  releaseDelete()
  await pendingDiscard

  assert.equal(started.key, "document:1:legacy")
  assert.equal(started.database, oldDatabase)
  assert.deepEqual(started.expectedVersion, { snapshot: "# Projection changes before discard" })
  assert.deepEqual(removed, ["document:1:legacy"])
})

test("reconnect waits for conflict draft deletion before restore and database close", async () => {
  const key = "document:42:pending-discard"
  const deleteGate = deferred()
  const deleteStarted = deferred()
  const localField = { name: "document[source]", value: "# Local version" }
  const oldDatabase = { close() { this.closed = true } }
  let deleted = false
  let restoreRead = false
  const oldSession = {
    useDiskVersion() {
      localField.value = "# Disk version"
      return true
    },
    dispose() {}
  }
  const oldController = new autosave.default()
  Object.assign(oldController, {
    element: { querySelector: () => null },
    active: true,
    flow: oldSession,
    fieldTargets: [localField],
    localDraftKey: key,
    database: Promise.resolve(oldDatabase),
    materializeEditorEdits() {},
    snapshot: () => localField.value,
    deleteDraft: async (_key, _database, canDelete) => {
      deleteStarted.resolve()
      await deleteGate.promise
      if (canDelete()) deleted = true
      return true
    }
  })
  const restoredField = { name: "document[source]", value: "# Disk version", dispatchEvent() {} }
  const newSession = {}
  const reconnectedController = new autosave.default()
  Object.assign(reconnectedController, {
    active: true,
    flow: newSession,
    localDraftKey: key,
    database: Promise.resolve(null),
    element: { querySelector: () => null },
    fieldTargets: [restoredField],
    snapshot: () => restoredField.value,
    readDraft: async () => {
      restoreRead = true
      return deleted ? null : {
        key,
        snapshot: "# Local version",
        values: ["# Local version"],
        updatedAt: 100
      }
    },
    scheduleSave() {},
    setStatus() {}
  })

  const discard = oldController.discardLocal()
  await deleteStarted.promise
  oldController.disconnect()
  assert.notEqual(oldDatabase.closed, true, "disconnect keeps the database open while discard cleanup is pending")
  const restore = reconnectedController.restoreLocalDraft(newSession)
  await Promise.resolve()
  assert.equal(restoreRead, false, "reconnect waits for the captured conflict cleanup")

  deleteGate.resolve()
  await discard
  await restore
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(deleted, true)
  assert.equal(restoreRead, true)
  assert.equal(restoredField.value, "# Disk version")
  assert.equal(oldDatabase.closed, true)
})

test("restore revalidates under the cross-context lock after editor readiness", async () => {
  const secondAutosave = await loadAutosaveModule()
  const key = "document:42:restore-cleanup-race"
  const storageKey = `elef.draft.${key}`
  const localRecords = new Map([[storageKey, JSON.stringify({
    key,
    snapshot: "# Submitted in another tab",
    values: ["# Submitted in another tab"],
    updatedAt: 100,
    requestUpdatedAt: 100,
    requestContextId: "another-tab"
  })]])
  let lockQueue = Promise.resolve()
  const locks = {
    request(_name, callback) {
      const current = lockQueue.then(callback)
      lockQueue = current.then(() => undefined, () => undefined)
      return current
    }
  }
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { navigator: { locks }, localStorage: localStorageFor(localRecords) }
  })
  const editorReady = deferred()
  const editorWaitStarted = deferred()
  const field = { name: "document[source]", value: "", dispatchEvent() {} }
  const editorHost = { editorController: null, dataset: {} }
  const session = {}
  const controller = new autosave.default()
  let saveScheduled = false
  let recoveredStatus = false
  Object.assign(controller, {
    active: true,
    flow: session,
    localDraftKey: key,
    database: Promise.resolve(null),
    element: { querySelector: () => editorHost },
    fieldTargets: [field],
    snapshot: () => field.value,
    waitForEditorReady: async () => {
      editorWaitStarted.resolve()
      await editorReady.promise
    },
    scheduleSave() { saveScheduled = true },
    setStatus(message) { if (message === "Recovered unsent changes") recoveredStatus = true }
  })

  try {
    const restoring = controller.restoreLocalDraft(session)
    await editorWaitStarted.promise
    const cleaner = new secondAutosave.default()
    assert.equal(await cleaner.deleteDraft(key, Promise.resolve(null), () => true, {
      snapshot: "# Submitted in another tab",
      updatedAt: 100
    }), true)

    editorReady.resolve()
    await restoring
    assert.equal(field.value, "", "restore does not apply the record removed by another tab")
    assert.equal(saveScheduled, false)
    assert.equal(recoveredStatus, false)
    assert.equal(JSON.parse(localRecords.get(storageKey)).deleted, true)
  } finally {
    editorReady.resolve()
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("draft cleanup removes submitted and older copies from both backends but keeps newer edits", async () => {
  const key = "document:new:/documents/new:tab-1"
  const storageKey = `elef.draft.${key}`
  const localRecords = new Map([[storageKey, JSON.stringify({ key, snapshot: "# Submitted", updatedAt: 20 })]])
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: localStorageFor(localRecords)
    }
  })
  const makeDatabase = record => {
    let current = record
    const deleted = []
    return {
      deleted,
      current: () => current,
      transaction() {
        const transaction = {}
        const store = {
          get() {
            const request = {}
            queueMicrotask(() => {
              request.result = current
              request.onsuccess()
              transaction.oncomplete?.()
            })
            return request
          },
          delete(deletedKey) {
            deleted.push(deletedKey)
            current = null
            queueMicrotask(() => transaction.oncomplete?.())
          },
          put(record) {
            current = record
            queueMicrotask(() => transaction.oncomplete?.())
          }
        }
        transaction.objectStore = () => store
        return transaction
      }
    }
  }
  const controller = new autosave.default()

  try {
    const olderDatabase = makeDatabase({ key, snapshot: "# Older", updatedAt: 10 })
    await controller.deleteDraft(key, Promise.resolve(olderDatabase), () => true, { snapshot: "# Submitted" })
    assert.equal(olderDatabase.current().deleted, true, "the older IndexedDB payload is replaced by a metadata-only tombstone")
    assert.equal(olderDatabase.current().snapshot, undefined)
    assert.equal(JSON.parse(localRecords.get(storageKey)).deleted, true, "the submitted localStorage payload is replaced by a tombstone")
    assert.equal(JSON.parse(localRecords.get(storageKey)).snapshot, undefined)
    assert.equal(await controller.readDraft(key, Promise.resolve(olderDatabase)), null, "neither submitted version can be restored")

    localRecords.set(storageKey, JSON.stringify({ key, snapshot: "# Submitted", updatedAt: 20 }))
    const newerDatabase = makeDatabase({ key, snapshot: "# Newer edit", updatedAt: 30 })
    await controller.deleteDraft(key, Promise.resolve(newerDatabase), () => true, { snapshot: "# Submitted" })
    assert.equal(newerDatabase.current().snapshot, "# Newer edit", "a newer IndexedDB edit survives")
    assert.equal(JSON.parse(localRecords.get(storageKey)).deleted, true, "submitted localStorage content is retired")
    assert.equal((await controller.readDraft(key, Promise.resolve(newerDatabase))).snapshot, "# Newer edit")

    const expiresBefore = Date.now() - 7 * 24 * 60 * 60 * 1000
    const expiredAt = expiresBefore - 1_000
    localRecords.set(storageKey, JSON.stringify({ key, snapshot: "# Newer local draft", updatedAt: Date.now() }))
    const expiredDatabase = makeDatabase({ key, snapshot: "# Expired draft", updatedAt: expiredAt })
    await controller.deleteDraft(key, Promise.resolve(expiredDatabase), () => true, {
      snapshot: "# Expired draft",
      updatedAt: expiredAt,
      expiresBefore
    })
    assert.equal(expiredDatabase.current().deleted, true, "the exact expired IndexedDB version is retired")
    assert.equal((await controller.readDraft(key, Promise.resolve(expiredDatabase))).snapshot, "# Newer local draft")

    localRecords.delete(storageKey)
    const unconditionalDatabase = makeDatabase({ key, snapshot: "# Unconditional delete", updatedAt: 40 })
    assert.equal(await controller.deleteDraft(key, Promise.resolve(unconditionalDatabase)), true)
    assert.equal(unconditionalDatabase.current().deleted, true, "unconditional cleanup retires the IndexedDB payload")
    assert.equal(JSON.parse(localRecords.get(storageKey)).deleted, true, "unconditional cleanup retains only storage ordering metadata")
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("ordinary draft cleanup reserves an order so later recovery writes succeed", async () => {
  const secondAutosave = await loadAutosaveModule()
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const previousPerformance = Object.getOwnPropertyDescriptor(globalThis, "performance")
  let elapsed = 100

  Object.defineProperty(globalThis, "performance", {
    configurable: true,
    value: { timeOrigin: 1000, now: () => elapsed }
  })

  try {
    for (const useWebLocks of [false, true]) {
      const key = `document:42:ordinary-cleanup-recovery-${useWebLocks}`
      const storageKey = `elef.draft.${key}`
      const savedRecord = {
        key,
        snapshot: "# Saved",
        values: ["# Saved"],
        updatedAt: 1090,
        requestUpdatedAt: 1090,
        requestContextId: "saved-tab"
      }
      const databaseRecords = new Map([[key, savedRecord]])
      const localRecords = new Map([[storageKey, JSON.stringify(savedRecord)]])
      const windowValue = { localStorage: localStorageFor(localRecords) }
      if (useWebLocks) {
        let queue = Promise.resolve()
        windowValue.navigator = {
          locks: {
            request(_name, callback) {
              const operation = queue.then(callback)
              queue = operation.then(() => undefined, () => undefined)
              return operation
            }
          }
        }
      }
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: windowValue
      })

      const session = {}
      const database = indexedDbFor(databaseRecords)
      const controller = new autosave.default()
      const source = { name: "document[source]", value: "# Saved" }
      Object.assign(controller, {
        flow: session,
        localDraftKey: key,
        database: Promise.resolve(database),
        fieldTargets: [source],
        snapshot: () => source.value
      })

      assert.equal(await controller.clearLocalDraft(session, key, Promise.resolve(database), {
        snapshot: "# Saved"
      }), true)
      const fence = databaseRecords.get(key).operationFence
      assert.equal(fence.startedAt, undefined, "ordinary cleanup uses a sequence, not a timer")

      elapsed = 101
      source.value = "# Later edit"
      assert.equal(await controller.persistLocalDraft(), true, "a later recovery write passes the cleanup fence")
      assert.equal((await controller.readDraft(key, Promise.resolve(database))).snapshot, "# Later edit")
      elapsed = 100
    }
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
    if (previousPerformance) Object.defineProperty(globalThis, "performance", previousPerformance)
    else delete globalThis.performance
  }
})

test("equal-timestamp uncoordinated writes preserve the committed snapshot", async () => {
  const key = "document:new:/documents/new:shared"
  const storageKey = `elef.draft.${key}`
  const localRecords = new Map()
  let databaseRecord = null
  const database = {
    transaction() {
      const transaction = {}
      let wrote = false
      const store = {
        get() {
          const request = {}
          queueMicrotask(() => {
            request.result = databaseRecord
            request.onsuccess()
            if (!wrote) queueMicrotask(() => transaction.oncomplete?.())
          })
          return request
        },
        put(record) {
          wrote = true
          databaseRecord = record
          queueMicrotask(() => transaction.oncomplete())
        }
      }
      transaction.objectStore = () => store
      return transaction
    }
  }
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        getItem: storageKey => localRecords.get(storageKey) || null,
        removeItem: storageKey => localRecords.delete(storageKey),
        setItem: (storageKey, value) => localRecords.set(storageKey, value)
      }
    }
  })
  const writerA = new autosave.default()
  const writerB = new autosave.default()
  Object.assign(writerA, { lastDraftUpdatedAt: 100 })
  Object.assign(writerB, { lastDraftUpdatedAt: 100 })
  const earlier = { key, snapshot: "# Earlier controller", values: ["# Earlier controller"], updatedAt: 101 }
  const later = { key, snapshot: "# Later controller", values: ["# Later controller"], updatedAt: 101 }

  try {
    assert.equal(await writerA.writeDraft(earlier, Promise.resolve(database)), true)
    assert.equal(await writerB.writeDraft(later, Promise.resolve(database)), false)
    assert.equal(databaseRecord.snapshot, "# Earlier controller", "an equal-time write cannot replace an ambiguous committed version")

    databaseRecord = earlier
    localRecords.set(storageKey, JSON.stringify(earlier))
    assert.equal(await writerB.writeDraft(later, Promise.resolve(null)), false)
    assert.equal(JSON.parse(localRecords.get(storageKey)).snapshot, "# Earlier controller", "an equal-time fallback write preserves the committed version")
    assert.equal((await writerB.readDraft(key, Promise.resolve(database))).snapshot, "# Earlier controller")
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("a committed draft write preserves newer fallback data and reports the winning recovery copy", async () => {
  const key = "document:42:newer-fallback"
  const storageKey = `elef.draft.${key}`
  let databaseRecord = null
  const localRecords = new Map([[storageKey, JSON.stringify({
    key, snapshot: "# Same content", values: ["# Same content"], updatedAt: 300, requestUpdatedAt: 300
  })]])
  const database = {
    transaction() {
      const transaction = {}
      const store = {
        get() {
          const request = {}
          queueMicrotask(() => {
            request.result = databaseRecord
            request.onsuccess()
          })
          return request
        },
        put(record) {
          databaseRecord = record
          queueMicrotask(() => transaction.oncomplete?.())
        }
      }
      transaction.objectStore = () => store
      return transaction
    }
  }
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        getItem: storageKey => localRecords.get(storageKey) || null,
        removeItem: storageKey => localRecords.delete(storageKey),
        setItem: (storageKey, value) => localRecords.set(storageKey, value)
      }
    }
  })
  const controller = new autosave.default()
  Object.assign(controller, { localDraftKey: key })

  try {
    assert.equal(await controller.writeDraft({
      key, snapshot: "# Same content", values: ["# Same content"], updatedAt: 100, requestUpdatedAt: 100
    }, Promise.resolve(database)), true)
    assert.equal(JSON.parse(localRecords.get(storageKey)).updatedAt, 300, "a newer same-snapshot fallback is retained")
    assert.equal(databaseRecord.updatedAt, 100)

    localRecords.set(storageKey, JSON.stringify({
      key, snapshot: "# Newer fallback", values: ["# Newer fallback"], updatedAt: 301, requestUpdatedAt: 301
    }))
    assert.equal(await controller.writeDraft({
      key, snapshot: "# Current write", values: ["# Current write"], updatedAt: 200, requestUpdatedAt: 200
    }, Promise.resolve(database)), false, "a database commit does not claim recovery when the newer fallback wins")
    assert.equal(JSON.parse(localRecords.get(storageKey)).snapshot, "# Newer fallback")
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("Create cleanup removes a pre-submit draft whose storage version reaches its request cutoff", async () => {
  const key = "document:new:/documents/new:cutoff-tie"
  const storageKey = `elef.draft.${key}`
  const existing = {
    key,
    snapshot: "# Earlier stored draft",
    values: ["# Earlier stored draft"],
    updatedAt: 101,
    requestUpdatedAt: 100
  }
  const localRecords = new Map([[storageKey, JSON.stringify(existing)]])
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      navigator: { locks: { request: (_name, callback) => Promise.resolve().then(callback) } },
      localStorage: {
        getItem: storageKey => localRecords.get(storageKey) || null,
        removeItem: storageKey => localRecords.delete(storageKey),
        setItem: (storageKey, value) => localRecords.set(storageKey, value)
      }
    }
  })
  const controller = new autosave.default()
  Object.assign(controller, { localDraftKey: key, lastDraftUpdatedAt: 102, lastDraftRequestAt: 102 })

  try {
    assert.equal(await controller.writeDraftInOrder({
      ...existing,
      snapshot: "# Captured pre-submit draft",
      values: ["# Captured pre-submit draft"],
      requestUpdatedAt: 101
    }, Promise.resolve(null)), true)
    const preSubmitRecord = JSON.parse(localRecords.get(storageKey))
    assert.equal(preSubmitRecord.snapshot, "# Captured pre-submit draft")
    assert.equal(preSubmitRecord.updatedAt, 102, "the synthetic storage version may reach the cutoff")
    assert.equal(preSubmitRecord.requestUpdatedAt, 101, "the pre-submit request remains below the cutoff")
    assert.equal(localRecords.has(storageKey), true, "a failed submit leaves the captured recovery draft intact")

    await controller.deleteDraft(key, Promise.resolve(null), () => true, {
      snapshot: "# Submitted version",
      updatedAt: 102
    })
    const retiredRecord = JSON.parse(localRecords.get(storageKey))
    assert.equal(retiredRecord.deleted, true, "successful Create cleanup retires pre-submit requests by their captured request time")
    assert.equal(retiredRecord.snapshot, undefined, "retired records keep no draft content")
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("successful form cleanup uses request time and blocks reconnect restoration", async () => {
  const key = "document:new:/documents/new:submit-cutoff-reconnect"
  const storageKey = `elef.draft.${key}`
  const localRecords = new Map([[storageKey, JSON.stringify({
    key,
    snapshot: "# Earlier draft",
    values: ["# Earlier draft"],
    updatedAt: 1010,
    requestUpdatedAt: 1000
  })]])
  const storage = localStorageFor(localRecords)
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const previousPerformance = Object.getOwnPropertyDescriptor(globalThis, "performance")
  let elapsed = 4
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { Turbo: {}, localStorage: storage }
  })
  Object.defineProperty(globalThis, "performance", {
    configurable: true,
    value: { timeOrigin: 1000, now: () => elapsed }
  })

  const pendingWrite = deferred()
  const field = { name: "document[source]", value: "# Submitted", dispatchEvent() {} }
  const oldController = new autosave.default()
  const form = submitFixture().form
  Object.assign(oldController, {
    element: form,
    flow: { saving: false, hasPendingEditorEdits: false, pause() {} },
    saveEnabledValue: true,
    localDraftKey: key,
    database: Promise.resolve(null),
    fieldTargets: [field],
    pendingDraftWrites: new Set([pendingWrite.promise]),
    lastDraftUpdatedAt: 1010,
    lastDraftRequestAt: 1000
  })

  const restoredField = { name: "document[source]", value: "# Submitted", dispatchEvent() {} }
  const newFlow = {}
  const reconnectedController = new autosave.default()
  Object.assign(reconnectedController, {
    active: true,
    element: { querySelector: () => null },
    flow: newFlow,
    localDraftKey: key,
    database: Promise.resolve(null),
    fieldTargets: [restoredField],
    snapshot: () => restoredField.value,
    scheduleSave() {},
    setStatus() {}
  })
  let readStarted = false
  const readDraft = reconnectedController.readDraft.bind(reconnectedController)
  reconnectedController.readDraft = (...args) => {
    readStarted = true
    return readDraft(...args)
  }

  try {
    oldController.submit({})
    const cleanupAttempt = oldController.pendingCreateSubmissions[0]
    assert.equal(cleanupAttempt.expectedVersion.updatedAt, 1004, "the cutoff uses the request clock, not the synthetic storage version")
    const submission = {}
    form.dispatch("turbo:submit-start", { detail: { formSubmission: submission } })
    form.dispatch("turbo:submit-end", { detail: { success: true, formSubmission: submission } })

    const restore = reconnectedController.restoreLocalDraft(newFlow)
    await Promise.resolve()
    assert.equal(readStarted, false, "reconnect waits until successful-submit cleanup finishes")

    elapsed = 5
    const laterRequest = reconnectedController.nextDraftRequestUpdatedAt()
    assert.equal(laterRequest, 1005)
    assert.equal(await reconnectedController.writeDraftInOrder({
      key,
      snapshot: "# Edited after submit",
      values: ["# Edited after submit"],
      updatedAt: laterRequest,
      requestUpdatedAt: laterRequest
    }, Promise.resolve(null)), true)

    pendingWrite.resolve()
    await oldController.pendingSubmitEnd
    await restore
    const stored = JSON.parse(localRecords.get(storageKey))
    assert.equal(stored.snapshot, "# Edited after submit", "post-submit content survives cleanup")
    assert.equal(restoredField.value, "# Edited after submit", "reconnect restores the post-submit edit")
  } finally {
    pendingWrite.resolve()
    if (oldController.pendingSubmitEnd) await oldController.pendingSubmitEnd
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
    if (previousPerformance) Object.defineProperty(globalThis, "performance", previousPerformance)
    else delete globalThis.performance
  }
})

test("successful Create cleanup preserves a lagging cross-context write after draft recreation", async () => {
  const secondAutosave = await loadAutosaveModule()
  const key = "document:new:/documents/new:cross-context-submit-cutoff"
  const storageKey = `elef.draft.${key}`
  const localRecords = new Map([[storageKey, JSON.stringify({
    key,
    deleted: true,
    updatedAt: 1010
  })]])
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const previousPerformance = Object.getOwnPropertyDescriptor(globalThis, "performance")
  let elapsed = 4
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { Turbo: {}, localStorage: localStorageFor(localRecords) }
  })
  Object.defineProperty(globalThis, "performance", {
    configurable: true,
    value: { timeOrigin: 1000, now: () => elapsed }
  })

  const pendingWrite = deferred()
  const field = { name: "document[source]", value: "# Submitted" }
  const form = submitForm([])
  const submittingController = new autosave.default()
  Object.assign(submittingController, {
    element: form,
    flow: {},
    localDraftKey: key,
    database: Promise.resolve(null),
    fieldTargets: [field],
    pendingDraftWrites: new Set([pendingWrite.promise]),
    lastDraftUpdatedAt: 1010,
    lastDraftRequestAt: 1000,
    lastStoredDraftUpdatedAt: 1010
  })

  try {
    submittingController.clearDraftAfterSuccessfulSubmit()
    const attempt = submittingController.pendingCreateSubmissions[0]
    assert.equal(attempt.expectedVersion.updatedAt, 1004)
    assert.equal(attempt.expectedVersion.storageUpdatedAt, 1010)
    const submission = {}
    form.dispatch("turbo:submit-start", { detail: { formSubmission: submission } })
    form.dispatch("turbo:submit-end", { detail: { success: true, formSubmission: submission } })

    elapsed = 3
    const otherContext = new secondAutosave.default()
    assert.equal(await otherContext.writeDraft({
      key,
      snapshot: "# Submitted",
      values: ["# Submitted"],
      updatedAt: 1003,
      requestUpdatedAt: 1003
    }, Promise.resolve(null)), true)
    const crossContextDraft = JSON.parse(localRecords.get(storageKey))
    assert.equal(crossContextDraft.requestUpdatedAt, 1003, "the independent context clock is behind the submit cutoff")
    assert.equal(crossContextDraft.updatedAt, 1011, "recreation advances the durable version tombstone")
    assert.notEqual(crossContextDraft.requestContextId, attempt.expectedVersion.requestContextId)

    pendingWrite.resolve(true)
    await submittingController.pendingSubmitEnd
    const survivingDraft = JSON.parse(localRecords.get(storageKey))
    assert.equal(survivingDraft.snapshot, "# Submitted")
    assert.equal(survivingDraft.updatedAt, 1011, "cleanup preserves the cross-context post-submit write")
  } finally {
    pendingWrite.resolve(true)
    if (submittingController.pendingSubmitEnd) await submittingController.pendingSubmitEnd
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
    if (previousPerformance) Object.defineProperty(globalThis, "performance", previousPerformance)
    else delete globalThis.performance
  }
})

test("successful Create cleanup preserves a newer localStorage draft below the IndexedDB version", async () => {
  const secondAutosave = await loadAutosaveModule()
  const key = "document:new:/documents/new:cross-backend-cutoff"
  const storageKey = `elef.draft.${key}`
  const databaseRecords = new Map([[key, {
    key,
    snapshot: "# Submitted",
    values: ["# Submitted"],
    updatedAt: 1010,
    requestUpdatedAt: 1000,
    requestContextId: "submit-context",
    operationOrder: undefined
  }]])
  const database = indexedDbFor(databaseRecords)
  const localRecords = new Map()
  let lockQueue = Promise.resolve()
  const locks = {
    request(_name, callback) {
      const current = lockQueue.then(callback)
      lockQueue = current.then(() => undefined, () => undefined)
      return current
    }
  }
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { navigator: { locks }, localStorage: localStorageFor(localRecords) }
  })
  const submittingController = new autosave.default()
  Object.assign(submittingController, { localDraftKey: key, database: Promise.resolve(database) })
  const otherContext = new secondAutosave.default()
  Object.assign(otherContext, { localDraftKey: key, database: Promise.resolve(null) })

  try {
    await submittingController.readDraft(key, Promise.resolve(database))
    const operationFence = await submittingController.reserveDraftOperationOrder(key, Promise.resolve(database))
    assertDraftOperationOrder(operationFence, "localStorage", 1)

    assert.equal(await otherContext.writeDraftInOrder({
      key,
      snapshot: "# Post-submit localStorage edit",
      values: ["# Post-submit localStorage edit"],
      updatedAt: 1003,
      requestUpdatedAt: 1003,
      requestContextId: "local-only-context"
    }, Promise.resolve(null)), true)
    const localDraft = JSON.parse(localRecords.get(storageKey))
    assert.equal(localDraft.updatedAt, 1003, "the independent localStorage clock is below the database version")
    assert.equal(localDraft.operationOrder.sequence, 2)

    assert.equal(await submittingController.deleteDraft(key, Promise.resolve(database), () => true, {
      snapshot: "# Submitted",
      updatedAt: 1004,
      storageUpdatedAt: 1010,
      databaseStorageUpdatedAt: 1010,
      localStorageUpdatedAt: 0,
      requestContextId: "submit-context",
      operationFence
    }), true)

    const databaseTombstone = databaseRecords.get(key)
    assert.equal(databaseTombstone.deleted, true)
    assert.equal(databaseTombstone.scope, "fallback", "the database tombstone does not suppress the surviving local copy")
    assert.equal(databaseTombstone.updatedAt, 1010)
    assert.equal((await submittingController.readDraft(key, Promise.resolve(database))).snapshot, "# Post-submit localStorage edit")
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("successful Create retires a matching pre-submit draft despite a higher backend version", async () => {
  const key = "document:new:/documents/new:matching-pre-submit-version"
  const generation = "shared-local-sequence"
  const sequenceKey = `elef.draft-operation.${encodeURIComponent(key)}`
  const draft = {
    key,
    snapshot: "# Submitted",
    values: ["# Submitted"],
    updatedAt: 100,
    requestUpdatedAt: 100,
    requestContextId: "first-page",
    operationOrder: { kind: "localStorage", generation, sequence: 0 }
  }
  const databaseRecords = new Map([[key, draft]])
  const database = indexedDbFor(databaseRecords)
  const localRecords = new Map([[sequenceKey, JSON.stringify({ generation, sequence: 1 })]])
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      navigator: { locks: { request: (_name, callback) => Promise.resolve().then(callback) } },
      localStorage: localStorageFor(localRecords)
    }
  })
  const controller = new autosave.default()
  const source = { name: "document[source]", value: "# Submitted" }
  Object.assign(controller, {
    localDraftKey: key,
    database: Promise.resolve(database),
    fieldTargets: [source],
    snapshot: () => source.value
  })
  const deleteDraft = controller.deleteDraft.bind(controller)
  let cleanupVersion
  controller.deleteDraft = (draftKey, databasePromise, canDelete, expectedVersion) => {
    cleanupVersion = expectedVersion
    return deleteDraft(draftKey, databasePromise, canDelete, expectedVersion)
  }

  try {
    await controller.readDraft(key, Promise.resolve(database))
    databaseRecords.set(key, {
      ...draft,
      updatedAt: 110,
      requestUpdatedAt: 110,
      operationOrder: { kind: "localStorage", generation, sequence: 1 }
    })

    await controller.clearDraftAfterSuccessfulSubmit()

    assert.equal(cleanupVersion.successfulSubmit, true)
    assert.equal(databaseRecords.get(key).deleted, true, "the exact submitted snapshot predates the cleanup sequence")
    assert.equal(await controller.readDraft(key, Promise.resolve(database)), null)
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("a generationless localStorage draft advances from its retained sequence", async () => {
  const key = "document:new:/documents/new:legacy-local-storage-order"
  const sequenceKey = `elef.draft-operation.${encodeURIComponent(key)}`
  const databaseRecords = new Map([[key, {
    key,
    snapshot: "# Earlier draft",
    values: ["# Earlier draft"],
    updatedAt: 100,
    requestUpdatedAt: 100,
    requestContextId: "previous-page",
    operationOrder: { kind: "localStorage", sequence: 4 }
  }]])
  const database = indexedDbFor(databaseRecords)
  const localRecords = new Map([[sequenceKey, JSON.stringify({ sequence: 4 })]])
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      navigator: { locks: { request: (_name, callback) => Promise.resolve().then(callback) } },
      localStorage: localStorageFor(localRecords)
    }
  })
  const source = { name: "document[source]", value: "# Edit after upgrade" }
  const controller = new autosave.default()
  Object.assign(controller, {
    localDraftKey: key,
    database: Promise.resolve(database),
    fieldTargets: [source],
    snapshot: () => source.value
  })

  try {
    assert.equal(await controller.persistLocalDraft(), true)
    assert.equal(databaseRecords.get(key).snapshot, source.value)
    assertDraftOperationOrder(databaseRecords.get(key).operationOrder, "localStorage", 5)
    assert.equal(typeof databaseRecords.get(key).operationOrder.generation, "string")
    assert.equal(JSON.parse(localRecords.get(sequenceKey)).sequence, 5)
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("successful Create cleanup falls back to request versions after its new-work fence expires", async () => {
  const startedAt = Date.now()
  let now = startedAt
  const originalDateNow = Date.now
  Date.now = () => now
  const key = "document:new:/documents/new:expired-submit-fence"
  const storageKey = "elef.draft." + key
  const sequenceKey = "elef.draft-operation." + encodeURIComponent(key)
  const databaseSequenceKey = "__elef_draft_sequence__:" + encodeURIComponent(key)
  const oldOrder = {
    kind: "localStorage",
    generation: "expired-submit-generation",
    sequence: 3,
    reservedAt: startedAt
  }
  const oldTimestamp = startedAt - 8 * 24 * 60 * 60 * 1000
  const tombstone = {
    key,
    deleted: true,
    scope: "all",
    updatedAt: oldTimestamp,
    deletedAt: oldTimestamp,
    operationFence: oldOrder
  }
  const localRecords = new Map([
    [storageKey, JSON.stringify(tombstone)],
    [sequenceKey, JSON.stringify({ generation: oldOrder.generation, sequence: oldOrder.sequence, updatedAt: startedAt })]
  ])
  const databaseRecords = new Map([
    [key, tombstone],
    [databaseSequenceKey, { key: databaseSequenceKey, sequence: oldOrder.sequence, updatedAt: startedAt }]
  ])
  const database = indexedDbFor(databaseRecords)
  const listeners = new Map()
  const form = {
    addEventListener(name, handler) { listeners.set(name, handler) },
    removeEventListener(name, handler) {
      if (listeners.get(name) === handler) listeners.delete(name)
    }
  }
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      Turbo: {},
      navigator: { locks: { request: (_name, callback) => Promise.resolve().then(callback) } },
      localStorage: localStorageFor(localRecords),
      indexedDB: {}
    }
  })
  const controller = new autosave.default()
  const source = { name: "document[source]", value: "# Submitted" }
  Object.assign(controller, {
    element: form,
    localDraftKey: key,
    database: Promise.resolve(database),
    fieldTargets: [source],
    snapshot: () => source.value
  })
  const reserveDraftOperationOrder = controller.reserveDraftOperationOrder.bind(controller)
  let firstReservation = true
  controller.reserveDraftOperationOrder = (...args) => {
    if (firstReservation) {
      firstReservation = false
      return Promise.resolve(oldOrder)
    }
    return reserveDraftOperationOrder(...args)
  }

  try {
    controller.clearDraftAfterSuccessfulSubmit()
    const pendingSubmitEnd = controller.pendingSubmitEnd
    const formSubmission = {}
    listeners.get("turbo:submit-start")({ detail: { formSubmission } })

    now = startedAt + 8 * 24 * 60 * 60 * 1000
    await controller.pruneLocalDraftMetadata(true)
    assert.equal(localRecords.has(storageKey), false)
    assert.equal(localRecords.has(sequenceKey), false)
    assert.equal(databaseRecords.has(key), false)
    assert.equal(databaseRecords.has(databaseSequenceKey), false)

    source.value = "# Post-submit edit"
    assert.equal(await controller.writeDraftInOrder({
      key,
      snapshot: source.value,
      values: [source.value],
      updatedAt: now,
      requestUpdatedAt: now
    }, Promise.resolve(database)), true)
    assert.notEqual(JSON.parse(localRecords.get(sequenceKey)).generation, oldOrder.generation)

    listeners.get("turbo:submit-end")({ detail: { success: true, formSubmission } })
    await pendingSubmitEnd

    assert.equal((await controller.readDraft(key, Promise.resolve(database))).snapshot, "# Post-submit edit",
      "an expired fence cannot classify a new generation as pre-submit")
  } finally {
    Date.now = originalDateNow
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("an expired successful-submit fence preserves an exact draft at the request cutoff", async () => {
  const now = Date.now()
  const key = "document:new:/documents/new:ambiguous-submit-fence"
  const generation = "current-generation"
  const sequenceKey = "elef.draft-operation." + encodeURIComponent(key)
  const currentOrder = { kind: "localStorage", generation, sequence: 1, reservedAt: now }
  const databaseRecords = new Map([[
    key,
    {
      key,
      snapshot: "# Submitted",
      values: ["# Submitted"],
      updatedAt: 2000,
      requestUpdatedAt: 500,
      operationOrder: currentOrder
    }
  ]])
  const database = indexedDbFor(databaseRecords)
  const localRecords = new Map([[sequenceKey, JSON.stringify({ generation, sequence: 1, updatedAt: now })]])
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      navigator: { locks: { request: (_name, callback) => Promise.resolve().then(callback) } },
      localStorage: localStorageFor(localRecords),
      indexedDB: {}
    }
  })
  const controller = new autosave.default()
  const expiredFence = {
    kind: "localStorage",
    generation: "expired-generation",
    sequence: 4,
    reservedAt: now - 8 * 24 * 60 * 60 * 1000
  }

  try {
    assert.equal(await controller.deleteDraft(key, Promise.resolve(database), () => true, {
      snapshot: "# Submitted",
      successfulSubmit: true,
      updatedAt: 500,
      storageUpdatedAt: 2000,
      databaseStorageUpdatedAt: 2000,
      localStorageUpdatedAt: 2000,
      operationFence: Promise.resolve(expiredFence)
    }), true)

    assert.equal(databaseRecords.get(key).deleted, undefined,
      "an equal request timestamp is ambiguous after the submit sequence expired")
    assert.equal((await controller.readDraft(key, Promise.resolve(database))).snapshot, "# Submitted")
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("a later fractional request wins after an equal-time write gets a storage version", async () => {
  const key = "document:42:fractional-request"
  const storageKey = `elef.draft.${key}`
  const firstWrite = {
    key, snapshot: "# First request", values: ["# First request"], updatedAt: 1000,
    requestUpdatedAt: 1000
  }
  const localRecords = new Map([[storageKey, JSON.stringify({ ...firstWrite, updatedAt: 1001 })]])
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      navigator: { locks: { request: (_name, callback) => Promise.resolve().then(callback) } },
      localStorage: {
        getItem: storageKey => localRecords.get(storageKey) || null,
        removeItem: storageKey => localRecords.delete(storageKey),
        setItem: (storageKey, value) => localRecords.set(storageKey, value)
      }
    }
  })
  const controller = new autosave.default()
  Object.assign(controller, { localDraftKey: key, lastDraftRequestAt: 1000.5 })

  try {
    assert.equal(await controller.writeDraftInOrder({
      key, snapshot: "# Later fractional request", values: ["# Later fractional request"], updatedAt: 1000.5
    }, Promise.resolve(null)), true)
    const committed = JSON.parse(localRecords.get(storageKey))
    assert.equal(committed.snapshot, "# Later fractional request")
    assert.equal(committed.requestUpdatedAt, 1000.5, "the persisted request time stays separate from its storage version")
    assert.ok(committed.updatedAt > 1001, "the storage version remains monotonic")
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("same-key draft writes from separate contexts serialize before commit", async () => {
  const secondAutosave = await loadAutosaveModule()
  const key = "document:42:identity"
  let databaseRecord = null
  let releaseFirstRead
  let markFirstReadStarted
  const firstReadStarted = new Promise(resolve => { markFirstReadStarted = resolve })
  const firstReadGate = new Promise(resolve => { releaseFirstRead = resolve })
  let readCount = 0
  let lockQueue = Promise.resolve()
  const locks = {
    request(_name, callback) {
      const current = lockQueue.then(callback)
      lockQueue = current.then(() => undefined, () => undefined)
      return current
    }
  }
  const localRecords = new Map()
  const storageKey = `elef.draft.${key}`
  const database = {
    transaction(_storeName, mode) {
      const transaction = {}
      let wrote = false
      const store = {
        get() {
          const request = {}
          const completeRead = () => {
            request.result = databaseRecord
            request.onsuccess()
            if (mode === "readwrite" && !wrote) queueMicrotask(() => transaction.oncomplete?.())
          }
          if (mode === "readonly" && ++readCount === 1) {
            markFirstReadStarted()
            firstReadGate.then(completeRead)
          } else {
            queueMicrotask(completeRead)
          }
          return request
        },
        put(record) {
          wrote = true
          databaseRecord = record
          queueMicrotask(() => transaction.oncomplete?.())
        }
      }
      transaction.objectStore = () => store
      return transaction
    }
  }
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      navigator: { locks },
      localStorage: {
        getItem: storageKey => localRecords.get(storageKey) || null,
        removeItem: storageKey => localRecords.delete(storageKey),
        setItem: (storageKey, value) => localRecords.set(storageKey, value)
      }
    }
  })
  const firstController = new autosave.default()
  const secondController = new secondAutosave.default()
  Object.assign(firstController, {
    flow: {}, fieldTargets: [{ value: "# Earlier request" }], localDraftKey: key,
    database: Promise.resolve(database), lastDraftUpdatedAt: 100
  })
  Object.assign(secondController, {
    flow: {}, fieldTargets: [{ value: "# Later request" }], localDraftKey: key,
    database: Promise.resolve(database), lastDraftUpdatedAt: 100
  })

  try {
    const firstWrite = firstController.persistLocalDraft()
    await firstReadStarted
    const secondWrite = secondController.persistLocalDraft()
    releaseFirstRead()

    assert.equal(await firstWrite, true)
    const firstTimestamp = databaseRecord.updatedAt
    const firstOperationOrder = databaseRecord.operationOrder
    assert.equal(await secondWrite, true)
    assert.equal(databaseRecord.snapshot, "# Later request")
    assert.ok(databaseRecord.updatedAt > firstTimestamp)

    const delayedStaleWrite = await firstController.writeDraft({
      key,
      snapshot: "# Delayed stale request",
      values: ["# Delayed stale request"],
      updatedAt: firstTimestamp,
      operationOrder: firstOperationOrder
    }, Promise.resolve(database))
    assert.equal(delayedStaleWrite, false, "a skipped request reports that its different snapshot is not recoverable")
    assert.equal(databaseRecord.snapshot, "# Later request", "a delayed request older than the committed tab write cannot overwrite it")
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("blocked session storage gives each tab a distinct reload-stable new-work token", async () => {
  const secondAutosave = await loadAutosaveModule()
  const reloadedAutosave = await loadAutosaveModule()
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const blockedSessionStorage = {
    getItem() { throw new Error("storage disabled") }
  }
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      name: "",
      sessionStorage: blockedSessionStorage
    }
  })

  try {
    const firstToken = new autosave.default().newWorkDraftToken()
    const firstTabName = window.name
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { name: "", sessionStorage: blockedSessionStorage }
    })
    const secondToken = new secondAutosave.default().newWorkDraftToken()
    assert.notEqual(firstToken, secondToken)
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { name: firstTabName, sessionStorage: blockedSessionStorage }
    })
    assert.equal(new reloadedAutosave.default().newWorkDraftToken(), firstToken)
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("draft timestamps stay ordered across controller instances for the same key", () => {
  const previousNow = Date.now
  const previousPerformance = Object.getOwnPropertyDescriptor(globalThis, "performance")
  Date.now = () => 100
  Object.defineProperty(globalThis, "performance", {
    configurable: true,
    value: { timeOrigin: 100, now: () => 0 }
  })
  const key = "document:new:/documents/new:controller-ordering-test"
  const firstController = new autosave.default()
  const reconnectedController = new autosave.default()
  Object.assign(firstController, { localDraftKey: key, lastDraftUpdatedAt: 100 })
  Object.assign(reconnectedController, { localDraftKey: key, lastDraftUpdatedAt: 100 })

  try {
    const firstWrite = firstController.nextDraftRequestUpdatedAt()
    const reconnectedWrite = reconnectedController.nextDraftRequestUpdatedAt()
    assert.ok(reconnectedWrite > firstWrite)
  } finally {
    Date.now = previousNow
    if (previousPerformance) Object.defineProperty(globalThis, "performance", previousPerformance)
    else delete globalThis.performance
  }
})

test("fallback draft locks serialize writes across module contexts", async () => {
  const secondAutosave = await loadAutosaveModule()
  const localRecords = new Map()
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        get length() { return localRecords.size },
        key: index => [...localRecords.keys()][index] ?? null,
        getItem: key => localRecords.get(key) || null,
        setItem: (key, value) => localRecords.set(key, value),
        removeItem: key => localRecords.delete(key)
      }
    }
  })
  const first = new autosave.default()
  const second = new secondAutosave.default()
  const releaseFirst = deferred()
  const firstEntered = deferred()
  const order = []

  try {
    const firstWrite = first.withDraftWriteLock("cross-context", async () => {
      order.push("first-start")
      firstEntered.resolve()
      await releaseFirst.promise
      order.push("first-end")
    })
    await firstEntered.promise
    const secondWrite = second.withDraftWriteLock("cross-context", async () => {
      order.push("second-start")
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.deepEqual(order, ["first-start"], "the second module waits while the first owns the localStorage lock")

    releaseFirst.resolve()
    await Promise.all([firstWrite, secondWrite])
    assert.deepEqual(order, ["first-start", "first-end", "second-start"])
    const releasedEntries = [...localRecords.entries()]
      .filter(([key]) => key.startsWith("elef.draft-write-lock."))
      .map(([, value]) => JSON.parse(value))
    assert.equal(releasedEntries.length, 1, "the next lock check prunes the earlier expired slot")
    assert.ok(releasedEntries.every(entry => entry.ticket > 0 && entry.expiresAt <= Date.now()))
  } finally {
    releaseFirst.resolve()
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("fallback draft tickets serialize simultaneous lock selection", async () => {
  const secondAutosave = await loadAutosaveModule()
  const second = new secondAutosave.default()
  const localRecords = new Map()
  const releaseSecond = deferred()
  const secondEntered = deferred()
  const order = []
  let secondLock
  let injected = false
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        get length() { return localRecords.size },
        key: index => [...localRecords.keys()][index] ?? null,
        getItem: key => localRecords.get(key) || null,
        setItem(key, value) {
          localRecords.set(key, value)
          const entry = JSON.parse(value)
          if (!injected && key.startsWith("elef.draft-write-lock.") && entry.choosing) {
            injected = true
            secondLock = second.withFallbackStorageLock("simultaneous-selection", async () => {
              order.push("second-start")
              secondEntered.resolve()
              await releaseSecond.promise
              order.push("second-end")
            })
          }
        },
        removeItem: key => localRecords.delete(key)
      }
    }
  })
  const first = new autosave.default()

  try {
    const firstLock = first.withFallbackStorageLock("simultaneous-selection", async () => {
      order.push("first-start")
    })
    await secondEntered.promise
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.deepEqual(order, ["second-start"], "the first ticket waits while the simultaneous chooser owns the earlier ticket")

    releaseSecond.resolve()
    await Promise.all([firstLock, secondLock])
    assert.deepEqual(order, ["second-start", "second-end", "first-start"])
    const releasedEntries = [...localRecords.entries()]
      .filter(([key]) => key.startsWith("elef.draft-write-lock."))
      .map(([, value]) => JSON.parse(value))
    assert.equal(releasedEntries.length, 1, "the released slot is pruned while the waiting context keeps its slot")
    assert.ok(releasedEntries.every(entry => entry.ticket > 0 && entry.expiresAt <= Date.now()))
  } finally {
    releaseSecond.resolve()
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("metadata pruning expires new-work tombstones and counters across both stores", async () => {
  const now = Date.now()
  const expiredKey = "document:new:/documents/new:expired-metadata"
  const databaseOnlyExpiredKey = "document:new:/documents/new:database-only-expired-metadata"
  const databaseReservedKey = "document:new:/documents/new:database-reserved-before-prune"
  const recentDatabaseFenceKey = "document:new:/documents/new:recent-database-fence"
  const retainedKey = "document:42:retained-tombstone"
  const recentKey = "document:new:/documents/new:recent-metadata"
  const legacyExpiredKey = "document:new:/documents/new:legacy-expired-metadata"
  const expiredStorageKey = `elef.draft.${expiredKey}`
  const recentStorageKey = `elef.draft.${recentKey}`
  const expiredSequenceKey = `elef.draft-operation.${encodeURIComponent(expiredKey)}`
  const databaseOnlySequenceKey = `elef.draft-operation.${encodeURIComponent(databaseOnlyExpiredKey)}`
  const legacyExpiredSequenceKey = `elef.draft-operation.${encodeURIComponent(legacyExpiredKey)}`
  const databaseSequenceKey = key => `__elef_draft_sequence__:${encodeURIComponent(key)}`
  const expiredLockKey = "elef.draft-write-lock.expired-context"
  const activeLockKey = "elef.draft-write-lock.active-context"
  const records = new Map([
    [expiredStorageKey, JSON.stringify({
      key: expiredKey,
      deleted: true,
      updatedAt: now - 7 * 24 * 60 * 60 * 1000,
      deletedAt: now - 7 * 24 * 60 * 60 * 1000 - 1,
      operationFence: { kind: "localStorage", generation: "expired-generation", sequence: 4 }
    })],
    [expiredSequenceKey, JSON.stringify({
      generation: "expired-generation",
      sequence: 4,
      updatedAt: now - 7 * 24 * 60 * 60 * 1000 - 1
    })],
    [databaseOnlySequenceKey, JSON.stringify({
      generation: "database-only-generation",
      sequence: 5,
      updatedAt: now - 7 * 24 * 60 * 60 * 1000 - 1
    })],
    [`elef.draft.${legacyExpiredKey}`, JSON.stringify({
      key: legacyExpiredKey,
      deleted: true,
      updatedAt: now - 7 * 24 * 60 * 60 * 1000 - 1,
      operationFence: { kind: "localStorage", generation: "legacy-expired-generation", sequence: 2 }
    })],
    [legacyExpiredSequenceKey, JSON.stringify({ generation: "legacy-expired-generation", sequence: 2 })],
    [`elef.draft.${recentDatabaseFenceKey}`, JSON.stringify({
      key: recentDatabaseFenceKey,
      deleted: true,
      updatedAt: now - 7 * 24 * 60 * 60 * 1000 - 1,
      deletedAt: now - 7 * 24 * 60 * 60 * 1000 - 1,
      operationFence: { kind: "localStorage", generation: "recent-db-generation", sequence: 3 }
    })],
    [`elef.draft-operation.${encodeURIComponent(recentDatabaseFenceKey)}`, JSON.stringify({
      generation: "recent-db-generation",
      sequence: 3
    })],
    [recentStorageKey, JSON.stringify({ key: recentKey, deleted: true, deletedAt: now })],
    [`elef.draft.${retainedKey}`, JSON.stringify({ key: retainedKey, deleted: true, deletedAt: now - 8 * 24 * 60 * 60 * 1000 })],
    [`elef.draft-operation.${encodeURIComponent(retainedKey)}`, JSON.stringify({ generation: "persisted-generation", sequence: 7 })],
    [expiredLockKey, JSON.stringify({ token: "old", writerId: "old", ticket: 1, expiresAt: now - 1 })],
    [activeLockKey, JSON.stringify({ token: "active", writerId: "active", ticket: 2, expiresAt: now + 30_000 })]
  ])
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const databaseRecords = new Map([
    [expiredKey, {
      key: expiredKey,
      deleted: true,
      updatedAt: now - 7 * 24 * 60 * 60 * 1000 - 1,
      deletedAt: now - 7 * 24 * 60 * 60 * 1000 - 1,
      operationFence: { kind: "localStorage", generation: "expired-generation", sequence: 4 }
    }],
    [databaseSequenceKey(expiredKey), {
      key: databaseSequenceKey(expiredKey),
      sequence: 4,
      updatedAt: now - 7 * 24 * 60 * 60 * 1000 - 1
    }],
    [databaseOnlyExpiredKey, {
      key: databaseOnlyExpiredKey,
      deleted: true,
      updatedAt: now - 7 * 24 * 60 * 60 * 1000 - 1,
      deletedAt: now - 7 * 24 * 60 * 60 * 1000 - 1,
      operationFence: { kind: "indexedDB", sequence: 5 }
    }],
    [databaseSequenceKey(databaseOnlyExpiredKey), {
      key: databaseSequenceKey(databaseOnlyExpiredKey),
      sequence: 5,
      updatedAt: now - 7 * 24 * 60 * 60 * 1000 - 1
    }],
    [databaseReservedKey, {
      key: databaseReservedKey,
      deleted: true,
      updatedAt: now - 7 * 24 * 60 * 60 * 1000 - 1,
      deletedAt: now - 7 * 24 * 60 * 60 * 1000 - 1
    }],
    [databaseSequenceKey(databaseReservedKey), {
      key: databaseSequenceKey(databaseReservedKey),
      sequence: 8,
      updatedAt: now
    }],
    [recentDatabaseFenceKey, {
      key: recentDatabaseFenceKey,
      deleted: true,
      updatedAt: now,
      deletedAt: now,
      operationFence: { kind: "localStorage", generation: "recent-db-generation", sequence: 3 }
    }],
    [databaseSequenceKey(recentDatabaseFenceKey), { key: databaseSequenceKey(recentDatabaseFenceKey), sequence: 3 }],
    [retainedKey, {
      key: retainedKey,
      deleted: true,
      updatedAt: now - 8 * 24 * 60 * 60 * 1000,
      deletedAt: now - 8 * 24 * 60 * 60 * 1000
    }],
    [databaseSequenceKey(retainedKey), { key: databaseSequenceKey(retainedKey), sequence: 7 }]
  ])
  const database = indexedDbFor(databaseRecords)
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { localStorage: localStorageFor(records), indexedDB: {} }
  })
  const controller = new autosave.default()
  controller.database = Promise.resolve(database)

  try {
    await controller.pruneLocalDraftMetadata(true)

    assert.equal(records.has(expiredStorageKey), false)
    assert.equal(records.has(expiredSequenceKey), false)
    assert.equal(databaseRecords.has(expiredKey), false, "the expired IndexedDB fence is removed with its localStorage copy")
    assert.equal(databaseRecords.has(databaseSequenceKey(expiredKey)), false)
    assert.equal(databaseRecords.has(databaseOnlyExpiredKey), false, "expired IndexedDB-only fences are also removed")
    assert.equal(databaseRecords.has(databaseSequenceKey(databaseOnlyExpiredKey)), false)
    assert.equal(databaseRecords.get(databaseReservedKey).deleted, true,
      "the tombstone stays paired with its recently reserved IndexedDB order")
    assert.equal(databaseRecords.get(databaseSequenceKey(databaseReservedKey)).sequence, 8,
      "a recently reserved IndexedDB order remains with its tombstone")
    const laterDatabaseOrder = await controller.nextIndexedDbDraftOperationOrder(databaseReservedKey, database)
    assert.equal(laterDatabaseOrder.sequence, 9)
    assert.equal(records.has(databaseOnlySequenceKey), false)
    assert.equal(records.has(`elef.draft.${legacyExpiredKey}`), true,
      "legacy counters keep their tombstone for one recovery lifetime")
    assert.equal(records.has(legacyExpiredSequenceKey), true, "legacy sequence counters get one recovery lifetime before pruning")
    assert.ok(JSON.parse(records.get(legacyExpiredSequenceKey)).updatedAt >= now)
    assert.equal(records.has(`elef.draft.${recentDatabaseFenceKey}`), true, "a newer IndexedDB fence keeps local ordering metadata")
    assert.equal(records.has(`elef.draft-operation.${encodeURIComponent(recentDatabaseFenceKey)}`), true)
    assert.equal(databaseRecords.has(recentDatabaseFenceKey), true)
    assert.equal(records.has(expiredLockKey), false)
    assert.equal(records.has(recentStorageKey), true)
    assert.equal(records.has(`elef.draft.${retainedKey}`), true, "persisted-work tombstones remain as deletion fences")
    assert.equal(records.has(`elef.draft-operation.${encodeURIComponent(retainedKey)}`), true, "persisted-work sequence counters remain with their tombstones")
    assert.equal(databaseRecords.has(retainedKey), true, "persisted-work IndexedDB tombstones remain as deletion fences")
    assert.equal(databaseRecords.has(databaseSequenceKey(retainedKey)), true)
    assert.equal(records.has(activeLockKey), true, "active lock leases are retained")

    const restartedOrder = controller.nextLocalStorageDraftOperationOrder(expiredKey)
    assert.notEqual(restartedOrder.generation, "expired-generation")
    assert.equal(restartedOrder.sequence, 1)
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("metadata pruning retains a recently reserved order until its delayed write commits", async () => {
  const now = Date.now()
  const key = "document:new:/documents/new:reserved-before-prune"
  const storageKey = `elef.draft.${key}`
  const sequenceKey = `elef.draft-operation.${encodeURIComponent(key)}`
  const records = new Map([
    [storageKey, JSON.stringify({
      key,
      deleted: true,
      updatedAt: now - 7 * 24 * 60 * 60 * 1000 - 1,
      deletedAt: now - 7 * 24 * 60 * 60 * 1000 - 1
    })]
  ])
  const databaseRecords = new Map()
  const database = indexedDbFor(databaseRecords)
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { localStorage: localStorageFor(records), indexedDB: {} }
  })
  const controller = new autosave.default()
  controller.database = Promise.resolve(database)
  const reservedOrder = controller.nextLocalStorageDraftOperationOrder(key)
  controller.reserveDraftOperationOrder = async () => reservedOrder

  try {
    await controller.pruneLocalDraftMetadata(true)

    assert.equal(JSON.parse(records.get(storageKey)).deleted, true,
      "the expired tombstone stays paired with the reserved order")
    const retainedSequence = JSON.parse(records.get(sequenceKey))
    assert.equal(retainedSequence.generation, reservedOrder.generation)
    assert.equal(retainedSequence.sequence, reservedOrder.sequence)

    const pendingWrite = controller.writeDraftInOrder({
      key,
      snapshot: "# Delayed but already ordered",
      values: ["# Delayed but already ordered"],
      updatedAt: now,
      requestUpdatedAt: now,
      requestContextId: "reserved-before-prune"
    }, Promise.resolve(database))
    assert.equal(await pendingWrite, true)
    const laterOrder = controller.nextLocalStorageDraftOperationOrder(key)
    assert.equal(laterOrder.generation, reservedOrder.generation)
    assert.equal(laterOrder.sequence, reservedOrder.sequence + 1)
    assert.equal(databaseRecords.get(key).snapshot, "# Delayed but already ordered")
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("an expired new-work order cannot commit after its counters are pruned", async () => {
  const now = Date.now()
  const key = "document:new:/documents/new:expired-reservation"
  const storageKey = `elef.draft.${key}`
  const sequenceKey = `elef.draft-operation.${encodeURIComponent(key)}`
  const records = new Map([
    [storageKey, JSON.stringify({
      key,
      deleted: true,
      updatedAt: now - 8 * 24 * 60 * 60 * 1000,
      deletedAt: now - 8 * 24 * 60 * 60 * 1000
    })],
    [sequenceKey, JSON.stringify({
      generation: "expired-reservation",
      sequence: 9,
      updatedAt: now - 8 * 24 * 60 * 60 * 1000
    })]
  ])
  const databaseRecords = new Map()
  const database = indexedDbFor(databaseRecords)
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { localStorage: localStorageFor(records), indexedDB: {} }
  })
  const controller = new autosave.default()
  controller.database = Promise.resolve(database)
  const oldOrder = {
    kind: "localStorage",
    generation: "expired-reservation",
    sequence: 10,
    reservedAt: now - 8 * 24 * 60 * 60 * 1000
  }
  controller.reserveDraftOperationOrder = async () => oldOrder

  try {
    await controller.pruneLocalDraftMetadata(true)
    assert.equal(records.has(storageKey), false)
    assert.equal(records.has(sequenceKey), false)

    const saved = await controller.writeDraftInOrder({
      key,
      snapshot: "# Stale delayed write",
      values: ["# Stale delayed write"],
      updatedAt: now,
      requestUpdatedAt: now
    }, Promise.resolve(database)).catch(() => false)
    assert.equal(saved, false)
    assert.equal(databaseRecords.has(key), false)
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("metadata pruning waits for an in-flight localStorage order reservation", async () => {
  const now = Date.now()
  const key = "document:new:/documents/new:reservation-lock-race"
  const storageKey = `elef.draft.${key}`
  const sequenceKey = `elef.draft-operation.${encodeURIComponent(key)}`
  const records = new Map([
    [storageKey, JSON.stringify({
      key,
      deleted: true,
      updatedAt: now - 7 * 24 * 60 * 60 * 1000 - 1,
      deletedAt: now - 7 * 24 * 60 * 60 * 1000 - 1
    })]
  ])
  const database = indexedDbFor(new Map())
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { localStorage: localStorageFor(records), indexedDB: {} }
  })
  const controller = new autosave.default()
  controller.database = Promise.resolve(database)
  const nextLocalOrder = controller.nextLocalStorageDraftOperationOrder.bind(controller)
  const orderReservationEntered = deferred()
  const releaseOrderReservation = deferred()
  const pruneReachedReservationLock = deferred()
  const withReservationLock = controller.withDraftOperationReservationLock.bind(controller)
  let reservationLockCalls = 0
  controller.nextLocalStorageDraftOperationOrder = async (...args) => {
    orderReservationEntered.resolve()
    await releaseOrderReservation.promise
    return nextLocalOrder(...args)
  }
  controller.withDraftOperationReservationLock = (...args) => {
    reservationLockCalls += 1
    if (reservationLockCalls === 2) pruneReachedReservationLock.resolve()
    return withReservationLock(...args)
  }

  try {
    const pendingOrder = controller.reserveFallbackDraftOperationOrder(key, Promise.resolve(database))
    await orderReservationEntered.promise
    const pruning = controller.pruneLocalDraftMetadata(true)
    await pruneReachedReservationLock.promise
    assert.equal(records.has(storageKey), true, "pruning waits while another reservation owns the ordering lock")

    releaseOrderReservation.resolve()
    const reservedOrder = await pendingOrder
    await pruning
    assert.equal(JSON.parse(records.get(storageKey)).deleted, true,
      "the tombstone remains until the reserved order finishes and idles out")
    const retainedSequence = JSON.parse(records.get(sequenceKey))
    assert.equal(retainedSequence.generation, reservedOrder.generation)
    assert.equal(retainedSequence.sequence, reservedOrder.sequence)

    controller.reserveDraftOperationOrder = async () => reservedOrder
    assert.equal(await controller.writeDraftInOrder({
      key,
      snapshot: "# Reserved before pruning",
      values: ["# Reserved before pruning"],
      updatedAt: now,
      requestUpdatedAt: now,
      requestContextId: "reservation-lock-race"
    }, Promise.resolve(database)), true)
    assert.equal(JSON.parse(records.get(storageKey)).scope, "fallback",
      "the committed database write retires its local tombstone as fallback metadata")
    const laterOrder = nextLocalOrder(key)
    assert.equal(laterOrder.generation, reservedOrder.generation)
    assert.equal(laterOrder.sequence, reservedOrder.sequence + 1)
  } finally {
    releaseOrderReservation.resolve()
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("metadata pruning keeps both records when IndexedDB cannot be checked", async () => {
  const now = Date.now()
  const key = "document:new:/documents/new:unavailable-metadata-prune"
  const storageKey = `elef.draft.${key}`
  const sequenceKey = `elef.draft-operation.${encodeURIComponent(key)}`
  const records = new Map([
    [storageKey, JSON.stringify({
      key,
      deleted: true,
      updatedAt: now - 7 * 24 * 60 * 60 * 1000 - 1,
      deletedAt: now - 7 * 24 * 60 * 60 * 1000 - 1
    })],
    [sequenceKey, JSON.stringify({
      generation: "unavailable-prune",
      sequence: 4,
      updatedAt: now - 8 * 24 * 60 * 60 * 1000
    })]
  ])
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: localStorageFor(records),
      indexedDB: {},
      navigator: {}
    }
  })
  const controller = new autosave.default()
  controller.database = Promise.resolve({ transaction() { throw new Error("IndexedDB unavailable") } })

  try {
    assert.equal(await controller.pruneLocalDraftMetadata(true), false)
    assert.equal(records.has(storageKey), true)
    assert.equal(records.has(sequenceKey), true)
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("IndexedDB-only pruning does not reserve a sequence for its own mutation lock", async () => {
  const now = Date.now()
  const key = "document:new:/documents/new:indexeddb-only-prune"
  const sequenceKey = `__elef_draft_sequence__:${encodeURIComponent(key)}`
  const databaseRecords = new Map([
    [key, {
      key,
      deleted: true,
      updatedAt: now - 8 * 24 * 60 * 60 * 1000,
      deletedAt: now - 8 * 24 * 60 * 60 * 1000
    }],
    [sequenceKey, {
      key: sequenceKey,
      sequence: 6,
      updatedAt: now - 8 * 24 * 60 * 60 * 1000
    }]
  ])
  const database = indexedDbFor(databaseRecords)
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      indexedDB: {},
      navigator: {},
      localStorage: {
        length: 0,
        key: () => null,
        getItem: () => null,
        setItem() {
          const error = new Error("localStorage quota exceeded")
          error.name = "QuotaExceededError"
          throw error
        },
        removeItem() {}
      }
    }
  })
  const controller = new autosave.default()
  controller.database = Promise.resolve(database)

  try {
    assert.equal(await controller.pruneLocalDraftMetadata(true), true)
    assert.equal(databaseRecords.has(key), false)
    assert.equal(databaseRecords.has(sequenceKey), false)
    assert.equal((await controller.nextIndexedDbDraftOperationOrder(key, database)).sequence, 1)
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("fallback draft locking fails closed when exclusive storage cannot be claimed", async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        length: 0,
        key: () => null,
        getItem: () => null,
        setItem() { throw new Error("storage denied") },
        removeItem() {}
      }
    }
  })
  const controller = new autosave.default()
  let entered = false

  try {
    await assert.rejects(controller.withFallbackStorageLock("unavailable", async () => {
      entered = true
    }), /Could not claim the browser draft lock/)
    assert.equal(entered, false, "storage mutation does not proceed without an exclusive claim")
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("IndexedDB fallback serializes a delayed write with cleanup when localStorage is unavailable", async () => {
  const secondAutosave = await loadAutosaveModule()
  const key = "document:42:indexeddb-lock-fallback"
  const databaseRecords = new Map()
  const readStarted = deferred()
  const releaseRead = deferred()
  let delayedRead = false
  const database = indexedDbFor(databaseRecords, async (requestedKey, mode) => {
    if (!delayedRead && mode === "readonly" && requestedKey === key) {
      delayedRead = true
      readStarted.resolve()
      await releaseRead.promise
    }
  })
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {}
  })
  const writer = new autosave.default()
  const cleaner = new secondAutosave.default()
  Object.assign(writer, {
    localDraftKey: key,
    database: Promise.resolve(database),
    fieldTargets: [{ value: "# Delayed recovery write" }],
    lastDraftRequestAt: 100
  })

  try {
    const pendingWrite = writer.persistLocalDraft()
    await readStarted.promise
    let cleanupFinished = false
    const cleanup = cleaner.deleteDraft(key, Promise.resolve(database)).then(result => {
      cleanupFinished = true
      return result
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(cleanupFinished, false, "another context waits while the IndexedDB lock owner is reading")

    releaseRead.resolve()
    assert.equal(await pendingWrite, true)
    assert.equal(await cleanup, true)
    const retiredRecord = databaseRecords.get(key)
    assert.equal(retiredRecord.deleted, true, "cleanup runs after the delayed write and retires its payload")
    assert.equal(retiredRecord.snapshot, undefined)
    assert.equal(await cleaner.readDraft(key, Promise.resolve(database)), null)
  } finally {
    releaseRead.resolve()
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("a full localStorage lock slot falls back to IndexedDB without writing localStorage", async () => {
  const key = "document:42:quota-indexeddb-fallback"
  const databaseRecords = new Map()
  const database = indexedDbFor(databaseRecords)
  let localStorageLockClaims = 0
  let localStorageDraftWrites = 0
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        length: 0,
        key: () => null,
        getItem: () => null,
        setItem(storageKey) {
          if (storageKey.startsWith("elef.draft-write-lock.")) localStorageLockClaims += 1
          if (storageKey.startsWith("elef.draft.")) localStorageDraftWrites += 1
          const error = new Error("localStorage quota exceeded")
          error.name = "QuotaExceededError"
          throw error
        }
      }
    }
  })
  const controller = new autosave.default()
  Object.assign(controller, {
    localDraftKey: key,
    database: Promise.resolve(database),
    fieldTargets: [{ value: "# IndexedDB recovery remains available" }],
    lastDraftRequestAt: 100
  })

  try {
    assert.equal(await controller.persistLocalDraft(), true)
    assert.equal(databaseRecords.get(key).snapshot, "# IndexedDB recovery remains available")
    assert.equal(localStorageLockClaims, 2, "order reservation and mutation locking both fall back after quota")
    assert.equal(localStorageDraftWrites, 0, "draft content remains exclusively in IndexedDB")
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("cleanup fences a delayed pre-submit IndexedDB write that enters after it", async () => {
  const secondAutosave = await loadAutosaveModule()
  const key = "document:42:cleanup-before-delayed-write"
  const databaseRecords = new Map()
  const sequenceReserved = deferred()
  const releaseWriter = deferred()
  const database = indexedDbFor(databaseRecords)
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", { configurable: true, value: {} })
  const writer = new autosave.default()
  Object.assign(writer, {
    localDraftKey: key,
    database: Promise.resolve(database),
    fieldTargets: [{ value: "# Pre-submit delayed write" }],
    lastDraftRequestAt: 100
  })
  const reserveOperationOrder = writer.reserveDraftOperationOrder.bind(writer)
  const preSubmitOrder = await reserveOperationOrder(key, Promise.resolve(database))
  assertDraftOperationOrder(preSubmitOrder, "indexedDB", 1)
  writer.reserveDraftOperationOrder = async () => {
    sequenceReserved.resolve()
    await releaseWriter.promise
    return preSubmitOrder
  }
  const cleaner = new secondAutosave.default()

  try {
    const delayedWrite = writer.persistLocalDraft()
    await sequenceReserved.promise
    const operationFence = await cleaner.reserveDraftOperationOrder(key, Promise.resolve(database))
    assertDraftOperationOrder(operationFence, "indexedDB", 2)
    assert.equal(await cleaner.deleteDraft(key, Promise.resolve(database), () => true, {
      snapshot: "# Submitted",
      updatedAt: 100,
      storageUpdatedAt: 0,
      databaseStorageUpdatedAt: 0,
      localStorageUpdatedAt: 0,
      operationFence
    }), true)

    releaseWriter.resolve()
    assert.equal(await delayedWrite, false, "the earlier request cannot recreate a draft behind the cleanup fence")
    assert.equal(databaseRecords.get(key).deleted, true)
    assert.equal(await cleaner.readDraft(key, Promise.resolve(database)), null)

    writer.reserveDraftOperationOrder = reserveOperationOrder
    writer.fieldTargets = [{ value: "# Later edit after cleanup" }]
    assert.equal(await writer.persistLocalDraft(), true, "a later sequence resumes recovery after the conservative fence")
    assert.equal((await writer.readDraft(key, Promise.resolve(database))).snapshot, "# Later edit after cleanup")
  } finally {
    releaseWriter.resolve()
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("shared worker order fences a delayed write despite skewed performance clocks", async () => {
  const secondAutosave = await loadAutosaveModule()
  const key = "document:42:cleanup-before-delayed-database-open"
  const databaseRecords = new Map()
  const database = indexedDbFor(databaseRecords)
  const delayedDatabase = deferred()
  let elapsed = 100
  const sharedSequences = new Map()
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const previousPerformance = Object.getOwnPropertyDescriptor(globalThis, "performance")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      reserveDraftOperationOrder(key) {
        const sequence = (sharedSequences.get(key) || 0) + 1
        sharedSequences.set(key, sequence)
        return Promise.resolve({ kind: "sharedWorker", generation: "test-worker", workerEpoch: 1, sequence, reservedAt: Date.now() })
      }
    }
  })
  Object.defineProperty(globalThis, "performance", {
    configurable: true,
    value: { timeOrigin: 10_000_000, now: () => elapsed }
  })
  const writer = new autosave.default()
  Object.assign(writer, {
    localDraftKey: key,
    database: delayedDatabase.promise,
    fieldTargets: [{ value: "# Pre-submit write awaiting database open" }],
    lastDraftRequestAt: 100
  })
  const cleaner = new secondAutosave.default()
  Object.assign(cleaner, {
    localDraftKey: key,
    database: Promise.resolve(database),
    fieldTargets: [],
    lastDraftRequestAt: 100
  })

  try {
    const delayedWrite = writer.persistLocalDraft()
    Object.defineProperty(globalThis, "performance", {
      configurable: true,
      value: { timeOrigin: 1000, now: () => elapsed }
    })
    const cleanup = cleaner.clearDraftAfterSuccessfulSubmit()
    assert.equal(elapsed, 100, "writer and submit cleanup start within the same timer tick")
    assert.equal(await cleanup, true, "submit cleanup writes its tombstone while the older database open is pending")
    assert.equal(databaseRecords.get(key).deleted, true)

    elapsed = 300
    delayedDatabase.resolve(database)
    assert.equal(await delayedWrite, false, "the earlier shared sequence keeps the delayed write behind the fence")
    assert.equal(sharedSequences.get(key), 3, "the earlier write and submit fence are ordered before cleanup's lock operation")
    assert.equal(databaseRecords.get(key).deleted, true)
    assert.equal(await cleaner.readDraft(key, Promise.resolve(database)), null)
  } finally {
    delayedDatabase.resolve(database)
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
    if (previousPerformance) Object.defineProperty(globalThis, "performance", previousPerformance)
    else delete globalThis.performance
  }
})

test("an unsequenced delayed IndexedDB write is fenced when shared ordering is unavailable", async () => {
  const secondAutosave = await loadAutosaveModule()
  const key = "document:42:cleanup-before-delayed-open-without-worker"
  const databaseRecords = new Map()
  const database = indexedDbFor(databaseRecords)
  const delayedDatabase = deferred()
  let elapsed = 100
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const previousPerformance = Object.getOwnPropertyDescriptor(globalThis, "performance")
  Object.defineProperty(globalThis, "window", { configurable: true, value: {} })
  Object.defineProperty(globalThis, "performance", {
    configurable: true,
    value: { timeOrigin: 1000, now: () => elapsed }
  })
  const writer = new autosave.default()
  Object.assign(writer, {
    localDraftKey: key,
    database: delayedDatabase.promise,
    fieldTargets: [{ value: "# Older write awaiting database open" }],
    lastDraftRequestAt: 100
  })
  const cleaner = new secondAutosave.default()
  Object.assign(cleaner, {
    localDraftKey: key,
    database: Promise.resolve(database),
    fieldTargets: [],
    lastDraftRequestAt: 100
  })

  try {
    const delayedWrite = writer.persistLocalDraft()
    const cleanup = cleaner.clearDraftAfterSuccessfulSubmit()
    assert.equal(await cleanup, true)
    assert.equal(databaseRecords.get(key).deleted, true)

    elapsed = 300
    delayedDatabase.resolve(database)
    assert.equal(await delayedWrite, false, "an unprovable timer tie is treated as pre-submit")
    assert.equal(databaseRecords.get(key).deleted, true)
    assert.equal(await cleaner.readDraft(key, Promise.resolve(database)), null)
  } finally {
    delayedDatabase.resolve(database)
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
    if (previousPerformance) Object.defineProperty(globalThis, "performance", previousPerformance)
    else delete globalThis.performance
  }
})

test("an equal-time operation from a restarted SharedWorker is conservatively fenced", async () => {
  const secondAutosave = await loadAutosaveModule()
  const key = "document:42:cleanup-across-worker-restart"
  const databaseRecords = new Map([[key, {
    key,
    deleted: true,
    scope: "all",
    updatedAt: 200,
    operationFence: { kind: "sharedWorker", generation: "previous-worker", sequence: 2 }
  }]])
  const database = indexedDbFor(databaseRecords)
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const previousPerformance = Object.getOwnPropertyDescriptor(globalThis, "performance")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      reserveDraftOperationOrder() {
        return Promise.resolve({ kind: "sharedWorker", generation: "restarted-worker", workerEpoch: 2, sequence: 1, reservedAt: Date.now() })
      }
    }
  })
  Object.defineProperty(globalThis, "performance", {
    configurable: true,
    value: { timeOrigin: 1000, now: () => 100 }
  })
  const writer = new secondAutosave.default()
  Object.assign(writer, {
    localDraftKey: key,
    database: Promise.resolve(database),
    fieldTargets: [{ value: "# Delayed write from the old worker generation" }],
    lastDraftRequestAt: 200
  })

  try {
    assert.equal(await writer.persistLocalDraft(), false)
    assert.equal(databaseRecords.get(key).deleted, true)
    assert.equal(databaseRecords.get(key).operationFence.generation, "previous-worker")
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
    if (previousPerformance) Object.defineProperty(globalThis, "performance", previousPerformance)
    else delete globalThis.performance
  }
})

test("a restarted SharedWorker can update an existing live recovery draft", async () => {
  const key = "document:new:/documents/new:live-draft-after-worker-restart"
  const databaseRecords = new Map([[key, {
    key,
    snapshot: "# Earlier draft",
    values: ["# Earlier draft"],
    updatedAt: 100,
    requestUpdatedAt: 100,
    requestContextId: "previous-worker-context",
    operationOrder: { kind: "sharedWorker", generation: "previous-worker", sequence: 4 }
  }]])
  const database = indexedDbFor(databaseRecords)
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      navigator: { locks: { request: (_name, callback) => Promise.resolve().then(callback) } },
      reserveDraftOperationOrder: () => Promise.resolve({
        kind: "sharedWorker",
        generation: "restarted-worker",
        workerEpoch: 2,
        sequence: 1,
        reservedAt: Date.now()
      })
    }
  })
  const source = { name: "document[source]", value: "# New edit after reload" }
  const controller = new autosave.default()
  Object.assign(controller, {
    localDraftKey: key,
    database: Promise.resolve(database),
    fieldTargets: [source],
    snapshot: () => source.value,
    lastDraftRequestAt: 100
  })

  try {
    assert.equal(await controller.persistLocalDraft(), true)
    assert.equal(databaseRecords.get(key).snapshot, source.value)
    assert.equal(databaseRecords.get(key).operationOrder.generation, "restarted-worker")
    assert.equal(databaseRecords.get(key).operationOrder.workerEpoch, 2)

    controller.reserveDraftOperationOrder = async () => ({
      kind: "sharedWorker",
      generation: "previous-worker",
      sequence: 5
    })
    assert.equal(await controller.writeDraftInOrder({
      key,
      snapshot: "# Delayed write from the previous worker",
      values: ["# Delayed write from the previous worker"],
      updatedAt: 101,
      requestUpdatedAt: 101,
      requestContextId: "previous-worker-context"
    }, Promise.resolve(database)), false)
    assert.equal(databaseRecords.get(key).snapshot, source.value)
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("the shared draft order client returns worker-issued key sequences", async () => {
  let messageListener
  let posted
  const port = {
    addEventListener(type, listener) { if (type === "message") messageListener = listener },
    start() {},
    postMessage(message) { posted = message }
  }
  const worker = {
    port,
    addEventListener() {}
  }
  const reserve = operationOrderClient.createDraftOperationOrderClient(() => worker)

  const pendingOrder = reserve("document:42:shared-worker")
  assert.deepEqual(posted, { id: 1, key: "document:42:shared-worker" })
  const reservedAt = Date.now()
  messageListener({ data: { id: posted.id, order: { generation: "worker-1", workerEpoch: 1, sequence: 7, reservedAt } } })

  assert.deepEqual(await pendingOrder, {
    kind: "sharedWorker",
    generation: "worker-1",
    workerEpoch: 1,
    reservedAt,
    sequence: 7
  })

  const staleOrderRequest = reserve("document:new:/documents/new:delayed-worker-reply")
  const delayedRequestId = posted.id
  const delayedReservedAt = Date.now() - 8 * 24 * 60 * 60 * 1000
  messageListener({ data: { id: delayedRequestId, order: { generation: "worker-1", workerEpoch: 1, sequence: 8, reservedAt: delayedReservedAt } } })
  assert.equal((await staleOrderRequest).reservedAt, delayedReservedAt, "the worker's original timestamp survives a delayed reply")

  const missingTimestampRequest = reserve("document:42:missing-worker-reservation-time")
  const missingTimestampId = posted.id
  messageListener({ data: { id: missingTimestampId, order: { generation: "worker-1", workerEpoch: 1, sequence: 9 } } })
  assert.equal(await missingTimestampRequest, null, "orders without a reservation timestamp are rejected")

  const timeoutReserve = operationOrderClient.createDraftOperationOrderClient(() => worker, 1)
  assert.equal((await timeoutReserve("document:42:worker-timeout")).kind, "sharedWorkerTimeout")
})

test("the shared draft worker orders each key across connected contexts", async () => {
  const previousSelf = Object.getOwnPropertyDescriptor(globalThis, "self")
  const previousIndexedDB = Object.getOwnPropertyDescriptor(globalThis, "indexedDB")
  let connect
  const workerRecords = new Map()
  const workerDatabase = indexedDbFor(workerRecords)
  workerDatabase.objectStoreNames = { contains: () => true }
  workerDatabase.close = () => {}
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: {
      open() {
        const request = { result: workerDatabase }
        queueMicrotask(() => request.onsuccess?.())
        return request
      }
    }
  })
  Object.defineProperty(globalThis, "self", {
    configurable: true,
    value: { addEventListener(type, listener) { if (type === "connect") connect = listener } }
  })

  const makePortPair = () => {
    const workerListeners = new Map()
    const clientListeners = new Map()
    return {
      client: {
        addEventListener(type, listener) { clientListeners.set(type, listener) },
        start() {},
        postMessage(data) { workerListeners.get("message")?.({ data }) }
      },
      worker: {
        addEventListener(type, listener) { workerListeners.set(type, listener) },
        start() {},
        postMessage(data) { clientListeners.get("message")?.({ data }) }
      }
    }
  }
  const firstPair = makePortPair()
  const secondPair = makePortPair()

  try {
    await importTestModule(operationOrderWorkerEntry)
    connect({ ports: [firstPair.worker] })
    connect({ ports: [secondPair.worker] })
    const reserveFirst = operationOrderClient.createDraftOperationOrderClient(() => ({
      port: firstPair.client,
      addEventListener() {}
    }))
    const reserveSecond = operationOrderClient.createDraftOperationOrderClient(() => ({
      port: secondPair.client,
      addEventListener() {}
    }))

    const first = await reserveFirst("document:one")
    const otherKey = await reserveSecond("document:two")
    const second = await reserveSecond("document:one")

    assert.equal(first.generation, otherKey.generation)
    assert.equal(first.generation, second.generation)
    assert.equal(first.workerEpoch, otherKey.workerEpoch)
    assert.equal(first.workerEpoch, second.workerEpoch)
    assert.equal(first.sequence, 1)
    assert.equal(otherKey.sequence, 1)
    assert.equal(second.sequence, 2)

    const restartedPair = makePortPair()
    await importTestModule(operationOrderWorkerEntry)
    connect({ ports: [restartedPair.worker] })
    const reserveAfterRestart = operationOrderClient.createDraftOperationOrderClient(() => ({
      port: restartedPair.client,
      addEventListener() {}
    }))
    const restarted = await reserveAfterRestart("document:one")
    assert.notEqual(restarted.generation, first.generation)
    assert.ok(restarted.workerEpoch > first.workerEpoch)
    assert.equal(restarted.sequence, 3, "the worker restart advances the durable per-key counter")
    assert.equal(typeof restarted.reservedAt, "number")
  } finally {
    if (previousSelf) Object.defineProperty(globalThis, "self", previousSelf)
    else delete globalThis.self
    if (previousIndexedDB) Object.defineProperty(globalThis, "indexedDB", previousIndexedDB)
    else delete globalThis.indexedDB
  }
})

test("a SharedWorker timeout falls back to the existing durable worker sequence", async () => {
  const key = "document:new:/documents/new:shared-worker-timeout-fallback"
  const databaseRecords = new Map([
    ["__elef_draft_worker_epoch__", { key: "__elef_draft_worker_epoch__", generation: "current-worker", epoch: 1 }],
    [key, {
      key,
      snapshot: "# Earlier draft",
      values: ["# Earlier draft"],
      updatedAt: 100,
      requestUpdatedAt: 100,
      requestContextId: "previous-save",
      operationOrder: { kind: "sharedWorker", generation: "current-worker", workerEpoch: 1, sequence: 4 }
    }]
  ])
  const database = indexedDbFor(databaseRecords)
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      navigator: { locks: { request: (_name, callback) => Promise.resolve().then(callback) } },
      reserveDraftOperationOrder: () => Promise.resolve({ kind: "sharedWorkerTimeout" }),
      localStorage: localStorageFor(new Map())
    }
  })
  const source = { name: "document[source]", value: "# Saved after timeout" }
  const controller = new autosave.default()
  Object.assign(controller, {
    localDraftKey: key,
    database: Promise.resolve(database),
    fieldTargets: [source],
    snapshot: () => source.value
  })

  try {
    assert.equal(await controller.persistLocalDraft(), true)
    assert.equal(databaseRecords.get(key).snapshot, source.value)
    assert.equal(databaseRecords.get(key).operationOrder.kind, "indexedDB")
    assert.equal(databaseRecords.get(key).operationOrder.generation, "current-worker")
    assert.equal(databaseRecords.get(key).operationOrder.workerEpoch, 1)
    assert.equal(databaseRecords.get(key).operationOrder.sequence, 5)
    assert.equal(typeof databaseRecords.get(key).operationOrder.reservedAt, "number")
    assert.equal(databaseRecords.get("__elef_draft_sequence__:" + encodeURIComponent(key)).sequence, 5)
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("a delayed SharedWorker reply cannot refresh an expired new-work reservation", async () => {
  const key = "document:new:/documents/new:expired-worker-reservation"
  const databaseRecords = new Map()
  const database = indexedDbFor(databaseRecords)
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const previousPerformance = Object.getOwnPropertyDescriptor(globalThis, "performance")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      navigator: { locks: { request: (_name, callback) => Promise.resolve().then(callback) } },
      reserveDraftOperationOrder: () => Promise.resolve({
        kind: "sharedWorker",
        generation: "delayed-worker",
        workerEpoch: 1,
        sequence: 1,
        reservedAt: Date.now() - 8 * 24 * 60 * 60 * 1000
      })
    }
  })
  Object.defineProperty(globalThis, "performance", {
    configurable: true,
    value: { timeOrigin: Date.now() - 10, now: () => 10 }
  })
  const controller = new autosave.default()
  Object.assign(controller, {
    localDraftKey: key,
    database: Promise.resolve(database),
    fieldTargets: [{ name: "document[source]", value: "# Must expire" }],
    lastDraftRequestAt: Date.now()
  })

  try {
    assert.equal(await controller.persistLocalDraft(), false)
    assert.equal(databaseRecords.has(key), false)
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
    if (previousPerformance) Object.defineProperty(globalThis, "performance", previousPerformance)
    else delete globalThis.performance
  }
})

test("shared worker sequence preserves a later cross-context draft despite clock skew", async () => {
  const secondAutosave = await loadAutosaveModule()
  const thirdAutosave = await loadAutosaveModule()
  const key = "document:42:equal-start-timestamp-post-submit-write"
  const databaseRecords = new Map()
  const database = indexedDbFor(databaseRecords)
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const previousPerformance = Object.getOwnPropertyDescriptor(globalThis, "performance")
  const sharedSequences = new Map()
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      reserveDraftOperationOrder(requestedKey) {
        const sequence = (sharedSequences.get(requestedKey) || 0) + 1
        sharedSequences.set(requestedKey, sequence)
        return Promise.resolve({ kind: "sharedWorker", generation: "test-worker", workerEpoch: 1, sequence, reservedAt: Date.now() })
      }
    }
  })
  Object.defineProperty(globalThis, "performance", {
    configurable: true,
    value: { timeOrigin: 10_000_000, now: () => 100 }
  })
  const cleaner = new secondAutosave.default()
  Object.assign(cleaner, {
    localDraftKey: key,
    database: Promise.resolve(database),
    fieldTargets: [],
    lastDraftRequestAt: 100
  })
  const writer = new thirdAutosave.default()
  Object.assign(writer, {
    localDraftKey: key,
    database: Promise.resolve(database),
    fieldTargets: [{ value: "# New edit after submit" }],
    lastDraftRequestAt: 100
  })

  try {
    assert.equal(await cleaner.clearDraftAfterSuccessfulSubmit(), true)
    assert.equal(databaseRecords.get(key).deleted, true)

    Object.defineProperty(globalThis, "performance", {
      configurable: true,
      value: { timeOrigin: 1000, now: () => 100 }
    })
    assert.equal(await writer.persistLocalDraft(), true, "shared worker order preserves an edit started after cleanup")
    const storedDraft = databaseRecords.get(key)
    assert.equal(storedDraft.snapshot, "# New edit after submit")
    assert.equal(storedDraft.operationOrder.sequence, 3, "the post-submit write follows both cleanup sequence reservations")
    assert.equal((await writer.readDraft(key, Promise.resolve(database))).snapshot, "# New edit after submit")
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
    if (previousPerformance) Object.defineProperty(globalThis, "performance", previousPerformance)
    else delete globalThis.performance
  }
})

test("fallback draft writes stop when their lock is superseded before commit", async () => {
  const key = "document:42:lock-loss"
  const storageKey = `elef.draft.${key}`
  const localRecords = new Map()
  let lockKey
  let superseded = false
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        get length() { return localRecords.size },
        key: index => [...localRecords.keys()][index] ?? null,
        getItem(requestedKey) {
          if (!superseded && requestedKey === storageKey && lockKey) {
            superseded = true
            const current = JSON.parse(localRecords.get(lockKey))
            localRecords.set(lockKey, JSON.stringify({ ...current, token: "successor" }))
          }
          return localRecords.get(requestedKey) || null
        },
        setItem(requestedKey, value) {
          localRecords.set(requestedKey, value)
          if (requestedKey.startsWith("elef.draft-write-lock.") &&
            !requestedKey.includes("__elef_draft_order_reservation__")) lockKey = requestedKey
        },
        removeItem: requestedKey => localRecords.delete(requestedKey)
      }
    }
  })
  const controller = new autosave.default()

  try {
    assert.equal(await controller.writeDraftInOrder({
      key,
      snapshot: "# Must not commit",
      values: ["# Must not commit"],
      updatedAt: 100,
      requestUpdatedAt: 100
    }, Promise.resolve(null)), false)
    assert.equal(superseded, true)
    assert.equal(localRecords.has(storageKey), false, "the former lock owner cannot commit after losing its claim")
    assert.equal(JSON.parse(localRecords.get(lockKey)).token, "successor", "the stale owner leaves the successor's claim intact")
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("reconnect waits for and restores a recovery write requested by the old session", async () => {
  const key = "document:42:reconnect-pending-write"
  const storageKey = `elef.draft.${key}`
  const localRecords = new Map()
  const lockEntered = deferred()
  const releaseLock = deferred()
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      navigator: {
        locks: {
          request(_name, callback) {
            lockEntered.resolve()
            return releaseLock.promise.then(callback)
          }
        }
      },
      localStorage: {
        getItem: storageKey => localRecords.get(storageKey) || null,
        setItem: (storageKey, value) => localRecords.set(storageKey, value),
        removeItem: storageKey => localRecords.delete(storageKey)
      }
    }
  })
  const oldSession = {}
  const newSession = {}
  const oldField = { name: "document[source]", value: "# Latest unsaved edit" }
  const oldController = new autosave.default()
  Object.assign(oldController, {
    flow: oldSession,
    localDraftKey: key,
    database: Promise.resolve(null),
    fieldTargets: [oldField],
    lastDraftRequestAt: 100
  })
  const restoredField = { name: "document[source]", value: "", dispatchEvent() {} }
  const reconnectedController = new autosave.default()
  Object.assign(reconnectedController, {
    active: true,
    flow: newSession,
    localDraftKey: key,
    database: Promise.resolve(null),
    element: { querySelector: () => null },
    fieldTargets: [restoredField],
    snapshot: () => restoredField.value,
    waitForEditorReady: async () => {},
    scheduleSave() {},
    setStatus() {}
  })
  let readStarted = false
  const readDraft = reconnectedController.readDraft.bind(reconnectedController)
  reconnectedController.readDraft = (...args) => {
    readStarted = true
    return readDraft(...args)
  }

  try {
    const pendingWrite = oldController.persistLocalDraft()
    await lockEntered.promise
    oldController.flow = newSession

    const restore = reconnectedController.restoreLocalDraft(newSession)
    await Promise.resolve()
    assert.equal(readStarted, false, "reconnect waits for the captured write before reading storage")

    releaseLock.resolve()
    assert.equal(await pendingWrite, true)
    await restore
    assert.equal(JSON.parse(localRecords.get(storageKey)).snapshot, "# Latest unsaved edit")
    assert.equal(restoredField.value, "# Latest unsaved edit")
  } finally {
    releaseLock.resolve()
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("restore keeps edits made while pending draft work is finishing", async () => {
  const key = "document:42:restore-edited-during-pending-work"
  const pendingWrite = deferred()
  const oldController = new autosave.default()
  Object.assign(oldController, {
    localDraftKey: key,
    fieldTargets: [{ value: "# Earlier local edit" }],
    writeDraftInOrder: () => pendingWrite.promise
  })

  const oldWrite = oldController.persistLocalDraft()
  const session = {}
  const field = { name: "document[source]", value: "# Original form value", dispatchEvent() {} }
  const controller = new autosave.default()
  Object.assign(controller, {
    active: true,
    flow: session,
    localDraftKey: key,
    database: Promise.resolve(null),
    element: { querySelector: () => null },
    fieldTargets: [field],
    snapshot: () => field.value,
    readDraft: async () => ({
      key,
      snapshot: "# Older recovery copy",
      values: ["# Older recovery copy"],
      updatedAt: 100
    }),
    waitForEditorReady: async () => {},
    scheduleSave() {},
    setStatus() {}
  })

  const restoring = controller.restoreLocalDraft(session)
  field.value = "# New user edit"
  pendingWrite.resolve(true)
  await oldWrite
  await restoring

  assert.equal(field.value, "# New user edit", "pending storage work cannot move the restore baseline past a form edit")
})

test("later request times win when storage versions tie", async () => {
  const key = "document:42:request-time-wins"
  const storageKey = `elef.draft.${key}`
  const initial = {
    key,
    snapshot: "# Earlier request",
    values: ["# Earlier request"],
    updatedAt: 300,
    requestUpdatedAt: 100
  }
  let databaseRecord = initial
  const database = {
    transaction() {
      const transaction = {}
      const store = {
        get() {
          const request = {}
          queueMicrotask(() => {
            request.result = databaseRecord
            request.onsuccess()
          })
          return request
        },
        put(record) {
          databaseRecord = record
          queueMicrotask(() => transaction.oncomplete?.())
        }
      }
      transaction.objectStore = () => store
      return transaction
    }
  }
  const localRecords = new Map([[storageKey, JSON.stringify(initial)]])
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        getItem: key => localRecords.get(key) || null,
        setItem: (key, value) => localRecords.set(key, value),
        removeItem: key => localRecords.delete(key)
      }
    }
  })
  const controller = new autosave.default()
  const later = {
    key,
    snapshot: "# Later request",
    values: ["# Later request"],
    updatedAt: 300,
    requestUpdatedAt: 200
  }

  try {
    assert.equal(await controller.writeDraft(later, Promise.resolve(database)), true)
    assert.equal(databaseRecord.snapshot, "# Later request")
    assert.equal(databaseRecord.updatedAt, 301, "IndexedDB advances its storage version without changing request time")
    assert.equal(databaseRecord.requestUpdatedAt, 200)
    const retiredFallback = JSON.parse(localRecords.get(storageKey))
    assert.equal(retiredFallback.deleted, true, "the committed database record retires the older fallback payload")
    assert.equal(retiredFallback.snapshot, undefined)

    databaseRecord = null
    localRecords.set(storageKey, JSON.stringify(initial))
    assert.equal(await controller.writeDraft(later, Promise.resolve(null)), true)
    const fallbackRecord = JSON.parse(localRecords.get(storageKey))
    assert.equal(fallbackRecord.snapshot, "# Later request")
    assert.equal(fallbackRecord.updatedAt, 302, "fallback writes advance the durable storage high-water without changing request time")
    assert.equal(fallbackRecord.requestUpdatedAt, 200)
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("successful Create cleanup waits for captured writes and preserves post-submit edits", async () => {
  const key = "document:new:/documents/new:delayed-write-fence"
  const storageKey = `elef.draft.${key}`
  const localRecords = new Map()
  let databaseRecord = { key, snapshot: "# Earlier edit", values: ["# Earlier edit"], updatedAt: 99 }
  let firstWriteRequest
  let markFirstReadStarted
  const firstReadStarted = new Promise(resolve => { markFirstReadStarted = resolve })
  const attemptedWrites = []
  let firstReadPending = true
  let lockQueue = Promise.resolve()
  const listeners = new Map()
  const database = {
    transaction(_storeName, mode) {
      const transaction = {}
      let wrote = false
      let deleted = false
      const store = {
        get() {
          const request = {}
          const completeRead = () => {
            request.result = databaseRecord
            request.onsuccess()
            if (mode === "readwrite" && !wrote && !deleted) queueMicrotask(() => transaction.oncomplete?.())
          }
          if (mode === "readonly" && firstReadPending) {
            firstReadPending = false
            firstWriteRequest = request
            markFirstReadStarted()
          } else {
            queueMicrotask(completeRead)
          }
          return request
        },
        put(record) {
          wrote = true
          attemptedWrites.push(record)
          databaseRecord = record
          queueMicrotask(() => transaction.oncomplete?.())
        },
        delete() {
          deleted = true
          databaseRecord = null
          queueMicrotask(() => transaction.oncomplete?.())
        },
      }
      transaction.objectStore = () => store
      return transaction
    }
  }
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const previousNow = Date.now
  Date.now = () => 100
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      Turbo: {},
      navigator: {
        locks: {
          request(_name, callback) {
            const current = lockQueue.then(callback)
            lockQueue = current.then(() => undefined, () => undefined)
            return current
          }
        }
      },
      localStorage: {
        getItem: storageKey => localRecords.get(storageKey) || null,
        removeItem: storageKey => localRecords.delete(storageKey),
        setItem: (storageKey, value) => localRecords.set(storageKey, value)
      }
    }
  })
  const field = { value: "# Earlier in-flight edit" }
  const controller = new autosave.default()
  const form = {
    addEventListener(name, listener) { listeners.set(name, listener) },
    removeEventListener(name, listener) {
      if (listeners.get(name) === listener) listeners.delete(name)
    }
  }
  Object.assign(controller, {
    element: form,
    active: true,
    flow: {},
    fieldTargets: [field],
    localDraftKey: key,
    database: Promise.resolve(database),
    lastDraftUpdatedAt: 100,
    snapshot() { return field.value }
  })
  const clearLocalDraft = controller.clearLocalDraft.bind(controller)
  const cleanupCalls = []
  controller.clearLocalDraft = (...args) => {
    cleanupCalls.push(args)
    return clearLocalDraft(...args)
  }

  try {
    const pendingEarlierWrite = controller.persistLocalDraft()
    await firstReadStarted

    field.value = "# Submitted edit"
    controller.clearDraftAfterSuccessfulSubmit()
    const submitEnd = controller.pendingSubmitEnd
    const submissionCutoff = controller.pendingCreateSubmissions[0].expectedVersion.updatedAt
    field.value = "# Submitted edit"
    const pendingLaterWrite = controller.persistLocalDraft()
    let laterWriteFinished = false
    pendingLaterWrite.then(() => { laterWriteFinished = true })
    await Promise.resolve()
    assert.equal(laterWriteFinished, false, "same-key writes wait for the in-flight storage transaction")

    const formSubmission = {}
    listeners.get("turbo:submit-start")({ detail: { formSubmission } })
    listeners.get("turbo:submit-end")({ detail: { success: true, formSubmission } })
    let submitFinished = false
    submitEnd.then(() => { submitFinished = true })
    await Promise.resolve()
    assert.equal(submitFinished, false, "submit cleanup waits for the captured pre-submit write")
    assert.equal(cleanupCalls.length, 0, "draft cleanup has not started while the captured write is blocked")

    firstWriteRequest.result = databaseRecord
    firstWriteRequest.onsuccess()
    assert.equal(await pendingEarlierWrite, true)
    assert.equal(await pendingLaterWrite, true)
    const delayedWrite = attemptedWrites.find(record => record.snapshot === "# Earlier in-flight edit")
    assert.ok(delayedWrite.updatedAt < submissionCutoff, "the delayed write keeps its request-time ordering")
    await submitEnd

    assert.equal(cleanupCalls.length, 1, "successful submit cleanup starts after the captured write settles")
    assert.equal(databaseRecord.snapshot, "# Submitted edit", "a later edit survives even when it matches the submitted snapshot")
    assert.ok(databaseRecord.updatedAt > submissionCutoff)
  } finally {
    Date.now = previousNow
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("disconnect keeps IndexedDB open until a successful new-work submission clears its draft", async () => {
  let closed = 0
  let releaseDelete
  let markDeleteStarted
  const deleteStarted = new Promise(resolve => { markDeleteStarted = resolve })
  const deleteGate = new Promise(resolve => { releaseDelete = resolve })
  const database = { close() { closed += 1 } }
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { Turbo: {} }
  })
  const listeners = new Map()
  const controller = new autosave.default()
  const form = {
    addEventListener(name, handler) { listeners.set(name, handler) },
    querySelector() { return null }
  }
  Object.assign(controller, {
    element: form,
    active: true,
    database: Promise.resolve(database),
    flow: { dispose() {} },
    editorReadyCleanup: null,
    requestTimeout: null,
    requestController: null,
    hasConflictTarget: false,
    localDraftKey: "document:new:/documents/new:tab-1",
    async deleteDraft() {
      assert.notEqual(controller.database, null)
      assert.equal(closed, 0)
      markDeleteStarted()
      await deleteGate
      return true
    }
  })

  try {
    controller.clearDraftAfterSuccessfulSubmit()
    const submitEnd = controller.pendingSubmitEnd
    controller.disconnect()
    assert.equal(closed, 0)

    const formSubmission = {}
    listeners.get("turbo:submit-start")({ detail: { formSubmission } })
    listeners.get("turbo:submit-end")({ detail: { success: true, formSubmission } })
    await deleteStarted
    assert.notEqual(controller.database, null)
    assert.equal(closed, 0)

    releaseDelete()
    await submitEnd
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(closed, 1)
    assert.equal(controller.database, null)
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("Rails autosave rebuilds its payload after recovery storage finishes", async () => {
  const sourceField = { name: "presentation[source]", value: "# Before" }
  const titleField = { name: "presentation[title]", value: "Before" }
  let releaseDraft
  const pendingDraft = new Promise(resolve => { releaseDraft = resolve })
  let requestBody
  const form = {
    action: "/presentations/1",
    querySelector: selector => selector === '[name$="[source]"]' ? sourceField : null,
    dispatchEvent() {}
  }
  const controller = new autosave.default()
  Object.assign(controller, {
    element: form,
    fieldTargets: [sourceField, titleField],
    active: true,
    saveEnabledValue: true,
    timeoutValue: 10_000,
    recoveryTimeoutValue: 2_000,
    persistLocalDraft: () => pendingDraft,
    materializeEditorEdits() {},
    updateRevisionTokens() {},
    setStatus() {},
    currentSource: () => sourceField.value,
    sourceField: () => sourceField,
    synchronizeCanonicalSource() {}
  })

  const originalFetch = globalThis.fetch
  const originalFormData = globalThis.FormData
  const originalDocument = globalThis.document
  const originalCustomEvent = globalThis.CustomEvent
  globalThis.fetch = async (_url, options) => {
    requestBody = options.body
    return { ok: true, status: 200, json: async () => ({ source: "# After", revision_token: "r2" }) }
  }
  globalThis.FormData = class {
    constructor() {
      this.values = new Map(controller.fieldTargets.map(field => [field.name, field.value]))
    }
    set(name, value) { this.values.set(name, value) }
    get(name) { return this.values.get(name) }
  }
  globalThis.document = { querySelector: () => null }
  globalThis.CustomEvent = class { constructor(type) { this.type = type } }

  try {
    const saving = controller.saveToRails("# Before", "# Before\u001fBefore")
    await Promise.resolve()
    sourceField.value = "# After"
    titleField.value = "After"
    releaseDraft(true)
    const result = await saving
    assert.equal(requestBody.get(sourceField.name), "# After")
    assert.equal(requestBody.get(titleField.name), "After")
    assert.equal(result.snapshot, "# After\u001fAfter")
  } finally {
    globalThis.fetch = originalFetch
    globalThis.FormData = originalFormData
    globalThis.document = originalDocument
    globalThis.CustomEvent = originalCustomEvent
  }
})

test("a save paused in recovery storage cannot continue into a reconnected session", async () => {
  const recovery = deferred()
  const oldSession = {}
  const newSession = {}
  const sourceField = { name: "document[source]", value: "# Old" }
  const status = []
  let fetches = 0
  let revisionUpdates = 0
  const controller = new autosave.default()
  Object.assign(controller, {
    element: {
      action: "/documents/1/autosave",
      querySelector: selector => selector === '[name$="[source]"]' ? sourceField : null,
      dispatchEvent() {}
    },
    fieldTargets: [sourceField],
    flow: oldSession,
    flowWorkId: "work-1",
    active: true,
    saveEnabledValue: true,
    currentRevisionBaseline: () => "old-baseline",
    currentSource: () => sourceField.value,
    sourceField: () => sourceField,
    materializeEditorEdits() {},
    persistDraftBeforeSave: () => recovery.promise,
    setStatus: text => status.push(text),
    updateRevisionTokens: () => { revisionUpdates += 1 }
  })

  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => {
    fetches += 1
    return { ok: true, status: 200, json: async () => ({}) }
  }

  try {
    const saving = controller.saveToRails("# Old", "# Old", oldSession)
    controller.active = false
    controller.flow = newSession
    controller.active = true
    sourceField.value = "# New"
    recovery.resolve(true)

    const result = await saving
    assert.equal(result.content_hash, "old-baseline")
    assert.equal(result.source, "# Old")
    assert.equal(fetches, 0)
    assert.deepEqual(status, [])
    assert.equal(revisionUpdates, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("a stale save response cannot clear the reconnected session request handles", async () => {
  const response = deferred()
  let markRequestStarted
  const requestStarted = new Promise(resolve => { markRequestStarted = resolve })
  const oldSession = {}
  const newSession = {}
  const sourceField = { name: "document[source]", value: "# Old" }
  let revisionUpdates = 0
  let dispatched = 0
  const form = {
    action: "/documents/1/autosave",
    querySelector: selector => selector === '[name$="[source]"]' ? sourceField : null,
    dispatchEvent() { dispatched += 1 }
  }
  const controller = new autosave.default()
  Object.assign(controller, {
    element: form,
    fieldTargets: [sourceField],
    flow: oldSession,
    flowWorkId: "work-1",
    active: true,
    saveEnabledValue: true,
    timeoutValue: 10_000,
    persistDraftBeforeSave: async () => true,
    materializeEditorEdits() {},
    currentRevisionBaseline: () => "old-baseline",
    currentSource: () => sourceField.value,
    sourceField: () => sourceField,
    setStatus() {},
    updateRevisionTokens: () => { revisionUpdates += 1 },
    synchronizeCanonicalSource() {}
  })

  const originalFetch = globalThis.fetch
  const originalFormData = globalThis.FormData
  const originalDocument = globalThis.document
  const originalCustomEvent = globalThis.CustomEvent
  globalThis.fetch = async () => {
    markRequestStarted()
    return response.promise
  }
  globalThis.FormData = class { set() {} }
  globalThis.document = { querySelector: () => null }
  globalThis.CustomEvent = class { constructor(type) { this.type = type } }

  const newerTimeout = setTimeout(() => {}, 10_000)
  const newerRequestController = new AbortController()
  try {
    const saving = controller.saveToRails("# Old", "# Old", oldSession)
    await requestStarted
    controller.active = false
    controller.flow = newSession
    controller.active = true
    controller.requestTimeout = newerTimeout
    controller.requestController = newerRequestController
    response.resolve({ ok: true, status: 200, json: async () => ({ revision_token: "r2" }) })

    await saving
    assert.equal(controller.requestTimeout, newerTimeout)
    assert.equal(controller.requestController, newerRequestController)
    assert.equal(revisionUpdates, 0)
    assert.equal(dispatched, 0)
  } finally {
    clearTimeout(newerTimeout)
    globalThis.fetch = originalFetch
    globalThis.FormData = originalFormData
    globalThis.document = originalDocument
    globalThis.CustomEvent = originalCustomEvent
  }
})

test("a stalled browser recovery store does not hold the autosave transport", async () => {
  const controller = new autosave.default()
  Object.assign(controller, {
    recoveryTimeoutValue: 5,
    snapshot: () => "source",
    persistLocalDraft: () => new Promise(() => {})
  })

  assert.equal(await controller.persistDraftBeforeSave(), false)
})

test("a stalled PATCH times out, aborts the request, and warns when recovery storage failed", async () => {
  const sourceField = { name: "presentation[source]", value: "# Keep this" }
  const form = {
    action: "/presentations/1",
    querySelector: selector => selector === '[name$="[source]"]' ? sourceField : null
  }
  const controller = new autosave.default()
  Object.assign(controller, {
    element: form,
    fieldTargets: [sourceField],
    active: true,
    saveEnabledValue: true,
    timeoutValue: 5,
    recoveryTimeoutValue: 1,
    persistLocalDraft: async () => false,
    materializeEditorEdits() {},
    updateRevisionTokens() {},
    setStatus() {},
    currentSource: () => sourceField.value,
    sourceField: () => sourceField
  })

  const originalFetch = globalThis.fetch
  const originalFormData = globalThis.FormData
  const originalDocument = globalThis.document
  let requestSignal
  globalThis.fetch = async (_url, options) => {
    requestSignal = options.signal
    return new Promise(() => {})
  }
  globalThis.FormData = class {
    set() {}
  }
  globalThis.document = { querySelector: () => null }

  try {
    await assert.rejects(controller.saveToRails("# Keep this", "# Keep this"), error => {
      assert.equal(error.code, "timeout")
      assert.equal(error.retryable, true)
      assert.match(error.message, /Browser recovery is unavailable/)
      assert.match(error.message, /copy your changes before leaving/)
      return true
    })
    assert.equal(requestSignal.aborted, true)
  } finally {
    globalThis.fetch = originalFetch
    globalThis.FormData = originalFormData
    globalThis.document = originalDocument
  }
})

test("Rails autosave uses the shared state machine for source and metadata snapshots", async () => {
  const sourceField = { name: "presentation[source]", value: "# Start" }
  const titleField = { name: "presentation[title]", value: "Start" }
  const calls = []
  const controller = new autosave.default()
  Object.assign(controller, {
    delayValue: 1000,
    fieldTargets: [sourceField, titleField],
    flowWorkId: "presentation-1",
    currentSource: () => sourceField.value,
    currentRevisionBaseline: () => "revision-1",
    snapshot: () => [sourceField.value, titleField.value].join("\u001f"),
    saveToRails: async (value, snapshot) => {
      calls.push({ value, snapshot })
      return { content_hash: "next-version", source: value, snapshot }
    },
    acceptDiskVersion() {},
    applyExternalSource: async () => true,
    handleSaveState() {},
    handleSaveConflict() {},
    materializeEditorEdits() {}
  })
  controller.flow = controller.createSession()
  titleField.value = "Updated title"
  controller.flow.noteChange()

  assert.equal((await controller.flow.flush({ force: true })).kind, "saved")
  assert.deepEqual(calls, [{ value: "# Start", snapshot: "# Start\u001fUpdated title" }])
  assert.equal(controller.flow.dirty, false)
  assert.equal((await controller.flow.flush({ force: true })).kind, "clean")
  assert.equal(calls.length, 1)
})

test("CRLF responses settle against the browser's normalized source snapshot", async () => {
  const source = "# Before\n\nText."
  const sourceWithCrLf = source.replace(/\n/g, "\r\n")
  const sourceField = { name: "presentation[source]", value: source }
  const titleField = { name: "presentation[title]", value: "Before" }
  const form = {
    action: "/presentations/1",
    querySelector: selector => selector === '[name$="[source]"]' ? sourceField : null,
    dispatchEvent() {}
  }
  const controller = new autosave.default()
  let requestCount = 0
  Object.assign(controller, {
    element: form,
    delayValue: 1000,
    fieldTargets: [sourceField, titleField],
    active: true,
    saveEnabledValue: true,
    timeoutValue: 1000,
    recoveryTimeoutValue: 1,
    persistLocalDraft: async () => true,
    updateRevisionTokens() {},
    setStatus() {},
    materializeEditorEdits() {},
    flowWorkId: "presentation-1",
    currentSource: () => sourceWithCrLf,
    currentRevisionBaseline: () => "revision-1",
    snapshot: () => [sourceField.value, titleField.value].join("\u001f"),
    sourceField: () => sourceField,
    synchronizeCanonicalSource: savedSource => {
      sourceField.value = savedSource.replace(/\r\n?/g, "\n")
    }
  })
  controller.flow = controller.createSession()

  const originalFetch = globalThis.fetch
  const originalFormData = globalThis.FormData
  const originalDocument = globalThis.document
  const originalCustomEvent = globalThis.CustomEvent
  globalThis.fetch = async () => {
    requestCount += 1
    return {
      ok: true,
      status: 200,
      json: async () => ({ source: sourceWithCrLf, revision_token: "revision-2" })
    }
  }
  globalThis.FormData = class {
    constructor() { this.values = new Map(controller.fieldTargets.map(field => [field.name, field.value])) }
    set(name, value) { this.values.set(name, value) }
  }
  globalThis.document = { querySelector: () => null }
  globalThis.CustomEvent = class { constructor(type) { this.type = type } }

  try {
    titleField.value = "Updated title"
    controller.flow.noteChange()
    assert.equal((await controller.flow.flush({ force: true })).kind, "saved", controller.lastSaveError?.stack)
    assert.equal(controller.flow.dirty, false)
    assert.equal(requestCount, 1)
    assert.equal((await controller.flow.flush({ force: true })).kind, "clean")
    assert.equal(requestCount, 1)
  } finally {
    globalThis.fetch = originalFetch
    globalThis.FormData = originalFormData
    globalThis.document = originalDocument
    globalThis.CustomEvent = originalCustomEvent
  }
})

test("Rails revision conflicts resolve through the shared flow without requiring a file hash", async () => {
  const sourceField = { name: "document[source]", value: "original" }
  const titleField = { name: "document[title]", value: "Initial title" }
  const themeField = { name: "document[theme]", value: "light" }
  const typographyField = { name: "document[typography]", value: "book" }
  const accepted = []
  const controller = new autosave.default()
  Object.assign(controller, {
    delayValue: 1000,
    fieldTargets: [sourceField, titleField, themeField, typographyField],
    currentSource: () => sourceField.value,
    snapshot: () => [sourceField.value, titleField.value, themeField.value, typographyField.value].join("\u001f"),
    saveToRails: async () => {
      throw Object.assign(new Error("The work changed."), {
        code: "conflict",
        details: {
          message: "The work changed.",
          current: { source: "disk", title: "Disk title", theme: null, typography: "technical", revision_token: "opaque-revision-2", lock_version: 2 }
        }
      })
    },
    updateRevisionTokens: current => accepted.push(current.revision_token),
    applyExternalSource: async source => {
      sourceField.value = source
      titleField.value = "Disk title"
      themeField.value = ""
      typographyField.value = "technical"
      return true
    },
    handleSaveState() {},
    handleSaveConflict(conflict) {
      this.conflictPayload = { current: conflict.current, message: conflict.message }
    },
    materializeEditorEdits() {}
  })
  controller.flowWorkId = "document-1"
  controller.currentRevisionBaseline = () => "opaque-revision-1"
  controller.flow = controller.createSession()
  sourceField.value = "local"
  titleField.value = "Local title"
  controller.flow.noteChange()

  assert.equal((await controller.flow.flush({ force: true })).kind, "conflict")
  assert.equal(controller.flow.conflict.diskHash, "opaque-revision-2")
  assert.equal(await controller.flow.useDiskVersion(), true)
  assert.equal(sourceField.value, "disk")
  assert.equal(titleField.value, "Disk title")
  assert.equal(themeField.value, "")
  assert.equal(typographyField.value, "technical")
  assert.deepEqual(accepted, ["opaque-revision-2"])
  assert.equal(controller.flow.dirty, false)
})

test("merged Rails text saves local metadata against the disk metadata baseline", async () => {
  const sourceField = { name: "presentation[source]", value: "original" }
  const titleField = { name: "presentation[title]", value: "Initial title" }
  const calls = []
  let conflictOnce = true
  const controller = new autosave.default()
  Object.assign(controller, {
    delayValue: 1000,
    fieldTargets: [sourceField, titleField],
    currentSource: () => sourceField.value,
    snapshot: () => [sourceField.value, titleField.value].join("\u001f"),
    saveToRails: async (source, snapshot) => {
      calls.push({ source, snapshot })
      if (conflictOnce) {
        conflictOnce = false
        throw Object.assign(new Error("The work changed."), {
          code: "conflict",
          details: {
            message: "The work changed.",
            current: { source: "disk", title: "Disk title", revision_token: "opaque-revision-2" }
          }
        })
      }
      return { content_hash: "opaque-revision-3", source, snapshot }
    },
    updateRevisionTokens() {},
    applyExternalSource: async (source, { preserveMetadata = false } = {}) => {
      sourceField.value = source
      if (!preserveMetadata) titleField.value = "Disk title"
      return true
    },
    handleSaveState() {},
    handleSaveConflict(conflict) {
      this.conflictPayload = { current: conflict.current, message: conflict.message }
    },
    materializeEditorEdits() {}
  })
  controller.flowWorkId = "presentation-1"
  controller.currentRevisionBaseline = () => "opaque-revision-1"
  controller.flow = controller.createSession()
  sourceField.value = "local"
  titleField.value = "Local title"
  controller.flow.noteChange()

  assert.equal((await controller.flow.flush({ force: true })).kind, "conflict")
  assert.equal(await controller.flow.saveMergedVersion("disk"), true)
  assert.ok(["saved", "clean"].includes((await controller.flow.flush({ force: true })).kind))
  assert.deepEqual(calls, [
    { source: "local", snapshot: "local\u001fLocal title" },
    { source: "disk", snapshot: "disk\u001fLocal title" }
  ])
  assert.equal(controller.flow.dirty, false)
})

test("a style-only Rails conflict still saves local appearance overrides after merging unchanged text", async () => {
  const fields = [
    { name: "presentation[source]", value: "same source" },
    { name: "presentation[title]", value: "Work" },
    { name: "presentation[theme]", value: "" },
    { name: "presentation[typography]", value: "" }
  ]
  const calls = []
  let conflictOnce = true
  const controller = new autosave.default()
  Object.assign(controller, {
    delayValue: 1000,
    fieldTargets: fields,
    currentSource: () => fields[0].value,
    snapshot: () => fields.map(field => field.value).join("\u001f"),
    saveToRails: async (source, snapshot) => {
      calls.push({ source, snapshot })
      if (conflictOnce) {
        conflictOnce = false
        throw Object.assign(new Error("The work changed."), {
          code: "conflict",
          details: {
            message: "The work changed.",
            current: { source: "same source", title: "Work", theme: "dark", typography: "technical", revision_token: "opaque-revision-2" }
          }
        })
      }
      return { content_hash: "opaque-revision-3", source, snapshot }
    },
    updateRevisionTokens() {},
    applyExternalSource: async (source, { preserveMetadata = false } = {}) => {
      fields[0].value = source
      if (!preserveMetadata) {
        fields[1].value = "Work"
        fields[2].value = "dark"
        fields[3].value = "technical"
      }
      return true
    },
    handleSaveState() {},
    handleSaveConflict(conflict) {
      this.conflictPayload = { current: conflict.current, message: conflict.message }
    },
    materializeEditorEdits() {}
  })
  controller.flowWorkId = "presentation-1"
  controller.currentRevisionBaseline = () => "opaque-revision-1"
  controller.flow = controller.createSession()
  fields[2].value = "light"
  controller.flow.noteChange()

  assert.equal((await controller.flow.flush({ force: true })).kind, "conflict")
  assert.equal(await controller.flow.saveMergedVersion("same source"), true)
  assert.ok(["saved", "clean"].includes((await controller.flow.flush({ force: true })).kind))
  assert.deepEqual(calls, [
    { source: "same source", snapshot: "same source\u001fWork\u001flight\u001f" },
    { source: "same source", snapshot: "same source\u001fWork\u001flight\u001f" }
  ])
  assert.equal(controller.flow.dirty, false)
})

function draftRecoveryFixture() {
  const sourceField = {
    name: "presentation[source]",
    value: "# Original",
    dispatched: [],
    dispatchEvent(event) { this.dispatched.push(event.type) }
  }
  const listeners = new Map()
  const editorHost = {
    editorController: null,
    addEventListener(type, listener) { listeners.set(type, listener) },
    removeEventListener(type, listener) {
      if (listeners.get(type) === listener) listeners.delete(type)
    }
  }
  const status = []
  const controller = new autosave.default()
  Object.assign(controller, {
    active: true,
    localDraftKey: "presentation:1:identity",
    fieldTargets: [sourceField],
    element: { querySelector: selector => selector === ".source-field" ? editorHost : null },
    readDraft: async () => ({
      key: "presentation:1:identity",
      snapshot: "# Offline edit",
      values: ["# Offline edit"],
      updatedAt: 1
    }),
    withDraftWriteLock: (_key, callback) => callback(() => true),
    clearSaveTimer() {},
    scheduleSave() {},
    setStatus: text => status.push(text)
  })

  return { controller, editorHost, listeners, sourceField, status }
}

test("draft recovery waits for the live editor before restoring source input", async () => {
  const { controller, editorHost, listeners, sourceField, status } = draftRecoveryFixture()
  const restoring = controller.restoreLocalDraft()
  await Promise.resolve()
  assert.equal(controller.editorReadyCleanup instanceof Function, true)
  assert.equal(sourceField.value, "# Original")

  editorHost.editorController = {}
  listeners.get("elef:editor-ready")()
  await restoring

  assert.equal(sourceField.value, "# Offline edit")
  assert.deepEqual(sourceField.dispatched, ["input"])
  assert.deepEqual(status, ["Recovered unsent changes"])
  assert.equal(controller.editorReadyCleanup, null)
})

test("draft recovery leaves edits made while the editor connects untouched", async () => {
  const { controller, editorHost, listeners, sourceField, status } = draftRecoveryFixture()
  const restoring = controller.restoreLocalDraft()
  await Promise.resolve()

  sourceField.value = "# New user edit"
  editorHost.editorController = {}
  listeners.get("elef:editor-ready")()
  await restoring

  assert.equal(sourceField.value, "# New user edit")
  assert.deepEqual(sourceField.dispatched, [])
  assert.deepEqual(status, [])
})

test("a draft read from a disconnected session cannot restore into a reconnected form", async () => {
  const draftRead = deferred()
  const oldSession = {}
  const newSession = {}
  const sourceField = {
    name: "document[source]",
    value: "# Original",
    dispatched: [],
    dispatchEvent(event) { this.dispatched.push(event.type) }
  }
  const editorHost = { editorController: {}, dataset: {} }
  const scheduled = []
  const status = []
  const controller = new autosave.default()
  Object.assign(controller, {
    active: true,
    flow: oldSession,
    localDraftKey: "document:1:identity",
    fieldTargets: [sourceField],
    element: { querySelector: () => editorHost },
    snapshot: () => sourceField.value,
    readDraft: () => draftRead.promise,
    scheduleSave: delay => scheduled.push(delay),
    setStatus: text => status.push(text)
  })

  const restoring = controller.restoreLocalDraft(oldSession)
  controller.active = false
  controller.flow = newSession
  controller.active = true
  draftRead.resolve({
    key: "document:1:identity",
    snapshot: "# Offline edit",
    values: ["# Offline edit"],
    updatedAt: Date.now()
  })
  await restoring

  assert.equal(sourceField.value, "# Original")
  assert.deepEqual(sourceField.dispatched, [])
  assert.deepEqual(scheduled, [])
  assert.deepEqual(status, [])
})

test("stale session conflict and error callbacks leave current controller state alone", () => {
  const staleSession = {}
  const currentSession = {}
  const events = []
  const status = []
  const controller = new autosave.default()
  Object.assign(controller, {
    active: true,
    flow: currentSession,
    element: { dispatchEvent: event => events.push(event.type) },
    hasConflictTarget: false,
    setStatus: text => status.push(text),
    showConflict() {}
  })

  controller.handleSaveConflict({ message: "stale conflict" }, staleSession)
  controller.handleSaveError(new Error("stale error"), staleSession)

  assert.equal(controller.conflictPayload, undefined)
  assert.equal(controller.lastSaveError, undefined)
  assert.deepEqual(events, [])
  assert.deepEqual(status, [])
})

test("an editor replacement may finish after disconnect while its session still owns the controller", async () => {
  const sourceField = { name: "presentation[source]", value: "# Original" }
  const editorHost = editorHostWithReadiness()
  const form = {
    querySelector: selector => selector === ".source-field" ? editorHost :
      selector === '[name$="[source]"]' ? sourceField : null,
    dispatchEvent() {}
  }
  const controller = new autosave.default()
  Object.assign(controller, {
    element: form,
    fieldTargets: [sourceField],
    active: true,
    flowWorkId: "presentation-1",
    delayValue: 1_000,
    hasConflictTarget: false
  })
  const session = controller.createSession()
  controller.flow = session
  const replacement = session.replaceText("# Disk version")
  await Promise.resolve()

  controller.disconnect()
  editorHost.setEditorController({ editorReady: true, setExternalValue: value => { sourceField.value = value } })
  await replacement
  await new Promise(resolve => setTimeout(resolve, 0))

  assert.equal(sourceField.value, "# Disk version")
  assert.equal(session.disposed, true)
})

test("an editor replacement cannot write into a reconnected session", async () => {
  const sourceField = { name: "presentation[source]", value: "# Original" }
  const editorHost = editorHostWithReadiness()
  const form = {
    querySelector: selector => selector === ".source-field" ? editorHost :
      selector === '[name$="[source]"]' ? sourceField : null,
    dispatchEvent() {}
  }
  const controller = new autosave.default()
  Object.assign(controller, {
    element: form,
    fieldTargets: [sourceField],
    active: true,
    flowWorkId: "presentation-1",
    delayValue: 1_000,
    hasConflictTarget: false
  })
  const oldSession = controller.createSession()
  controller.flow = oldSession
  const replacement = oldSession.replaceText("# Stale disk version")
  await Promise.resolve()

  controller.disconnect()
  controller.flow = {}
  controller.active = true
  editorHost.setEditorController({ editorReady: true, setExternalValue: value => { sourceField.value = value } })
  await assert.rejects(replacement, /Text replacement was not applied/)
  await new Promise(resolve => setTimeout(resolve, 0))

  assert.equal(sourceField.value, "# Original")
  assert.equal(oldSession.disposed, true)
})

test("draft reads fall back to local storage when IndexedDB throws", async () => {
  const record = {
    key: "presentation:1:identity",
    snapshot: "# Browser copy",
    values: ["Storage fallback", "# Browser copy"],
    updatedAt: 123
  }
  const originalWindow = globalThis.window
  globalThis.window = {
    localStorage: { getItem: key => key === "draft-key" ? JSON.stringify(record) : null }
  }

  const controller = new autosave.default()
  Object.assign(controller, {
    database: Promise.resolve({ transaction() { throw new Error("IndexedDB unavailable") } }),
    storageKey: () => "draft-key"
  })

  try {
    assert.deepEqual(await controller.readDraft(record.key), record)
  } finally {
    globalThis.window = originalWindow
  }
})

test("typing during a Rails conflict preserves the conflict message", () => {
  const sourceField = { name: "document[source]", value: "local edit" }
  const status = []
  const controller = new autosave.default()
  Object.assign(controller, {
    fieldTargets: [sourceField],
    conflictPayload: { message: "The disk version changed." },
    flow: { conflict: {} },
    persistLocalDraft: async () => true,
    setStatus: (message, state) => status.push({ message, state })
  })

  controller.schedule()

  assert.deepEqual(status, [{ message: "The disk version changed.", state: "conflict" }])
})

test("new-work autosave warns when neither browser store can save a recovery copy", async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const status = []
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      navigator: {
        locks: {
          request: async (_name, callback) => callback()
        }
      },
      localStorage: {
        length: 0,
        key: () => null,
        getItem: () => null,
        setItem() { throw new Error("localStorage quota exceeded") },
        removeItem() {}
      }
    }
  })
  const controller = new autosave.default()
  Object.assign(controller, {
    active: true,
    isNewWork: true,
    saveEnabledValue: false,
    localDraftKey: "document:new:/documents/new:unavailable-recovery",
    fieldTargets: [{ value: "# Unsaved work" }],
    database: Promise.resolve(null),
    setStatus: message => status.push(message)
  })

  try {
    controller.schedule()
    await Promise.all([...controller.pendingDraftWrites])

    assert.equal(status[0], "Unsaved changes")
    assert.equal(status.at(-1), "Browser recovery is unavailable. Save or copy your changes before leaving.")
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("autosave conflict review presents both byte versions and starts the merge with local text", () => {
  const nodes = new Map([
    ["#conflict-message", { textContent: "" }],
    ["#conflict-local", { textContent: "" }],
    ["#conflict-disk", { textContent: "" }],
    ["#conflict-source-name", { textContent: "" }],
    ["#conflict-merge", { value: "" }]
  ])
  const dialog = { open: false, querySelector(selector) { return nodes.get(selector) }, showModal() { this.open = true } }
  const sourceField = { value: "local <draft>" }
  const controller = new autosave.default()
  Object.assign(controller, {
    element: { querySelector: () => sourceField },
    hasConflictTarget: true,
    conflictTarget: dialog,
    hasConflictMessageTarget: true,
    hasLocalSourceTarget: true,
    hasServerSourceTarget: true,
    hasMergeSourceTarget: true
  })

  controller.showConflict({ message: "A newer version is active.", current: { source: "disk <edit>" } })

  assert.equal(dialog.open, true)
  assert.equal(nodes.get("#conflict-local").textContent, "local <draft>")
  assert.equal(nodes.get("#conflict-disk").textContent, "disk <edit>")
  assert.equal(nodes.get("#conflict-merge").value, "local <draft>")
  assert.equal(nodes.get("#conflict-message").textContent, "A newer version is active.")
})

test("a Turbo revisit to a new-work form restores the unsent draft instead of discarding it", async () => {
  const sourceField = {
    name: "document[source]",
    value: "",
    dispatched: [],
    dispatchEvent(event) { this.dispatched.push(event.type) }
  }
  const editorHost = { editorController: {}, dataset: {} }
  const deletedKeys = []
  const status = []
  const controller = new autosave.default()
  Object.assign(controller, {
    element: { querySelector: () => editorHost },
    fieldTargets: [sourceField],
    hasWorkKindValue: true,
    workKindValue: "document",
    hasWorkIdValue: false,
    delayValue: 900,
    openDatabase: () => null,
    createSession: () => ({ dispose() {} }),
    attachSessionToEditor() {},
    readDraft: async key => {
      assert.equal(key, "document:new:/documents/new:tab-1")
      return {
        key,
        snapshot: "# Unsent new draft",
        values: ["# Unsent new draft"],
        updatedAt: Date.now()
      }
    },
    deleteDraft: async key => { deletedKeys.push(key); return true },
    withDraftWriteLock: (_key, callback) => callback(() => true),
    scheduleSave() {},
    setStatus: text => status.push(text)
  })

  const originalWindow = globalThis.window
  globalThis.window = {
    location: { pathname: "/documents/new" },
    sessionStorage: { getItem: () => "tab-1", setItem: () => {} },
    // Turbo Drive visits create no navigation entries, so this entry is the
    // stale one from the initial full page load — exactly what used to wipe
    // the draft on every Turbo revisit.
    performance: { getEntriesByType: () => [{ type: "navigate" }] }
  }

  try {
    controller.connect()
    for (let i = 0; i < 50 && sourceField.value === ""; i++) await Promise.resolve()

    assert.deepEqual(deletedKeys, [])
    assert.equal(sourceField.value, "# Unsent new draft")
    assert.deepEqual(sourceField.dispatched, ["input"])
    assert.deepEqual(status, ["Recovered unsent changes"])
  } finally {
    globalThis.window = originalWindow
  }
})

test("new-work drafts older than a week are discarded instead of restored", async () => {
  const sourceField = {
    name: "document[source]",
    value: "",
    dispatched: [],
    dispatchEvent(event) { this.dispatched.push(event.type) }
  }
  const deletedKeys = []
  const status = []
  const controller = new autosave.default()
  Object.assign(controller, {
    active: true,
    isNewWork: true,
    localDraftKey: "document:new:/documents/new:tab-1",
    legacyLocalDraftKey: "document:new:/documents/new",
    fieldTargets: [sourceField],
    snapshot: () => sourceField.value,
    readDraft: async () => ({
      key: "document:new:/documents/new:tab-1",
      snapshot: "# Ancient draft",
      values: ["# Ancient draft"],
      updatedAt: Date.now() - 8 * 24 * 60 * 60 * 1000
    }),
    deleteDraft: async (key, database, canDelete, expectedVersion) => {
      deletedKeys.push({ key, canDelete: canDelete(), expectedVersion })
      return true
    },
    scheduleSave() {},
    setStatus: text => status.push(text)
  })

  await controller.restoreLocalDraft()

  assert.equal(deletedKeys.length, 1)
  assert.equal(deletedKeys[0].key, "document:new:/documents/new:tab-1")
  assert.equal(deletedKeys[0].canDelete, true)
  assert.equal(deletedKeys[0].expectedVersion.snapshot, "# Ancient draft")
  assert.deepEqual(deletedKeys[0].expectedVersion.values, ["# Ancient draft"])
  assert.equal(deletedKeys[0].expectedVersion.updatedAt < deletedKeys[0].expectedVersion.expiresBefore, true)
  assert.equal(sourceField.value, "")
  assert.deepEqual(sourceField.dispatched, [])
  assert.deepEqual(status, [])
})

test("locked new-work restore expiry cleanup compares the complete stored draft", async () => {
  const session = {}
  const key = `document:new:/documents/new:${Date.now()}:expiry-after-read`
  const initialRecord = { key, snapshot: "# Fresh on read", values: ["# Fresh on read"], updatedAt: Date.now() }
  const expiredRecord = {
    key,
    snapshot: "# Expired while waiting",
    values: ["# Expired while waiting", "metadata"],
    updatedAt: Date.now() - 8 * 24 * 60 * 60 * 1000
  }
  const sourceField = { name: "document[source]", value: "", dispatchEvent() {} }
  const editorHost = { editorController: {} }
  let readCount = 0
  let deleteExpected
  const controller = new autosave.default()
  Object.assign(controller, {
    active: true,
    flow: session,
    isNewWork: true,
    localDraftKey: key,
    legacyLocalDraftKey: null,
    database: Promise.resolve(null),
    element: { querySelector: () => editorHost },
    fieldTargets: [sourceField],
    snapshot: () => sourceField.value,
    readDraft: async () => (++readCount === 1 ? initialRecord : expiredRecord),
    withDraftWriteLock: async (draftKey, callback) => callback(() => true),
    deleteDraftLocked: async (draftKey, database, canDelete, expectedVersion) => {
      assert.equal(draftKey, key)
      assert.equal(canDelete(), true)
      deleteExpected = expectedVersion
      return true
    }
  })

  await controller.restoreLocalDraft(session)

  assert.equal(readCount, 2)
  assert.deepEqual(deleteExpected.values, expiredRecord.values)
  assert.equal(deleteExpected.snapshot, expiredRecord.snapshot)
  assert.equal(sourceField.value, "")
})

test("new-work restore adopts a legacy global draft once", async () => {
  const sourceField = {
    name: "document[source]",
    value: "",
    dispatched: [],
    dispatchEvent(event) { this.dispatched.push(event.type) }
  }
  const editorHost = { editorController: {}, dataset: {} }
  const sessionKey = "document:new:/documents/new:tab-1"
  const legacyKey = "document:new:/documents/new"
  const reads = []
  const written = []
  const deletedKeys = []
  const status = []
  const legacyRecord = { key: legacyKey, snapshot: "# Legacy draft", values: ["# Legacy draft"], updatedAt: Date.now() }
  let adoptedTarget = null
  const controller = new autosave.default()
  Object.assign(controller, {
    active: true,
    isNewWork: true,
    localDraftKey: sessionKey,
    legacyLocalDraftKey: legacyKey,
    element: { querySelector: () => editorHost },
    fieldTargets: [sourceField],
    snapshot: () => sourceField.value,
    readDraft: async key => {
      reads.push(key)
      if (key === sessionKey) return adoptedTarget
      return legacyRecord
    },
    writeDraftInOrder: async record => {
      written.push(record)
      adoptedTarget = record
      return true
    },
    withDraftWriteLock: (_key, callback) => callback(() => true),
    deleteDraft: async key => { deletedKeys.push(key); return true },
    scheduleSave() {},
    setStatus: text => status.push(text)
  })

  await controller.restoreLocalDraft()

  assert.deepEqual(reads, [sessionKey, legacyKey, sessionKey, sessionKey])
  assert.equal(sourceField.value, "# Legacy draft")
  assert.deepEqual(status, ["Recovered unsent changes"])
  assert.deepEqual(written.map(record => record.key), [sessionKey])
  assert.deepEqual(deletedKeys, [legacyKey])
})

test("shared legacy drafts are offered for explicit recovery without changing fields or scheduling saves", async () => {
  const session = {}
  const tabKey = "document:new:/documents/new:tab-1"
  const legacyKey = "document:new:/documents/new"
  const sharedKey = `${legacyKey}:shared`
  const sourceField = {
    name: "document[source]",
    value: "",
    dispatched: [],
    dispatchEvent(event) { this.dispatched.push(event.type) }
  }
  const sharedRecord = { key: sharedKey, snapshot: "# Shared draft", values: ["# Shared draft"], updatedAt: Date.now() }
  const target = { hidden: true, disabled: false }
  const records = new Map([[sharedKey, sharedRecord]])
  const calls = []
  let writes = 0
  let deletes = 0
  let scheduledSaves = 0
  const controller = new autosave.default()
  Object.assign(controller, {
    active: true,
    flow: session,
    isNewWork: true,
    localDraftKey: tabKey,
    legacyLocalDraftKey: legacyKey,
    sharedLegacyLocalDraftKey: sharedKey,
    database: Promise.resolve(null),
    element: { querySelector: () => null },
    fieldTargets: [sourceField],
    hasSharedDraftRecoveryTarget: true,
    sharedDraftRecoveryTarget: target,
    snapshot: () => sourceField.value,
    readDraft: async key => {
      calls.push(key)
      return records.get(key) || null
    },
    writeDraftInOrder: async () => { writes += 1; return true },
    deleteDraft: async () => { deletes += 1; return true },
    scheduleSave: () => { scheduledSaves += 1 },
    setStatus() {}
  })

  await controller.restoreLocalDraft()

  assert.equal(target.hidden, false, "the shared draft appears as an explicit action")
  assert.equal(sourceField.value, "", "the shared draft is not restored automatically")
  assert.deepEqual(sourceField.dispatched, [])
  assert.equal(writes, 0)
  assert.equal(deletes, 0)
  assert.equal(scheduledSaves, 0)
  assert.ok(calls.includes(sharedKey))
})

test("shared-draft recovery reports a record that expires after the action is offered", async () => {
  const session = {}
  const sharedKey = "document:new:/documents/new:shared-expired-after-offer"
  let now = Date.now()
  const previousNow = Date.now
  Date.now = () => now
  const sharedRecord = {
    key: sharedKey,
    snapshot: "# Shared draft",
    values: ["# Shared draft"],
    updatedAt: now
  }
  const records = new Map([[sharedKey, sharedRecord]])
  const target = { hidden: true, disabled: false }
  const sourceField = { name: "document[source]", value: "" }
  const status = []
  const controller = new autosave.default()
  Object.assign(controller, {
    active: true,
    flow: session,
    isNewWork: true,
    localDraftKey: "document:new:/documents/new:tab-1",
    legacyLocalDraftKey: "document:new:/documents/new",
    sharedLegacyLocalDraftKey: sharedKey,
    database: Promise.resolve(null),
    element: { inert: false, querySelector: () => null },
    fieldTargets: [sourceField],
    hasSharedDraftRecoveryTarget: true,
    sharedDraftRecoveryTarget: target,
    snapshot: () => sourceField.value,
    readDraft: async key => records.get(key) || null,
    deleteDraft: async key => {
      records.delete(key)
      return true
    },
    setStatus: text => status.push(text)
  })

  try {
    assert.equal(await controller.offerSharedDraftRecovery(session), true)
    assert.equal(target.hidden, false)
    now += 7 * 24 * 60 * 60 * 1000 + 1
    assert.equal(await controller.recoverSharedDraft({ preventDefault() {} }), false)

    assert.equal(sourceField.value, "")
    assert.equal(records.has(sharedKey), false, "the expired source is retired with its version check")
    assert.equal(target.hidden, true)
    assert.equal(target.disabled, false)
    assert.deepEqual(status, ["Recovering previous draft…", "This shared draft expired and is no longer available."])
  } finally {
    Date.now = previousNow
  }
})

test("offering shared-draft recovery rechecks a fresh replacement after expiry cleanup", async () => {
  const session = {}
  const sharedKey = "document:new:/documents/new:shared-expired-replaced"
  const now = Date.now()
  const expiredRecord = {
    key: sharedKey,
    snapshot: "# Expired shared draft",
    values: ["# Expired shared draft"],
    updatedAt: now - 7 * 24 * 60 * 60 * 1000 - 1
  }
  const freshRecord = {
    key: sharedKey,
    snapshot: "# Fresh shared draft",
    values: ["# Fresh shared draft"],
    updatedAt: now
  }
  const records = new Map([[sharedKey, expiredRecord]])
  const target = { hidden: true, disabled: false }
  const controller = new autosave.default()
  Object.assign(controller, {
    active: true,
    flow: session,
    isNewWork: true,
    localDraftKey: `${sharedKey}:tab-1`,
    legacyLocalDraftKey: "document:new:/documents/new:legacy",
    sharedLegacyLocalDraftKey: sharedKey,
    database: Promise.resolve(null),
    hasSharedDraftRecoveryTarget: true,
    sharedDraftRecoveryTarget: target,
    snapshot: () => "",
    readDraft: async key => records.get(key) || null,
    deleteDraft: async (key, database, canDelete, expectedVersion) => {
      assert.equal(canDelete(), true)
      assert.equal(expectedVersion.expiresBefore > expiredRecord.updatedAt, true)
      records.set(key, freshRecord)
      return false
    }
  })

  assert.equal(await controller.offerSharedDraftRecovery(session), true)
  assert.equal(target.hidden, false)
})

test("explicit shared-draft recovery applies and verifies the tab draft before deleting the shared source", async () => {
  const session = {}
  const tabKey = "document:new:/documents/new:tab-1"
  const legacyKey = "document:new:/documents/new"
  const sharedKey = `${legacyKey}:shared`
  const sourceField = {
    name: "document[source]",
    value: "",
    dispatched: [],
    dispatchEvent(event) { this.dispatched.push(event.type) }
  }
  const sharedRecord = { key: sharedKey, snapshot: "# Shared draft", values: ["# Shared draft"], updatedAt: Date.now() }
  const records = new Map([[sharedKey, sharedRecord]])
  const target = { hidden: true, disabled: false }
  const status = []
  let scheduledSaves = 0
  const controller = new autosave.default()
  Object.assign(controller, {
    active: true,
    flow: session,
    isNewWork: true,
    localDraftKey: tabKey,
    legacyLocalDraftKey: legacyKey,
    sharedLegacyLocalDraftKey: sharedKey,
    database: Promise.resolve(null),
    element: { querySelector: () => null },
    fieldTargets: [sourceField],
    hasSharedDraftRecoveryTarget: true,
    sharedDraftRecoveryTarget: target,
    snapshot: () => sourceField.value,
    readDraft: async key => records.get(key) || null,
    writeDraftInOrder: async record => {
      records.set(record.key, record)
      return true
    },
    deleteDraft: async key => {
      assert.deepEqual(records.get(tabKey), { ...sharedRecord, key: tabKey }, "the tab copy is readable before source cleanup")
      assert.equal(sourceField.value, "# Shared draft", "the form has consumed the copy before source cleanup")
      records.delete(key)
      return true
    },
    withDraftWriteLock: (_key, callback) => callback(),
    scheduleSave: () => { scheduledSaves += 1 },
    setStatus: text => status.push(text)
  })

  await controller.restoreLocalDraft()
  assert.equal(target.hidden, false)
  await controller.recoverSharedDraft({ preventDefault() {} })

  assert.equal(records.has(sharedKey), false)
  assert.equal(records.get(tabKey).snapshot, "# Shared draft")
  assert.equal(sourceField.value, "# Shared draft")
  assert.deepEqual(sourceField.dispatched, ["input"])
  assert.equal(target.hidden, true)
  assert.equal(scheduledSaves, 1)
  assert.deepEqual(status, ["Recovering previous draft…", "Recovered unsent changes"])
})

test("explicit recovery verifies the destination before applying or retiring its source", async () => {
  const session = {}
  const tabKey = "document:new:/documents/new:tab-1"
  const sharedKey = "document:new:/documents/new:shared"
  const sharedRecord = {
    key: sharedKey,
    snapshot: "# Shared draft",
    values: ["# Shared draft"],
    updatedAt: Date.now()
  }
  const competingTarget = {
    key: tabKey,
    snapshot: "# Different tab draft",
    values: ["# Different tab draft"],
    updatedAt: Date.now() + 1
  }
  const records = new Map([[sharedKey, sharedRecord]])
  const sourceField = { name: "document[source]", value: "" }
  const target = { hidden: false, disabled: false }
  const status = []
  let destinationReads = 0
  let deletes = 0
  const controller = new autosave.default()
  Object.assign(controller, {
    active: true,
    flow: session,
    isNewWork: true,
    localDraftKey: tabKey,
    sharedLegacyLocalDraftKey: sharedKey,
    database: Promise.resolve(null),
    element: { inert: false, querySelector: () => null },
    fieldTargets: [sourceField],
    hasSharedDraftRecoveryTarget: true,
    sharedDraftRecoveryTarget: target,
    snapshot: () => sourceField.value,
    readDraft: async key => {
      if (key === tabKey) {
        destinationReads += 1
        return records.get(key) || null
      }
      return records.get(key) || null
    },
    writeDraftInOrder: async record => {
      records.set(record.key, record)
      records.set(tabKey, competingTarget)
      return true
    },
    deleteDraft: async () => { deletes += 1; return true },
    setStatus: text => status.push(text)
  })

  const recovered = await controller.recoverSharedDraft({ preventDefault() {} })

  assert.equal(recovered, false)
  assert.equal(destinationReads, 1, "recovery re-reads the tab destination after its write completes")
  assert.equal(sourceField.value, "", "a competing destination is never applied to the form")
  assert.equal(records.get(sharedKey), sharedRecord, "the shared source remains available after verification fails")
  assert.equal(records.get(tabKey), competingTarget)
  assert.equal(deletes, 0)
  assert.equal(target.hidden, false)
  assert.equal(target.disabled, false)
  assert.deepEqual(status, ["Recovering previous draft…", "Draft recovery failed; the saved draft is still available."])
})

test("a form edit before shared-draft application leaves the source recoverable", async () => {
  const session = {}
  const tabKey = "document:new:/documents/new:tab-1"
  const sharedKey = "document:new:/documents/new:shared"
  const sharedRecord = { key: sharedKey, snapshot: "# Shared draft", values: ["# Shared draft"], updatedAt: Date.now() }
  const records = new Map([[sharedKey, sharedRecord]])
  const sourceField = { name: "document[source]", value: "" }
  const controller = new autosave.default()
  Object.assign(controller, {
    active: true,
    flow: session,
    isNewWork: true,
    localDraftKey: tabKey,
    element: { querySelector: () => null },
    fieldTargets: [sourceField],
    snapshot: () => sourceField.value,
    readDraft: async key => records.get(key) || null,
    writeDraftInOrder: async record => {
      records.set(record.key, record)
      return true
    },
    withDraftWriteLock: (_key, callback) => callback(() => true),
    deleteDraft: async key => {
      records.delete(key)
      return true
    }
  })

  const recovered = await controller.adoptLegacyDraft(session, {
    draftKey: tabKey,
    legacyDraftKey: sharedKey,
    requireRecoverableDestination: true
  })
  assert.ok(recovered)
  assert.equal(records.has(sharedKey), true, "copying leaves the shared source available until restore succeeds")

  sourceField.value = "# New edit before restore"
  await controller.restoreLocalDraft(session, recovered, "")
  assert.equal(sourceField.value, "# New edit before restore")
  assert.equal(records.has(sharedKey), true, "a skipped restore cannot retire the source copy")
  assert.equal(records.get(tabKey).snapshot, "# Shared draft")

  records.set(tabKey, { key: tabKey, snapshot: sourceField.value, values: [sourceField.value], updatedAt: Date.now() + 1 })
  assert.equal(records.has(sharedKey), true, "later autosave replacement still leaves the source recoverable")
})

test("failed explicit shared-draft copy leaves the legacy record available and does not restore it", async () => {
  const session = {}
  const tabKey = "document:new:/documents/new:tab-1"
  const legacyKey = "document:new:/documents/new"
  const sharedKey = `${legacyKey}:shared`
  const sourceField = { name: "document[source]", value: "" }
  const sharedRecord = { key: sharedKey, snapshot: "# Shared draft", values: ["# Shared draft"], updatedAt: Date.now() }
  const records = new Map([[sharedKey, sharedRecord]])
  const target = { hidden: true, disabled: false }
  const status = []
  let deletes = 0
  const controller = new autosave.default()
  Object.assign(controller, {
    active: true,
    flow: session,
    isNewWork: true,
    localDraftKey: tabKey,
    legacyLocalDraftKey: legacyKey,
    sharedLegacyLocalDraftKey: sharedKey,
    database: Promise.resolve(null),
    element: { querySelector: () => null },
    fieldTargets: [sourceField],
    hasSharedDraftRecoveryTarget: true,
    sharedDraftRecoveryTarget: target,
    snapshot: () => sourceField.value,
    readDraft: async key => records.get(key) || null,
    writeDraftInOrder: async () => false,
    deleteDraft: async () => { deletes += 1; return true },
    setStatus: text => status.push(text)
  })

  await controller.restoreLocalDraft()
  await controller.recoverSharedDraft({ preventDefault() {} })

  assert.equal(records.get(sharedKey), sharedRecord)
  assert.equal(records.has(tabKey), false)
  assert.equal(sourceField.value, "")
  assert.equal(deletes, 0)
  assert.equal(target.hidden, false)
  assert.equal(target.disabled, false)
  assert.deepEqual(status, ["Recovering previous draft…", "Draft recovery failed; the saved draft is still available."])
})

test("Create submission waits until explicit shared-draft recovery finishes restoring the form", async () => {
  const session = {}
  const restoreStarted = deferred()
  const releaseRestore = deferred()
  const record = { key: "document:new:/documents/new:tab-1", snapshot: "# Shared", values: ["# Shared"] }
  const target = { hidden: false, disabled: false }
  const statuses = []
  let sharedSourceDeleted = false
  let cleanupCalls = 0
  const form = {
    inert: false,
    dispatchEvent() {},
    querySelector: () => null
  }
  const controller = new autosave.default()
  Object.assign(controller, {
    active: true,
    flow: session,
    isNewWork: true,
    saveEnabledValue: false,
    localDraftKey: record.key,
    sharedLegacyLocalDraftKey: "document:new:/documents/new:shared",
    element: form,
    fieldTargets: [],
    hasSharedDraftRecoveryTarget: true,
    sharedDraftRecoveryTarget: target,
    snapshot: () => "",
    adoptLegacyDraft: async () => {
      return record
    },
    restoreLocalDraft: async () => {
      restoreStarted.resolve()
      await releaseRestore.promise
      sharedSourceDeleted = true
    },
    clearDraftAfterSuccessfulSubmit() { cleanupCalls += 1 },
    setStatus: text => statuses.push(text)
  })

  const recovery = controller.recoverSharedDraft({ preventDefault() {} })
  await restoreStarted.promise
  assert.equal(sharedSourceDeleted, false, "the shared source remains until restoration applies the copy")
  assert.equal(form.inert, true, "the form remains blocked while recovery is restoring the copied record")

  const submit = { prevented: false, stopped: false, preventDefault() { this.prevented = true }, stopImmediatePropagation() { this.stopped = true } }
  controller.submit(submit)
  assert.equal(submit.prevented, true)
  assert.equal(submit.stopped, true)
  assert.equal(cleanupCalls, 0, "successful-submit cleanup cannot remove the only tab copy before restoration")
  assert.ok(statuses.includes("Finish recovering the previous draft before saving."))

  releaseRestore.resolve()
  assert.equal(await recovery, true)
  assert.equal(sharedSourceDeleted, true)
  assert.equal(form.inert, false)
  assert.equal(controller.sharedDraftRecoveryInProgress, false)
  const retrySubmit = { prevented: false, stopImmediatePropagation() {}, preventDefault() { this.prevented = true } }
  controller.submit(retrySubmit)
  assert.equal(retrySubmit.prevented, false)
  assert.equal(cleanupCalls, 1, "Create can proceed normally after recovery completes")
})

test("disconnect keeps the database open until explicit shared-draft recovery settles", async () => {
  const session = {}
  const adoptionStarted = deferred()
  const releaseAdoption = deferred()
  const target = { hidden: false, disabled: false }
  let closed = 0
  const form = { inert: false, querySelector: () => null }
  const controller = new autosave.default()
  Object.assign(controller, {
    active: true,
    flow: session,
    isNewWork: true,
    localDraftKey: "document:new:/documents/new:tab-1",
    sharedLegacyLocalDraftKey: "document:new:/documents/new:shared",
    database: Promise.resolve({ close() { closed += 1 } }),
    element: form,
    fieldTargets: [],
    hasSharedDraftRecoveryTarget: true,
    sharedDraftRecoveryTarget: target,
    snapshot: () => "",
    adoptLegacyDraft: async () => {
      adoptionStarted.resolve()
      return releaseAdoption.promise
    },
    setStatus() {}
  })

  const recovery = controller.recoverSharedDraft({ preventDefault() {} })
  await adoptionStarted.promise
  controller.disconnect()
  assert.equal(form.inert, false, "disconnect restores the cached form input state")
  assert.equal(closed, 0, "disconnect waits for recovery's IndexedDB work")

  releaseAdoption.resolve(null)
  assert.equal(await recovery, false)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(closed, 1)
})

test("new-work draft keys are scoped per browser tab", async () => {
  const connectWithToken = (token) => {
    const readKeys = []
    const controller = new autosave.default()
    Object.assign(controller, {
      element: { querySelector: () => null },
      fieldTargets: [],
      hasWorkKindValue: true,
      workKindValue: "document",
      hasWorkIdValue: false,
      openDatabase: () => null,
      createSession: () => ({ dispose() {} }),
      attachSessionToEditor() {},
      snapshot: () => "",
      readDraft: async key => { readKeys.push(key); return null }
    })
    globalThis.window = {
      location: { pathname: "/documents/new" },
      sessionStorage: { getItem: () => token, setItem: () => {} }
    }
    controller.connect()
    return { controller, readKeys }
  }

  const originalWindow = globalThis.window
  try {
    const first = connectWithToken("tab-1")
    const second = connectWithToken("tab-2")
    const again = connectWithToken("tab-1")

    assert.equal(first.controller.localDraftKey, "document:new:/documents/new:tab-1")
    assert.equal(second.controller.localDraftKey, "document:new:/documents/new:tab-2")
    assert.equal(again.controller.localDraftKey, "document:new:/documents/new:tab-1")
    await Promise.all([
      first.controller.restorePromise,
      second.controller.restorePromise,
      again.controller.restorePromise
    ])
    assert.deepEqual(first.readKeys, ["document:new:/documents/new:tab-1", "document:new:/documents/new"])
    assert.deepEqual(second.readKeys, ["document:new:/documents/new:tab-2", "document:new:/documents/new"])
    assert.deepEqual(again.readKeys, ["document:new:/documents/new:tab-1", "document:new:/documents/new"])
  } finally {
    globalThis.window = originalWindow
  }
})

test("new-work drafts use an isolated page key when session storage throws", () => {
  const controller = new autosave.default()
  Object.assign(controller, {
    element: { querySelector: () => null },
    fieldTargets: [],
    hasWorkKindValue: true,
    workKindValue: "document",
    hasWorkIdValue: false,
    openDatabase: () => null,
    createSession: () => ({ dispose() {} }),
    attachSessionToEditor() {},
    snapshot: () => "",
    readDraft: async () => null
  })

  const originalWindow = globalThis.window
  globalThis.window = {
    location: { pathname: "/documents/new" },
    sessionStorage: {
      getItem: () => { throw new Error("denied") },
      setItem: () => { throw new Error("denied") }
    }
  }

  try {
    controller.connect()
    assert.match(controller.localDraftKey, /^document:new:\/documents\/new:(?!shared$).+/)
  } finally {
    globalThis.window = originalWindow
  }
})

function submitFixture() {
  const listeners = new Map()
  const deletedKeys = []
  const form = {
    addEventListener(type, listener) {
      const handlers = listeners.get(type) || []
      handlers.push(listener)
      listeners.set(type, handlers)
    },
    removeEventListener(type, listener) {
      const handlers = listeners.get(type) || []
      const index = handlers.indexOf(listener)
      if (index >= 0) handlers.splice(index, 1)
      if (handlers.length === 0) listeners.delete(type)
    },
    dispatch(type, event) { for (const listener of listeners.get(type) || []) listener(event) }
  }
  const controller = new autosave.default()
  Object.assign(controller, {
    element: form,
    saveEnabledValue: false,
    localDraftKey: "document:new:/documents/new:tab-1",
    deleteDraft: async key => { deletedKeys.push(key); return true }
  })
  return { controller, form, listeners, deletedKeys }
}

test("submit clears the new-work draft only after a successful create", () => {
  const originalWindow = globalThis.window
  globalThis.window = { Turbo: {} }

  try {
    const failed = submitFixture()
    failed.controller.submit({})
    assert.deepEqual(failed.deletedKeys, [])
    assert.equal(failed.listeners.get("turbo:submit-end").length, 1)
    const failedSubmission = {}
    failed.form.dispatch("turbo:submit-start", { detail: { formSubmission: failedSubmission } })
    failed.form.dispatch("turbo:submit-end", { detail: { success: false, formSubmission: failedSubmission } })
    assert.deepEqual(failed.deletedKeys, [])

    const succeeded = submitFixture()
    succeeded.controller.submit({})
    const successfulSubmission = {}
    succeeded.form.dispatch("turbo:submit-start", { detail: { formSubmission: successfulSubmission } })
    succeeded.form.dispatch("turbo:submit-end", { detail: { success: true, formSubmission: successfulSubmission } })
    assert.deepEqual(succeeded.deletedKeys, ["document:new:/documents/new:tab-1"])
  } finally {
    globalThis.window = originalWindow
  }
})

test("a failed Create keeps its captured recovery write when storage finishes later", async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { Turbo: {} }
  })
  const fixture = submitFixture()
  const field = { value: "# Draft for failed Create" }
  const records = new Map()
  let releaseWrite
  const writeGate = new Promise(resolve => { releaseWrite = resolve })
  Object.assign(fixture.controller, {
    fieldTargets: [field],
    flow: {},
    writeDraftInOrder: async record => {
      await writeGate
      records.set(record.key, record)
      return true
    }
  })

  try {
    const pendingWrite = fixture.controller.persistLocalDraft()
    fixture.controller.submit({})
    const pendingSubmitEnd = fixture.controller.pendingSubmitEnd
    const submission = {}
    fixture.form.dispatch("turbo:submit-start", { detail: { formSubmission: submission } })
    fixture.form.dispatch("turbo:submit-end", { detail: { success: false, formSubmission: submission } })

    releaseWrite()
    assert.equal(await pendingWrite, true)
    await pendingSubmitEnd
    assert.equal(records.get(fixture.controller.localDraftKey).snapshot, "# Draft for failed Create")
    assert.deepEqual(fixture.deletedKeys, [], "failed Create leaves the completed recovery write intact")
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("a failed superseded create attempt does not consume the later cleanup listener", async () => {
  const originalWindow = globalThis.window
  globalThis.window = { Turbo: {} }

  try {
    const fixture = submitFixture()
    const firstSubmission = {}
    const secondSubmission = {}
    const field = { value: "# First draft" }
    fixture.controller.fieldTargets = [field]
    fixture.controller.deleteDraft = async (key, database, canDelete, expectedVersion) => {
      fixture.deletedKeys.push({ key, expectedVersion })
      return true
    }

    fixture.controller.submit({})
    fixture.form.dispatch("turbo:submit-start", { detail: { formSubmission: firstSubmission } })
    field.value = "# Second draft"
    fixture.controller.submit({})
    fixture.form.dispatch("turbo:submit-start", { detail: { formSubmission: secondSubmission } })
    assert.equal(fixture.listeners.get("turbo:submit-end").length, 1)

    fixture.form.dispatch("turbo:submit-end", { detail: { success: false, formSubmission: firstSubmission } })
    await Promise.resolve()
    assert.deepEqual(fixture.deletedKeys, [])

    fixture.form.dispatch("turbo:submit-end", { detail: { success: true, formSubmission: secondSubmission } })
    await Promise.resolve()
    assert.equal(fixture.deletedKeys.length, 1)
    assert.equal(fixture.deletedKeys[0].key, "document:new:/documents/new:tab-1")
    assert.equal(fixture.deletedKeys[0].expectedVersion.snapshot, "# Second draft")
    assert.ok(fixture.deletedKeys[0].expectedVersion.updatedAt > 0)
  } finally {
    globalThis.window = originalWindow
  }
})

test("submit without Turbo clears immediately", () => {
  const originalWindow = globalThis.window
  globalThis.window = {}

  try {
    const { controller, listeners, deletedKeys } = submitFixture()
    controller.submit({})
    assert.deepEqual(deletedKeys, ["document:new:/documents/new:tab-1"])
    assert.deepEqual(Object.keys(listeners), [])
  } finally {
    globalThis.window = originalWindow
  }
})

test("a delayed autosave cleanup cannot delete the reconnected session draft", async () => {
  const removal = deferred()
  let markRemovalStarted
  const removalStarted = new Promise(resolve => { markRemovalStarted = resolve })
  const oldSession = {}
  const newSession = {}
  const removed = []
  const oldDatabase = Promise.resolve({ id: "old database" })
  const sourceField = { value: "# Saved version" }
  const controller = new autosave.default()
  Object.assign(controller, {
    active: true,
    flow: oldSession,
    fieldTargets: [sourceField],
    localDraftKey: "document:new:/documents/new:tab-1",
    database: oldDatabase,
    hasSavedSinceConnect: true,
    setStatus() {},
    deleteDraft: async (key, database, canDelete, expectedSnapshot) => {
      markRemovalStarted({ key, database, expectedSnapshot })
      await removal.promise
      if (canDelete()) removed.push(key)
      return true
    }
  })

  controller.handleSaveState("Saved", { dirty: false, conflict: false }, oldSession)
  const started = await removalStarted
  controller.flow = newSession
  controller.localDraftKey = "document:new:/documents/new:tab-1"
  sourceField.value = "# New edit"
  controller.database = Promise.resolve({ id: "new database" })
  removal.resolve()
  await new Promise(resolve => setTimeout(resolve, 0))

  assert.equal(started.key, "document:new:/documents/new:tab-1")
  assert.equal(started.database, oldDatabase)
  assert.equal(started.expectedSnapshot, "# Saved version")
  assert.deepEqual(removed, [])
})

test("a delayed successful submit cleanup preserves a newer reconnected draft", async () => {
  const removal = deferred()
  let markRemovalStarted
  const removalStarted = new Promise(resolve => { markRemovalStarted = resolve })
  const listeners = new Map()
  const oldSession = {}
  const newSession = {}
  let storedRecord = {
    snapshot: "# Submitted version",
    requestUpdatedAt: 100
  }
  const oldDatabase = Promise.resolve({ id: "old database" })
  const sourceField = { value: "# Submitted version" }
  const form = {
    addEventListener(name, handler) { listeners.set(name, handler) },
    removeEventListener(name, handler) {
      if (listeners.get(name) === handler) listeners.delete(name)
    }
  }
  const controller = new autosave.default()
  Object.assign(controller, {
    element: form,
    flow: oldSession,
    fieldTargets: [sourceField],
    localDraftKey: "document:new:/documents/new:tab-1",
    database: oldDatabase,
    deleteDraft: async (key, database, canDelete, expectedVersion) => {
      markRemovalStarted({ key, database, canDelete: canDelete(), expectedVersion })
      await removal.promise
      if (canDelete() && storedRecord.requestUpdatedAt <= expectedVersion.updatedAt) storedRecord = null
      return true
    }
  })
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", { configurable: true, value: { Turbo: {} } })

  try {
    controller.clearDraftAfterSuccessfulSubmit()
    const pendingSubmitEnd = controller.pendingSubmitEnd
    controller.flow = newSession
    controller.localDraftKey = "document:new:/documents/new:tab-1"
    sourceField.value = "# New draft"
    controller.database = Promise.resolve({ id: "new database" })
    const formSubmission = {}
    listeners.get("turbo:submit-start")({ detail: { formSubmission } })
    listeners.get("turbo:submit-end")({ detail: { success: true, formSubmission } })
    const started = await removalStarted
    assert.equal(started.key, "document:new:/documents/new:tab-1")
    assert.equal(started.database, oldDatabase)
    assert.equal(started.expectedVersion.snapshot, "# Submitted version")
    assert.ok(started.expectedVersion.updatedAt > 0)
    assert.equal(started.canDelete, true, "request-time comparison protects the reconnected session's newer copy")
    storedRecord = {
      snapshot: "# New draft",
      requestUpdatedAt: started.expectedVersion.updatedAt + 1
    }
    removal.resolve()
    await pendingSubmitEnd
    assert.equal(storedRecord.snapshot, "# New draft")
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("persisted form submit waits for pending editor writes and a forced flush", async () => {
  let releaseFlush
  const flushGate = new Promise(resolve => { releaseFlush = resolve })
  const submitted = []
  let submitEnd
  const form = {
    inert: false,
    addEventListener(name, handler) { if (name === "turbo:submit-end") submitEnd = handler },
    removeEventListener() {},
    requestSubmit(submitter) { submitted.push(submitter) },
    dispatchEvent() {}
  }
  const submitter = { name: "save" }
  const controller = new autosave.default()
  Object.assign(controller, {
    element: form,
    active: true,
    saveEnabledValue: true,
    pendingSubmitWasInert: null,
    flow: {
      hasPendingEditorEdits: true,
      saving: false,
      dirty: true,
      pause() {},
      flush(options) {
        assert.deepEqual(options, { force: true })
        return flushGate
      }
    }
  })
  let prevented = false
  let stopped = false
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", { configurable: true, value: { Turbo: {} } })

  try {
    controller.submit({
      submitter,
      preventDefault() { prevented = true },
      stopImmediatePropagation() { stopped = true }
    })

    assert.equal(prevented, true)
    assert.equal(stopped, true)
    assert.equal(form.inert, true)
    assert.deepEqual(submitted, [])
    controller.flow.hasPendingEditorEdits = false
    controller.flow.dirty = false
    releaseFlush({ kind: "saved" })
    await flushGate
    await new Promise(resolve => setTimeout(resolve, 0))

    assert.deepEqual(submitted, [submitter])
    assert.equal(form.inert, true, "editor input remains blocked until Turbo finishes the submit")
    submitEnd()
    assert.equal(form.inert, false)
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("pending editor submit replays when the original submit has no button", async () => {
  let releaseFlush
  const flushGate = new Promise(resolve => { releaseFlush = resolve })
  const submitCalls = []
  const form = {
    inert: false,
    requestSubmit(...args) { submitCalls.push(args) },
    dispatchEvent() {}
  }
  const controller = new autosave.default()
  Object.assign(controller, {
    element: form,
    active: true,
    saveEnabledValue: true,
    pendingSubmitWasInert: null,
    flow: {
      hasPendingEditorEdits: true,
      saving: false,
      dirty: true,
      pause() {},
      flush: () => flushGate
    }
  })
  controller.submit({ preventDefault() {}, stopImmediatePropagation() {} })
  controller.flow.hasPendingEditorEdits = false
  controller.flow.dirty = false
  releaseFlush({ kind: "saved" })
  await flushGate
  await new Promise(resolve => setTimeout(resolve, 0))

  assert.deepEqual(submitCalls, [[]], "requestSubmit is called without an invalid null submitter")
})

test("an older flush cannot cancel a newer submit from the same session", async () => {
  const oldFlush = deferred()
  const newFlush = deferred()
  const submitted = []
  const form = submitForm(submitted)
  const flow = {
    hasPendingEditorEdits: false,
    saving: true,
    dirty: true,
    pause() {},
    resume() {},
    flush: (() => {
      const flushes = [oldFlush, newFlush]
      return () => flushes.shift().promise
    })()
  }
  const controller = new autosave.default()
  Object.assign(controller, {
    element: form,
    active: true,
    saveEnabledValue: true,
    pendingSubmitWasInert: null,
    flow
  })

  controller.submit(submitEvent({ name: "old-save" }))
  const newSubmitter = { name: "new-save" }
  controller.submit(submitEvent(newSubmitter))
  oldFlush.reject(new Error("older flush failed"))
  await oldFlush.promise.catch(() => {})
  await new Promise(resolve => setTimeout(resolve, 0))

  assert.equal(controller.pendingSubmit, newSubmitter)
  assert.equal(controller.pendingSubmitActive, true)
  assert.deepEqual(submitted, [])

  flow.saving = false
  flow.dirty = false
  newFlush.resolve({ kind: "saved" })
  await newFlush.promise
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(submitted, [newSubmitter])
})

test("a failed editor replacement reports why a pending submit was cancelled", async () => {
  const error = new Error("The editor change could not be applied.")
  const submitted = []
  const statuses = []
  const form = submitForm(submitted)
  const controller = new autosave.default()
  Object.assign(controller, {
    element: form,
    active: true,
    saveEnabledValue: true,
    pendingSubmitWasInert: null,
    setStatus: text => statuses.push(text),
    flow: {
      hasPendingEditorEdits: false,
      saving: true,
      dirty: true,
      pause() {},
      resume() {},
      flush: async () => ({ kind: "failed", error })
    }
  })

  controller.submit(submitEvent({ name: "save" }))
  await new Promise(resolve => setTimeout(resolve, 0))

  assert.equal(controller.pendingSubmitActive, false)
  assert.equal(controller.lastSaveError, error)
  assert.deepEqual(statuses, [error.message])
  assert.deepEqual(submitted, [])
})

test("reconnect restores pending submit input before resetting its saved inert state", () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: { pathname: "/documents/new" } }
  })
  const form = { inert: true }
  const controller = new autosave.default()
  Object.assign(controller, {
    element: form,
    pendingSubmitWasInert: false,
    hasConflictTarget: false,
    hasWorkKindValue: false,
    hasWorkIdValue: false,
    hasWorkIdentityValue: false,
    newWorkDraftToken: () => "tab-1",
    openDatabase: () => null,
    createSession: () => ({}),
    attachSessionToEditor() {},
    restoreLocalDraft: () => Promise.resolve()
  })

  try {
    controller.connect()

    assert.equal(form.inert, false)
    assert.equal(controller.pendingSubmitWasInert, null)
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("Turbo caches deferred-submit forms after restoring their input state", () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document")
  const documentListeners = new Map()
  const document = {
    addEventListener(name, handler) { documentListeners.set(name, handler) },
    removeEventListener(name, handler) {
      if (documentListeners.get(name) === handler) documentListeners.delete(name)
    }
  }
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: { pathname: "/documents/new" } }
  })
  Object.defineProperty(globalThis, "document", { configurable: true, value: document })
  const controllerFor = form => {
    const controller = new autosave.default()
    Object.assign(controller, {
      element: form,
      hasConflictTarget: false,
      hasWorkKindValue: false,
      hasWorkIdValue: false,
      hasWorkIdentityValue: false,
      newWorkDraftToken: () => "tab-1",
      openDatabase: () => null,
      createSession: () => ({ dispose() {} }),
      attachSessionToEditor() {},
      restoreLocalDraft: () => Promise.resolve()
    })
    return controller
  }

  try {
    const form = {
      inert: false,
      querySelector: () => null,
      cloneNode() { return { inert: this.inert, querySelector: () => null } }
    }
    const controller = controllerFor(form)
    controller.connect()
    controller.holdPendingSubmitInput()
    assert.equal(form.inert, true)

    documentListeners.get("turbo:before-cache")()
    const cachedForm = form.cloneNode()
    assert.equal(cachedForm.inert, false)

    controller.disconnect()
    assert.equal(documentListeners.has("turbo:before-cache"), false)

    const restoredController = controllerFor(cachedForm)
    restoredController.connect()
    assert.equal(cachedForm.inert, false, "a fresh controller sees the state cloned by Turbo")
    restoredController.disconnect()
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument)
    else delete globalThis.document
  }
})

test("Turbo before-cache cancels a pending create instead of replaying it during navigation", async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document")
  const documentListeners = new Map()
  const document = {
    addEventListener(name, handler) { documentListeners.set(name, handler) },
    removeEventListener(name, handler) {
      if (documentListeners.get(name) === handler) documentListeners.delete(name)
    }
  }
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { Turbo: {}, location: { pathname: "/documents/new" } }
  })
  Object.defineProperty(globalThis, "document", { configurable: true, value: document })
  const editorEdits = deferred()
  const submitted = []
  const form = submitForm(submitted)
  let paused = false
  let scheduledSaves = 0
  let noteChanges = 0
  const flow = {
    hasPendingEditorEdits: true,
    pause() { paused = true },
    resume() { paused = false; if (this.dirty) scheduledSaves += 1 },
    noteChange() { noteChanges += 1; if (!paused) scheduledSaves += 1 },
    waitForPendingEdits: () => editorEdits.promise.then(() => {
      flow.hasPendingEditorEdits = false
      flow.noteChange()
    }),
    dispose() {}
  }

  try {
    const controller = connectAutosaveForSubmit(form, flow, false)
    controller.submit(submitEvent({ name: "create" }))
    assert.equal(form.inert, true)

    documentListeners.get("turbo:before-cache")()
    assert.equal(form.inert, false)
    assert.equal(controller.pendingSubmitActive, false)
    assert.equal(paused, true)

    editorEdits.resolve()
    await editorEdits.promise
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(submitted, [])
    assert.equal(noteChanges, 1, "the completed replacement still records its edit")
    assert.equal(scheduledSaves, 0, "the save-disabled cached form does not schedule an autosave")
    controller.disconnect()
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument)
    else delete globalThis.document
  }
})

test("new-work submit waits for pending editor writes without autosaving", async () => {
  let releaseEdit
  const editGate = new Promise(resolve => { releaseEdit = resolve })
  const submitted = []
  let submitEnd
  const form = {
    inert: false,
    addEventListener(name, handler) { if (name === "turbo:submit-end") submitEnd = handler },
    removeEventListener() {},
    requestSubmit(submitter) { submitted.push(submitter) },
    dispatchEvent() {}
  }
  const submitter = { name: "create" }
  const controller = new autosave.default()
  let flushCount = 0
  Object.assign(controller, {
    element: form,
    active: true,
    saveEnabledValue: false,
    pendingSubmitWasInert: null,
    flow: {
      hasPendingEditorEdits: true,
      saving: false,
      dirty: true,
      pause() {},
      flush() { flushCount += 1 },
      waitForPendingEdits: () => editGate
    }
  })
  let prevented = false
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", { configurable: true, value: { Turbo: {} } })

  try {
    controller.submit({
      submitter,
      preventDefault() { prevented = true },
      stopImmediatePropagation() {}
    })

    assert.equal(prevented, true)
    assert.equal(form.inert, true)
    assert.deepEqual(submitted, [])
    controller.flow.hasPendingEditorEdits = false
    releaseEdit()
    await editGate
    await new Promise(resolve => setTimeout(resolve, 0))

    assert.deepEqual(submitted, [submitter])
    assert.equal(flushCount, 0)
    assert.equal(form.inert, true)
    submitEnd()
    assert.equal(form.inert, false)
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("a stale flush failure cannot cancel a deferred submit from a reconnected session", async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { Turbo: {}, location: { pathname: "/documents/new" } }
  })
  const oldFlush = deferred()
  const newFlush = deferred()
  const submitted = []
  const form = submitForm(submitted)
  const oldFlow = {
    hasPendingEditorEdits: false,
    saving: true,
    dirty: true,
    pause() {},
    flush: () => oldFlush.promise,
    dispose() {}
  }
  const newFlow = {
    hasPendingEditorEdits: true,
    saving: false,
    dirty: true,
    pause() {},
    flush: () => newFlush.promise,
    waitForPendingEdits: async () => {},
    dispose() {},
    resume() {}
  }

  try {
    const controller = connectAutosaveForSubmit(form, oldFlow, true)
    controller.submit(submitEvent({ name: "old-save" }))
    controller.disconnect()

    controller.createSession = () => newFlow
    controller.connect()
    const newSubmitter = { name: "new-save" }
    controller.submit(submitEvent(newSubmitter))
    assert.equal(form.inert, true)

    oldFlush.reject(new Error("stale flush failure"))
    await oldFlush.promise.catch(() => {})
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(controller.pendingSubmit, newSubmitter)
    assert.equal(controller.pendingSubmitActive, true)
    assert.equal(form.inert, true)
    assert.deepEqual(submitted, [])

    newFlow.hasPendingEditorEdits = false
    newFlow.dirty = false
    newFlush.resolve({ kind: "saved" })
    await newFlush.promise
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(submitted, [newSubmitter])
    form.submitEnd()
    assert.equal(form.inert, false)
    controller.disconnect()
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("a stale new-work edit wait cannot release a submit from a reconnected session", async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { Turbo: {}, location: { pathname: "/documents/new" } }
  })
  const oldEdits = deferred()
  const newEdits = deferred()
  const submitted = []
  const form = submitForm(submitted)
  const oldFlow = {
    hasPendingEditorEdits: true,
    saving: false,
    dirty: true,
    pause() {},
    waitForPendingEdits: () => oldEdits.promise,
    dispose() {}
  }
  const newFlow = {
    hasPendingEditorEdits: true,
    saving: false,
    dirty: true,
    pause() {},
    waitForPendingEdits: () => newEdits.promise,
    dispose() {},
    resume() {}
  }

  try {
    const controller = connectAutosaveForSubmit(form, oldFlow, false)
    controller.submit(submitEvent({ name: "old-create" }))
    controller.disconnect()

    controller.createSession = () => newFlow
    controller.connect()
    const newSubmitter = { name: "new-create" }
    controller.submit(submitEvent(newSubmitter))
    assert.equal(form.inert, true)

    newFlow.hasPendingEditorEdits = false
    oldEdits.resolve()
    await oldEdits.promise
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(submitted, [])
    assert.equal(controller.pendingSubmit, newSubmitter)
    assert.equal(controller.pendingSubmitActive, true)
    assert.equal(form.inert, true)

    newEdits.resolve()
    await newEdits.promise
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(submitted, [newSubmitter])
    form.submitEnd()
    assert.equal(form.inert, false)
    controller.disconnect()
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("a stale release wait cannot release a submit from a reconnected session", async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { Turbo: {}, location: { pathname: "/documents/new" } }
  })
  const oldEdits = deferred()
  const newEdits = deferred()
  const submitted = []
  const form = submitForm(submitted)
  const oldFlow = {
    hasPendingEditorEdits: true,
    saving: false,
    dirty: true,
    pause() {},
    waitForPendingEdits: () => oldEdits.promise,
    dispose() {}
  }
  const newFlow = {
    hasPendingEditorEdits: true,
    saving: false,
    dirty: true,
    pause() {},
    waitForPendingEdits: () => newEdits.promise,
    dispose() {},
    resume() {}
  }

  try {
    const controller = connectAutosaveForSubmit(form, oldFlow, false)
    controller.pendingSubmit = { name: "old-create" }
    controller.pendingSubmitActive = true
    controller.pendingSubmitWaitsOnly = true
    controller.holdPendingSubmitInput()
    controller.releasePendingSubmit()
    controller.disconnect()

    controller.createSession = () => newFlow
    controller.connect()
    const newSubmitter = { name: "new-create" }
    controller.submit(submitEvent(newSubmitter))
    assert.equal(form.inert, true)

    newFlow.hasPendingEditorEdits = false
    oldEdits.resolve()
    await oldEdits.promise
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(submitted, [])
    assert.equal(controller.pendingSubmit, newSubmitter)
    assert.equal(controller.pendingSubmitActive, true)

    newEdits.resolve()
    await newEdits.promise
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(submitted, [newSubmitter])
    form.submitEnd()
    assert.equal(form.inert, false)
    controller.disconnect()
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow)
    else delete globalThis.window
  }
})

test("disconnect waits for an asynchronous editor replacement before disposing the session", async () => {
  let releaseEdit
  const editGate = new Promise(resolve => { releaseEdit = resolve })
  let disposed = false
  const controller = new autosave.default()
  Object.assign(controller, {
    element: { querySelector: () => null },
    active: true,
    database: null,
    flow: {
      hasPendingEditorEdits: true,
      pause() {},
      waitForPendingEdits: () => editGate,
      dispose() { disposed = true }
    },
    editorReadyCleanup: null,
    requestTimeout: null,
    requestController: null,
    hasConflictTarget: false
  })

  controller.disconnect()

  assert.equal(controller.active, false)
  assert.equal(disposed, false)
  controller.flow.hasPendingEditorEdits = false
  releaseEdit()
  await editGate
  await new Promise(resolve => setTimeout(resolve, 0))

  assert.equal(controller.active, false)
  assert.equal(disposed, true)
})

test("disconnect restores input held by a deferred submit before Turbo can cache the form", async () => {
  let releaseFlush
  let releaseEdit
  const flushGate = new Promise(resolve => { releaseFlush = resolve })
  const editGate = new Promise(resolve => { releaseEdit = resolve })
  const submitted = []
  const form = {
    inert: false,
    querySelector: () => null,
    dispatchEvent() {},
    requestSubmit(...args) { submitted.push(args) }
  }
  const controller = new autosave.default()
  Object.assign(controller, {
    element: form,
    active: true,
    database: null,
    saveEnabledValue: true,
    pendingSubmitWasInert: null,
    flow: {
      hasPendingEditorEdits: true,
      saving: false,
      dirty: true,
      pause() {},
      flush: () => flushGate,
      waitForPendingEdits: () => editGate,
      dispose() {}
    },
    editorReadyCleanup: null,
    pendingSubmitInputCleanup: null,
    requestTimeout: null,
    requestController: null,
    hasConflictTarget: false
  })

  controller.submit({ submitter: { name: "save" }, preventDefault() {}, stopImmediatePropagation() {} })
  assert.equal(form.inert, true)

  controller.disconnect()

  assert.equal(form.inert, false)
  assert.equal(controller.pendingSubmitWasInert, null)
  assert.equal(controller.pendingSubmitActive, false)
  controller.flow.hasPendingEditorEdits = false
  releaseFlush({ kind: "saved" })
  releaseEdit()
  await Promise.all([flushGate, editGate])
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(submitted, [], "a detached form does not replay its deferred submit")
})

test("autosave delegates merged conflict text to the shared save flow", () => {
  const controller = new autosave.default()
  let merged = null
  controller.flow = {
    conflict: { diskSource: "disk" },
    saveMergedVersion(value) { merged = value; return true }
  }
  Object.assign(controller, {
    hasMergeSourceTarget: true,
    mergeSourceTarget: { value: "combined" }
  })

  assert.equal(controller.saveMergedVersion(), true)
  assert.equal(merged, "combined")
})
