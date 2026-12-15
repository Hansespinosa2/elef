import assert from "node:assert/strict"
import test from "node:test"
import { Channel } from "@tauri-apps/api/core"

import { extractMarkdownSearchProjection, parsePortableDocumentLinks } from "@elef/work-model"
import { createTauriHost } from "../src/tauri-host.js"

const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window")
globalThis.window = { __TAURI_INTERNALS__: { transformCallback: () => 1 } }
test.after(() => {
  if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor)
  else delete globalThis.window
})

function folder({ id, name, kind = "document", modified_ms = 1_700_000_000_000 }) {
  return { id, name, kind, modified_ms, source_file: `${kind}.md`, warnings: [] }
}

test("blank queries do not cross IPC", async () => {
  const calls = []
  const host = createTauriHost({ invoke: async (...args) => calls.push(args) })
  for (const query of ["", "   "]) {
    const result = await host.search.search({ requestId: "req-blank", query })
    assert.equal(result.requestId, "req-blank")
    assert.deepEqual(result.hits, [])
  }
  assert.deepEqual(calls, [])
})

test("warm search sends one indexed query and maps ranked hits without source fan-out", async () => {
  const calls = []
  const workFolder = folder({ id: "work-a", name: "Café Guide", kind: "presentation" })
  const host = createTauriHost({
    invoke: async (command, payload) => {
      calls.push([command, payload])
      if (command === "search_library") {
        return { status: "complete", hits: [{ work_folder: workFolder, excerpt: "A matched passage" }] }
      }
      throw new Error(`unexpected command ${command}`)
    },
  })

  const result = await host.search.search({ requestId: "req-1", query: '"matched passage"' })

  assert.equal(result.requestId, "req-1")
  assert.deepEqual(result.hits, [
    {
      work: {
        id: "work-a",
        workspaceId: "local",
        title: "Café Guide",
        kind: "presentation",
        updatedAt: new Date(Number(workFolder.modified_ms)).toISOString(),
        warnings: [],
      },
      excerpt: "A matched passage",
    },
  ])
  assert.deepEqual(calls, [["search_library", { query: '"matched passage"', metadata: [], cursor: 0 }]])
  assert.equal(calls.some(([command]) => command === "read_source_snapshot"), false)
  assert.equal(calls.some(([command]) => command === "document_graph"), false)
})

test("cold search derives headings and portable aliases in one bounded worker batch", async () => {
  const calls = []
  const source = "---\nelef_aliases: [\"Previous title\"]\n---\n# Shared heading\n\nBody"
  const workFolder = folder({ id: "work-cold", name: "Current title" })
  const host = createTauriHost({
    searchHeadingWorker: {
      async extract(works) {
        return works.map(({ source: markdown, mode }) => ({
          ...extractMarkdownSearchProjection(markdown, mode),
          aliases: parsePortableDocumentLinks(markdown).aliases,
        }))
      },
    },
    invoke: async (command, payload) => {
      calls.push([command, payload])
      if (command !== "search_library") throw new Error(`unexpected command ${command}`)
      if (payload.metadata.length === 0) {
        return {
          status: "needs_metadata",
          includePriorMetadata: false,
          works: [{ workId: "work-cold", title: "Current title", kind: "document", fingerprint: "fingerprint-1", source }],
        }
      }
      return { status: "complete", hits: [{ work_folder: workFolder, excerpt: "Shared heading" }] }
    },
  })

  const result = await host.search.search({ requestId: "req-cold", query: "Shared heading" })

  assert.equal(result.hits.length, 1)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0], ["search_library", { query: "Shared heading", metadata: [], cursor: 0 }])
  const [update] = calls[1][1].metadata
  assert.equal(update.workId, "work-cold")
  assert.equal(update.fingerprint, "fingerprint-1")
  assert.equal(update.headingText, "# Shared heading")
  assert.deepEqual(update.headingCheckpoints, [{ headingTextOffset: 0, sourceOffset: source.indexOf("# Shared heading") }])
  assert.deepEqual(update.aliases, ["Previous title"])
  assert.equal(calls.some(([command]) => command === "read_source_snapshot"), false)
})

