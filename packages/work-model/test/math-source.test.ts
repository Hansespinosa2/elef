import { test } from "node:test";
import assert from "node:assert/strict";
import { displayMathFenceOpenAtEnd, mathSourceAt, scanMathSource, sourceIsEscaped } from "../src/math_source.js";
import { omitMarkdownComments } from "../src/markdown_comments.js";

test("math delimiters preserve reader offsets, raw content, and display mode", () => {
  for (const [open, close, display] of [["$", "$", false], ["$$", "$$", true], ["\\(", "\\)", false], ["\\[", "\\]", true]] as const) {
    const source = `a ${open}x${close} z`;
    assert.deepEqual(mathSourceAt(source, 2), { start: 2, end: 3 + open.length + close.length, interior: "x", open, close, display });
    assert.deepEqual(scanMathSource(source), [mathSourceAt(source, 2)]);
  }
  assert.equal(mathSourceAt("$$\nx\n$$")?.interior, "\nx\n");
  assert.equal(mathSourceAt("\\[\nx\n\\]")?.interior, "\nx\n");
});

test("escaped math delimiters use backslash parity on both sides", () => {
  assert.equal(sourceIsEscaped("\\$", 1), true);
  assert.equal(sourceIsEscaped("\\\\$", 2), false);
  assert.equal(mathSourceAt("\\$x$", 1), null);
  assert.equal(mathSourceAt("\\\\$x$", 2)?.interior, "x");
  assert.equal(mathSourceAt("$\\$"), null);
  assert.equal(mathSourceAt("$a\\\\$")?.interior, "a\\\\");
  assert.equal(mathSourceAt("$a\\$b$")?.interior, "a\\$b");
  assert.equal(mathSourceAt("\\(a\\\\)b\\)")?.interior, "a\\\\)b");
  assert.deepEqual(scanMathSource("\\$x$ and \\(y\\)").map((math) => math.interior), ["y"]);
});

test("reader single-dollar whitespace and closing-run behavior stays unchanged", () => {
  for (const source of ["$ x$", "$x $", "$x", "$x$$"]) assert.equal(mathSourceAt(source), null);
  assert.equal(mathSourceAt("$x\ny$")?.interior, "x\ny");
  // Reader accepts empty display/bracket forms. Editor placeholder policy
  // stays with its callers, rather than changing reader recognition.
  assert.equal(mathSourceAt("$$$$")?.interior, "");
  assert.equal(mathSourceAt("\\(\\)")?.interior, "");
});

test("math delimiters inside complete HTML comments do not close formulas", () => {
  const source = "Before $x <!-- draft$ --> + y$ after"
  const start = source.indexOf("$")
  assert.deepEqual(mathSourceAt(source, start), {
    start,
    end: source.indexOf("$ after") + 1,
    interior: "x <!-- draft$ --> + y",
    open: "$",
    close: "$",
    display: false
  })
  assert.deepEqual(scanMathSource(source).map(math => math.interior), ["x <!-- draft$ --> + y"])
})

test("escaped HTML comment openers remain literal inside math", () => {
  const source = "$x \\<!-- literal$ marker --> + y$"
  assert.equal(mathSourceAt(source)?.interior, "x \\<!-- literal")
  assert.deepEqual(scanMathSource(source).map(math => math.interior), ["x \\<!-- literal"])
})

test("math scanning skips complete comments and indexes many later openers once", () => {
  assert.deepEqual(scanMathSource("<!-- $hidden$ --> $shown$").map(math => math.interior), ["shown"])
  const formulas = 3_000
  const source = `${"$x$ ".repeat(formulas)}${"\\<!-- ".repeat(formulas)}`
  assert.equal(scanMathSource(source).length, formulas)
})

test("an incomplete comment opener is searched only once while math scans escaped closers", () => {
  const source = `$x <!-- draft ${"\\$".repeat(5_000)}`
  assert.equal(mathSourceAt(source), null)
})

test("escaped closers without comments do not trigger repeated comment scans", () => {
  const source = `$x${"\\$".repeat(10_000)}y$`
  assert.equal(mathSourceAt(source)?.end, source.length)
})

