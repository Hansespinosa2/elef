import assert from "node:assert/strict"
import test from "node:test"

import { createWorkSession } from "@elef/client"

const hash = letter => letter.repeat(64)

function fakeTimers() {
  let nextId = 0
  let now = 0
  const jobs = new Map()
  return {
    setTimer(callback, delay) {
      const id = ++nextId
      jobs.set(id, { callback, at: now + delay })
      return id
    },
    clearTimer(id) { jobs.delete(id) },
    async advance(milliseconds) {
      now += milliseconds
      while (true) {
        const due = [...jobs.entries()].filter(([, job]) => job.at <= now).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        jobs.delete(due[0])
        due[1].callback()
        await Promise.resolve()
        await Promise.resolve()
      }
    },
    count() { return jobs.size }
  }
}

async function flush(rounds = 100) {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

function setup(overrides = {}) {
  const timers = fakeTimers()
  let text = overrides.text ?? "old"
  const work = { id: "work-1", source: text, source_file: "talk.md", content_hash: hash("a") }
  const state = {
    saves: [],
    accepted: [],
    snapshots: [],
    merges: [],
    reads: [],
    polls: 0,
    pollQueue: [],
    savedHash: overrides.savedHash ?? hash("b"),
    saveImpl: null,
    readImpl: async id => {
      state.reads.push(id)
      return { source: text, source_file: "talk.md", content_hash: hash("a") }
    },
    mergeImpl: async (id, local) => {
      state.merges.push([id, local])
      return { kind: "overlap" }
    }
  }
  const transport = {
    saveSource: async (id, source, options) => {
      state.saves.push([id, source, options])
      if (state.saveImpl) return state.saveImpl(id, source, options)
      return { content_hash: state.savedHash }
    },
    acceptDiskVersion: (id, contentHash) => { state.accepted.push([id, contentHash]) },
    readSourceSnapshot: id => state.readImpl(id),
    mergeExternalChange: (id, localSource) => state.mergeImpl(id, localSource),
    takeSnapshot: async (id, reason, source) => {
      state.snapshots.push([id, reason, source])
      return { id: "snap-1" }
    },
    pollFileEvents: async () => {
      state.polls += 1
      return state.pollQueue.splice(0)
    }
  }
  const conflicts = []
  const errors = []
  const statuses = []
  const externals = []
  const session = createWorkSession({
    transport: overrides.transport ?? transport,
    policy: {
      workId: "work-1",
      kind: "presentation",
      work,
      getText: () => text,
      setText: async value => { text = value; return true },
      saveDelay: 50,
      externalPollMs: 100,
      setTimer: timers.setTimer.bind(timers),
      clearTimer: timers.clearTimer.bind(timers),
      onConflict: conflict => conflicts.push(conflict),
      onError: error => errors.push(error),
      ...overrides.policy
    }
  })
  session.onStatus(status => statuses.push(status.kind))
  session.onExternalChange(snapshot => externals.push(snapshot))
  return {
    timers,
    transport,
    state,
    session,
    conflicts,
    errors,
    statuses,
    externals,
    getText: () => text,
    setDirectText: value => { text = value }
  }
}

test("work session carries identity and disposal state", async () => {
  const first = setup()
  const second = setup()
  assert.equal(typeof first.session.epoch, "number")
  assert.ok(second.session.epoch > first.session.epoch)
  assert.equal(first.session.disposed, false)
  first.session.dispose()
  assert.equal(first.session.disposed, true)
  assert.equal(second.session.disposed, false)
  second.session.dispose()
})

test("concurrent work-session flushes share one save", async () => {
  const { session, state } = setup()
  let releaseSave
  const saveGate = new Promise(resolve => { releaseSave = resolve })
  state.saveImpl = async () => {
    await saveGate
    return { content_hash: hash("b") }
  }
  await session.replaceText("local")

  const first = session.flush()
  const second = session.flush()
  assert.equal(first, second)
  await flush()
  assert.equal(state.saves.length, 1)
  releaseSave()
  assert.equal((await first).kind, "saved")
  session.dispose()
})

test("same-tick replacements keep the first writer and drop the stale one", async () => {
  let collisionText = "old"
  const { session } = setup({
    policy: {
      getText: () => collisionText,
      // Async application like the real adapter: both replacements read
      // "old" before either applies, so the second arrives stale.
      setText: async (value, meta) => {
        await Promise.resolve()
        if (meta.expectedSource !== collisionText) return false
        collisionText = value
        return true
      }
    }
  })
  void session.replaceText("first")
  await assert.rejects(session.replaceText("second"))
  await flush()
  assert.equal(collisionText, "first")
  session.dispose()
})

test("a save that outlives its session fails cancelled without moving the baseline", async () => {
  const { session, state } = setup()
  let release
  const gate = new Promise(resolve => { release = resolve })
  state.saveImpl = () => gate
  await session.replaceText("pending")
  const flushing = session.flush({ force: true })
  session.dispose()
  release({ content_hash: "whatever" })
  assert.deepEqual(await flushing, {
    kind: "failed",
    error: { category: "cancelled", message: "Session is disposed.", retryable: false }
  })
})

test("work session exposes the contract surface and starts clean", async () => {
  const { session, statuses } = setup()
  assert.equal(session.workId, "work-1")
  assert.equal(session.kind, "presentation")
  assert.equal(session.getText(), "old")
  assert.equal(session.dirty, false)
  assert.equal(session.conflict, null)
  assert.deepEqual(statuses, ["clean"])
  assert.deepEqual(await session.flush(), { kind: "clean", baseline: { revision: hash("a") } })
  session.dispose()
})

test("work session validates transport and policy", () => {
  const timers = fakeTimers()
  const work = { id: "work-1", source: "old", source_file: "talk.md", content_hash: hash("a") }
  const transport = { saveSource: async () => ({}), acceptDiskVersion: () => {} }
  const policy = { workId: "work-1", work, getText: () => "old" }
  assert.throws(() => createWorkSession({}), TypeError)
  assert.throws(() => createWorkSession({ transport: {}, policy }), TypeError)
  assert.throws(() => createWorkSession({ transport, policy: null }), TypeError)
  assert.throws(() => createWorkSession({ transport, policy: { ...policy, workId: "" } }), TypeError)
  assert.throws(() => createWorkSession({ transport, policy: { ...policy, getText: null } }), TypeError)
  assert.throws(() => createWorkSession({ transport, policy: { ...policy, work: { ...work, id: "other" } } }), TypeError)
  assert.throws(() => createWorkSession({ transport, policy: { ...policy, work: { ...work, content_hash: "" } } }), TypeError)
  assert.throws(() => createWorkSession({ transport, policy: { ...policy, work: { ...work, content_hash: null } } }), TypeError)
  // Baselines are opaque: web revision tokens (`lock_version:digest`) bind like content hashes.
  createWorkSession({ transport, policy: { ...policy, work: { ...work, content_hash: "3:digest" } } }).dispose()
  void timers
})

test("work session forwards host snapshot, baseline, and state policy", async () => {
  const states = []
  let current = "old"
  const { session, state, timers, conflicts } = setup({
    policy: {
      getText: () => current,
      setText: async value => { current = value; return true },
      getSnapshot: () => `title\x1f${current}`,
      getConflictSnapshot: details => `disk:${details.current?.source}`,
      getConflictBaseline: details => details.current?.revision_token,
      isValidConflictBaseline: value => typeof value === "string" && value.length > 0,
      onState: (status, details) => states.push([status, Boolean(details.conflict)])
    }
  })
  state.saveImpl = async () => {
    throw Object.assign(new Error("Changed."), {
      code: "conflict",
      details: { message: "Changed.", current: { source: "disk", revision_token: "opaque-2" } }
    })
  }
  await session.replaceText("local")
  await timers.advance(100)
  await flush()
  assert.equal(conflicts.length, 1)
  assert.equal(session.conflict.diskHash, "opaque-2")
  assert.equal(session.conflict.diskSnapshot, "disk:disk")
  assert.ok(states.some(([status]) => status === "Saving…"))
  session.dispose()
})

test("work session saves local edits and tracks the baseline", async () => {
  const { session, state, statuses, timers } = setup()
  await session.replaceText("new")
  assert.equal(session.dirty, true)
  assert.deepEqual(statuses, ["clean", "dirty"])
  await timers.advance(50)
  await flush()
  assert.deepEqual(state.saves, [["work-1", "new", { snapshot: "new" }]])
  assert.deepEqual(statuses, ["clean", "dirty", "saving", "clean"])
  assert.deepEqual(await session.flush(), { kind: "clean", baseline: { revision: hash("b") } })
  state.savedHash = hash("d")
  await session.replaceText("newer")
  assert.deepEqual(await session.flush(), { kind: "saved", baseline: { revision: hash("d") } })
  assert.deepEqual(await session.flush(), { kind: "clean", baseline: { revision: hash("d") } })
  session.dispose()
})

test("work session splices local changes and rejects bad ranges", async () => {
  const { session, timers } = setup({ text: "old" })
  await session.applyLocalChange({ from: 0, to: 3, insert: "NEW" })
  assert.equal(session.getText(), "NEW")
  await timers.advance(50)
  await flush()
  assert.equal(session.dirty, false)
  await assert.rejects(session.applyLocalChange({ from: 0, to: 99, insert: "x" }), RangeError)
  await assert.rejects(session.applyLocalChange({ from: 2, to: 1, insert: "x" }), RangeError)
  await assert.rejects(session.applyLocalChange({ from: 0, to: 1 }), TypeError)
  await assert.rejects(session.applyLocalChange(null), TypeError)
  session.dispose()
})

test("work session merges clean external changes silently", async () => {
  const fixture = setup({ policy: { saveDelay: 5000 } })
  const { session, state, timers, conflicts, externals } = fixture
  state.readImpl = async id => {
    state.reads.push(id)
    return { source: "one\nTWO\n", source_file: "talk.md", content_hash: hash("c") }
  }
  state.mergeImpl = async (id, local) => {
    state.merges.push([id, local])
    return { kind: "merged", source: "ONE\nTWO\n" }
  }
  await session.replaceText("ONE\ntwo\n")
  state.pollQueue.push({ work_id: "other", kind: "SourceChanged" }, { work_id: "work-1", kind: "SourceChanged" })
  await timers.advance(100)
  await flush()
  assert.deepEqual(state.reads, ["work-1"])
  assert.deepEqual(state.snapshots, [
    ["work-1", "pre-merge", "ONE\ntwo\n"],
    ["work-1", "external-change", undefined]
  ])
  assert.deepEqual(state.merges, [["work-1", "ONE\ntwo\n"]])
  assert.equal(fixture.getText(), "ONE\nTWO\n")
  assert.deepEqual(state.saves, [["work-1", "ONE\nTWO\n", { snapshot: "ONE\nTWO\n" }]])
  assert.deepEqual(state.accepted, [["work-1", hash("c")]])
  assert.equal(conflicts.length, 0)
  assert.deepEqual(externals, [{
    id: "work-1",
    workspaceId: "",
    title: "",
    kind: "presentation",
    text: "one\nTWO\n",
    sourceFile: "talk.md",
    baseline: { revision: hash("c") }
  }])
  assert.equal(session.dirty, false)
  session.dispose()
})

test("work session routes overlap to the conflict path after snapshotting", async () => {
  const fixture = setup({ policy: { saveDelay: 5000 } })
  const { session, state, timers, conflicts } = fixture
  state.readImpl = async () => ({ source: "disk", source_file: "talk.md", content_hash: hash("c") })
  await session.replaceText("local")
  state.pollQueue.push({ work_id: "work-1", kind: "SourceChanged" })
  await timers.advance(100)
  await flush()
  assert.deepEqual(state.snapshots, [
    ["work-1", "pre-merge", "local"],
    ["work-1", "external-change", undefined]
  ])
  assert.equal(conflicts.length, 1)
  assert.equal(fixture.getText(), "local")
  assert.equal(state.saves.length, 0)
  assert.notEqual(session.conflict, null)
  session.dispose()
})

test("work session never auto-loads suspicious changes", async () => {
  const fixture = setup({ policy: { saveDelay: 5000 } })
  const { session, state, timers, conflicts } = fixture
  state.readImpl = async () => ({ source: "disk", source_file: "talk.md", content_hash: hash("c") })
  state.mergeImpl = async () => ({ kind: "suspicious" })
  await session.replaceText("local")
  state.pollQueue.push({ work_id: "work-1", kind: "SourceChanged" })
  await timers.advance(100)
  await flush()
  assert.deepEqual(state.snapshots.map(entry => entry[1]), ["pre-merge", "external-change"])
  assert.equal(conflicts.length, 1)
  assert.equal(fixture.getText(), "local")
  assert.equal(state.saves.length, 0)
  session.dispose()
})

test("work session falls back to conflict when merge hooks fail or misbehave", async () => {
  for (const mergeImpl of [
    async () => { throw Object.assign(new Error("ipc down"), { code: "internal", retryable: true }) },
    async () => ({ kind: "merged" }),
    async () => null
  ]) {
    const fixture = setup({ policy: { saveDelay: 5000 } })
    const { session, state, timers, conflicts, errors } = fixture
    state.readImpl = async () => ({ source: "disk", source_file: "talk.md", content_hash: hash("c") })
    state.mergeImpl = mergeImpl
    await session.replaceText("local")
    state.pollQueue.push({ work_id: "work-1", kind: "SourceChanged" })
    await timers.advance(100)
    await flush()
    assert.equal(conflicts.length, 1)
    assert.equal(fixture.getText(), "local")
    assert.equal(state.saves.length, 0)
    session.dispose()
    void errors
  }
  const failing = setup({ policy: { saveDelay: 5000 } })
  failing.transport.takeSnapshot = async () => { throw Object.assign(new Error("disk full"), { code: "storage_unavailable" }) }
  failing.state.readImpl = async () => ({ source: "disk", source_file: "talk.md", content_hash: hash("c") })
  await failing.session.replaceText("local")
  failing.state.pollQueue.push({ work_id: "work-1", kind: "SourceChanged" })
  await failing.timers.advance(100)
  await flush()
  assert.equal(failing.conflicts.length, 1)
  assert.equal(failing.errors.length, 1)
  failing.session.dispose()
})

test("work session reloads clean external changes without merging", async () => {
  const fixture = setup()
  const { session, state, timers, conflicts, externals } = fixture
  state.readImpl = async () => ({ source: "disk v2", source_file: "talk.md", content_hash: hash("c") })
  state.pollQueue.push({ work_id: "work-1", kind: "SourceChanged" })
  await timers.advance(100)
  await flush()
  assert.equal(fixture.getText(), "disk v2")
  assert.deepEqual(state.merges, [])
  assert.deepEqual(state.snapshots, [])
  assert.equal(conflicts.length, 0)
  assert.equal(externals.length, 1)
  session.dispose()
})

test("work session reports removal without touching the editor", async () => {
  const fixture = setup({ text: "local edits" })
  const { session, state, timers, externals, errors } = fixture
  const missing = Object.assign(new Error("gone"), { code: "not_found", retryable: false })
  state.readImpl = async () => { throw missing }
  state.pollQueue.push({ work_id: "work-1", kind: "SourceRemoved" })
  await timers.advance(100)
  await flush()
  assert.equal(fixture.getText(), "local edits")
  assert.equal(externals.length, 1)
  assert.equal(externals[0].removed, true)
  assert.equal(externals[0].text, "local edits")
  assert.equal(errors.length, 1)
  state.pollQueue.push({ work_id: "work-1", kind: "SourceRemoved" })
  await timers.advance(100)
  await flush()
  assert.equal(errors.length, 1)
  session.dispose()
})

test("work session without merge hooks uses the legacy external path", async () => {
  const timers = fakeTimers()
  let text = "old"
  const work = { id: "work-1", source: "old", source_file: "talk.md", content_hash: hash("a") }
  const conflicts = []
  const session = createWorkSession({
    transport: {
      saveSource: async () => ({ content_hash: hash("b") }),
      acceptDiskVersion: () => {},
      readSourceSnapshot: async () => ({ source: "disk", source_file: "talk.md", content_hash: hash("c") }),
      pollFileEvents: async () => [{ work_id: "work-1", kind: "SourceChanged" }]
    },
    policy: {
      workId: "work-1",
      work,
      getText: () => text,
      setText: async value => { text = value; return true },
      saveDelay: 50,
      externalPollMs: 100,
      setTimer: timers.setTimer.bind(timers),
      clearTimer: timers.clearTimer.bind(timers),
      onConflict: conflict => conflicts.push(conflict)
    }
  })
  await timers.advance(100)
  await flush()
  assert.equal(text, "disk")
  assert.equal(conflicts.length, 0)
  session.dispose()
})

test("work session stops polling after dispose", async () => {
  const { session, state, timers, statuses } = setup()
  const polls = state.polls
  session.dispose()
  const statusCount = statuses.length
  await timers.advance(1000)
  await flush()
  assert.equal(state.polls, polls)
  assert.equal(statuses.length, statusCount)
  assert.equal(timers.count(), 0)
  assert.deepEqual(await session.flush(), {
    kind: "failed",
    error: { category: "cancelled", message: "Session is disposed.", retryable: false }
  })
  let lateStatusCount = 0
  session.onStatus(() => { lateStatusCount += 1 })
  assert.equal(lateStatusCount, 0)
  await assert.rejects(session.replaceText("late"), /disposed/)
})

test("work session maps conflicts and failures through flush", async () => {
  const { session, state, timers } = setup()
  state.saveImpl = async () => {
    throw { code: "conflict", details: { disk_hash: hash("c"), current: { source: "disk", source_file: "talk.md" } } }
  }
  await session.replaceText("local")
  await timers.advance(50)
  await flush()
  assert.notEqual(session.conflict, null)
  assert.deepEqual(await session.flush(), {
    kind: "conflict",
    current: {
      id: "work-1",
      workspaceId: "",
      title: "",
      kind: "presentation",
      text: "disk",
      sourceFile: "talk.md",
      baseline: { revision: hash("c") }
    }
  })
  session.dispose()

  const blocked = setup()
  blocked.state.saveImpl = async () => { throw { code: "permission_denied", message: "nope", retryable: false } }
  await blocked.session.replaceText("local")
  await blocked.timers.advance(50)
  await flush()
  const failed = await blocked.session.flush()
  assert.equal(failed.kind, "failed")
  assert.equal(failed.error.category, "permission_denied")
  blocked.session.dispose()
})

test("work session exposes host orchestration extras", async () => {
  const { session, state, timers, conflicts, setDirectText } = setup()
  const started = session.revision
  setDirectText("changed")
  session.noteChange()
  assert.ok(session.revision > started)
  assert.equal(session.dirty, true)
  session.pause()
  await timers.advance(500)
  await flush()
  assert.deepEqual(state.saves, [])
  session.resume()
  await timers.advance(500)
  await flush()
  assert.equal(state.saves.length, 1)
  assert.equal(session.blocked, false)
  assert.equal(session.saving, false)
  assert.equal(session.canRestoreDraft, false)
  assert.equal(session.discardedDraftCount, 0)
  assert.equal(session.handleConflict({ id: "work-1", details: { disk_hash: hash("c"), current: { source: "disk", source_file: "talk.md" } } }), true)
  assert.equal(conflicts.length, 1)
  session.keepLocalVersion()
  await flush()
  assert.equal(session.conflict, null)
  session.dispose()
})

test("work session extras resolve conflicts and restore drafts", async () => {
  const fixture = setup({ text: "local" })
  const { session, state } = fixture
  session.handleConflict({ id: "work-1", details: { disk_hash: hash("c"), current: { source: "disk", source_file: "talk.md" } } })
  assert.equal(await session.useDiskVersion(), true)
  assert.equal(fixture.getText(), "disk")
  assert.equal(session.canRestoreDraft, true)
  assert.equal(session.discardedDraftCount, 1)
  assert.equal(await session.restoreDraft(), true)
  assert.equal(fixture.getText(), "local")
  session.dispose()
  void state
})

test("work session flush forces through blocked saves", async () => {
  const { session, state, timers } = setup()
  state.saveImpl = async () => { throw { code: "permission_denied", message: "nope", retryable: false } }
  await session.replaceText("local")
  await timers.advance(50)
  await flush()
  assert.equal(session.blocked, true)
  state.saveImpl = null
  const forced = await session.flush({ force: true })
  assert.equal(forced.kind, "saved")
  assert.equal(session.blocked, false)
  session.dispose()
})

test("work session unsubscribes handlers", async () => {
  const { session, statuses, externals, timers } = setup()
  const extraStatuses = []
  const extraExternals = []
  const offStatus = session.onStatus(status => extraStatuses.push(status.kind))
  const offExternal = session.onExternalChange(snapshot => extraExternals.push(snapshot))
  offStatus()
  offExternal()
  await session.replaceText("new")
  await timers.advance(50)
  await flush()
  assert.deepEqual(extraStatuses, ["clean"])
  assert.deepEqual(extraExternals, [])
  assert.ok(statuses.length > 1)
  assert.ok(externals.length >= 0)
  session.dispose()
})

test("periodic snapshots fire while the session is dirty and stop once saved", async () => {
  const { session, state, timers } = setup({ policy: { externalPollMs: 0, saveDelay: 5000, snapshotIntervalMs: 1000 } })
  await timers.advance(3000)
  await flush()
  assert.deepEqual(state.snapshots, [])
  await session.applyLocalChange({ from: 0, to: 3, insert: "NEW" })
  await timers.advance(1000)
  await flush()
  await timers.advance(1000)
  await flush()
  assert.deepEqual(state.snapshots, [["work-1", "periodic", "NEW"], ["work-1", "periodic", "NEW"]])
  await timers.advance(5000)
  await flush()
  assert.equal(session.dirty, false)
  const taken = state.snapshots.length
  await timers.advance(5000)
  await flush()
  assert.equal(state.snapshots.length, taken)
  session.dispose()
})

test("a disabled snapshot cadence schedules no timer", async () => {
  const { session, state, timers } = setup({ policy: { externalPollMs: 0 } })
  assert.equal(timers.count(), 0)
  await session.applyLocalChange({ from: 0, to: 3, insert: "NEW" })
  await timers.advance(60 * 60 * 1000)
  await flush()
  assert.deepEqual(state.snapshots, [])
  session.dispose()
})

test("the snapshot cadence stops at dispose", async () => {
  const { session, state, timers } = setup({ policy: { externalPollMs: 0, saveDelay: 5000, snapshotIntervalMs: 1000 } })
  await session.applyLocalChange({ from: 0, to: 3, insert: "NEW" })
  session.dispose()
  assert.equal(timers.count(), 0)
  await timers.advance(5000)
  await flush()
  assert.deepEqual(state.snapshots, [])
  assert.equal(await session.runSnapshotCadence(), null)
})

test("snapshot cadence failures report once and keep the cadence alive", async () => {
  const { session, state, timers, transport, errors } = setup({ policy: { externalPollMs: 0, saveDelay: 5000, snapshotIntervalMs: 1000 } })
  await session.applyLocalChange({ from: 0, to: 3, insert: "NEW" })
  transport.takeSnapshot = async () => { throw Object.assign(new Error("disk busy"), { code: "storage_unavailable" }) }
  await timers.advance(1000)
  await flush()
  await timers.advance(1000)
  await flush()
  assert.equal(errors.length, 1)
  assert.equal(errors[0].code, "storage_unavailable")
  transport.takeSnapshot = async (id, reason, source) => {
    state.snapshots.push([id, reason, source])
    return { id: "snap-2" }
  }
  await timers.advance(1000)
  await flush()
  assert.deepEqual(state.snapshots, [["work-1", "periodic", "NEW"]])
  session.dispose()
})

test("watcher echoes of a completed save do not merge, rewrite the editor, or force saves while the user keeps typing", async () => {
  const setTextCalls = []
  let text = "initial"
  const fixture = setup({
    text,
    policy: {
      saveDelay: 2000,
      externalPollMs: 1000,
      getText: () => text,
      setText: async value => {
        setTextCalls.push(value)
        text = value
        return true
      }
    }
  })
  const { session, state, timers, conflicts, externals } = fixture

  // First edit saves normally after the 2s quiet window.
  text = "saved once"
  session.noteChange()
  await timers.advance(2000)
  await flush()
  assert.equal(state.saves.length, 1)
  state.readImpl = async id => {
    state.reads.push(id)
    return { source: "saved once", source_file: "talk.md", content_hash: state.savedHash }
  }

  // User resumes typing before the watcher echo of "saved once" arrives.
  text = "saved once and still typing"
  session.noteChange()
  state.pollQueue.push({ work_id: "work-1", kind: "SourceChanged" })
  await timers.advance(1000)
  await flush()

  assert.deepEqual(state.reads, ["work-1"])
  assert.deepEqual(state.snapshots, [])
  assert.deepEqual(state.merges, [])
  assert.deepEqual(setTextCalls, [])
  assert.equal(state.saves.length, 1)
  assert.equal(text, "saved once and still typing")
  assert.equal(session.dirty, true)
  assert.deepEqual(conflicts, [])
  assert.equal(externals.length, 1)
  assert.equal(externals[0].baseline.revision, state.savedHash)
  session.dispose()
})
