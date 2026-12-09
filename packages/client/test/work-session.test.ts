import assert from "node:assert/strict"
import test from "node:test"

import { createWorkSession } from "../src/session/work_session.js"

test("forced flush runs after an early in-flight flush blocked by retry or failure state", async () => {
  for (const failure of [
    { code: "storage_unavailable", retryable: true },
    { code: "storage_unavailable", retryable: false },
  ]) {
    let source = "original"
    let saveCount = 0
    const work = { id: "work-1", content_hash: "hash-1", source }
    const session = createWorkSession({
      transport: {
        async saveSource() {
          saveCount += 1
          if (saveCount === 1) throw failure
          return { content_hash: `hash-${saveCount}` }
        },
        acceptDiskVersion() {},
      },
      policy: {
        workId: work.id,
        work,
        getText: () => source,
        setText(next) {
          source = next
          return true
        },
      },
    })

    try {
      await session.replaceText("edited")
      assert.equal((await session.flush()).kind, "failed")
      assert.equal(saveCount, 1)

      const early = session.flush()
      const forceOptions = { force: true }
      const forced = session.flush(forceOptions)
      forceOptions.force = false
      assert.notEqual(early, forced)
      assert.equal((await early).kind, "failed")
      assert.equal((await forced).kind, "saved")
      assert.equal(saveCount, 2)
    } finally {
      session.dispose()
    }
  }
})

test("flush waits for an asynchronous local editor edit", async () => {
  let source = "original"
  let releaseEdit!: () => void
  let editStarted!: () => void
  const editGate = new Promise<void>((resolve) => { releaseEdit = resolve })
  const started = new Promise<void>((resolve) => { editStarted = resolve })
  const saves: string[] = []
  const work = { id: "work-1", content_hash: "hash-1", source }
  const session = createWorkSession({
    transport: {
      async saveSource(_id, next) {
        saves.push(next)
        return { content_hash: `hash-${saves.length + 1}` }
      },
      acceptDiskVersion() {},
    },
    policy: {
      workId: work.id,
      work,
      getText: () => source,
      async setText(next) {
        editStarted()
        await editGate
        source = next
        return true
      },
    },
  })

  try {
    const edit = session.replaceText("edited")
    await started
    assert.equal(session.hasPendingEditorEdits, true)
    assert.equal(session.dirty, true, "an editor replacement remains dirty while its adapter is pending")
    let editsSettled = false
    const waitingForEdit = session.waitForPendingEdits().then(() => { editsSettled = true })
    const flushing = session.flush()
    assert.deepEqual(saves, [])
    assert.equal(editsSettled, false)
    releaseEdit()
    await edit
    await waitingForEdit
    assert.equal(session.hasPendingEditorEdits, false)
    assert.equal(editsSettled, true)
    assert.equal((await flushing).kind, "saved")
    assert.deepEqual(saves, ["edited"])
  } finally {
    session.dispose()
  }
})

test("applyLocalChange reads offsets from the materialized editor text", async () => {
  let source = "old"
  let materialized = false
  const work = { id: "work-1", content_hash: "hash-1", source }
  const session = createWorkSession({
    transport: {
      async saveSource() {
        return { content_hash: "hash-2" }
      },
      acceptDiskVersion() {},
    },
    policy: {
      workId: work.id,
      work,
      getText: () => source,
      setText(next, meta) {
        if (meta.expectedSource !== source) return false
        source = next
        return true
      },
      materializeEdits() {
        if (!materialized) {
          materialized = true
          source = "fresh"
        }
      },
    },
  })

  try {
    await session.applyLocalChange({ from: 0, to: 1, insert: "F" })
    assert.equal(session.getText(), "Fresh")
  } finally {
    session.dispose()
  }
})

test("an identical text snapshot at a newer revision queues a distinct flush", async () => {
  let source = "original"
  let releaseSave!: () => void
  let saveStarted!: () => void
  const saveGate = new Promise<void>((resolve) => { releaseSave = resolve })
  const started = new Promise<void>((resolve) => { saveStarted = resolve })
  let saveCount = 0
  const work = { id: "work-1", content_hash: "hash-1", source }
  const session = createWorkSession({
    transport: {
      async saveSource(_id, next) {
        saveCount += 1
        if (saveCount === 1) {
          saveStarted()
          await saveGate
        }
        return { content_hash: `hash-${saveCount + 1}` }
      },
      acceptDiskVersion() {},
    },
    policy: {
      workId: work.id,
      work,
      getText: () => source,
      setText(next) {
        source = next
        return true
      },
    },
  })

  try {
    await session.replaceText("same text")
    const first = session.flush()
    await started
    await session.replaceText("same text")
    const second = session.flush()
    assert.notEqual(first, second)
    releaseSave()
    assert.equal((await first).kind, "saved")
    assert.equal((await second).kind, "clean")
  } finally {
    releaseSave()
    session.dispose()
  }
})

test("a non-forced flush after an edit queues behind an in-flight clean result", async () => {
  let source = "original"
  const saves: string[] = []
  const work = { id: "work-1", content_hash: "hash-1", source }
  const session = createWorkSession({
    transport: {
      async saveSource(_id, next) {
        saves.push(next)
        return { content_hash: `hash-${saves.length + 1}` }
      },
      acceptDiskVersion() {},
    },
    policy: {
      workId: work.id,
      work,
      getText: () => source,
      setText(next) {
        source = next
        return true
      },
    },
  })

  try {
    const first = session.flush()
    source = "edited after the clean check"
    session.noteChange()
    const second = session.flush()

    assert.notEqual(first, second)
    const [firstResult, secondResult] = await Promise.all([first, second])
    assert.equal(firstResult.kind, "clean")
    assert.equal(secondResult.kind, "saved")
    assert.deepEqual(saves, ["edited after the clean check"])
    assert.equal(session.dirty, false)
  } finally {
    session.dispose()
  }
})
