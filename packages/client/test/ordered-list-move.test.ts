import { test } from "node:test"
import assert from "node:assert/strict"
import { history, isolateHistory, redo, undo, undoDepth } from "@codemirror/commands"
import { markdown } from "@codemirror/lang-markdown"
import { Language, syntaxTree } from "@codemirror/language"
import { Compartment, EditorSelection, EditorState } from "@codemirror/state"
import type { Transaction } from "@codemirror/state"
import { renderMarkdownBlock } from "@elef/renderer/projection"
import { EditorEngine, elefMetadata } from "../src/features/editor/engine.js"
import {
  hasOrderedListItemContext,
  hasOrderedListItemContextAt,
  hasOrderedListItemContextInRange,
  moveOrderedListItems,
  orderedListMoveHistoryEffect,
  orderedListMoveHistoryEffects,
  runOrderedListMove
} from "../src/features/editor/ordered_list_move.js"
import { elefMath } from "../src/features/editor/source_highlighting.js"

const markdownSupport = markdown({ extensions: [elefMetadata, elefMath] })

function editor(doc: string, anchor: number, head = anchor) {
  return EditorState.create({ doc, selection: { anchor, head }, extensions: [markdownSupport, history(), orderedListMoveHistoryEffects] })
}

function engineConfiguredEditor(doc: string, anchor: number): { engine: EditorEngine; state: EditorState } {
  const engine = new EditorEngine({ querySelector: () => null, dispatchEvent() {} } as unknown as HTMLElement)
  Object.assign(engine, {
    panelCompartment: new Compartment(),
    vimCompartment: new Compartment(),
    lineNumbersCompartment: new Compartment(),
    vimEnabled: false,
    lineNumberMode: "off",
    reportLivePreviewState() {},
    mapPendingMediaRanges() {},
    syncInput() {},
    refreshFrontmatterRange() {},
    syncFrontmatterVisibility() {},
    dispatchFieldEvent() {},
    updateMode() {},
    syncMetadataToggle() {},
    editingMode: "source",
    lineSeparator: "\n",
  })
  engine.documentExtensions = engine.createDocumentExtensions()
  const state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(anchor),
    extensions: engine.documentExtensions,
  })
  return { engine, state }
}

function recordEngineTransaction(engine: EditorEngine, transaction: Transaction): void {
  engine.handleUpdate({
    state: transaction.state,
    transactions: [transaction],
    changes: transaction.changes,
    docChanged: transaction.docChanged,
    selectionSet: transaction.selection !== undefined,
    viewportChanged: false,
  } as never)
}

function partiallyParsedEditor(doc: string, anchor: number, parsedLength: number) {
  const completeState = editor(doc, anchor)
  const completeTree = syntaxTree(completeState)
  const treeConstructor = completeTree.constructor as unknown as new (
    type: typeof completeTree.type,
    children: unknown[],
    positions: number[],
    length: number
  ) => typeof completeTree
  const paragraph = new treeConstructor(completeTree.resolve(anchor, 1).type, [], [], parsedLength)
  const partialTree = new treeConstructor(completeTree.type, [paragraph], [0], parsedLength)
  const parser = {
    startParse: () => ({
      parsedPos: parsedLength,
      stoppedAt: null,
      stopAt() {},
      advance: () => partialTree
    }),
    parse: () => partialTree
  } as unknown as ConstructorParameters<typeof Language>[1]
  const partialLanguage = new Language(markdownSupport.language.data, parser)
  return EditorState.create({ doc, selection: EditorSelection.cursor(anchor), extensions: [partialLanguage.extension] })
}

test("moving an ordered item changes its source marker and keeps the caret and undo", () => {
  const original = editor("1. Alpha\n2. Bravo\n3. Charlie", 14)
  const move = moveOrderedListItems(original, 1)
  assert.ok(move)
  let state = move.state
  assert.equal(state.doc.toString(), "1. Alpha\n2. Charlie\n3. Bravo")
  assert.equal(state.selection.main.head, state.doc.toString().indexOf("Bravo") + 2)
  assert.equal(undo({ state, dispatch(tr) { state = tr.state } }), true)
  assert.equal(state.doc.toString(), original.doc.toString())
  assert.equal(state.selection.main.head, 14)
})

