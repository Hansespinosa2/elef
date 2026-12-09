import assert from "node:assert/strict"
import test from "node:test"
import * as mermaidAssist from "../src/controllers/mermaid_assist_controller.ts"

test("a stale Mermaid palette closes without editing a destroyed editor", () => {
  let edits = 0
  const controller = Object.create(mermaidAssist.default.prototype)
  const editor = {
    destroyed: true,
    view: { destroyed: true },
    editingMode: "source",
    selectionStart: 0,
    selectionEnd: 0,
    replaceRange() { edits += 1 },
    replaceRangeWithSelection() { edits += 1 }
  }
  Object.assign(controller, {
    editorController: editor,
    paletteTarget: {
      hidden: false,
      replaceChildren() {}
    },
    hasPaletteTarget: true,
    model: { kind: "diagram-command", from: 0, to: 5, query: "/diag" },
    modelKey: "diagram-command:0:5:/diag",
    matches: [{ id: "diagram", label: "/diagram" }],
    selectedIndex: 0
  })

  controller.keydown({ key: "Enter", defaultPrevented: false, preventDefault() {}, stopPropagation() {} })

  assert.equal(edits, 0)
  assert.equal(controller.paletteTarget.hidden, true)
  assert.equal(controller.model, null)
})
