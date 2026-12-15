import assert from "node:assert/strict"
import test from "node:test"
import { createPreviewFetch } from "../src/preview-transport.js"

test("preview transport awaits source-aware document context before rendering", async () => {
  const source = "See [[E2E linked]]."
  const documentNodes = [{ id: "linked-id", title: "E2E linked" }]
  const renderedPreview = { html: "<p>See <a href=\"#work/linked-id\">E2E linked</a>.</p>" }
  let contextSource = null
  let renderInput = null
  const previewFetch = createPreviewFetch({
    renderer: {
      async render(input) {
        renderInput = input
        return renderedPreview
      }
    },
    async getContext(renderedSource) {
      contextSource = renderedSource
      await Promise.resolve()
      return { documentNodes, workId: "work-id", libraryGeneration: 3 }
    }
  })
  const body = new FormData()
  body.set("presentation[source]", source)

  const response = await previewFetch("elef-preview://localhost/work-id?library_generation=3", { method: "POST", body })

  assert.equal(response.status, 200)
  assert.ok(response instanceof Response)
  assert.equal(contextSource, source)
  assert.deepEqual(renderInput.documentNodes, documentNodes)
  assert.strictEqual(await response.json(), renderedPreview)
})

test("preview transport reports render failures without changing the error response", async () => {
  let failures = 0
  const previewFetch = createPreviewFetch({
    renderer: {
      async render() {
        throw new Error("renderer exploded")
      }
    },
    getContext: async () => ({ workId: "work-id", libraryGeneration: 3 }),
    onFailure: () => { failures += 1 }
  })
  const body = new FormData()
  body.set("presentation[source]", "# Failing")

  const response = await previewFetch("elef-preview://localhost/work-id?library_generation=3", { method: "POST", body })

  assert.equal(failures, 1)
  assert.equal(response.status, 422)
  assert.deepEqual(await response.json(), { html: null, warnings: ["renderer exploded"], editor_map: null })
})

test("preview transport survives a throwing failure callback", async () => {
  const previewFetch = createPreviewFetch({
    renderer: {
      async render() {
        throw new Error("renderer exploded")
      }
    },
    getContext: async () => ({ workId: "work-id", libraryGeneration: 3 }),
    onFailure: () => { throw new Error("diagnostics exploded") }
  })
  const body = new FormData()
  body.set("presentation[source]", "# Failing")

  const response = await previewFetch("elef-preview://localhost/work-id?library_generation=3", { method: "POST", body })

  assert.equal(response.status, 422)
  assert.deepEqual(await response.json(), { html: null, warnings: ["renderer exploded"], editor_map: null })
})

test("preview transport refuses a request after its library binding changes", async () => {
  let renders = 0
  const previewFetch = createPreviewFetch({
    renderer: { async render() { renders += 1; return { html: "<p>stale</p>" } } },
    async getContext() { return { workId: "work-id", libraryGeneration: 4 } }
  })
  const body = new FormData()
  body.set("presentation[source]", "# Stale")

  const response = await previewFetch("elef-preview://localhost/work-id?library_generation=3", { method: "POST", body })

  assert.equal(response.status, 422)
  assert.equal(renders, 0)
})