test("large cold search streams Markdown through a generation-bound IPC channel", async () => {
  const calls = []
  const source = "# Streamed heading\n\n" + "body ".repeat(900_000)
  const host = createTauriHost({
    searchHeadingWorker: {
      async extractStreaming(works, streamSource) {
        const result = []
        for (const work of works) {
          let markdown = ""
          await streamSource(work, chunk => { markdown += chunk })
          result.push({ ...extractMarkdownSearchProjection(markdown, work.kind), aliases: [] })
        }
        return result
      },
    },
    invoke: async (command, payload) => {
      calls.push([command, payload])
      if (command === "stream_search_source") {
        assert.ok(payload.onChunk instanceof Channel)
        assert.equal(payload.libraryGeneration, 12)
        payload.onChunk.onmessage({ started: true })
        payload.onChunk.onmessage({ chunk: source.slice(0, 100_000), done: false })
        payload.onChunk.onmessage({ chunk: source.slice(100_000), done: false })
        payload.onChunk.onmessage({ chunk: "", done: true })
        return
      }
      if (command !== "search_library") throw new Error(`unexpected command ${command}`)
      if (payload.metadata.length === 0) {
        return {
          status: "needs_metadata",
          libraryGeneration: 12,
          includePriorMetadata: false,
          nextCursor: 0,
          works: [{
            workId: "work-streamed",
            title: "Streamed",
            kind: "document",
            fingerprint: "fingerprint-streamed",
            source: "",
            sourceBytes: source.length,
            sourceStreamRequired: true,
          }],
        }
      }
      return { status: "complete", libraryGeneration: 12, hits: [] }
    },
  })

  const result = await host.search.search({ requestId: "req-streamed", query: "heading" })

  assert.deepEqual(result.hits, [])
  assert.equal(calls.filter(([command]) => command === "stream_search_source").length, 1)
  const metadataCall = calls.find(([command, payload]) => command === "search_library" && payload.metadata.length > 0)
  assert.equal(metadataCall[1].metadata[0].headingText, "# Streamed heading")
  assert.equal(metadataCall[1].metadata[0].workId, "work-streamed")
  assert.equal(calls.some(([command]) => command === "read_source_snapshot"), false)
})

test("timed out streamed search cancels its native source reader", async () => {
  const calls = []
  let activeStream = null
  let finishStream = null
  const host = createTauriHost({
    searchHeadingWorker: {
      async extractStreaming(works, streamSource) {
        const controller = new AbortController()
        const streamed = streamSource(works[0], () => {}, { signal: controller.signal })
        await new Promise(resolve => setTimeout(resolve, 0))
        controller.abort(Object.assign(new Error("timeout"), { code: "search_timeout" }))
        assert.equal(await streamed, false)
        return [{ headingText: "", headingCheckpoints: [], aliases: [] }]
      },
    },
    invoke: async (command, payload) => {
      calls.push([command, payload])
      if (command === "stream_search_source") {
        activeStream = payload
        payload.onChunk.onmessage({ started: true })
        return new Promise(resolve => { finishStream = resolve })
      }
      if (command === "cancel_search_source_stream") {
        assert.equal(payload.streamId, activeStream.streamId)
        activeStream.onChunk.onmessage({ done: true, cancelled: true })
        finishStream()
        return
      }
      if (command !== "search_library") throw new Error(`unexpected command ${command}`)
      if (payload.metadata.length === 0) {
        return {
          status: "needs_metadata",
          libraryGeneration: 14,
          includePriorMetadata: false,
          nextCursor: 0,
          works: [{
            workId: "work-timeout",
            title: "Timed out source",
            kind: "document",
            fingerprint: "fingerprint-timeout",
            source: "",
            sourceStreamRequired: true,
          }],
        }
      }
      return { status: "complete", libraryGeneration: 14, hits: [] }
    },
  })

  await host.search.search({ requestId: "req-timeout", query: "heading" })

  const streamCall = calls.find(([command]) => command === "stream_search_source")
  const cancelCall = calls.find(([command]) => command === "cancel_search_source_stream")
  assert.ok(streamCall)
  assert.ok(cancelCall)
  assert.equal(cancelCall[1].streamId, streamCall[1].streamId)
})