test("the shared editor tracks ordered-list history across Source and Visual undo and redo", () => {
  const original = "1. Alpha\n2. Bravo\n3. Charlie\n4. Delta"
  const configured = engineConfiguredEditor(original, original.indexOf("Alpha"))
  let state = configured.state
  const { engine } = configured
  engine.editingMode = "visual"

  const apply = (transaction: Transaction) => {
    state = transaction.state
    recordEngineTransaction(engine, transaction)
  }

  for (let index = 0; index < 3; index++) {
    const transaction = moveOrderedListItems(state, 1)
    assert.ok(transaction)
    assert.ok(transaction.effects.some(effect => effect.is(orderedListMoveHistoryEffect) && effect.value))
    apply(transaction)
  }
  assert.equal(engine.orderedListMoveHistoryVersion, 3)

  engine.editingMode = "source"
  const typed = state.update({
    changes: { from: state.doc.length, insert: "!" },
    userEvent: "input.type",
  })
  state = typed.state
  recordEngineTransaction(engine, typed)
  assert.equal(engine.orderedListMoveHistoryVersion, 3)

  const dispatchHistory = (command: typeof undo | typeof redo, expectedMarker: boolean | null = command === redo) => {
    let transaction: Transaction | undefined
    assert.equal(command({ state, dispatch(value) { transaction = value; state = value.state } }), true)
    assert.ok(transaction)
    const marker = transaction.effects.find(effect => effect.is(orderedListMoveHistoryEffect))
    if (expectedMarker === null) assert.equal(marker, undefined)
    else assert.equal(marker?.value, expectedMarker)
    apply(transaction)
  }

  dispatchHistory(undo, null)
  assert.equal(engine.orderedListMoveHistoryVersion, 3)
  dispatchHistory(undo)
  assert.equal(engine.orderedListMoveHistoryVersion, 4)
  engine.editingMode = "visual"
  dispatchHistory(undo)
  assert.equal(engine.orderedListMoveHistoryVersion, 5)
  dispatchHistory(undo)
  assert.equal(state.doc.toString(), original)
  assert.equal(engine.orderedListMoveHistoryVersion, 6)

  dispatchHistory(redo)
  assert.equal(engine.orderedListMoveHistoryVersion, 7)
  dispatchHistory(redo)
  assert.equal(engine.orderedListMoveHistoryVersion, 8)
  dispatchHistory(redo)
  assert.equal(engine.orderedListMoveHistoryVersion, 9)
  assert.equal(state.doc.toString(), "1. Bravo\n2. Charlie\n3. Delta\n4. Alpha")
})

test("ordered-list history markers expire with CodeMirror's bounded undo history", () => {
  const original = "1. Alpha\n2. Bravo"
  const configured = engineConfiguredEditor(original, 3)
  let state = configured.state
  const { engine } = configured
  const move = moveOrderedListItems(state, 1)
  assert.ok(move)
  state = move.state
  recordEngineTransaction(engine, move)
  assert.equal(engine.orderedListMoveHistoryVersion, 1)

  for (let index = 0; index < 125; index++) {
    const transaction = state.update({
      changes: { from: state.doc.length, insert: "x" },
      userEvent: "input.paste",
      annotations: isolateHistory.of("full"),
    })
    state = transaction.state
    recordEngineTransaction(engine, transaction)
  }

  while (undoDepth(state) > 0) {
    let transaction: Transaction | undefined
    assert.equal(undo({ state, dispatch(value) { transaction = value; state = value.state } }), true)
    assert.ok(transaction)
    recordEngineTransaction(engine, transaction)
  }

  assert.ok(state.doc.toString().startsWith("1. Bravo\n2. Alpha"))
  assert.notEqual(state.doc.toString(), "1. Bravo\n2. Alpha")
  assert.equal(engine.orderedListMoveHistoryVersion, 1)
})

test("moving an ordered item does not remap offsets inside unchanged later item bodies", () => {
  const doc = "1. Alpha\n2. Bravo\n3. Charlie"
  const state = editor(doc, doc.indexOf("Alpha"))
  const move = moveOrderedListItems(state, 1)
  assert.ok(move)
  const offset = doc.indexOf("Charlie") + 3
  assert.equal(move.changes.mapPos(offset), move.newDoc.toString().indexOf("Charlie") + 3)
})

test("typing immediately after a list move undoes separately from the move", () => {
  const original = editor("1. Alpha\n2. Bravo", 3)
  const move = moveOrderedListItems(original, 1)
  assert.ok(move)
  let state = move.state
  const head = state.selection.main.head
  state = state.update({
    changes: { from: head, insert: "!" },
    selection: { anchor: head + 1 },
    userEvent: "input.type"
  }).state

  assert.equal(undo({ state, dispatch(tr) { state = tr.state } }), true)
  assert.equal(state.doc.toString(), "1. Bravo\n2. Alpha")
  assert.equal(undo({ state, dispatch(tr) { state = tr.state } }), true)
  assert.equal(state.doc.toString(), original.doc.toString())
})

