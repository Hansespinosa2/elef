import assert from "node:assert/strict"
import test from "node:test"

import { extractFirstMarkdownHeading } from "../src/heading.js"
import { markdownCommentRanges, omitMarkdownComments, prepareMarkdownCommentInsertion } from "../src/markdown_comments.js"

test("comments in a block quote end at the quote boundary", () => {
  const source = "> <!-- draft\n\n# Public\n\n<!-- second -->"
  const projected = omitMarkdownComments(source)
  assert.match(projected, /# Public/)
  assert.doesNotMatch(projected, /<!-- second -->/)
  assert.equal(extractFirstMarkdownHeading(source), "Public")
})

test("comment projection cannot turn a thematic break into a front matter opener", () => {
  const source = "--- <!-- note -->\n# Visible\n\n---\n# Later"
  assert.equal(extractFirstMarkdownHeading(source), "Visible")
})

test("inline comments can continue through blank lines into a later paragraph", () => {
  const source = "before <!-- note\n\ncontinued --> after"
  const projected = omitMarkdownComments(source)
  assert.equal(projected, "before  after")
  assert.doesNotMatch(projected, /note|continued|<!--|-->/)
})

test("inline comments can close inside a later heading", () => {
  const source = "before <!-- hidden\n\n# Secret --> after\n\n# Visible"
  const projected = omitMarkdownComments(source)

  assert.doesNotMatch(projected, /hidden|Secret|<!--|-->/)
  assert.match(projected, /# Visible/)
  assert.equal(extractFirstMarkdownHeading(source), "Visible")
})

test("an unclosed comment hides everything through the end of the document", () => {
  const source = "Visible <!-- draft\n\n# Hidden\n```python\nprint('hidden')\n```"
  const comments = markdownCommentRanges(source)

  assert.deepEqual(comments.map(comment => source.slice(comment.start, comment.end)), ["<!-- draft\n\n# Hidden\n```python\nprint('hidden')\n```"])
  assert.equal(omitMarkdownComments(source), "Visible ")
})

test("an unclosed comment does not hide content outside its quote or list container", () => {
  for (const source of ["> <!-- draft\n\n# Public", "- <!-- draft\n\n# Public"]) {
    const projected = omitMarkdownComments(source)
    assert.doesNotMatch(projected, /draft/)
    assert.match(projected, /# Public/)
    assert.equal(extractFirstMarkdownHeading(source), "Public")
  }
})

test("a closer inside fenced code does not make an unfinished comment visible", () => {
  const source = "Visible <!-- draft\n\n```text\n-->"
  assert.equal(omitMarkdownComments(source), "Visible ")
})

test("front matter remains opaque to Markdown comment projection", () => {
  const source = "---\ntitle: Public\n<!-- metadata note -->\n---\n# Body <!-- body note -->\n"
  const comments = markdownCommentRanges(source)

  assert.deepEqual(comments.map(comment => source.slice(comment.start, comment.end)), ["<!-- body note -->"])
  assert.match(omitMarkdownComments(source), /title: Public\n<!-- metadata note -->/)
  assert.doesNotMatch(omitMarkdownComments(source), /body note/)
})

test("a composed opener crossing the insertion prefix is escaped without hiding visible text", () => {
  const insertion = prepareMarkdownCommentInsertion("-- visible", "<!-- retained note -->", "", "<!")
  const source = `<!${insertion}<!-- retained note -->`

  assert.match(insertion, /^\\-- visible/)
  assert.match(omitMarkdownComments(source), /visible/)
  assert.doesNotMatch(omitMarkdownComments(source), /retained note/)
})

test("multiline comments that start in headings remain hidden", () => {
  const source = "# Public <!-- draft\n\ncontinued -->\n\n# Later"
  const projected = omitMarkdownComments(source)
  assert.doesNotMatch(projected, /draft|continued/)
  assert.equal(extractFirstMarkdownHeading(source), "Public")
})

test("an opening thematic break does not disable multiline comment recovery", () => {
  const source = "---\n\nbefore <!-- note\n\ncontinued --> after\n\n# Public"
  const projected = omitMarkdownComments(source)
  assert.doesNotMatch(projected, /note|continued/)
  assert.match(projected, /# Public/)
})

test("paragraph-spanning comments stay within their block quote or list item", () => {
  assert.equal(
    omitMarkdownComments("> before <!-- note\n>\n> continued --> after"),
    "> before \n>  after"
  )
  assert.equal(
    omitMarkdownComments("- before <!-- note\n\n  continued --> after"),
    "- before \n   after"
  )
  const quoteBoundary = "> before <!-- note\n\ncontinued --> after"
  assert.equal(omitMarkdownComments(quoteBoundary), quoteBoundary)
})

test("comments inside a fence exposed by comment removal remain literal", () => {
  const source = "<!-- label --> ```text\n<!-- literal -->\n```\n"
  assert.equal(omitMarkdownComments(source), "```text\n<!-- literal -->\n```\n")

  const tabAfterNote = "<!-- label -->\t```text\n<!-- tab literal -->\n```\n"
  assert.equal(omitMarkdownComments(tabAfterNote), "```text\n<!-- tab literal -->\n```\n")
})

test("fence discovery follows the final multiline-comment projection", () => {
  const source = "Text <!-- note\n--> ```text\n<!-- hidden -->\n```\n"
  assert.doesNotMatch(omitMarkdownComments(source), /<!-- hidden -->/)
})

test("comments that expose an indented fence keep its literal comment lines", () => {
  for (const source of [
    "   <!-- label --> ```text\n<!-- literal -->\n```\n",
    "<!-- label -->    ```text\n<!-- literal -->\n```\n"
  ]) {
    assert.equal(omitMarkdownComments(source), "```text\n<!-- literal -->\n```\n")
  }
})

test("an unclosed exposed fence keeps a literal comment at end of source", () => {
  const source = "<!-- label --> ```text\n<!-- literal -->"
  assert.equal(omitMarkdownComments(source), "```text\n<!-- literal -->")
})

test("exposed fence checks preserve blockquote context around comment splices", () => {
  const outsideQuote = "> <!-- label --> ```text\n<!-- should be hidden -->\n> ```\n"
  assert.doesNotMatch(omitMarkdownComments(outsideQuote), /<!-- should be hidden -->/)

  const afterQuotedFence = "> <!-- label --> ```text\n> ```\n<!-- hidden note -->\n# Visible\n"
  const afterQuotedFenceProjection = omitMarkdownComments(afterQuotedFence)
  assert.doesNotMatch(afterQuotedFenceProjection, /<!-- hidden note -->/)
  assert.match(afterQuotedFenceProjection, /# Visible/)

  const insideQuote = "> <!-- label --> ```text\n> <!-- literal -->\n> ```\n"
  assert.match(omitMarkdownComments(insideQuote), /> <!-- literal -->/)

  const indentedListContinuation = "- item\n\n  <!-- label --> ```text\n<!-- should be hidden -->\n  ```\n"
  assert.doesNotMatch(omitMarkdownComments(indentedListContinuation), /<!-- should be hidden -->/)

  const exposedTopLevelQuote = "<!-- label --> ```text\n> <!-- literal -->\n```\n"
  assert.match(omitMarkdownComments(exposedTopLevelQuote), /> <!-- literal -->/)

  const exposedTopLevelList = "<!-- label --> ```text\n- <!-- literal -->\n```\n"
  assert.match(omitMarkdownComments(exposedTopLevelList), /- <!-- literal -->/)
})

test("comment markers in indented code stay literal while prose comments are omitted", () => {
  const projected = omitMarkdownComments("    <!-- literal -->\n\n<!-- hidden -->\n")
  assert.match(projected, /    <!-- literal -->/)
  assert.doesNotMatch(projected, /<!-- hidden -->/)
})

test("comment delimiters in inline and fenced code stay literal without math closers", () => {
  const source = "<!-- a --> see `<!-- b`\n\n```html\n<!-- literal -->\n```\n"
  const projected = omitMarkdownComments(source)

  assert.doesNotMatch(projected, /<!-- a -->/)
  assert.match(projected, /`<!-- b`/)
  assert.match(projected, /<!-- literal -->/)
})

test("retained comments cannot expose later lines inside a projected fence", () => {
  const source = "<!-- label --> ```text\n<!-- code --> ```\n<!-- literal -->\n```"
  assert.equal(omitMarkdownComments(source), "```text\n<!-- code --> ```\n<!-- literal -->\n```")
})

test("closing an unfinished list fence does not create another list item", () => {
  const cases: Array<[string, string]> = [
    ["- ```js\n  text", "  "],
    ["12. ```js\n    text", "    "],
    ["> - ```js\n>   text", ">   "]
  ]
  for (const [source, closingPrefix] of cases) {
    const prepared = prepareMarkdownCommentInsertion(source)
    assert.ok(prepared.endsWith(`\n${closingPrefix}` + "```\n"), JSON.stringify(prepared))
    assert.equal(prepareMarkdownCommentInsertion(prepared), prepared)
  }
})

test("exposed fences with lone CR endings keep comments literal inside code", () => {
  const source = "<!-- label --> ```text\r<!-- literal -->\r```\r"
  assert.equal(omitMarkdownComments(source), "```text\r<!-- literal -->\r```\r")
})

test("comments inside inline and display math are omitted while the formula remains", () => {
  assert.equal(omitMarkdownComments("$x <!-- draft --> + y$"), "$x  + y$")
  assert.equal(omitMarkdownComments("$$\nx <!-- draft --> + y\n$$"), "$$\nx  + y\n$$")
  assert.equal(omitMarkdownComments("$x <!--draft$note--> + y$"), "$x  + y$")
})

test("display math skips a closer inside a source comment", () => {
  const source = "$$\nx\n<!-- draft\n$$\n-->\ny\n$$"
  const projected = omitMarkdownComments(source)

  assert.doesNotMatch(projected, /draft/)
  assert.match(projected, /^\$\$/)
  assert.match(projected, /y\n\$\$$/)
})

test("escaped comment openers inside math remain literal", () => {
  const source = "$x \\<!-- $ --> y$"

  assert.equal(omitMarkdownComments(source), source)
})

test("display math does not use a fenced-code delimiter as its closer", () => {
  const source = "$$\nx\n```text\n$$\n```\n<!-- draft -->\n```"
  assert.doesNotMatch(omitMarkdownComments(source), /draft/)
})

test("comments containing table separators are omitted without breaking table rows", () => {
  const source = "| A | B |\n| --- | --- |\n| before <!-- draft | secret --> after | value |";
  const projected = omitMarkdownComments(source);
  assert.doesNotMatch(projected, /draft|secret/);
  assert.match(projected, /\| before\s+after \| value \|/);
});

test("a recovered comment ignores closers inside code spans", () => {
  const tick = String.fromCharCode(96);
  const unfinished = ["before <!-- unfinished", "", "example " + tick + "-->" + tick + " stays"].join("\n");
  assert.equal(omitMarkdownComments(unfinished), "before ");
  const laterCloser = unfinished + "\n\n--> after";
  const projected = omitMarkdownComments(laterCloser);
  assert.doesNotMatch(projected, /unfinished|stays/);
  assert.match(projected, /before\s+after/);
});

test("multiline recovery skips another container's closer for a later matching closer", () => {
  const source = [
    "before <!-- note",
    "",
    "> decoy -->",
    "",
    "continued --> after"
  ].join("\n")
  const projected = omitMarkdownComments(source)

  assert.doesNotMatch(projected, /note|decoy|continued/)
  assert.match(projected, /after/)
})

test("multiline recovery can close on a comment block in the same container", () => {
  const source = [
    "before <!-- outer",
    "",
    "# Secret",
    "",
    "<!-- example -->",
    "",
    "# Public"
  ].join("\n")
  const projected = omitMarkdownComments(source)

  assert.doesNotMatch(projected, /Secret|example/)
  assert.match(projected, /# Public/)
  assert.equal(extractFirstMarkdownHeading(source), "Public")
})

test("multiline recovery leaves a note visible without a closer in its container", () => {
  const source = ["before <!-- note", "", "> decoy -->", "", "continued after"].join("\n")
  assert.equal(omitMarkdownComments(source), source)
})

test("multiline recovery skips indexed code-owned closers across many openers", () => {
  const count = 400
  const openers = Array.from({ length: count }, (_unused, index) => `paragraph ${index} <!-- note ${index}`).join("\n\n")
  const codeClosers = Array.from({ length: count }, (_unused, index) => `literal \`--> ${index}\``).join("\n\n")
  const source = `${openers}\n\n${codeClosers}\n\n> decoy -->`

  assert.equal(omitMarkdownComments(source), source)
})

test("adjacent notes in a list preserve the marker when visible item text follows", () => {
  const source = "- <!-- one --> <!-- two --> visible";
  const projected = omitMarkdownComments(source);
  assert.match(projected, /^-.*visible$/);
});

test("a comment-only line with adjacent comments is removed as one unit", () => {
  const source = "  <!-- one --> <!-- two -->\n  # Title"
  assert.equal(omitMarkdownComments(source), "  # Title")
  assert.equal(extractFirstMarkdownHeading(source), "Title")
})

test("many comment openers before a heading closer are scanned once", () => {
  const source = `prefix ${"<!-- ".repeat(20_000)}\n\n# closing -->\n\n# Public`
  const projected = omitMarkdownComments(source)

  assert.match(projected, /^prefix /)
  assert.doesNotMatch(projected, /closing|<!--/)
  assert.match(projected, /# Public/)
})

test("a second block comment on the closing line can span lines without hiding later headings", () => {
  const source = "<!-- first --> <!-- second\n# Draft\n-->\n# Public"
  const projected = omitMarkdownComments(source)

  assert.doesNotMatch(projected, /second|Draft/)
  assert.match(projected, /# Public/)
  assert.equal(extractFirstMarkdownHeading(source), "Public")
})

test("a comment closed on a quoted continuation line does not hide following headings", () => {
  const source = "> <!-- draft\n> still hidden -->\n# Public"
  assert.equal(extractFirstMarkdownHeading(source), "Public")
})

test("a comment that reaches a quote boundary leaves the next Markdown line available", () => {
  const source = "> <!-- draft\n# Visible <!-- title note -->\n-->"
  assert.equal(extractFirstMarkdownHeading(source), "Visible")
  assert.doesNotMatch(omitMarkdownComments(source), /title note/)
})

test("comments after a quote boundary are removed while their visible suffix remains", () => {
  const source = "> <!-- draft\n<!-- visible note --> text"
  assert.equal(omitMarkdownComments(source), "text")
})

test("a multiline comment keeps the quote marker before a visible closing-line suffix", () => {
  assert.equal(omitMarkdownComments("> <!--\n> hidden\n> --> visible"), "> visible")
})

test("comment-only quote lines do not split surrounding quoted paragraphs", () => {
  const source = "> first\n> <!-- note -->\n> second"
  assert.equal(omitMarkdownComments(source), "> first\n> second")
})

test("a multiline inline comment keeps the quote marker at its visible suffix line", () => {
  const source = "> before <!-- draft\n> hidden --> after"
  assert.equal(omitMarkdownComments(source), "> before \n>  after")
})

test("a multiline inline comment keeps list indentation at its visible suffix line", () => {
  const source = "- <!-- draft\n  hidden --> visible\n- next"
  assert.equal(omitMarkdownComments(source), "- \n   visible\n- next")
})

test("a multiline comment-only list item leaves no empty bullet", () => {
  const source = "- <!-- draft\n  note -->\n- visible"
  assert.equal(omitMarkdownComments(source), "- visible")
})

test("a same-line list comment keeps its marker when visible continuation follows", () => {
  const projected = omitMarkdownComments("- <!-- note -->\n  Item")
  assert.match(projected, /^-\s*\n {2}Item$/)
})

test("a multiline list comment keeps its item when visible continuation follows", () => {
  const source = "- <!-- draft\n  note -->\n  visible\n- next"
  assert.equal(omitMarkdownComments(source), "- \n  \n  visible\n- next")
})

test("many inline comments are projected in one pass", () => {
  const source = `visible ${"<!-- note --> ".repeat(50_000)}`
  assert.equal(omitMarkdownComments(source).trim(), "visible")
})

test("comment-heavy fence exposure uses a single forward prefix scan", () => {
  const source = `${"<!-- note --> ".repeat(5_000)}\`\`\`text\n<!-- literal -->\n\`\`\``
  const projected = omitMarkdownComments(source)
  assert.doesNotMatch(projected, /<!-- note -->/)
  assert.match(projected, /<!-- literal -->/)
  assert.match(projected, /```text/)
})
