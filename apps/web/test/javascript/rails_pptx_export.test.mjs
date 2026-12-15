import assert from "node:assert/strict"
import test from "node:test"
import { downloadRailsPptx } from "../../app/javascript/host/rails-pptx-export.js"

test("published PPTX export fetches its model with same-origin JSON headers", async () => {
  const requests = []
  const exported = []
  const downloaded = []
  const model = { filename: "published.pptx" }
  const blob = { type: "application/vnd.openxmlformats-officedocument.presentationml.presentation" }

  const result = await downloadRailsPptx({
    url: "/presentations/7/export.json",
    currentDraft: false,
    libraryUrl: "/library",
    fetchImpl: async (...args) => {
      requests.push(args)
      return { ok: true, json: async () => model }
    },
    exportPptxModel: async (...args) => {
      exported.push(args)
      return blob
    },
    downloadBlob: (...args) => downloaded.push(args),
  })

  assert.deepEqual(requests, [["/presentations/7/export.json", {
    headers: { Accept: "application/json" },
    credentials: "same-origin",
  }]])
  assert.deepEqual(exported, [[model, { libraryUrl: "/library" }]])
  assert.deepEqual(downloaded, [[blob, "published.pptx"]])
  assert.equal(result, model)
})

test("current draft PPTX export posts the unsaved form with its CSRF token", async () => {
  const requests = []
  const removed = []
  const form = { id: "draft-form" }
  const body = { delete: (name) => removed.push(name) }
  let exported = 0
  let downloaded = 0

  await downloadRailsPptx({
    url: "/presentations/7/draft-export.json",
    currentDraft: true,
    libraryUrl: "/library",
    fetchImpl: async (...args) => {
      requests.push(args)
      return { ok: true, json: async () => ({ filename: "draft.pptx" }) }
    },
    findDraftForm: () => form,
    readCsrfToken: () => "csrf-token",
    createFormData: (receivedForm) => {
      assert.equal(receivedForm, form)
      return body
    },
    exportPptxModel: async () => {
      exported += 1
      return "blob"
    },
    downloadBlob: () => { downloaded += 1 },
  })

  assert.deepEqual(requests, [["/presentations/7/draft-export.json", {
    method: "POST",
    headers: { Accept: "application/json", "X-CSRF-Token": "csrf-token" },
    credentials: "same-origin",
    body,
  }]])
  assert.deepEqual(removed, ["_method"])
  assert.equal(exported, 1)
  assert.equal(downloaded, 1)
})

test("draft export reports missing forms and server errors without downloading", async () => {
  let fetched = 0
  const dependencies = {
    url: "/presentations/7/draft-export.json",
    currentDraft: true,
    libraryUrl: "/library",
    readCsrfToken: () => "",
    createFormData: () => ({ delete() {} }),
    fetchImpl: async () => {
      fetched += 1
      return { ok: false, json: async () => ({ error: "Draft export is unavailable." }) }
    },
    exportPptxModel: async () => assert.fail("server errors must stop before export"),
    downloadBlob: () => assert.fail("server errors must stop before download"),
  }

  await assert.rejects(downloadRailsPptx({ ...dependencies, findDraftForm: () => null }), /current draft form is unavailable/)
  assert.equal(fetched, 0)
  await assert.rejects(downloadRailsPptx({ ...dependencies, findDraftForm: () => ({}) }), /Draft export is unavailable\./)
  assert.equal(fetched, 1)
})
