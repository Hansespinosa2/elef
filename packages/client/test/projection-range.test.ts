import { test } from "node:test";
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { EditorState } from "@codemirror/state";
import { history, undo } from "@codemirror/commands";
import { projectMarkdownComments } from "@elef/work-model/document-map";
import { canSkipCommentProjectionForPlainTextChange, canSkipCommentProjectionForPlainTextEdit, expandProjectionRangeToComments, preserveProjectionComments, projectionRangeCrossesHiddenComment, projectionRangeEdit, projectionWrapSelection } from "../src/session/projection_range.js";

test("ordinary visual text changes can skip the document-wide comment projection", () => {
  const source = "This is ordinary editable text.";
  assert.equal(canSkipCommentProjectionForPlainTextEdit(source, { from: 16, to: 16, insert: "X" }), true);
  assert.equal(canSkipCommentProjectionForPlainTextChange(source, { from: 16, to: 17, insert: "" }), true);
  assert.equal(canSkipCommentProjectionForPlainTextChange("left<! --right", { from: 7, to: 8, insert: "" }), false);
  assert.equal(canSkipCommentProjectionForPlainTextChange(source, { from: 1, to: 2, insert: "" }), false);
});

function fixture(reversed = false, sameBlock = false) {
  const { document } = parseHTML(`<main><div data-editor-block-id="a" contenteditable="true">First</div><div data-editor-block-id="${sameBlock ? "a" : "b"}" contenteditable="true">Last</div></main>`);
  const root = document.querySelector("main") as unknown as Element;
  const blocks = [...root.children] as HTMLElement[];
  const first = blocks[0]?.firstChild as Node;
  const last = blocks[1]?.firstChild as Node;
  const selection = {
    isCollapsed: false, anchorNode: reversed ? last : first, anchorOffset: reversed ? 2 : 3,
    focusNode: reversed ? first : last, focusOffset: reversed ? 3 : 2,
  } as unknown as Selection;
  const offset = (block: HTMLElement, _node: Node, position: number) => (block === blocks[0] ? 0 : 7) + position;
  return { root, selection, offset };
}

for (const reversed of [false, true]) {
  test(`cross-block deletion replaces the canonical source range and undoes intact (${reversed ? "backward" : "forward"})`, () => {
    const { root, selection, offset } = fixture(reversed);
    const edit = projectionRangeEdit({ inputType: "deleteContentBackward", preventDefault() {} }, root, selection, offset);
    assert.deepEqual(edit, { from: 3, to: 9, insert: "" });
    let state = EditorState.create({ doc: "First\n\nLast", extensions: [history()] });
    state = state.update({ changes: edit ?? [], userEvent: "input" }).state;
    assert.equal(state.doc.toString(), "First");
    assert.equal(undo({ state, dispatch(transaction) { state = transaction.state; } }), true);
    assert.equal(state.doc.toString(), "First\n\nLast");
  });
}

test("cross-page fragments of the same source block still use one source range", () => {
  const { root, selection, offset } = fixture(false, true);
  assert.deepEqual(projectionRangeEdit({ inputType: "insertText", data: "X", preventDefault() {} }, root, selection, offset), { from: 3, to: 9, insert: "X" });
});

test("cross-block clipboard replacement keeps the plain source text", () => {
  const { root, selection, offset } = fixture();
  const edit = projectionRangeEdit({
    inputType: "insertFromPaste", preventDefault() {},
    dataTransfer: { getData: () => "One\n\nTwo" },
  }, root, selection, offset);
  assert.deepEqual(edit, { from: 3, to: 9, insert: "One\n\nTwo" });
});

test("cross-block visual edits can detect hidden comment source in their mapped range", () => {
  const source = "First\n\n<!-- draft -->\n\nLast";
  assert.equal(projectionRangeCrossesHiddenComment(source, 0, 5), false);
  assert.equal(projectionRangeCrossesHiddenComment(source, 3, source.indexOf("Last") + 2), true);
  assert.equal(projectionRangeCrossesHiddenComment("```md\n<!-- literal -->\n```", 0, 30), false);
});

test("ordinary collapsed text edits use the bounded comment-projection fast path", () => {
  const source = `${"ordinary editable words ".repeat(200)}<!-- hidden note -->`;
  const edit = { from: 2402, to: 2402, insert: " more text" };
  assert.equal(canSkipCommentProjectionForPlainTextEdit(source, edit), true);
  assert.strictEqual(preserveProjectionComments(source, edit), edit);
  const wordEndEdit = { from: source.indexOf("words") + "words".length, to: source.indexOf("words") + "words".length, insert: " more" };
  assert.equal(canSkipCommentProjectionForPlainTextEdit(source, wordEndEdit), true);
  assert.strictEqual(preserveProjectionComments(source, wordEndEdit), wordEndEdit);

  const note = "before<!-- hidden -->after";
  assert.equal(canSkipCommentProjectionForPlainTextEdit(note, { from: 6, to: 6, insert: "word" }), false);
  assert.equal(canSkipCommentProjectionForPlainTextEdit("one\ntwo", { from: 4, to: 4, insert: "word" }), false);
  assert.equal(canSkipCommentProjectionForPlainTextEdit(note, { from: 6, to: 6, insert: "--" }), false);
  assert.equal(canSkipCommentProjectionForPlainTextEdit("    <!-- literal code -->", { from: 1, to: 1, insert: "word" }), false);
  const maximumListMarker = "123456789. item\n\n           <!-- note -->";
  assert.equal(canSkipCommentProjectionForPlainTextEdit(maximumListMarker, { from: 5, to: 5, insert: "0" }), false);
});