test("cold search skips a source that grows past the stream limit and keeps the search alive", async () => {
  const calls = []
  const host = createTauriHost({
    searchHeadingWorker: {
      async extractStreaming(works, streamSource) {
        const result = []
        for (const work of works) {
          let markdown = ""
          const complete = await streamSource(work, chunk => { markdown += chunk })
          result.push(complete
            ? { ...extractMarkdownSearchProjection(markdown, work.kind), aliases: [] }
            : {
                headingText: "",
                headingCheckpoints: [],
                aliases: [],
                sourceRemovedRanges: [],
                commentProjectionComplete: false,
              })
        }
        return result
      },
    },
    invoke: async (command, payload) => {
      calls.push([command, payload])
      if (command === "stream_search_source") {
        assert.ok(payload.onChunk instanceof Channel)
        payload.onChunk.onmessage({ chunk: "# partial heading", done: false, tooLarge: false })
        payload.onChunk.onmessage({ chunk: "", done: true, tooLarge: true })
        return
      }
      if (command !== "search_library") throw new Error(`unexpected command ${command}`)
      if (payload.metadata.length === 0) {
        return {
          status: "needs_metadata",
          libraryGeneration: 13,
          includePriorMetadata: false,
          nextCursor: 0,
          works: [{
            workId: "work-grown",
            title: "Grown source",
            kind: "document",
            fingerprint: "fingerprint-grown",
            source: "",
            sourceBytes: 4_500_000,
            sourceStreamRequired: true,
          }],
        }
      }
      return { status: "complete", libraryGeneration: 13, hits: [] }
    },
  })

  const result = await host.search.search({ requestId: "req-grown", query: "heading" })

  assert.deepEqual(result.hits, [])
  const metadataCall = calls.find(([command, payload]) => command === "search_library" && payload.metadata.length > 0)
  assert.equal(metadataCall[1].metadata[0].headingText, "")
  assert.equal(metadataCall[1].metadata[0].commentProjectionComplete, false)
})

test("cold search carries shared comment ranges to the native index", async () => {
  const calls = []
  const source = "# Visible heading\n\n<!-- private needle -->\nVisible body"
  const host = createTauriHost({
    searchHeadingWorker: {
      async extract(works) {
        return works.map(({ source: markdown, mode }) => ({
          ...extractMarkdownSearchProjection(markdown, mode),
          aliases: [],
        }))
      },
    },
    invoke: async (command, payload) => {
      calls.push([command, payload])
      if (payload.metadata.length === 0) {
        return {
          status: "needs_metadata",
          includePriorMetadata: false,
          works: [{ workId: "work-comment", title: "Comment source", kind: "document", fingerprint: "fingerprint-comment", source }],
        }
      }
      return { status: "complete", hits: [] }
    },
  })

  await host.search.search({ requestId: "req-comment", query: "private" })

  const [metadata] = calls[1][1].metadata
  assert.equal(metadata.commentProjectionComplete, true)
  assert.deepEqual(metadata.sourceRemovedRanges, [{ from: source.indexOf("<!--"), to: source.indexOf("-->") + 4 }])
})

test("metadata batches merge with indexed hits using the Rust ranking tuple", async () => {
  const partialFolder = folder({ id: "metadata-work", name: "Heading result" })
  const indexedFolder = folder({ id: "indexed-work", name: "Title result" })
  const host = createTauriHost({
      searchHeadingWorker: { async extract(works) { return works.map(() => ({ headingText: "", headingCheckpoints: [], aliases: [] })) } },
    invoke: async (_command, payload) => {
      if (payload.metadata.length === 0) {
        return {
          status: "needs_metadata",
          nextCursor: 1,
          works: [{ workId: "metadata-work", fingerprint: "fingerprint", kind: "document", source: "# Heading result" }],
          metadataHits: [{
            work_folder: partialFolder,
            excerpt: "heading excerpt",
            ranking: { score: 75, updatedNs: "200", titleSortKey: "68656164696e6720726573756c74", idSortKey: "6d657461646174612d776f726b", originalPosition: 0 },
          }],
        }
      }
      return {
        status: "complete",
        hits: [{
          work_folder: indexedFolder,
          excerpt: "title excerpt",
          ranking: { score: 120, updatedNs: "100", titleSortKey: "7469746c6520726573756c74", idSortKey: "696e64657865642d776f726b", originalPosition: 1 },
        }],
        metadataHits: [],
      }
    },
  })

  const result = await host.search.search({ requestId: "req-merge", query: "result" })

  assert.deepEqual(result.hits.map((hit) => hit.work.id), ["indexed-work", "metadata-work"])
  assert.deepEqual(result.hits.map((hit) => hit.excerpt), ["title excerpt", "heading excerpt"])
})

test("metadata hits and cursor restart when the library search epoch changes", async () => {
  const calls = []
  const staleFolder = folder({ id: "stale-work", name: "Stale result" })
  const currentFolder = folder({ id: "current-work", name: "Current result" })
  let round = 0
  const host = createTauriHost({
    searchHeadingWorker: { async extract(works) { return works.map(() => ({ headingText: "", headingCheckpoints: [], aliases: [] })) } },
    invoke: async (_command, payload) => {
      calls.push(payload)
      round += 1
      if (round === 1) {
        return {
          status: "needs_metadata",
          epoch: 10,
          nextCursor: 4,
          works: [{ workId: "stale-work", fingerprint: "stale", kind: "document", source: "# Stale" }],
          metadataHits: [{ work_folder: staleFolder, excerpt: "stale" }],
        }
      }
      if (round === 2) return { status: "complete", epoch: 11, hits: [] }
      return { status: "complete", epoch: 11, hits: [{ work_folder: currentFolder, excerpt: "current" }] }
    },
  })

  const result = await host.search.search({ requestId: "req-epoch", query: "result" })

  assert.deepEqual(result.hits.map((hit) => hit.work.id), ["current-work"])
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[2], { query: "result", metadata: [], cursor: 0 })
})

