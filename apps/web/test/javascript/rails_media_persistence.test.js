import assert from "node:assert/strict"
import test from "node:test"
import {
  ensureRailsMediaPersisted,
  railsMediaUploadHeaders
} from "../../app/javascript/host/rails-media-persistence.js"

test("Rails media persistence creates the Work and updates the editor host state", async () => {
  const originalDocument = globalThis.document
  const originalWindow = globalThis.window
  const originalFetch = globalThis.fetch
  const fields = new Map([
    ['input[name="document[title]"]', { value: "Meeting notes" }],
    ['textarea[name="document[source]"]', { value: "# Meeting notes" }],
    ['select[name="document[theme]"]', { value: "light" }],
    ['select[name="document[typography]"]', { value: "book" }],
    ['[name="editor_mode"]', { value: "source" }]
  ])
  const form = {
    action: "/documents",
    querySelector(selector) { return fields.get(selector) || null },
    prepend(input) { fields.set(`input[name="${input.name}"]`, input) }
  }
  const previewController = {}
  const autosaveController = { updateRevisionTokens(value) { this.revisionTokens = value } }
  const mediaController = {
    element: { closest: () => form },
    editor: { value: "# Meeting notes" },
    hasWorkKindValue: true,
    workKindValue: "document",
    application: {
      getControllerForElementAndIdentifier(_element, identifier) {
        return identifier === "preview" ? previewController : autosaveController
      }
    }
  }
  let request
  let historyUpdate
  const result = {
    id: "42",
    upload_url: "/documents/42/assets",
    lock_version: 3,
    revision_token: "revision-3",
    edit_url: "/documents/42/edit"
  }

  globalThis.document = {
    querySelector: () => ({ content: "csrf-token" }),
    createElement: () => ({})
  }
  globalThis.window = { history: { replaceState: (...args) => { historyUpdate = args } } }
  globalThis.fetch = async (...args) => {
    request = args
    return new Response(JSON.stringify(result), { status: 201 })
  }

  try {
    assert.deepEqual(railsMediaUploadHeaders(), { "X-CSRF-Token": "csrf-token" })
    assert.equal(await ensureRailsMediaPersisted(mediaController), true)
    assert.equal(request[0], "/documents")
    assert.equal(request[1].method, "POST")
    assert.equal(request[1].headers["X-CSRF-Token"], "csrf-token")
    assert.deepEqual([...request[1].body.entries()], [
      ["document[title]", "Meeting notes"],
      ["document[source]", "# Meeting notes"],
      ["document[theme]", "light"],
      ["document[typography]", "book"],
      ["editor_mode", "source"]
    ])
    assert.equal(mediaController.enabledValue, true)
    assert.equal(mediaController.uploadUrlValue, result.upload_url)
    assert.equal(form.action, "/documents/42")
    assert.equal(fields.get('input[name="_method"]').value, "patch")
    assert.equal(fields.get('input[name="document[lock_version]"]').value, 3)
    assert.equal(fields.get('input[name="document[base_revision]"]').value, "revision-3")
    assert.ok(fields.get('input[name="document[edit_session_id]"]').value)
    assert.equal(previewController.urlValue, "/documents/42/preview")
    assert.equal(autosaveController.workIdValue, "42")
    assert.equal(autosaveController.saveEnabledValue, true)
    assert.deepEqual(autosaveController.revisionTokens, result)
    assert.deepEqual(historyUpdate, [{}, "", result.edit_url])
  } finally {
    globalThis.document = originalDocument
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  }
})

test("Rails media persistence reports validation errors before an upload", async () => {
  const originalDocument = globalThis.document
  const originalFetch = globalThis.fetch
  const form = { action: "/presentations", querySelector: () => null, prepend() {} }
  const mediaController = {
    element: { closest: () => form },
    editor: { value: "" },
    hasWorkKindValue: false,
    application: { getControllerForElementAndIdentifier: () => null }
  }
  globalThis.document = { querySelector: () => null }
  globalThis.fetch = async () => new Response(JSON.stringify({ errors: ["Title is required"] }), { status: 422 })

  try {
    await assert.rejects(ensureRailsMediaPersisted(mediaController), /Title is required/)
  } finally {
    globalThis.document = originalDocument
    globalThis.fetch = originalFetch
  }
})