test("cross-block edits keep comments and replace the selected visible text", () => {
  const source = "Before <!-- draft --> after";
  const edit = preserveProjectionComments(source, { from: 0, to: source.length, insert: "rewritten" });
  assert.equal(`${source.slice(0, edit.from)}${edit.insert}${source.slice(edit.to)}`, "rewritten<!-- draft -->");
});

test("a zero-width comment opener beside a retained note stays visible and separate", () => {
  const source = "before<!-- note -->after";
  const at = source.indexOf("<!--");
  const edit = preserveProjectionComments(source, { from: at, to: at, insert: "<!--" });
  const result = `${source.slice(0, edit.from)}${edit.insert}${source.slice(edit.to)}`;
  assert.equal(result, "before\\<!--<!-- note -->after");
  assert.equal(projectMarkdownComments(result).sourceCommentRanges.length, 1);
  assert.doesNotMatch(projectMarkdownComments(result).text, /note/);
});

test("collapsed backslash insertions keep an adjacent hidden comment unescaped", () => {
  const source = "before<!-- note -->after";
  const at = source.indexOf("<!--");
  const oddEdit = preserveProjectionComments(source, { from: at, to: at, insert: "\\" });
  const oddResult = source.slice(0, oddEdit.from) + oddEdit.insert + source.slice(oddEdit.to);
  assert.equal(oddResult, "before\\\\<!-- note -->after");
  assert.equal(projectMarkdownComments(oddResult).text, "before\\\\after");

  const evenEdit = preserveProjectionComments(source, { from: at, to: at, insert: "\\\\" });
  const evenResult = source.slice(0, evenEdit.from) + evenEdit.insert + source.slice(evenEdit.to);
  assert.equal(evenResult, "before\\\\<!-- note -->after");
  assert.equal(projectMarkdownComments(evenResult).text, "before\\\\after");
});

test("comment-containing adjacent pastes preserve odd and even trailing backslash parity", () => {
  const source = "before <!-- note --> after";
  const at = source.indexOf("<!--");
  const oddPaste = "paste <!-- authored -->\\";
  const oddEdit = preserveProjectionComments(source, { from: at, to: at, insert: oddPaste });
  const oddResult = source.slice(0, oddEdit.from) + oddEdit.insert + source.slice(oddEdit.to);
  const oddProjection = projectMarkdownComments(oddResult);
  assert.equal(oddResult, "before paste <!-- authored -->\\\\<!-- note --> after");
  assert.equal(oddProjection.sourceCommentRanges.length, 2);
  assert.doesNotMatch(oddProjection.text, /note|authored/);

  const evenPaste = "paste <!-- authored -->\\\\";
  const evenEdit = preserveProjectionComments(source, { from: at, to: at, insert: evenPaste });
  const evenResult = source.slice(0, evenEdit.from) + evenEdit.insert + source.slice(evenEdit.to);
  const evenProjection = projectMarkdownComments(evenResult);
  assert.equal(evenResult, "before paste <!-- authored -->\\\\<!-- note --> after");
  assert.equal(evenProjection.sourceCommentRanges.length, 2);
  assert.doesNotMatch(evenProjection.text, /note|authored/);
});

test("edits that form a comment opener across the left boundary keep the later note separate", () => {
  const replacementSource = "a<!x<!-- note -->";
  const x = replacementSource.indexOf("x");
  const replacement = preserveProjectionComments(replacementSource, { from: x, to: x + 1, insert: "--" });
  const replacementResult = replacementSource.slice(0, replacement.from) + replacement.insert + replacementSource.slice(replacement.to);
  const replacementProjection = projectMarkdownComments(replacementResult);
  assert.equal(replacementResult, "a\\<!--<!-- note -->");
  assert.equal(replacementProjection.sourceCommentRanges.length, 1);
  assert.doesNotMatch(replacementProjection.text, /note/);

  const insertionSource = "a<!x<!-- note -->";
  const insertion = preserveProjectionComments(insertionSource, { from: insertionSource.indexOf("x"), to: insertionSource.indexOf("x"), insert: "--" });
  const insertionResult = insertionSource.slice(0, insertion.from) + insertion.insert + insertionSource.slice(insertion.to);
  const insertionProjection = projectMarkdownComments(insertionResult);
  assert.equal(insertionResult, "a\\<!--x<!-- note -->");
  assert.equal(insertionProjection.sourceCommentRanges.length, 1);
  assert.doesNotMatch(insertionProjection.text, /note/);
});