test("math scanner excludes code, images and link destinations", () => {
  const source = [
    "`$code$` and ``\\(code\\)`` then $x$",
    "```tex", "$fenced$", "```",
    "~~~", "\\[fenced\\]", "~~~",
    "    $indented$",
    "![\\(alt\\)](image-$url$) [\\(label\\)](https://x/$url$)",
    "\\[y\\]",
  ].join("\n");
  assert.deepEqual(scanMathSource(source).map((math) => math.interior), ["x", "label", "y"]);
});

test("comment openers inside Markdown code cannot consume a later source comment", () => {
  const source = "```markdown\n<!-- literal opener\n```\n$x$\n<!-- real note -->"
  assert.deepEqual(scanMathSource(source).map((math) => math.interior), ["x"])
})

test("comment delimiters inside inline code cannot consume later math", () => {
  const source = "`<!-- literal` $shown$ --> $later$"
  assert.deepEqual(scanMathSource(source).map((math) => math.interior), ["shown", "later"])
})

test("an HTML comment block interrupts an unfinished inline code span", () => {
  const source = "`line\n<!-- $hidden$ -->\n$shown$"
  assert.deepEqual(scanMathSource(source).map((math) => math.interior), ["shown"])
})

test("math scanning skips tilde fences inside quotes and lists", () => {
  const source = [
    "> ~~~markdown",
    "> <!-- literal opener",
    "> $quotedCode$",
    "> ~~~",
    "> $quotedMath$",
    "> <!-- real note -->",
    "",
    "- ~~~markdown",
    "  $listedCode$",
    "  ~~~",
    "- $listedMath$",
  ].join("\n")
  assert.deepEqual(scanMathSource(source).map((math) => math.interior), ["quotedMath", "listedMath"])
})

test("lone-CR fenced code keeps literal comment markers from hiding body math", () => {
  const source = "~~~markdown\r<!-- literal\r$code$\r~~~\r$x$\r<!-- note -->"
  assert.deepEqual(scanMathSource(source).map((math) => math.interior), ["x"])
})

test("math scanning keeps inline code after a same-line comment hidden", () => {
  const tick = String.fromCharCode(96);
  const source = "<!-- note --> " + tick + "$hidden$" + tick + " $shown$";
  assert.deepEqual(scanMathSource(source).map((math) => math.interior), ["shown"]);
});

test("comment ranges do not cross a blockquote boundary when scanning math", () => {
  const source = ["> <!-- draft", "", "$x$", "", "# Public -->"].join(String.fromCharCode(10));
  assert.deepEqual(scanMathSource(source).map((math) => math.interior), ["x"]);
});

test("an unfinished quote note hides math only through its quote boundary", () => {
  const source = ["> <!-- draft $hidden$", "", "$x$", "", "<!-- second -->"].join("\n")
  assert.deepEqual(scanMathSource(source).map(math => math.interior), ["x"])
})

test("an unclosed comment hides math through the end of the document", () => {
  assert.deepEqual(scanMathSource("<!-- unfinished $shown$").map(math => math.interior), [])
})

test("math comment recovery skips another container's closer for a later matching closer", () => {
  const source = [
    "before <!-- note",
    "",
    "> decoy -->",
    "",
    "$hidden$ -->",
    "",
    "$shown$"
  ].join("\n")
  assert.deepEqual(scanMathSource(source).map((math) => math.interior), ["shown"])
})

test("math comment recovery leaves later math visible without a matching closer", () => {
  const source = ["before <!-- note", "", "> decoy -->", "", "$shown$"].join("\n")
  assert.deepEqual(scanMathSource(source).map((math) => math.interior), ["shown"])
})

test("math comment recovery handles many openers and code-owned closers", () => {
  const count = 400
  const openers = Array.from({ length: count }, (_unused, index) => `> paragraph ${index} <!-- note ${index}`).join("\n> \n")
  const codeClosers = Array.from({ length: count }, (_unused, index) => `literal \`--> ${index}\``).join("\n\n")
  const source = `${openers}\n> \n\n${codeClosers}\n\n# decoy -->\n\n$shown$`

  assert.deepEqual(scanMathSource(source).map((math) => math.interior), ["shown"])
})

