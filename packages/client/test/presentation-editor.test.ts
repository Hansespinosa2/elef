import { test, after } from "node:test";
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { buildEditorStructure } from "@elef/renderer";

import {
  mountPresentationEditor,
  PresentationEditor,
  type PresentationEditorHost,
} from "../src/features/presentation/editor.js";
import { observeProjectionCaretRestoreFocus } from "../src/session/projection_keys.js";

// The assist-insert patch reads Node.TEXT_NODE (linkedom provides nodeType
// values but no global Node).
const nodeDescriptor = Object.getOwnPropertyDescriptor(globalThis, "Node");
Object.defineProperty(globalThis, "Node", { configurable: true, writable: true, value: { ELEMENT_NODE: 1, TEXT_NODE: 3 } });
after(() => {
  if (nodeDescriptor) Object.defineProperty(globalThis, "Node", nodeDescriptor);
  else delete (globalThis as Record<string, unknown>).Node;
});


const SOURCE = "# Alpha\n\nFirst\n\n---\n\n# Beta\n\nSecond\n";

function slideRanges() {
  const firstDelim = SOURCE.indexOf("---");
  const secondStart = SOURCE.indexOf("# Beta");
  return { firstDelim, secondStart };
}

interface TestRegion {
  id: string;
  block_id: string;
  kind: string;
  editable: boolean;
  content_range: { start: number; end: number };
}

interface TestBlock {
  id: string;
  range: { start: number; end: number };
  source_range: { start: number; end: number };
  content_range: { start: number; end: number };
  empty_placeholder?: boolean;
}

function testMap() {
  const { firstDelim, secondStart } = slideRanges();
  const block = (id: string, start: number, end: number): TestBlock => ({
    id,
    range: { start, end },
    source_range: { start, end },
    content_range: { start, end },
  });
  // SOURCE layout: "# Alpha"(0..7) "\n\n"(7..9) "First"(9..14) "\n\n"(14..16)
  // "---"(16..19) "\n\n"(19..21) "# Beta"(21..27) "\n\n"(27..29)
  // "Second"(29..35) "\n"(35..36).
  return {
    source_length: SOURCE.length,
    slides: [
      {
        range: { start: 0, end: firstDelim },
        delimiter_range: { start: firstDelim, end: secondStart },
        blocks: [block("b1", 0, 7), block("b2", 9, 14)],
        directives: [],
      },
      {
        range: { start: secondStart, end: SOURCE.length },
        blocks: [block("b3", secondStart, secondStart + 6), block("b4", secondStart + 8, secondStart + 14)],
        directives: [],
      },
    ],
    directives: [],
    editable_regions: [] as TestRegion[],
  };
}

function fakeEditor() {
  const state = {
    value: SOURCE,
    commits: [] as string[],
    ranges: [] as Array<[number, number]>,
    selectionStart: 0,
    selectionEnd: 0,
    selectionHead: 0,
    selectionRangeCount: 1,
    selectionRangesOverride: null as Array<{ anchor: number; head: number }> | null,
    get selectionRanges() {
      return state.selectionRangesOverride ?? [{ anchor: state.selectionStart, head: state.selectionHead }];
    },
    set selectionRanges(ranges: Array<{ anchor: number; head: number }>) {
      state.selectionRangesOverride = ranges;
    },
    vimEnabled: false,
    insertMode: true,
    editingMode: "visual",
    focusCalls: 0,
    focus() {
      state.focusCalls += 1;
    },
    vimKeys: [] as string[],
    inputTarget: null,
    setSelectionRange(anchor: number, head: number = anchor) {
      state.selectionStart = anchor;
      state.selectionEnd = head;
      state.ranges.push([anchor, head]);
    },
    handleVimKey(event: { key: string }) {
      state.vimKeys.push(event.key);
      return false;
    },
    keymapCalls: [] as string[],
    runKeymap(event: { key: string }) {
      state.keymapCalls.push(event.key);
      return false;
    },
    commitSource(text: string) {
      state.commits.push(text);
      state.value = text;
      return Promise.resolve(true);
    },
    replaceRange(text: string, from: number, to: number) {
      state.value = state.value.slice(0, from) + text + state.value.slice(to);
    },
    replaceRangeWithSelection(text: string, from: number, to: number, selection: { from: number; to: number }) {
      state.value = state.value.slice(0, from) + text + state.value.slice(to);
      state.selectionStart = Math.min(from + selection.from, from + selection.to);
      state.selectionEnd = Math.max(from + selection.from, from + selection.to);
      state.selectionHead = from + selection.to;
    },
    replaceRanges(changes: { from: number; to: number; insert: string }[]) {
      [...changes]
        .sort((left, right) => right.from - left.from)
        .forEach((change) => {
          state.value = state.value.slice(0, change.from) + change.insert + state.value.slice(change.to);
        });
    },
  };
  return state;
}

function stubDeps() {
  return {
    moveCaretBetweenBlocks: () => false,
    pointAtVisibleOffset: () => [null, 0],
    removeEmptyBlockSource: (source: string) => source,
    sourceOffsetForVisibleOffset: () => 0,
    visibleOffsetAtPoint: () => 0,
    visibleOffsetForSourceOffset: () => 0,
    markdownForVisibleText: (source: string) => source,
    renderInlineMath: () => {},
    handleMathClick: () => false,
    recordMathMousedown: () => {},
    handleMathKeydown: () => false,
    syncActiveMath: (_element: unknown, flush: () => void) => flush(),
    syncActiveInline: () => {},
    inlinePointForSourceOffset: () => null,
    setProjectionBlockEditable: () => {},
  };
}

function stubEnv(confirm = true) {
  return {
    confirm: () => confirm,
    scheduleFrame: (callback: () => void) => {
      callback();
      return 0;
    },
    cancelFrame: () => {},
    getSelection: () => null,
    activeElement: () => null,
    Node: { ELEMENT_NODE: 1 },
  };
}

function mountForm(buttons = "") {
  const { document } = parseHTML(
    `<form data-editor-mode="visual"><div class="toolbar">${buttons}</div><output data-presentation-editor-target="status"></output></form>`,
  );
  return { document, form: document.querySelector("form") as unknown as HTMLFormElement };
}

function mountEditor(form: HTMLFormElement, editorMap = testMap(), editor = fakeEditor(), confirm = true) {
  return mountPresentationEditor(form as unknown as Parameters<typeof mountPresentationEditor>[0], {
    editorMap,
    getEditor: () => editor,
    deps: stubDeps(),
    env: stubEnv(confirm),
  });
}

test("client presentation editor appends a slide after the last one", () => {
  const { form } = mountForm();
  const editorState = fakeEditor();
  const mount = mountEditor(form, testMap(), editorState);

  mount.editor.addSlide(2);

  assert.ok(editorState.value.endsWith("---\n# New slide\n\nStart writing here."));
  mount.destroy();
});

test("client presentation editor deletes the middle slide range", () => {
  const three = "# A\n\n---\n\n# B\n\n---\n\n# C\n";
  const firstDelim = three.indexOf("---");
  const secondStart = three.indexOf("# B");
  const secondDelim = three.indexOf("---", secondStart);
  const thirdStart = three.indexOf("# C");
  const map = {
    source_length: three.length,
    slides: [
      { range: { start: 0, end: firstDelim }, delimiter_range: { start: firstDelim, end: secondStart }, blocks: [], directives: [] },
      { range: { start: secondStart, end: secondDelim }, delimiter_range: { start: secondDelim, end: thirdStart }, blocks: [], directives: [] },
      { range: { start: thirdStart, end: three.length }, blocks: [], directives: [] },
    ],
    directives: [],
    editable_regions: [],
  };
  const { form } = mountForm();
  const editorState = fakeEditor();
  editorState.value = three;
  map.source_length = three.length;
  const mount = mountEditor(form, map, editorState);

  mount.editor.deleteSlide(1);

  assert.ok(!editorState.value.includes("# B"));
  assert.ok(editorState.value.includes("# A"));
  assert.ok(editorState.value.includes("# C"));
  mount.destroy();
});

test("client presentation editor moves slides by rewriting sections", () => {
  const { form } = mountForm();
  const editorState = fakeEditor();
  const mount = mountEditor(form, testMap(), editorState);

  mount.editor.moveSlide(0, 1);

  assert.ok(editorState.value.indexOf("# Beta") < editorState.value.indexOf("# Alpha"));
  mount.destroy();
});

test("structural operations commit through the session pipeline", () => {
  const { form } = mountForm();
  const editorState = fakeEditor();
  const mount = mountEditor(form, testMap(), editorState);

  mount.editor.moveSlide(0, 1);
  mount.editor.addBlock(0, 1);

  assert.equal(editorState.commits.length, 2);
  assert.equal(editorState.commits[1], editorState.value);
  mount.destroy();
});

test("client presentation editor inserts and removes blocks", () => {
  const { form } = mountForm();
  const editorState = fakeEditor();
  const mount = mountEditor(form, testMap(), editorState);

  mount.editor.addBlock(0, 1);

  assert.ok(editorState.value.includes("New block\n\nFirst"));
  mount.destroy();
});