test("moving up keeps a custom starting marker and the delimiter", () => {
  const state = editor("9) Alpha\n10) Bravo\n11) Charlie", 14)
  assert.equal(moveOrderedListItems(state, -1)?.newDoc.toString(), "9) Bravo\n10) Alpha\n11) Charlie")
})

test("a caret at the start of an item stays before its renumbered destination marker", () => {
  const doc = "9. Alpha\n100. Bravo\n101. Charlie"
  const move = moveOrderedListItems(editor(doc, 0), 1)
  assert.equal(move?.newDoc.toString(), "9. Bravo\n10. Alpha\n11. Charlie")
  assert.equal(move?.newSelection.main.head, "9. Bravo\n".length)
})

test("a backwards selection of sibling items moves together", () => {
  const state = editor("1. Alpha\n2. Bravo\n3. Charlie\n4. Delta", 22, 12)
  const move = moveOrderedListItems(state, -1)
  assert.ok(move)
  assert.equal(move.newDoc.toString(), "1. Bravo\n2. Charlie\n3. Alpha\n4. Delta")
  assert.deepEqual([move.newSelection.main.anchor, move.newSelection.main.head], [13, 3])
})

test("a selection crossing ordered-list parents consumes the move", () => {
  const doc = "1. Alpha\n   1. Child\n2. Bravo\n   Details"
  const state = editor(doc, 3, 18)
  const move = moveOrderedListItems(state, 1)
  assert.ok(move)
  assert.equal(move.docChanged, false)

  let changed = true
  assert.equal(runOrderedListMove({ state, dispatch(transaction) { changed = transaction.docChanged } }, 1), true)
  assert.equal(changed, false)
})

test("a selection crossing from an ordered item into its fenced code consumes the move", () => {
  const doc = "1. Alpha\n   ```\n   code\n   ```\n2. Bravo"
  const state = editor(doc, doc.indexOf("Alpha"), doc.indexOf("code") + 2)
  const move = moveOrderedListItems(state, 1)
  assert.ok(move)
  assert.equal(move.docChanged, false)

  let changed = true
  assert.equal(runOrderedListMove({ state, dispatch(transaction) { changed = transaction.docChanged } }, 1), true)
  assert.equal(changed, false)
})

test("a selection spanning an ordered list is detected even when both endpoints are outside it", () => {
  const doc = "Before\n1. Alpha\n2. Bravo\nAfter"
  const state = editor(doc, doc.indexOf("Before") + 2, doc.indexOf("After") + 2)
  assert.equal(hasOrderedListItemContext(state), true)
  assert.equal(hasOrderedListItemContextInRange(state, state.selection.main.from, state.selection.main.to), true)
  const move = moveOrderedListItems(state, 1)
  assert.ok(move)
  assert.equal(move.docChanged, false)
})

test("multiple cursors consume the move if any range touches an ordered list", () => {
  const doc = "1. Alpha\n   Details\n2. Bravo\n\nOutside"
  const state = EditorState.create({
    doc,
    selection: EditorSelection.create([
      EditorSelection.cursor(doc.indexOf("Alpha") + 2),
      EditorSelection.cursor(doc.indexOf("Outside") + 2)
    ]),
    extensions: [markdownSupport, history(), EditorState.allowMultipleSelections.of(true)]
  })
  assert.equal(hasOrderedListItemContext(state), true)
  const move = moveOrderedListItems(state, 1)
  assert.ok(move)
  assert.equal(move.docChanged, false)
  let changed = true
  assert.equal(runOrderedListMove({ state, dispatch(transaction) { changed = transaction.docChanged } }, 1), true)
  assert.equal(changed, false)

  const plain = EditorState.create({
    doc: "Alpha\nDetails\nOutside",
    selection: EditorSelection.create([EditorSelection.cursor(2), EditorSelection.cursor(9)]),
    extensions: [markdownSupport, history(), EditorState.allowMultipleSelections.of(true)]
  })
  assert.equal(hasOrderedListItemContext(plain), false)
  assert.equal(moveOrderedListItems(plain, 1), null)
})

