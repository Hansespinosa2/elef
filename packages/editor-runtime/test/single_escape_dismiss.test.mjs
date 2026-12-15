import assert from "node:assert/strict"
import test from "node:test"
import * as vimEscape from "../src/lib/vim_escape.ts"
import * as snippet from "../src/controllers/snippet_palette_controller.ts"
import * as mathShortcut from "../src/controllers/math_shortcut_palette_controller.ts"
import * as documentLink from "../src/controllers/document_link_palette_controller.ts"
import * as mermaid from "../src/controllers/mermaid_assist_controller.ts"
import * as metadata from "../src/controllers/metadata_assist_controller.ts"
import * as shorthand from "../src/controllers/math_shorthand_controller.ts"

// Single-Escape dismissal: one Escape press closes any open fuzzy popup
// (`:`/`/` snippet, `@`/`.` math shortcut, `/diagram` mermaid, YAML
// front-matter metadata, `[[` document link) AND lands the editor in Vim
// Normal mode when Vim mode is on. Previously each popup's capture-phase
// keydown handler swallowed Escape, so Vim never saw it and authors had to
// press Escape twice.
// Package tests bundle these imports from their TypeScript sources. The
// runner replaces only platform bases and APIs that need deterministic probes.

function escapeEvent(overrides = {}) {
  return {
    key: "Escape",
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true },
    stopPropagation() { this.propagationStopped = true },
    propagationStopped: false,
    ...overrides,
  }
}

function assertVimForwarded(editor, event) {
  assert.deepEqual(globalThis.__vimHandleKeyCalls, [[editor.vim, "<Esc>", "user"]])
  assert.equal(event.elefEscapeForwarded, true)
}

function stubPaletteTarget() {
  return {
    hidden: false,
    children: [],
    style: {},
    id: "palette",
    replaceChildren(...nodes) { this.children = nodes },
    append() {},
    setAttribute() {},
    addEventListener() {},
    querySelector() { return null },
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 } },
  }
}

function popupElement(open) {
  return {
    querySelectorAll: (selector) => (selector === '[role="listbox"]' ? [{ hidden: !open }] : []),
  }
}

function vimEditor(overrides = {}) {
  return {
    editingMode: "source",
    insertMode: true,
    vimEnabled: true,
    vim: { __cm: true },
    selectionStart: 5,
    selectionEnd: 5,
    element: popupElement(false),
    ...overrides,
  }
}

// Real shared helper (Vim engine stubbed): proves the forward contract.
test("forwardEscapeToVim sends one Escape to Vim in insert mode", () => {
  globalThis.__vimHandleKeyCalls = []
  const editor = vimEditor()
  const event = escapeEvent()

  assert.equal(vimEscape.forwardEscapeToVim(editor, event), true)
  assert.deepEqual(globalThis.__vimHandleKeyCalls, [[editor.vim, "<Esc>", "user"]])
  assert.equal(event.elefEscapeForwarded, true)
})

test("forwardEscapeToVim forwards at most once per keypress", () => {
  globalThis.__vimHandleKeyCalls = []
  const editor = vimEditor()
  const event = escapeEvent()

  assert.equal(vimEscape.forwardEscapeToVim(editor, event), true)
  assert.equal(vimEscape.forwardEscapeToVim(editor, event), false)
  assert.equal(globalThis.__vimHandleKeyCalls.length, 1)
})

test("forwardEscapeToVim stays quiet when Vim mode is off", () => {
  globalThis.__vimHandleKeyCalls = []
  const event = escapeEvent()

  assert.equal(vimEscape.forwardEscapeToVim(vimEditor({ vimEnabled: false, vim: null }), event), false)
  assert.equal(globalThis.__vimHandleKeyCalls.length, 0)
})

test("forwardEscapeToVim stays quiet when already in Normal mode", () => {
  globalThis.__vimHandleKeyCalls = []
  const event = escapeEvent()

  assert.equal(vimEscape.forwardEscapeToVim(vimEditor({ insertMode: false }), event), false)
  assert.equal(globalThis.__vimHandleKeyCalls.length, 0)
})

