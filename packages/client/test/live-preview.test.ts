import { test } from "node:test";
import assert from "node:assert/strict";
import { ChangeSet, EditorSelection, EditorState } from "@codemirror/state";
import { markdown } from "@codemirror/lang-markdown";
import { appendMediaAssetPath, buildLivePreviewDecorations, findExecutablePythonFenceAt, livePreviewField, livePreviewMode, rebasePythonFenceRunBounds } from "../src/features/editor/live_preview.js";
import { elefMetadata } from "../src/features/editor/engine.js";

interface FoundDecoration {
  from: number;
  to: number;
  spec: string;
}

function previewState(doc: string, selection = EditorSelection.cursor(0)): EditorState {
  return EditorState.create({
    doc,
    selection,
    extensions: [markdown({ extensions: elefMetadata }), livePreviewField],
  });
}

function decorationsOf(state: EditorState): FoundDecoration[] {
  const found: FoundDecoration[] = [];
  const preview = buildLivePreviewDecorations(state);
  assert.equal(preview.error, null);
  preview.decorations.between(0, state.doc.length, (from, to, value) => {
    const spec = value.spec as { widget?: { kind?: string; value?: string; codeProvider?: () => string }; class?: string };
    if (spec.widget) found.push({ from, to, spec: `widget:${spec.widget.kind ?? "?"}:${spec.widget.codeProvider?.() ?? spec.widget.value ?? ""}` });
    else if (spec.class) found.push({ from, to, spec: `mark:${spec.class}` });
    else found.push({ from, to, spec: "replace:empty" });
  });
  return found;
}

function specsAt(found: FoundDecoration[], from: number, to: number): string[] {
  return found.filter((item) => item.from === from && item.to === to).map((item) => item.spec);
}

test("live preview asset paths preserve library-generation query parameters", () => {
  assert.equal(
    appendMediaAssetPath("elefasset://localhost/work-1?library_generation=8", ["path", "images", "diagram one.png"]),
    "elefasset://localhost/work-1/path/images/diagram%20one.png?library_generation=8"
  );
});

test("live preview hides emphasis delimiters until the caret enters", () => {
  const doc = "x\n\n**bold** and *soft*.\n";
  const inactive = decorationsOf(previewState(doc, EditorSelection.cursor(0)));

  assert.ok(specsAt(inactive, 3, 5).some((spec) => spec.startsWith("widget:syntax:**")));
  assert.ok(specsAt(inactive, 9, 11).some((spec) => spec.startsWith("widget:syntax:**")));
  assert.ok(specsAt(inactive, 16, 17).some((spec) => spec.startsWith("widget:syntax:*")));

  const active = decorationsOf(previewState(doc, EditorSelection.cursor(7)));
  assert.deepEqual(specsAt(active, 3, 5), ["mark:cm-live-active-syntax"]);
  assert.deepEqual(specsAt(active, 9, 11), ["mark:cm-live-active-syntax"]);
  assert.ok(specsAt(active, 16, 17).some((spec) => spec.startsWith("widget:syntax:*")));
});

test("live preview reveals link and code syntax on selection", () => {
  const doc = "See [label](https://example.com) and `code`.\n";
  const inactive = decorationsOf(previewState(doc, EditorSelection.cursor(0)));

  assert.ok(specsAt(inactive, 4, 5).some((spec) => spec.startsWith("widget:syntax:[")));
  assert.ok(specsAt(inactive, 10, 32).some((spec) => spec.startsWith("widget:syntax:](https://example.com)")));
  assert.ok(specsAt(inactive, 37, 38).some((spec) => spec.startsWith("widget:syntax:`")));

  const active = decorationsOf(previewState(doc, EditorSelection.range(4, 32)));
  assert.deepEqual(specsAt(active, 4, 5), ["mark:cm-live-active-syntax"]);
  assert.deepEqual(specsAt(active, 10, 32), ["mark:cm-live-active-syntax"]);
});

test("live preview renders math as a widget until entered", () => {
  const doc = "Before $x^2$ after.\n";
  const inactive = decorationsOf(previewState(doc, EditorSelection.cursor(0)));

  assert.ok(specsAt(inactive, 7, 12).some((spec) => spec === "widget:math:x^2"));

  const active = decorationsOf(previewState(doc, EditorSelection.cursor(9)));
  assert.deepEqual(specsAt(active, 7, 12), ["mark:cm-live-active-syntax"]);
});

