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
  let inFlight: { promise: Promise<FlushResult>; completed: boolean } | null = null
  let latestStatus: SessionStatus = { kind: "clean" }
  const statusHandlers = new Set<(status: SessionStatus) => void>()
  const externalHandlers = new Set<(snapshot: WorkSnapshot) => void>()

  function emitStatus(status: SessionStatus): void {
    if (disposed) return
    latestStatus = status
    for (const handler of statusHandlers) {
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

  async function runFlush(markCompleted: () => void): Promise<FlushResult> {
    function finish(result: FlushResult): FlushResult {
      markCompleted()
      return result
    }

    // Catch edits made while the first host operation is in flight, but keep
    // this caller bounded if edits continue during the catch-up write.
    let retried = false
    while (true) {
      if (disposed) {
        return finish({
          kind: "failed",
          error: { category: "cancelled", message: "Session disposed.", retryable: false }
        })
      }
      let capturedText = text
      let capturedGeneration = generation
      try {
        const live = await ports.getWork(workId)
        if (disposed) return finish({ kind: "failed", error: { category: "cancelled", message: "Session disposed.", retryable: false } })
        if (generation !== capturedGeneration) {
          capturedText = text
          capturedGeneration = generation
        }
        if (live.text === capturedText && live.baseline.revision === revision) {
          if (generation === capturedGeneration) {
            if (retried) markCompleted()
            emitStatus({ kind: "clean" })
          }
          if (disposed) return finish({ kind: "clean", baseline: live.baseline })
          if (generation !== capturedGeneration && !retried) {
            retried = true
            continue
          }
          return finish({ kind: "clean", baseline: live.baseline })
        }
        emitStatus({ kind: "saving" })
        const result = await ports.saveWork(workId, capturedText, { revision })
        // The host operation cannot be cancelled by dispose(). Preserve its
        // committed result for the in-flight caller, while the cleared status
        // and external handlers still suppress post-dispose notifications.
        if (disposed) return finish(result)
        if (result.kind === "saved") {
          revision = result.baseline.revision
          if (generation !== capturedGeneration) {
            if (retried) markCompleted()
            emitStatus({ kind: "dirty" })
            if (disposed) return finish(result)
            if (!retried) {
              retried = true
              continue
            }
            return result
          }
          if (retried) markCompleted()
          emitStatus({ kind: "clean" })
          if (disposed) return finish(result)
          if (generation !== capturedGeneration && !retried) {
            retried = true
            continue
          }
          return finish(result)
        }
        markCompleted()
        notifyExternal(result.current)
        emitStatus({ kind: "error", error: { category: "conflict", message: "Work changed outside this session.", retryable: false } })
        return result
      } catch (error) {
        const failure = toError(error)
        markCompleted()
        if (!disposed) emitStatus({ kind: "error", error: failure })
        return { kind: "failed", error: failure }
      }
    }
  }

  function flush(): Promise<FlushResult> {
    if (inFlight && !inFlight.completed) return inFlight.promise
    let resolveActive!: (result: FlushResult) => void
    let rejectActive!: (error: unknown) => void
    const active = {
      promise: new Promise<FlushResult>((resolve, reject) => {
        resolveActive = resolve
        rejectActive = reject
      }),
      completed: false
    }
    inFlight = active
    void runFlush(() => { active.completed = true }).then(resolveActive, rejectActive)
    void active.promise.then(
      () => { if (inFlight === active) inFlight = null },
      () => { if (inFlight === active) inFlight = null }
    )
    return active.promise
  }

  const session: WorkSession = {
    workId,
    kind: snapshot.kind,
    getText() {
      return text
    },
    applyLocalChange(change: TextChange) {
      if (disposed) throw new Error("Session is disposed.")
      text = text.slice(0, change.from) + change.insert + text.slice(change.to)
      generation += 1
      emitStatus({ kind: "dirty" })
    },
    replaceText(next: string) {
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
    }
  }
  return session
}