test("forwardEscapeToVim never throws without a Vim instance", () => {
  const event = escapeEvent()

  assert.equal(vimEscape.forwardEscapeToVim(vimEditor({ vim: null }), event), false)
  assert.equal(vimEscape.forwardEscapeToVim(null, escapeEvent()), false)
})

test("editorPopupOpen reports any visible listbox popup", () => {
  assert.equal(vimEscape.editorPopupOpen(vimEditor({ element: popupElement(true) })), true)
  assert.equal(vimEscape.editorPopupOpen(vimEditor({ element: popupElement(false) })), false)
  assert.equal(vimEscape.editorPopupOpen(vimEditor({ element: null })), false)
  assert.equal(vimEscape.editorPopupOpen(null), false)
})

test(":/ snippet popup closes and forwards one Escape to Vim", () => {
  globalThis.__vimHandleKeyCalls = []
  const editor = vimEditor()
  const controller = new snippet.default()
  controller.editorController = editor
  controller.paletteTarget = stubPaletteTarget()
  controller.matches = [{ id: "x", trigger: "fig", name: "Figure" }]
  controller.selectedIndex = 0
  controller.query = ""
  controller.queryStart = 5
  controller.queryPrefix = "/"
  controller.stops = []
  controller.directiveQueryAtCaret = () => null
  controller.queryAtCaret = () => ({ prefix: "/", text: "", start: 5 })
  const event = escapeEvent()

  controller.keydown(event)

  assert.equal(event.defaultPrevented, true)
  assert.equal(controller.paletteTarget.hidden, true)
  assertVimForwarded(editor, event)
})

test(":/ snippet popup ends snippet stops on the same Escape", () => {
  globalThis.__vimHandleKeyCalls = []
  const editor = vimEditor()
  const controller = new snippet.default()
  controller.editorController = editor
  controller.paletteTarget = stubPaletteTarget()
  controller.matches = [{ id: "x", trigger: "fig", name: "Figure" }]
  controller.selectedIndex = 0
  controller.query = ""
  controller.queryStart = 5
  controller.queryPrefix = ":"
  controller.stops = [{ start: 1, end: 2 }]
  let ended = 0
  controller.endStops = () => { ended += 1 }
  controller.directiveQueryAtCaret = () => null
  controller.queryAtCaret = () => ({ prefix: ":", text: "", start: 5 })

  const event = escapeEvent()
  controller.keydown(event)

  assert.equal(ended, 1)
  assertVimForwarded(editor, event)
})

test("@/. math shortcut popup closes and forwards one Escape to Vim", () => {
  globalThis.__vimHandleKeyCalls = []
  const editor = vimEditor()
  const controller = new mathShortcut.default()
  controller.editorController = editor
  controller.paletteTarget = stubPaletteTarget()
  controller.matches = [{ id: "frac", namespace: "@", trigger: "frac", name: "Fraction" }]
  controller.selectedIndex = 0
  controller.query = { prefix: "@", text: "", start: 5 }
  controller.stops = []
  const event = escapeEvent()

  controller.keydown(event)

  assert.equal(event.defaultPrevented, true)
  assert.equal(controller.paletteTarget.hidden, true)
  assertVimForwarded(editor, event)
})

test("[[ document link popup closes and forwards one Escape to Vim", () => {
  globalThis.__vimHandleKeyCalls = []
  const editor = vimEditor()
  const controller = new documentLink.default()
  controller.editorController = editor
  controller.editorTarget = {}
  controller.paletteTarget = stubPaletteTarget()
  controller.matches = ["Target doc"]
  controller.selectedIndex = 0
  const event = escapeEvent()

  controller.keydown(event)

  assert.equal(event.defaultPrevented, true)
  assert.equal(controller.paletteTarget.hidden, true)
  assertVimForwarded(editor, event)
})

