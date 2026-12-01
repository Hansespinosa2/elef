import assert from "node:assert/strict"
import test from "node:test"
import { parseHTML } from "linkedom"
import VisualEditorController from "../src/controllers/visual_editor_controller.ts"

globalThis.__editActionsMounts = []

test("the visual-editor adapter wires the shared feature with host seams", () => {
  const { document } = parseHTML("<html><body><form><div class=\"projection\"></div></form></body></html>")
  const form = document.querySelector("form")
  const controller = new VisualEditorController()
  Object.assign(controller, {
    element: form,
    hasProjectionTarget: true,
    projectionTarget: form.querySelector(".projection"),
    kindValue: "document",
    focusTitleValue: false
  })

  controller.connect()

  assert.equal(form.visualEditorController, controller)
  const options = controller.editor.options
  assert.equal(options.element, form)
  assert.equal(options.projection, form.querySelector(".projection"))
  assert.equal(options.kind, "document")
  assert.equal(options.focusTitle, false)
  assert.deepEqual(options.deps, { marker: "deps" })
  for (const seam of ["lookupEditor", "afterPreview", "restorePreviewToggle"]) {
    assert.equal(typeof options[seam], "function")
  }
  assert.deepEqual(controller.editor.calls, ["connect"])
  assert.equal(globalThis.__editActionsMounts.length, 1)
  assert.equal(globalThis.__editActionsMounts[0].form, form)
  assert.equal(globalThis.__editActionsMounts[0].host, controller.editor)
  assert.equal(typeof globalThis.__editActionsMounts[0].getEditor, "function")

  for (const action of ["blockFocus", "blockBlur", "projectionInput", "projectionKeydown", "alignmentChanged", "positionControlOpened", "positionControlKeydown", "flushPendingProjectionEdits"]) {
    controller[action]({})
  }
  assert.equal(controller.captureCaret(), "caret")
  assert.equal(controller.restoreCaret(3, "b1"), true)
  for (const action of ["blockFocus", "blockBlur", "projectionInput", "projectionKeydown", "alignmentChanged", "positionControlOpened", "positionControlKeydown", "flushPendingProjectionEdits", "captureCaret", "restoreCaret"]) {
    assert.ok(controller.editor.calls.includes(action), `${action} delegates`)
  }

  controller.disconnect()
  assert.ok(controller.editor.calls.includes("disconnect"))
  assert.equal(globalThis.__editActionsMounts[0].disposed, 1)
  assert.equal(form.visualEditorController, undefined)
})