test("a formed comment that closes before a retained note remains a comment", () => {
  const source = "a<!x content --> visible <!-- note -->";
  const x = source.indexOf("x");
  const edit = preserveProjectionComments(source, { from: x, to: x + 1, insert: "--" });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);
  const projection = projectMarkdownComments(result);

  assert.equal(result, "a<!-- content --> visible <!-- note -->");
  assert.equal(projection.sourceCommentRanges.length, 2);
  assert.match(projection.text, /visible/);
  assert.doesNotMatch(projection.text, /content|note/);
});

test("pasting text with an incomplete comment opener preserves the whole insertion", () => {
  const source = "before<!-- note -->after";
  const at = source.indexOf("<!--");
  const edit = preserveProjectionComments(source, { from: at, to: at, insert: "text<!--" });
  assert.deepEqual(edit, { from: at, to: at, insert: "text\\<!--", insertedLength: 9 });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);
  assert.equal(projectMarkdownComments(result).text, "beforetext\\<!--after");
});

test("typing a comment opener incrementally beside a note keeps it separate", () => {
  let source = "before<!-- note -->after";
  for (const character of "<!--") {
    const at = source.indexOf("<!-- note -->");
    const edit = preserveProjectionComments(source, { from: at, to: at, insert: character });
    source = `${source.slice(0, edit.from)}${edit.insert}${source.slice(edit.to)}`;
  }
  assert.equal(source, "before\\<!--<!-- note -->after");
  assert.equal(projectMarkdownComments(source).sourceCommentRanges.length, 1);
  assert.equal(projectMarkdownComments(source).text, "before\\<!--after");
});

test("retained comments stay hidden after inserted text ends in a backslash", () => {
  const source = "before <!-- note --> after";
  const edit = preserveProjectionComments(source, { from: 0, to: source.length, insert: "rewritten\\" });
  const result = `${source.slice(0, edit.from)}${edit.insert}${source.slice(edit.to)}`;
  assert.equal(result, "rewritten\\\\<!-- note -->");
  assert.equal(projectMarkdownComments(result).text, "rewritten\\\\");
});

test("edit endpoints inside a hidden comment expand to its boundaries", () => {
  const source = "left <!-- multiline\n note --> right";
  const hidden = source.indexOf("<!--");
  const end = source.indexOf("-->") + 3;
  const range = expandProjectionRangeToComments(source, hidden + 4, end - 3);
  assert.deepEqual(range, { from: hidden, to: end });

  const edit = preserveProjectionComments(source, { from: hidden + 4, to: end - 3, insert: "changed" });
  const result = `${source.slice(0, edit.from)}${edit.insert}${source.slice(edit.to)}`;
  assert.equal(result, "left changed<!-- multiline\n note --> right");
  assert.equal((result.match(/<!--/g) ?? []).length, 1);
});

test("cross-block edits preserve full multiline comment source and repeated notes", () => {
  const multiline = "> before <!-- note\n> hidden --> after";
  const multilineEdit = preserveProjectionComments(multiline, { from: 0, to: multiline.length, insert: "rewritten" });
  const multilineResult = `${multiline.slice(0, multilineEdit.from)}${multilineEdit.insert}${multiline.slice(multilineEdit.to)}`;
  assert.equal(multilineResult, "rewritten\n> <!-- note\n> hidden -->");
  assert.equal(projectMarkdownComments(multilineResult).text.trim(), "rewritten");

  const repeated = "a<!-- note -->b<!-- note -->c";
  const repeatedEdit = preserveProjectionComments(repeated, { from: 0, to: repeated.length, insert: "rewritten" });
  const repeatedResult = `${repeated.slice(0, repeatedEdit.from)}${repeatedEdit.insert}${repeated.slice(repeatedEdit.to)}`;
  assert.equal(repeatedResult, "rewritten<!-- note --><!-- note -->");
  assert.equal((repeatedResult.match(/<!-- note -->/g) ?? []).length, 2);
});

test("completed authored comments stay hidden when an edit also retains crossed comments", () => {
  const source = "before text <!-- old --> middle <!-- retained --> after";
  const edit = preserveProjectionComments(source, {
    from: 7,
    to: 24,
    insert: "new <!-- authored -->"
  });
  const result = `${source.slice(0, edit.from)}${edit.insert}${source.slice(edit.to)}`;

  assert.match(result, /new <!-- authored -->/);
  assert.doesNotMatch(result, /new \\<!-- authored -->/);
  assert.doesNotMatch(projectMarkdownComments(result).text, /authored|old|retained/);
});

test("an inserted unclosed comment opener stays visible beside a retained note", () => {
  const source = "before <!-- note --> after";
  const inserted = "rewritten <!--";
  const edit = preserveProjectionComments(source, { from: 0, to: source.length, insert: inserted });
  const result = `${source.slice(0, edit.from)}${edit.insert}${source.slice(edit.to)}`;
  assert.equal(result, "rewritten \\<!--<!-- note -->");
  assert.equal(edit.insertedLength, "rewritten \\<!--".length);
  assert.equal(projectMarkdownComments(result).text, "rewritten \\<!--");
});