test("a closing code fence inside an ordered item consumes the move", () => {
  const doc = "1. Alpha\n   ```\n   code\n   ```\n2. Bravo"
  const state = editor(doc, doc.lastIndexOf("```") + 2)
  let changed = true
  assert.equal(runOrderedListMove({ state, dispatch(transaction) { changed = transaction.docChanged } }, 1), true)
  assert.equal(changed, false)
})

test("a whitespace-only line inside list-contained fenced code consumes the move", () => {
  const doc = "1. Parent\n   ```\n   code\n   \t \n   more\n   ```\n2. Tail"
  const state = editor(doc, doc.indexOf("   \t ") + 2)
  let changed = true
  assert.equal(runOrderedListMove({ state, dispatch(transaction) { changed = transaction.docChanged } }, 1), true)
  assert.equal(changed, false)
})

test("moving an item carries its nested list and adjusts continuation indentation", () => {
  const doc = "9. First\n   1. Child\n\n10. Second\n    continued\n\n    More"
  const move = moveOrderedListItems(editor(doc, doc.indexOf("First")), 1)
  assert.equal(move?.newDoc.toString(), "9. Second\n   continued\n\n   More\n\n10. First\n    1. Child")
})

test("nested ordered items keep their own markers and the enclosing quote", () => {
  const doc = "> - 1. Alpha\n>   2. Bravo\n> - Tail"
  assert.equal(moveOrderedListItems(editor(doc, doc.indexOf("Bravo")), -1)?.newDoc.toString(),
    "> - 1. Bravo\n>   2. Alpha\n> - Tail")
})

test("the ordered-list context includes a caret on a blockquote marker", () => {
  const doc = "> 1. Alpha\n> 2. Bravo"
  assert.equal(hasOrderedListItemContext(editor(doc, 0)), true)
  const nestedDoc = "> 1. Parent\n>    - Child"
  assert.equal(hasOrderedListItemContext(editor(nestedDoc, nestedDoc.indexOf(">    -"))), true)
})

test("the ordered-list context includes the end of the final item", () => {
  const doc = "Intro\n\n1. Alpha\n2. Bravo"
  const state = editor(doc, doc.length)
  assert.equal(hasOrderedListItemContext(state), true)
  assert.equal(hasOrderedListItemContextAt(state, doc.length), true)
  const move = moveOrderedListItems(state, 1)
  assert.ok(move)
  assert.equal(move.docChanged, false)
})

test("an ordered item nested in an unordered list remains movable", () => {
  const doc = "> - 1. Alpha\n>   2. Bravo\n> - Tail"
  const expected = "> - 1. Bravo\n>   2. Alpha\n> - Tail"
  assert.equal(moveOrderedListItems(editor(doc, doc.indexOf("Alpha")), 1)?.newDoc.toString(), expected)
  assert.equal(moveOrderedListItems(editor(doc, doc.indexOf("> -")), 1)?.newDoc.toString(), expected)
})

test("moving an item renumbers repeated markers and does not cross into a separate list", () => {
  const doc = "1. Alpha\n1. Bravo\n\n1) Charlie"
  assert.equal(moveOrderedListItems(editor(doc, 4), 1)?.newDoc.toString(), "1. Bravo\n2. Alpha\n\n1) Charlie")
  assert.equal(moveOrderedListItems(editor(doc, 12), 1)?.docChanged, false)
})

test("moving an item normalizes skipped markers from the list's starting number", () => {
  const doc = "9. Alpha\n100. Bravo\n101. Charlie"
  assert.equal(moveOrderedListItems(editor(doc, doc.indexOf("Alpha")), 1)?.newDoc.toString(),
    "9. Bravo\n10. Alpha\n11. Charlie")
})

test("moving an item preserves a valid zero list start", () => {
  const doc = "0. Alpha\n1. Bravo\n2. Charlie"
  const moved = moveOrderedListItems(editor(doc, doc.indexOf("Alpha")), 1)?.newDoc.toString()
  assert.equal(moved, "0. Bravo\n1. Alpha\n2. Charlie")
  assert.match(renderMarkdownBlock(moved ?? ""), /<ol start="0">/)
})

test("a blank separator inside an ordered list consumes the shortcut", () => {
  const doc = "1. Alpha\n\n       code\n2. Bravo"
  const state = editor(doc, doc.indexOf("\n") + 1)
  assert.equal(hasOrderedListItemContext(state), true)
  const move = moveOrderedListItems(state, 1)
  assert.ok(move)
  assert.equal(move.docChanged, false)
})

