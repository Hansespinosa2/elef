// Shared work-session factory over createSaveFlow, implementing the
// contracts WorkSession surface (packages/contracts/src/session.ts).
//
// Client-owned since Phase 08 (moved from apps/web/app/javascript/lib/). It is
// host-agnostic: the host supplies a transport (persistence IPC) and a
// policy (editor bindings, timing, callbacks). No host branches are
// allowed here.
//
// Session lifetime: one session per opened work. Switching works means
// dispose() plus a new session. The host must show the work text in the
// editor before creating the session, so the initial baseline matches.
//
// External changes arrive through transport.pollFileEvents() on the policy
// cadence. SourceChanged events merge silently when the merge hook reports
// a clean merge; overlap, suspicious, and hook failures take the conflict
// path after snapshots of both sides. SourceRemoved events notify
// subscribers with a removed-marked snapshot; the editor text is left
// untouched. Notifications carry two pre-migration extensions beyond the
// contract WorkSnapshot: sourceFile (the disk source file name) and removed.
import {
  asTransportFailure,
  createSaveFlow,
  type ConflictDetailsInput,
  type ExternalSnapshot,
  type MergeOutcome,
  type SaveConflict,
  type SaveWork,
  type SaveFlowStatus,
  type SaveSourceResult,
} from "./save_flow.js"
import { assertEditorAdapter, type EditorAdapterSetMeta } from "./editor_adapter.js"
import type {
  ElefError,
  ElefErrorCategory,
  FlushResult,
  SessionStatus as ContractSessionStatus,
  WorkId,
  WorkKind,
  WorkSession as ContractWorkSession,
  WorkspaceId,
  WorkSnapshot
} from "@elef/contracts"

let sessionEpoch = 0

const ERROR_CATEGORIES: Record<string, ElefErrorCategory> = {
  conflict: "conflict",
  not_found: "not_found",
  invalid_input: "invalid_input",
  invalid_response: "invalid_input",
  invalid_document: "invalid_document",
  invalid_archive: "invalid_archive",
  unsupported_version: "unsupported_version",
  permission_denied: "permission_denied",
  unauthenticated: "unauthenticated",
  entitlement_required: "entitlement_required",
  storage_unavailable: "storage_unavailable",
  cancelled: "cancelled"
}

export type SessionElefError = ElefError
export type SessionStatus = ContractSessionStatus
export type SessionSnapshotNotification = WorkSnapshot

export interface SessionFileEvent {
  kind: string
  work_id: string
}

export interface WorkSessionTransport {
  saveSource(id: string, source: string, options: { snapshot: string }): Promise<SaveSourceResult>
  acceptDiskVersion(id: string, contentHash: string): void
  mergeExternalChange?: (id: string, localSource: string) => Promise<MergeOutcome | null | undefined>
  takeSnapshot?: (id: string, reason: string, source?: string) => Promise<unknown>
  readSourceSnapshot?: (id: string) => Promise<ExternalSnapshot | null>
  pollFileEvents?: () => Promise<Array<SessionFileEvent> | null | undefined>
}

export interface WorkSessionPolicy {
  workId: string
  kind?: string
  work: SaveWork
  getText(): string
  setText?: ((source: string, meta: EditorAdapterSetMeta) => boolean | Promise<boolean>) | null
  getSnapshot?: () => string
  getConflictSnapshot?: (details: ConflictDetailsInput) => string
  getConflictBaseline?: (details: ConflictDetailsInput) => unknown
  isValidConflictBaseline?: (value: unknown) => boolean
  saveDelay?: number
  externalPollMs?: number
  snapshotIntervalMs?: number
  workspaceId?: string
  title?: string
  materializeEdits?: () => void
  onState?: ((state: string, details: SaveFlowStatus) => void) | null
  onConflict?: (conflict: SaveConflict) => void
  onError?: (error: unknown) => void
  setTimer?: typeof setTimeout
  clearTimer?: typeof clearTimeout
}

export type SessionFlushResult = FlushResult