test("retained notes stay outside newly opened fences while code comments stay literal", () => {
  const source = "Before\n\n<!-- secret -->\n\nAfter";
  const edit = preserveProjectionComments(source, { from: 0, to: source.length, insert: "```html\n" });
  const result = `${source.slice(0, edit.from)}${edit.insert}${source.slice(edit.to)}`;
  assert.equal(result, "```html\n```\n<!-- secret -->");
  assert.equal(projectMarkdownComments(result).text, "```html\n```\n");

  const codeInsertion = "```html\n<!-- authored literal";
  const codeEdit = preserveProjectionComments(source, { from: 0, to: source.length, insert: codeInsertion });
  const codeResult = `${source.slice(0, codeEdit.from)}${codeEdit.insert}${source.slice(codeEdit.to)}`;
  assert.equal(codeResult, "```html\n<!-- authored literal\n```\n<!-- secret -->");
  assert.equal(projectMarkdownComments(codeResult).text, "```html\n<!-- authored literal\n```\n");

  const quoted = preserveProjectionComments(source, { from: 0, to: source.length, insert: "> ```html\n" });
  const quotedResult = `${source.slice(0, quoted.from)}${quoted.insert}${source.slice(quoted.to)}`;
  assert.equal(quotedResult, "> ```html\n> ```\n<!-- secret -->");
  assert.equal(projectMarkdownComments(quotedResult).text, "> ```html\n> ```\n");
})

test("repairing one exposed note keeps every other retained note hidden", () => {
  const source = "a`b<!-- first -->c\n\nD<!-- second ` -->z";
  assert.equal(projectMarkdownComments(source).sourceCommentRanges.length, 2);

  const edit = preserveProjectionComments(source, {
    from: source.indexOf("\n\n"),
    to: source.indexOf("D") + 1,
    insert: "` ",
  });
  const result = `${source.slice(0, edit.from)}${edit.insert}${source.slice(edit.to)}`;
  const projected = projectMarkdownComments(result);

  assert.equal(projected.sourceCommentRanges.length, 2);
  assert.doesNotMatch(projected.text, /first|second/);
});

test("an unclosed pasted fence is closed before a retained note even when it contains literal comments", () => {
  const source = "After<!-- draft -->tail";
  const insertion = "```html\n<!-- literal -->\n";
  const edit = preserveProjectionComments(source, { from: 0, to: 0, insert: insertion });
  const result = `${source.slice(0, edit.from)}${edit.insert}${source.slice(edit.to)}`;

  assert.equal(result, `${insertion}` + "```\n" + source);
  assert.equal(projectMarkdownComments(result).sourceCommentRanges.length, 1);
  assert.doesNotMatch(projectMarkdownComments(result).text, /draft/);
});

test("an incomplete comment opener pasted into fenced code stays literal beside a later note", () => {
  const source = "```md\nabcxyz\n```\n<!-- later note -->";
  const at = source.indexOf("y");
  const edit = preserveProjectionComments(source, { from: at, to: at + 1, insert: "<!--" });
  const result = `${source.slice(0, edit.from)}${edit.insert}${source.slice(edit.to)}`;

  assert.equal(result, "```md\nabcx<!--z\n```\n<!-- later note -->");
  assert.equal(projectMarkdownComments(result).sourceCommentRanges.length, 1);
  assert.match(projectMarkdownComments(result).text, /abcx<!--z/);
  assert.doesNotMatch(projectMarkdownComments(result).text, /later note/);
});

test("a comment opener formed while replacing text cannot consume a retained note's closer", () => {
  const source = "a<!X--visible\n\n<!-- note -->b\n\nB";
  const from = source.indexOf("X");
  const edit = preserveProjectionComments(source, { from, to: source.length, insert: "--" });
  const result = `${source.slice(0, edit.from)}${edit.insert}${source.slice(edit.to)}`;

  assert.equal(projectMarkdownComments(result).sourceCommentRanges.length, 1);
  assert.match(projectMarkdownComments(result).text, /\\<!--/);
  assert.doesNotMatch(projectMarkdownComments(result).text, /note/);
});

test("fence preparation uses the unchanged prefix around an adjacent note", () => {
  const inlineSource = "before<!-- note -->after";
  const at = inlineSource.indexOf("<!--");
  const inlineEdit = preserveProjectionComments(inlineSource, { from: at, to: at, insert: "```" });
  const inlineResult = `${inlineSource.slice(0, inlineEdit.from)}${inlineEdit.insert}${inlineSource.slice(inlineEdit.to)}`;
  assert.equal(inlineEdit.insert, "```");
  assert.equal(projectMarkdownComments(inlineResult).sourceCommentRanges.length, 1);

  const blockSource = "before\n<!-- note -->after";
  const blockAt = blockSource.indexOf("<!--");
  const blockEdit = preserveProjectionComments(blockSource, { from: blockAt, to: blockAt, insert: "```html\n" });
  const blockResult = `${blockSource.slice(0, blockEdit.from)}${blockEdit.insert}${blockSource.slice(blockEdit.to)}`;
  assert.equal(blockEdit.insert, "```html\n```\n");
  assert.equal(projectMarkdownComments(blockResult).sourceCommentRanges.length, 1);
});