test("a root switch during heading extraction discards old-library partial hits", async () => {
  const calls = []
  const staleFolder = folder({ id: "stale-work", name: "Stale result" })
  const currentFolder = folder({ id: "current-work", name: "Current result" })
  let markExtractionStarted
  let finishExtraction
  const extractionStarted = new Promise((resolve) => { markExtractionStarted = resolve })
  const extraction = new Promise((resolve) => { finishExtraction = resolve })
  const host = createTauriHost({
    searchHeadingWorker: {
      async extract() {
        markExtractionStarted()
        return extraction
      },
    },
    invoke: async (_command, payload) => {
      calls.push(payload)
      if (calls.length === 1) {
        return {
          status: "needs_metadata",
          libraryGeneration: 7,
          epoch: 0,
          nextCursor: 1,
          works: [{ workId: "stale-work", fingerprint: "old", kind: "document", source: "# Stale" }],
          metadataHits: [{ work_folder: staleFolder, excerpt: "stale" }],
        }
      }
      if (calls.length === 2) {
        return {
          status: "complete",
          libraryGeneration: 8,
          epoch: 0,
          hits: [{ work_folder: staleFolder, excerpt: "stale library" }],
        }
      }
      return {
        status: "complete",
        libraryGeneration: 8,
        epoch: 0,
        hits: [{ work_folder: currentFolder, excerpt: "current" }],
      }
    },
  })

  const pendingSearch = host.search.search({ requestId: "req-root-switch", query: "result" })
  await extractionStarted
  finishExtraction([{ headingText: "# Stale", headingCheckpoints: [], aliases: [] }])

  const result = await pendingSearch

  assert.deepEqual(result.hits.map((hit) => hit.work.id), ["current-work"])
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[2], { query: "result", metadata: [], cursor: 0 })
})

test("search waits out a pending native root switch before returning hits", async () => {
  let resolveInitialResponse
  let markSearchStarted
  let calls = 0
  const searchStarted = new Promise((resolve) => { markSearchStarted = resolve })
  const host = createTauriHost({
    searchHeadingWorker: { async extract() { return [] } },
    invoke: async () => {
      calls += 1
      if (calls === 1) {
        markSearchStarted()
        return new Promise((resolve) => { resolveInitialResponse = resolve })
      }
      return {
        status: "complete",
        libraryGeneration: 8,
        epoch: 0,
        hits: [{ work_folder: folder({ id: "current-work", name: "Current result" }), excerpt: "current" }],
      }
    },
  })

  const pendingSearch = host.search.search({ requestId: "req-root-switch", query: "result" })
  await searchStarted
  host.noteRootChanging()
  resolveInitialResponse({
    status: "complete",
    libraryGeneration: 7,
    epoch: 0,
    hits: [{ work_folder: folder({ id: "stale-work", name: "Stale result" }), excerpt: "stale" }],
  })
  host.noteRootChanged(8)
  const currentResult = await pendingSearch
  assert.equal(calls, 2)
  assert.deepEqual(currentResult.hits.map((hit) => hit.work.id), ["current-work"])
})

