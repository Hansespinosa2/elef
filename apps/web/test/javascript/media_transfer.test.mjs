import assert from "node:assert/strict"
import test from "node:test"
import { loadPackageSource } from "./shared/package_source.mjs"

// editor_actions.ts is import-free, so the suite inlines the real module
// source. document-transforms keeps resolving the real work-model bundle:
// media drop paths expand real snippets, so this file stays in the dist
// smoke lane for that entry (see docs/development.md).
const editorActionsSource = await loadPackageSource("packages/editor-runtime/src/lib/editor_actions.ts")
const source = (await loadPackageSource("packages/editor-runtime/src/controllers/media_controller.ts"))
  .replace(/^import\s+{[^}]+}\s+from\s+["']@hotwired\/stimulus["'];?\n/m, "class Controller {}\n")
  .replace('from "@elef/work-model/document-transforms"', `from "${import.meta.resolve("@elef/work-model/document-transforms")}"`)
  .replace('import { bindEditorAction } from "../lib/editor_actions.js"', () => editorActionsSource)
const mediaModule = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`)

const { isMediaTransferTypes, urlFromTransfer, imageTypeForFilename } = mediaModule

test("isMediaTransferTypes recognizes OS file drops across browsers", () => {
  assert.equal(isMediaTransferTypes(["Files"]), true)
  assert.equal(isMediaTransferTypes(["application/x-moz-file", "Files"]), true)
  assert.equal(isMediaTransferTypes(["public.url"]), true)
})

test("isMediaTransferTypes recognizes web image and URL drops", () => {
  assert.equal(isMediaTransferTypes(["text/uri-list", "text/html"]), true)
  assert.equal(isMediaTransferTypes(["text/uri-list"]), true)
  assert.equal(isMediaTransferTypes(["image/png"]), true)
})

test("isMediaTransferTypes ignores text-only drag-and-drop to preserve editor typing and drag-select", () => {
  assert.equal(isMediaTransferTypes(["text/plain", "text/html"]), false)
  assert.equal(isMediaTransferTypes(["text/plain"]), false)
  assert.equal(isMediaTransferTypes([]), false)
  assert.equal(isMediaTransferTypes(null), false)
  assert.equal(isMediaTransferTypes(undefined), false)
})

test("isMediaTransferTypes defensively handles non-Array DOMStringList objects without .includes", () => {
  const domStringList = {
    0: "Files",
    length: 1,
    contains: (item) => item === "Files",
    item: (index) => (index === 0 ? "Files" : null)
  }
  assert.equal(isMediaTransferTypes(domStringList), true)

  const domStringListUri = {
    0: "text/uri-list",
    length: 1,
    contains: (item) => item === "text/uri-list",
    item: (index) => (index === 0 ? "text/uri-list" : null)
  }
  assert.equal(isMediaTransferTypes(domStringListUri), true)

  const domStringListText = {
    0: "text/plain",
    length: 1,
    contains: (item) => item === "text/plain",
    item: (index) => (index === 0 ? "text/plain" : null)
  }
  assert.equal(isMediaTransferTypes(domStringListText), false)
})

test("filesFromTransfer prefers the file list and reads items only as a fallback", () => {
  const media = new mediaModule.default()
  const listed = { name: "same.png" }
  const duplicate = { name: "same.png" }
  let duplicateReads = 0

  assert.deepEqual(media.filesFromTransfer({
    files: [listed],
    items: [{ kind: "file", getAsFile() { duplicateReads += 1; return duplicate } }]
  }), [listed])
  assert.equal(duplicateReads, 0)

  const fallback = { name: "fallback.png" }
  assert.deepEqual(media.filesFromTransfer({
    files: [],
    items: [
      { kind: "string", getAsFile() { throw new Error("string items are ignored") } },
      { kind: "file", getAsFile: () => null },
      { kind: "file", getAsFile: () => fallback }
    ]
  }), [fallback])
})

test("sourceDragOver accepts a DOMStringList Files transfer and marks it for copying", () => {
  const media = new mediaModule.default()
  const surface = {
    classList: { classes: new Set(), add(value) { this.classes.add(value) } },
    closest() { return this }
  }
  const editor = { editingMode: "source", view: {} }
  media.element = {
    dataset: { editorMode: "source" },
    querySelector: () => ({ editorController: editor })
  }
  const types = { 0: "Files", length: 1, item: () => "Files" }
  const event = {
    currentTarget: surface,
    dataTransfer: { types, dropEffect: "none" },
    prevented: false,
    preventDefault() { this.prevented = true }
  }

  media.sourceDragOver(event)

  assert.equal(event.prevented, true)
  assert.equal(event.dataTransfer.dropEffect, "copy")
  assert.equal(surface.classList.classes.has("is-media-drop-target"), true)
})

test("pasting a file outside the editor does not intercept the event or upload it", () => {
  const media = new mediaModule.default()
  const originalDocument = globalThis.document
  const editor = { editingMode: "source", view: {}, selectionStart: 0, selectionEnd: 0 }
  let uploadAttempts = 0
  globalThis.document = { activeElement: null }
  media.element = {
    dataset: { editorMode: "source" },
    querySelector: () => ({ editorController: editor })
  }
  media.upload = () => { uploadAttempts += 1 }
  const event = {
    target: { closest: () => null },
    clipboardData: { files: [{ name: "title-paste.png" }], items: [] },
    prevented: false,
    preventDefault() { this.prevented = true }
  }

  try {
    media.paste(event)
    assert.equal(event.prevented, false)
    assert.equal(uploadAttempts, 0)
  } finally {
    globalThis.document = originalDocument
  }
})

test("urlFromTransfer extracts URLs from text/uri-list including comments", () => {
  const transfer = {
    getData: (type) => (type === "text/uri-list" ? "# comment line\r\nhttps://example.com/photo.png\r\nhttps://example.com/other.png" : "")
  }
  assert.equal(urlFromTransfer(transfer), "https://example.com/photo.png")
})

test("urlFromTransfer extracts image source from HTML markup", () => {
  const transfer = {
    getData: (type) => (type === "text/html" ? '<div class="preview"><img src="https://example.com/preview.png" alt="Preview"></div>' : "")
  }
  assert.equal(urlFromTransfer(transfer), "https://example.com/preview.png")
})

test("urlFromTransfer prefers img src over link href when image is wrapped in anchor", () => {
  const transfer = {
    getData: (type) => {
      if (type === "text/uri-list") return "https://example.com/article"
      if (type === "text/html") return '<a href="https://example.com/article"><img src="https://example.com/photo.png"></a>'
      return ""
    }
  }
  assert.equal(urlFromTransfer(transfer), "https://example.com/photo.png")
})

test("urlFromTransfer extracts plain text URLs", () => {
  const transfer = {
    getData: (type) => (type === "text/plain" ? "https://example.com/logo.webp" : "")
  }
  assert.equal(urlFromTransfer(transfer), "https://example.com/logo.webp")
})

test("data image drops decode locally under a strict connect-src policy", async () => {
  const media = new mediaModule.default()
  const originalFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = async () => {
    fetchCalls += 1
    throw new Error("data image drops must not use fetch")
  }

  try {
    const dataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+i9MwAAAAASUVORK5CYII="
    const file = await media.fileFromUrl(dataUrl)
    assert.ok(file instanceof File)
    assert.equal(file.type, "image/png")
    const uploadFile = await media.fileForSourceUpload(file)
    assert.equal(uploadFile?.name, "dropped-image.png")
    assert.ok((await file.arrayBuffer()).byteLength > 0)
    assert.equal(await media.fileFromUrl("data:image/svg+xml,<svg></svg>"), null)
    assert.equal(await media.fileFromUrl("data:text/html,<script>alert(1)</script>"), null)
    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("remote image URL drops enforce a byte limit with and without Content-Length", async () => {
  const smallResponse = new Response(new Uint8Array([1, 2, 3]), {
    headers: { "content-length": "3", "content-type": "image/png" }
  })
  const smallBlob = await mediaModule.readBoundedResponseBlob(smallResponse, 4)
  assert.equal(smallBlob?.type, "image/png")
  assert.equal(smallBlob?.size, 3)

  let declaredLengthReads = 0
  let declaredLengthCancelled = false
  const declaredLengthResponse = {
    headers: new Headers({ "content-length": "5", "content-type": "image/png" }),
    body: {
      cancel() {
        declaredLengthCancelled = true
      },
      getReader() {
        declaredLengthReads += 1
        throw new Error("oversized declared body should not be read")
      }
    }
  }
  assert.equal(await mediaModule.readBoundedResponseBlob(declaredLengthResponse, 4), null)
  assert.equal(declaredLengthReads, 0, "an oversized declared body should be rejected before reading")
  assert.equal(declaredLengthCancelled, true, "an oversized declared body should be cancelled immediately")

  let cancelled = false
  const streamedResponse = new Response(new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]))
    },
    cancel() {
      cancelled = true
    }
  }), {
    headers: { "content-type": "image/png" }
  })
  assert.equal(await mediaModule.readBoundedResponseBlob(streamedResponse, 4), null)
  assert.equal(cancelled, true, "an oversized streamed body should be cancelled when it crosses the limit")
})

test("urlFromTransfer ignores non-URL plain text", () => {
  const transfer = {
    getData: (type) => (type === "text/plain" ? "Just ordinary notes." : "")
  }
  assert.equal(urlFromTransfer(transfer), null)
  assert.equal(urlFromTransfer(null), null)
})

test("imageTypeForFilename detects common image extensions", () => {
  assert.equal(imageTypeForFilename("photo.png"), "image/png")
  assert.equal(imageTypeForFilename("photo.jpg"), "image/jpeg")
  assert.equal(imageTypeForFilename("photo.jpeg"), "image/jpeg")
  assert.equal(imageTypeForFilename("photo.webp"), "image/webp")
  assert.equal(imageTypeForFilename("vector.svg"), null)
  assert.equal(imageTypeForFilename("animation.gif"), "image/gif")
  assert.equal(imageTypeForFilename("document.pdf"), null)
  assert.equal(imageTypeForFilename("notes.txt"), null)
  assert.equal(imageTypeForFilename(""), null)
})
