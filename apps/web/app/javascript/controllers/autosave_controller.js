import { Controller } from "@hotwired/stimulus"
import { createWorkSession } from "@elef/client"
import { editorFor } from "@elef/editor-runtime"
import { applyEditorSource } from "@elef/editor-runtime"
import { waitForEditorController } from "@elef/editor-runtime"
import { presentConflictDialog } from "@elef/editor-runtime"
import { reserveSharedDraftOperationOrder } from "draft_operation_order_client"

const DATABASE_NAME = "elef-drafts"
const DATABASE_VERSION = 1
const STORE_NAME = "drafts"
// Unsent new-work drafts older than this are discarded instead of restored:
// crash recovery needs hours-to-days, while an ancient draft resurfacing
// months later invites submitting stale content as new work.
const NEW_WORK_DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000
const NEW_WORK_DRAFT_TOKEN_KEY = "elef.newWorkDraftToken"
const WINDOW_NAME_DRAFT_TOKEN_PREFIX = "|elef-draft-token:"
const DRAFT_WRITE_LOCK_PREFIX = "elef.draft-write-lock."
const DRAFT_DATABASE_LOCK_PREFIX = "__elef_draft_lock__:"
const DRAFT_DATABASE_SEQUENCE_PREFIX = "__elef_draft_sequence__:"
const DRAFT_STORAGE_SEQUENCE_PREFIX = "elef.draft-operation."
const DRAFT_WRITE_CONTEXT_ID = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
const DRAFT_WRITE_LOCK_LEASE_MS = 30_000
const DRAFT_WRITE_LOCK_RETRY_MS = 20
const DRAFT_WRITE_LOCK_TIMEOUT_MS = 45_000
const DRAFT_METADATA_PRUNE_INTERVAL_MS = 60 * 60 * 1000
const draftUpdatedAtByKey = new Map()
const draftRequestUpdatedAtByKey = new Map()
const draftDatabaseUpdatedAtByKey = new Map()
const draftLocalStorageUpdatedAtByKey = new Map()
const draftOperationFenceByKey = new Map()
const draftWriteQueuesByKey = new Map()
const draftOperationReservationQueuesByKey = new Map()
const pendingDraftWorkByKey = new Map()
const FALLBACK_NEW_WORK_DRAFT_TOKEN = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
let lastDraftMetadataPruneAt = 0

function draftClockNow() {
  const performanceClock = globalThis.performance
  const timeOrigin = Number(performanceClock?.timeOrigin)
  const elapsed = Number(performanceClock?.now?.())
  const preciseTime = timeOrigin + elapsed
  return Number.isFinite(timeOrigin) && Number.isFinite(elapsed) ? preciseTime : Date.now()
}

function draftRequestUpdatedAt(record) {
  return Number(record?.requestUpdatedAt ?? record?.updatedAt) || 0
}

function isDeletedDraftRecord(record) {
  return record?.deleted === true
}

function isGlobalDraftTombstone(record) {
  return isDeletedDraftRecord(record) && record.scope !== "fallback"
}

function draftStorageVersion(record) {
  return Number(record?.updatedAt) || 0
}

function draftBackendStorageVersion(versions, key, record) {
  return versions.has(key) ? Number(versions.get(key)) || 0 : draftStorageVersion(record)
}

function newWorkDraftExpired(record, now = Date.now()) {
  return typeof record?.updatedAt === "number" && now - record.updatedAt > NEW_WORK_DRAFT_TTL_MS
}

function compareDraftOperationOrder(left, right) {
  if (!left || !right) return null
  const leftIndexedDb = left.kind === "indexedDB" || left.kind === "indexedDBLocked"
  const rightIndexedDb = right.kind === "indexedDB" || right.kind === "indexedDBLocked"
  const leftSharedWorker = left.kind === "sharedWorker"
  const rightSharedWorker = right.kind === "sharedWorker"
  const hasLeftEpoch = Number.isSafeInteger(left.workerEpoch) && left.workerEpoch > 0
  const hasRightEpoch = Number.isSafeInteger(right.workerEpoch) && right.workerEpoch > 0
  const sequenceDifference = () => {
    const difference = Number(left.sequence) - Number(right.sequence)
    return Number.isFinite(difference) ? difference : null
  }

  if ((leftSharedWorker || leftIndexedDb) && (rightSharedWorker || rightIndexedDb)) {
    if (hasLeftEpoch && hasRightEpoch) {
      if (left.workerEpoch !== right.workerEpoch) return left.workerEpoch - right.workerEpoch
      if (left.generation !== right.generation) return null
      return sequenceDifference()
    }
    // IndexedDB orders, including older orders without epoch metadata, share
    // the durable per-key sequence used by the current worker and host.
    if ((leftIndexedDb && (!leftSharedWorker || !hasLeftEpoch)) ||
      (rightIndexedDb && (!rightSharedWorker || !hasRightEpoch))) return sequenceDifference()
    if (leftSharedWorker && rightSharedWorker) {
      if (!hasLeftEpoch && hasRightEpoch) return -1
      if (hasLeftEpoch && !hasRightEpoch) return 1
      if (!left.generation || left.generation !== right.generation) return null
      return sequenceDifference()
    }
    return null
  }

  if (left.kind === "localStorage" && right.kind === "localStorage") {
    // Older drafts had no generation. Their per-key sequence remains ordered
    // by the retained localStorage counter while it is migrated.
    if (left.generation && right.generation && left.generation !== right.generation) return null
  } else if (left.kind !== right.kind) {
    return null
  }
  if (left.kind === "localStorage" || leftIndexedDb || leftSharedWorker) {
    return sequenceDifference()
  }
  if (left.kind === "localStorageTicket") {
    const difference = Number(left.ticket) - Number(right.ticket)
    if (!Number.isFinite(difference)) return null
    return difference || String(left.writerId).localeCompare(String(right.writerId))
  }
  return null
}

function draftWriteIsFenced(operationOrder, fence) {
  if (!fence) return false
  if (!operationOrder) return true
  if (operationOrder.kind === "sharedWorker" && fence.kind === "sharedWorker" &&
    operationOrder.generation !== fence.generation) return true
  const comparison = compareDraftOperationOrder(operationOrder, fence)
  return comparison === null || comparison <= 0
}

function draftOperationIsAfterFence(operationOrder, fence) {
  if (operationOrder?.kind === "sharedWorker" && fence?.kind === "sharedWorker" &&
    operationOrder.generation !== fence.generation) return false
  const comparison = compareDraftOperationOrder(operationOrder, fence)
  return comparison !== null && comparison > 0
}

function draftOperationOrderExpired(key, operationOrder, now = Date.now()) {
  const reservedAt = Number(operationOrder?.reservedAt)
  return String(key).includes(":new:") && Number.isFinite(reservedAt) &&
    now - reservedAt > NEW_WORK_DRAFT_TTL_MS
}

function draftDeletionTombstone(key, record, highWater = 0, scope = "all", operationFence = null) {
  const tombstone = {
    key,
    deleted: true,
    scope,
    updatedAt: Math.max(Number(highWater) || 0, draftStorageVersion(record)),
    deletedAt: Date.now()
  }
  if (operationFence) tombstone.operationFence = operationFence
  return tombstone
}

function pruneStoredDraftMetadata(
  storage,
  now,
  databasePromise,
  withDraftWriteLock,
  withDraftOperationReservationLock
) {
  if (typeof storage?.key !== "function" || typeof storage?.getItem !== "function" ||
    typeof storage?.removeItem !== "function" || !Number.isFinite(Number(storage.length)) ||
    typeof withDraftWriteLock !== "function" ||
    typeof withDraftOperationReservationLock !== "function") return Promise.resolve(false)

  const keys = []
  const length = Number(storage.length)
  if (!Number.isInteger(length) || length < 0) return Promise.resolve(false)
  for (let index = 0; index < length; index += 1) {
    const key = storage.key(index)
    if (typeof key === "string") keys.push(key)
  }

  const read = key => {
    try { return JSON.parse(storage.getItem(key) || "null") } catch { return null }
  }
  const expiredLock = key => {
    if (!key.startsWith(DRAFT_WRITE_LOCK_PREFIX)) return false
    const entry = read(key)
    if (!entry || !Number.isFinite(Number(entry.expiresAt)) || Number(entry.expiresAt) > now) return false
    try { storage.removeItem(key) } catch {}
    return true
  }

  const candidates = []
  for (const key of keys) {
    if (key.startsWith(DRAFT_WRITE_LOCK_PREFIX)) {
      expiredLock(key)
      continue
    }
    if (!key.startsWith("elef.draft.")) continue
    const record = read(key)
    const draftKey = record?.key
    const deletedAt = Number(record?.deletedAt ?? record?.updatedAt)
    if (!isDeletedDraftRecord(record) || typeof draftKey !== "string" ||
      !draftKey.includes(":new:") || !Number.isFinite(deletedAt) ||
      now - deletedAt <= NEW_WORK_DRAFT_TTL_MS) continue

    candidates.push({ key, draftKey, deletedAt })
  }

  const pruneExpiredDatabaseMetadata = (database, draftKey, databaseLock) => new Promise(resolve => {
    let transaction
    let recordRead = false
    let lockRead = !databaseLock
    let sequenceRead = false
    let record = null
    let lockRecord = null
    let sequenceRecord = null
    let result = "error"
    let settled = false
    const finish = result => {
      if (settled) return
      settled = true
      resolve(result)
    }
    const deleteIfAuthorized = () => {
      if (!recordRead || !lockRead || !sequenceRead) return
      if (databaseLock && (lockRecord?.token !== databaseLock.token ||
        Number(lockRecord.expiresAt) <= Date.now())) {
        try { transaction.abort() } catch {}
        return
      }
      if (record && (!isDeletedDraftRecord(record) || record.key !== draftKey ||
        !isExpiredDraftTombstone(record, now))) {
        result = "retained"
        return
      }
      if (sequenceRecord) {
        const updatedAt = Number(sequenceRecord.updatedAt)
        if (!Number.isFinite(updatedAt)) {
          // A sequence written before timestamps were introduced gets one
          // recovery lifetime to age out. It may belong to a writer that
          // already reserved an order and is waiting for this mutation lock.
          transaction.objectStore(STORE_NAME).put({ ...sequenceRecord, updatedAt: now })
          result = "retained"
        } else if (now - updatedAt > NEW_WORK_DRAFT_TTL_MS) {
          transaction.objectStore(STORE_NAME).delete(sequenceRecord.key)
        } else {
          result = "retained"
        }
      }
      if (result !== "retained") {
        if (record) transaction.objectStore(STORE_NAME).delete(draftKey)
        result = "pruned"
      }
    }
    try {
      transaction = database.transaction(STORE_NAME, "readwrite")
      transaction.oncomplete = () => finish(result)
      transaction.onabort = transaction.onerror = () => finish("error")
      const store = transaction.objectStore(STORE_NAME)
      const request = store.get(draftKey)
      request.onsuccess = () => {
        record = request.result || null
        recordRead = true
        deleteIfAuthorized()
      }
      request.onerror = () => {
        try { transaction.abort() } catch { finish("error") }
      }
      if (databaseLock) {
        const lockRequest = store.get(databaseLock.key)
        lockRequest.onsuccess = () => {
          lockRecord = lockRequest.result || null
          lockRead = true
          deleteIfAuthorized()
        }
        lockRequest.onerror = () => {
          try { transaction.abort() } catch { finish("error") }
        }
      }
      const sequenceRequest = store.get(`${DRAFT_DATABASE_SEQUENCE_PREFIX}${encodeURIComponent(draftKey)}`)
      sequenceRequest.onsuccess = () => {
        sequenceRecord = sequenceRequest.result || null
        sequenceRead = true
        deleteIfAuthorized()
      }
      sequenceRequest.onerror = () => {
        try { transaction.abort() } catch { finish("error") }
      }
    } catch {
      finish("error")
    }
  })

  const readExpiredDatabaseDraftKeys = database => new Promise(resolve => {
    const draftKeys = []
    try {
      const transaction = database.transaction(STORE_NAME, "readonly")
      transaction.oncomplete = () => resolve(draftKeys)
      transaction.onabort = transaction.onerror = () => resolve(null)
      const request = transaction.objectStore(STORE_NAME).openCursor()
      request.onsuccess = () => {
        const cursor = request.result
        if (!cursor) return
        const record = cursor.value
        if (isExpiredNewWorkTombstone(record, record?.key, now)) draftKeys.push(record.key)
        cursor.continue()
      }
      request.onerror = () => {
        try { transaction.abort() } catch { resolve(null) }
      }
    } catch {
      resolve(null)
    }
  })

  const inspectLocalStorageSequence = draftKey => {
    const sequenceKey = `${DRAFT_STORAGE_SEQUENCE_PREFIX}${encodeURIComponent(draftKey)}`
    const sequence = read(sequenceKey)
    if (!sequence) return "stale"
    const updatedAt = Number(sequence.updatedAt)
    try {
      if (!Number.isFinite(updatedAt)) {
        // Keep legacy counters until a full idle recovery lifetime has passed.
        storage.setItem(sequenceKey, JSON.stringify({ ...sequence, updatedAt: now }))
        return "recent"
      } else if (now - updatedAt > NEW_WORK_DRAFT_TTL_MS) {
        return "stale"
      }
      return "recent"
    } catch {
      return "error"
    }
  }

  const removeLocalStorageSequence = draftKey => {
    try {
      storage.removeItem(`${DRAFT_STORAGE_SEQUENCE_PREFIX}${encodeURIComponent(draftKey)}`)
      return true
    } catch {
      return false
    }
  }

  return (async () => {
    let complete = true
    for (const candidate of candidates) {
      let candidateHandled = false
      try {
        await withDraftWriteLock(candidate.draftKey, async isLockOwner => {
          if (!isLockOwner()) {
            complete = false
            return
          }
          await withDraftOperationReservationLock(candidate.draftKey, async isReservationLockOwner => {
            if (!isLockOwner() || !isReservationLockOwner()) {
              complete = false
              return
            }
            const current = read(candidate.key)
            if (!isExpiredNewWorkTombstone(current, candidate.draftKey, now)) return
            const currentDeletedAt = Number(current.deletedAt ?? current.updatedAt)
            if (currentDeletedAt !== candidate.deletedAt) return

            const localSequenceStatus = inspectLocalStorageSequence(candidate.draftKey)
            if (localSequenceStatus === "error") {
              complete = false
              return
            }
            if (localSequenceStatus === "recent") {
              candidateHandled = true
              return
            }

            let database
            try {
              database = await databasePromise
            } catch {
              complete = false
              return
            }
            if (!database) {
              let indexedDBAvailable = true
              try { indexedDBAvailable = Boolean(window.indexedDB) } catch {}
              if (indexedDBAvailable) {
                complete = false
                return
              }
            } else {
              const databaseResult = await pruneExpiredDatabaseMetadata(
                database,
                candidate.draftKey,
                isLockOwner.databaseLock
              )
              if (databaseResult === "error") {
                complete = false
                return
              }
              if (databaseResult === "retained") {
                candidateHandled = true
                return
              }
            }

            if (!isLockOwner() || !isReservationLockOwner()) {
              complete = false
              return
            }
            const latest = read(candidate.key)
            if (!isExpiredNewWorkTombstone(latest, candidate.draftKey, now) ||
              Number(latest.deletedAt ?? latest.updatedAt) !== candidate.deletedAt) return
            if (!removeLocalStorageSequence(candidate.draftKey)) {
              complete = false
              return
            }
            storage.removeItem(candidate.key)
            draftUpdatedAtByKey.delete(candidate.draftKey)
            draftRequestUpdatedAtByKey.delete(candidate.draftKey)
            draftDatabaseUpdatedAtByKey.delete(candidate.draftKey)
            draftLocalStorageUpdatedAtByKey.delete(candidate.draftKey)
            draftOperationFenceByKey.delete(candidate.draftKey)
            candidateHandled = true
          }, databasePromise)
        }, databasePromise, null, false)
      } catch {
        complete = false
      }
      if (!candidateHandled && read(candidate.key) &&
        isExpiredNewWorkTombstone(read(candidate.key), candidate.draftKey, now)) complete = false
    }

    let database
    try {
      database = await databasePromise
    } catch {
      complete = false
    }
    if (database) {
      const expiredDatabaseDraftKeys = await readExpiredDatabaseDraftKeys(database)
      if (!expiredDatabaseDraftKeys) {
        complete = false
      } else {
        for (const draftKey of expiredDatabaseDraftKeys) {
          let candidateHandled = false
          try {
            await withDraftWriteLock(draftKey, async isLockOwner => {
              if (!isLockOwner()) {
                complete = false
                return
              }
              await withDraftOperationReservationLock(draftKey, async isReservationLockOwner => {
                if (!isLockOwner() || !isReservationLockOwner()) {
                  complete = false
                  return
                }

                const localKey = `elef.draft.${draftKey}`
                const localRecord = read(localKey)
                if (localRecord && !isExpiredNewWorkTombstone(localRecord, draftKey, now)) {
                  candidateHandled = true
                  return
                }
                const localSequenceStatus = inspectLocalStorageSequence(draftKey)
                if (localSequenceStatus === "error") {
                  complete = false
                  return
                }
                if (localSequenceStatus === "recent") {
                  candidateHandled = true
                  return
                }

                const databaseResult = await pruneExpiredDatabaseMetadata(
                  database,
                  draftKey,
                  isLockOwner.databaseLock
                )
                if (databaseResult === "error") {
                  complete = false
                  return
                }
                if (databaseResult === "retained") {
                  candidateHandled = true
                  return
                }
                if (!isLockOwner() || !isReservationLockOwner()) {
                  complete = false
                  return
                }
                if (!localRecord || isExpiredNewWorkTombstone(localRecord, draftKey, now)) {
                  if (!removeLocalStorageSequence(draftKey)) {
                    complete = false
                    return
                  }
                  if (localRecord) storage.removeItem(localKey)
                  draftUpdatedAtByKey.delete(draftKey)
                  draftRequestUpdatedAtByKey.delete(draftKey)
                  draftDatabaseUpdatedAtByKey.delete(draftKey)
                  draftLocalStorageUpdatedAtByKey.delete(draftKey)
                  draftOperationFenceByKey.delete(draftKey)
                }
                candidateHandled = true
              }, databasePromise)
            }, databasePromise, null, false)
          } catch {
            complete = false
          }
          if (!candidateHandled) complete = false
        }
      }
    }
    return complete
  })()
}

