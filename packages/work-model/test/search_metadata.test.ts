import assert from "node:assert/strict"
import test from "node:test"

import {
  extractMarkdownSearchHeadingLines,
  extractMarkdownSearchHeadings,
  extractMarkdownSearchProjection
} from "../src/heading.js"

test("search headings share whitespace and fence rules with UTF-8 byte offsets", () => {
  const source = [
    "---",
    'elef_aliases: ["Earlier title"]',
    "---",
    "😀 Intro text",
    "\t# Tab heading",
    "",
    "# Visible Σ",
    "\u00a0## Nbsp heading",
    "",
    "~~~markdown",
    "# Hidden fence heading",
    "~~~",
    "",
    "## Another heading"
  ].join("\n")
  const headings = extractMarkdownSearchHeadingLines(source, "document")

  assert.deepEqual(headings.map((heading) => heading.markdown), ["\t# Tab heading", "# Visible Σ", "\u00a0## Nbsp heading", "## Another heading"])
  assert.deepEqual(
    headings.map((heading) => heading.sourceStartByte),
    [
      new TextEncoder().encode(source.slice(0, source.indexOf("\t# Tab heading"))).length,
      new TextEncoder().encode(source.slice(0, source.indexOf("# Visible Σ"))).length,
      new TextEncoder().encode(source.slice(0, source.indexOf("\u00a0## Nbsp heading"))).length,
      new TextEncoder().encode(source.slice(0, source.indexOf("## Another heading"))).length
    ]
  )
})

test("compact search heading projection preserves delimiter trimEnd semantics", () => {
  const source = "---\n# Metadata note\nkey: x\n\u00a0---\n# Real heading\n"

  assert.equal(extractMarkdownSearchHeadings(source, "document"), "# Metadata note\n# Real heading")
  const projection = extractMarkdownSearchProjection(source, "document")
  assert.equal(projection.headingText, "# Metadata note\n# Real heading")
  assert.deepEqual(
    projection.headingCheckpoints,
    [
      {
        headingTextOffset: 0,
        sourceOffset: new TextEncoder().encode(source.slice(0, source.indexOf("# Metadata note"))).length
      }
    ]
  )
})

test("compact heading projection handles dense heading documents with sparse checkpoints", () => {
  const source = "# dense heading\n".repeat(200_000)
  const projection = extractMarkdownSearchProjection(source, "document")

  assert.equal(projection.headingText.split("\n").length, 200_000)
  assert.equal(projection.headingText.length, source.length - 1)
  assert.ok(projection.headingCheckpoints.length <= Math.ceil(source.length / (16 * 1024)) + 1)
})