test("/diagram mermaid popup closes and forwards one Escape to Vim", () => {
  globalThis.__vimHandleKeyCalls = []
  const editor = vimEditor({ selectionStart: 9, selectionEnd: 9, view: { destroyed: false } })
  const controller = new mermaid.default()
  controller.editorController = editor
  controller.hasPaletteTarget = true
  controller.element = { querySelectorAll: () => [] }
  controller.paletteTarget = stubPaletteTarget()
  controller.matches = [{ id: "flowchart", label: "Flowchart" }]
  controller.selectedIndex = 0
  controller.model = { kind: "diagram-types", from: 0, to: 9, query: "" }
  controller.modelStillMatches = () => true
  const event = escapeEvent()

  controller.keydown(event)

  assert.equal(event.defaultPrevented, true)
  assert.equal(controller.paletteTarget.hidden, true)
  assertVimForwarded(editor, event)
})

test("YAML front-matter popup closes and forwards one Escape to Vim", () => {
  globalThis.__vimHandleKeyCalls = []
  const editor = vimEditor({ value: "---\ntheme: \n---\n", selectionStart: 11, selectionEnd: 11 })
  const controller = new metadata.default()
  controller.editorController = editor
  controller.paletteTarget = stubPaletteTarget()
  controller.matches = ["title"]
  controller.selectedIndex = 0
  controller.query = { kind: "value", text: "", key: "theme" }
  controller.queryStart = 11
  const event = escapeEvent()

  controller.keydown(event)

  assert.equal(event.defaultPrevented, true)
  assert.equal(controller.paletteTarget.hidden, true)
  assertVimForwarded(editor, event)
})

function shorthandEditor(value, caret, { popup = false } = {}) {
  const editor = {
    value,
    selectionStart: caret,
    selectionEnd: caret,
    editingMode: "source",
    insertMode: true,
    vimEnabled: true,
    vim: { __cm: true },
    lineSeparator: "\n",
    element: popupElement(popup),
    normalizeLineEndings(value) { return value.replace(/\r\n?/g, "\n") },
    dom: { addEventListener() {}, removeEventListener() {} },
    form: null,
    replaceRange(insert, from, to = from) {
      this.value = this.value.slice(0, from) + insert + this.value.slice(to)
      this.selectionStart = this.selectionEnd = from + insert.length
    },
    setSelectionRange(from, to = from) { this.selectionStart = from; this.selectionEnd = to },
  }
  const doc = {
    get length() { return editor.value.length },
    lineAt(position) {
      const from = editor.value.lastIndexOf("\n", Math.max(0, position - 1)) + 1
      const nextLine = editor.value.indexOf("\n", position)
      const to = nextLine === -1 ? editor.value.length : nextLine
      return { from, to, text: editor.value.slice(from, to) }
    },
    sliceString(from, to, separator = "\n") { return editor.value.slice(from, to).replaceAll("\n", separator) },
  }
  editor.view = {
    state: { doc, tree: { resolveInner: () => ({ name: "Text", from: 0, parent: { name: "Paragraph", from: 0, parent: null } }) } },
  }
  return editor
}

test("Escape with a pending math chain and no popup cancels without entering Normal mode", () => {
  const editor = shorthandEditor("$x.vec.t$", 8)
  const controller = new shorthand.default()
  controller.editorController = editor
  const event = escapeEvent()

  controller.keydown(event)

  assert.equal(event.defaultPrevented, true)
  assert.equal(controller.cancelledChains.length, 1)
})

test("Escape with a pending math chain and an open popup cancels and lets one Escape reach Normal mode", () => {
  const editor = shorthandEditor("$x.vec.t$", 8, { popup: true })
  const controller = new shorthand.default()
  controller.editorController = editor
  const event = escapeEvent()

  controller.keydown(event)

  assert.equal(event.defaultPrevented, false)
  assert.equal(controller.cancelledChains.length, 1)
})

test("Escape already forwarded by a popup still drops the pending math chain", () => {
  const editor = shorthandEditor("$x.vec.t$", 8)
  const controller = new shorthand.default()
  controller.editorController = editor
  const event = escapeEvent({ elefEscapeForwarded: true })

  controller.keydown(event)

  assert.equal(event.defaultPrevented, false)
  assert.equal(controller.cancelledChains.length, 1)
})