test("live preview reveals heading and fence markers on their lines", () => {
  const doc = "# Title\n\n```js\ncode();\n```\n";
  const inactive = decorationsOf(previewState(doc, EditorSelection.cursor(doc.length)));

  assert.ok(inactive.some((item) => item.spec.includes("cm-live-heading-text-1")));
  assert.ok(specsAt(inactive, 0, 2).some((spec) => spec.startsWith("widget:syntax:# ")));

  const onHeading = decorationsOf(previewState(doc, EditorSelection.cursor(3)));
  assert.ok(specsAt(onHeading, 0, 2).includes("mark:cm-live-active-syntax"));

  const onFence = decorationsOf(previewState(doc, EditorSelection.cursor(10)));
  assert.ok(specsAt(onFence, 9, 12).includes("mark:cm-live-active-syntax"));
});

test("live preview can be disabled without decorations", () => {
  const state = previewState("**bold**\n", EditorSelection.cursor(0));
  const disabled = state.update({ effects: livePreviewMode.of(false) }).state;

  assert.deepEqual(decorationsOf(disabled), []);
});

test("invisible directives conceal their syntax until entered", () => {
  const doc = ":::align{center}\n\n# Solo\n\n:::\n";
  const end = previewState(doc, EditorSelection.cursor(18));
  const inactive = decorationsOf(end);

  assert.deepEqual(specsAt(inactive, 0, 16), ["replace:empty"]);
  assert.deepEqual(specsAt(inactive, 26, 29), ["replace:empty"]);
  assert.ok(!inactive.some((item) => item.from === 0 && item.to === 17), "directive replacement must leave its line break in place");

  const entered = decorationsOf(previewState(doc, EditorSelection.cursor(4)));
  assert.deepEqual(specsAt(entered, 0, 16), ["mark:cm-live-active-syntax"]);
  assert.deepEqual(specsAt(entered, 26, 29), ["replace:empty"]);
});

test("vertically aligned directives do not replace CodeMirror line breaks", () => {
  const directive = ":::align{middle center}";
  const doc = `${directive}\n\nCentered block\n`;
  const inactive = decorationsOf(previewState(doc, EditorSelection.cursor(doc.length)));

  assert.deepEqual(specsAt(inactive, 0, directive.length), ["replace:empty"]);
  assert.ok(!inactive.some((item) => item.from === 0 && item.to === directive.length + 1));
});

test("comments can splice an invisible directive without exposing it", () => {
  const doc = ":::<!-- note -->step\n\nBody\n";
  const inactive = decorationsOf(previewState(doc, EditorSelection.cursor(doc.length)));

  assert.ok(specsAt(inactive, 0, 3).includes("replace:empty"));
  assert.ok(specsAt(inactive, 16, 20).includes("replace:empty"));
  assert.ok(!inactive.some(item => item.from === 16 && item.to === 21), "directive replacement must leave its line break in place");
});

test("unknown directives stay visible so broken syntax is never hidden", () => {
  const doc = ":::frobnicate\n\nText\n";
  const inactive = decorationsOf(previewState(doc, EditorSelection.cursor(doc.length)));

  assert.ok(!specsAt(inactive, 0, 13).includes("replace:empty"));
  assert.ok(specsAt(inactive, 0, 13).includes("mark:cm-live-syntax-marker"));
});

test("live preview projects executable python fences as widgets when inactive and reveals run controls when active", () => {
  const doc = "Title\n\n```python run\nprint(1 + 1)\n```\n";
  const fenceStart = 7;
  const fenceEnd = 37;

  const inactive = decorationsOf(previewState(doc, EditorSelection.cursor(0)));
  assert.ok(specsAt(inactive, fenceStart, fenceEnd).includes("widget:python:print(1 + 1)"));

  const active = decorationsOf(previewState(doc, EditorSelection.cursor(22)));
  assert.deepEqual(specsAt(active, fenceStart, fenceEnd), ["mark:cm-live-active-syntax"]);
  assert.ok(specsAt(active, fenceEnd, fenceEnd).includes("widget:python-controls:print(1 + 1)"));

  const sourceModeActive = decorationsOf(
    previewState(doc, EditorSelection.cursor(22)).update({ effects: livePreviewMode.of(false) }).state
  );
  assert.deepEqual(specsAt(sourceModeActive, fenceEnd, fenceEnd), ["widget:python-controls:print(1 + 1)"]);

  const nonExecutable = decorationsOf(
    previewState("Title\n\n```python show-code run\nprint(1)\n```\n", EditorSelection.cursor(0))
  );
  assert.ok(!nonExecutable.some((item) => item.spec.startsWith("widget:python")));
});

