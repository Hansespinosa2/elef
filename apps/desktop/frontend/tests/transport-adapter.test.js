import assert from "node:assert/strict"
import test from "node:test"

import { createTransportAdapter } from "../src/transport-adapter.js"

const hashA = "a".repeat(64)
const hashB = "b".repeat(64)

test("save sends the last loaded hash and advances it after success", async () => {
  const calls = []
  const adapter = createTransportAdapter({
    invoke: async (command, payload) => {
      calls.push([command, payload])
      if (command === "open_work_folder") return { id: "work-1", content_hash: hashA, library_generation: 4 }
      return { ok: true, content_hash: hashB }
    }
  })

  await adapter.openWorkFolder("work-1")
  await adapter.saveSource("work-1", "# edited")
  await adapter.saveSource("work-1", "# edited again")

  assert.deepEqual(calls.map(([, payload]) => payload.baseHash), [undefined, hashA, hashB])
  assert.deepEqual(calls.slice(1).map(([, payload]) => payload.libraryGeneration), [4, 4])
  assert.equal("base_hash" in calls[1][1], false)
  assert.equal(calls[1][1].source, "# edited")
})

test("conflicts preserve the base hash until the user accepts the disk version", async () => {
  const saves = []
  const conflicts = []
  let conflict = true
  const adapter = createTransportAdapter({
    onConflict: event => conflicts.push(event),
    invoke: async (command, payload) => {
      if (command === "open_work_folder") return { id: "work-1", content_hash: hashA, library_generation: 4 }
      saves.push(payload)
      if (conflict) {
        throw {
          code: "conflict",
          details: { disk_hash: hashB, current: { source: "# from disk" } }
        }
      }
      return { ok: true, content_hash: hashA }
    }
  })

  await adapter.openWorkFolder("work-1")
  await assert.rejects(adapter.saveSource("work-1", "# local"), error => error.code === "conflict")
  assert.equal(conflicts[0].source, "# local")
  assert.equal(saves[0].baseHash, hashA)

  conflict = false
  adapter.acceptDiskVersion("work-1", hashB)
  await adapter.saveSource("work-1", "# keep local")
  assert.equal(saves[1].baseHash, hashB)
})

test("first-open manifest creation and UUID repair save with the returned identity", async () => {
  for (const requested of ["path:manifestless", "duplicate-old-uuid"]) {
    const calls = []
    const adapter = createTransportAdapter({ invoke: async (command, payload) => {
      calls.push([command, payload])
      if (command === "open_work_folder") return { id: "new-uuid", source: "old", content_hash: hashA, library_generation: 7 }
      return { content_hash: hashB }
    } })
    const workFolder = await adapter.openWorkFolder(requested)
    await adapter.saveSource(workFolder.id, "edited")
    assert.deepEqual(calls[1], ["save_source", {
      id: "new-uuid", source: "edited", baseHash: hashA, libraryGeneration: 7
    }])
    await assert.rejects(adapter.saveSource(requested, "stale"), error => error.code === "not_found")
  }
})

test("a save completing after work reactivation cannot replace the new library binding", async () => {
  let finishSave
  let saveCalls = 0
  const calls = []
  const adapter = createTransportAdapter({ invoke: async (command, payload) => {
    calls.push([command, payload])
    if (command === "open_work_folder") {
      return { id: "work-1", content_hash: hashA, library_generation: 1 }
    }
    if (saveCalls++ === 0) return new Promise(resolve => { finishSave = resolve })
    return { content_hash: "d".repeat(64) }
  } })
  await adapter.openWorkFolder("work-1")
  const pending = adapter.saveSource("work-1", "old library edit")
  adapter.activateWorkFolder({ id: "work-1", content_hash: hashB, library_generation: 2 })
  finishSave({ content_hash: "c".repeat(64) })
  await pending

  await adapter.saveSource("work-1", "new library edit")

  assert.equal(calls[1][1].libraryGeneration, 1)
  assert.equal(calls[2][1].libraryGeneration, 2)
  assert.equal(calls[2][1].baseHash, hashB)
})

test("quiet-save transport drains watcher events and snapshots either side", async () => {
  const calls = []
  const events = [{ work_id: "work-1", kind: "SourceChanged" }]
  const adapter = createTransportAdapter({ invoke: async (command, payload) => {
    calls.push([command, payload])
    if (command === "poll_file_events") return events
    return { id: "snap-1" }
  } })
  adapter.activateWorkFolder({ id: "work-1", content_hash: hashA, library_generation: 9 })
  assert.deepEqual(await adapter.pollFileEvents(), events)
  await adapter.takeSnapshot("work-1", "pre-merge", "local")
  await adapter.takeSnapshot("work-1", "external-change")
  assert.deepEqual(calls, [
    ["poll_file_events", {}],
    ["take_snapshot", { id: "work-1", reason: "pre-merge", source: "local", libraryGeneration: 9 }],
    ["take_snapshot", { id: "work-1", reason: "external-change", source: null, libraryGeneration: 9 }]
  ])
})

test("snapshot transport carries the generation bound to the active Work", async () => {
  const calls = []
  const adapter = createTransportAdapter({ invoke: async (command, payload) => {
    calls.push([command, payload])
    return { id: "snap-1" }
  } })
  adapter.activateWorkFolder({ id: "work-1", content_hash: hashA, library_generation: 4 })
  await adapter.takeSnapshot("work-1", "pre-merge", "local source")
  adapter.activateWorkFolder({ id: "work-1", content_hash: hashB, library_generation: 5 })
  await adapter.takeSnapshot("work-1", "external-change")

  assert.deepEqual(calls.map(([, payload]) => payload.libraryGeneration), [4, 5])
  await assert.rejects(adapter.takeSnapshot("unknown", "external-change"), error => error.code === "not_found")
})

test("quiet-save transport normalizes merge outcomes and rejects unknown shapes", async () => {
  let outcome = { Merged: "ONE\nTWO\n" }
  const adapter = createTransportAdapter({ invoke: async () => outcome })
  assert.deepEqual(await adapter.mergeExternalChange("work-1", "local"), { kind: "merged", source: "ONE\nTWO\n" })
  outcome = "Overlap"
  assert.deepEqual(await adapter.mergeExternalChange("work-1", "local"), { kind: "overlap" })
  outcome = "Suspicious"
  assert.deepEqual(await adapter.mergeExternalChange("work-1", "local"), { kind: "suspicious" })
  outcome = { Merged: 42 }
  await assert.rejects(adapter.mergeExternalChange("work-1", "local"), error => error.code === "invalid_response")
  outcome = null
  await assert.rejects(adapter.mergeExternalChange("work-1", "local"), error => error.code === "invalid_response")
})
