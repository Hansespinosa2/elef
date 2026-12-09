import assert from "node:assert/strict"
import test from "node:test"
import { createCloseFlow } from "../src/close-flow.js"

test("dirty native close or Quit waits for its save before closing", async () => {
  let resolve
  const flushed = new Promise(done => { resolve = done })
  let closes = 0
  let prevented = 0
  const request = createCloseFlow({ isDirty: () => true, flushForClose: () => flushed, close: () => { closes += 1 } })
  const first = request({ preventDefault: () => { prevented += 1 } })
  const repeated = request({ preventDefault: () => { prevented += 1 } })
  assert.equal(prevented, 2)
  assert.equal(closes, 0)
  resolve("saved")
  await Promise.all([first, repeated])
  assert.equal(closes, 1)
})

test("conflicts keep the window open without a native confirmation", async () => {
  let closes = 0
  let confirms = 0
  const request = createCloseFlow({
    isDirty: () => true,
    flushForClose: async () => "conflict",
    close: () => { closes += 1 },
    confirmDiscard: () => { confirms += 1; return true }
  })
  await request({ preventDefault() {} })
  assert.equal(closes, 0)
  assert.equal(confirms, 0)
})

test("failed saves confirm natively before discarding", async () => {
  for (const discard of [true, false]) {
    let closes = 0
    let confirms = 0
    const request = createCloseFlow({
      isDirty: () => true,
      flushForClose: async () => "failed",
      close: () => { closes += 1 },
      confirmDiscard: () => { confirms += 1; return discard }
    })
    await request({ preventDefault() {} })
    assert.equal(confirms, 1)
    assert.equal(closes, discard ? 1 : 0)
  }
})

test("failed saves without a confirmation stay open", async () => {
  let closes = 0
  const request = createCloseFlow({
    isDirty: () => true,
    flushForClose: async () => "failed",
    close: () => { closes += 1 }
  })
  await request({ preventDefault() {} })
  assert.equal(closes, 0)
})

test("flush and confirmation errors keep the window open and report", async () => {
  for (const failing of ["flush", "confirm"]) {
    let closes = 0
    const errors = []
    const failure = new Error(`${failing} failed`)
    const request = createCloseFlow({
      isDirty: () => true,
      flushForClose: failing === "flush" ? async () => { throw failure } : async () => "failed",
      close: () => { closes += 1 },
      confirmDiscard: failing === "confirm" ? async () => { throw failure } : async () => true,
      onError: error => errors.push(error)
    })
    await request({ preventDefault() {} })
    assert.equal(closes, 0)
    assert.deepEqual(errors, [failure])
  }
})

test("a clean close proceeds without flushing or confirming", () => {
  const clean = createCloseFlow({
    isDirty: () => false,
    flushForClose: () => assert.fail("clean flush"),
    close: () => assert.fail("recursive close"),
    confirmDiscard: () => assert.fail("clean confirm")
  })
  clean({ preventDefault: () => assert.fail("clean close prevented") })
})

test("a failed visual-buffer flush prevents closing instead of losing pending input", () => {
  let prevented = false
  let reported = false
  const request = createCloseFlow({
    isDirty: () => { throw new Error("pending visual edit failed") },
    flushForClose: () => assert.fail("save proceeded"),
    close: () => assert.fail("close proceeded"),
    onError: () => { reported = true }
  })
  request({ preventDefault: () => { prevented = true } })
  assert.equal(prevented, true)
  assert.equal(reported, true)
})

function armedUpdateRuntime({ install = async () => true } = {}) {
  let armed = { version: "0.2.0", disposed: 0, dispose: async function () { this.disposed += 1 } }
  let installs = 0
  return {
    runtime: {
      peekArmedUpdate: () => armed,
      takeArmedUpdate: () => {
        const update = armed
        armed = null
        return update
      },
      armPendingUpdate: update => { armed = update },
      clearArmedUpdate: () => {
        if (armed) void armed.dispose()
        armed = null
      },
      installPendingUpdate: async update => {
        installs += 1
        assert.equal(update.version, "0.2.0")
        return install(update)
      }
    },
    state: () => ({ armed: armed?.version ?? null, installs })
  }
}

test("a clean quit activates its armed update and closes normally", async () => {
  let closes = 0
  let prevented = 0
  const { runtime, state } = armedUpdateRuntime()
  const request = createCloseFlow({
    isDirty: () => false,
    flushForClose: () => assert.fail("clean quit must not flush"),
    close: () => { closes += 1 },
    updateRuntime: runtime
  })
  await request({ preventDefault: () => { prevented += 1 } })
  assert.equal(prevented, 1)
  assert.equal(closes, 1)
  assert.deepEqual(state(), { armed: null, installs: 1 })
})

test("a saved flush activates its armed update and closes normally", async () => {
  let closes = 0
  const { runtime, state } = armedUpdateRuntime()
  const request = createCloseFlow({
    isDirty: () => true,
    flushForClose: async () => "saved",
    close: () => { closes += 1 },
    updateRuntime: runtime
  })
  await request({ preventDefault() {} })
  assert.equal(closes, 1)
  assert.deepEqual(state(), { armed: null, installs: 1 })
})