function isExpiredDraftTombstone(record, now) {
  const deletedAt = Number(record?.deletedAt ?? record?.updatedAt)
  return Number.isFinite(deletedAt) && now - deletedAt > NEW_WORK_DRAFT_TTL_MS
}

function isExpiredNewWorkTombstone(record, draftKey, now) {
  return isDeletedDraftRecord(record) && record.key === draftKey &&
    draftKey.includes(":new:") && isExpiredDraftTombstone(record, now)
}

function sameDraftContent(left, right) {
  if (!left || !right || left.snapshot !== right.snapshot) return false
  if (!Array.isArray(left.values) && !Array.isArray(right.values)) return true
  return Array.isArray(left.values) && Array.isArray(right.values) &&
    left.values.length === right.values.length &&
    left.values.every((value, index) => value === right.values[index])
}

function trackPendingDraftWork(key, work) {
  if (!key) return Promise.resolve(work)
  const pending = Promise.resolve(work)
  let workItems = pendingDraftWorkByKey.get(key)
  if (!workItems) {
    workItems = new Set()
    pendingDraftWorkByKey.set(key, workItems)
  }
  workItems.add(pending)
  const forget = () => {
    workItems.delete(pending)
    if (workItems.size === 0 && pendingDraftWorkByKey.get(key) === workItems) {
      pendingDraftWorkByKey.delete(key)
    }
  }
  void pending.then(forget, forget)
  return pending
}

async function waitForPendingDraftWork(key) {
  while (true) {
    const pending = pendingDraftWorkByKey.get(key)
    if (!pending?.size) return
    await Promise.allSettled([...pending])
  }
}

function fallbackNewWorkDraftToken() {
  try {
    // window.name survives same-tab reloads when browser storage is blocked.
    const windowName = typeof window.name === "string" ? window.name : ""
    const tokenStart = windowName.lastIndexOf(WINDOW_NAME_DRAFT_TOKEN_PREFIX)
    if (tokenStart >= 0) {
      const existing = windowName.slice(tokenStart + WINDOW_NAME_DRAFT_TOKEN_PREFIX.length)
      if (/^[A-Za-z0-9-]+$/.test(existing)) return existing
    }
    const token = FALLBACK_NEW_WORK_DRAFT_TOKEN
    window.name = `${windowName}${WINDOW_NAME_DRAFT_TOKEN_PREFIX}${token}`
    return token
  } catch (_error) {
    return FALLBACK_NEW_WORK_DRAFT_TOKEN
  }
}

export default class extends Controller {
  static targets = ["field", "status", "retry", "conflict", "conflictMessage", "localSource", "serverSource", "mergeSource", "sharedDraftRecovery"]
  static values = {
    delay: { type: Number, default: 900 },
    timeout: { type: Number, default: 15000 },
    recoveryTimeout: { type: Number, default: 1000 },
    workId: String,
    workKind: String,
    workIdentity: String,
    saveEnabled: { type: Boolean, default: true }
  }

  connect() {
    if (typeof this.pendingSubmitWasInert === "boolean") this.restorePendingSubmitInput()
    this.restoreSharedDraftRecoveryInput()
    this.active = true
    this.sharedDraftRecoveryInProgress = false
    this.sharedDraftRecoveryPromise = null
    if (this.hasSharedDraftRecoveryTarget) {
      this.sharedDraftRecoveryTarget.hidden = true
      this.sharedDraftRecoveryTarget.disabled = false
    }
    this.pendingSubmit = null
    this.pendingSubmitActive = false
    this.pendingSubmitWaitsOnly = false
    this.pendingSubmitOperation = null
    this.pendingCreateSubmissions ??= []
    this.pendingSubmitEnds ??= new Set()
    this.pendingDraftWrites ??= new Set()
    this.pendingSubmitWasInert = null
    this.disconnecting = false
    this.restoreSubmitInputBeforeCache = () => {
      if (this.pendingSubmitActive) {
        this.cancelPendingSubmit(undefined, this.flow, this.pendingSubmitOperation, { resumeSession: false })
      } else {
        this.restorePendingSubmitInput()
      }
      this.restoreSharedDraftRecoveryInput()
    }
    if (typeof document !== "undefined") {
      document.addEventListener("turbo:before-cache", this.restoreSubmitInputBeforeCache)
    }
    this.hasSavedSinceConnect = false
    this.conflictPayload = null
    this.preventConflictDismiss = (event) => {
      if (this.conflictPayload) event.preventDefault()
    }
    this.resolveConflictClick = (event) => {
      const button = event.target.closest?.("[data-conflict-resolution]")
      if (!button || !this.hasConflictTarget || !this.conflictTarget.contains(button)) return
      if (button.dataset.conflictResolution === "disk") this.discardLocal()
      else if (button.dataset.conflictResolution === "local") this.keepLocal()
      else if (button.dataset.conflictResolution === "merge") this.saveMergedVersion()
    }
    if (this.hasConflictTarget) {
      this.conflictTarget.addEventListener("cancel", this.preventConflictDismiss)
      this.conflictTarget.addEventListener("click", this.resolveConflictClick)
    }
    const workKind = this.hasWorkKindValue ? this.workKindValue : "work"
    this.isNewWork = !this.hasWorkIdValue
    // New-work drafts are keyed per browser tab: a single global key would let
    // two tabs' unsent drafts overwrite each other, resurrecting the wrong
    // tab's content on revisit. If session storage is unavailable, a token in
    // window.name keeps the fallback tab-scoped across reloads.
    this.localDraftKey = this.hasWorkIdValue
      ? `${workKind}:${this.workIdValue}:${this.hasWorkIdentityValue ? this.workIdentityValue : "legacy"}`
      : `${workKind}:new:${window.location.pathname}:${this.newWorkDraftToken()}`
    this.lastDraftUpdatedAt = Math.max(
      Number(this.lastDraftUpdatedAt) || 0,
      draftClockNow(),
      Number(draftUpdatedAtByKey.get(this.localDraftKey)) || 0
    )
    this.lastDraftRequestAt = Math.max(
      Number(this.lastDraftRequestAt) || 0,
      Number(draftRequestUpdatedAtByKey.get(this.localDraftKey)) || 0
    )
    this.legacyLocalDraftKey = this.hasWorkIdValue ? null : `${workKind}:new:${window.location.pathname}`
    this.sharedLegacyLocalDraftKey = this.hasWorkIdValue ? null : `${this.legacyLocalDraftKey}:shared`
    this.database = this.openDatabase()
    this.pruneLocalDraftMetadata()
    this.flowWorkId = this.hasWorkIdValue ? String(this.workIdValue) : this.localDraftKey
    this.flow = null
    // The web editor persists through the shared session (constructed
    // activated: one session per edited work, disposed on disconnect).
    this.flow = this.createSession()
    this.attachSessionToEditor()
    this.restorePromise = this.restoreLocalDraft(this.flow)
  }

  pruneLocalDraftMetadata(force = false) {
    const now = Date.now()
    if (!force && now - lastDraftMetadataPruneAt < DRAFT_METADATA_PRUNE_INTERVAL_MS) {
      return this.metadataPrunePromise || Promise.resolve(false)
    }
    try {
      this.metadataPrunePromise = Promise.resolve(pruneStoredDraftMetadata(
        window.localStorage,
        now,
        this.database,
        this.withDraftWriteLock.bind(this),
        this.withDraftOperationReservationLock.bind(this)
      )).then(complete => {
        if (complete) lastDraftMetadataPruneAt = now
        return complete
      }).catch(() => false)
      return this.metadataPrunePromise
    } catch {
      return Promise.resolve(false)
    }
  }

  disconnect() {
    if (this.disconnecting) return
    this.disconnecting = true
    const session = this.flow
    if (session?.hasPendingEditorEdits) {
      session.pause()
      const editorHost = this.element.querySelector(".source-field")
      const disposeSession = () => {
        editorFor(editorHost)?.detachSession?.(session)
        session.dispose()
      }
      void session.waitForPendingEdits().then(disposeSession, disposeSession)
      this.finishDisconnect(session, false)
      return
    }
    this.finishDisconnect(session, true)
  }

  finishDisconnect(session, disposeSession) {
    this.active = false
    this.restoreSharedDraftRecoveryInput()
    const database = this.database
    const closeDatabase = () => {
      if (this.database === database) this.database = null
      return Promise.resolve(database).then((opened) => opened?.close()).catch(() => {})
    }
    // Draft adoption, explicit recovery, and successful new-work submission
    // can each span several IndexedDB operations. Keep the handle open through
    // those sequences.
    const pendingWork = [
      this.restorePromise,
      this.sharedDraftRecoveryPromise,
      ...(this.pendingSubmitEnds || []),
      ...(this.pendingDraftWrites || []),
      ...(pendingDraftWorkByKey.get(this.localDraftKey) || [])
    ].filter(Boolean)
    if (pendingWork.length > 0) {
      void Promise.allSettled(pendingWork).then(closeDatabase)
    } else {
      void closeDatabase()
    }
    if (this.hasConflictTarget) {
      this.conflictTarget.removeEventListener("cancel", this.preventConflictDismiss)
      this.conflictTarget.removeEventListener("click", this.resolveConflictClick)
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("turbo:before-cache", this.restoreSubmitInputBeforeCache)
    }
    this.restoreSubmitInputBeforeCache = null
    this.editorReadyCleanup?.()
    this.pendingSubmitInputCleanup?.()
    this.restorePendingSubmitInput()
    this.pendingSubmit = null
    this.pendingSubmitActive = false
    this.pendingSubmitWaitsOnly = false
    this.pendingSubmitOperation = null
    if (disposeSession) {
      editorFor(this.element.querySelector(".source-field"))?.detachSession?.(session)
      session?.dispose?.()
    }
    clearTimeout(this.requestTimeout)
    this.requestTimeout = null
    this.requestController?.abort()
  }

  // Let an outstanding PATCH finish before the explicit form submission so
  // an older autosave cannot overwrite the manually saved version.
  submit(event) {
    if (this.sharedDraftRecoveryInProgress) {
      event.preventDefault()
      event.stopImmediatePropagation()
      this.element.dispatchEvent(new CustomEvent("autosave:submit-cancelled"))
      this.setStatus("Finish recovering the previous draft before saving.")
      return
    }
    const session = this.flow
    if (!this.saveEnabledValue) {
      if (session?.hasPendingEditorEdits) {
        event.preventDefault()
        event.stopImmediatePropagation()
        this.element.dispatchEvent(new CustomEvent("autosave:submit-cancelled"))
        this.pendingSubmit = event.submitter
        this.pendingSubmitActive = true
        this.pendingSubmitWaitsOnly = true
        const operation = {}
        this.pendingSubmitOperation = operation
        this.holdPendingSubmitInput()
        session.pause()
        void session.waitForPendingEdits().then(
          () => {
            if (!this.isPendingSubmitOperationCurrent(session, operation)) return
            this.releasePendingSubmit(session, operation)
          },
          error => {
            if (!this.isPendingSubmitOperationCurrent(session, operation)) return
            this.cancelPendingSubmit(error, session, operation)
          }
        )
        return
      }
      this.clearDraftAfterSuccessfulSubmit()
      return
    }
    session?.pause()
    const pendingEditorEdits = session?.hasPendingEditorEdits === true
    if (!session?.saving && !pendingEditorEdits) {
      this.clearDraftAfterSuccessfulSubmit()
      return
    }
    event.preventDefault()
    event.stopImmediatePropagation()
    if (pendingEditorEdits) this.element.dispatchEvent(new CustomEvent("autosave:submit-cancelled"))
    this.pendingSubmit = event.submitter
    this.pendingSubmitActive = true
    this.pendingSubmitWaitsOnly = false
    const operation = {}
    this.pendingSubmitOperation = operation
    if (pendingEditorEdits) this.holdPendingSubmitInput()
    void session.flush({ force: true }).then(result => {
      if (!this.isPendingSubmitOperationCurrent(session, operation)) return
      if (result && (result.kind === "clean" || result.kind === "saved")) {
        this.releasePendingSubmit(session, operation)
      } else {
        const error = result?.kind === "failed" ? result.error : undefined
        this.cancelPendingSubmit(error, session, operation)
      }
    }, error => {
      if (!this.isPendingSubmitOperationCurrent(session, operation)) return
      this.cancelPendingSubmit(error, session, operation)
    })
  }

  schedule() {
    if (this.synchronizingCanonicalSource) return

    const snapshot = this.snapshot()
    if (this.flow?.conflict) {
      this.setStatus(this.conflictStatusMessage(this.conflictPayload), "conflict")
      this.persistLocalDraft(snapshot)
      return
    }
    if (!this.saveEnabledValue) {
      this.persistLocalDraft(snapshot)
      this.setStatus("Unsaved changes")
      return
    }

    this.persistLocalDraft(snapshot)
    this.flow?.noteChange()
  }

  retry() {
    if (this.flow?.conflict) {
      this.flow.keepLocalVersion()
      return
    }
    return this.flow?.flush({ force: true })
  }

  showConflict(payload) {
    const source = this.element.querySelector('[name$="[source]"]')?.value || ""
    const recoveryId = payload.recovery_revision_id ? ` Recovery revision ${payload.recovery_revision_id} is available.` : ""
    presentConflictDialog(this.hasConflictTarget ? this.conflictTarget : null, {
      message: `${payload.message || "A newer version is active; your draft was preserved."}${recoveryId}`,
      localSource: source,
      diskSource: payload.current?.source || "",
      diskSourceFile: payload.current?.source_file || "",
      mergeSource: source
    })
  }

  keepLocal() {
    return this.flow?.keepLocalVersion() || false
  }

  discardLocal() {
    const session = this.flow
    const key = this.localDraftKey
    const database = this.database
    this.materializeEditorEdits()
    const discardedSnapshot = this.snapshot()
    const result = session?.useDiskVersion()
    if (!result) return false
    const discard = Promise.resolve(result).then(applied => {
      if (!applied) return false
      return this.clearLocalDraft(session, key, database, { snapshot: discardedSnapshot }, { allowStaleSession: true })
    })
    return trackPendingDraftWork(key, discard)
  }

  saveMergedVersion() {
    if (!this.flow?.conflict || !this.hasMergeSourceTarget) return false
    return this.flow.saveMergedVersion(this.mergeSourceTarget.value)
  }

  closeConflictDialog() {
    if (this.hasConflictTarget && this.conflictTarget.open) this.conflictTarget.close()
  }

