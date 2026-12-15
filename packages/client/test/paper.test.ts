import { test } from "node:test"
import assert from "node:assert/strict"
import { EditorState } from "@codemirror/state"
import { markdown } from "@codemirror/lang-markdown"
import { history, undo } from "@codemirror/commands"
import type { EditorView } from "@codemirror/view"
import { paperLayout } from "../src/features/editor/paper_layout.js"
import { advanceCell } from "../src/features/editor/paper_tables.js"
import { slideFrames, placeSlideBlock } from "../src/features/editor/paper_slides.js"
import { elefMath } from "../src/features/editor/source_highlighting.js"
import { elefMetadata } from "../src/features/editor/engine.js"

function setup(doc: string, anchor = 0) {
  return EditorState.create({ doc, selection: { anchor }, extensions: [
    markdown({ extensions: [elefMath, elefMetadata] }), paperLayout, history()
  ] })
}

function annotations(state: EditorState) {
  const values: string[] = []
  state.field(paperLayout).between(0, state.doc.length, (from, to, decoration) => {
    const { widget, class: name } = decoration.spec
    values.push([from, to, name, widget?.kind, widget?.value].join("/"))
  })
  return values.sort()
}

test("paper matches a fresh layout across distant motion, paragraph joins and edits", () => {
  let state = setup("# Notes\n\nOne **two** three.\n\n$$x^2$$\n\nEnd.")
  for (const anchor of [12, 14, 33, 2, 34, 15, 40]) {
    state = state.update({ selection: { anchor } }).state
    assert.deepEqual(annotations(state), annotations(setup(state.doc.toString(), anchor)))
  }
  for (const [from, to, insert] of [[11, 11, "two"], [7, 9, " "], [8, 8, "\n\n"]] as const) {
    state = state.update({ changes: { from, to, insert } }).state
    assert.deepEqual(annotations(state), annotations(setup(state.doc.toString(), state.selection.main.head)))
  }
})

test("display math preserves preview while every source offset is addressable", () => {
  const doc = "Before\n\n$$x^2$$\n\nAfter"
  for (let anchor = 8; anchor <= 15; anchor++) {
    const state = setup(doc, anchor)
    assert.ok(annotations(state).some(value => value.includes("/math-display/x^2")))
    assert.ok(annotations(state).some(value => value.includes("cm-live-active-syntax")))
    assert.equal(state.selection.main.head, anchor)
  }
})

test("table motion respects escaped pipes, separator rows, blanks and undo", () => {
  const doc = "| Left | Right |\n| --- | --- |\n| a\\|b |  |"
  let state = setup(doc, doc.indexOf("Right"))
  const view = { get state() { return state }, dispatch(spec: Parameters<EditorState["update"]>[0]) {
    state = state.update(spec).state
  } } as unknown as EditorView
  assert.ok(advanceCell(view, 1))
  assert.equal(state.selection.main.head, doc.indexOf("a\\|"))
  assert.ok(advanceCell(view, 1))
  assert.equal(state.selection.main.head, doc.length - 2)
  assert.ok(advanceCell(view, 1))
  assert.equal(state.doc.toString(), doc + "\n|  |  |")
  assert.ok(undo(view))
  assert.equal(state.doc.toString(), doc)
  assert.equal(annotations(setup("\n\n```\n" + doc + "\n```")).some(value => value.includes("cm-paper-cell")), false)
})

test("slide placement inserts, replaces and removes a single portable directive", () => {
  const doc = "# Light\n\nShadow\n\n---\n\n# Moon"
  let state = EditorState.create({ doc, extensions: [slideFrames] })
  for (const [x, y, expected] of [[.9, .8, "bottom right"], [.5, .5, "middle center"], [.1, .1, ""]] as const) {
    const id = state.field(slideFrames).map.slides[0]?.blocks[1]?.id
    assert.ok(id)
    const edit = placeSlideBlock(state, id, x, y)
    assert.ok(edit)
    state = state.update(edit).state
    assert.equal(state.doc.toString(), expected ? doc.replace("Shadow", ":::align{" + expected + "}\nShadow") : doc)
  }
})