test("pending Python fence runs follow edits before the fence and cancel edits inside it", () => {
  const doc = "Title\n```python run\nprint(1)\n```\n";
  const from = doc.indexOf("```python");
  const to = doc.indexOf("```", from + 3) + 3;
  const insertion = "\n";
  const changes = ChangeSet.of([{ from, to: from, insert: insertion }], doc.length);

  assert.deepEqual(
    rebasePythonFenceRunBounds({ from, to }, changes),
    { from: from + 1, to: to + 1 },
  );

  const codeStart = doc.indexOf("print(1)");
  const changedCode = ChangeSet.of([{ from: codeStart, to: codeStart + 8, insert: "print(2)" }], doc.length);
  assert.equal(rebasePythonFenceRunBounds({ from, to }, changedCode), null);
});

test("Python fences after comments keep source offsets without enabling comment-spliced execution", () => {
  const doc = "<!-- draft note -->\n```python run\nprint(1)\n```\n";
  const fenceStart = doc.indexOf("```python");
  const fenceEnd = doc.indexOf("```", fenceStart + 3) + 3;
  const fence = findExecutablePythonFenceAt(previewState(doc), doc.indexOf("print(1)"));
  assert.deepEqual(fence, {
    from: fenceStart,
    to: fenceEnd,
    code: "print(1)",
    showCode: false
  });

  const decorations = decorationsOf(previewState(doc, EditorSelection.cursor(0)));
  assert.ok(specsAt(decorations, fenceStart, fenceEnd).includes("widget:python:print(1)"));
  assert.equal(findExecutablePythonFenceAt(previewState(doc), doc.indexOf("draft")), null);

  const joined = "<!-- draft note -->```python run\nprint(1)\n```\n";
  assert.equal(findExecutablePythonFenceAt(previewState(joined), joined.indexOf("print(1)")), null);
  const joinedDecorations = decorationsOf(previewState(joined, EditorSelection.cursor(0)));
  assert.ok(!joinedDecorations.some((item) => item.spec.startsWith("widget:python:")));
});

test("Python fence scan fails closed when the immediately prior line exceeds its byte budget", () => {
  const doc = `${"x".repeat(1024 * 1024)}\n\`\`\`python\nprint(1)\n\`\`\``;
  const state = previewState(doc);
  assert.equal(findExecutablePythonFenceAt(state, doc.indexOf("print(1)")), null);
});

test("an invalid backtick fence info string does not hide a later Python fence", () => {
  const doc = "```not`code\n```python run\nprint(1)\n```\n";
  const fence = findExecutablePythonFenceAt(previewState(doc), doc.indexOf("print(1)"));
  const start = doc.indexOf("```python");
  assert.deepEqual(fence, {
    from: start,
    to: doc.indexOf("```", start + 3) + 3,
    code: "print(1)",
    showCode: false
  });
  assert.ok(decorationsOf(previewState(doc)).some((item) => item.spec === "widget:python:print(1)"));
});

test("an invalid backtick fence info string does not hide later Mermaid or inline markup", () => {
  const doc = "```bad`info\n```mermaid\ngraph TD\n```\n**visible**\n";
  const decorations = decorationsOf(previewState(doc));
  assert.ok(decorations.some((item) => item.spec.startsWith("widget:mermaid:")));
  const visible = doc.indexOf("visible");
  assert.ok(decorations.some((item) => item.spec === "mark:cm-live-strong" && item.from <= visible && item.to >= visible + 7));
});

test("Python run fences inside a quote stay static after a comment is removed", () => {
  const doc = "> <!-- draft -->```python run\n> print(1)\n> ```\n";
  assert.equal(findExecutablePythonFenceAt(previewState(doc), doc.indexOf("print(1)")), null);
  assert.ok(!decorationsOf(previewState(doc)).some((item) => item.spec.startsWith("widget:python:")));
});

test("comments cannot splice executable Python fence markers or info", () => {
  for (const doc of [
    "``<!-- seam -->`python run\nprint(1)\n```",
    "```python<!-- seam --> run\nprint(1)\n```",
    "```python run<!-- seam -->\nprint(1)\n```"
  ]) {
    assert.equal(findExecutablePythonFenceAt(previewState(doc), doc.indexOf("print(1)")), null);
    assert.ok(!decorationsOf(previewState(doc)).some((item) => item.spec.startsWith("widget:python:")));
  }
});

