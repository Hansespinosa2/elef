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
      const forced = session.flush({ force: true })
      assert.notEqual(early, forced)
      assert.equal((await early).kind, "failed")
      assert.equal((await forced).kind, "saved")
      assert.equal(saveCount, 2)
    } finally {
      session.dispose()
    }
  }
})
