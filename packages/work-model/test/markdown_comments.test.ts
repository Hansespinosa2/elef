import assert from "node:assert/strict"
import test from "node:test"

import { extractFirstMarkdownHeading } from "../src/heading.js"
import { markdownCommentRanges, omitMarkdownComments, prepareMarkdownCommentInsertion, projectMarkdownComments, protectUnclosedMarkdownCommentOpeners, replaceSourceKeepingComments } from "../src/markdown_comments.js"

test("large whitespace and empty-comment sources project without Markdown content", () => {
  const source = `${"<!---->".repeat(10_000)}\n`
  assert.equal(omitMarkdownComments(source), "")
  assert.equal(omitMarkdownComments(`${source}visible`), "visible")
  assert.equal(omitMarkdownComments(`${"<!---->".repeat(10_000)}visible suffix.`), "visible suffix.")
  assert.equal(omitMarkdownComments(`${"<!---->".repeat(10_000)}\n   visible`), "   visible")
  assert.equal(omitMarkdownComments(`${"<!---->".repeat(10_000)}\r\nvisible`), "visible")
  assert.equal(omitMarkdownComments(`${"<!---->".repeat(10_000)}\n\nvisible`), "\nvisible")
  assert.equal(omitMarkdownComments(`${"<!---->".repeat(10_000)}visible<!-- later -->`), "visible")
  const indentedCode = `    ${"<!---->".repeat(10_000)}`
  assert.equal(omitMarkdownComments(indentedCode), indentedCode)
})

test("projection bounds allocations for a dense run of empty comments", () => {
  const source = "<!---->".repeat(100_000)
  const projection = projectMarkdownComments(source)

  assert.equal(projection.text, "")
  assert.deepEqual(projection.removedRanges, [{ from: 0, to: source.length }])
  assert.equal(projection.originalOffset(0), 0)
  assert.equal(projection.originalOffset(0, "after"), source.length)
  assert.equal(projection.projectedOffset(source.length), 0)
  assert.equal(projection.isRemovedOffset(source.length - 1), true)
  const comments = projection.sourceCommentRanges
  assert.equal(comments.length, 100_000)
  assert.deepEqual(comments[0], { from: 0, to: 7 })
  assert.deepEqual(comments.at(-1), { from: source.length - 7, to: source.length })
})

test("projection bounds allocations and preserves line context for dense empty comments", () => {
  const commentPrefix = "<!---->".repeat(100_000)
  for (const suffix of ["", "   ", "\n", "\r", "\r\n", "\n ", "\n   ", "\n    ", "\r\n    ", "\n\n   "]) {
    const source = commentPrefix + suffix
    const projection = projectMarkdownComments(source)
    const reference = projectMarkdownComments("<!---->".repeat(9_000) + suffix)
    const suffixLineEnding = /\r\n|\r|\n/.exec(suffix)?.[0]
    const removedEnd = suffixLineEnding
      ? commentPrefix.length + suffix.indexOf(suffixLineEnding) + suffixLineEnding.length
      : source.length

    assert.equal(projection.text, reference.text)
    assert.deepEqual(projection.removedRanges, [{ from: 0, to: removedEnd }])
    assert.equal(projection.originalOffset(0), 0)
    assert.equal(projection.originalOffset(0, "after"), removedEnd)
    assert.equal(projection.projectedOffset(source.length), projection.text.length)
    assert.equal(projection.isRemovedOffset(removedEnd - 1), true)
    assert.equal(projection.isRemovedOffset(source.length - 1), projection.text.length === 0)
    assert.deepEqual(projection.originalRanges(0, projection.text.length), projection.text.length ? [{ from: removedEnd, to: source.length }] : [])
    assert.equal(projection.hasOnlyWhitespaceBeforeOnSourceLine(0), reference.hasOnlyWhitespaceBeforeOnSourceLine(0))
    assert.equal(projection.hasCommentEndingOnSourceLineBefore(0), reference.hasCommentEndingOnSourceLineBefore(0))
  }
})

test("a dense empty-comment prefix keeps a following thematic break out of front matter parsing", () => {
  const source = `${"<!---->".repeat(4_500_000)}\n---\ntitle: x\n---\n# visible <!-- draft -->`
  assert.equal(omitMarkdownComments(source), "---\ntitle: x\n---\n# visible ")
})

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