test("single-dollar trailing whitespace is validated after removing comments", () => {
  const source = "$x <!-- note -->$"
  const comment = { start: source.indexOf("<!--"), end: source.indexOf("-->") + 3 }

  assert.equal(mathSourceAt(source), null)
  assert.equal(mathSourceAt(source, 0, [comment]), null)
  assert.deepEqual(scanMathSource(source), [])
  assert.equal(mathSourceAt("$x <!-- note -->y$", 0, [{ start: 3, end: 16 }])?.interior, "x <!-- note -->y")
})

test("single-dollar neighbors and whitespace use the visible comment projection", () => {
  const adjacentClosers = "$x$<!-- note -->$"
  const adjacentComment = { start: adjacentClosers.indexOf("<!--"), end: adjacentClosers.indexOf("-->") + 3 }
  assert.equal(mathSourceAt(adjacentClosers), null)
  assert.equal(mathSourceAt(adjacentClosers, 0, [adjacentComment]), null)
  assert.deepEqual(scanMathSource(adjacentClosers), [])

  const leadingWhitespace = "$<!-- note --> x$"
  const comment = { start: leadingWhitespace.indexOf("<!--"), end: leadingWhitespace.indexOf("-->") + 3 }
  assert.equal(mathSourceAt(leadingWhitespace, 0, [comment]), null)
  assert.deepEqual(scanMathSource(leadingWhitespace), [])
  const noWhitespace = "$<!-- note -->x$"
  assert.equal(mathSourceAt(noWhitespace, 0, [{ start: 1, end: noWhitespace.indexOf("-->") + 3 }])?.interior, "<!-- note -->x")
})

test("double-dollar math opens across a comment omitted from the visible source", () => {
  const source = "$<!-- note -->$x$$"
  const note = { start: source.indexOf("<!--"), end: source.indexOf("-->") + 3 }
  const math = mathSourceAt(source, 0, [note])

  assert.deepEqual(math, {
    start: 0,
    end: source.length,
    interior: "x",
    open: "$$",
    close: "$$",
    display: true,
    contentStart: note.end + 1
  })
  assert.deepEqual(scanMathSource(source).map(match => match.interior), ["x"])
  assert.equal(mathSourceAt(source)?.interior, "x")
})

test("double-dollar math preserves offsets after a very large adjacent comment run", () => {
  const commentCount = 140_000
  const comments = "<!---->".repeat(commentCount)
  const source = `$${comments}$x$$`
  const math = mathSourceAt(source)

  assert.equal(math?.display, true)
  assert.equal(math?.start, 0)
  assert.equal(math?.contentStart, comments.length + 2)
  assert.equal(math?.interior, "x")
  assert.equal(math?.end, source.length)
})

test("double-dollar math closes across a comment omitted from the visible source", () => {
  const source = "$$x$<!-- note -->$"
  const note = { start: source.indexOf("<!--"), end: source.indexOf("-->") + 3 }

  for (const ranges of [undefined, [note]]) {
    const math = mathSourceAt(source, 0, ranges)
    assert.equal(math?.interior, "x")
    assert.equal(math?.end, source.length)
    assert.deepEqual(scanMathSource(source).map(match => match.interior), ["x"])
  }
})

test("an escaped double-dollar pair does not close an inline display opener", () => {
  assert.equal(displayMathFenceOpenAtEnd("$$x \\$$"), true);
  assert.equal(displayMathFenceOpenAtEnd("$$x $$"), false);
});

test("the earliest comment-spliced display closer wins over a later raw pair", () => {
  const source = "$$x$<!-- note -->$$"
  const closerEnd = source.indexOf("-->") + 4
  const math = mathSourceAt(source)

  assert.equal(math?.interior, "x")
  assert.equal(math?.end, closerEnd)
  assert.equal(source.slice(math?.end ?? 0), "$")
})