  save() {
    return this.flow?.flush({ force: true })
  }

  createSession() {
    let session = null
    const flowWorkId = this.flowWorkId
    const initialSource = this.currentSource()
    const initialSnapshot = this.snapshot()
    const initialRevisionBaseline = this.currentRevisionBaseline()
    session = createWorkSession({
      transport: {
        saveSource: (_id, source, { snapshot }) => this.saveToRails(source, snapshot, session),
        acceptDiskVersion: (_id, baseline) => {
          if (!this.isCurrentSession(session)) return
          this.updateRevisionTokens(this.conflictPayload?.current || { revision_token: baseline })
        }
      },
      policy: {
        workId: flowWorkId,
        kind: this.hasWorkKindValue ? this.workKindValue : "presentation",
        work: {
          id: flowWorkId,
          source: initialSource,
          source_file: "",
          content_hash: initialRevisionBaseline
        },
        getText: () => this.isCurrentSession(session) ? this.currentSource() : initialSource,
        setText: (source, options) => this.ownsSession(session)
          ? this.applyExternalSource(source, options, session, flowWorkId)
          : false,
        getSnapshot: () => this.isCurrentSession(session) ? this.snapshot() : initialSnapshot,
        getConflictSnapshot: details => this.isCurrentSession(session)
          ? this.snapshotForConflict(details.current)
          : initialSnapshot,
        getConflictBaseline: details => details.current?.revision_token ||
          (details.current?.lock_version === undefined ? null : String(details.current.lock_version)),
        isValidConflictBaseline: value => typeof value === "string" && value.length > 0,
        saveDelay: this.delayValue,
        onState: (state, details) => this.handleSaveState(state, details, session),
        onConflict: conflict => this.handleSaveConflict(conflict, session),
        onError: error => this.handleSaveError(error, session),
        materializeEdits: () => {
          if (this.ownsSession(session)) this.materializeEditorEdits()
        }
      }
    })
    return session
  }

  isCurrentSession(session) {
    return this.ownsSession(session) && this.active !== false
  }

  ownsSession(session) {
    return session === this.flow && session?.disposed !== true
  }

  currentRevisionBaseline() {
    const token = this.element.querySelector('[name$="[base_revision]"]')?.value
    return token || `initial:${this.flowWorkId}`
  }

  currentSource() {
    const field = this.sourceField()
    return editorFor(field)?.sourceValue ?? field?.value ?? ""
  }

  sourceField() {
    return this.element.querySelector('[name$="[source]"]')
  }

  materializeEditorEdits() {
    const editor = editorFor(this.element.querySelector(".source-field"))
    editor?.projectionController?.()?.flushPendingProjectionEdits?.()
  }

  async saveToRails(source, _snapshot, session = this.flow) {
    if (!this.active || !this.isCurrentSession(session) || !this.saveEnabledValue) {
      throw Object.assign(new Error("This work is no longer available for autosave."), { code: "not_found", retryable: false })
    }

    this.materializeEditorEdits()
    const initialRevisionBaseline = this.currentRevisionBaseline()
    const recoveryCopySaved = await this.persistDraftBeforeSave(session)
    if (!this.isCurrentSession(session)) return { content_hash: initialRevisionBaseline, source, snapshot: _snapshot }
    this.materializeEditorEdits()
    const form = this.element
    const fieldValues = this.fieldTargets.map(field => field.value)
    const sourceField = this.sourceField()
    const sourceIndex = this.fieldTargets.indexOf(sourceField)
    const currentSource = sourceField ? this.currentSource() : source
    const currentSnapshot = this.snapshot()
    const formData = new FormData(form)
    if (sourceField?.name) formData.set(sourceField.name, currentSource)
    this.setStatus(recoveryCopySaved ? "Saving…" : "Saving… Browser recovery is unavailable.")

    const requestController = new AbortController()
    this.requestController = requestController
    let timeoutReject
    let requestTimedOut = false
    const timeoutError = Object.assign(new Error("Save timed out"), { code: "timeout", retryable: true })
    const timeoutFailure = new Promise((_, reject) => { timeoutReject = reject })
    const requestTimeout = setTimeout(() => {
      requestTimedOut = true
      timeoutReject(timeoutError)
      requestController.abort()
    }, this.timeoutValue)
    this.requestTimeout = requestTimeout

    try {
      const request = (async () => {
        const response = await fetch(form.action, {
          method: "PATCH",
          headers: {
            Accept: "application/json",
            "X-CSRF-Token": document.querySelector('meta[name="csrf-token"]')?.content || ""
          },
          signal: requestController.signal,
          // Multipart serialization rewrites LF to CRLF. Preserve the editor
          // buffer verbatim for the canvas. Media uploads have their own route.
          body: form.dataset?.editorCanvas === "true" ? new URLSearchParams(formData) : formData
        })
        const payload = await response.json().catch(() => ({}))
        return { response, payload }
      })()
      const { response, payload } = await Promise.race([request, timeoutFailure])
      if (!this.isCurrentSession(session)) {
        return {
          ...payload,
          content_hash: payload.revision_token ||
            (payload.lock_version === undefined ? initialRevisionBaseline : String(payload.lock_version)),
          source: typeof payload.source === "string" ? payload.source : currentSource,
          snapshot: currentSnapshot
        }
      }

      if (response.status === 409) {
        throw Object.assign(new Error(payload.message || "A newer version is active; your draft was preserved."), {
          code: "conflict", retryable: false, details: payload
        })
      }
      if (!response.ok) {
        throw Object.assign(new Error("Save failed"), {
          code: response.status >= 500 || response.status === 429 ? "server_error" : "invalid_input",
          retryable: response.status >= 500 || response.status === 429
        })
      }

      const contentHash = payload.revision_token ||
        (payload.lock_version === undefined ? initialRevisionBaseline : String(payload.lock_version))
      if (!this.isCurrentSession(session)) return { content_hash: contentHash, source: currentSource, snapshot: currentSnapshot }
      this.updateRevisionTokens(payload)
      this.hasSavedSinceConnect = true
      const savedSource = typeof payload.source === "string" ? payload.source : currentSource
      if (this.currentSource() === currentSource && typeof payload.source === "string") this.synchronizeCanonicalSource(savedSource)
      if (!this.isCurrentSession(session)) return { content_hash: contentHash, source: currentSource, snapshot: currentSnapshot }
      // The browser's textarea value is always LF-normalized, while a saved
      // Markdown file may retain CRLF. Keep the flow snapshot in the same
      // representation as `snapshot()` so a successful save does not loop.
      if (sourceIndex >= 0) fieldValues[sourceIndex] = savedSource.replace(/\r\n?/g, "\n")
      const savedSnapshot = fieldValues.join("\u001f")
      form.dispatchEvent(new CustomEvent("autosave:saved", { detail: { snapshot: savedSnapshot, payload } }))
      return {
        ...payload,
        content_hash: contentHash,
        source: savedSource,
        snapshot: savedSnapshot
      }
    } catch (error) {
      if (!this.isCurrentSession(session)) throw error
      if (requestTimedOut || error?.code === "timeout") {
        error = Object.assign(new Error("Save timed out; your changes remain in the editor."), {
          code: "timeout",
          retryable: true
        })
      } else if (!error?.code && error?.name !== "AbortError") {
        error.code = "network_error"
        error.retryable = true
        error.message = "Save failed; the network request could not be completed."
      }
      if (!recoveryCopySaved && !String(error?.message || "").includes("Browser recovery is unavailable")) {
        const prefix = error?.code === "timeout" ? error.message : `Save failed. ${error?.message || "The server did not save your changes."}`
        error.message = `${prefix} Browser recovery is unavailable; keep this page open and copy your changes before leaving.`
      }
      throw error
    } finally {
      clearTimeout(requestTimeout)
      if (this.requestTimeout === requestTimeout) this.requestTimeout = null
      if (this.requestController === requestController) this.requestController = null
    }
  }

  handleSaveState(state, details, session = this.flow) {
    if (!this.isCurrentSession(session)) return
    const resolvingConflict = Boolean(this.conflictPayload && !details.conflict)
    const failed = state.startsWith("Save failed") || state.startsWith("Save timed out")
    const status = failed && this.lastSaveError?.message ? this.lastSaveError.message : state
    this.setStatus(status, details.conflict ? "conflict" : details.blocked ? "error" : "")
    if (state === "Saving…" || state.startsWith("Saving…")) {
      this.element.dispatchEvent(new CustomEvent("autosave:saving"))
    }
    if (this.hasRetryTarget) this.retryTarget.hidden = !(details.blocked || details.conflict || state.startsWith("Save failed"))
    if (details.canRestoreDraft && this.hasRestoreTarget) this.restoreTarget.hidden = false
    if (!details.conflict && this.conflictPayload) {
      this.conflictPayload = null
      this.closeConflictDialog()
    }
    if ((this.hasSavedSinceConnect || resolvingConflict) && !details.dirty && state.startsWith("Saved")) {
      const snapshot = Array.isArray(this.fieldTargets) ? this.snapshot() : null
      this.clearLocalDraft(session, this.localDraftKey, this.database, snapshot)
    }
    if (this.pendingSubmitActive && !details.dirty && state.startsWith("Saved")) {
      const operation = this.pendingSubmitOperation
      setTimeout(() => this.releasePendingSubmit(session, operation), 0)
    }
  }

  isPendingSubmitOperationCurrent(session, operation) {
    return session === this.flow && operation === this.pendingSubmitOperation
  }

  releasePendingSubmit(session = this.flow, operation = this.pendingSubmitOperation) {
    if (!this.isPendingSubmitOperationCurrent(session, operation)) return
    if (!this.active || !this.pendingSubmitActive) return
    if (session?.saving) {
      setTimeout(() => this.releasePendingSubmit(session, operation), 10)
      return
    }
    if (session?.hasPendingEditorEdits) {
      void session.waitForPendingEdits().then(
        () => {
          if (!this.isPendingSubmitOperationCurrent(session, operation)) return
          this.releasePendingSubmit(session, operation)
        },
        error => {
          if (!this.isPendingSubmitOperationCurrent(session, operation)) return
          this.cancelPendingSubmit(error, session, operation)
        }
      )
      return
    }
    if (!this.pendingSubmitWaitsOnly && session?.dirty) return
    const keepInputBlocked = this.pendingSubmitWasInert !== null
    if (keepInputBlocked) {
      this.restorePendingSubmitInput()
      if (typeof this.element.reportValidity === "function" && !this.element.reportValidity()) {
        this.pendingSubmit = null
        this.pendingSubmitActive = false
        this.pendingSubmitWaitsOnly = false
        this.pendingSubmitOperation = null
        session?.resume?.()
        this.element.dispatchEvent(new CustomEvent("autosave:submit-cancelled"))
        return
      }
      this.holdPendingSubmitInput()
    }
    const submitter = this.pendingSubmit
    this.pendingSubmit = null
    this.pendingSubmitActive = false
    this.pendingSubmitWaitsOnly = false
    this.pendingSubmitOperation = null
    const waitsForTurbo = keepInputBlocked && this.keepPendingSubmitInputUntilEnd()
    try {
      if (submitter) this.element.requestSubmit(submitter)
      else this.element.requestSubmit()
    } catch (error) {
      if (waitsForTurbo) this.pendingSubmitInputCleanup?.()
      else this.restorePendingSubmitInput()
      this.element.dispatchEvent(new CustomEvent("autosave:submit-cancelled"))
      session?.resume?.()
      this.lastSaveError = error
      this.setStatus(error.message || "The form could not be submitted.", "error")
    }
    if (keepInputBlocked && !waitsForTurbo) this.restorePendingSubmitInput()
  }

  holdPendingSubmitInput() {
    if (this.pendingSubmitWasInert === null) this.pendingSubmitWasInert = this.element.inert
    this.element.inert = true
  }

  restorePendingSubmitInput() {
    if (typeof this.pendingSubmitWasInert !== "boolean") return
    this.element.inert = this.pendingSubmitWasInert
    this.pendingSubmitWasInert = null
  }

  keepPendingSubmitInputUntilEnd() {
    if (typeof window === "undefined" || typeof window.Turbo === "undefined" || typeof this.element.addEventListener !== "function") return false
    const restore = () => {
      this.element.removeEventListener?.("turbo:submit-end", restore)
      if (this.pendingSubmitInputCleanup === restore) this.pendingSubmitInputCleanup = null
      this.restorePendingSubmitInput()
    }
    this.pendingSubmitInputCleanup = restore
    this.element.addEventListener("turbo:submit-end", restore, { once: true })
    return true
  }

  cancelPendingSubmit(error, session = this.flow, operation = this.pendingSubmitOperation, { resumeSession = true } = {}) {
    if (!this.isPendingSubmitOperationCurrent(session, operation)) return
    if (!this.pendingSubmitActive) return
    this.pendingSubmit = null
    this.pendingSubmitActive = false
    this.pendingSubmitWaitsOnly = false
    this.pendingSubmitOperation = null
    this.restorePendingSubmitInput()
    if (resumeSession) session?.resume?.()
    this.element.dispatchEvent(new CustomEvent("autosave:submit-cancelled"))
    if (error) {
      this.lastSaveError = error
      this.setStatus(error.message || "The editor change could not be applied.", "error")
    }
  }

  handleSaveConflict(conflict, session = this.flow) {
    if (!this.isCurrentSession(session)) return
    this.conflictPayload = {
      message: conflict.message,
      current: conflict.current,
      recovery_revision_id: conflict.recovery_revision_id
    }
    this.element.dispatchEvent(new CustomEvent("autosave:conflict", { detail: this.conflictPayload }))
    this.showConflict(this.conflictPayload)
    this.setStatus(this.conflictStatusMessage(this.conflictPayload), "conflict")
  }

  handleSaveError(error, session = this.flow) {
    if (!this.isCurrentSession(session)) return
    this.lastSaveError = error
  }

  conflictStatusMessage(payload) {
    const recoveryId = payload?.recovery_revision_id ? ` Recovery revision ${payload.recovery_revision_id} is available.` : ""
    return `${payload?.message || "A newer version is active; your draft was preserved."}${recoveryId}`
  }

  async persistDraftBeforeSave(session = this.flow) {
    let timeout
    const pending = Promise.resolve()
      .then(() => this.isCurrentSession(session) && this.persistLocalDraft(this.snapshot()))
      .catch(() => false)
    const recoveryCopySaved = await Promise.race([
      pending,
      new Promise(resolve => { timeout = setTimeout(() => resolve(false), this.recoveryTimeoutValue) })
    ])
    clearTimeout(timeout)
    return this.isCurrentSession(session) && recoveryCopySaved === true
  }