test("search retries against the active library when root selection is cancelled", async () => {
  let resolveInitialResponse
  let markSearchStarted
  let calls = 0
  const searchStarted = new Promise((resolve) => { markSearchStarted = resolve })
  const host = createTauriHost({
    searchHeadingWorker: { async extract() { return [] } },
    invoke: async () => {
      calls += 1
      if (calls === 1) {
        markSearchStarted()
        return new Promise((resolve) => { resolveInitialResponse = resolve })
      }
      return {
        status: "complete",
        libraryGeneration: 7,
        epoch: 0,
        hits: [{ work_folder: folder({ id: "active-work", name: "Active result" }), excerpt: "active" }],
      }
    },
  })

  let settled = false
  const pendingSearch = host.search.search({ requestId: "req-cancelled-root-switch", query: "result" })
    .then((result) => { settled = true; return result })
  await searchStarted
  host.noteRootChanging()
  resolveInitialResponse({
    status: "complete",
    libraryGeneration: 7,
    epoch: 0,
    hits: [{ work_folder: folder({ id: "stale-work", name: "Stale result" }), excerpt: "stale" }],
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(settled, false)

  host.noteRootChangeCancelled()
  const result = await pendingSearch
  assert.equal(calls, 2)
  assert.deepEqual(result.hits.map((hit) => hit.work.id), ["active-work"])
})

test("search restarts when Rust reports a library switch during the initial query", async () => {
  let calls = 0
  const host = createTauriHost({
    searchHeadingWorker: { async extract() { return [] } },
    invoke: async () => {
      calls += 1
      if (calls === 1) return { status: "library_changed", libraryGeneration: 8 }
      return {
        status: "complete",
        libraryGeneration: 8,
        epoch: 0,
        hits: [{ work_folder: folder({ id: "current-work", name: "Current result" }), excerpt: "current" }],
      }
    },
  })

  const result = await host.search.search({ requestId: "req-root-switch", query: "result" })
  assert.equal(calls, 2)
  assert.deepEqual(result.hits.map((hit) => hit.work.id), ["current-work"])
})

test("fallback search sends each derived metadata batch once", async () => {
  const calls = []
  let rounds = 0
  const host = createTauriHost({
    searchHeadingWorker: {
      async extract(works) {
        return works.map(() => ({ headingText: "", headingCheckpoints: [], aliases: [] }))
      },
    },
    invoke: async (command, payload) => {
      calls.push([command, payload])
      rounds += 1
      if (rounds === 1) {
        return {
          status: "needs_metadata",
          includePriorMetadata: false,
          nextCursor: 0,
          works: [{ workId: "work-a", title: "A", kind: "document", fingerprint: "fingerprint-a", source: "A" }],
        }
      }
      if (rounds === 2) {
        return {
          status: "needs_metadata",
          includePriorMetadata: false,
          nextCursor: 1,
          works: [{ workId: "work-b", title: "B", kind: "document", fingerprint: "fingerprint-b", source: "B" }],
        }
      }
      assert.deepEqual(payload.metadata.map(({ workId }) => workId), ["work-b"])
      return { status: "complete", hits: [] }
    },
  })

  const result = await host.search.search({ requestId: "req-fallback", query: "needle" })

  assert.deepEqual(result.hits, [])
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[0][1].metadata, [])
  assert.deepEqual(calls[1][1].metadata.map(({ workId }) => workId), ["work-a"])
})

test("metadata search advances its cursor without replaying prior batches", async () => {
  const calls = []
  let rounds = 0
  const host = createTauriHost({
    searchHeadingWorker: {
      async extract(works) {
        return works.map(() => ({ headingText: "", headingCheckpoints: [], aliases: [] }))
      },
    },
    invoke: async (command, payload) => {
      calls.push([command, payload])
      rounds += 1
      if (rounds === 1) {
        return {
          status: "needs_metadata",
          includePriorMetadata: false,
          nextCursor: 0,
          works: [{ workId: "work-a", title: "A", kind: "document", fingerprint: "fingerprint-a", source: "A" }],
        }
      }
      if (rounds === 2) {
        return {
          status: "needs_metadata",
          includePriorMetadata: false,
          nextCursor: 1,
          works: [{ workId: "work-b", title: "B", kind: "document", fingerprint: "fingerprint-b", source: "B" }],
        }
      }
      if (rounds === 3) {
        return {
          status: "needs_metadata",
          includePriorMetadata: false,
          nextCursor: 2,
          works: [{ workId: "work-c", title: "C", kind: "document", fingerprint: "fingerprint-c", source: "C" }],
        }
      }
      assert.equal(payload.cursor, 2)
      assert.deepEqual(payload.metadata.map(({ workId }) => workId), ["work-c"])
      return { status: "complete", hits: [] }
    },
  })

  const result = await host.search.search({ requestId: "req-cursor", query: "needle" })

  assert.deepEqual(result.hits, [])
  assert.deepEqual(calls.map(([, payload]) => payload.cursor), [0, 0, 1, 2])
  assert.deepEqual(calls.map(([, payload]) => payload.metadata.map(({ workId }) => workId)), [
    [],
    ["work-a"],
    ["work-b"],
    ["work-c"],
  ])
})

test("search errors retain their typed command failure", async () => {
  const expected = { code: "io_error", message: "Library unavailable", retryable: true }
  const host = createTauriHost({
    invoke: async () => {
      throw expected
    },
  })
  await assert.rejects(host.search.search({ requestId: "req-error", query: "term" }), (error) => {
    assert.equal(error, expected)
    return true
  })
})
