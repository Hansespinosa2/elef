import assert from "node:assert/strict"
import test from "node:test"

test("worker reconstructs a heading projection from streamed source fragments", async () => {
  const listeners = []
  const replies = []
  const priorSelf = globalThis.self
  globalThis.self = {
    addEventListener: (_type, listener) => listeners.push(listener),
    postMessage: message => replies.push(message)
  }

  try {
    await import(`../src/search-heading-worker.js?case=${Date.now()}`)
    const onMessage = listeners[0]
    onMessage({ data: {
      id: "streamed-large-work",
      type: "begin",
      works: [{ workId: "work-1", kind: "document" }]
    } })
    for (const chunk of ["# Streamed ", "heading\n\n", "body"]) {
      onMessage({ data: { id: "streamed-large-work", type: "chunk", workId: "work-1", chunk } })
    }
    onMessage({ data: { id: "streamed-large-work", type: "finish_work", workId: "work-1" } })

    assert.equal(replies.length, 1)
    assert.equal(replies[0].metadata[0].headingText, "# Streamed heading")
  } finally {
    if (priorSelf === undefined) delete globalThis.self
    else globalThis.self = priorSelf
  }
})