test("a blank separator between nested and outer ordered items stays with the outer list", () => {
  const doc = "1. Parent\n   1. Nested\n\n2. Next"
  const state = editor(doc, doc.indexOf("\n\n") + 1)
  assert.equal(hasOrderedListItemContext(state), true)
  const move = moveOrderedListItems(state, 1)
  assert.ok(move)
  assert.equal(move.docChanged, false)
})

test("blank lines outside ordered lists keep the native line-move behavior", () => {
  const doc = "Before\n\nAfter"
  assert.equal(moveOrderedListItems(editor(doc, doc.indexOf("\n") + 1), 1), null)
})

test("code, unordered lists, and paragraphs keep their ordinary line-move behavior", () => {
  assert.equal(moveOrderedListItems(editor("```\n1. Alpha\n2. Bravo\n```", 8), 1), null)
  assert.equal(moveOrderedListItems(editor("- Alpha\n- Bravo", 5), 1), null)
  assert.equal(moveOrderedListItems(editor("Alpha\nBravo", 3), 1), null)
})

test("moving an empty item to the start keeps the list separate from the preceding paragraph", () => {
  const doc = "Intro\n1. Alpha\n2."
  assert.equal(moveOrderedListItems(editor(doc, 10), 1)?.newDoc.toString(), "Intro\n\n1.\n2. Alpha")
})

test("the blank line for an empty first item uses the original line separator", () => {
  const state = EditorState.create({
    doc: "Intro\r\n1. Alpha\r\n2.",
    selection: { anchor: 10 },
    extensions: [markdownSupport, EditorState.lineSeparator.of("\r\n")]
  })
  const move = moveOrderedListItems(state, 1)
  assert.equal(move?.state.sliceDoc(), "Intro\r\n\r\n1.\r\n2. Alpha")
  assert.equal(move?.newDoc.lines, 4)
})

test("moving the last item keeps a following link reference definition outside the list", () => {
  const doc = "1. Alpha\n2. # Bravo\n[foo]: /url\n\n[foo]"
  const moved = moveOrderedListItems(editor(doc, doc.indexOf("Alpha")), 1)?.newDoc.toString()
  assert.ok(moved)
  assert.match(moved, /2\. Alpha\n\n\[foo\]: \/url/)
  assert.match(renderMarkdownBlock(moved), /<a[^>]+href="\/url"/)
})

test("literal fenced code whitespace survives a change in marker width", () => {
  const doc = "9. First\n\n   ```\n    \n   \ttext\n   \t\tmore\n   ```\n10. Second"
  const move = moveOrderedListItems(editor(doc, 3), 1)
  assert.ok(move)
  const moved = move.newDoc.toString()
  assert.equal(moved, "9. Second\n10. First\n\n    ```\n     \n    \ttext\n    \t\tmore\n    ```")
  const code = (source: string) => renderMarkdownBlock(source).match(/<code[^>]*>([\s\S]*?)<\/code>/)?.[1]
  assert.ok(code(doc)?.includes("\t\tmore"))
  assert.equal(code(moved), code(doc))
})

test("an unclosed fence keeps its trailing whitespace-only code line when moved", () => {
  const doc = "1. First\n   ```\n   code\n   \t\n2. Second\n3. Third"
  const move = moveOrderedListItems(editor(doc, doc.indexOf("First")), 1)
  assert.ok(move)
  const moved = move.newDoc.toString()
  assert.equal(moved, "1. Second\n2. First\n   ```\n   code\n   \t\n3. Third")
  const code = (source: string) => renderMarkdownBlock(source).match(/<code[^>]*>([\s\S]*?)<\/code>/)?.[1]
  assert.ok(code(doc)?.includes("code"))
  assert.equal(code(moved), code(doc))
})

test("a caret in nested indentation moves the nested item", () => {
  const doc = "1. Parent\n    1. Alpha\n    2. Bravo\n2. Tail"
  assert.equal(moveOrderedListItems(editor(doc, doc.indexOf("\n") + 1), 1)?.newDoc.toString(),
    "1. Parent\n    1. Bravo\n    2. Alpha\n2. Tail")
})

test("a caret in same-line nested ordered content moves the inner item", () => {
  const doc = "1. 1. Alpha\n   2. Bravo\n2. Tail"
  assert.equal(moveOrderedListItems(editor(doc, doc.indexOf("Alpha")), 1)?.newDoc.toString(),
    "1. 1. Bravo\n   2. Alpha\n2. Tail")
})