  async applyExternalSource(source, { id, expectedSource, preserveMetadata = false }, session = this.flow, flowWorkId = this.flowWorkId) {
    if (!this.ownsSession(session)) return false
    const editorHost = this.element.querySelector(".source-field")
    const current = this.conflictPayload?.current
    const applied = await applyEditorSource(source, {
      id,
      expectedSource,
      getWorkId: () => this.ownsSession(session) ? flowWorkId : null,
      getSource: () => this.ownsSession(session) ? this.currentSource() : null,
      waitForEditor: () => waitForEditorController(editorHost, editorFor),
      materializeEdits: () => {
        if (this.ownsSession(session)) this.materializeEditorEdits()
      },
      setFallback: value => {
        if (!this.ownsSession(session)) return
        const field = this.sourceField()
        field.value = value
        field.dispatchEvent(new Event("input", { bubbles: true }))
      }
    })
    if (!this.ownsSession(session)) return false
    if (preserveMetadata || !applied || typeof current?.source !== "string" || current.source !== source) return applied

    for (const field of this.fieldTargets) {
      if (!this.ownsSession(session)) return false
      const match = field.name?.match(/\[([^\]]+)\]$/)
      const key = match?.[1]
      if (key && key !== "source" && Object.prototype.hasOwnProperty.call(current, key)) {
        field.value = current[key] == null ? "" : String(current[key])
      }
    }
    return true
  }

  snapshot() {
    return this.fieldTargets.map(field => field.value).join("\u001f")
  }

  snapshotForConflict(current = {}) {
    return this.fieldTargets.map(field => {
      const key = field.name?.match(/\[([^\]]+)\]$/)?.[1]
      return key && Object.prototype.hasOwnProperty.call(current, key)
        ? current[key] == null ? "" : String(current[key])
        : field.value
    }).join("\u001f")
  }

  scheduleSave(delay) {
    if (!this.saveEnabledValue) return
    this.flow?.noteChange(delay)
  }

  setStatus(text, state = "") {
    if (this.hasStatusTarget) {
      this.statusTarget.textContent = text
      this.statusTarget.setAttribute("data-autosave-state", state || (text.startsWith("Save failed") ? "error" : ""))
    }
    if (this.hasRetryTarget) {
      this.retryTarget.hidden = !(text.startsWith("Save failed") || text.startsWith("Save timed out") || state === "conflict" || state === "error")
    }
  }

  updateRevisionTokens(payload) {
    const tokenField = this.element.querySelector('[name$="[base_revision]"]')
    const lockField = this.element.querySelector('[name$="[lock_version]"]')
    if (tokenField && payload.revision_token) tokenField.value = payload.revision_token
    if (lockField && payload.lock_version !== undefined) lockField.value = payload.lock_version
    this.updateReleaseStatus(payload)
  }

  synchronizeCanonicalSource(source) {
    const sourceField = this.element.querySelector('[name$="[source]"]')
    if (!sourceField || sourceField.value === source) return

    this.synchronizingCanonicalSource = true
    try {
      const editor = this.element.querySelector(".source-field")?.editorController
      if (editor?.replaceServerSource) {
        editor.replaceServerSource(source)
      } else {
        sourceField.value = source
        sourceField.dispatchEvent(new Event("input", { bubbles: true }))
      }
    } finally {
      this.synchronizingCanonicalSource = false
    }
  }

  updateReleaseStatus(payload) {
    const status = payload.published_release_status || payload.current?.published_release_status
    const element = this.element.querySelector("[data-release-status]")
    if (!element || !status) return

    element.dataset.releaseStatus = status
    element.textContent = {
      stale: "Published release is stale — republish to present the latest draft.",
      current: "Published release is current.",
      unpublished: ""
    }[status] || ""
  }

  persistLocalDraft(snapshot = this.snapshot()) {
    if (!this.localDraftKey) return false
    const record = {
      key: this.localDraftKey,
      snapshot,
      values: this.fieldTargets.map(field => field.value),
      updatedAt: this.nextDraftRequestUpdatedAt()
    }
    const database = this.database
    this.pendingDraftWrites ??= new Set()
    let pendingWrite
    let storageUnavailable = false
    // The record is an immutable recovery snapshot. Let it finish across a
    // reconnect; request-time ordering prevents it from replacing newer work.
    pendingWrite = Promise.resolve(this.writeDraftInOrder(record, database, undefined, () => {
      storageUnavailable = true
    }))
      .then(saved => {
        if (!saved && storageUnavailable && this.active && this.isNewWork) {
          this.setStatus("Browser recovery is unavailable. Save or copy your changes before leaving.")
        }
        return saved
      })
      .catch(() => {
        if (this.active && this.isNewWork) {
          this.setStatus("Browser recovery is unavailable. Save or copy your changes before leaving.")
        }
        return false
      })
      .finally(() => this.pendingDraftWrites.delete(pendingWrite))
    this.pendingDraftWrites.add(pendingWrite)
    trackPendingDraftWork(record.key, pendingWrite)
    return pendingWrite
  }

  nextDraftRequestUpdatedAt() {
    // Keep request order independent from synthetic storage-version bumps.
    const sharedLastRequest = Number(draftRequestUpdatedAtByKey.get(this.localDraftKey)) || 0
    const requestUpdatedAt = Math.max(
      draftClockNow(),
      (Number(this.lastDraftRequestAt) || 0) + 1,
      sharedLastRequest + 1
    )
    this.lastDraftRequestAt = requestUpdatedAt
    if (this.localDraftKey) {
      draftRequestUpdatedAtByKey.set(
        this.localDraftKey,
        Math.max(Number(draftRequestUpdatedAtByKey.get(this.localDraftKey)) || 0, requestUpdatedAt)
      )
    }
    return requestUpdatedAt
  }

  clearLocalDraft(session = this.flow, key = this.localDraftKey, database = this.database, expectedSnapshot = null, { allowStaleSession = false } = {}) {
    if (!key) return Promise.resolve(false)
    const snapshot = typeof expectedSnapshot === "string" ? expectedSnapshot : expectedSnapshot?.snapshot
    const canDelete = () => allowStaleSession || this.flow === session || (
      snapshot !== null && snapshot !== undefined && this.localDraftKey === key && this.snapshot() === snapshot
    )
    return trackPendingDraftWork(key, this.deleteDraft(key, database, canDelete, expectedSnapshot))
  }

  newWorkDraftToken() {
    try {
      const storage = window.sessionStorage
      const existing = storage?.getItem?.(NEW_WORK_DRAFT_TOKEN_KEY)
      if (existing) return existing
      const token = window.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
      if (typeof storage?.setItem === "function") {
        storage.setItem(NEW_WORK_DRAFT_TOKEN_KEY, token)
        return token
      }
      return fallbackNewWorkDraftToken()
    } catch {
      return fallbackNewWorkDraftToken()
    }
  }

  // Keep the recovery copy until Turbo confirms a successful form submission.
  // The captured request-time cutoff removes older writes while preserving
  // edits requested after submission, including across controller reconnects.
  clearDraftAfterSuccessfulSubmit() {
    this.pendingCreateSubmissions ??= []
    this.pendingSubmitEnds ??= new Set()
    const form = this.element
    const session = this.flow
    const draftKey = this.localDraftKey
    const database = this.database
    const snapshot = Array.isArray(this.fieldTargets) ? this.snapshot() : null
    const expectedVersion = {
      snapshot,
      successfulSubmit: true,
      updatedAt: this.nextDraftRequestUpdatedAt(),
      storageUpdatedAt: Number(this.lastStoredDraftUpdatedAt) || 0,
      databaseStorageUpdatedAt: draftDatabaseUpdatedAtByKey.has(draftKey)
        ? Number(draftDatabaseUpdatedAtByKey.get(draftKey)) || 0
        : Number(this.lastStoredDraftUpdatedAt) || 0,
      localStorageUpdatedAt: draftLocalStorageUpdatedAtByKey.has(draftKey)
        ? Number(draftLocalStorageUpdatedAtByKey.get(draftKey)) || 0
        : Number(this.lastStoredDraftUpdatedAt) || 0,
      requestContextId: DRAFT_WRITE_CONTEXT_ID
    }
    Object.defineProperty(expectedVersion, "operationFence", {
      value: draftKey
        ? this.reserveDraftOperationOrder(draftKey, database).catch(() => null)
        : Promise.resolve(null)
    })
    const pendingDraftWrites = Array.from(this.pendingDraftWrites || [])
    if (typeof window.Turbo === "undefined" || !form?.addEventListener) {
      if (pendingDraftWrites.length === 0) {
        return trackPendingDraftWork(
          draftKey,
          this.clearLocalDraft(session, draftKey, database, expectedVersion, { allowStaleSession: true })
        )
      }
      const cleanup = Promise.allSettled(pendingDraftWrites)
        .then(() => this.clearLocalDraft(session, draftKey, database, expectedVersion, { allowStaleSession: true }))
        .catch(() => false)
      const trackedCleanup = trackPendingDraftWork(draftKey, cleanup)
      this.pendingSubmitEnds.add(trackedCleanup)
      trackedCleanup.then(() => this.pendingSubmitEnds.delete(trackedCleanup))
      return trackedCleanup
    }
    const attempt = {
      session,
      draftKey,
      database,
      snapshot,
      expectedVersion,
      pendingDraftWrites,
      formSubmission: null,
      finish: null,
      startTimeout: null
    }
    let finishSubmitEnd
    const pendingSubmitEnd = new Promise(resolve => { finishSubmitEnd = resolve })
    attempt.finish = finishSubmitEnd
    this.pendingCreateSubmissions.push(attempt)
    this.pendingSubmitEnds.add(pendingSubmitEnd)
    trackPendingDraftWork(draftKey, pendingSubmitEnd)
    this.pendingSubmitEnd = pendingSubmitEnd
    this.ensureCreateSubmitListeners(form)

    // Turbo emits submit-start synchronously while handling the native submit
    // event. Drop an attempt that another handler prevented before Turbo saw it.
    attempt.startTimeout = setTimeout(() => {
      if (!attempt.formSubmission) this.finishCreateSubmitAttempt(attempt, false)
    }, 0)
    pendingSubmitEnd.then(() => {
      this.pendingSubmitEnds.delete(pendingSubmitEnd)
      if (this.pendingSubmitEnd === pendingSubmitEnd) {
        this.pendingSubmitEnd = Array.from(this.pendingSubmitEnds).pop() || null
      }
    })
  }

  ensureCreateSubmitListeners(form) {
    if (this.createSubmitListeners?.form === form) return
    this.createSubmitListeners?.form.removeEventListener?.("turbo:submit-start", this.createSubmitListeners.onStart)
    this.createSubmitListeners?.form.removeEventListener?.("turbo:submit-end", this.createSubmitListeners.onEnd)
    const onStart = event => {
      const formSubmission = event?.detail?.formSubmission
      if (!formSubmission) return
      const attempt = this.pendingCreateSubmissions.find(candidate => !candidate.formSubmission)
      if (!attempt) return
      attempt.formSubmission = formSubmission
      clearTimeout(attempt.startTimeout)
      attempt.startTimeout = null
    }
    const onEnd = event => {
      const formSubmission = event?.detail?.formSubmission
      const attempt = formSubmission
        ? this.pendingCreateSubmissions.find(candidate => candidate.formSubmission === formSubmission)
        : this.pendingCreateSubmissions.find(candidate => candidate.formSubmission)
      if (!attempt) return
      this.finishCreateSubmitAttempt(attempt, event?.detail?.success === true)
    }
    this.createSubmitListeners = { form, onStart, onEnd }
    form.addEventListener("turbo:submit-start", onStart)
    form.addEventListener("turbo:submit-end", onEnd)
  }

  finishCreateSubmitAttempt(attempt, success) {
    const attempts = this.pendingCreateSubmissions || []
    const index = attempts.indexOf(attempt)
    if (index < 0) return
    attempts.splice(index, 1)
    clearTimeout(attempt.startTimeout)
    attempt.startTimeout = null

    if (attempts.length === 0 && this.createSubmitListeners) {
      const { form, onStart, onEnd } = this.createSubmitListeners
      form.removeEventListener?.("turbo:submit-start", onStart)
      form.removeEventListener?.("turbo:submit-end", onEnd)
      this.createSubmitListeners = null
    }

    const finish = () => attempt.finish?.()
    if (!success) {
      finish()
      return
    }
    try {
      const clearDraft = () => {
        try {
          Promise.resolve(this.clearLocalDraft(
            attempt.session,
            attempt.draftKey,
            attempt.database,
            attempt.expectedVersion,
            { allowStaleSession: true }
          ))
            .then(finish, finish)
        } catch {
          finish()
        }
      }
      if ((attempt.pendingDraftWrites || []).length === 0) clearDraft()
      else Promise.allSettled(attempt.pendingDraftWrites).then(clearDraft, clearDraft)
    } catch {
      finish()
    }
  }

  // One-time migration from an older new-work key. By default, restore
  // proceeds from the legacy record if re-keying fails. Explicit recovery can
  // require the destination to hold the selected content before restoring it.
  async adoptLegacyDraft(session = this.flow, {
    draftKey = this.localDraftKey,
    legacyDraftKey = this.legacyLocalDraftKey,
    database = this.database,
    requireRecoverableDestination = false,
    rejectExpired = false,
    onExpired = () => {}
  } = {}) {
    if (!legacyDraftKey || !this.isCurrentSession(session)) return null
    let legacy = await this.readDraft(legacyDraftKey, database)
    if (!this.isCurrentSession(session)) return null
    if (!legacy) return null
    if (rejectExpired && this.isNewWork && newWorkDraftExpired(legacy)) {
      const now = Date.now()
      try {
        await this.deleteDraft(legacyDraftKey, database, () => this.isCurrentSession(session), {
          snapshot: legacy.snapshot,
          values: legacy.values,
          updatedAt: legacy.updatedAt,
          requestContextId: legacy.requestContextId,
          storageUpdatedAt: draftStorageVersion(legacy),
          databaseStorageUpdatedAt: draftBackendStorageVersion(draftDatabaseUpdatedAtByKey, legacyDraftKey, legacy),
          localStorageUpdatedAt: draftBackendStorageVersion(draftLocalStorageUpdatedAtByKey, legacyDraftKey, legacy),
          expiresBefore: now - NEW_WORK_DRAFT_TTL_MS
        })
      } catch {}
      const currentLegacy = await this.readDraft(legacyDraftKey, database).catch(() => null)
      if (!this.isCurrentSession(session)) return null
      if (!currentLegacy || newWorkDraftExpired(currentLegacy)) {
        onExpired()
        return null
      }
      legacy = currentLegacy
    }
    let copied = false
    let adopted = null
    try {
      copied = await this.writeDraftInOrder({ ...legacy, key: draftKey }, database, () => this.isCurrentSession(session))
    } catch {
      // The legacy record below can still restore this visit unless the caller
      // explicitly requires a recoverable destination.
    }
    try {
      adopted = await this.readDraft(draftKey, database)
    } catch {
      // Preserve the legacy source if the destination cannot be verified.
    }
    if (adopted) {
      // A newer per-tab record may have appeared after the initial miss.
      // Restore that winner rather than replaying and persisting the legacy copy.
      if (copied && sameDraftContent(adopted, legacy)) {
        const adoptedCopy = { ...adopted }
        Object.defineProperty(adoptedCopy, "legacySource", {
          value: {
            key: legacyDraftKey,
            snapshot: legacy.snapshot,
            updatedAt: draftRequestUpdatedAt(legacy),
            requestContextId: legacy.requestContextId,
            values: legacy.values,
            storageUpdatedAt: draftStorageVersion(legacy),
            databaseStorageUpdatedAt: draftBackendStorageVersion(draftDatabaseUpdatedAtByKey, legacyDraftKey, legacy),
            localStorageUpdatedAt: draftBackendStorageVersion(draftLocalStorageUpdatedAtByKey, legacyDraftKey, legacy)
          }
        })
        adopted = adoptedCopy
      }
      if (!requireRecoverableDestination || sameDraftContent(adopted, legacy)) return adopted
    }
    return requireRecoverableDestination ? null : legacy
  }

  async offerSharedDraftRecovery(session = this.flow) {
    const target = this.hasSharedDraftRecoveryTarget ? this.sharedDraftRecoveryTarget : null
    const sharedDraftKey = this.sharedLegacyLocalDraftKey
    if (!target || !sharedDraftKey || !this.isNewWork || !this.isCurrentSession(session)) return false
    const initialSnapshot = this.snapshot()
    const database = this.database
    let shared = await this.readDraft(sharedDraftKey, database)
    if (!this.isCurrentSession(session) || this.snapshot() !== initialSnapshot || !shared) return false

    // Recheck both destinations after reading the shared key. Another form may
    // have written a tab draft, or an unsuffixed legacy draft may have appeared
    // while this controller was connecting.
    const [current, legacy] = await Promise.all([
      this.readDraft(this.localDraftKey, database),
      this.legacyLocalDraftKey ? this.readDraft(this.legacyLocalDraftKey, database) : null
    ])
    if (!this.isCurrentSession(session) || this.snapshot() !== initialSnapshot || current || legacy) return false
    if (typeof shared.snapshot !== "string" || !Array.isArray(shared.values) || shared.snapshot === initialSnapshot) return false
    if (newWorkDraftExpired(shared)) {
      await this.deleteDraft(sharedDraftKey, database, () => this.isCurrentSession(session), {
        snapshot: shared.snapshot,
        values: shared.values,
        updatedAt: shared.updatedAt,
        requestContextId: shared.requestContextId,
        storageUpdatedAt: draftStorageVersion(shared),
        databaseStorageUpdatedAt: draftBackendStorageVersion(draftDatabaseUpdatedAtByKey, sharedDraftKey, shared),
        localStorageUpdatedAt: draftBackendStorageVersion(draftLocalStorageUpdatedAtByKey, sharedDraftKey, shared),
        expiresBefore: Date.now() - NEW_WORK_DRAFT_TTL_MS
      })
      shared = await this.readDraft(sharedDraftKey, database).catch(() => null)
      if (!this.isCurrentSession(session) || this.snapshot() !== initialSnapshot || !shared ||
        newWorkDraftExpired(shared) || typeof shared.snapshot !== "string" ||
        !Array.isArray(shared.values) || shared.snapshot === initialSnapshot) return false
      const [currentAfterCleanup, legacyAfterCleanup] = await Promise.all([
        this.readDraft(this.localDraftKey, database),
        this.legacyLocalDraftKey ? this.readDraft(this.legacyLocalDraftKey, database) : null
      ])
      if (!this.isCurrentSession(session) || this.snapshot() !== initialSnapshot ||
        currentAfterCleanup || legacyAfterCleanup) return false
    }
    target.hidden = false
    return true
  }

  async recoverSharedDraft(event) {
    event?.preventDefault()
    const target = this.hasSharedDraftRecoveryTarget ? this.sharedDraftRecoveryTarget : null
    const session = this.flow
    if (!target || !this.isNewWork || !this.isCurrentSession(session) || this.sharedDraftRecoveryInProgress) return false
    const initialSnapshot = this.snapshot()
    this.sharedDraftRecoveryInProgress = true
    this.sharedDraftRecoveryWasInert = Boolean(this.element?.inert)
    if (this.element) this.element.inert = true
    target.disabled = true
    this.setStatus("Recovering previous draft…")
    const recoveryPromise = (async () => {
      let recovered
      let expired = false
      try {
        recovered = await this.adoptLegacyDraft(session, {
          draftKey: this.localDraftKey,
          legacyDraftKey: this.sharedLegacyLocalDraftKey,
          database: this.database,
          requireRecoverableDestination: true,
          rejectExpired: true,
          onExpired: () => { expired = true }
        })
      } catch {
        recovered = null
      }
      if (!this.isCurrentSession(session)) return false
      if (!recovered) {
        target.disabled = false
        if (expired) {
          target.hidden = true
          this.setStatus("This shared draft expired and is no longer available.")
        } else {
          this.setStatus("Draft recovery failed; the saved draft is still available.")
        }
        return false
      }

      target.hidden = true
      if (this.snapshot() !== initialSnapshot) {
        this.setStatus("Draft copied to this tab; your current edits were left unchanged.", "recovered")
        return true
      }
      try {
        await this.restoreLocalDraft(session, recovered, initialSnapshot)
      } catch {
        if (this.isCurrentSession(session)) {
          this.setStatus("Draft copied for this tab. Reload this page to recover it.")
        }
      }
      return true
    })()
    this.sharedDraftRecoveryPromise = recoveryPromise
    try {
      return await recoveryPromise
    } finally {
      if (this.flow === session) {
        if (this.sharedDraftRecoveryPromise === recoveryPromise) this.sharedDraftRecoveryPromise = null
        this.sharedDraftRecoveryInProgress = false
        this.restoreSharedDraftRecoveryInput()
      }
    }
  }

  restoreSharedDraftRecoveryInput() {
    if (typeof this.sharedDraftRecoveryWasInert !== "boolean") return
    if (this.element) this.element.inert = this.sharedDraftRecoveryWasInert
    this.sharedDraftRecoveryWasInert = null
  }

  async restoreLocalDraft(session = this.flow, recordOverride = undefined, initialSnapshotOverride = undefined) {
    if (this.metadataPrunePromise) await this.metadataPrunePromise
    if (!this.localDraftKey || !this.isCurrentSession(session)) return
    const draftKey = this.localDraftKey
    const initialSnapshot = initialSnapshotOverride === undefined ? this.snapshot() : initialSnapshotOverride
    const requestWatermark = Number(draftRequestUpdatedAtByKey.get(draftKey)) || 0
    if (pendingDraftWorkByKey.get(draftKey)?.size) {
      await waitForPendingDraftWork(draftKey)
      if (!this.isCurrentSession(session) || this.snapshot() !== initialSnapshot) return
    }
    const legacyDraftKey = this.legacyLocalDraftKey
    const database = this.database
    const isNewWork = this.isNewWork
    // New-work forms restore unsent drafts exactly like persisted works.
    // A navigation-type heuristic cannot detect a "fresh" Turbo Drive visit
    // (Turbo creates no navigation entries), and silently discarding the
    // draft destroys unsent work and defeats crash recovery. Freshness after
    // a successful create is handled by submit(), which clears the draft on
    // success, and abandonment is bounded by the new-work TTL below.
    let record = recordOverride === undefined ? await this.readDraft(draftKey, database) : recordOverride
    if (pendingDraftWorkByKey.get(draftKey)?.size ||
      (Number(draftRequestUpdatedAtByKey.get(draftKey)) || 0) > Math.max(requestWatermark, draftRequestUpdatedAt(record))) {
      record = await this.readDraftAfterPendingWork(draftKey, database)
    }
    if (!this.isCurrentSession(session)) return
    if (!record && isNewWork) {
      record = await this.adoptLegacyDraft(session, { draftKey, legacyDraftKey, database })
      if (!this.isCurrentSession(session)) return
    }
    if (!record && isNewWork) {
      await this.offerSharedDraftRecovery(session)
      if (!this.isCurrentSession(session)) return
    }
    if (isNewWork && newWorkDraftExpired(record)) {
      await this.deleteDraft(draftKey, database, () => this.isCurrentSession(session), {
        snapshot: record.snapshot,
        values: record.values,
        updatedAt: record.updatedAt,
        requestContextId: record.requestContextId,
        storageUpdatedAt: draftStorageVersion(record),
        databaseStorageUpdatedAt: draftBackendStorageVersion(draftDatabaseUpdatedAtByKey, draftKey, record),
        localStorageUpdatedAt: draftBackendStorageVersion(draftLocalStorageUpdatedAtByKey, draftKey, record),
        expiresBefore: Date.now() - NEW_WORK_DRAFT_TTL_MS
      })
      return
    }
    if (!this.isCurrentSession(session) || !record || typeof record.snapshot !== "string" || !Array.isArray(record.values) || record.snapshot === this.snapshot()) return

    const editorHost = this.element.querySelector(".source-field")
    await this.waitForEditorReady(editorHost)
    if (!this.isCurrentSession(session) || this.snapshot() !== initialSnapshot || record.snapshot === this.snapshot()) return

    return this.withDraftWriteLock(draftKey, async (isLockOwner = () => true) => {
      if (!this.isCurrentSession(session) || this.snapshot() !== initialSnapshot || !isLockOwner()) return
      let latest = await this.readDraft(draftKey, database)
      if (!latest && isNewWork && record.key === legacyDraftKey) {
        latest = await this.readDraft(legacyDraftKey, database)
      }
      if (!this.isCurrentSession(session) || this.snapshot() !== initialSnapshot || !isLockOwner() ||
        !latest || typeof latest.snapshot !== "string" || !Array.isArray(latest.values) || latest.snapshot === this.snapshot()) return
      if (isNewWork && newWorkDraftExpired(latest)) {
        const canDeleteExpired = () => this.isCurrentSession(session) && isLockOwner()
        if (isLockOwner.databaseLock) canDeleteExpired.databaseLock = isLockOwner.databaseLock
        await this.deleteDraftLocked(draftKey, database, canDeleteExpired, {
          snapshot: latest.snapshot,
          values: latest.values,
          updatedAt: latest.updatedAt,
          requestContextId: latest.requestContextId,
          storageUpdatedAt: draftStorageVersion(latest),
          databaseStorageUpdatedAt: draftBackendStorageVersion(draftDatabaseUpdatedAtByKey, draftKey, latest),
          localStorageUpdatedAt: draftBackendStorageVersion(draftLocalStorageUpdatedAtByKey, draftKey, latest),
          expiresBefore: Date.now() - NEW_WORK_DRAFT_TTL_MS
        })
        return
      }

      const sourceField = this.fieldTargets.find(field => field.name?.endsWith("[source]"))
      const sourceIndex = sourceField ? this.fieldTargets.indexOf(sourceField) : -1
      if (sourceField && typeof latest.values[sourceIndex] !== "string") return
      if (this.isCurrentSession(session) && sourceField && !editorHost?.editorController && editorHost) {
        editorHost.dataset.editorInitialSourceValue = JSON.stringify(latest.values[sourceIndex])
      }

      latest.values.forEach((value, index) => {
        if (!this.isCurrentSession(session) || !isLockOwner()) return
        const field = this.fieldTargets[index]
        if (typeof value !== "string" || !field || field.value === value) return
        field.value = value
        field.dispatchEvent(new Event("input", { bubbles: true }))
      })
      if (!this.isCurrentSession(session) || !isLockOwner()) return
      const legacySource = record?.legacySource
      if (legacySource && sameDraftContent(latest, record) && this.snapshot() === latest.snapshot) {
        const canDeleteSource = () => this.isCurrentSession(session) && isLockOwner() &&
          this.snapshot() === latest.snapshot
        await this.deleteDraft(legacySource.key, database, canDeleteSource, {
          snapshot: legacySource.snapshot,
          values: legacySource.values,
          updatedAt: legacySource.updatedAt,
          requestContextId: legacySource.requestContextId,
          storageUpdatedAt: legacySource.storageUpdatedAt,
          databaseStorageUpdatedAt: legacySource.databaseStorageUpdatedAt,
          localStorageUpdatedAt: legacySource.localStorageUpdatedAt
        })
      }
      this.scheduleSave(this.delayValue)
      this.setStatus("Recovered unsent changes", "recovered")
    }, database)
  }

  attachSessionToEditor(session = this.flow) {
    if (!this.isCurrentSession(session)) return
    const editorHost = this.element.querySelector(".source-field")
    if (!editorHost) return
    const ready = editorFor(editorHost)
    if (ready?.editorReady) {
      if (this.isCurrentSession(session)) ready.attachSession(session)
      return
    }
    waitForEditorController(editorHost, editorFor).then(
      editor => {
        if (this.isCurrentSession(session) && editor && !editor.destroyed) editor.attachSession(session)
      },
      () => {}
    )
  }

  waitForEditorReady(editorHost) {
    if (!editorHost || editorHost.editorController) return Promise.resolve()

    return new Promise((resolve) => {
      let timeout
      const finish = () => {
        editorHost.removeEventListener("elef:editor-ready", finish)
        clearTimeout(timeout)
        if (this.editorReadyCleanup === finish) this.editorReadyCleanup = null
        resolve()
      }
      this.editorReadyCleanup = finish
      editorHost.addEventListener("elef:editor-ready", finish, { once: true })
      timeout = setTimeout(finish, 5_000)
      if (editorHost.editorController) finish()
    })
  }

  openDatabase() {
    try {
      if (!window.indexedDB) return null

      return new Promise((resolve) => {
        let settled = false
        const resolveOnce = (database) => {
          if (settled) {
            database?.close()
            return
          }
          settled = true
          resolve(database)
        }
        const request = window.indexedDB.open(DATABASE_NAME, DATABASE_VERSION)
        request.onupgradeneeded = () => {
          if (!request.result.objectStoreNames.contains(STORE_NAME)) {
            request.result.createObjectStore(STORE_NAME, { keyPath: "key" })
          }
        }
        request.onsuccess = () => resolveOnce(request.result)
        request.onerror = () => resolveOnce(null)
        request.onblocked = () => resolveOnce(null)
      })
    } catch (_error) {
      return null
    }
  }

  async readDraft(key, databasePromise = this.database) {
    let databaseStoredRecord = null
    try {
      const database = await databasePromise
      if (database) {
        databaseStoredRecord = await new Promise((resolve) => {
          const transaction = database.transaction(STORE_NAME, "readonly")
          const request = transaction.objectStore(STORE_NAME).get(key)
          request.onsuccess = () => resolve(request.result || null)
          request.onerror = () => resolve(null)
        })
      }
    } catch (_error) {
      databaseStoredRecord = null
    }

    let localStoredRecord = null
    try {
      localStoredRecord = JSON.parse(window.localStorage.getItem(this.storageKey(key)) || "null")
    } catch (_error) {
      localStoredRecord = null
    }

    const databaseHighWater = draftStorageVersion(databaseStoredRecord)
    const localHighWater = draftStorageVersion(localStoredRecord)
    const globalDeletionHighWater = Math.max(
      isGlobalDraftTombstone(databaseStoredRecord) ? databaseHighWater : 0,
      isGlobalDraftTombstone(localStoredRecord) ? localHighWater : 0
    )
    for (const candidate of [databaseStoredRecord?.operationFence, localStoredRecord?.operationFence]) {
      const currentFence = draftOperationFenceByKey.get(key)
      const comparison = compareDraftOperationOrder(candidate, currentFence)
      if (candidate && (!currentFence || (comparison !== null && comparison > 0))) {
        draftOperationFenceByKey.set(key, candidate)
      }
    }
    const operationFence = draftOperationFenceByKey.get(key)
    const databaseCandidate = isDeletedDraftRecord(databaseStoredRecord) ? null : databaseStoredRecord
    const localCandidate = isDeletedDraftRecord(localStoredRecord) ? null : localStoredRecord
    const databaseRecord = databaseCandidate && (
      globalDeletionHighWater === 0 || draftStorageVersion(databaseCandidate) > globalDeletionHighWater ||
      draftOperationIsAfterFence(databaseCandidate.operationOrder, operationFence)
    ) ? databaseCandidate : null
    const localRecord = localCandidate && (
      globalDeletionHighWater === 0 || draftStorageVersion(localCandidate) > globalDeletionHighWater ||
      draftOperationIsAfterFence(localCandidate.operationOrder, operationFence)
    ) ? localCandidate : null
    let record
    if (!databaseRecord) record = localRecord
    else if (!localRecord) record = databaseRecord
    else {
      const operationOrder = compareDraftOperationOrder(localRecord.operationOrder, databaseRecord.operationOrder)
      record = operationOrder > 0 || (operationOrder === 0 &&
        draftRequestUpdatedAt(localRecord) > draftRequestUpdatedAt(databaseRecord))
        ? localRecord
        : databaseRecord
    }
    const storageHighWater = Math.max(databaseHighWater, localHighWater, draftStorageVersion(record))
    draftDatabaseUpdatedAtByKey.set(
      key,
      Math.max(Number(draftDatabaseUpdatedAtByKey.get(key)) || 0, databaseHighWater)
    )
    draftLocalStorageUpdatedAtByKey.set(
      key,
      Math.max(Number(draftLocalStorageUpdatedAtByKey.get(key)) || 0, localHighWater)
    )
    this.lastDraftUpdatedAt = Math.max(Number(this.lastDraftUpdatedAt) || 0, storageHighWater)
    this.lastDeletedDraftUpdatedAt = Math.max(
      Number(this.lastDeletedDraftUpdatedAt) || 0,
      globalDeletionHighWater
    )
    this.lastStoredDraftUpdatedAt = Math.max(
      Number(this.lastStoredDraftUpdatedAt) || 0,
      storageHighWater
    )
    this.lastDraftRequestAt = Math.max(Number(this.lastDraftRequestAt) || 0, draftRequestUpdatedAt(record))
    if (this.localDraftKey) {
      draftUpdatedAtByKey.set(
        this.localDraftKey,
        Math.max(Number(draftUpdatedAtByKey.get(this.localDraftKey)) || 0, this.lastDraftUpdatedAt)
      )
      draftRequestUpdatedAtByKey.set(
        this.localDraftKey,
        Math.max(Number(draftRequestUpdatedAtByKey.get(this.localDraftKey)) || 0, this.lastDraftRequestAt)
      )
    }
    return record
  }

  async readDraftAfterPendingWork(key, databasePromise = this.database) {
    while (true) {
      if (pendingDraftWorkByKey.get(key)?.size) await waitForPendingDraftWork(key)
      const requestWatermark = Number(draftRequestUpdatedAtByKey.get(key)) || 0
      const record = await this.readDraft(key, databasePromise)
      if (pendingDraftWorkByKey.get(key)?.size) continue
      const latestRequest = Number(draftRequestUpdatedAtByKey.get(key)) || 0
      if (latestRequest > Math.max(requestWatermark, draftRequestUpdatedAt(record))) continue
      return record
    }
  }

  async writeDraftInOrder(record, databasePromise = this.database, canWrite = () => true, onStorageUnavailable = () => {}) {
    const sharedOperationOrder = this.reserveDraftOperationOrder(record.key, databasePromise).catch(() => null)
    return this.withDraftWriteLock(record.key, async (isLockOwner = () => true) => {
      const canWriteLocked = () => canWrite() && isLockOwner()
      if (isLockOwner.databaseLock) canWriteLocked.databaseLock = isLockOwner.databaseLock
      if (isLockOwner.operationOrder) canWriteLocked.operationOrder = isLockOwner.operationOrder
      if (!canWriteLocked()) return false
      const existing = await this.readDraft(record.key, databasePromise)
      if (!canWriteLocked()) return false
      const operationOrder = isLockOwner.operationOrder || null
      if (draftWriteIsFenced(operationOrder, draftOperationFenceByKey.get(record.key))) return false

      const existingUpdatedAt = Number(existing?.updatedAt || 0)
      const existingRequestUpdatedAt = draftRequestUpdatedAt(existing)
      const requestedUpdatedAt = draftRequestUpdatedAt(record)
      const existingOperationOrder = compareDraftOperationOrder(existing?.operationOrder, operationOrder)
      const requestContextId = record.requestContextId || DRAFT_WRITE_CONTEXT_ID
      const sameRequestContext = existing?.requestContextId === requestContextId
      if (existingOperationOrder > 0) return sameDraftContent(existing, record)
      if (existing?.operationOrder && operationOrder && existingOperationOrder === null) return sameDraftContent(existing, record)
      // Compare original request times, not storage versions: an equal-time
      // write may have received a synthetic version increment.
      if (existing && (sameRequestContext || !existing?.operationOrder || !operationOrder ||
        (existingOperationOrder !== null && existingOperationOrder >= 0)) &&
        existingRequestUpdatedAt >= requestedUpdatedAt) {
        return sameDraftContent(existing, record)
      }

      const updatedAt = Math.max(requestedUpdatedAt, existingUpdatedAt + (existing ? 1 : 0))
      this.lastDraftUpdatedAt = Math.max(Number(this.lastDraftUpdatedAt) || 0, updatedAt)
      this.lastDraftRequestAt = Math.max(Number(this.lastDraftRequestAt) || 0, requestedUpdatedAt)
      if (this.localDraftKey) {
        draftUpdatedAtByKey.set(
          this.localDraftKey,
          Math.max(Number(draftUpdatedAtByKey.get(this.localDraftKey)) || 0, updatedAt)
        )
        draftRequestUpdatedAtByKey.set(
          this.localDraftKey,
          Math.max(Number(draftRequestUpdatedAtByKey.get(this.localDraftKey)) || 0, requestedUpdatedAt)
        )
      }
      return this.writeDraft({
        ...record,
        operationOrder,
        requestUpdatedAt: requestedUpdatedAt,
        updatedAt
      }, databasePromise, canWriteLocked, onStorageUnavailable)
      }, databasePromise, sharedOperationOrder)
  }

  withDraftWriteLock(
    key,
    callback,
    databasePromise = this.database,
    sharedOperationOrder = null,
    reserveOperationOrder = true
  ) {
    let locks
    try {
      locks = typeof window === "undefined" ? null : window.navigator?.locks
    } catch (_error) {
      locks = null
    }
    if (typeof locks?.request !== "function") {
      return this.withFallbackDraftWriteLock(
        key,
        callback,
        databasePromise,
        sharedOperationOrder,
        reserveOperationOrder
      )
    }

    let callbackStarted = false
    const requestLock = operationOrder => locks.request(`elef-draft:${key}`, () => {
        callbackStarted = true
        const run = order => {
          const isLockOwner = () => !draftOperationOrderExpired(key, order)
          isLockOwner.operationOrder = order
          return callback(isLockOwner)
        }
        if (operationOrder || !reserveOperationOrder) return run(operationOrder)
        return Promise.resolve(this.nextDraftOperationOrder(key, databasePromise)).then(run)
      })

    let requested
    try {
      requested = sharedOperationOrder
        ? Promise.resolve(sharedOperationOrder).then(operationOrder => requestLock(operationOrder))
        : requestLock(null)
    } catch (_error) {
      return this.withFallbackDraftWriteLock(
        key,
        callback,
        databasePromise,
        sharedOperationOrder,
        reserveOperationOrder
      )
    }
    return Promise.resolve(requested).catch(error => {
      if (callbackStarted) throw error
      return this.withFallbackDraftWriteLock(
        key,
        callback,
        databasePromise,
        sharedOperationOrder,
        reserveOperationOrder
      )
    })
  }

  async withDraftOperationReservationLock(key, callback, databasePromise = this.database) {
    const queueKey = String(key)
    const previous = draftOperationReservationQueuesByKey.get(queueKey) || Promise.resolve()
    let releaseQueue
    const current = new Promise(resolve => { releaseQueue = resolve })
    draftOperationReservationQueuesByKey.set(queueKey, current)
    await previous.catch(() => {})
    try {
      let locks
      try { locks = typeof window === "undefined" ? null : window.navigator?.locks } catch {}
      if (typeof locks?.request === "function") {
        let callbackStarted = false
        try {
          return await locks.request(`elef-draft-order:${key}`, () => {
            callbackStarted = true
            return callback(() => true, "webLocks")
          })
        } catch (error) {
          if (callbackStarted) throw error
        }
      }

      const reservationKey = `__elef_draft_order_reservation__:${encodeURIComponent(key)}`
      let storageCallbackStarted = false
      try {
        return await this.withFallbackStorageLock(
          reservationKey,
          isLockOwner => {
            storageCallbackStarted = true
            return callback(isLockOwner, "localStorage")
          },
          databasePromise,
          null,
          false,
          false
        )
      } catch (error) {
        if (storageCallbackStarted || error?.code !== "DRAFT_LOCAL_STORAGE_LOCK_UNAVAILABLE") throw error
        let database
        let settled = false
        const opening = Promise.resolve(databasePromise).then(
          value => { database = value; settled = true },
          () => { settled = true }
        )
        await Promise.resolve()
        if (!settled) throw error
        await opening
        if (!database) throw error
        return this.withIndexedDbDraftLock(
          reservationKey,
          isLockOwner => callback(isLockOwner, "indexedDB"),
          Promise.resolve(database),
          null,
          false
        )
      }
    } finally {
      releaseQueue()
      if (draftOperationReservationQueuesByKey.get(queueKey) === current) {
        draftOperationReservationQueuesByKey.delete(queueKey)
      }
    }
  }

  async nextIndexedDbDraftOperationOrder(key, database) {
    const sequenceKey = `${DRAFT_DATABASE_SEQUENCE_PREFIX}${encodeURIComponent(key)}`
    const reservedAt = Date.now()
    return new Promise((resolve, reject) => {
      let transaction
      let order = null
      try {
        transaction = database.transaction(STORE_NAME, "readwrite")
      } catch (error) {
        reject(error)
        return
      }
      transaction.oncomplete = () => resolve(order)
      transaction.onabort = transaction.onerror = () => reject(new Error("Could not register browser draft operation order."))
      const store = transaction.objectStore(STORE_NAME)
      let epochRecord = null
      let sequenceRecord = null
      let draftRecord = null
      let reads = 0
      const allocate = () => {
        reads += 1
        if (reads !== 3) return

        const previousEpoch = Number(epochRecord?.epoch) || 0
        const hasCurrentEpoch = Number.isSafeInteger(previousEpoch) && previousEpoch > 0 &&
          typeof epochRecord?.generation === "string" && epochRecord.generation
        const workerEpoch = hasCurrentEpoch
          ? epochRecord
          : {
            key: "__elef_draft_worker_epoch__",
            epoch: Math.max(0, previousEpoch) + 1,
            generation: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`,
            updatedAt: reservedAt
          }
        if (!hasCurrentEpoch) store.put(workerEpoch)

        const previousOrder = draftRecord?.operationOrder
        const previousFence = draftRecord?.operationFence
        const isIndexedDbOrder = candidate => candidate?.kind === "indexedDB" || candidate?.kind === "indexedDBLocked"
        const sequenceHighWater = Math.max(
          Number(sequenceRecord?.sequence) || 0,
          isIndexedDbOrder(previousOrder) ? Number(previousOrder.sequence) || 0 : 0,
          isIndexedDbOrder(previousFence) ? Number(previousFence.sequence) || 0 : 0,
          previousOrder?.workerEpoch === workerEpoch.epoch && previousOrder?.generation === workerEpoch.generation
            ? Number(previousOrder.sequence) || 0
            : 0,
          previousFence?.workerEpoch === workerEpoch.epoch && previousFence?.generation === workerEpoch.generation
            ? Number(previousFence.sequence) || 0
            : 0
        )
        const sequence = sequenceHighWater + 1
        store.put({ key: sequenceKey, sequence, updatedAt: reservedAt })
        order = {
          kind: "indexedDB",
          generation: workerEpoch.generation,
          workerEpoch: workerEpoch.epoch,
          sequence,
          reservedAt
        }
      }
      const epochRequest = store.get("__elef_draft_worker_epoch__")
      epochRequest.onsuccess = () => { epochRecord = epochRequest.result; allocate() }
      epochRequest.onerror = () => { try { transaction.abort() } catch {} }
      const sequenceRequest = store.get(sequenceKey)
      sequenceRequest.onsuccess = () => { sequenceRecord = sequenceRequest.result; allocate() }
      sequenceRequest.onerror = () => { try { transaction.abort() } catch {} }
      const draftRequest = store.get(key)
      draftRequest.onsuccess = () => { draftRecord = draftRequest.result; allocate() }
      draftRequest.onerror = () => { try { transaction.abort() } catch {} }
    })
  }

  nextLocalStorageDraftOperationOrder(key) {
    let storage
    try { storage = typeof window === "undefined" ? null : window.localStorage } catch (_error) { storage = null }
    if (typeof storage?.getItem !== "function" || typeof storage?.setItem !== "function") {
      throw new Error("Could not register browser draft operation order.")
    }
    const sequenceKey = `${DRAFT_STORAGE_SEQUENCE_PREFIX}${encodeURIComponent(key)}`
    let sequence = 0
    try {
      const current = JSON.parse(storage.getItem(sequenceKey) || "null")
      sequence = (Number(current?.sequence) || 0) + 1
      const generation = typeof current?.generation === "string" && current.generation
        ? current.generation
        : globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
      const reservedAt = Date.now()
      storage.setItem(sequenceKey, JSON.stringify({ generation, sequence, updatedAt: reservedAt }))
      return { kind: "localStorage", generation, sequence, reservedAt }
    } catch (error) {
      const unavailable = new Error("Could not register localStorage draft operation order.", { cause: error })
      unavailable.code = "DRAFT_LOCAL_STORAGE_LOCK_UNAVAILABLE"
      throw unavailable
    }
  }

  readLocalDraftRecord(key) {
    try {
      const storage = typeof window === "undefined" ? null : window.localStorage
      return JSON.parse(storage?.getItem?.(this.storageKey(key)) || "null")
    } catch {
      return null
    }
  }

  async nextDraftOperationOrder(key, databasePromise = this.database) {
    try {
      return this.nextLocalStorageDraftOperationOrder(key)
    } catch (localStorageError) {
      let database
      try { database = await databasePromise } catch (_error) { database = null }
      if (!database) return null
      const operationOrder = await this.nextIndexedDbDraftOperationOrder(key, database)
      return operationOrder ? { ...operationOrder, kind: "indexedDBLocked" } : null
    }
  }

  async reserveFallbackDraftOperationOrder(key, databasePromise = this.database, preferIndexedDb = false) {
    const reserveSequence = async () => {
      const existing = this.readLocalDraftRecord(key)
      const existingOrder = existing?.operationOrder || existing?.operationFence
      if (existingOrder?.kind === "localStorage") {
        try { return this.nextLocalStorageDraftOperationOrder(key) } catch {
          return { kind: "unsequenced", reservedAt: Date.now() }
        }
      }
      const needsIndexedDbOrder = preferIndexedDb || Boolean(existingOrder)
      if (!needsIndexedDbOrder) {
        try { return this.nextLocalStorageDraftOperationOrder(key) } catch {}
      }
      let database = null
      let databaseSettled = false
      const databaseOpening = Promise.resolve(databasePromise).then(
        value => { database = value; databaseSettled = true },
        () => { databaseSettled = true }
      )
      await Promise.resolve()
      if (!databaseSettled) return { kind: "unsequenced", reservedAt: Date.now() }
      try {
        await databaseOpening
      } catch {}
      if (database) {
        try { return await this.nextIndexedDbDraftOperationOrder(key, database) } catch {}
      }
      if (!existingOrder) {
        try { return this.nextLocalStorageDraftOperationOrder(key) } catch {}
      }
      return { kind: "unsequenced", reservedAt: Date.now() }
    }

    try {
      return await this.withDraftOperationReservationLock(key, reserveSequence, databasePromise)
    } catch {
      // Without a shared worker, writable localStorage, or an already-open
      // IndexedDB connection, there is no cross-context order to claim.
      // Mark the operation incomparable so a later cleanup fails closed.
      return { kind: "unsequenced", reservedAt: Date.now() }
    }
  }

  reserveDraftOperationOrder(key, databasePromise = this.database) {
    const localRecord = this.readLocalDraftRecord(key)
    const localOrder = localRecord?.operationOrder || localRecord?.operationFence
    if (localOrder?.kind === "localStorage") {
      return this.reserveFallbackDraftOperationOrder(key, databasePromise)
    }
    return reserveSharedDraftOperationOrder(key)
      .catch(() => null)
      .then(sharedOrder => {
        const workerEpoch = Number(sharedOrder?.workerEpoch)
        const reservedAt = Number(sharedOrder?.reservedAt)
        if (sharedOrder && Number.isSafeInteger(workerEpoch) && workerEpoch > 0 &&
          Number.isSafeInteger(sharedOrder.sequence) && sharedOrder.sequence > 0 &&
          Number.isFinite(reservedAt)) return sharedOrder
        const preferIndexedDb = sharedOrder?.kind === "sharedWorkerTimeout" ||
          Boolean(localOrder && localOrder.kind !== "localStorage")
        return this.reserveFallbackDraftOperationOrder(key, databasePromise, preferIndexedDb)
      })
  }

  async withFallbackDraftWriteLock(
    key,
    callback,
    databasePromise = this.database,
    sharedOperationOrder = null,
    reserveOperationOrder = true
  ) {
    const queueKey = String(key)
    const previous = draftWriteQueuesByKey.get(queueKey) || Promise.resolve()
    let releaseQueue
    const current = new Promise(resolve => { releaseQueue = resolve })
    draftWriteQueuesByKey.set(queueKey, current)
    await previous.catch(() => {})
    try {
      let callbackStarted = false
      try {
        return await this.withFallbackStorageLock(queueKey, isLockOwner => {
          callbackStarted = true
          return callback(isLockOwner)
        }, databasePromise, sharedOperationOrder, reserveOperationOrder)
      } catch (error) {
        if (callbackStarted || error?.code !== "DRAFT_LOCAL_STORAGE_LOCK_UNAVAILABLE") throw error
        return await this.withIndexedDbDraftLock(
          queueKey,
          callback,
          databasePromise,
          sharedOperationOrder,
          reserveOperationOrder
        )
      }
    } finally {
      releaseQueue()
      if (draftWriteQueuesByKey.get(queueKey) === current) draftWriteQueuesByKey.delete(queueKey)
    }
  }

  async withIndexedDbDraftLock(
    key,
    callback,
    databasePromise = this.database,
    sharedOperationOrder = null,
    reserveOperationOrder = true
  ) {
    const requestOrder = await Promise.resolve(sharedOperationOrder).catch(() => null)
    let database
    try {
      database = await databasePromise
    } catch (_error) {
      database = null
    }
    if (!database) throw new Error("Could not establish exclusive access to browser draft storage.")

    const lockKey = `${DRAFT_DATABASE_LOCK_PREFIX}${encodeURIComponent(key)}`
    const token = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const deadline = Date.now() + DRAFT_WRITE_LOCK_TIMEOUT_MS
    let leaseExpiresAt = 0
    let lost = false
    const updateLock = mutate => new Promise(resolve => {
      let transaction
      let result = false
      try {
        transaction = database.transaction(STORE_NAME, "readwrite")
      } catch (_error) {
        resolve(false)
        return
      }
      transaction.oncomplete = () => resolve(result)
      transaction.onabort = transaction.onerror = () => resolve(false)
      const store = transaction.objectStore(STORE_NAME)
      const request = store.get(lockKey)
      request.onsuccess = () => {
        try {
          result = mutate(store, request.result) === true
        } catch (_error) {
          try { transaction.abort() } catch { resolve(false) }
        }
      }
      request.onerror = () => {
        try { transaction.abort() } catch { resolve(false) }
      }
    })

    let acquired = false
    const operationOrder = requestOrder || (reserveOperationOrder
      ? await this.nextIndexedDbDraftOperationOrder(key, database)
      : null)
    while (Date.now() < deadline) {
      const requestedExpiry = Date.now() + DRAFT_WRITE_LOCK_LEASE_MS
      acquired = await updateLock((store, current) => {
        if (current && Number(current.expiresAt) > Date.now() && current.token !== token) return false
        store.put({ key: lockKey, token, expiresAt: requestedExpiry })
        leaseExpiresAt = requestedExpiry
        return true
      })
      if (acquired) break
      await new Promise(resolve => setTimeout(resolve, DRAFT_WRITE_LOCK_RETRY_MS))
    }
    if (!acquired) throw new Error("Timed out waiting for the IndexedDB draft lock.")

    const isLockOwner = () => !lost && leaseExpiresAt > Date.now() &&
      !draftOperationOrderExpired(key, operationOrder)
    isLockOwner.databaseLock = { key: lockKey, token }
    isLockOwner.operationOrder = operationOrder
    let heartbeat = null
    let heartbeatWork = null
    heartbeat = setInterval(() => {
      if (heartbeatWork || !isLockOwner()) return
      heartbeatWork = updateLock((store, current) => {
        if (!current || current.token !== token || Number(current.expiresAt) <= Date.now()) return false
        const renewedExpiry = Date.now() + DRAFT_WRITE_LOCK_LEASE_MS
        store.put({ ...current, expiresAt: renewedExpiry })
        leaseExpiresAt = renewedExpiry
        return true
      }).then(renewed => {
        if (!renewed) lost = true
      }).finally(() => { heartbeatWork = null })
    }, Math.floor(DRAFT_WRITE_LOCK_LEASE_MS / 3))

    try {
      return await callback(isLockOwner)
    } finally {
      clearInterval(heartbeat)
      if (heartbeatWork) await heartbeatWork
      await updateLock((store, current) => {
        if (!current || current.token === token) store.put({ key: lockKey, token: null, expiresAt: 0 })
        return true
      })
    }
  }

  async withFallbackStorageLock(
    key,
    callback,
    databasePromise = this.database,
    sharedOperationOrder = null,
    reserveOperationOrder = true,
    fallbackToIndexedDb = true
  ) {
    let storage
    try {
      storage = typeof window === "undefined" ? null : window.localStorage
    } catch (_error) {
      storage = null
    }
    if (typeof storage?.getItem !== "function" || typeof storage?.setItem !== "function" ||
      typeof storage?.key !== "function" || !Number.isFinite(Number(storage.length))) {
      if (!fallbackToIndexedDb) {
        const unavailable = new Error("Could not establish localStorage draft ordering.")
        unavailable.code = "DRAFT_LOCAL_STORAGE_LOCK_UNAVAILABLE"
        throw unavailable
      }
      return this.withIndexedDbDraftLock(
        key,
        callback,
        databasePromise,
        sharedOperationOrder,
        reserveOperationOrder
      )
    }

    const lockPrefix = `${DRAFT_WRITE_LOCK_PREFIX}${encodeURIComponent(key)}.`
    const lockKey = `${lockPrefix}${DRAFT_WRITE_CONTEXT_ID}`
    const token = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const deadline = Date.now() + DRAFT_WRITE_LOCK_TIMEOUT_MS
    const readEntry = storageKey => {
      try {
        const serialized = storage.getItem(storageKey)
        if (!serialized) return null
        const entry = JSON.parse(serialized)
        return typeof entry?.token === "string" && typeof entry?.writerId === "string" &&
          Number.isFinite(Number(entry.ticket)) && Number.isFinite(Number(entry.expiresAt))
          ? entry
          : null
      } catch (_error) {
        throw new Error("Could not read the browser draft lock.")
      }
    }
    const readEntries = () => {
      const listKeys = () => {
        const length = Number(storage.length)
        if (!Number.isInteger(length) || length < 0) throw new Error("Invalid browser storage key count.")
        const keys = []
        for (let index = 0; index < length; index += 1) {
          const storageKey = storage.key(index)
          if (typeof storageKey === "string") keys.push(storageKey)
        }
        if (Number(storage.length) !== length) return null
        return keys
      }
      try {
        const allKeys = listKeys()
        if (allKeys && typeof storage.removeItem === "function") {
          for (const storageKey of allKeys) {
            if (!storageKey.startsWith(DRAFT_WRITE_LOCK_PREFIX)) continue
            const entry = readEntry(storageKey)
            if (!entry || Number(entry.expiresAt) > Date.now()) continue
            // An expired lease cannot authorize a resumed owner to write; its
            // ownership check fails before any draft mutation.
            try { storage.removeItem(storageKey) } catch {}
          }
        }
        for (let attempt = 0; attempt < 4; attempt += 1) {
          const before = listKeys()
          if (!before) continue
          const entries = before
            .filter(storageKey => storageKey.startsWith(lockPrefix))
            .map(readEntry)
            .filter(Boolean)
          const after = listKeys()
          if (after && before.length === after.length && before.every((key, index) => key === after[index])) {
            return entries
          }
        }
      } catch (_error) {
        throw new Error("Could not enumerate browser draft locks.")
      }
      throw new Error("Browser draft lock slots changed during enumeration.")
    }
    const writeEntry = entry => {
      try {
        storage.setItem(lockKey, JSON.stringify(entry))
      } catch (error) {
        const unavailable = new Error("Could not claim the browser draft lock.", { cause: error })
        unavailable.code = "DRAFT_LOCAL_STORAGE_LOCK_UNAVAILABLE"
        throw unavailable
      }
    }
    const activeEntry = entry => Number(entry.expiresAt) > Date.now()
    const currentEntry = () => readEntry(lockKey)
    const comparePriority = (left, right) => Number(left.ticket) - Number(right.ticket) ||
      String(left.writerId).localeCompare(String(right.writerId))

    let ticket = 0
    let lost = false
    let heartbeat = null
    const previousOwnEntry = readEntry(lockKey)
    const initialEntry = {
      token,
      writerId: DRAFT_WRITE_CONTEXT_ID,
      choosing: true,
      ticket: Number(previousOwnEntry?.ticket) || 0,
      expiresAt: Date.now() + DRAFT_WRITE_LOCK_LEASE_MS
    }

    try {
      // Each context owns one slot while active. Choosing and bakery tickets
      // coordinate simultaneous entry; expired leases can be pruned safely.
      writeEntry(initialEntry)
      const maximumTicket = readEntries()
        .filter(entry => Number(entry.ticket) > 0)
        .reduce((maximum, entry) => Math.max(maximum, Number(entry.ticket)), 0)
      ticket = maximumTicket + 1
      writeEntry({ ...initialEntry, choosing: false, ticket, expiresAt: Date.now() + DRAFT_WRITE_LOCK_LEASE_MS })

      const isLockOwner = () => {
        if (lost || draftOperationOrderExpired(key, isLockOwner.operationOrder)) return false
        let owner
        try {
          owner = currentEntry()
        } catch (_error) {
          lost = true
          return false
        }
        if (!owner || owner.token !== token || Number(owner.ticket) !== ticket || !activeEntry(owner)) {
          lost = true
          return false
        }
        return true
      }
      heartbeat = setInterval(() => {
        if (!isLockOwner()) return
        try {
          const owner = currentEntry()
          writeEntry({ ...owner, expiresAt: Date.now() + DRAFT_WRITE_LOCK_LEASE_MS })
        } catch (_error) {
          lost = true
        }
      }, Math.floor(DRAFT_WRITE_LOCK_LEASE_MS / 3))

      while (Date.now() < deadline) {
        if (!isLockOwner()) throw new Error("Lost the browser draft lock before entering its critical section.")
        const blocked = readEntries().some(entry => {
          if (entry.writerId === DRAFT_WRITE_CONTEXT_ID || !activeEntry(entry)) return false
          if (entry.choosing === true) return true
          return Number(entry.ticket) > 0 && comparePriority(entry, { ticket, writerId: DRAFT_WRITE_CONTEXT_ID }) < 0
        })
        if (!blocked) {
          if (reserveOperationOrder) {
            isLockOwner.operationOrder = await Promise.resolve(sharedOperationOrder).catch(() => null) ||
              await this.nextDraftOperationOrder(key, databasePromise) || {
                kind: "localStorageTicket",
                ticket,
                writerId: DRAFT_WRITE_CONTEXT_ID,
                reservedAt: Date.now()
              }
          }
          if (!isLockOwner()) return false
          return await callback(isLockOwner)
        }
        await new Promise(resolve => setTimeout(resolve, DRAFT_WRITE_LOCK_RETRY_MS))
      }
      throw new Error("Timed out waiting for the browser draft lock.")
    } finally {
      clearInterval(heartbeat)
      try {
        const owner = currentEntry()
        if (owner?.token === token) {
          writeEntry({ ...owner, choosing: false, expiresAt: 0 })
        }
      } catch (_error) {
        // Lock records expire if the browser storage cannot release them.
      }
    }
  }

  async writeDraft(record, databasePromise = this.database, canWrite = () => true, onStorageUnavailable = () => {}) {
    let database
    const databaseLock = canWrite.databaseLock || null
    const requestUpdatedAt = draftRequestUpdatedAt(record)
    let writeRecord = {
      ...record,
      requestUpdatedAt,
      requestContextId: record.requestContextId || DRAFT_WRITE_CONTEXT_ID
    }
    if (draftWriteIsFenced(writeRecord.operationOrder, draftOperationFenceByKey.get(record.key))) return false
    try {
      database = await databasePromise
    } catch (_error) {
      database = null
    }
    if (!canWrite()) return false

    if (database) {
      try {
        if (!canWrite()) return false
        let committedRecord = null
        const committed = await new Promise((resolve) => {
          const transaction = database.transaction(STORE_NAME, "readwrite")
          transaction.oncomplete = () => resolve(true)
          transaction.onabort = transaction.onerror = () => resolve(false)
          const store = transaction.objectStore(STORE_NAME)
          let recordRead = false
          let lockRead = !databaseLock
          let existingRecord = null
          let lockRecord = null
          let rejectedByFence = false
          const abortWrite = () => {
            try { transaction.abort() } catch { resolve(false) }
          }
          const commitIfAuthorized = () => {
            if (!recordRead || !lockRead) return
            if (!canWrite() || (databaseLock && (
              lockRecord?.token !== databaseLock.token || Number(lockRecord.expiresAt) <= Date.now()
            ))) {
              abortWrite()
              return
            }
            const existingFence = existingRecord?.operationFence || draftOperationFenceByKey.get(record.key)
            if (isDeletedDraftRecord(existingRecord) && draftWriteIsFenced(writeRecord.operationOrder, existingFence)) {
              rejectedByFence = true
              abortWrite()
              return
            }
            const existingOperationOrder = compareDraftOperationOrder(existingRecord?.operationOrder, writeRecord.operationOrder)
            if (existingRecord && existingOperationOrder > 0) {
              committedRecord = existingRecord
              return
            }
            if (existingRecord?.operationOrder && writeRecord.operationOrder && existingOperationOrder === null) {
              committedRecord = existingRecord
              return
            }
            const existingUpdatedAt = draftStorageVersion(existingRecord)
            const existingRetired = isDeletedDraftRecord(existingRecord) || (
              Number(this.lastDeletedDraftUpdatedAt) > 0 && existingUpdatedAt <= Number(this.lastDeletedDraftUpdatedAt) &&
              !draftOperationIsAfterFence(writeRecord.operationOrder, existingFence)
            )
            const existing = existingRetired ? null : existingRecord
            const existingRequestUpdatedAt = draftRequestUpdatedAt(existing)
            const sameRequestContext = existing?.requestContextId === writeRecord.requestContextId
            this.lastStoredDraftUpdatedAt = Math.max(Number(this.lastStoredDraftUpdatedAt) || 0, existingUpdatedAt)
            this.lastDraftRequestAt = Math.max(
              Number(this.lastDraftRequestAt) || 0,
              existingRequestUpdatedAt,
              requestUpdatedAt
            )
            if (this.localDraftKey) {
              draftRequestUpdatedAtByKey.set(
                this.localDraftKey,
                Math.max(Number(draftRequestUpdatedAtByKey.get(this.localDraftKey)) || 0, this.lastDraftRequestAt)
              )
            }
            if (existing && (sameRequestContext || !existing?.operationOrder || !writeRecord.operationOrder ||
              (existingOperationOrder !== null && existingOperationOrder >= 0)) &&
              existingRequestUpdatedAt >= requestUpdatedAt) {
              committedRecord = existing
              return
            }
            const storageHighWater = Math.max(
              Number(this.lastStoredDraftUpdatedAt) || 0,
              existingUpdatedAt
            )
            const updatedAt = Math.max(
              Number(writeRecord.updatedAt) || 0,
              existingUpdatedAt + (existingRecord ? 1 : 0),
              storageHighWater + 1,
              requestUpdatedAt
            )
            committedRecord = { ...writeRecord, updatedAt }
            this.lastDraftUpdatedAt = Math.max(Number(this.lastDraftUpdatedAt) || 0, updatedAt)
            this.lastStoredDraftUpdatedAt = Math.max(Number(this.lastStoredDraftUpdatedAt) || 0, updatedAt)
            if (this.localDraftKey) {
              draftUpdatedAtByKey.set(
                this.localDraftKey,
                Math.max(Number(draftUpdatedAtByKey.get(this.localDraftKey)) || 0, this.lastDraftUpdatedAt)
              )
            }
            store.put(committedRecord)
          }
          const request = store.get(record.key)
          request.onsuccess = () => {
            existingRecord = request.result || null
            recordRead = true
            commitIfAuthorized()
          }
          request.onerror = abortWrite
          if (databaseLock) {
            const lockRequest = store.get(databaseLock.key)
            lockRequest.onsuccess = () => {
              lockRecord = lockRequest.result || null
              lockRead = true
              commitIfAuthorized()
            }
            lockRequest.onerror = abortWrite
          }
          // The lock record is read in the same readwrite transaction as the
          // draft. A replaced or expired owner cannot commit after takeover.
        })
        if (committed) {
          draftDatabaseUpdatedAtByKey.set(
            record.key,
            Math.max(Number(draftDatabaseUpdatedAtByKey.get(record.key)) || 0, draftStorageVersion(committedRecord))
          )
          if (!databaseLock) this.removeSupersededLocalDraft(committedRecord)
          let localRecord = null
          try {
            localRecord = JSON.parse(window.localStorage.getItem(this.storageKey(record.key)) || "null")
          } catch (_error) {
            localRecord = null
          }
          const fallbackRecord = isDeletedDraftRecord(localRecord) ? null : localRecord
          const winner = fallbackRecord && draftRequestUpdatedAt(fallbackRecord) > draftRequestUpdatedAt(committedRecord)
            ? fallbackRecord
            : committedRecord
          // Report whether restore would choose the requested content: a newer
          // fallback can win even when the IndexedDB transaction commits.
          return sameDraftContent(winner, writeRecord)
        }
        if (rejectedByFence) return false
      } catch (_error) {
        // Fall back to local storage if IndexedDB is blocked or full.
      }
    }

    // An IndexedDB lock cannot fence a localStorage write. If the locked
    // database transaction failed, leave both stores untouched.
    if (databaseLock) {
      onStorageUnavailable()
      return false
    }

    try {
      if (!canWrite()) return false
      const localStorageKey = this.storageKey(record.key)
      let existingStoredRecord = null
      try {
        existingStoredRecord = JSON.parse(window.localStorage.getItem(localStorageKey) || "null")
      } catch (_error) {
        // Replace an unreadable fallback record with the current draft.
      }
      const existingUpdatedAt = draftStorageVersion(existingStoredRecord)
      const existingFence = existingStoredRecord?.operationFence || draftOperationFenceByKey.get(record.key)
      if (isDeletedDraftRecord(existingStoredRecord) && draftWriteIsFenced(writeRecord.operationOrder, existingFence)) return false
      const existingOperationOrder = compareDraftOperationOrder(existingStoredRecord?.operationOrder, writeRecord.operationOrder)
      if (existingStoredRecord && existingOperationOrder > 0) return sameDraftContent(existingStoredRecord, writeRecord)
      if (existingStoredRecord?.operationOrder && writeRecord.operationOrder && existingOperationOrder === null) {
        return sameDraftContent(existingStoredRecord, writeRecord)
      }
      const existingRetired = isDeletedDraftRecord(existingStoredRecord) || (
        Number(this.lastDeletedDraftUpdatedAt) > 0 && existingUpdatedAt <= Number(this.lastDeletedDraftUpdatedAt) &&
        !draftOperationIsAfterFence(writeRecord.operationOrder, existingFence)
      )
      const existing = existingRetired ? null : existingStoredRecord
      const existingRequestUpdatedAt = draftRequestUpdatedAt(existing)
      const sameRequestContext = existing?.requestContextId === writeRecord.requestContextId
      this.lastStoredDraftUpdatedAt = Math.max(Number(this.lastStoredDraftUpdatedAt) || 0, existingUpdatedAt)
      this.lastDraftRequestAt = Math.max(
        Number(this.lastDraftRequestAt) || 0,
        existingRequestUpdatedAt,
        requestUpdatedAt
      )
      if (this.localDraftKey) {
        draftUpdatedAtByKey.set(
          this.localDraftKey,
          Math.max(Number(draftUpdatedAtByKey.get(this.localDraftKey)) || 0, this.lastDraftUpdatedAt)
        )
        draftRequestUpdatedAtByKey.set(
          this.localDraftKey,
          Math.max(Number(draftRequestUpdatedAtByKey.get(this.localDraftKey)) || 0, this.lastDraftRequestAt)
        )
      }
      if (existing && (sameRequestContext || !existing?.operationOrder || !writeRecord.operationOrder ||
        (existingOperationOrder !== null && existingOperationOrder >= 0)) &&
        existingRequestUpdatedAt >= requestUpdatedAt) {
        return sameDraftContent(existing, writeRecord)
      }
      const storageHighWater = Math.max(Number(this.lastStoredDraftUpdatedAt) || 0, existingUpdatedAt)
      writeRecord = {
        ...writeRecord,
        updatedAt: Math.max(
          Number(writeRecord.updatedAt) || 0,
          existingUpdatedAt + (existingStoredRecord ? 1 : 0),
          storageHighWater + 1,
          requestUpdatedAt
        )
      }
      this.lastDraftUpdatedAt = Math.max(Number(this.lastDraftUpdatedAt) || 0, Number(writeRecord.updatedAt) || 0)
      this.lastStoredDraftUpdatedAt = Math.max(
        Number(this.lastStoredDraftUpdatedAt) || 0,
        Number(writeRecord.updatedAt) || 0
      )
      if (this.localDraftKey) {
        draftUpdatedAtByKey.set(
          this.localDraftKey,
          Math.max(Number(draftUpdatedAtByKey.get(this.localDraftKey)) || 0, this.lastDraftUpdatedAt)
        )
      }
      if (!canWrite()) return false
      window.localStorage.setItem(localStorageKey, JSON.stringify(writeRecord))
      draftLocalStorageUpdatedAtByKey.set(
        record.key,
        Math.max(Number(draftLocalStorageUpdatedAtByKey.get(record.key)) || 0, draftStorageVersion(writeRecord))
      )
      return true
    } catch (_error) {
      // Private browsing, blocked storage, or a full quota should not disable editing.
      onStorageUnavailable()
      return false
    }
  }

  removeSupersededLocalDraft(record) {
    try {
      const storageKey = this.storageKey(record.key)
      const existing = JSON.parse(window.localStorage.getItem(storageKey) || "null")
      const retireFallback = () => {
        const tombstone = draftDeletionTombstone(
          record.key,
          existing,
          draftStorageVersion(record),
          "fallback",
          record.operationOrder
        )
        window.localStorage.setItem(storageKey, JSON.stringify(tombstone))
        draftLocalStorageUpdatedAtByKey.set(
          record.key,
          Math.max(Number(draftLocalStorageUpdatedAtByKey.get(record.key)) || 0, draftStorageVersion(tombstone))
        )
        if (record.operationOrder) draftOperationFenceByKey.set(record.key, record.operationOrder)
      }
      if (isDeletedDraftRecord(existing)) {
        retireFallback()
        return
      }
      const existingRequestUpdatedAt = draftRequestUpdatedAt(existing)
      const recordRequestUpdatedAt = draftRequestUpdatedAt(record)
      if (!existing || existingRequestUpdatedAt < recordRequestUpdatedAt || (
        existingRequestUpdatedAt === recordRequestUpdatedAt && sameDraftContent(existing, record)
      )) {
        retireFallback()
      }
    } catch (_error) {
      // IndexedDB remains the durable copy if fallback cleanup is unavailable.
    }
  }

  deleteDraft(key, databasePromise = this.database, canDelete = () => true, expectedVersion = null) {
    const sharedOperationOrder = this.reserveDraftOperationOrder(key, databasePromise).catch(() => null)
    return this.withDraftWriteLock(key, (isLockOwner = () => true) => {
      const canDeleteLocked = () => canDelete() && isLockOwner()
      if (isLockOwner.databaseLock) canDeleteLocked.databaseLock = isLockOwner.databaseLock
      if (isLockOwner.operationOrder) canDeleteLocked.operationOrder = isLockOwner.operationOrder
      return this.deleteDraftLocked(key, databasePromise, canDeleteLocked, expectedVersion)
    }, databasePromise, sharedOperationOrder)
  }

  async deleteDraftLocked(key, databasePromise = this.database, canDelete = () => true, expectedVersion = null) {
    const expected = typeof expectedVersion === "string"
      ? { snapshot: expectedVersion }
      : expectedVersion
    const requestedOperationFence = await Promise.resolve(expected?.operationFence).catch(() => null)
    const requestedOperationFenceExpired = draftOperationOrderExpired(key, requestedOperationFence)
    const hasRequestedOperationFence = Boolean(requestedOperationFence) && !requestedOperationFenceExpired
    const operationFence = requestedOperationFenceExpired
      ? canDelete.operationOrder || null
      : requestedOperationFence?.kind === "unsequenced"
        ? canDelete.operationOrder || requestedOperationFence
        : requestedOperationFence || canDelete.operationOrder || null
    const expiresBefore = typeof expected?.expiresBefore === "number" ? expected.expiresBefore : null
    const requestCutoff = Number(expected?.updatedAt) > 0 ? Number(expected.updatedAt) : null
    const storageCutoff = Number(expected?.storageUpdatedAt) >= 0
      ? Number(expected.storageUpdatedAt)
      : null
    const databaseStorageCutoff = Number(expected?.databaseStorageUpdatedAt) >= 0
      ? Number(expected.databaseStorageUpdatedAt)
      : storageCutoff
    const localStorageCutoff = Number(expected?.localStorageUpdatedAt) >= 0
      ? Number(expected.localStorageUpdatedAt)
      : storageCutoff
    let newestExpectedRequestAt = requestCutoff || 0
    let hasExpectedVersion = requestCutoff !== null
    let deleted = true
    let databaseRecordPreserved = false
    let databaseTombstoneWritten = false
    let localTombstoneWritten = false
    let storageHighWater = Math.max(storageCutoff || 0, databaseStorageCutoff || 0, localStorageCutoff || 0)
    const databaseLock = canDelete.databaseLock || null
    const localStorageKey = this.storageKey(key)

    const readLocalRecord = () => {
      try {
        return JSON.parse(window.localStorage.getItem(localStorageKey) || "null")
      } catch (_error) {
        return null
      }
    }
    const shouldDelete = (record, backendStorageCutoff = storageCutoff) => {
      if (!record) return true
      if (isDeletedDraftRecord(record)) return !expected
      if (!expected) return true
      const operationOrder = compareDraftOperationOrder(record.operationOrder, operationFence)
      if (operationOrder !== null && operationOrder > 0) return false
      if (expiresBefore !== null) {
        const updatedAt = Number(record.updatedAt || 0)
        return sameDraftContent(record, expected) && updatedAt === Number(expected.updatedAt) && updatedAt < expiresBefore
      }
      if (expected.successfulSubmit === true && hasRequestedOperationFence && record.snapshot === expected.snapshot &&
        operationOrder !== null && operationOrder < 0) return true
      // Comparable sequences are authoritative for successful-submit cleanup.
      // An incomparable record is conservatively pre-submit only when cleanup
      // captured an explicit submit fence; ordinary migration cleanup can use
      // its request cutoff instead.
      if (hasRequestedOperationFence && operationOrder !== null) return true
      if (hasRequestedOperationFence && record.operationOrder && operationOrder === null) return true
      const newerStoredVersion = backendStorageCutoff !== null &&
        draftStorageVersion(record) > backendStorageCutoff
      if (newerStoredVersion) return false
      const requestUpdatedAt = draftRequestUpdatedAt(record)
      if (record.snapshot === expected.snapshot) {
        if (requestCutoff !== null && (requestUpdatedAt > requestCutoff || (
          expected.successfulSubmit === true && requestedOperationFenceExpired && requestUpdatedAt >= requestCutoff
        ))) return false
        hasExpectedVersion = true
        if (requestCutoff === null) newestExpectedRequestAt = Math.max(newestExpectedRequestAt, requestUpdatedAt)
        return true
      }
      return hasExpectedVersion && requestUpdatedAt > 0 && requestUpdatedAt < newestExpectedRequestAt &&
        !newerStoredVersion
    }

    const initialLocalRecord = readLocalRecord()
    storageHighWater = Math.max(storageHighWater, draftStorageVersion(initialLocalRecord))
    if (expected && !isDeletedDraftRecord(initialLocalRecord) && initialLocalRecord?.snapshot === expected.snapshot) {
      hasExpectedVersion = true
      if (requestCutoff === null) {
        newestExpectedRequestAt = Math.max(newestExpectedRequestAt, draftRequestUpdatedAt(initialLocalRecord))
      }
    }

    try {
      const database = await databasePromise
      if (!canDelete()) return false
      if (databaseLock && !database) return false
      if (database) {
        if (!canDelete()) return false
        const transaction = database.transaction(STORE_NAME, "readwrite")
        const store = transaction.objectStore(STORE_NAME)
        const completed = new Promise((resolve) => {
          transaction.oncomplete = () => resolve(true)
          transaction.onabort = transaction.onerror = () => resolve(false)
        })
        let recordRead = false
        let lockRead = !databaseLock
        let storedRecord = null
        let lockRecord = null
        const abortDelete = () => {
          try { transaction.abort() } catch {}
        }
        const deleteIfAuthorized = () => {
          if (!recordRead || !lockRead) return
          if (!canDelete() || (databaseLock && (
            lockRecord?.token !== databaseLock.token || Number(lockRecord.expiresAt) <= Date.now()
          ))) {
            abortDelete()
            return
          }
          storageHighWater = Math.max(storageHighWater, draftStorageVersion(storedRecord))
          const storedRecordShouldDelete = storedRecord && !isDeletedDraftRecord(storedRecord) &&
            shouldDelete(storedRecord, databaseStorageCutoff)
          const localSurvives = Boolean(initialLocalRecord && !isDeletedDraftRecord(initialLocalRecord) &&
            !shouldDelete(initialLocalRecord, localStorageCutoff))
          const tombstoneScope = localSurvives ? "fallback" : "all"
          if (storedRecordShouldDelete) {
            const tombstone = draftDeletionTombstone(key, storedRecord, storageHighWater, tombstoneScope, operationFence)
            store.put(tombstone)
            databaseTombstoneWritten = true
          } else if (isDeletedDraftRecord(storedRecord)) {
            const existingFence = storedRecord.operationFence
            const fenceComparison = compareDraftOperationOrder(operationFence, existingFence)
            if (draftStorageVersion(storedRecord) < storageHighWater ||
              (operationFence && (!existingFence || (fenceComparison !== null && fenceComparison > 0)))) {
              store.put(draftDeletionTombstone(key, storedRecord, storageHighWater, tombstoneScope, operationFence))
            }
            databaseTombstoneWritten = true
          } else if (!storedRecord && (expected || operationFence || initialLocalRecord)) {
            store.put(draftDeletionTombstone(key, null, storageHighWater, tombstoneScope, operationFence))
            databaseTombstoneWritten = true
          } else if (storedRecord && !isDeletedDraftRecord(storedRecord)) {
            databaseRecordPreserved = true
          }
        }
        const request = store.get(key)
        request.onsuccess = () => {
          storedRecord = request.result || null
          recordRead = true
          deleteIfAuthorized()
        }
        request.onerror = abortDelete
        if (databaseLock) {
          const lockRequest = store.get(databaseLock.key)
          lockRequest.onsuccess = () => {
            lockRecord = lockRequest.result || null
            lockRead = true
            deleteIfAuthorized()
          }
          lockRequest.onerror = abortDelete
        }
        deleted = await completed
        if (databaseTombstoneWritten) {
          draftDatabaseUpdatedAtByKey.set(
            key,
            Math.max(Number(draftDatabaseUpdatedAtByKey.get(key)) || 0, storageHighWater)
          )
          if (operationFence) draftOperationFenceByKey.set(key, operationFence)
        } else if (storedRecord && !isDeletedDraftRecord(storedRecord)) {
          draftDatabaseUpdatedAtByKey.set(
            key,
            Math.max(Number(draftDatabaseUpdatedAtByKey.get(key)) || 0, draftStorageVersion(storedRecord))
          )
        }
      }
    } catch (_error) {
      deleted = false
    }
    if (databaseLock && !deleted) return false

    try {
      if (!canDelete()) return false
      const localRecord = readLocalRecord()
      storageHighWater = Math.max(storageHighWater, draftStorageVersion(localRecord))
      if (localRecord && !isDeletedDraftRecord(localRecord) && expected && localRecord.snapshot === expected.snapshot && requestCutoff === null) {
        hasExpectedVersion = true
        newestExpectedRequestAt = Math.max(newestExpectedRequestAt, draftRequestUpdatedAt(localRecord))
      }
      let storage
      try { storage = window.localStorage } catch (_error) { storage = null }
      if (databaseLock) {
        draftLocalStorageUpdatedAtByKey.set(
          key,
          Math.max(Number(draftLocalStorageUpdatedAtByKey.get(key)) || 0, draftStorageVersion(localRecord))
        )
      } else if (isDeletedDraftRecord(localRecord)) {
        const fenceComparison = compareDraftOperationOrder(operationFence, localRecord.operationFence)
        if ((draftStorageVersion(localRecord) < storageHighWater ||
          (operationFence && (!localRecord.operationFence || (fenceComparison !== null && fenceComparison > 0)))) && canDelete()) {
          const scope = databaseRecordPreserved ? "fallback" : "all"
          const tombstone = draftDeletionTombstone(key, localRecord, storageHighWater, scope, operationFence)
          storage.setItem(localStorageKey, JSON.stringify(tombstone))
          localTombstoneWritten = true
          draftLocalStorageUpdatedAtByKey.set(key, Math.max(
            Number(draftLocalStorageUpdatedAtByKey.get(key)) || 0,
            draftStorageVersion(tombstone)
          ))
        }
      } else if (localRecord && shouldDelete(localRecord, localStorageCutoff) && canDelete()) {
        const scope = databaseRecordPreserved ? "fallback" : "all"
        const tombstone = draftDeletionTombstone(
          key,
          localRecord,
          storageHighWater,
          scope,
          operationFence
        )
        storage.setItem(localStorageKey, JSON.stringify(tombstone))
        localTombstoneWritten = true
        draftLocalStorageUpdatedAtByKey.set(key, Math.max(
          Number(draftLocalStorageUpdatedAtByKey.get(key)) || 0,
          draftStorageVersion(tombstone)
        ))
      } else if (!localRecord && (databaseTombstoneWritten || expected || operationFence) &&
        typeof storage?.setItem === "function" && canDelete()) {
        const scope = databaseRecordPreserved ? "fallback" : "all"
        const tombstone = draftDeletionTombstone(key, null, storageHighWater, scope, operationFence)
        storage.setItem(localStorageKey, JSON.stringify(tombstone))
        localTombstoneWritten = true
        draftLocalStorageUpdatedAtByKey.set(key, Math.max(
          Number(draftLocalStorageUpdatedAtByKey.get(key)) || 0,
          draftStorageVersion(tombstone)
        ))
      }
      if (operationFence && (databaseTombstoneWritten || localTombstoneWritten)) {
        draftOperationFenceByKey.set(key, operationFence)
      }
    } catch (_error) {
      deleted = false
    }

    return deleted
  }

  storageKey(key) {
    return `elef.draft.${key}`
  }
}