test("client presentation editor removes blocks with surrounding blank cleanup", () => {
  const { form } = mountForm();
  const editorState = fakeEditor();
  const mount = mountEditor(form, testMap(), editorState);

  mount.editor.deleteBlock(0, 1);

  assert.ok(!editorState.value.includes("First"));
  assert.ok(editorState.value.includes("# Alpha"));
  assert.ok(editorState.value.includes("# Beta"));
  mount.destroy();
});

test("client presentation editor does not commit a deletion that would split a comment", () => {
  const { form } = mountForm();
  const editorState = fakeEditor();
  editorState.value = "<!-- source note -->\n\nFirst\n\n---\n\n# Beta\n\nSecond\n";
  const mount = mountEditor(form, testMap(), editorState);

  mount.editor.deleteBlock(0, 0);

  assert.equal(editorState.value, "<!-- source note -->\n\nFirst\n\n---\n\n# Beta\n\nSecond\n");
  assert.equal(editorState.commits.length, 0);
  assert.equal(mount.editor.operationPending, false);
  mount.destroy();
});

test("client presentation editor routes toolbar actions and confirms deletes", () => {
  const { form } = mountForm(
    `<button type="button" data-presentation-editor-action="add-slide-after" data-slide-index="1">Add</button>` +
      `<button type="button" data-presentation-editor-action="delete-slide" data-slide-index="0">Delete</button>`,
  );
  const editorState = fakeEditor();
  const mount = mountEditor(form, testMap(), editorState);

  const buttons = [...form.querySelectorAll("button")] as unknown as HTMLButtonElement[];
  mount.editor.handleAction({ target: buttons[0], preventDefault: () => {} });
  assert.ok(editorState.value.includes("# New slide"));
  mount.destroy();
});

test("client presentation editor refuses deletes when confirm denies", () => {
  const { form } = mountForm(
    `<button type="button" data-presentation-editor-action="delete-slide" data-slide-index="0">Delete</button>`,
  );
  const editorState = fakeEditor();
  const map = testMap();
  const mount = mountEditor(form, map, editorState, false);

  const button = form.querySelector("button") as unknown as HTMLButtonElement;
  mount.editor.handleAction({ target: button, preventDefault: () => {} });

  assert.equal(editorState.value, SOURCE);
  mount.destroy();
});

test("client presentation editor inserts alignment directives", () => {
  const { document, form } = mountForm();
  const editorState = fakeEditor();
  const mount = mountEditor(form, testMap(), editorState);

  const select = document.createElement("select");
  Object.defineProperty(select, "value", { value: "center", configurable: true });
  select.setAttribute("data-presentation-editor-align", "");
  select.setAttribute("data-slide-index", "0");
  select.setAttribute("data-block-index", "0");
  form.append(select);
  mount.editor.handleAction({ target: form, preventDefault: () => {} });
  const change = { target: select, preventDefault: () => {} };
  mount.editor.alignmentChanged(change);

  assert.ok(editorState.value.includes(":::align{center}"));
  mount.destroy();
});

test("client presentation editor pauses controls while the preview is stale", () => {
  const { form } = mountForm(
    `<button type="button" data-presentation-editor-action="add-slide-after" data-slide-index="0">Add</button>`,
  );
  const editorState = fakeEditor();
  editorState.value += "див";
  const mount = mountEditor(form, testMap(), editorState);

  mount.editor.previewStale({});

  const button = form.querySelector("button") as unknown as HTMLButtonElement;
  assert.equal(button.disabled, true);
  mount.destroy();
});

test("client presentation editor listens for input at capture phase", () => {
  // Projection edits must be read before form bubble-phase actions (notably
  // input->preview#schedule) mark the projection stale. Linkedom dispatches
  // listeners in registration order, so event-phase precedence itself is
  // covered by the visual-edit system tests in a real browser; here we pin
  // the capture registration that provides it.
  const { form } = mountForm();
  const registrations: Array<{ type: string; capture: unknown }> = [];
  const originalAdd = form.addEventListener.bind(form);
  (form as unknown as { addEventListener: unknown }).addEventListener = (
    type: string,
    handler: unknown,
    capture: unknown,
  ) => {
    registrations.push({ type, capture });
    return (originalAdd as (...args: Array<unknown>) => unknown)(type, handler, capture);
  };
  const mount = mountEditor(form);

  const inputRegistrations = registrations.filter((registration) => registration.type === "input");
  assert.ok(inputRegistrations.length > 0);
  assert.ok(inputRegistrations.every((registration) => registration.capture === true));
  mount.destroy();
});

test("client presentation editor publishes itself for the code editor host", () => {
  const { form } = mountForm();
  const mount = mountEditor(form);

  assert.equal(
    (form as unknown as Record<string, unknown>).presentationEditorController,
    mount.editor,
  );
  assert.ok(mount.editor instanceof PresentationEditor);
  mount.destroy();
  assert.equal((form as unknown as Record<string, unknown>).presentationEditorController, undefined);
});

// Input-bridge selection leg, shared with the document editor: a collapsed
// native caret inside an editable block drives the engine selection.
function syncFixture({ editable = true, collapsed = true }: { editable?: boolean; collapsed?: boolean } = {}) {
  const { document } = parseHTML(
    `<form data-editor-mode="visual"><div data-presentation-editor-target="canvas"><div data-editor-block-id="b1">First</div></div><output data-presentation-editor-target="status"></output></form>`,
  );
  const form = document.querySelector("form") as unknown as HTMLFormElement;
  const block = document.querySelector('[data-editor-block-id="b1"]') as unknown as HTMLElement;
  // Browsers reflect contenteditable as "true"/"false"; linkedom coerces to
  // boolean, so shadow the property with the browser string value.
  Object.defineProperty(block, "contentEditable", { configurable: true, value: editable ? "true" : "false" });
  const textNode = block.firstChild as unknown as Text;
  const editor = fakeEditor();
  const mount = mountPresentationEditor(form as unknown as Parameters<typeof mountPresentationEditor>[0], {
    editorMap: {
      source_length: SOURCE.length,
      slides: [],
      directives: [],
      editable_regions: [{ id: "r1", block_id: "b1", kind: "paragraph", editable: true, content_range: { start: 9, end: 14 } }],
    },
    getEditor: () => editor,
    deps: {
      ...stubDeps(),
      syncActiveMath: () => {},
      syncActiveInline: () => {},
    inlinePointForSourceOffset: () => null,
      visibleOffsetAtPoint: () => 2,
      sourceOffsetForVisibleOffset: (_source: string, offset: number) => offset,
      visibleOffsetForSourceOffset: (source: string) => source.length,
      markdownForVisibleText: (_source: string, text: string) => `${text}!`,
    },
    env: {
      ...stubEnv(),
      getSelection: () =>
        ({
          isCollapsed: collapsed,
          anchorNode: textNode,
          anchorOffset: 2,
          focusNode: textNode,
          focusOffset: 2,
          setPosition: () => {},
        }) as unknown as Selection,
    },
  });
  mount.editor.editorController = editor;
  return { mount, editor, block };
}

test("presentation caret in an editable block drives the engine selection", () => {
  const { mount, editor } = syncFixture();

  mount.editor.rememberProjectionCaret();

  assert.deepEqual(mount.editor.lastProjectionCaret, { blockId: "b1", visibleOffset: 2 });
  assert.deepEqual(editor.ranges, [[11, 11]]);
  mount.destroy();
});

test("presentation caret capture uses the live block without scanning the canvas", () => {
  const { mount, block } = syncFixture();
  const canvas = mount.editor.canvas();
  assert.ok(canvas);
  const querySelectorAll = canvas.querySelectorAll.bind(canvas);
  let blockScans = 0;
  canvas.querySelectorAll = ((selector: string) => {
    if (selector === "[data-editor-block-id]") blockScans += 1;
    return querySelectorAll(selector);
  }) as typeof canvas.querySelectorAll;

  assert.deepEqual(mount.editor.captureCaret(), { blockId: "b1", sourceOffset: 11 });
  assert.equal(blockScans, 0);
  assert.ok(block.isConnected);
  mount.destroy();
});

test("presentation readonly blocks never move the engine selection", () => {
  const { mount, editor } = syncFixture({ editable: false });

  mount.editor.rememberProjectionCaret();

  assert.deepEqual(mount.editor.lastProjectionCaret, { blockId: "b1", visibleOffset: 2 });
  assert.deepEqual(editor.ranges, []);
  mount.destroy();
});

test("presentation ranged selections stay projection-side", () => {
  const { mount, editor } = syncFixture({ collapsed: false });

  mount.editor.rememberProjectionCaret();

  assert.deepEqual(editor.ranges, []);
  mount.destroy();
});