test("retained notes stay hidden beside unmatched inline code and indented code edits", () => {
  const source = "Before\n\n<!-- secret ` note -->\n\nAfter";
  const inline = preserveProjectionComments(source, { from: 0, to: source.length, insert: "rewritten `" });
  const inlineResult = `${source.slice(0, inline.from)}${inline.insert}${source.slice(inline.to)}`;
  assert.equal(projectMarkdownComments(inlineResult).sourceCommentRanges.length, 1);
  assert.doesNotMatch(projectMarkdownComments(inlineResult).text, /secret/);

  const indented = preserveProjectionComments(source, { from: 0, to: source.length, insert: "    <!-- authored literal" });
  const indentedResult = `${source.slice(0, indented.from)}${indented.insert}${source.slice(indented.to)}`;
  assert.match(indentedResult, /    <!-- authored literal\n<!-- secret/);
  assert.equal(projectMarkdownComments(indentedResult).sourceCommentRanges.length, 1);
  assert.doesNotMatch(projectMarkdownComments(indentedResult).text, /secret/);
});

test("comment openers typed or pasted inside fenced code remain literal", () => {
  const source = "```md\ntext\n```\n<!-- retained note -->";
  const insertionPoint = source.indexOf("text") + "text".length;
  const paste = preserveProjectionComments(source, { from: insertionPoint, to: insertionPoint, insert: "<!--" });
  const pastedSource = source.slice(0, paste.from) + paste.insert + source.slice(paste.to);
  assert.equal(pastedSource, "```md\ntext<!--\n```\n<!-- retained note -->");
  assert.equal(projectMarkdownComments(pastedSource).sourceCommentRanges.length, 1);
  assert.match(projectMarkdownComments(pastedSource).text, /text<!--/);

  let typedSource = source;
  for (const [index, character] of Array.from("<!--").entries()) {
    const at = insertionPoint + index;
    const edit = preserveProjectionComments(typedSource, { from: at, to: at, insert: character });
    typedSource = typedSource.slice(0, edit.from) + edit.insert + typedSource.slice(edit.to);
  }
  assert.equal(typedSource, pastedSource);
  assert.equal(projectMarkdownComments(typedSource).sourceCommentRanges.length, 1);
});

test("an inserted character cannot complete a comment opener into a retained note", () => {
  const source = "a<-- visible <!-- note -->b";
  const edit = preserveProjectionComments(source, { from: 2, to: 2, insert: "!" });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);
  assert.equal(result, "a\\<!-- visible <!-- note -->b");
  assert.equal(projectMarkdownComments(result).sourceCommentRanges.length, 1);
  assert.match(projectMarkdownComments(result).text, /visible/);

  const authored = "a<-- visible --> suffix <!-- note -->b";
  const authoredEdit = preserveProjectionComments(authored, { from: 2, to: 2, insert: "!" });
  const authoredResult = authored.slice(0, authoredEdit.from) + authoredEdit.insert + authored.slice(authoredEdit.to);
  assert.equal(authoredResult, "a<!-- visible --> suffix <!-- note -->b");
  assert.equal(projectMarkdownComments(authoredResult).sourceCommentRanges.length, 2);
});

test("noncancelable compositions and selections outside the projection never commit", () => {
  const { root, selection, offset } = fixture();
  assert.equal(projectionRangeEdit({ inputType: "insertCompositionText", data: "字", cancelable: false, preventDefault() {} }, root, selection, offset), null);
  assert.equal(projectionRangeEdit({ inputType: "deleteContentForward", preventDefault() {} }, root.ownerDocument.createElement("aside"), selection, offset), null);
});

test("visual selections map both directions for Markdown wrapping", () => {
  for (const reversed of [false, true]) {
    const { root, selection, offset } = fixture(reversed);
    const edit = projectionWrapSelection({ inputType: "insertText", data: "*", preventDefault() {} }, root, selection, offset);
    assert.deepEqual(edit, { from: 3, to: 9, anchor: reversed ? 9 : 3, head: reversed ? 3 : 9, marker: "*" });
    assert.equal(projectionWrapSelection({ inputType: "insertCompositionText", data: "*", preventDefault() {} }, root, selection, offset), null);
  }
});

test("visual wrapping shifts a touched hidden-note boundary away from the selected range", () => {
  const source = "a<!--n-->bc";
  const commentStart = source.indexOf("<!--");
  const commentEnd = source.indexOf("-->") + "-->".length;

  assert.equal(projectionRangeCrossesHiddenComment(source, commentStart, source.length), false);
  assert.deepEqual(expandProjectionRangeToComments(source, commentStart, source.length), {
    from: commentEnd,
    to: source.length,
  });
  assert.equal(projectionRangeCrossesHiddenComment(source, 0, source.length), true);

  const trailingNote = "bc<!--n-->";
  const trailingNoteStart = trailingNote.indexOf("<!--");
  assert.equal(projectionRangeCrossesHiddenComment(trailingNote, 0, trailingNote.length), false);
  assert.deepEqual(expandProjectionRangeToComments(trailingNote, 0, trailingNote.length), {
    from: 0,
    to: trailingNoteStart,
  });
});