test("comment ranges do not cross sibling list-item boundaries when scanning math", () => {
  const source = ["- <!-- note", "- $x$ -->", "- $y$"].join("\n");
  assert.deepEqual(scanMathSource(source).map((math) => math.interior), ["x", "y"]);
});

test("unmatched inline-code delimiters do not hide math in another Markdown block", () => {
  for (const source of [
    "- `open\n- $shown$\n- `",
    "- `open\n\n  $shown$\n\n  `",
    "| `open | $shown$ | ` |\n| --- | --- | --- |",
    "# `open\n## $shown$ `"
  ]) {
    assert.deepEqual(scanMathSource(source).map((math) => math.interior), ["shown"]);
  }
});

test("a single CRLF inside inline code stays in the same inline context", () => {
  assert.deepEqual(scanMathSource("`$hidden$\r\n` $shown$").map((math) => math.interior), ["shown"]);
});

test("an unmatched backtick run does not expose a shorter suffix as inline code", () => {
  assert.deepEqual(scanMathSource("``$shown$`").map((math) => math.interior), ["shown"]);
});

test("a comment between an escaped dollar and a display closer does not hide the formula", () => {
  const source = "$$x\\$<!-- note -->$$";
  assert.equal(omitMarkdownComments(source), "$$x\\$$$");
  assert.equal(mathSourceAt(omitMarkdownComments(source))?.display, true);
  assert.equal(mathSourceAt(source)?.display, true);
});

test("display closer scanning consumes many comments in one forward pass", () => {
  const source = `$$${"<!-- $ -->".repeat(1_200)}$$`;
  assert.equal(mathSourceAt(source)?.display, true);
});

test("display closer scanning skips comment-owned dollar pairs in one forward pass", () => {
  const source = `$$x ${"<!-- $$ -->".repeat(1_200)}$<!-- splice -->$`;
  assert.equal(mathSourceAt(source)?.display, true);
})

test("display closer scanning stays local across many comment-spliced formulas", () => {
  const formulaCount = 4_000
  const formula = "$<!-- note -->$x$<!-- note -->$"
  const source = `${formula}\n`.repeat(formulaCount)
  const matches = scanMathSource(source)

  assert.equal(matches.length, formulaCount)
  assert.ok(matches.every(match => match.display && match.interior === "x"))
  assert.equal(matches[0]?.end, formula.length)
  assert.equal(matches.at(-1)?.end, (formula.length + 1) * (formulaCount - 1) + formula.length)
})

test("math scanning disables repeated closer searches after an unfinished comment", () => {
  const slash = String.fromCharCode(92);
  const source = "$x " + (" <!-- note " + slash + "$").repeat(4_000) + "y$";
  assert.equal(mathSourceAt(source)?.interior.endsWith("y"), true);
});

test("unclosed code fences consume the remaining source, unmatched inline backticks do not", () => {
  assert.deepEqual(scanMathSource("```\n$x$"), []);
  assert.deepEqual(scanMathSource("`plain $x$").map((math) => math.interior), ["x"]);
});

test("math scanner handles consecutive backslashes and repeated unclosed image openings in linear time", () => {
  const start = performance.now();
  assert.deepEqual(scanMathSource(`![${"\\".repeat(50000)} $x$`), [{ start: 50003, end: 50006, interior: "x", open: "$", close: "$", display: false }]);
  assert.deepEqual(scanMathSource(`![a](${"\\".repeat(5000)} $x$`), []);
  assert.deepEqual(scanMathSource(`${"![".repeat(10000)}$x$`), [{ start: 20000, end: 20003, interior: "x", open: "$", close: "$", display: false }]);
  assert.deepEqual(scanMathSource(`${"![".repeat(10000)}] $x$`), [{ start: 20002, end: 20005, interior: "x", open: "$", close: "$", display: false }]);
  assert.deepEqual(scanMathSource("![alt\\\n$x$](image.png)"), []);
  assert.ok(performance.now() - start < 200, "scanMathSource should complete in linear time");
});
