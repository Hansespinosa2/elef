import assert from "node:assert/strict"
import test from "node:test"

import { extractFirstMarkdownHeading } from "../src/heading.js"
import { omitMarkdownComments } from "../src/markdown_comments.js"

test("comments in a block quote end at the quote boundary", () => {
  const source = "> <!-- draft\n\n# Public\n\n<!-- second -->"
  const projected = omitMarkdownComments(source)
  assert.match(projected, /# Public/)
  assert.doesNotMatch(projected, /<!-- second -->/)
  assert.equal(extractFirstMarkdownHeading(source), "Public")
})

test("a comment-only line with adjacent comments is removed as one unit", () => {
  const source = "  <!-- one --> <!-- two -->\n  # Title"
  assert.equal(omitMarkdownComments(source), "  # Title")
  assert.equal(extractFirstMarkdownHeading(source), "Title")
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

test("many inline comments are projected in one pass", () => {
  const source = `visible ${"<!-- note --> ".repeat(50_000)}`
  assert.equal(omitMarkdownComments(source).trim(), "visible")
})
