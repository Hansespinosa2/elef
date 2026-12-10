import assert from "node:assert/strict"
import test from "node:test"

import { createSearchHeadingWorkerClient } from "../src/search-heading-worker-client.js"

class FakeWorker {
  listeners = new Map()
  messages = []
  finished = new Set()

  addEventListener(name, callback) {
    this.listeners.set(name, callback)
  }

  postMessage(message) {
    this.messages.push(message)
    if (message.type !== "finish_work" && message.type !== "skip_work") return
    this.finished.add(message.workId)
    const request = this.messages.find(entry => entry.type === "begin" && entry.id === message.id)
    if (this.finished.size === request.works.length) {
      this.listeners.get("message")?.({ data: { id: message.id, metadata: request.works.map(() => ({})) } })
    }
  }

  terminate() {}
}

test("worker client forwards streamed and inline source in ordered bounded chunks", async () => {
  const fakeWorker = new FakeWorker()
  const client = createSearchHeadingWorkerClient({ WorkerClass: class { constructor() { return fakeWorker } } })
  const works = [
    { workId: "large", kind: "document", sourceStreamRequired: true },
    { workId: "small", kind: "presentation", source: "small source" },
  ]

  const result = await client.extractStreaming(works, async (work, sendChunk) => {
    assert.equal(work.workId, "large")
    sendChunk("first chunk")
    sendChunk("second chunk")
  })

  assert.equal(result.length, 2)
  assert.deepEqual(fakeWorker.messages.map(({ type, workId, chunk }) => [type, workId, chunk]), [
    ["begin", undefined, undefined],
    ["chunk", "large", "first chunk"],
    ["chunk", "large", "second chunk"],
    ["finish_work", "large", undefined],
    ["chunk", "small", "small source"],
    ["finish_work", "small", undefined],
  ])
})

test("worker client skips a streamed work after the source exceeds its limit", async () => {
  const fakeWorker = new FakeWorker()
  const client = createSearchHeadingWorkerClient({ WorkerClass: class { constructor() { return fakeWorker } } })

  await client.extractStreaming(
    [{ workId: "oversized", kind: "document", sourceStreamRequired: true }],
    async (_work, sendChunk) => {
      sendChunk("bounded prefix")
      return false
    },
  )

  assert.deepEqual(fakeWorker.messages.map(({ type, workId, chunk }) => [type, workId, chunk]), [
    ["begin", undefined, undefined],
    ["chunk", "oversized", "bounded prefix"],
    ["skip_work", "oversized", undefined],
  ])
})

test("worker client aborts a partially streamed request after an IPC failure", async () => {
  const fakeWorker = new FakeWorker()
  const client = createSearchHeadingWorkerClient({ WorkerClass: class { constructor() { return fakeWorker } } })

  await assert.rejects(
    client.extractStreaming([{ workId: "large", kind: "document", sourceStreamRequired: true }], async (_work, sendChunk) => {
      sendChunk("partial")
      throw Object.assign(new Error("changed"), { code: "library_changed" })
    }),
    error => error.code === "library_changed",
  )

  assert.equal(fakeWorker.messages.at(-1).type, "abort")
})

test("worker timeout aborts the active source and does not start later works", async () => {
  const fakeWorker = new FakeWorker()
  const client = createSearchHeadingWorkerClient({
    WorkerClass: class { constructor() { return fakeWorker } },
    timeoutMs: 10,
  })
  const started = []
  let streamSignal

  await assert.rejects(
    client.extractStreaming([
      { workId: "first", kind: "document", sourceStreamRequired: true },
      { workId: "second", kind: "document", sourceStreamRequired: true },
    ], async (work, _sendChunk, { signal }) => {
      started.push(work.workId)
      streamSignal = signal
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }))
    }),
    error => error.code === "search_timeout",
  )
  await new Promise(resolve => setTimeout(resolve, 0))

  assert.deepEqual(started, ["first"])
  assert.equal(streamSignal.aborted, true)
  assert.equal(fakeWorker.messages.some(message => message.type === "finish_work"), false)
})
