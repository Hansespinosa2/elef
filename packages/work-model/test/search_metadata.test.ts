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

test("search metadata removes comment text from body and headings with codepoint ranges", () => {
  const source = "😀 # Visible\n\n<!-- hidden body needle -->\n# <!-- hidden heading needle --> Public\ntext <!-- inline needle --> visible"
  const projection = extractMarkdownSearchProjection(source, "document")
  const sourceCharacters = Array.from(source)
  const removedText = projection.sourceRemovedRanges
    .map(({ from, to }) => sourceCharacters.slice(from, to).join(""))
    .join("")
  const headingLines = extractMarkdownSearchHeadingLines(source, "document")

  assert.equal(projection.commentProjectionComplete, true)
  assert.match(removedText, /hidden body needle/)
  assert.match(removedText, /hidden heading needle/)
  assert.match(removedText, /inline needle/)
  assert.doesNotMatch(projection.headingText, /hidden heading needle/)
  assert.deepEqual(headingLines.map(({ markdown }) => markdown.includes("Public")), [true])
  assert.equal(headingLines[0]?.sourceStartByte, new TextEncoder().encode(source.slice(0, source.indexOf("# <!--"))).length)
})

test("comment masking preserves UTF-8 heading offsets and sparse checkpoints", () => {
  const encoder = new TextEncoder()
  const source = `<!-- café 😀 -->\n# Huge <!-- café 😀 -->${"x".repeat(40_000)}`
  const headingStart = source.indexOf("# Huge")
  const inlineCommentStart = source.indexOf("<!--", headingStart)
  const inlineCommentEnd = source.indexOf("-->", inlineCommentStart) + 3
  const headingLines = extractMarkdownSearchHeadingLines(source, "document")
  const projection = extractMarkdownSearchProjection(source, "document")

  assert.equal(
    headingLines[0]?.sourceStartByte,
    encoder.encode(source.slice(0, headingStart)).length
  )

  for (const checkpoint of projection.headingCheckpoints) {
    let sourceByteOffset = 0
    let sourceUtf16Offset = 0
    for (const character of source) {
      if (sourceByteOffset === checkpoint.sourceOffset) break
      sourceByteOffset += encoder.encode(character).length
      sourceUtf16Offset += character.length
    }
    assert.equal(sourceByteOffset, checkpoint.sourceOffset, "checkpoint is on a UTF-8 boundary")

    let projectedPrefix: string
    if (sourceUtf16Offset <= inlineCommentStart) {
      projectedPrefix = source.slice(headingStart, sourceUtf16Offset)
    } else {
      const commentPrefix = source
        .slice(inlineCommentStart, Math.min(sourceUtf16Offset, inlineCommentEnd))
        .replace(/[^\r\n]/g, " ")
      projectedPrefix = source.slice(headingStart, inlineCommentStart) + commentPrefix
      if (sourceUtf16Offset > inlineCommentEnd) {
        projectedPrefix += source.slice(inlineCommentEnd, sourceUtf16Offset)
      }
    }
    assert.equal(
      checkpoint.headingTextOffset,
      encoder.encode(projectedPrefix).length,
      "heading checkpoint maps to the same point in the comment-masked projection"
    )
  }
})

test("search metadata declines comment projections with an excessive range count", () => {
  const source = "<!-- x -->".repeat(100_001)
  const projection = extractMarkdownSearchProjection(source, "document")

  assert.equal(projection.commentProjectionComplete, false)
  assert.equal(projection.headingText, "")
  assert.deepEqual(projection.sourceRemovedRanges, [])
})

test("compact heading projection handles dense heading documents with sparse checkpoints", () => {
  const source = "# dense heading\n".repeat(200_000)
  const projection = extractMarkdownSearchProjection(source, "document")

  assert.equal(projection.headingText.split("\n").length, 200_000)
  assert.equal(projection.headingText.length, source.length - 1)
  assert.ok(projection.headingCheckpoints.length <= Math.ceil(source.length / (16 * 1024)) + 1)
})
