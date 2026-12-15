import assert from "node:assert/strict"
import test from "node:test"
import { createMediaFetch, mediaUrlsForWorkFolder } from "../src/media-transport.js"

const workFolderId = "550e8400-e29b-41d4-a716-446655440000"

test("desktop media URLs are owned by the native adapter and scoped to one work folder", () => {
  assert.deepEqual(mediaUrlsForWorkFolder({ id: workFolderId, library_generation: 3 }), {
    previewUrl: `elef-preview://localhost/${workFolderId}?library_generation=3`,
    uploadUrl: `elef-upload://localhost/${workFolderId}?libraryGeneration=3`,
    assetBaseUrl: `elefasset://localhost/${workFolderId}?library_generation=3`
  })
  assert.throws(() => mediaUrlsForWorkFolder({ id: "" }), /work folder id is required/)
  assert.throws(() => mediaUrlsForWorkFolder({ id: workFolderId }), /library generation is required/)
})

test("media fetch sends file bytes as a raw IPC body and preserves the Rails JSON result", async () => {
  const calls = []
  const fetch = createMediaFetch({
    fetchImpl: async () => assert.fail("local upload must not reach network fetch"),
    invoke: async (...args) => {
      calls.push(args)
      return { digest: "a".repeat(64), source: "![diagram](elef-asset:digest)", content_type: "image/png" }
    }
  })
  const body = new FormData()
  const pngHeader = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  body.append("file", new Blob([pngHeader], { type: "image/png" }), "diagram.png")
  body.append("fit", "cover")

  const response = await fetch(`elef-upload://localhost/${workFolderId}?libraryGeneration=3`, { method: "POST", body })
  assert.equal(response.status, 201)
  assert.deepEqual(await response.json(), {
    digest: "a".repeat(64),
    source: "![diagram](elef-asset:digest)",
    content_type: "image/png"
  })
  assert.equal(calls.length, 1)
  assert.ok(calls[0][1] instanceof Uint8Array)
  assert.deepEqual([...calls[0][1]], [...pngHeader])
  assert.equal(calls[0][2].headers["x-elef-work-id"], workFolderId)
  assert.equal(calls[0][2].headers["x-elef-library-generation"], "3")
  assert.equal(calls[0][2].headers["x-elef-declared-media-type"], "image/png")
  assert.equal(calls[0][2].headers["x-elef-filename"], "diagram.png")
  assert.equal(calls[0][2].headers["x-elef-fit"], "cover")
})

test("media fetch rejects missing uploads and leaves unrelated requests untouched", async () => {
  let networkCalls = 0
  const fetch = createMediaFetch({
    invoke: async () => assert.fail("invalid upload must not reach IPC"),
    fetchImpl: async () => {
      networkCalls += 1
      return new Response("ok")
    }
  })

  const invalid = await fetch(`elef-upload://localhost/${workFolderId}`, { method: "POST", body: new FormData() })
  assert.equal(invalid.status, 400)
  assert.equal(networkCalls, 0)
  assert.equal(await (await fetch("https://example.invalid/")).text(), "ok")
  assert.equal(networkCalls, 1)
})

test("createMediaFetch percent-encodes non-ASCII filenames in x-elef-filename", async () => {
  let seenHeaders = null
  const fetch = createMediaFetch({
    invoke: async (_command, _body, options) => {
      seenHeaders = options?.headers
      return { digest: "b".repeat(64), content_type: "image/png" }
    }
  })
  const form = new FormData()
  form.set("file", new File([new Uint8Array([1, 2, 3])], "café.png", { type: "image/png" }))

  const response = await fetch("elef-upload://localhost/work-1?libraryGeneration=1", { method: "POST", body: form })
  assert.equal(response.status, 201)
  assert.equal(seenHeaders?.["x-elef-filename"], encodeURIComponent("café.png"))
})