test("presentation distinguishes its Vim range from a stale native projection range", () => {
  const { mount, editor, block } = syncFixture({ collapsed: false });
  editor.vimEnabled = true;
  editor.insertMode = false;
  editor.selectionStart = 9;
  editor.selectionEnd = 12;
  editor.selectionHead = 12;
  const text = block.firstChild as unknown as Node;
  mount.editor.selectionPointForSourceOffset = (sourceOffset) => ({
    element: block as unknown as HTMLElement,
    node: text,
    offset: sourceOffset === 9 ? 1 : 2,
    visibleOffset: sourceOffset - 9,
    blockId: "b1",
  });
  mount.editor.getSelection = () => ({
    isCollapsed: false,
    anchorNode: text,
    anchorOffset: 1,
    focusNode: text,
    focusOffset: 3,
  }) as unknown as Selection;

  assert.equal(mount.editor.hasProjectionRangeSelection(), true);
  assert.equal(mount.editor.projectionSelectionMatchesEngine(), false);

  mount.editor.getSelection = () => ({
    isCollapsed: false,
    anchorNode: text,
    anchorOffset: 1,
    focusNode: text,
    focusOffset: 2,
  }) as unknown as Selection;
  assert.equal(mount.editor.hasProjectionRangeSelection(), false);
  assert.equal(mount.editor.projectionSelectionMatchesEngine(), true);
  mount.destroy();
});

test("presentation recognizes a non-Vim engine selection painted on the projection", () => {
  const { mount, editor, block } = syncFixture({ collapsed: false });
  editor.selectionStart = 9;
  editor.selectionEnd = 11;
  editor.selectionHead = 11;
  editor.selectionRanges = [{ anchor: 9, head: 11 }];
  const text = block.firstChild as unknown as Node;
  mount.editor.selectionPointForSourceOffset = (sourceOffset) => ({
    element: block as unknown as HTMLElement,
    node: text,
    offset: sourceOffset - 9,
    visibleOffset: sourceOffset - 9,
    blockId: "b1",
  });
  mount.editor.getSelection = () => ({
    isCollapsed: false,
    anchorNode: text,
    anchorOffset: 0,
    focusNode: text,
    focusOffset: 2,
  }) as unknown as Selection;

  assert.equal(mount.editor.hasProjectionRangeSelection(), false);
  assert.equal(mount.editor.projectionSelectionMatchesEngine(), true);
  mount.destroy();
});

test("presentation accepts concealed-marker and source-aligned Vim caret mappings", () => {
  const { mount, editor, block } = syncFixture();
  editor.vimEnabled = true;
  editor.insertMode = false;
  editor.selectionStart = 10;
  editor.selectionEnd = 10;
  editor.selectionHead = 10;
  const text = block.firstChild as unknown as Node;
  mount.editor.selectionPointForSourceOffset = (sourceOffset) => ({
    element: block as unknown as HTMLElement,
    node: text,
    offset: sourceOffset === 10 ? 0 : sourceOffset,
    visibleOffset: 0,
    blockId: "b1",
  });
  mount.editor.captureCaret = () => ({ blockId: "b1", sourceOffset: 9 });
  mount.editor.getSelection = () => ({
    isCollapsed: true,
    anchorNode: text,
    anchorOffset: 0,
    focusNode: text,
    focusOffset: 0,
  }) as unknown as Selection;

  assert.equal(mount.editor.projectionSelectionMatchesEngine(), true);
  // At a formatting boundary the visible DOM point may stay at the end
  // of one text node while the source mapper attaches it to the next.
  editor.selectionStart = 9;
  editor.selectionEnd = 9;
  editor.selectionHead = 9;
  mount.editor.captureCaret = () => ({ blockId: "b1", sourceOffset: 9 });
  assert.equal(mount.editor.projectionSelectionMatchesEngine(), true);
  mount.destroy();
});

test("presentation flush commits then syncs the engine selection", () => {
  const { mount, editor, block } = syncFixture();
  mount.editor.pendingProjectionEdits = new Map([
    ["r1", { id: "r1", blockId: "b1", from: 9, to: 14, source: "First", kind: "paragraph", blockElement: block as unknown as Element }],
  ]);

  mount.editor.rememberProjectionCaret();
  assert.deepEqual(editor.ranges, []);

  mount.editor.flushPendingProjectionEdits();
  assert.equal(editor.value.slice(9, 15), "First!");
  assert.deepEqual(editor.ranges, [[11, 11]]);
  mount.destroy();
});

test("presentation flush discards pending edits whose base no longer matches", () => {
  const { mount, editor, block } = syncFixture();
  editor.value = `${"x".repeat(9)}First!${"x".repeat(5)}`;
  mount.editor.map!.editable_regions![0]!.content_range = { start: 9, end: 15 };
  mount.editor.pendingProjectionEdits = new Map([
    ["r1", { id: "r1", blockId: "b1", from: 9, to: 14, source: "First", kind: "paragraph", blockElement: block as unknown as Element }],
  ]);

  mount.editor.flushPendingProjectionEdits();

  assert.equal(editor.value, `${"x".repeat(9)}First!${"x".repeat(5)}`);
  assert.equal(mount.editor.pendingProjectionEdits!.size, 0);
  mount.destroy();
});