test("visual wrapping declines code, math, and cross-cell table ranges while allowing single-cell wrapping", () => {
  const { document } = parseHTML(
    `<main>` +
      `<div data-editor-block-id="code" contenteditable="true"><pre><code>const x = 1</code></pre></div>` +
      `<div data-editor-block-id="math" contenteditable="true">` +
        `<span data-elef-math-source="a+b">a+b</span>` +
        `<span class="editor-reveal-math">c+d</span>` +
        `<span class="katex">x^2</span>` +
        `<span data-editor-math-source="y" class="editor-math-active">$y$</span>` +
      `</div>` +
      `<div data-editor-block-id="table" contenteditable="true"><table><tbody><tr>` +
        `<td>alpha</td><td>beta</td>` +
      `</tr></tbody></table></div>` +
    `</main>`,
  );
  const root = document.querySelector("main") as unknown as Element;
  const offset = (_block: HTMLElement, _node: Node, position: number) => position;

  const codeText = root.querySelector("pre code")!.firstChild as Node;
  assert.equal(projectionWrapSelection(
    { inputType: "insertText", data: "*", preventDefault() {} },
    root,
    { isCollapsed: false, anchorNode: codeText, anchorOffset: 0, focusNode: codeText, focusOffset: 5 } as unknown as Selection,
    offset,
  ), null);

  for (const selector of ["[data-elef-math-source]", ".editor-reveal-math", ".katex", ".editor-math-active"]) {
    const mathText = root.querySelector(selector)!.firstChild as Node;
    assert.equal(projectionWrapSelection(
      { inputType: "insertText", data: "*", preventDefault() {} },
      root,
      { isCollapsed: false, anchorNode: mathText, anchorOffset: 0, focusNode: mathText, focusOffset: 2 } as unknown as Selection,
      offset,
    ), null, `expected ${selector} to decline visual wrapping`);
  }

  const cells = [...root.querySelectorAll("td")];
  const cellA = cells[0]!.firstChild as Node;
  const cellB = cells[1]!.firstChild as Node;
  assert.equal(projectionWrapSelection(
    { inputType: "insertText", data: "*", preventDefault() {} },
    root,
    { isCollapsed: false, anchorNode: cellA, anchorOffset: 0, focusNode: cellB, focusOffset: 4 } as unknown as Selection,
    offset,
  ), null);

  const tableBlock = root.querySelector('[data-editor-block-id="table"]') as Node;
  assert.equal(projectionWrapSelection(
    { inputType: "insertText", data: "*", preventDefault() {} },
    root,
    { isCollapsed: false, anchorNode: tableBlock, anchorOffset: 0, focusNode: cellA, focusOffset: 3 } as unknown as Selection,
    offset,
  ), null);

  assert.deepEqual(projectionWrapSelection(
    { inputType: "insertText", data: "*", preventDefault() {} },
    root,
    { isCollapsed: false, anchorNode: cellA, anchorOffset: 0, focusNode: cellA, focusOffset: 5 } as unknown as Selection,
    offset,
  ), { from: 0, to: 5, anchor: 0, head: 5, marker: "*" });
});

test("collapsed code marker insertions cannot expose an adjacent hidden note", () => {
  const tick = String.fromCharCode(96);
  const source = "before<!-- " + tick + "note" + tick + " -->after";
  const at = source.indexOf("<!--");
  const edit = preserveProjectionComments(source, { from: at, to: at, insert: tick });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);
  assert.equal(projectMarkdownComments(result).sourceCommentRanges.length, 1);
  assert.doesNotMatch(projectMarkdownComments(result).text, /note/);
});

test("an unmatched code marker inserted before a note stays visible while the note remains hidden", () => {
  const tick = String.fromCharCode(96);
  const source = "a cd<!-- note " + tick + " --> tail";
  const edit = preserveProjectionComments(source, { from: 2, to: 4, insert: tick });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);
  const projected = projectMarkdownComments(result);

  assert.equal(projected.sourceCommentRanges.length, 1);
  assert.equal(projected.text, "a \\" + tick + " tail");
});

test("inline fence length runs use the source prefix before a retained note", () => {
  for (const marker of ["```", "~~~"]) {
    const source = `a cd<!-- secret ${marker} --> tail`;
    const edit = preserveProjectionComments(source, { from: 2, to: 4, insert: marker });
    const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);
    const projected = projectMarkdownComments(result);

    assert.equal(projected.sourceCommentRanges.length, 1, marker);
    assert.doesNotMatch(projected.text, /secret/, marker);
  }
});