test("a comment-spliced Python fence stays static when the caret is elsewhere", () => {
  const doc = "``<!-- seam -->`python run\nprint(1)\n```\n\nAfter";
  const decorations = decorationsOf(previewState(doc, EditorSelection.cursor(doc.indexOf("After"))));
  assert.ok(!decorations.some(item => item.spec.startsWith("widget:python:")));
  assert.equal(findExecutablePythonFenceAt(previewState(doc), doc.indexOf("print(1)")), null);
});

test("an inner Python fence cannot run inside a rejected outer fence", () => {
  const doc = "``<!-- seam -->`python run\n```python run\nprint(1)\n```\n";
  assert.equal(findExecutablePythonFenceAt(previewState(doc), doc.indexOf("print(1)")), null);
});

test("live preview keeps emphasis across a removed comment", () => {
  const doc = "x **left <!-- draft --> right** z";
  const decorations = decorationsOf(previewState(doc));
  const left = doc.indexOf("left");
  const leftEnd = doc.indexOf("<!--");
  const right = doc.indexOf("right");
  const rightEnd = right + "right".length;

  assert.ok(specsAt(decorations, left, leftEnd).includes("mark:cm-live-strong"));
  assert.ok(decorations.some(item => item.spec === "mark:cm-live-strong" && item.from <= right && item.to >= rightEnd));
  assert.ok(!decorations.some((item) => item.spec === "mark:cm-live-strong" && item.from < doc.indexOf("draft") && item.to > doc.indexOf("draft")));
});

test("live preview hides source comments and reveals the active comment for editing", () => {
  const doc = "Visible <!-- Unpublished note --> text";
  const from = doc.indexOf("<!--");
  const to = doc.indexOf("-->") + 3;
  const inactive = decorationsOf(previewState(doc, EditorSelection.cursor(0)));
  assert.ok(inactive.some(item => item.spec === "replace:empty" && item.from <= from && item.to >= to));

  const active = decorationsOf(previewState(doc, EditorSelection.cursor(from + 5)));
  assert.ok(active.some(item => item.spec === "mark:cm-live-active-syntax" && item.from <= from && item.to >= to));
  assert.ok(!active.some(item => item.spec === "replace:empty" && item.from < to && item.to > from));

  const sourceMode = previewState(doc).update({ effects: livePreviewMode.of(false) }).state;
  assert.ok(!decorationsOf(sourceMode).some(item => item.from < to && item.to > from));
});

test("multiline comments conceal text without replacing line breaks", () => {
  const doc = "Before <!-- private\ncomment --> after";
  const from = doc.indexOf("<!--");
  const to = doc.indexOf("-->") + 3;
  const decorations = decorationsOf(previewState(doc, EditorSelection.cursor(0)));
  const replacements = decorations.filter(item => item.spec === "replace:empty" && item.from < to && item.to > from);

  assert.ok(replacements.some(item => item.from === from && item.to === doc.indexOf("\n")));
  assert.ok(replacements.some(item => item.from === doc.indexOf("\n") + 1 && item.to === to));
  assert.ok(replacements.every(item => !doc.slice(item.from, item.to).includes("\n")));
});

test("large visible lines conceal comments from parser ranges without slicing the full line", () => {
  const doc = `${"visible ".repeat(12_000)}<!-- private long-line note -->${" tail".repeat(12_000)}`;
  const from = doc.indexOf("<!--");
  const to = doc.indexOf("-->") + 3;
  const decorations = decorationsOf(previewState(doc, EditorSelection.cursor(0)));

  assert.ok(specsAt(decorations, from, to).includes("replace:empty"));
});

test("syntax tree hints use projected offsets after comment removal", () => {
  const doc = "<!-- note -->\n> Quote\n\nAn ordinary paragraph long enough to contain the mapped offset.";
  const quoteStart = doc.indexOf("> Quote");
  const decorations = decorationsOf(previewState(doc, EditorSelection.cursor(doc.length)));
  assert.ok(specsAt(decorations, quoteStart, quoteStart).includes("mark:cm-live-quote"));
})

test("comment-projected long documents use the ensured syntax tree for late hints", () => {
  const directive = ":::unknown";
  const doc = `<!-- note -->\n${"ordinary text\n\n".repeat(300)}${directive}\n`;
  const start = doc.indexOf(directive);
  const decorations = decorationsOf(previewState(doc, EditorSelection.cursor(doc.length)));

  assert.ok(specsAt(decorations, start, start + directive.length).includes("mark:cm-live-syntax-marker"));
});