test("a cancelled safe-quit install disarms and the requested quit proceeds", async () => {
  let closes = 0
  const { runtime, state } = armedUpdateRuntime({ install: async () => false })
  const request = createCloseFlow({
    isDirty: () => true,
    flushForClose: async () => "saved",
    close: () => { closes += 1 },
    updateRuntime: runtime
  })
  await request({ preventDefault() {} })
  assert.equal(closes, 1)
  assert.deepEqual(state(), { armed: null, installs: 1 })
})

test("a failed safe-quit install reports, disarms, and stays open", async () => {
  let closes = 0
  const errors = []
  const failure = new Error("download failed")
  const { runtime, state } = armedUpdateRuntime({ install: async () => { throw failure } })
  const request = createCloseFlow({
    isDirty: () => false,
    flushForClose: () => assert.fail("clean quit must not flush"),
    close: () => { closes += 1 },
    onError: error => errors.push(error),
    updateRuntime: runtime
  })
  await request({ preventDefault() {} })
  assert.equal(closes, 0)
  assert.deepEqual(errors, [failure])
  assert.deepEqual(state(), { armed: null, installs: 1 })
})

test("a conflicted save retains its approved update and stays open without prompting", async () => {
  let closes = 0
  let confirms = 0
  const { runtime, state } = armedUpdateRuntime()
  const request = createCloseFlow({
    isDirty: () => true,
    flushForClose: async () => "conflict",
    close: () => { closes += 1 },
    confirmDiscard: () => { confirms += 1; return true },
    updateRuntime: runtime
  })
  await request({ preventDefault() {} })
  assert.equal(closes, 0, "conflict must stay open")
  assert.equal(confirms, 0, "conflict must not prompt")
  assert.deepEqual(state(), { armed: "0.2.0", installs: 0 }, "conflict must retain the approved update")
})

test("repeated quits cannot close a clean window while its armed update is installing", async () => {
  for (const dirtyAtStart of [false, true]) {
    let finishInstall
    const installation = new Promise(resolve => { finishInstall = resolve })
    let started
    const installing = new Promise(resolve => { started = resolve })
    let dirty = dirtyAtStart
    let closes = 0
    let prevented = 0
    const closing = []
    const { runtime, state } = armedUpdateRuntime({ install: () => {
      started()
      return installation
    } })
    const request = createCloseFlow({
      isDirty: () => dirty,
      flushForClose: async () => { dirty = false; return "saved" },
      close: () => { closes += 1 },
      setClosing: value => closing.push(value),
      updateRuntime: runtime
    })
    const event = () => ({ preventDefault: () => { prevented += 1 } })
    const first = request(event())
    await installing
    assert.deepEqual(closing, [true], "input must stay blocked after saving while preparation finishes")
    assert.deepEqual(state(), { armed: null, installs: 1 })
    const repeated = request(event())
    // Tauri destroys the window when a close handler leaves the event unprevented.
    assert.equal(prevented, 2, "every quit must stay prevented during installation")
    finishInstall(true)
    await Promise.all([first, repeated])
    assert.equal(closes, 1)
    assert.equal(state().installs, 1)
    assert.deepEqual(closing, [true, false])
  }
})

test("a failed in-flight update blocks repeated quits, then permits an ordinary quit", async () => {
  let failInstall
  const installation = new Promise((_resolve, reject) => { failInstall = reject })
  const failure = new Error("signature verification failed")
  const errors = []
  const { runtime } = armedUpdateRuntime({ install: () => installation })
  const request = createCloseFlow({
    isDirty: () => false,
    flushForClose: () => assert.fail("clean quit must not flush"),
    close: () => assert.fail("failed installation must not close"),
    onError: error => errors.push(error),
    updateRuntime: runtime
  })
  let prevented = 0
  const first = request({ preventDefault: () => { prevented += 1 } })
  const repeated = request({ preventDefault: () => { prevented += 1 } })
  failInstall(failure)
  await Promise.all([first, repeated])
  assert.equal(prevented, 2)
  assert.deepEqual(errors, [failure])
  request({ preventDefault: () => assert.fail("the next ordinary quit must proceed") })
})

test("a failed save with an armed update still offers discard confirmation and closes", async () => {
  let closes = 0
  let confirms = 0
  const { runtime, state } = armedUpdateRuntime()
  const request = createCloseFlow({
    isDirty: () => true,
    flushForClose: async () => "failed",
    confirmDiscard: async () => {
      confirms += 1
      return true
    },
    close: async () => { closes += 1 },
    updateRuntime: runtime
  })
  await request({ preventDefault() {} })
  assert.equal(confirms, 1)
  assert.equal(closes, 1)
  assert.equal(state().installs, 0)
  assert.ok(runtime.peekArmedUpdate(), "armed update remains preserved on discard")
})