test("a caret on a nested unordered item does not move its ordered parent", () => {
  const doc = "1. Parent\n   - Alpha\n   - Bravo\n2. Tail"
  const move = moveOrderedListItems(editor(doc, doc.indexOf("- Alpha")), 1)
  assert.equal(hasOrderedListItemContext(editor(doc, doc.indexOf("- Alpha"))), true)
  assert.ok(move)
  assert.equal(move.docChanged, false)
  let changed = true
  assert.equal(runOrderedListMove({
    state: editor(doc, doc.indexOf("Alpha")),
    dispatch(transaction: Transaction) { changed = transaction.docChanged }
  }, 1), true)
  assert.equal(changed, false)
})

test("a same-line nested unordered item cannot fall through to the default line move", () => {
  const doc = "1. - Bullet\n2. Tail"
  const original = editor(doc, doc.indexOf("Bullet"))
  let dispatched = false
  const consumed = runOrderedListMove({
    state: original,
    dispatch(transaction: Transaction) { dispatched = transaction.docChanged },
  }, 1)
  assert.equal(consumed, true)
  assert.equal(dispatched, false)
})

test("a caret before fenced-code indentation does not move its ordered parent", () => {
  const doc = "1. Parent\n   ```\n   code\n   ```\n2. Tail"
  const state = editor(doc, doc.indexOf("   ```"))
  let changed = true
  assert.equal(runOrderedListMove({ state, dispatch(transaction) { changed = transaction.docChanged } }, 1), true)
  assert.equal(changed, false)
})

test("a quote separator stays in place after moving the last item", () => {
  const doc = "> 9. Alpha\n>\n>    Paragraph\n> 10. Bravo\n>\n>    Outside"
  assert.equal(moveOrderedListItems(editor(doc, 5), 1)?.newDoc.toString(),
    "> 9. Bravo\n> 10. Alpha\n>\n>     Paragraph\n>\n>    Outside")
})

test("moving an ambiguous lazy continuation leaves the list intact", () => {
  const doc = "> 9. Alpha\n>    - nested\n>   10. Bravo\n>      - paragraph"
  const move = moveOrderedListItems(editor(doc, 5), 1)
  assert.ok(move)
  assert.equal(move.docChanged, false)
})

test("an empty item separated from indented content by a blank line stays in place", () => {
  const doc = "1. Alpha\n2.\n\n   Outside"
  const move = moveOrderedListItems(editor(doc, 4), 1)
  assert.ok(move)
  assert.equal(move.docChanged, false)
})

test("moving past a list boundary cannot detach a continuation from its marker", () => {
  const atBottom = "1. Alpha\n2. Bravo\n   Details"
  const atTop = "1. Alpha\n   Details\n2. Bravo"
  assert.equal(moveOrderedListItems(editor(atBottom, atBottom.indexOf("Bravo")), 1)?.docChanged, false)
  assert.equal(moveOrderedListItems(editor(atTop, atTop.indexOf("Details")), -1)?.docChanged, false)
})

test("the destination padding keeps following blocks outside the list", () => {
  const doc = "1. Alpha\n2.   Bravo\n\n   - Outside"
  assert.equal(moveOrderedListItems(editor(doc, 4), 1)?.newDoc.toString(),
    "1. Bravo\n2.   Alpha\n\n   - Outside")
})

test("a shrinking final marker cannot absorb an indented following list", () => {
  const doc = "1. Alpha\n100. Bravo\n\n   - Outside"
  const move = moveOrderedListItems(editor(doc, doc.indexOf("Alpha")), 1)
  assert.ok(move)
  assert.equal(move.docChanged, false)
  assert.equal(move.newDoc.toString(), doc)
})

test("moving across an empty item preserves the following outside list", () => {
  const doc = "1.\n2.   Bravo\n\n   - Outside"
  const move = moveOrderedListItems(editor(doc, doc.indexOf("Bravo")), -1)
  assert.ok(move)
  assert.equal(move.docChanged, false)
  assert.equal(move.newDoc.toString(), doc)
})

test("ambiguous padding wider than four columns consumes the move", () => {
  const doc = "1.     Alpha\n       more\n2.   Bravo\n\n   - Outside"
  const move = moveOrderedListItems(editor(doc, doc.indexOf("Bravo")), -1)
  assert.ok(move)
  assert.equal(move.docChanged, false)
})