test("parser line decorations map to the source line start while widgets keep their offsets", () => {
  const doc = "  <!-- note --> > Quote";
  const decorations = decorationsOf(previewState(doc, EditorSelection.cursor(doc.length)));
  assert.ok(specsAt(decorations, 0, 0).includes("mark:cm-live-quote"));

  const pythonDoc = "```python run\nprint(1)\n```\n";
  const fenceEnd = pythonDoc.indexOf("```", pythonDoc.indexOf("print(1)")) + 3;
  const sourceMode = previewState(pythonDoc, EditorSelection.cursor(pythonDoc.indexOf("print(1)")))
    .update({ effects: livePreviewMode.of(false) }).state;
  assert.ok(specsAt(decorationsOf(sourceMode), fenceEnd, fenceEnd).includes("widget:python-controls:print(1)"));
});

test("syntax tree directive activity follows a source selection inside a comment", () => {
  const doc = "Intro\n\n:::align{<!-- note -->center}\n\nBody\n";
  const comment = doc.indexOf("note") + 2;
  const directiveStart = doc.indexOf(":::align");
  const commentStart = doc.indexOf("<!--");
  const commentEnd = doc.indexOf("-->") + 3;
  const directiveEnd = doc.indexOf("\n", directiveStart);
  const decorations = decorationsOf(previewState(doc, EditorSelection.cursor(comment)));
  assert.ok(specsAt(decorations, directiveStart, commentStart).includes("mark:cm-live-active-syntax"));
  assert.ok(specsAt(decorations, commentEnd, directiveEnd).includes("mark:cm-live-active-syntax"));
})

test("live preview renders an image whose alt text contains a comment", () => {
  const doc = "Before ![alt<!-- note --> text](images/photo.png)\nAfter";
  const from = doc.indexOf("![");
  const to = doc.indexOf(")", from) + 1;
  const decorations = decorationsOf(previewState(doc, EditorSelection.cursor(doc.length)));
  assert.ok(decorations.some(item => item.from === from && item.to === to && item.spec === "widget:image:"));

  const commentFrom = doc.indexOf("<!--");
  const commentTo = doc.indexOf("-->") + 3;
  const active = decorationsOf(previewState(doc, EditorSelection.cursor(commentFrom + 5)));
  assert.ok(!active.some(item => item.spec === "widget:image:"));
  assert.ok(active.some(item => item.spec === "mark:cm-live-active-syntax" && item.from <= commentFrom && item.to >= commentTo));

  const selected = decorationsOf(previewState(doc, EditorSelection.range(commentFrom + 2, commentTo - 2)));
  assert.ok(!selected.some(item => item.spec === "widget:image:"));
  assert.ok(selected.some(item => item.spec === "mark:cm-live-active-syntax" && item.from <= commentFrom && item.to >= commentTo));
});

test("live preview conceals multiline comment text without replacing line breaks", () => {
  const doc = "Before\n\n<!-- Draft notes\nprivate details\n-->\n\nAfter";
  const from = doc.indexOf("<!--");
  const to = doc.indexOf("-->") + 3;
  const decorations = decorationsOf(previewState(doc, EditorSelection.cursor(0)));
  const hiddenParts = decorations.filter(item => item.spec === "replace:empty" && item.from >= from && item.to <= to);
  assert.ok(hiddenParts.length >= 3);
  assert.equal(hiddenParts[0]?.from, from);
  assert.equal(hiddenParts.at(-1)?.to, to);
  assert.ok(hiddenParts.every(item => !/[\r\n]/.test(doc.slice(item.from, item.to))));
});

test("live preview hides formatting delimiters split by comments", () => {
  const doc = "x *<!-- draft -->*word*<!-- draft -->* z";
  const decorations = decorationsOf(previewState(doc));
  const word = doc.indexOf("word");

  assert.ok(decorations.some(item => item.spec === "mark:cm-live-strong" && item.from <= word && item.to >= word + 4));
  for (const star of [...doc.matchAll(/\*/g)].map(match => match.index ?? 0)) {
    assert.ok(specsAt(decorations, star, star + 1).includes("replace:empty"));
  }
});

test("live preview keeps formatting on visible text across a hidden comment", () => {
  const doc = "x **left <!-- draft --> right** z";
  const decorations = decorationsOf(previewState(doc));
  const left = doc.indexOf("left");
  const right = doc.indexOf("right");

  assert.ok(decorations.some(item => item.spec === "mark:cm-live-strong" && item.from <= left && item.to > left));
  assert.ok(decorations.some(item => item.spec === "mark:cm-live-strong" && item.from <= right && item.to > right));
});