test("inline delimiter edits keep a later note hidden across whitespace", () => {
  const tick = String.fromCharCode(96);
  const source = "before <!-- secret " + tick + " note --> after";
  const edit = preserveProjectionComments(source, { from: 0, to: 6, insert: tick });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);
  const projected = projectMarkdownComments(result);

  assert.equal(result, "\\" + tick + source.slice(6));
  assert.equal(projected.sourceCommentRanges.length, 1);
  assert.doesNotMatch(projected.text, /secret/);

  const collapsed = preserveProjectionComments(source, { from: 6, to: 6, insert: tick });
  const collapsedResult = source.slice(0, collapsed.from) + collapsed.insert + source.slice(collapsed.to);
  const collapsedProjection = projectMarkdownComments(collapsedResult);
  assert.equal(collapsedProjection.sourceCommentRanges.length, 1);
  assert.doesNotMatch(collapsedProjection.text, /secret/);
});

test("a retained note cannot close an inline-code span left by deletion", () => {
  const tick = String.fromCharCode(96);
  const source = tick + "a" + tick + " cd<!-- note " + tick + " --> tail";
  const edit = preserveProjectionComments(source, { from: 2, to: 6, insert: "" });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);
  const projected = projectMarkdownComments(result);

  assert.equal(result, tick + "a" + tick + "<!-- note " + tick + " --> tail");
  assert.equal(projected.sourceCommentRanges.length, 1);
  assert.doesNotMatch(projected.text, /note/);
});

test("a retained note stays hidden when an inline opener contains multiple backticks", () => {
  const tick = String.fromCharCode(96);
  const source = `a${tick}${tick} b<!-- draft ${tick} here -->c tail`;
  const from = source.indexOf("c tail");
  const edit = preserveProjectionComments(source, { from, to: source.length, insert: tick + tick });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);
  const projected = projectMarkdownComments(result);

  assert.ok(result.startsWith(`a\\${tick}\\${tick} b`));
  assert.equal(projected.sourceCommentRanges.length, 1);
  assert.doesNotMatch(projected.text, /draft/);
});

test("a new code-span closer cannot expose a previously hidden note", () => {
  const tick = String.fromCharCode(96);
  const source = `a ${tick}b <!-- note --> c tail`;
  const edit = preserveProjectionComments(source, { from: source.length, to: source.length, insert: tick });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);
  const projected = projectMarkdownComments(result);

  assert.equal(edit.from, 2);
  assert.equal(result, `a \\${tick}b <!-- note --> c tail${tick}`);
  assert.equal(projected.sourceCommentRanges.length, 1);
  assert.doesNotMatch(projected.text, /note/);
  assert.match(projected.text, /tail/);
});

test("deleting visible code before a later note cannot expose its text", () => {
  const tick = String.fromCharCode(96);
  const source = tick + "a" + tick + " cd <!-- note " + tick + " --> tail";
  const commentStart = source.indexOf("<!--");
  const edit = preserveProjectionComments(source, { from: 1, to: commentStart, insert: "cd " });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);
  const projected = projectMarkdownComments(result);

  assert.equal(projected.sourceCommentRanges.length, 1);
  assert.doesNotMatch(projected.text, /note/);
});

test("deleting all inline-code content beside a later note leaves no visible delimiters", () => {
  const tick = String.fromCharCode(96);
  const source = tick + "a" + tick + " cd <!-- note " + tick + " --> tail";
  const edit = preserveProjectionComments(source, { from: 1, to: 4, insert: "" });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);
  const projected = projectMarkdownComments(result);

  assert.equal(result, "cd <!-- note " + tick + " --> tail");
  assert.equal(projected.sourceCommentRanges.length, 1);
  assert.equal(projected.text.replace(/[ \t]+/g, " "), "cd tail");
});

test("a closing backtick is not expanded as a new empty inline-code span", () => {
  const source = "`a`b` cd <!-- note -->";
  const edit = preserveProjectionComments(source, { from: 3, to: 5, insert: "" });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);

  assert.equal(result, "`a` cd <!-- note -->");
  assert.equal(projectMarkdownComments(result).sourceCommentRanges.length, 1);
});

test("deleting a code span that contains a shorter backtick run keeps following text visible", () => {
  const source = "``a`b``cd <!-- note ` --> tail";
  const edit = preserveProjectionComments(source, { from: 2, to: 5, insert: "" });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);
  const projected = projectMarkdownComments(result);

  assert.equal(result, "cd <!-- note ` --> tail");
  assert.equal(projected.sourceCommentRanges.length, 1);
  assert.equal(projected.text, "cd  tail");
});

test("deleting a code span through an adjacent hidden comment preserves the note", () => {
  const source = "`a`<!-- note -->";
  const edit = preserveProjectionComments(source, { from: 1, to: source.length, insert: "" });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);

  assert.equal(result, "<!-- note -->");
  assert.equal(projectMarkdownComments(result).text, "");
});

test("inline-looking text in fenced code is not treated as an empty inline span", () => {
  const source = "```md\n`a` cd\n```\n<!-- note -->";
  const from = source.indexOf("a");
  const to = source.indexOf("cd");
  const edit = preserveProjectionComments(source, { from, to, insert: "" });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);

  assert.equal(result, "```md\n`cd\n```\n<!-- note -->");
  assert.equal(projectMarkdownComments(result).sourceCommentRanges.length, 1);
});