test("front matter closing notes cannot overlap recovered body comments", () => {
  const source = [
    "---",
    "theme: dark",
    "--- <!-- closing note",
    "continued <!-- nested opener",
    "",
    "A --> visible",
    "",
    "<!-- body note",
    "",
    "continued --> tail"
  ].join("\n")
  const comments = markdownCommentRanges(source)

  assert.deepEqual(comments.map(comment => source.slice(comment.start, comment.end)), [
    "<!-- closing note\ncontinued <!-- nested opener\n\nA -->",
    "<!-- body note\n\ncontinued -->"
  ])
  assert.ok(comments.every((comment, index) => index === 0 || comments[index - 1]!.end <= comment.start))

  const bodyNote = comments[1]!
  const rewritten = replaceSourceKeepingComments(source, bodyNote.start, bodyNote.end, "replacement")
  assert.equal(rewritten.split("continued <!-- nested opener").length - 1, 1)
  assert.equal(rewritten.split("<!-- body note").length - 1, 1)
})

test("front matter sequence mapping values keep notes as comments", () => {
  const source = "---\nmetadata:\n  - -\"x\": <!-- draft note --> \"value\"\n---\n# Body"
  const projection = projectMarkdownComments(source)

  assert.equal(projection.sourceCommentRanges.length, 1)
  assert.doesNotMatch(projection.text, /draft note/)
  assert.match(projection.text, /\"value\"/)
})

test("body comment recovery starts immediately after a same-line front matter note", () => {
  const source = "---\ntheme: dark\n--- <!-- closing\n--><!-- body\n\ncontinued -->\n"
  const comments = markdownCommentRanges(source)

  assert.deepEqual(comments.map(comment => source.slice(comment.start, comment.end)), [
    "<!-- closing\n-->",
    "<!-- body\n\ncontinued -->"
  ])
  assert.doesNotMatch(omitMarkdownComments(source), /body|continued/)
})

test("many unmatched comment openers are protected in one source pass", () => {
  const count = 3_000
  const source = `text ${"<!-- unmatched ".repeat(count)}`
  const protectedSource = protectUnclosedMarkdownCommentOpeners(source)

  assert.ok(protectedSource.startsWith("text "))
  assert.equal(protectedSource.split("\\<!--").length - 1, count)
  assert.equal(prepareMarkdownCommentInsertion(source), protectedSource)

  const fencedSource = "<!-- unmatched\n```md\n<!-- literal\n```"
  assert.equal(protectUnclosedMarkdownCommentOpeners(fencedSource), "\\<!-- unmatched\n```md\n<!-- literal\n```")

  const exposedAfterEscape = "`x\n<!--`"
  assert.equal(protectUnclosedMarkdownCommentOpeners(exposedAfterEscape), "`x\n\\<!--`")
  const retained = `${prepareMarkdownCommentInsertion("`x\n<!--`visible", "<!-- hidden note -->")}<!-- hidden note -->`
  assert.match(omitMarkdownComments(retained), /visible/)
  assert.match(retained, /<!-- hidden note -->/)

  const indentedSource = "    <!-- literal -->\n\n<!-- unmatched"
  assert.equal(protectUnclosedMarkdownCommentOpeners(indentedSource), "    <!-- literal -->\n\n\\<!-- unmatched")
  const tabIndentedSource = "\t<!-- literal -->\n\n<!-- unmatched"
  assert.equal(protectUnclosedMarkdownCommentOpeners(tabIndentedSource), "\t<!-- literal -->\n\n\\<!-- unmatched")

  const indentedSuffix = `${"<!-- unmatched ".repeat(count)}\n\tindented prose`
  const protectedIndentedSuffix = protectUnclosedMarkdownCommentOpeners(indentedSuffix)
  assert.equal(protectedIndentedSuffix.split("\\<!--").length - 1, count)
  assert.ok(protectedIndentedSuffix.endsWith("\n\tindented prose"))
})

test("a composed opener crossing the insertion prefix is escaped without hiding visible text", () => {
  const insertion = prepareMarkdownCommentInsertion("-- visible", "<!-- retained note -->", "", "<!")
  const source = `<!${insertion}<!-- retained note -->`

  assert.match(insertion, /^\\-- visible/)
  assert.match(omitMarkdownComments(source), /visible/)
  assert.doesNotMatch(omitMarkdownComments(source), /retained note/)
})

test("retained-note insertion batches unmatched openers before trailing horizontal whitespace", () => {
  const count = 3_000
  const sources = [`${"<!-- ".repeat(count)}\t`, `${"<!-- ".repeat(count)}\n\t`]

  for (const source of sources) {
    const prepared = prepareMarkdownCommentInsertion(source, "<!-- retained -->")
    assert.equal(prepared.split("\\<!--").length - 1, count)
  }
})

test("unmatched openers before tab-indented literal delimiters stay linear", () => {
  const count = 2_000
  const source = `text ${"<!--".repeat(count)}\n\n\tindented <!-- literal -->`

  const protectedSource = protectUnclosedMarkdownCommentOpeners(source)

  assert.equal(protectedSource.split("\\<!--").length - 1, count)
  assert.ok(protectedSource.endsWith("\n\n\tindented <!-- literal -->"))
})

test("batching unmatched openers tolerates plain tildes and earlier comments", () => {
  const count = 3_000
  const unmatched = "<!-- ".repeat(count)
  const sources = [
    `text ${unmatched}~`,
    `<!-- earlier -->\ntext ${unmatched}~`
  ]

  for (const source of sources) {
    const protectedSource = protectUnclosedMarkdownCommentOpeners(source)
    assert.equal(protectedSource.split("\\<!--").length - 1, count)
    assert.equal(prepareMarkdownCommentInsertion(source), protectedSource)
  }
  assert.ok(protectUnclosedMarkdownCommentOpeners(sources[1]!).startsWith("<!-- earlier -->\n"))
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
  assert.equal(omitMarkdownComments(unfinished), unfinished);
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

test("a multiline note on the front-matter delimiter keeps the body on its own line", () => {
  const source = "---\ntheme: dark\n--- <!-- close\n--> # Public\n";
  const projected = omitMarkdownComments(source);
  assert.match(projected, /^---[ \t]*\n[ \t]*# Public/m);
  assert.equal(extractFirstMarkdownHeading(source), "Public");
});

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

test("unmatched comment openers after the last closer do not rescan the suffix", () => {
  const source = `--> ${"<!--".repeat(5_000)}`
  assert.equal(omitMarkdownComments(source), source)
})

test("unmatched comment openers in a later paragraph do not rescan the suffix", () => {
  const source = `Earlier paragraph.\n\n--> ${"<!--".repeat(5_000)}`
  assert.equal(omitMarkdownComments(source), source)
})

test("many comment openers before a heading closer are scanned once", () => {
  const source = `prefix ${"<!-- ".repeat(20_000)}\n\n# closing -->\n\n# Public`
  const projected = omitMarkdownComments(source)

  assert.match(projected, /^prefix /)
  assert.doesNotMatch(projected, /closing|<!--/)
  assert.match(projected, /# Public/)
})

test("front matter headings are found after a delimiter-attached multiline comment", () => {
  const source = "---\ntheme: dark\n--- <!-- note\n# Draft\n-->\n# Public"
  assert.equal(extractFirstMarkdownHeading(source), "Public")
})

test("a second block comment on the closing line can span lines without hiding later headings", () => {
  const source = "<!-- first --> <!-- second\n# Draft\n-->\n# Public"
  const projected = omitMarkdownComments(source)

  assert.doesNotMatch(projected, /second|Draft/)
  assert.match(projected, /# Public/)
  assert.equal(extractFirstMarkdownHeading(source), "Public")
})

test("comment-looking text inside YAML plain scalars stays literal", () => {
  const source = [
    "---",
    "title: owner's doc",
    "subtitle: note - &item \"literal <!-- dash in scalar -->\"",
    "summary: note, &item \"literal <!-- comma in scalar -->\"",
    "summary2: note [ &item \"literal <!-- bracket in scalar -->\"",
    "<!-- hidden -->",
    "---",
    "# Visible"
  ].join("\n")
  const projected = omitMarkdownComments(source)
  assert.match(projected, /<!-- dash in scalar -->/)
  assert.match(projected, /<!-- comma in scalar -->/)
  assert.match(projected, /<!-- bracket in scalar -->/)
  assert.doesNotMatch(projected, /<!-- hidden -->/)
  assert.equal(extractFirstMarkdownHeading(source), "Visible")
})

test("comment-looking text inside a flow-style YAML plain scalar stays literal", () => {
  const source = "---\nmeta: [one, literal <!-- keep -->, <!-- literal element -->]\n<!-- hidden note -->\n---\n# Visible"
  const projected = omitMarkdownComments(source)

  assert.match(projected, /literal <!-- keep -->/)
  assert.match(projected, /<!-- literal element -->/)
  assert.doesNotMatch(projected, /hidden note/)
  assert.equal(extractFirstMarkdownHeading(source), "Visible")
})

test("an apostrophe in a preceding plain scalar does not hide a later flow item comment", () => {
  const source = "---\ntitle: don't\nmeta: [<!-- keep -->]\n---\n# Body"
  const projected = omitMarkdownComments(source)

  assert.match(projected, /title: don't/)
  assert.match(projected, /<!-- keep -->/)
})

test("repeated unmatched comment markers in flow metadata are scanned linearly", () => {
  const source = `---\nmeta: [${"<!--, ".repeat(4_000)}]\n---\n# Body`
  assert.equal(omitMarkdownComments(source), source)
})

test("comment-looking text in a multiline YAML flow scalar stays literal", () => {
  const source = "---\nmeta: [\n  literal <!-- keep -->\n]\n---\n# Visible"
  assert.match(omitMarkdownComments(source), /literal <!-- keep -->/)
})

test("comment-looking text at equal indentation continues a YAML plain scalar", () => {
  const source = "---\nnote:\n  plain\n  <!-- SearchToken -->\n---\n# Visible"
  const projected = omitMarkdownComments(source)

  assert.match(projected, /<!-- SearchToken -->/)
  assert.equal(extractFirstMarkdownHeading(source), "Visible")
})

test("comment markers inside quoted front matter values stay literal", () => {
  const source = [
    "---",
    "title: \"Draft <!-- kept --> title\"",
    "subtitle: 'It''s <!-- also kept -->'",
    "items:",
    "  - &item \"literal <!-- anchored -->\"",
    "  - \"literal <!-- sequence -->\"",
    "  - - \"literal <!-- nested sequence -->\"",
    "  ? \"literal <!-- explicit key -->\": value",
    "flow: [\"literal <!-- flow sequence -->\", {key: \"literal <!-- flow map -->\"}]",
    "flowKey: {? \"literal <!-- flow key -->\" : value}",
    "<!-- hidden -->",
    "---",
    "# Visible"
  ].join("\n")
  const projected = omitMarkdownComments(source)
  assert.match(projected, /<!-- kept -->/)
  assert.match(projected, /<!-- also kept -->/)
  assert.match(projected, /<!-- anchored -->/)
  assert.match(projected, /<!-- sequence -->/)
  assert.match(projected, /<!-- nested sequence -->/)
  assert.match(projected, /<!-- explicit key -->/)
  assert.match(projected, /<!-- flow sequence -->/)
  assert.match(projected, /<!-- flow map -->/)
  assert.match(projected, /<!-- flow key -->/)
  assert.doesNotMatch(projected, /<!-- hidden -->/)
})

test("source notes after flow-map openers are omitted from front matter", () => {
  const source = [
    "---",
    "meta: {<!-- SecretMarker --> key: value}",
    "theme: dark",
    "---",
    "# Visible"
  ].join("\n")

  assert.doesNotMatch(omitMarkdownComments(source), /SecretMarker/)
  assert.equal(extractFirstMarkdownHeading(source), "Visible")
})

test("comment markers inside multiline quoted front matter values stay literal", () => {
  const source = "---\ntitle: \"A description\n  with <!-- literal --> inside\"\n<!-- hidden -->\n---\n# Visible"
  const projected = omitMarkdownComments(source)
  assert.match(projected, /<!-- literal -->/)
  assert.doesNotMatch(projected, /<!-- hidden -->/)
})

test("comment markers in an indented plain-scalar continuation stay literal", () => {
  for (const separator of ["", "\n"]) {
    const source = `---\nnote: plain\n${separator}  \"with <!-- hidden --> text\"\n---\n# Visible`
    assert.match(omitMarkdownComments(source), /<!-- hidden -->/)
  }
})

test("same-indent plain-scalar continuation comments remain literal", () => {
  const source = "---\nnote:\n  plain\n  <!-- SearchToken -->\n---\n# Visible"

  assert.match(omitMarkdownComments(source), /<!-- SearchToken -->/)
})

test("a standalone Markdown comment preserves plain-scalar continuation context", () => {
  const source = "---\ntitle: plain\n<!-- gap -->\n  \"with <!-- hidden --> text\"\n---\n# Visible"
  const projected = omitMarkdownComments(source)
  assert.doesNotMatch(projected, /<!-- gap -->/)
  assert.match(projected, /<!-- hidden -->/)
})

test("comment markers inside YAML block scalar data stay literal", () => {
  const source = [
    "---",
    "description: |",
    "  Here is <!-- literal --> content",
    "summary: >-",
    "  Folded <!-- also literal --> data",
    "<!-- hidden -->",
    "---",
    "# Visible"
  ].join("\n")
  const projected = omitMarkdownComments(source)
  assert.match(projected, /<!-- literal -->/)
  assert.match(projected, /<!-- also literal -->/)
  assert.doesNotMatch(projected, /<!-- hidden -->/)

  const crlf = [
    "---",
    "description: |",
    "  Here <!-- CRLF literal --> content",
    "<!-- hidden CRLF -->",
    "---",
    "# Visible"
  ].join("\r\n")
  const projectedCrlf = omitMarkdownComments(crlf)
  assert.match(projectedCrlf, /<!-- CRLF literal -->/)
  assert.doesNotMatch(projectedCrlf, /<!-- hidden CRLF -->/)
})

test("YAML mapping keys beginning with a dash keep explicit block scalar comments literal", () => {
  const source = "---\n-foo: |2\n  <!-- literal -->\n  value\n---\n# Visible"
  assert.match(omitMarkdownComments(source), /<!-- literal -->/)
})

test("a standalone Markdown comment leaves block-scalar context intact", () => {
  const source = [
    "---",
    "description: |",
    "  first <!-- literal first -->",
    "<!-- gap -->",
    "  second <!-- literal second -->",
    "summary: value",
    "---",
    "# Visible"
  ].join("\n")
  const projected = omitMarkdownComments(source)
  assert.match(projected, /<!-- literal first -->/)
  assert.doesNotMatch(projected, /<!-- gap -->/)
  assert.match(projected, /<!-- literal second -->/)
})

test("explicit YAML block-scalar indentation ends at its declared boundary", () => {
  const source = "---\ndescription: |2\n  data\n <!-- hidden -->\nsummary: value\n---\n# Visible"
  assert.doesNotMatch(omitMarkdownComments(source), /<!-- hidden -->/)
})

test("explicit YAML indentation accounts for compact sequence mappings", () => {
  const sibling = "---\nitems:\n  - description: |2\n      data\n    <!-- hidden -->\n  - other: value\n---\n# Visible"
  const projectedSibling = omitMarkdownComments(sibling)
  assert.doesNotMatch(projectedSibling, /<!-- hidden -->/)
  assert.equal(extractFirstMarkdownHeading(projectedSibling), "Visible")

  const scalar = "---\n- foo: |2\n    literal <!-- keep -->\n  <!-- hidden sibling comment -->\n---\n# Visible"
  const projectedScalar = omitMarkdownComments(scalar)
  assert.doesNotMatch(projectedScalar, /<!-- hidden sibling comment -->/)
  assert.match(projectedScalar, /<!-- keep -->/)
  assert.equal(extractFirstMarkdownHeading(projectedScalar), "Visible")

  const nestedSequence = "---\n- - |2\n    literal <!-- keep -->\n  <!-- hidden sibling comment -->\n  - sibling\n---\n# Visible"
  const projectedNestedSequence = omitMarkdownComments(nestedSequence)
  assert.doesNotMatch(projectedNestedSequence, /<!-- hidden sibling comment -->/)
  assert.match(projectedNestedSequence, /<!-- keep -->/)
  assert.equal(extractFirstMarkdownHeading(projectedNestedSequence), "Visible")

  const compactNestedSequence = "---\nitems:\n  - - |2\n      data\n    <!-- hidden -->\n    - sibling\n---\n# Visible"
  const projectedCompactNestedSequence = omitMarkdownComments(compactNestedSequence)
  assert.doesNotMatch(projectedCompactNestedSequence, /<!-- hidden -->/)
  assert.equal(extractFirstMarkdownHeading(projectedCompactNestedSequence), "Visible")

  const compactNestedSequenceInMapping = "---\nitems:\n  - - |2\n      data\n    # <!-- hidden -->\n    - sibling\n---\n# Visible"
  const projectedCompactNestedSequenceInMapping = omitMarkdownComments(compactNestedSequenceInMapping)
  assert.doesNotMatch(projectedCompactNestedSequenceInMapping, /<!-- hidden -->/)
  assert.equal(extractFirstMarkdownHeading(projectedCompactNestedSequenceInMapping), "Visible")
})

test("quote-heavy plain front matter remains a linear scan", () => {
  const source = `---\ntitle: plain ${'"'.repeat(8_000)}\n<!-- hidden -->\n---\n# Visible`
  assert.doesNotMatch(omitMarkdownComments(source), /<!-- hidden -->/)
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
