import test from "node:test"
import assert from "node:assert/strict"
import { createWorkOpenFlow } from "../src/file-library/work_open_flow.js"

test("concurrent work opens cannot replace editor state in reverse read order", async () => {
  let resolve
  const pending = new Promise(done => { resolve = done })
  const order = []
  const open = createWorkOpenFlow(async id => {
    order.push(`read ${id}`)
    if (id === "A") await pending
    order.push(`activate ${id}`)
  })
  const a = open("A")
  const b = open("B")
  await Promise.resolve()
  assert.deepEqual(order, ["read A"])
  resolve()
  await Promise.all([a, b])
  assert.deepEqual(order, ["read A", "activate A", "read B", "activate B"])
})

test("a rejected open does not prevent the next navigation", async () => {
  const open = createWorkOpenFlow(async id => {
    if (id === "missing") throw new Error("not found")
    return id
  })
  await assert.rejects(open("missing"), /not found/)
  assert.equal(await open("next"), "next")
})

test("invalidating a root-bound open drains it and skips queued stale opens", async () => {
  let release!: () => void
  let markStarted!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const started = new Promise<void>(resolve => { markStarted = resolve })
  const activated: string[] = []
  const open = createWorkOpenFlow(async (id: string, isCurrent) => {
    markStarted()
    await pending
    if (!isCurrent()) return false
    activated.push(id)
    return true
  })
  const first = open("old-root")
  const queued = open("queued-old-root")
  await started

  const invalidation = open.invalidate()
  release()
  await invalidation

  assert.equal(await first, false)
  assert.equal(await queued, false)
  assert.deepEqual(activated, [])
})