function toElefError(error: unknown): SessionElefError {
  if (!error || typeof error !== "object") {
    return { category: "internal", message: String(error ?? "Unknown error."), retryable: false }
  }
  const failure = error as { code?: unknown; message?: unknown; retryable?: unknown }
  return {
    category: (typeof failure.code === "string" && ERROR_CATEGORIES[failure.code]) || "internal",
    message: typeof failure.message === "string" ? failure.message : "Operation failed.",
    retryable: failure.retryable === true
  }
}

export function createWorkSession({ transport: transportOption, policy: policyOption }: {
  transport: WorkSessionTransport | null | undefined
  policy: WorkSessionPolicy | null | undefined
}) {
  // Baseline opacity: the flow only compares baselines for equality, so any
  // non-empty token binds the session. Desktop passes 64-hex content hashes;
  // web passes revision tokens shaped `lock_version:digest` (see Work#revision_token).
  if (!transportOption || typeof transportOption !== "object") {
    throw new TypeError("createWorkSession requires a transport.")
  }
  if (typeof transportOption.saveSource !== "function" || typeof transportOption.acceptDiskVersion !== "function") {
    throw new TypeError("Session transport requires saveSource() and acceptDiskVersion().")
  }
  if (!policyOption || typeof policyOption !== "object") {
    throw new TypeError("createWorkSession requires a policy.")
  }
  // Const bindings so the validated narrowing persists into every closure below.
  const transport = transportOption
  const policy = policyOption
  const {
    workId,
    kind = "presentation",
    work,
    getText,
    setText = null,
    getSnapshot,
    getConflictSnapshot,
    getConflictBaseline,
    isValidConflictBaseline,
    saveDelay = 650,
    externalPollMs = 0,
    snapshotIntervalMs = 0,
    workspaceId = "",
    title = "",
    materializeEdits = () => {},
    onState = null,
    onConflict = () => {},
    onError = () => {},
    setTimer = setTimeout,
    clearTimer: clearTimerOption = clearTimeout
  } = policy
  // Nullable handles clear as undefined: every host clearTimeout (and the
  // unit-test fakes) treats both as a no-op, exactly like before.
  const clearTimer = (timer: ReturnType<typeof setTimeout> | null): void => {
    clearTimerOption(timer ?? undefined)
  }
  if (typeof workId !== "string" || workId.length === 0) {
    throw new TypeError("Session policy requires a workId.")
  }
  if (typeof getText !== "function") {
    throw new TypeError("Session policy requires getText().")
  }
  assertEditorAdapter({ getText, setText: setText ?? (() => false), materializeEdits })
  if (!work || work.id !== workId || typeof work.content_hash !== "string" || work.content_hash.length === 0) {
    throw new TypeError("Session policy requires the opened work for workId.")
  }

  const epoch = ++sessionEpoch
  let baseline = work.content_hash
  let lastError: SessionElefError | null = null
  let lastPollErrorKey: unknown = null
  let disposed = false
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let pollBusy = false
  let snapshotTimer: ReturnType<typeof setTimeout> | null = null
  let snapshotBusy = false
  let lastSnapshotErrorKey: unknown = null
  type FlushOperation = {
    promise: Promise<SessionFlushResult>
    revision: number
    snapshot: string | null
    forced: boolean
  }
  let flushInFlight: FlushOperation | null = null
  let editorEditInFlight: Promise<void> | null = null
  const externalHandlers = new Set<(snapshot: SessionSnapshotNotification) => void>()
  const statusHandlers = new Set<(status: SessionStatus) => void>()

  function currentSnapshot(): SessionSnapshotNotification {
    return {
      id: workId as WorkId,
      workspaceId: workspaceId as WorkspaceId,
      title,
      kind: kind as WorkKind,
      text: getText(),
      ...(work.source_file !== undefined ? { sourceFile: work.source_file } : {}),
      baseline: { revision: baseline }
    }
  }

  function reportError(error: unknown): void {
    if (disposed) return
    lastError = toElefError(error)
    try {
      onError(error)
    } catch {
      // Error reporting belongs to a host subscriber and cannot break saving.
    }
  }

  function notifyExternal(snapshot: SessionSnapshotNotification): void {
    if (disposed) return
    for (const handler of [...externalHandlers]) {
      try {
        handler(snapshot)
      } catch {
        // One consumer must not prevent other subscribers from seeing changes.
      }
    }
  }

  function mapStatus(state?: string): SessionStatus {
    if (flow.blocked) {
      return {
        kind: "error",
        error: lastError || { category: "internal", message: "Save blocked.", retryable: false }
      }
    }
    if (flow.conflict) return { kind: "dirty" }
    if (state === "Saved") return { kind: "clean" }
    if (flow.saving || (typeof state === "string" && state.startsWith("Saving"))) {
      return { kind: "saving" }
    }
    if (flow.dirty) return { kind: "dirty" }
    return { kind: "clean" }
  }

  function notifyStatus(state: string): void {
    if (disposed) return
    const status = mapStatus(state)
    for (const handler of [...statusHandlers]) {
      try {
        handler(status)
      } catch {
        // A subscriber must not interrupt save-flow state transitions.
      }
    }
  }

  const flow = createSaveFlow({
    saveSource: async (id, source, options) => {
      const result = await transport.saveSource(id, source, options)
      if (result && typeof result.content_hash === "string") baseline = result.content_hash
      return result
    },
    acceptDiskVersion: (id, contentHash) => {
      baseline = contentHash
      return transport.acceptDiskVersion(id, contentHash)
    },
    mergeExternalChange: typeof transport.mergeExternalChange === "function"
      ? ((id: string, localSource: string) => {
        const hook = transport.mergeExternalChange
        if (typeof hook !== "function") throw new TypeError("transport.mergeExternalChange is not a function")
        return hook.call(transport, id, localSource)
      })
      : null,
    takeSnapshot: typeof transport.takeSnapshot === "function"
      ? ((id: string, reason: string, source?: string) => {
        const hook = transport.takeSnapshot
        if (typeof hook !== "function") throw new TypeError("transport.takeSnapshot is not a function")
        return hook.call(transport, id, reason, source)
      })
      : null,
    getSource: () => getText(),
    setSource: setText ? ((source, meta) => setText(source, meta)) : () => false,
    ...(getSnapshot ? { getSnapshot } : null),
    ...(getConflictSnapshot ? { getConflictSnapshot } : null),
    ...(getConflictBaseline ? { getConflictBaseline } : null),
    ...(isValidConflictBaseline ? { isValidConflictBaseline } : null),
    saveDelay,
    materializeEdits,
    onState: (state, details) => {
      notifyStatus(state)
      if (typeof onState === "function") {
        try {
          onState(state, details)
        } catch (error) {
          reportError(error)
        }
      }
    },
    onConflict: (conflict) => {
      try {
        onConflict(conflict)
      } catch (error) {
        reportError(error)
      }
    },
    onError: reportError,
    setTimer,
    clearTimer: clearTimerOption
  })
  flow.activate(work)

  async function handleExternalEvent(event: SessionFileEvent): Promise<void> {
    if (typeof transport.readSourceSnapshot !== "function") return
    if (event.kind === "SourceRemoved") {
      let snapshot: ExternalSnapshot | null = null
      try {
        snapshot = await transport.readSourceSnapshot(workId)
      } catch (error) {
        notifyExternal({ ...currentSnapshot(), removed: true })
        const key = asTransportFailure(error).code || "unknown"
        if (key !== lastPollErrorKey) {
          lastPollErrorKey = key
          reportError(error)
        }
        return
      }
      lastPollErrorKey = null
      if (snapshot) return handleChangedSnapshot(snapshot)
      return
    }
    let snapshot: ExternalSnapshot | null
    try {
      snapshot = await transport.readSourceSnapshot(workId)
    } catch (error) {
      const key = asTransportFailure(error).code || "unknown"
      if (key !== lastPollErrorKey) {
        lastPollErrorKey = key
        reportError(error)
      }
      return
    }
    lastPollErrorKey = null
    // A null read here throws downstream exactly like before (the transport
    // contract resolves snapshots for non-removed reads); drainExternalEvents
    // reports it as a poll error.
    await handleChangedSnapshot(snapshot as ExternalSnapshot)
  }

  async function handleChangedSnapshot(snapshot: ExternalSnapshot): Promise<void> {
    notifyExternal({
      id: workId as WorkId,
      workspaceId: workspaceId as WorkspaceId,
      title,
      kind: kind as WorkKind,
      text: snapshot.source,
      ...(snapshot.source_file !== undefined ? { sourceFile: snapshot.source_file } : {}),
      baseline: { revision: snapshot.content_hash }
    })
    await flow.resolveExternalChange(workId, snapshot)
  }

  async function drainExternalEvents(): Promise<void> {
    if (disposed || pollBusy) return
    pollBusy = true
    try {
      const poll = transport.pollFileEvents
      if (typeof poll !== "function") return
      const events = await poll()
      for (const event of events || []) {
        if (disposed || !event || event.work_id !== workId) continue
        await handleExternalEvent(event)
      }
    } catch (error) {
      const key = asTransportFailure(error).code || "unknown"
      if (key !== lastPollErrorKey) {
        lastPollErrorKey = key
        reportError(error)
      }
    } finally {
      pollBusy = false
    }
  }

  function schedulePoll(): void {
    if (disposed || !externalPollMs || typeof transport.pollFileEvents !== "function") return
    pollTimer = setTimer(() => {
      pollTimer = null
      void drainExternalEvents().finally(schedulePoll)
    }, externalPollMs)
  }
  schedulePoll()

  function hasUnsavedEdits(): boolean {
    try {
      return Boolean(flow.dirty)
    } catch {
      return false
    }
  }

  async function runSnapshotCadence(): Promise<unknown> {
    if (disposed || snapshotBusy) return null
    snapshotBusy = true
    try {
      const snapshotHook = transport.takeSnapshot
      if (typeof snapshotHook !== "function") return null
      if (!hasUnsavedEdits()) return null
      return await snapshotHook(workId, "periodic", getText())
    } catch (error) {
      const key = asTransportFailure(error).code || "unknown"
      if (key !== lastSnapshotErrorKey) {
        lastSnapshotErrorKey = key
        reportError(error)
      }
      return null
    } finally {
      snapshotBusy = false
    }
  }

  function scheduleSnapshots(): void {
    if (disposed || !snapshotIntervalMs || typeof transport.takeSnapshot !== "function") return
    snapshotTimer = setTimer(() => {
      snapshotTimer = null
      void runSnapshotCadence().finally(scheduleSnapshots)
    }, snapshotIntervalMs)
  }
  scheduleSnapshots()

  function onExternalChange(handler: (snapshot: SessionSnapshotNotification) => void): () => void {
    if (typeof handler !== "function") throw new TypeError("onExternalChange requires a handler.")
    if (disposed) return () => {}
    externalHandlers.add(handler)
    return () => { externalHandlers.delete(handler) }
  }

  function onStatus(handler: (status: SessionStatus) => void): () => void {
    if (typeof handler !== "function") throw new TypeError("onStatus requires a handler.")
    if (disposed) return () => {}
    statusHandlers.add(handler)
    try {
      handler(mapStatus())
    } catch {
      // Keep registration consistent with later status notifications.
    }
    return () => { statusHandlers.delete(handler) }
  }

  function queueEditorEdit(operation: () => Promise<void>): Promise<void> {
    const previous = editorEditInFlight
    const pending = (previous ? previous.catch(() => {}) : Promise.resolve()).then(operation)
    editorEditInFlight = pending
    void pending.then(
      () => {
        if (editorEditInFlight === pending) editorEditInFlight = null
      },
      () => {
        if (editorEditInFlight === pending) editorEditInFlight = null
      }
    )
    // Keep an unawaited adapter failure observable to an awaiting caller
    // without surfacing it as an unhandled rejection when a host ignores the
    // returned promise.
    void pending.catch(() => {})
    return pending
  }

  function waitForPendingEdits(): Promise<void> {
    const pending = editorEditInFlight
    if (!pending) return Promise.resolve()
    return pending.then(
      () => editorEditInFlight && editorEditInFlight !== pending ? waitForPendingEdits() : undefined,
      (error: unknown) => editorEditInFlight && editorEditInFlight !== pending
        ? waitForPendingEdits()
        : Promise.reject(error)
    )
  }

  async function applyEditorReplacement(text: string, expectedSource: string): Promise<void> {
    if (disposed) throw new Error("Session is disposed.")
    if (typeof setText !== "function") throw new Error("Session policy does not support replaceText.")
    const applied = await setText(text, { id: workId, expectedSource })
    if (disposed) throw new Error("Session is disposed.")
    if (applied === false) throw new Error("Text replacement was not applied.")
    flow.noteChange()
  }

  function replaceText(text: string): Promise<void> {
    if (typeof text !== "string") return Promise.reject(new TypeError("replaceText requires a string."))
    try {
      materializeEdits()
      const expectedSource = getText()
      return queueEditorEdit(() => applyEditorReplacement(text, expectedSource))
    } catch (error) {
      return Promise.reject(error)
    }
  }

  function applyLocalChange(change: { from?: unknown; to?: unknown; insert?: unknown } | null | undefined): Promise<void> {
    let requested: { from?: unknown; to?: unknown; insert?: unknown } | null | undefined
    try {
      requested = change == null ? change : {
        from: change.from,
        to: change.to,
        insert: change.insert
      }
    } catch (error) {
      return Promise.reject(error)
    }
    const from = requested?.from
    const to = requested?.to
    const insert = requested?.insert
    if (typeof from !== "number" || !Number.isInteger(from) || typeof to !== "number" || !Number.isInteger(to) || typeof insert !== "string") {
      return Promise.reject(new TypeError("applyLocalChange requires { from, to, insert }."))
    }
    try {
      materializeEdits()
      const current = getText()
      if (from < 0 || to < from || to > current.length) {
        return Promise.reject(new RangeError("applyLocalChange range is outside the current text."))
      }
      const expectedSource = current
      const replacement = current.slice(0, from) + insert + current.slice(to)
      return queueEditorEdit(() => applyEditorReplacement(replacement, expectedSource))
    } catch (error) {
      return Promise.reject(error)
    }
  }

  async function runFlush(options?: { force?: boolean }): Promise<SessionFlushResult> {
    if (disposed) {
      return { kind: "failed", error: { category: "cancelled", message: "Session is disposed.", retryable: false } }
    }
    const before = baseline
    let ok: boolean
    try {
      ok = await flow.flush(options || {})
    } catch (error) {
      const failure = toElefError(error)
      if (!disposed) notifyStatus("Save failed")
      return { kind: "failed", error: failure }
    }
    if (disposed) {
      return { kind: "failed", error: { category: "cancelled", message: "Session is disposed.", retryable: false } }
    }
    const conflict = flow.conflict
    if (conflict) {
      return {
        kind: "conflict",
        current: {
          id: workId as WorkId,
          workspaceId: workspaceId as WorkspaceId,
          title,
          kind: kind as WorkKind,
          text: conflict.diskSource,
          ...(conflict.diskSourceAvailable ? {} : { textAvailable: false }),
          ...(conflict.diskSourceFile !== undefined ? { sourceFile: conflict.diskSourceFile } : {}),
          baseline: { revision: conflict.diskHash }
        }
      }
    }
    if (!ok) {
      return {
        kind: "failed",
        error: lastError || { category: "internal", message: "Save did not complete.", retryable: false }
      }
    }
    return { kind: baseline === before ? "clean" : "saved", baseline: { revision: baseline } }
  }

  function currentFlushSnapshot(): string | null {
    try {
      return typeof getSnapshot === "function" ? getSnapshot() : getText()
    } catch {
      // Let runFlush() preserve the typed failure path for a bad editor
      // adapter instead of throwing synchronously from flush().
      return null
    }
  }

  function trackFlushOperation(operation: FlushOperation): void {
    flushInFlight = operation
    void operation.promise.then(
      () => {
        if (flushInFlight === operation) flushInFlight = null
      },
      () => {
        if (flushInFlight === operation) flushInFlight = null
      }
    )
  }

  function queueFlushAfter(
    previous: FlushOperation,
    revision: number,
    snapshot: string | null,
    forced: boolean
  ): Promise<SessionFlushResult> {
    const options = forced ? { force: true } : undefined
    const promise = previous.promise.then(
      () => runFlush(options),
      () => runFlush(options)
    )
    trackFlushOperation({ promise, revision, snapshot, forced })
    return promise
  }

  function flushAfterEditorEdits(force: boolean): Promise<SessionFlushResult> {
    const pending = editorEditInFlight
    if (!pending) return flushReady(force)
    return pending.then(
      () => flush(force ? { force: true } : undefined),
      (error: unknown) => {
        if (editorEditInFlight && editorEditInFlight !== pending) return flushAfterEditorEdits(force)
        if (disposed) {
          return { kind: "failed", error: { category: "cancelled", message: "Session is disposed.", retryable: false } }
        }
        return { kind: "failed", error: toElefError(error) }
      }
    )
  }

  function flushReady(force: boolean): Promise<SessionFlushResult> {
    const requestedRevision = flow.revision
    const requestedSnapshot = currentFlushSnapshot()
    if (flushInFlight) {
      const current = flushInFlight
      const sameSnapshot = requestedRevision === current.revision && requestedSnapshot !== null && requestedSnapshot === current.snapshot
      const sameUnknownSnapshot = requestedSnapshot === null && current.snapshot === null && requestedRevision === current.revision
      if ((sameSnapshot || sameUnknownSnapshot) && (!force || current.forced)) return current.promise
      return queueFlushAfter(current, requestedRevision, requestedSnapshot, force)
    }
    let resolveActive!: (result: SessionFlushResult) => void
    let rejectActive!: (error: unknown) => void
    const promise = new Promise<SessionFlushResult>((resolve, reject) => {
      resolveActive = resolve
      rejectActive = reject
    })
    const active = { promise, revision: requestedRevision, snapshot: requestedSnapshot, forced: force }
    trackFlushOperation(active)
    void runFlush(force ? { force: true } : undefined).then(resolveActive, rejectActive)
    return promise
  }

  function flush(options?: { force?: boolean }): Promise<SessionFlushResult> {
    const force = options?.force === true
    if (disposed) {
      return Promise.resolve({ kind: "failed", error: { category: "cancelled", message: "Session is disposed.", retryable: false } })
    }
    if (editorEditInFlight) return flushAfterEditorEdits(force)
    return flushReady(force)
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    clearTimer(pollTimer)
    pollTimer = null
    clearTimer(snapshotTimer)
    snapshotTimer = null
    externalHandlers.clear()
    statusHandlers.clear()
    flow.deactivate()
  }

  const session = {
    get workId() { return workId as WorkId },
    get kind() { return kind as WorkKind },
    get epoch() { return epoch },
    get disposed() { return disposed },
    get hasPendingEditorEdits() { return editorEditInFlight !== null },
    get dirty() { return flow.dirty || editorEditInFlight !== null },
    get conflict() { return flow.conflict },
    getText: () => getText(),
    applyLocalChange,
    replaceText,
    waitForPendingEdits,
    onExternalChange,
    onStatus,
    flush,
    dispose,
    // Pre-migration host orchestration seam. The desktop host still owns the
    // editor buffer and conflict dialogs, so it drives these flow methods
    // directly. Later phases move text ownership into the session and remove
    // them one by one; new hosts must use the contract surface above.
    get revision() { return flow.revision },
    get blocked() { return flow.blocked },
    get saving() { return flow.saving },
    get canRestoreDraft() { return flow.canRestoreDraft },
    get discardedDraftCount() { return flow.discardedDraftCount },
    noteChange: flow.noteChange,
    pause: flow.pause,
    resume: flow.resume,
    handleConflict: flow.handleConflict,
    useDiskVersion: flow.useDiskVersion,
    keepLocalVersion: flow.keepLocalVersion,
    saveMergedVersion: flow.saveMergedVersion,
    restoreDraft: flow.restoreDraft,
    // Test seam: lets e2e prove the periodic-snapshot run path without
    // waiting out the five-minute cadence in real time.
    runSnapshotCadence
  }
  const contractSession: ContractWorkSession = session
  void contractSession
  return session
}

export type WorkSession = ReturnType<typeof createWorkSession> & ContractWorkSession
