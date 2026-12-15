// Minimal WorkSession over a host WorksPort: the single implementation of
// ElefHost.createWorkSession shared by both host adapters (previously
// duplicated line-for-line in each host).
//
// The session holds its text in memory, reports dirty/saving/clean status,
// and flushes through getWork/saveWork with optimistic-concurrency
// conflicts surfaced to external-change subscribers. Editor-bound
// persistence (autosave timing, drafts, recovery) belongs to
// createWorkSession in work_session.ts, not here.
import type {
  ElefError,
  ElefErrorCategory,
  FlushResult,
  SessionStatus,
  TextChange,
  WorkId,
  WorkSession,
  WorkSnapshot,
  WorksPort,
} from "@elef/contracts"

export async function createPortSession(
  ports: Pick<WorksPort, "getWork" | "saveWork">,
  workId: WorkId
): Promise<WorkSession> {
  const snapshot = await ports.getWork(workId)
  let text = snapshot.text
  let revision = snapshot.baseline.revision
  let disposed = false
  let generation = 0
  type FlushRequest = {
    generation: number
    text: string
    promise: Promise<FlushResult>
    resolve: (result: FlushResult) => void
  }
  type ActiveFlush = FlushRequest & { completed: boolean; allowRetry: boolean; waiters: FlushRequest[] }
  const pendingFlushes: FlushRequest[] = []
  let inFlight: ActiveFlush | null = null
  let conflictResult: FlushResult | null = null
  let latestStatus: SessionStatus = { kind: "clean" }
  let statusVersion = 0
  const statusHandlers = new Set<(status: SessionStatus) => void>()
  const externalHandlers = new Set<(snapshot: WorkSnapshot) => void>()

  function emitStatus(status: SessionStatus): void {
    if (disposed) return
    latestStatus = status
    const version = ++statusVersion
    for (const handler of [...statusHandlers]) {
      if (disposed || version !== statusVersion) return
      try {
        handler(status)
      } catch {
        // A subscriber must not interrupt persistence or other subscribers.
      }
    }
  }

  function toError(error: unknown): ElefError {
    const failure = error && typeof error === "object" ? error as { category?: unknown; code?: unknown; message?: unknown; retryable?: unknown } : null
    const categories: readonly ElefErrorCategory[] = [
      "not_found", "conflict", "permission_denied", "invalid_input", "invalid_document",
      "invalid_archive", "unsupported_version", "storage_unavailable", "cancelled", "internal",
      "unauthenticated", "entitlement_required"
    ]
    const rawCategory = failure?.category ?? failure?.code
    const category = categories.find((candidate) => candidate === rawCategory) ?? "internal"
    return {
      category,
      message: typeof failure?.message === "string" ? failure.message : String(error),
      retryable: failure?.retryable === true
    }
  }

  function notifyExternal(current: WorkSnapshot): void {
    if (disposed) return
    for (const handler of externalHandlers) {
      try {
        handler(current)
      } catch {
        // Isolate consumers from the host-owned save result.
      }
    }
  }

  function sameSnapshot(left: WorkSnapshot, right: WorkSnapshot): boolean {
    return left.id === right.id
      && left.workspaceId === right.workspaceId
      && left.title === right.title
      && left.kind === right.kind
      && left.text === right.text
      && left.baseline.revision === right.baseline.revision
      && left.sourceFile === right.sourceFile
      && left.removed === right.removed
  }

  function cancelledFlushResult(): FlushResult {
    return {
      kind: "failed",
      error: { category: "cancelled", message: "Session disposed.", retryable: false }
    }
  }

  function cancelPendingFlushes(): void {
    const pending = pendingFlushes.splice(0)
    for (const request of pending) request.resolve(cancelledFlushResult())
  }

  async function runFlush(active: ActiveFlush): Promise<FlushResult> {
    function finish(result: FlushResult): FlushResult {
      active.completed = true
      return result
    }

    if (disposed) return finish(cancelledFlushResult())
    const capturedText = active.text
    const capturedGeneration = active.generation
    try {
      const live = await ports.getWork(workId)
      if (disposed) return finish(cancelledFlushResult())
      if (live.text === capturedText) {
        revision = live.baseline.revision
        conflictResult = null
        const result: FlushResult = { kind: "clean", baseline: live.baseline }
        finish(result)
        emitStatus(generation === capturedGeneration ? { kind: "clean" } : { kind: "dirty" })
        return result
      }
      if (live.baseline.revision !== revision) {
        const result: FlushResult = { kind: "conflict", current: live }
        const previous = conflictResult
        conflictResult = result
        active.allowRetry = true
        finish(result)
        if (!previous || previous.kind !== "conflict" || !sameSnapshot(previous.current, live)) {
          notifyExternal(live)
        }
        emitStatus({ kind: "error", error: { category: "conflict", message: "Work changed outside this session.", retryable: false } })
        return result
      }
      emitStatus({ kind: "saving" })
      if (disposed) return finish(cancelledFlushResult())
      const result = await ports.saveWork(workId, capturedText, { revision })
      // The host operation cannot be cancelled by dispose(). Preserve its
      // committed result for this snapshot's callers, while the cleared
      // status and external handlers suppress post-dispose notifications.
      if (disposed) return finish(result)
      if (result.kind === "saved") {
        revision = result.baseline.revision
        conflictResult = null
        finish(result)
        emitStatus(generation === capturedGeneration ? { kind: "clean" } : { kind: "dirty" })
        return result
      }
      const previous = conflictResult
      conflictResult = result
      active.allowRetry = true
      finish(result)
      if (!previous || previous.kind !== "conflict" || !sameSnapshot(previous.current, result.current)) {
        notifyExternal(result.current)
      }
      emitStatus({ kind: "error", error: { category: "conflict", message: "Work changed outside this session.", retryable: false } })
      return result
    } catch (error) {
      const failure = toError(error)
      active.allowRetry = true
      finish({ kind: "failed", error: failure })
      if (!disposed) emitStatus({ kind: "error", error: failure })
      return { kind: "failed", error: failure }
    }
  }

  function startNextFlush(): void {
    if (disposed) {
      cancelPendingFlushes()
      return
    }
    if (inFlight && !inFlight.completed) return
    if (pendingFlushes.length === 0) {
      if (inFlight?.completed) inFlight = null
      return
    }

    const waiters = pendingFlushes.splice(0)
    const latest = waiters.reduce((newest, request) =>
      request.generation > newest.generation ? request : newest
    )
    const active: ActiveFlush = {
      ...latest,
      completed: false,
      allowRetry: false,
      waiters
    }
    inFlight = active

    void runFlush(active).then(
      (result) => {
        for (const waiter of waiters) waiter.resolve(result)
        if (inFlight === active) inFlight = null
        // A newer generation gets its own host read after the conflicting
        // attempt settles. It may recover if the baseline became compatible;
        // runFlush still rejects stale baselines before attempting a write.
        startNextFlush()
      },
      (error: unknown) => {
        const failure = toError(error)
        const result: FlushResult = { kind: "failed", error: failure }
        active.completed = true
        if (!disposed) emitStatus({ kind: "error", error: failure })
        for (const waiter of waiters) waiter.resolve(result)
        if (inFlight === active) inFlight = null
        startNextFlush()
      }
    )
  }

  function flush(): Promise<FlushResult> {
    if (disposed) return Promise.resolve(cancelledFlushResult())
    const requestedGeneration = generation
    // Error callbacks can retry the same generation before this promise settles.
    if (
      inFlight
      && requestedGeneration <= inFlight.generation
      && (!inFlight.completed || !inFlight.allowRetry)
    ) {
      return inFlight.promise
    }
    const existing = pendingFlushes.find((request) => request.generation === requestedGeneration)
    if (existing) return existing.promise

    let resolveRequest!: (result: FlushResult) => void
    const request: FlushRequest = {
      generation: requestedGeneration,
      text,
      promise: new Promise<FlushResult>((resolve) => { resolveRequest = resolve }),
      resolve: (result) => resolveRequest(result)
    }
    pendingFlushes.push(request)
    startNextFlush()
    return request.promise
  }

  const session: WorkSession = {
    workId,
    kind: snapshot.kind,
    get hasPendingEditorEdits() { return false },
    getText() {
      return text
    },
    waitForPendingEdits() {
      return Promise.resolve()
    },
    async applyLocalChange(change: TextChange): Promise<void> {
      if (disposed) throw new Error("Session is disposed.")
      text = text.slice(0, change.from) + change.insert + text.slice(change.to)
      generation += 1
      emitStatus({ kind: "dirty" })
    },
    async replaceText(next: string): Promise<void> {
      if (disposed) throw new Error("Session is disposed.")
      text = next
      generation += 1
      emitStatus({ kind: "dirty" })
    },
    onExternalChange(handler: (snapshot: WorkSnapshot) => void) {
      if (disposed) return () => {}
      externalHandlers.add(handler)
      return () => {
        externalHandlers.delete(handler)
      }
    },
    onStatus(handler: (status: SessionStatus) => void) {
      if (disposed) return () => {}
      statusHandlers.add(handler)
      try {
        handler(latestStatus)
      } catch {
        // Match emitStatus() isolation for initial notifications.
      }
      return () => {
        statusHandlers.delete(handler)
      }
    },
    flush,
    dispose() {
      if (disposed) return
      disposed = true
      statusHandlers.clear()
      externalHandlers.clear()
      cancelPendingFlushes()
    }
  }
  return session
}
