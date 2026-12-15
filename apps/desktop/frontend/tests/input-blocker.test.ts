import assert from "node:assert/strict"
import test from "node:test"

import { createInertBlocker } from "../src/input_blocker.js"

test("overlapping close and delete blocks keep input inert until both release", () => {
  for (const closeReleasesFirst of [true, false]) {
    const body = { inert: false }
    const blockInput = createInertBlocker(body)
    const unblockClose = blockInput()
    const unblockDelete = blockInput()
    const first = closeReleasesFirst ? unblockClose : unblockDelete
    const second = closeReleasesFirst ? unblockDelete : unblockClose

    assert.equal(body.inert, true)
    first()
    assert.equal(body.inert, true)
    second()
    assert.equal(body.inert, false)
    second()
    assert.equal(body.inert, false)
  }
})

test("inert blocker preserves the target's original state", () => {
  const body = { inert: true }
  const unblock = createInertBlocker(body)()
  assert.equal(body.inert, true)
  unblock()
  assert.equal(body.inert, true)
})