test("an unrelated later note does not cancel inserted inline formatting", () => {
  const tick = String.fromCharCode(96);
  const source = "Before\n\nword" + tick + "<!-- note -->";
  const edit = preserveProjectionComments(source, { from: 0, to: 8, insert: tick });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);
  const projected = projectMarkdownComments(result);

  assert.equal(result, tick + "word" + tick + "<!-- note -->");
  assert.equal(projected.sourceCommentRanges.length, 1);
  assert.equal(projected.text, tick + "word" + tick);
});

test("deleting text before a note keeps its opener unescaped", () => {
  const source = "a\\x<!-- note -->";
  const from = source.indexOf("x");
  const edit = preserveProjectionComments(source, { from, to: from + 1, insert: "" });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);
  assert.equal(result, "a\\\\<!-- note -->");
  assert.equal(projectMarkdownComments(result).text, "a\\\\");
});

test("deleting Markdown punctuation cannot expose a later note", () => {
  const source = "`a`\n\ncd <!-- note ` --> tail";
  const edit = preserveProjectionComments(source, { from: 2, to: 7, insert: "" });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);

  assert.equal(projectMarkdownComments(result).sourceCommentRanges.length, 1);
  assert.doesNotMatch(projectMarkdownComments(result).text, /note/);
});

test("an edit that creates a code fence cannot turn a retained note into code text", () => {
  const source = "`a` cd <!-- secret --> tail";
  const edit = preserveProjectionComments(source, { from: 1, to: 2, insert: "`" });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);

  assert.equal(projectMarkdownComments(result).sourceCommentRanges.length, 1);
  assert.doesNotMatch(projectMarkdownComments(result).text, /secret/);
});

test("inserting a newline before a retained fence marker keeps its note hidden", () => {
  const source = "before```html\n<!-- secret -->";
  const edit = preserveProjectionComments(source, { from: "before".length, to: "before".length, insert: "\n" });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);

  assert.equal(projectMarkdownComments(result).sourceCommentRanges.length, 1);
  assert.doesNotMatch(projectMarkdownComments(result).text, /secret/);
});

test("deleting a character cannot turn two backticks into a fence around a retained note", () => {
  const source = "``X`\n<!-- retained note -->\nvisible";
  const edit = preserveProjectionComments(source, { from: 2, to: 3, insert: "" });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);

  assert.equal(projectMarkdownComments(result).sourceCommentRanges.length, 1);
  assert.doesNotMatch(projectMarkdownComments(result).text, /retained note/);
});

test("deleting a character cannot form a comment opener that consumes a retained note", () => {
  const source = "visible <!X-- tail text\n\nmore <!-- retained --> end";
  const edit = preserveProjectionComments(source, { from: 10, to: 11, insert: "" });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);

  assert.equal(projectMarkdownComments(result).sourceCommentRanges.length, 1);
  assert.match(projectMarkdownComments(result).text, /tail text/);
  assert.doesNotMatch(projectMarkdownComments(result).text, /retained/);
});

test("deleting text immediately before a retained comment does not expose it", () => {
  const source = "visibleX<!-- retained note -->";
  const edit = preserveProjectionComments(source, { from: 7, to: 8, insert: "" });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);

  assert.equal(result, "visible<!-- retained note -->");
  assert.equal(projectMarkdownComments(result).sourceCommentRanges.length, 1);
  assert.doesNotMatch(projectMarkdownComments(result).text, /retained note/);
});

test("inserting an unmatched fence with lone-CR endings keeps a following note hidden", () => {
  const source = "before\r<!-- secret -->";
  const edit = preserveProjectionComments(source, { from: 7, to: 7, insert: "```\r" });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);

  assert.equal(projectMarkdownComments(result).sourceCommentRanges.length, 1);
  assert.doesNotMatch(projectMarkdownComments(result).text, /secret/);
});

test("lone-CR fences are protected when an edit completes the opener", () => {
  const source = "before\r  ``\r<!-- secret -->";
  const insertionPoint = source.indexOf("``") + 1;
  const edit = preserveProjectionComments(source, { from: insertionPoint, to: insertionPoint, insert: "`" });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);

  assert.equal(projectMarkdownComments(result).sourceCommentRanges.length, 1);
  assert.doesNotMatch(projectMarkdownComments(result).text, /secret/);
});

test("retained notes stay hidden when an unchanged suffix contains code delimiters", () => {
  const tick = String.fromCharCode(96);
  const source = "before <!-- secret " + tick + " note --> after " + tick + "suffix" + tick;
  const to = source.indexOf(" after");
  const edit = preserveProjectionComments(source, { from: 0, to, insert: "rewritten " + tick });
  const result = source.slice(0, edit.from) + edit.insert + source.slice(edit.to);
  assert.equal(projectMarkdownComments(result).sourceCommentRanges.length, 1);
  assert.doesNotMatch(projectMarkdownComments(result).text, /secret/);
});