test("literal tabs in indented code survive a change in marker width", () => {
  const doc = "9. First\n\n       \ttext\n10. Second"
  const move = moveOrderedListItems(editor(doc, doc.indexOf("Second")), -1)
  assert.ok(move)
  const moved = move.newDoc.toString()
  assert.equal(moved, "9. Second\n10. First\n\n        \ttext")
  const code = (source: string) => renderMarkdownBlock(source).match(/<code[^>]*>([\s\S]*?)<\/code>/)?.[1]
  assert.ok(code(doc)?.includes("\ttext"))
  assert.equal(code(moved), code(doc))
})

test("tabs in indented-code structural indentation do not change the rendered payload", () => {
  const doc = "9. First\n\n   \t\ttext\n10. Second"
  const move = moveOrderedListItems(editor(doc, doc.indexOf("First")), 1)
  assert.ok(move)
  const code = (source: string) => renderMarkdownBlock(source).match(/<pre><code[^>]*>([\s\S]*?)<\/code><\/pre>/)?.[1]
  assert.equal(code(doc), " text\n")
  assert.equal(code(move.newDoc.toString()), code(doc))
})

test("nested indented code keeps its rendered payload when the outer marker width changes", () => {
  const doc = "9. First\n\n   - Child\n\n     \t\ttext\n10. Second"
  const move = moveOrderedListItems(editor(doc, doc.indexOf("First")), 1)
  assert.ok(move)
  const code = (source: string) => renderMarkdownBlock(source).match(/<pre><code[^>]*>([\s\S]*?)<\/code><\/pre>/)?.[1]
  assert.equal(code(move.newDoc.toString()), code(doc))
})

test("quoted fenced code keeps its rendered payload when the list marker width changes", () => {
  const doc = "9. First\n   >  ```\n   >\tfoo\n   >  ```\n10. Second"
  const move = moveOrderedListItems(editor(doc, doc.indexOf("First")), 1)
  assert.ok(move)
  assert.equal(move.docChanged, true)
  assert.equal(move.newDoc.toString(), "9. Second\n10. First\n    >  ```\n       >\tfoo\n    >  ```")
  const code = (source: string) => renderMarkdownBlock(source).match(/<pre><code[^>]*>([\s\S]*?)<\/code><\/pre>/)?.[1]
  assert.equal(code(doc), "  foo\n")
  assert.equal(code(move.newDoc.toString()), code(doc))

  const nestedFence = "9. First\n   >  ```\n   >\tfoo\n   > ```\n10. Second"
  const nestedMove = moveOrderedListItems(editor(nestedFence, nestedFence.indexOf("First")), 1)
  assert.ok(nestedMove)
  assert.equal(nestedMove.docChanged, true)
  assert.equal(code(nestedFence), "  foo\n")
  assert.equal(code(nestedMove.newDoc.toString()), code(nestedFence))

  const returned = moveOrderedListItems(nestedMove.state, -1)
  assert.ok(returned)
  assert.equal(returned.newDoc.toString(), "9. First\n   >  ```\n       >\tfoo\n   > ```\n10. Second")
  assert.equal(code(returned.newDoc.toString()), "  foo\n")
})

test("quote-only separator lines outside lists reach the normal line mover without recursion", () => {
  const doc = "> Before\n>\n>\n> After"
  assert.equal(moveOrderedListItems(editor(doc, doc.indexOf("\n") + 1), 1), null)
})

test("tabs contributing to fenced-code indentation do not change the rendered payload", () => {
  const doc = "9. First\n\n    ```\n   \ttext\n    ```\n10. Second"
  const move = moveOrderedListItems(editor(doc, doc.indexOf("First")), 1)
  assert.ok(move)
  const code = (source: string) => renderMarkdownBlock(source).match(/<pre><code[^>]*>([\s\S]*?)<\/code><\/pre>/)?.[1]
  assert.equal(code(doc), "text\n")
  assert.equal(code(move.newDoc.toString()), code(doc))
})

test("moving a list near the start of a large document uses the parsed list", () => {
  const trailing = "\n\n" + "Some paragraph content.\n\n".repeat(30000)
  const state = editor("1. Alpha\n2. Bravo" + trailing, 3)
  assert.equal(moveOrderedListItems(state, 1)?.newDoc.toString(), "1. Bravo\n2. Alpha" + trailing)
})