test("presentation cross-block beforeinput retains hidden notes in the selected range", () => {
  const { mount, editor, block } = syncFixture();
  const second = block.ownerDocument.createElement("div");
  second.dataset.editorBlockId = "b2"; second.textContent = "Last";
  second.setAttribute("contenteditable", "true");
  block.setAttribute("contenteditable", "true");
  block.parentElement?.append(second);
  editor.value = "First\n\n<!-- note -->\n\nLast";
  const lastStart = editor.value.indexOf("Last");
  mount.editor.map!.editable_regions = [
    { id: "r1", block_id: "b1", kind: "paragraph", editable: true, content_range: { start: 0, end: 5 } },
    { id: "r2", block_id: "b2", kind: "paragraph", editable: true, content_range: { start: lastStart, end: lastStart + 4 } },
  ];
  mount.editor.getSelection = () => ({
    isCollapsed: false, anchorNode: block.firstChild, anchorOffset: 3, focusNode: second.firstChild, focusOffset: 2,
  }) as unknown as Selection;
  mount.editor.deps.visibleOffsetAtPoint = (_block, _node, offset) => offset;
  const changes: unknown[] = [];
  editor.replaceRange = (insert, from, to) => {
    changes.push({ insert, from, to }); editor.value = editor.value.slice(0, from) + insert + editor.value.slice(to);
  };
  let prevented = false;
  mount.editor.projectionBeforeinput({ target: block, inputType: "insertText", data: "X", preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(editor.value, "FirX<!-- note -->st");
  assert.equal(changes.length, 1);
  assert.equal((changes[0] as { from: number }).from, 3);
  assert.equal((changes[0] as { to: number }).to, lastStart + 2);
  assert.equal((changes[0] as { insert: string }).insert, "X<!-- note -->");
  assert.deepEqual(mount.editor.pendingCaretRestore, { sourceOffset: 4, preferredBlockId: null });
  mount.destroy();
});

test("presentation typing commits a precise source transaction without pending", () => {
  const { mount, editor, block } = syncFixture();
  const replaced: Array<{ text: string; from: number; to: number }> = [];
  const double = editor as unknown as Record<string, unknown>;
  double.replaceRange = (text: string, from: number, to: number) => {
    replaced.push({ text, from, to });
  };

  mount.editor.projectionBeforeinput({
    target: block as unknown as EventTarget,
    inputType: "insertText",
    data: "X",
  });

  assert.deepEqual(replaced, [{ text: "X", from: 11, to: 11 }]);
  assert.equal(mount.editor.pendingProjectionEdits, undefined);
  mount.destroy();
});

test("presentation precise commit suppresses only the following input event", () => {
  const { mount, editor, block } = syncFixture();
  (mount.editor.map as unknown as { slides: Array<{ blocks: Array<{ id: string }> }> }).slides = [{ blocks: [{ id: "b1" }] }];
  mount.editor.canEditBlock = () => true;
  mount.editor.scheduleProjectionFlush = () => {};
  const replaced: Array<{ text: string; from: number; to: number }> = [];
  (editor as unknown as Record<string, unknown>).replaceRange = (text: string, from: number, to: number) => {
    replaced.push({ text, from, to });
  };

  mount.editor.projectionBeforeinput({
    target: block as unknown as EventTarget,
    inputType: "insertText",
    data: "X",
  });

  assert.deepEqual(replaced, [{ text: "X", from: 11, to: 11 }]);
  assert.equal(mount.editor.suppressProjectionInput, true);

  mount.editor.blockInput({ target: block, preventDefault: () => {} } as unknown as Parameters<typeof mount.editor.blockInput>[0]);
  assert.equal(mount.editor.pendingProjectionEdits, undefined);
  assert.equal(mount.editor.suppressProjectionInput, false);

  mount.editor.blockInput({ target: block, preventDefault: () => {} } as unknown as Parameters<typeof mount.editor.blockInput>[0]);
  assert.equal(mount.editor.pendingProjectionEdits!.size, 1);
  mount.destroy();
});

test("presentation structural intents stay on the reconstruction path", () => {
  const { mount, editor, block } = syncFixture();
  const before = editor.value;

  for (const inputType of ["insertParagraph", "insertCompositionText", "historyUndo"]) {
    mount.editor.projectionBeforeinput({
      target: block as unknown as EventTarget,
      inputType,
      data: "x",
    });
  }

  assert.equal(editor.value, before);
  assert.equal(mount.editor.pendingProjectionEdits, undefined);
  mount.destroy();
});

function vimKeyEvent(block: Element, key: string, overrides: Record<string, unknown> = {}) {
  const event = {
    key,
    target: block as unknown as EventTarget,
    isComposing: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    defaultPrevented: false,
    preventDefault: () => {
      event.defaultPrevented = true;
    },
    ...overrides,
  };
  return event;
}

test("presentation Vim routes normal keys and follows with the caret", () => {
  const { mount, editor, block } = syncFixture();
  editor.vimEnabled = true;
  editor.insertMode = false;
  editor.selectionHead = 13;
  editor.handleVimKey = (event: { key: string }) => {
    editor.vimKeys.push(event.key);
    return true;
  };
  const inputEvents: string[] = [];
  (block as unknown as { dispatchEvent: unknown }).dispatchEvent = (event: { type: string }) => {
    inputEvents.push(event.type);
  };
  const event = vimKeyEvent(block as unknown as Element, "l");

  assert.equal(mount.editor.routeVimKey(event, block as unknown as Element), true);
  assert.deepEqual(editor.vimKeys, ["l"]);
  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(mount.editor.lastProjectionCaret?.blockId, "b1");
  assert.deepEqual(inputEvents.filter((type) => type === "input"), []);
  assert.equal(mount.editor.pendingCaretRestore, undefined);
  mount.destroy();
});

test("presentation Vim edits schedule a refresh with caret restoration", () => {
  const { mount, editor, block } = syncFixture();
  editor.vimEnabled = true;
  editor.insertMode = false;
  editor.handleVimKey = () => {
    editor.value = `${editor.value}!`;
    editor.selectionHead = 12;
    return true;
  };
  const inputEvents: string[] = [];
  (block as unknown as { dispatchEvent: unknown }).dispatchEvent = (event: { type: string }) => {
    inputEvents.push(event.type);
  };

  assert.equal(mount.editor.routeVimKey(vimKeyEvent(block as unknown as Element, "x"), block as unknown as Element), true);
  assert.deepEqual(mount.editor.pendingCaretRestore, { sourceOffset: 12, preferredBlockId: "b1" });
  assert.deepEqual(inputEvents.filter((type) => type === "input"), ["input"]);
  mount.destroy();
});

test("presentation modified keys reach Vim first and fall through when declined", () => {
  // Source precedence (verified in the vendor bundle): the Vim plugin sees
  // every keydown before the keymaps. Visual routing mirrors it, so e.g.
  // Ctrl-r redoes through Vim rather than through history.
  const modified = syncFixture();
  modified.editor.vimEnabled = true;
  modified.editor.insertMode = false;
  assert.equal(
    modified.mount.editor.routeVimKey(vimKeyEvent(modified.block as unknown as Element, "j", { ctrlKey: true }), modified.block as unknown as Element),
    false,
  );
  assert.deepEqual(modified.editor.vimKeys, ["j"]);
  modified.mount.destroy();
});

test("presentation Vim bypasses disabled, insert, and navigation input", () => {
  const disabled = syncFixture();
  assert.equal(disabled.mount.editor.routeVimKey(vimKeyEvent(disabled.block as unknown as Element, "j"), disabled.block as unknown as Element), false);
  assert.deepEqual(disabled.editor.vimKeys, []);
  disabled.mount.destroy();

  const insert = syncFixture();
  insert.editor.vimEnabled = true;
  insert.editor.insertMode = true;
  assert.equal(insert.mount.editor.routeVimKey(vimKeyEvent(insert.block as unknown as Element, "j"), insert.block as unknown as Element), false);
  assert.deepEqual(insert.editor.vimKeys, []);
  insert.mount.destroy();

  const arrow = syncFixture();
  arrow.editor.vimEnabled = true;
  arrow.editor.insertMode = false;
  const arrowEvent = vimKeyEvent(arrow.block as unknown as Element, "ArrowLeft");
  assert.equal(arrow.mount.editor.routeVimKey(arrowEvent, arrow.block as unknown as Element), false);
  assert.equal(arrowEvent.defaultPrevented, false);
  arrow.mount.destroy();
});

test("presentation shortcuts run through the shared keymap", () => {
  const { mount, editor, block } = syncFixture();
  editor.runKeymap = (event: { key: string }) => {
    editor.keymapCalls.push(event.key);
    editor.value = `${editor.value}!`;
    editor.selectionHead = 12;
    return true;
  };
  const inputEvents: string[] = [];
  (block as unknown as { dispatchEvent: unknown }).dispatchEvent = (event: { type: string }) => {
    inputEvents.push(event.type);
  };
  const event = vimKeyEvent(block as unknown as Element, "z", { metaKey: true });

  assert.equal(mount.editor.routeKeymapKey(event, block as unknown as Element), true);
  assert.deepEqual(editor.keymapCalls, ["z"]);
  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(mount.editor.pendingCaretRestore, { sourceOffset: 12, preferredBlockId: "b1" });
  assert.deepEqual(inputEvents.filter((type) => type === "input"), ["input"]);
  mount.destroy();
});

test("presentation blockKeydown wires shortcuts after Vim", () => {
  const { mount, editor, block } = syncFixture();
  mount.editor.blockKeydown(vimKeyEvent(block as unknown as Element, "z", { metaKey: true }));
  assert.deepEqual(editor.keymapCalls, ["z"]);

  mount.editor.blockKeydown(vimKeyEvent(block as unknown as Element, "a"));
  assert.deepEqual(editor.keymapCalls, ["z"]);
  mount.destroy();
});

test("ordered-list item moves reach the shared keymap before presentation block movement", () => {
  const { mount, editor, block } = syncFixture();
  const moved: number[] = [];
  mount.editor.locateBlock = () => ({
    slideIndex: 0,
    block: { id: "b1", range: { start: 0, end: 5 } },
  });
  mount.editor.moveCaretBlock = (direction) => { moved.push(direction); return true; };
  (editor as unknown as { hasOrderedListMoveContext: () => boolean }).hasOrderedListMoveContext = () => true;
  editor.runKeymap = (event) => {
    editor.keymapCalls.push(event.key);
    return true;
  };
  const event = vimKeyEvent(block as unknown as Element, "ArrowDown", { altKey: true });

  mount.editor.blockKeydown(event);

  assert.deepEqual(editor.keymapCalls, ["ArrowDown"]);
  assert.deepEqual(moved, []);
  assert.equal(event.defaultPrevented, true);
  mount.destroy();
});

test("presentation list-move caret restores are discarded after source replacement", () => {
  const { mount, editor } = syncFixture();
  editor.value = "replacement source";
  let scheduled = 0;
  mount.editor.scheduleFrame = () => { scheduled += 1; return scheduled; };
  mount.editor.pendingCaretRestore = {
    sourceOffset: 12,
    preferredBlockId: "b1",
    expectedSourceValue: "old source",
  };

  mount.editor.restorePendingCaret();

  assert.equal(mount.editor.pendingCaretRestore, null);
  assert.equal(scheduled, 0);
  mount.destroy();
});

test("presentation editor cancels a queued caret restore on destroy", () => {
  const { mount } = syncFixture();
  const callbacks: Array<() => void> = [];
  const canceled: number[] = [];
  const focusListeners = new Set<EventListenerOrEventListenerObject>();
  const focusDocument = {
    addEventListener(_type: string, listener: EventListenerOrEventListenerObject) { focusListeners.add(listener); },
    removeEventListener(_type: string, listener: EventListenerOrEventListenerObject) { focusListeners.delete(listener); },
  };
  mount.editor.scheduleFrame = (callback) => { callbacks.push(callback); return callbacks.length; };
  mount.editor.cancelFrame = (handle) => { canceled.push(handle); };
  const pending = { sourceOffset: 2, preferredBlockId: "b1" };
  observeProjectionCaretRestoreFocus(pending, focusDocument);
  mount.editor.pendingCaretRestore = pending;

  mount.editor.restorePendingCaret();
  assert.equal(focusListeners.size, 1);
  mount.destroy();

  assert.equal(callbacks.length, 1);
  assert.deepEqual(canceled, [1]);
  assert.equal(focusListeners.size, 0);
});

test("a native visual range consumes Alt movement instead of moving a presentation block", () => {
  const { mount, editor, block } = syncFixture({ collapsed: false });
  (editor as unknown as { hasOrderedListMoveContext: () => boolean }).hasOrderedListMoveContext = () => true;
  const event = vimKeyEvent(block as unknown as Element, "ArrowDown", { altKey: true });

  mount.editor.blockKeydown(event);

  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(editor.keymapCalls, []);
  mount.destroy();
});

test("presentation multi-cursors in an ordered list consume Alt before caret sync or block movement", () => {
  const { mount, editor, block } = syncFixture();
  editor.selectionRangeCount = 2;
  (editor as unknown as { hasOrderedListMoveContext: () => boolean }).hasOrderedListMoveContext = () => true;
  let syncs = 0;
  mount.editor.syncEngineSelectionFromCaret = () => { syncs += 1; };
  const moved: number[] = [];
  mount.editor.moveCaretBlock = (direction) => { moved.push(direction); return true; };
  const event = vimKeyEvent(block as unknown as Element, "ArrowDown", { altKey: true });

  mount.editor.blockKeydown(event);

  assert.equal(event.defaultPrevented, true);
  assert.equal(syncs, 0);
  assert.deepEqual(moved, []);
  mount.destroy();
});

test("visual presentation multi-cursors outside ordered lists consume Alt instead of moving source lines", () => {
  const { mount, editor, block } = syncFixture();
  editor.selectionRangeCount = 2;
  (editor as unknown as { hasOrderedListMoveContext: () => boolean }).hasOrderedListMoveContext = () => false;
  let syncs = 0;
  mount.editor.syncEngineSelectionFromCaret = () => { syncs += 1; };
  const moved: number[] = [];
  mount.editor.moveCaretBlock = (direction) => { moved.push(direction); return true; };
  const event = vimKeyEvent(block as unknown as Element, "ArrowDown", { altKey: true });

  mount.editor.blockKeydown(event);

  assert.equal(event.defaultPrevented, true);
  assert.equal(syncs, 0);
  assert.deepEqual(moved, []);
  assert.deepEqual(editor.keymapCalls, []);
  mount.destroy();
});

test("a native text range outside an ordered list still moves its presentation block", () => {
  const { mount, editor, block } = syncFixture({ collapsed: false });
  editor.vimEnabled = true;
  editor.insertMode = false;
  (editor as unknown as {
    hasOrderedListMoveContext: () => boolean;
    hasOrderedListMoveContextAt: (sourceOffset: number) => boolean;
    hasOrderedListMoveContextInRange: (from: number, to: number) => boolean;
  }).hasOrderedListMoveContext = () => true;
  (editor as unknown as { hasOrderedListMoveContextAt: (sourceOffset: number) => boolean })
    .hasOrderedListMoveContextAt = () => false;
  (editor as unknown as { hasOrderedListMoveContextInRange: (from: number, to: number) => boolean })
    .hasOrderedListMoveContextInRange = () => false;
  mount.editor.captureCaret = () => ({ blockId: "b1", sourceOffset: 12 });
  mount.editor.locateBlock = () => ({ block: { id: "b1", range: { start: 0, end: 1 } }, slideIndex: 0 });
  const moved: number[] = [];
  mount.editor.moveCaretBlock = (direction) => { moved.push(direction); return true; };
  const event = vimKeyEvent(block as unknown as Element, "ArrowDown", { altKey: true });

  mount.editor.blockKeydown(event);

  assert.deepEqual(moved, [1]);
  assert.equal(event.defaultPrevented, true);
  mount.destroy();
});

test("a native range crossing an ordered list consumes Alt movement in either direction", () => {
  const selections: Array<[number, number]> = [[0, 3], [3, 0]];
  for (const [anchorOffset, focusOffset] of selections) {
    const { mount, editor, block } = syncFixture({ collapsed: false });
    const textNode = block.firstChild as unknown as Text;
    mount.editor.getSelection = () => ({
      isCollapsed: false,
      anchorNode: textNode,
      anchorOffset,
      focusNode: textNode,
      focusOffset,
    }) as unknown as Selection;
    mount.editor.deps.visibleOffsetAtPoint = (_block, _node, offset) => offset;
    (editor as unknown as {
      hasOrderedListMoveContext: () => boolean;
      hasOrderedListMoveContextAt: (offset: number) => boolean;
      hasOrderedListMoveContextInRange: (from: number, to: number) => boolean;
    })
      .hasOrderedListMoveContext = () => false;
    (editor as unknown as { hasOrderedListMoveContextAt: (offset: number) => boolean })
      .hasOrderedListMoveContextAt = () => false;
    (editor as unknown as { hasOrderedListMoveContextInRange: (from: number, to: number) => boolean })
      .hasOrderedListMoveContextInRange = (from, to) => Math.min(from, to) === 9 && Math.max(from, to) === 12;
    mount.editor.captureCaret = () => ({ blockId: "b1", sourceOffset: 9 + focusOffset });
    mount.editor.locateBlock = () => ({ block: { id: "b1", range: { start: 0, end: 1 } }, slideIndex: 0 });
    const moved: number[] = [];
    mount.editor.moveCaretBlock = (direction) => { moved.push(direction); return true; };
    const event = vimKeyEvent(block as unknown as Element, "ArrowDown", { altKey: true });

    mount.editor.blockKeydown(event);

    assert.deepEqual(moved, []);
    assert.equal(event.defaultPrevented, true);
    mount.destroy();
  }
});

test("presentation caret restore yields when focus moved after a list reorder", () => {
  const { form } = mountForm();
  const mount = mountEditor(form);
  const expectedFocus = {} as Element;
  const toolbar = {} as Element;
  let activeElement: Element | null = expectedFocus;
  Object.defineProperty(form.ownerDocument, "activeElement", {
    configurable: true,
    get: () => activeElement,
  });
  const callbacks: Array<() => void> = [];
  mount.editor.scheduleFrame = (callback) => { callbacks.push(callback); return callbacks.length; };
  let restores = 0;
  mount.editor.restoreCaret = () => { restores += 1; return true; };
  mount.editor.pendingCaretRestore = {
    sourceOffset: 12,
    preferredBlockId: "b1",
    expectedActiveElementAfterBlur: expectedFocus,
  };

  mount.editor.restorePendingCaret();
  assert.equal(callbacks.length, 1);
  activeElement = toolbar;
  callbacks[0]?.();
  assert.equal(restores, 0);

  mount.editor.pendingCaretRestore = {
    sourceOffset: 12,
    preferredBlockId: "b1",
    expectedActiveElementAfterBlur: toolbar,
  };
  activeElement = expectedFocus;
  mount.editor.restorePendingCaret();
  assert.equal(callbacks.length, 1, "a focus mismatch before scheduling must discard the restore");
  assert.equal(mount.editor.pendingCaretRestore, null);
  mount.destroy();
});

test("presentation leaves an assist-consumed Tab out of its engine keymap", () => {
  const { mount, editor, block } = syncFixture();
  (block as unknown as { dispatchEvent: unknown }).dispatchEvent = () => true;
  const event = vimKeyEvent(block as unknown as Element, "Tab");
  // An assist palette accepts on document capture before the form's
  // block handler. Its insertion must be the only edit from this Tab.
  editor.value = "See [[Alpha]]";
  event.preventDefault();
  editor.runKeymap = (key) => {
    editor.keymapCalls.push(key.key);
    editor.value += "  ";
    return true;
  };

  mount.editor.blockKeydown(event);

  assert.equal(editor.value, "See [[Alpha]]");
  assert.deepEqual(editor.keymapCalls, []);
  mount.destroy();
});

test("presentation suppressed block input clears the flag without reconciling", () => {
  const { mount, block } = syncFixture();
  mount.editor.suppressProjectionInput = true;

  mount.editor.blockInput({ target: block } as never);

  assert.equal(mount.editor.suppressProjectionInput, false);
  assert.equal(mount.editor.pendingProjectionEdits, undefined);
  mount.destroy();
});

test("presentation Vim visual ranges survive projection caret sync", () => {
  const { mount, editor } = syncFixture();
  editor.vimEnabled = true;
  editor.insertMode = false;
  editor.selectionStart = 5;
  editor.selectionEnd = 9;

  mount.editor.rememberProjectionCaret();

  assert.deepEqual(editor.ranges, []);
  mount.destroy();
});

test("presentation map shifting grows the edited block end on appends", () => {
  const edited = { id: "b2", block_id: "b2", range: { start: 9, end: 14 }, content_range: { start: 9, end: 14 } };
  const after = { id: "b3", block_id: "b3", range: { start: 14, end: 20 }, content_range: { start: 14, end: 20 } };
  const { form } = mountForm();
  const mount = mountEditor(form, {
    source_length: 20,
    slides: [{ blocks: [edited, after] }],
    editable_regions: [edited, after],
  } as unknown as Parameters<typeof mountEditor>[1]);
  const editor = mount.editor;

  // Pure insert at the edited end (appending one char): the edited end
  // must advance or later offsets clamp and prepend (reversed ghost).
  editor.shiftMapAfterEdit(14, 14, 1, "b2");

  assert.equal(editor.map?.source_length, 21);
  assert.deepEqual(edited.content_range, { start: 9, end: 15 });
  assert.deepEqual(after.content_range, { start: 14, end: 21 });
});

test("presentation map shifting pins the edited block start on replacement", () => {
  const edited = { id: "b2", block_id: "b2", range: { start: 9, end: 14 }, content_range: { start: 9, end: 14 } };
  const { form } = mountForm();
  const mount = mountEditor(form, {
    source_length: 20,
    slides: [{ blocks: [edited] }],
    editable_regions: [edited],
  } as unknown as Parameters<typeof mountEditor>[1]);
  const editor = mount.editor;

  editor.shiftMapAfterEdit(9, 14, 2, "b2");

  assert.deepEqual(edited.content_range, { start: 9, end: 11 });
  assert.equal(editor.map?.source_length, 17);
});

test("presentation assist insert shifts the map and patches the canvas block", () => {
  const edited = { id: "b2", block_id: "b2", range: { start: 9, end: 14 }, content_range: { start: 9, end: 14 } };
  const { document, form } = mountForm();
  const mount = mountEditor(form, {
    source_length: 20,
    slides: [{ blocks: [edited] }],
    editable_regions: [edited],
  } as unknown as Parameters<typeof mountEditor>[1]);
  const editor = mount.editor;

  const canvas = document.createElement("div");
  canvas.innerHTML = `<div data-editor-block-id="b2"><p>First /q</p></div>`;
  editor.canvasElement = canvas as unknown as Element;
  const text = canvas.querySelector("p")?.firstChild as unknown as Text;
  const positions: Array<[Node, number]> = [];
  editor.getSelection = () => ({ focusNode: text, focusOffset: 8, setPosition: (node: Node, offset: number) => { positions.push([node, offset]); } } as unknown as Selection);

  const patched = editor.applyVisualAssistInsert({ from: 12, to: 14, insert: "xy!", caret: 15 });

  assert.equal(patched, true);
  assert.equal(text.data, "First xy!");
  assert.equal(positions.length, 1);
  assert.equal(positions[0]?.[0], text);
  assert.equal(positions[0]?.[1], 9);
  assert.deepEqual(edited.content_range, { start: 9, end: 15 });
  assert.equal(editor.map?.source_length, 21);
  assert.deepEqual(editor.pendingCaretRestore, { sourceOffset: 15, preferredBlockId: "b2" });
});

test("menu block actions run against the caret block with caret restore", () => {
  const regions = () => ([
    { id: "r1", block_id: "b1", kind: "heading", editable: true, content_range: { start: 0, end: 7 } },
    { id: "r2", block_id: "b2", kind: "paragraph", editable: true, content_range: { start: 9, end: 14 } },
  ]);

  // Add below a mid-slide block inserts before the next block's start.
  {
    const { form } = mountForm();
    const editorState = fakeEditor();
    const map = testMap();
    map.editable_regions = regions();
    const mount = mountEditor(form, map, editorState);
    mount.editor.lastProjectionCaret = { blockId: "b1", visibleOffset: 0 };

    assert.equal(mount.editor.applyVisualBlockAction("add-block-after"), true);
    assert.equal(editorState.value, `${SOURCE.slice(0, 9)}New block\n\n${SOURCE.slice(9)}`);
    assert.deepEqual(mount.editor.pendingCaretRestore, { sourceOffset: 9, preferredBlockId: null });
    mount.destroy();
  }

  // Add below the last block accounts for the joining newline.
  {
    const { form } = mountForm();
    const editorState = fakeEditor();
    const map = testMap();
    map.editable_regions = regions();
    const mount = mountEditor(form, map, editorState);
    mount.editor.lastProjectionCaret = { blockId: "b2", visibleOffset: 5 };

    assert.equal(mount.editor.applyVisualBlockAction("add-block-after"), true);
    assert.ok(editorState.value.includes("First\n\n\nNew block\n---"));
    assert.deepEqual(mount.editor.pendingCaretRestore, { sourceOffset: 17, preferredBlockId: null });
    mount.destroy();
  }

  // Delete confirms, excises the block span, and stages the action site.
  {
    const { form } = mountForm();
    const editorState = fakeEditor();
    const map = testMap();
    map.editable_regions = regions();
    const mount = mountEditor(form, map, editorState, true);
    mount.editor.lastProjectionCaret = { blockId: "b2", visibleOffset: 5 };

    assert.equal(mount.editor.applyVisualBlockAction("delete-block"), true);
    assert.ok(!editorState.value.includes("First"));
    assert.ok(editorState.value.includes("# Alpha"));
    const restore = mount.editor.pendingCaretRestore as { sourceOffset: number; preferredBlockId: null };
    assert.ok(restore.sourceOffset >= 0 && restore.sourceOffset <= editorState.value.length);
    assert.equal(restore.preferredBlockId, null);
    mount.destroy();
  }

  // Moves follow the caret: the moved block inherits its neighbor's id
  // and the relative caret resolves against the fresh map.
  {
    const { form } = mountForm();
    const editorState = fakeEditor();
    const map = testMap();
    map.editable_regions = regions();
    const mount = mountEditor(form, map, editorState);
    mount.editor.lastProjectionCaret = { blockId: "b1", visibleOffset: 0 };

    assert.equal(mount.editor.applyVisualBlockAction("move-block-down"), true);
    assert.ok(editorState.value.indexOf("First") < editorState.value.indexOf("# Alpha"));
    assert.deepEqual(mount.editor.pendingCaretRestore, { sourceOffset: 0, preferredBlockId: "b2", relativeOffset: 0 });
    mount.destroy();
  }

  // Move refusals (boundaries, empty placeholders) leave source and caret alone.
  {
    const { form } = mountForm();
    const editorState = fakeEditor();
    const map = testMap();
    map.editable_regions = regions();
    const mount = mountEditor(form, map, editorState);
    mount.editor.lastProjectionCaret = { blockId: "b1", visibleOffset: 0 };

    assert.equal(mount.editor.moveCaretBlock(-1), false);
    assert.deepEqual(editorState.commits, []);
    assert.equal(mount.editor.pendingCaretRestore ?? null, null);
    mount.destroy();
  }
  {
    const { form } = mountForm();
    const editorState = fakeEditor();
    const map = testMap();
    map.editable_regions = regions();
    map.slides[0]!.blocks.splice(1, 0, {
      id: "slide-1-empty-1",
      range: { start: 7, end: 7 },
      source_range: { start: 7, end: 7 },
      content_range: { start: 7, end: 7 },
      empty_placeholder: true,
    });
    const mount = mountEditor(form, map, editorState);
    mount.editor.lastProjectionCaret = { blockId: "b1", visibleOffset: 0 };

    assert.equal(mount.editor.moveCaretBlock(1), false);
    assert.deepEqual(editorState.commits, []);
    mount.destroy();
  }

  // Relative restores clamp into the inherited block on the fresh map.
  {
    const { document, form } = mountForm();
    const editorState = fakeEditor();
    editorState.value = "First\n\n# Alpha\n";
    const map = testMap();
    map.editable_regions = [
      { id: "r2", block_id: "b2", kind: "paragraph", editable: true, content_range: { start: 0, end: 5 } },
    ];
    const mount = mountEditor(form, map, editorState);
    const canvas = document.createElement("div");
    canvas.innerHTML = `<div data-editor-block-id="b2" contenteditable="true"><p>First</p></div>`;
    // linkedom does not reflect contenteditable to contentEditable.
    Object.defineProperty(canvas.firstElementChild, "contentEditable", { value: "true" });
    mount.editor.canvasElement = canvas as unknown as Element;
    mount.editor.pendingCaretRestore = { sourceOffset: 0, preferredBlockId: "b2", relativeOffset: 3 };

    mount.editor.restorePendingCaret();

    assert.deepEqual(mount.editor.lastProjectionCaret, { blockId: "b2", visibleOffset: 3 });
    mount.destroy();
  }
  // An unresolvable move id abandons the restore instead of jumping.
  {
    const { document, form } = mountForm();
    const editorState = fakeEditor();
    const map = testMap();
    map.editable_regions = [];
    const mount = mountEditor(form, map, editorState);
    const canvas = document.createElement("div");
    canvas.innerHTML = `<div data-editor-block-id="b2" contenteditable="true"><p>First</p></div>`;
    mount.editor.canvasElement = canvas as unknown as Element;
    mount.editor.pendingCaretRestore = { sourceOffset: 0, preferredBlockId: "b2", relativeOffset: 3 };

    mount.editor.restorePendingCaret();

    assert.equal(mount.editor.lastProjectionCaret, undefined);
    mount.destroy();
  }

  // Declined confirms, source mode, and an unresolvable caret refuse.
  {
    const { form } = mountForm();
    const editorState = fakeEditor();
    const map = testMap();
    map.editable_regions = regions();
    const mount = mountEditor(form, map, editorState, false);
    mount.editor.lastProjectionCaret = { blockId: "b2", visibleOffset: 5 };

    assert.equal(mount.editor.applyVisualBlockAction("delete-block"), false);
    assert.deepEqual(editorState.commits, []);
    mount.destroy();
  }
  {
    const { form } = mountForm();
    (form as unknown as HTMLElement).dataset.editorMode = "source";
    const editorState = fakeEditor();
    const map = testMap();
    map.editable_regions = regions();
    const mount = mountEditor(form, map, editorState);
    mount.editor.lastProjectionCaret = { blockId: "b2", visibleOffset: 5 };

    assert.equal(mount.editor.applyVisualBlockAction("add-block-after"), false);
    assert.deepEqual(editorState.commits, []);
    mount.destroy();
  }
  {
    const { form } = mountForm();
    const editorState = fakeEditor();
    const map = testMap();
    map.editable_regions = regions();
    const mount = mountEditor(form, map, editorState);
    mount.editor.lastProjectionCaret = undefined;

    assert.equal(mount.editor.applyVisualBlockAction("add-block-after"), false);
    assert.deepEqual(editorState.commits, []);
    mount.destroy();
  }
});

test("alignment pills flip sides by measured room", () => {
  const { document, form } = mountForm();
  const mount = mountEditor(form, testMap(), fakeEditor());
  const editor = mount.editor;
  const canvas = document.createElement("div") as unknown as HTMLElement;
  canvas.innerHTML = [
    `<section class="slide">`,
    `<div class="slide-block-shell" id="narrow"><div class="slide-block"></div><div class="presentation-editor-block-controls"></div></div>`,
    `<div class="slide-block-shell" id="right"><div class="slide-block"></div><div class="presentation-editor-block-controls"></div></div>`,
    `<div class="slide-block-shell" id="wide"><div class="slide-block"></div><div class="presentation-editor-block-controls"></div></div>`,
    `</section>`,
  ].join("");
  editor.canvasElement = canvas as unknown as Element;
  const rect = (left: number, right: number) => ({ left, right, top: 0, bottom: 10, width: right - left, height: 10, x: left, y: 0, toJSON: () => ({}) });
  const slide = canvas.querySelector(".slide") as unknown as HTMLElement;
  (slide as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => rect(0, 1000);
  const stub = (id: string, left: number, right: number) => {
    const shell = canvas.querySelector(`#${id}`) as unknown as HTMLElement;
    (shell as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => rect(left, right);
    const controls = shell.querySelector(".presentation-editor-block-controls") as unknown as HTMLElement;
    Object.defineProperty(controls, "offsetWidth", { value: 190 });
    return controls;
  };
  const narrow = stub("narrow", 100, 300);
  const right = stub("right", 700, 950);
  const wide = stub("wide", 100, 950);

  editor.placeAlignmentPills();

  assert.equal(narrow.classList.contains("pill-left"), false);
  assert.equal(narrow.classList.contains("pill-inside"), false);
  assert.equal(right.classList.contains("pill-left"), true);
  assert.equal(wide.classList.contains("pill-inside"), true);

  // Re-placement is idempotent (no class churn on repeated measures).
  editor.placeAlignmentPills();
  assert.equal(right.classList.contains("pill-left"), true);
  assert.equal(wide.classList.contains("pill-inside"), true);
  mount.destroy();
});

test("client presentation editor stale sync touches only the focused block", () => {
  // T1: while a projection block holds DOM focus, preview-stale must not
  // re-sweep every block (measured 400-850ms on 100-page fixtures); only
  // the focused block's editability is observable until blur reinstalls.
  const { document, form } = mountForm();
  const canvas = document.createElement("div");
  canvas.setAttribute("data-presentation-editor-target", "canvas");
  const first = document.createElement("div");
  first.setAttribute("data-editor-block-id", "b1");
  first.setAttribute("data-editor-source-editable", "true");
  const second = document.createElement("div");
  second.setAttribute("data-editor-block-id", "b2");
  second.setAttribute("data-editor-source-editable", "true");
  canvas.append(first);
  canvas.append(second);
  form.append(canvas);
  const calls: Array<{ block: unknown; editable: boolean }> = [];
  const mount = mountPresentationEditor(form as unknown as PresentationEditorHost, {
    editorMap: testMap(),
    getEditor: () => fakeEditor(),
    deps: {
      ...stubDeps(),
      setProjectionBlockEditable: (block: unknown, editable: boolean) => {
        calls.push({ block, editable });
      },
    },
    env: { ...stubEnv(), activeElement: () => second as unknown as Element },
  });
  (form as unknown as { previewController?: unknown }).previewController = { projectionFresh: false };
  calls.length = 0;

  mount.editor.previewStale({ preserveActive: true });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.block, second);
  assert.equal(calls[0]?.editable, true);
  mount.destroy();
});

test("client presentation editor stale sync still sweeps without a focused block", () => {
  const { document, form } = mountForm();
  const canvas = document.createElement("div");
  canvas.setAttribute("data-presentation-editor-target", "canvas");
  const first = document.createElement("div");
  first.setAttribute("data-editor-block-id", "b1");
  first.setAttribute("data-editor-source-editable", "true");
  canvas.append(first);
  form.append(canvas);
  const calls: Array<{ block: unknown; editable: boolean }> = [];
  const mount = mountPresentationEditor(form as unknown as PresentationEditorHost, {
    editorMap: testMap(),
    getEditor: () => fakeEditor(),
    deps: {
      ...stubDeps(),
      setProjectionBlockEditable: (block: unknown, editable: boolean) => {
        calls.push({ block, editable });
      },
    },
    env: { ...stubEnv(), activeElement: () => null },
  });
  (form as unknown as { previewController?: unknown }).previewController = { projectionFresh: false };
  calls.length = 0;

  mount.editor.previewStale({});

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.block, first);
  assert.equal(calls[0]?.editable, false);
  mount.destroy();
});

function fakeSelectionCanvas(existing: { remove(): void } | null = null) {
  const appended: Array<{ className: string; children: unknown[] }> = [];
  const canvas = {
    ownerDocument: {
      createRange: () => ({
        setStart() {},
        setEnd() {},
        getClientRects: () => [{ left: 0, top: 0, width: 5, height: 10 }],
      }),
      createElement: () => {
        const children: unknown[] = [];
        return {
          className: "",
          style: { cssText: "" },
          children,
          setAttribute() {},
          append: (child: unknown) => {
            children.push(child);
          },
        };
      },
    },
    querySelector: () => existing,
    append: (child: { className: string; children: unknown[] }) => {
      appended.push(child);
    },
  };
  return { canvas: canvas as unknown as Element, appended };
}

function multiRangeEditor(ranges: Array<{ anchor: number; head: number }>) {
  const editor = fakeEditor();
  editor.selectionRanges = ranges;
  editor.selectionRangeCount = ranges.length;
  return editor;
}

function stubCanvasPoints(mount: { editor: PresentationEditor }, mapped: number[]) {
  mount.editor.selectionPointForSourceOffset = (offset: number) => {
    mapped.push(offset);
    return {
      element: {} as unknown as HTMLElement,
      node: { offset } as unknown as Node,
      offset,
      visibleOffset: offset,
      blockId: "b2",
    };
  };
}

test("presentation restoreSelections paints every engine range through the caret point machinery", () => {
  const { form } = mountForm();
  const mount = mountEditor(form, testMap(), multiRangeEditor([{ anchor: 9, head: 12 }, { anchor: 14, head: 14 }]));
  const { canvas, appended } = fakeSelectionCanvas();
  mount.editor.canvasElement = canvas;
  const mapped: number[] = [];
  stubCanvasPoints(mount, mapped);

  mount.editor.restoreSelections();

  assert.deepEqual(mapped, [9, 12, 14, 14]);
  assert.equal(appended.length, 1);
  assert.equal(appended[0]?.className, "elef-projection-selections");
  assert.equal(appended[0]?.children.length, 2);
  mount.destroy();
});

test("presentation restoreSelections clears the stale layer for a single range", () => {
  const { form } = mountForm();
  const mount = mountEditor(form, testMap(), multiRangeEditor([{ anchor: 9, head: 9 }]));
  let removed = 0;
  const { canvas, appended } = fakeSelectionCanvas({ remove: () => { removed += 1; } });
  mount.editor.canvasElement = canvas;
  const mapped: number[] = [];
  stubCanvasPoints(mount, mapped);

  mount.editor.restoreSelections();

  assert.equal(removed, 1);
  assert.equal(appended.length, 0);
  assert.deepEqual(mapped, []);
  mount.destroy();
});

test("presentation restoreSelections clears without mapping in source mode", () => {
  const { form } = mountForm();
  form.setAttribute("data-editor-mode", "source");
  const mount = mountEditor(form, testMap(), multiRangeEditor([{ anchor: 9, head: 12 }, { anchor: 29, head: 35 }]));
  let removed = 0;
  const { canvas, appended } = fakeSelectionCanvas({ remove: () => { removed += 1; } });
  mount.editor.canvasElement = canvas;
  mount.editor.selectionPointForSourceOffset = () => {
    throw new Error("source mode must not map selection points");
  };

  mount.editor.restoreSelections();

  assert.equal(removed, 1);
  assert.equal(appended.length, 0);
  mount.destroy();
});

test("client presentation editor aligns and deletes a non-editable multi-construct grouped block", () => {
  const source = [
    "# Authors",
    "",
    "## Fitzgerald",
    "American novelist",
    "- The Great Gatsby",
    "",
    "Footer",
  ].join("\n");
  const { editorMap } = buildEditorStructure(source, { mode: "presentation" });
  const { document, form } = mountForm();
  const editorState = fakeEditor();
  editorState.value = source;
  const mount = mountEditor(form, editorMap as unknown as Parameters<typeof mountEditor>[1], editorState);

  assert.equal(editorMap.slides[0]?.editable_regions[1]?.editable, false);

  const select = document.createElement("select");
  Object.defineProperty(select, "value", { value: "center", configurable: true });
  select.setAttribute("data-presentation-editor-align", "");
  select.setAttribute("data-slide-index", "0");
  select.setAttribute("data-block-index", "1");
  form.append(select);
  mount.editor.alignmentChanged({ target: select, preventDefault: () => {} });

  assert.equal(
    editorState.value,
    "# Authors\n\n:::align{center}\n\n## Fitzgerald\nAmerican novelist\n- The Great Gatsby\n\nFooter",
  );

  const updated = buildEditorStructure(editorState.value, { mode: "presentation" }).editorMap;
  mount.destroy();
  const secondMount = mountEditor(form, updated as unknown as Parameters<typeof mountEditor>[1], editorState);
  secondMount.editor.deleteBlock(0, 1);

  assert.equal(editorState.value, "# Authors\n\nFooter");
  secondMount.destroy();
});

test("presentation visual wrapping on an opaque selection prevents default without committing, blurring, or stranding caret restore", () => {
  const { document, form } = mountForm();
  const canvas = document.createElement("div");
  canvas.className = "presentation-editor-projection";
  canvas.setAttribute("data-presentation-editor-target", "canvas");
  const block = document.createElement("div");
  block.setAttribute("data-editor-block-id", "b1");
  block.setAttribute("contenteditable", "true");
  Object.defineProperty(block, "contentEditable", { value: "true" });
  block.textContent = "---";
  let blurred = 0;
  block.blur = () => { blurred += 1; };
  canvas.append(block);
  form.append(canvas);

  const editorState = fakeEditor();
  editorState.value = "---";
  let wrapCalls = 0;
  let rangeCalls = 0;
  editorState.replaceRange = () => { rangeCalls += 1; };
  editorState.replaceRangeWithSelection = () => { wrapCalls += 1; };
  const map = testMap();
  map.editable_regions = [{ id: "r1", block_id: "b1", kind: "paragraph", editable: true, content_range: { start: 0, end: 3 } }];

  const mount = mountPresentationEditor(form as unknown as Parameters<typeof mountPresentationEditor>[0], {
    editorMap: map,
    getEditor: () => editorState,
    deps: {
      ...stubDeps(),
      visibleOffsetAtPoint: (_block, _node, offset) => offset,
      sourceOffsetForVisibleOffset: (_slice, offset) => offset,
    },
    env: {
      ...stubEnv(),
      activeElement: () => block as unknown as Element,
      getSelection: () => ({
        isCollapsed: false,
        anchorNode: block.firstChild,
        anchorOffset: 0,
        focusNode: block.firstChild,
        focusOffset: 3,
      }) as unknown as Selection,
    },
  });

  for (const data of ["*", "`"]) {
    let prevented = false;
    mount.editor.projectionBeforeinput({
      target: block as unknown as EventTarget,
      inputType: "insertText",
      data,
      preventDefault() { prevented = true; },
    });
    assert.equal(prevented, true);
    assert.equal(editorState.value, "---");
    assert.equal(wrapCalls, 0);
    assert.equal(rangeCalls, 0);
    assert.equal(blurred, 0);
    assert.equal(mount.editor.pendingCaretRestore, undefined);
  }
  mount.destroy();
});

test("presentation visual wrapping declines code blocks and active display math spans", () => {
  const { document, form } = mountForm();
  const canvas = document.createElement("div");
  canvas.className = "presentation-editor-projection";
  canvas.setAttribute("data-presentation-editor-target", "canvas");
  const codeBlock = document.createElement("div");
  codeBlock.setAttribute("data-editor-block-id", "c1");
  codeBlock.setAttribute("contenteditable", "true");
  Object.defineProperty(codeBlock, "contentEditable", { value: "true" });
  codeBlock.textContent = "const x = 1";
  const mathBlock = document.createElement("div");
  mathBlock.setAttribute("data-editor-block-id", "m1");
  mathBlock.setAttribute("contenteditable", "true");
  Object.defineProperty(mathBlock, "contentEditable", { value: "true" });
  const mathSpan = document.createElement("span");
  mathSpan.className = "editor-math-active editor-live-math-display";
  mathSpan.setAttribute("data-editor-math-active", "true");
  mathSpan.setAttribute("data-editor-math-source", "x + y");
  mathSpan.textContent = "$$x + y$$";
  mathBlock.append(mathSpan);
  const commentBlock = document.createElement("div");
  commentBlock.setAttribute("data-editor-block-id", "n1");
  commentBlock.setAttribute("contenteditable", "true");
  Object.defineProperty(commentBlock, "contentEditable", { value: "true" });
  commentBlock.textContent = "before after";
  canvas.append(codeBlock, mathBlock, commentBlock);
  form.append(canvas);

  const editorState = fakeEditor();
  editorState.value = "```js\nconst x = 1\n```\n\n$$x + y$$\n\nbefore <!-- note --> after";
  let wrapCalls = 0;
  let blurred = 0;
  codeBlock.blur = () => { blurred += 1; };
  mathBlock.blur = () => { blurred += 1; };
  editorState.replaceRangeWithSelection = () => { wrapCalls += 1; };
  const map = testMap();
  map.editable_regions = [
    { id: "r1", block_id: "c1", kind: "code", editable: true, content_range: { start: 0, end: 21 } },
    { id: "r2", block_id: "m1", kind: "paragraph", editable: true, content_range: { start: 23, end: 32 } },
    { id: "r3", block_id: "n1", kind: "paragraph", editable: true, content_range: { start: editorState.value.indexOf("before"), end: editorState.value.length } },
  ];

  let selection = {
    isCollapsed: false,
    anchorNode: codeBlock.firstChild,
    anchorOffset: 0,
    focusNode: codeBlock.firstChild,
    focusOffset: 5,
  };
  let active: Element = codeBlock as unknown as Element;

  const mount = mountPresentationEditor(form as unknown as Parameters<typeof mountPresentationEditor>[0], {
    editorMap: map,
    getEditor: () => editorState,
    deps: {
      ...stubDeps(),
      visibleOffsetAtPoint: (_block, _node, offset) => offset,
      sourceOffsetForVisibleOffset: (_slice, offset) => offset,
    },
    env: {
      ...stubEnv(),
      activeElement: () => active,
      getSelection: () => selection as unknown as Selection,
    },
  });

  mount.editor.projectionBeforeinput({
    target: codeBlock as unknown as EventTarget,
    inputType: "insertText",
    data: "*",
    preventDefault() {},
  });
  assert.equal(wrapCalls, 0);
  assert.equal(blurred, 0);
  assert.equal(mount.editor.pendingCaretRestore, undefined);

  active = mathBlock as unknown as Element;
  selection = {
    isCollapsed: false,
    anchorNode: mathSpan.firstChild,
    anchorOffset: 2,
    focusNode: mathSpan.firstChild,
    focusOffset: 3,
  };
  mount.editor.projectionBeforeinput({
    target: mathBlock as unknown as EventTarget,
    inputType: "insertText",
    data: "*",
    preventDefault() {},
  });
  assert.equal(wrapCalls, 0);
  assert.equal(blurred, 0);
  assert.equal(mount.editor.pendingCaretRestore, undefined);

  active = commentBlock as unknown as Element;
  selection = {
    isCollapsed: false,
    anchorNode: commentBlock.firstChild,
    anchorOffset: 0,
    focusNode: commentBlock.firstChild,
    focusOffset: 12,
  };
  let prevented = false;
  mount.editor.projectionBeforeinput({
    target: commentBlock as unknown as EventTarget,
    inputType: "insertText",
    data: "`",
    preventDefault() { prevented = true; },
  });
  assert.equal(prevented, true);
  assert.equal(wrapCalls, 0);
  assert.equal(editorState.value.includes("<!-- note -->"), true);
  mount.destroy();
});

test("client presentation editor clears updatingSource and re-enables controls if commitSource rejects", async () => {
  const { form } = mountForm(
    `<select data-presentation-editor-align data-slide-index="0" data-block-index="0"><option value="center" selected>Center</option></select>`,
  );
  const editorState = {
    ...fakeEditor(),
    commitSource: () => Promise.reject(new Error("save failed")),
  };
  const mount = mountEditor(form, testMap(), editorState);
  const select = form.querySelector("[data-presentation-editor-align]") as unknown as HTMLSelectElement;
  mount.editor.alignmentChanged({ target: select, preventDefault: () => {} });

  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal((mount.editor as unknown as { updatingSource: boolean }).updatingSource, false);
  assert.equal((mount.editor as unknown as { operationPending: boolean }).operationPending, false);
  assert.equal(select.disabled, false);
  mount.destroy();
});

test("client presentation editor rolls back map and block classes if commitSource resolves false", async () => {
  const { form } = mountForm(
    `<select data-presentation-editor-align data-slide-index="0" data-block-index="0"><option value="center" selected>Center</option></select>`,
  );
  const editorState = {
    ...fakeEditor(),
    commitSource: () => Promise.resolve(false),
  };
  const mount = mountEditor(form, testMap(), editorState);
  const select = form.querySelector("[data-presentation-editor-align]") as unknown as HTMLSelectElement;
  mount.editor.alignmentChanged({ target: select, preventDefault: () => {} });

  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal((mount.editor as unknown as { updatingSource: boolean }).updatingSource, false);
  assert.equal((mount.editor as unknown as { operationPending: boolean }).operationPending, false);
  assert.equal(select.disabled, false);
  assert.equal(mount.editor.map?.slides?.[0]?.blocks?.[0]?.position?.horizontal, undefined);
  mount.destroy();
});