test("an available partial paragraph tree leaves safe line moves to the default keymap", () => {
  const doc = "Current paragraph\nNeighbor paragraph\n\n" + "Unparsed paragraph.\n\n".repeat(300)
  const anchor = doc.indexOf("Current") + 2
  const neighborEnd = doc.indexOf("\n", doc.indexOf("Neighbor")) + 1
  const confirmed = partiallyParsedEditor(doc, anchor, neighborEnd)
  assert.ok(syntaxTree(confirmed).length < doc.length)
  assert.equal(moveOrderedListItems(confirmed, 1), null)

  const uncertain = partiallyParsedEditor(doc, anchor, doc.indexOf("\n"))
  const consumed = moveOrderedListItems(uncertain, 1)
  assert.ok(consumed)
  assert.equal(consumed.docChanged, false)
})

test("reordering preserves a standalone paragraph after a list item heading", () => {
  const doc = "1. Alpha\n2. # Bravo\nOutside"
  assert.equal(moveOrderedListItems(editor(doc, 4), 1)?.newDoc.toString(),
    "1. # Bravo\n2. Alpha\n\nOutside")
})

test("a following setext heading stays outside the reordered list", () => {
  const doc = "1. Alpha\n2. # Bravo\nOutside\n---"
  assert.equal(moveOrderedListItems(editor(doc, doc.indexOf("Alpha")), 1)?.newDoc.toString(),
    "1. # Bravo\n2. Alpha\n\nOutside\n---")
})

test("a following HTML block stays outside the reordered list", () => {
  const doc = "1. Alpha\n2. # Bravo\n<custom>\nOutside\n</custom>"
  const move = moveOrderedListItems(editor(doc, doc.indexOf("Alpha")), 1)
  assert.ok(move)
  assert.match(move.newDoc.toString(), /\n\n<custom>/)
  const rendered = renderMarkdownBlock(move.newDoc.toString())
  const listEnd = rendered.indexOf("</ol>")
  assert.ok(listEnd >= 0)
  assert.ok(rendered.indexOf("Outside") > listEnd)
})

test("trailing spaces on an empty marker do not count as structural padding", () => {
  const doc = "1.  \n   - child\n10. Bravo"
  assert.equal(moveOrderedListItems(editor(doc, doc.indexOf("Bravo")), -1)?.newDoc.toString(),
    "1.  Bravo\n2.  \n   - child")
})

test("continuation indentation keeps its relative width across tab stops", () => {
  const doc = "9. # Alpha\n   \tparagraph\n10. Bravo"
  assert.equal(moveOrderedListItems(editor(doc, doc.indexOf("Bravo")), -1)?.newDoc.toString(),
    "9. Bravo\n10. # Alpha\n     paragraph")
})

test("a quoted separator uses the ordinary line move", () => {
  const doc = "> 1. Alpha\n> 2. Bravo\n>\n> # Heading"
  assert.equal(moveOrderedListItems(editor(doc, doc.indexOf("\n>\n") + 2), 1), null)
})

test("item moves carry Elef math and metadata blocks with the item", () => {
  const first = "First\n\n   $$\n   x + y\n   $$\n\n   ::: note"
  const doc = `1. ${first}\n2. Second`
  assert.equal(moveOrderedListItems(editor(doc, 4), 1)?.newDoc.toString(), `1. Second\n2. ${first}`)
})

test("an unfinished Markdown parse cannot fall through to a raw line move", ({ mock }) => {
  let time = Date.now()
  mock.method(Date, "now", () => (time += 100))
  const prefix = "A paragraph.\n\n".repeat(5000)
  const doc = prefix + "1. Alpha\n   continuation\n2. Bravo"
  const caret = doc.indexOf("continuation")
  const state = editor(doc, caret)
  assert.ok(syntaxTree(state).length < caret)
  assert.equal(hasOrderedListItemContext(state), true)
  assert.equal(moveOrderedListItems(state, 1)?.docChanged, false)
})

test("a truncated ordered list with continuations cannot move either way", ({ mock }) => {
  let time = Date.now()
  mock.method(Date, "now", () => (time += 100))
  const continuations = "\n\n   continuation paragraph".repeat(300)
  const doc = `1. A\n2. B${continuations}`
  const first = editor(doc, doc.indexOf("A"))
  const second = editor(doc, doc.indexOf("B"))
  assert.ok(syntaxTree(first).length < doc.length)
  assert.ok(syntaxTree(second).length < doc.length)
  assert.equal(moveOrderedListItems(first, 1)?.docChanged, false)
  assert.equal(moveOrderedListItems(second, -1)?.docChanged, false)
})
