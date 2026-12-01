import { addSlide, deleteSlide, moveBlock, moveSlide } from "../src/document_transforms.js"
import test from "node:test"
import assert from "node:assert/strict"
import { extractFirstMarkdownHeading } from "../src/heading.js"
import { initialFrontMatter } from "../src/style_vocab.js"
import {
  frontMatterHasKey,
  buildEditorMap,
  omitMarkdownComments,
  removeBlock,
  normalizeThemeValue,
  normalizeTypographyValue,
  readStyle,
  readStyleOverrides,
  replaceFirstHeading,
  sourceAnchorLines,
  withAppearanceValue,
  withFrontMatterValue
} from "../src/index.js"

test("style normalization keeps vocabulary values and falls back otherwise", () => {
  assert.equal(normalizeThemeValue("dark"), "dark")
  assert.equal(normalizeThemeValue("light"), "light")
  assert.equal(normalizeThemeValue("match"), "match")
  assert.equal(normalizeThemeValue("unknown"), "match")
  assert.equal(normalizeThemeValue("book"), "match")
  assert.equal(normalizeThemeValue(""), "match")
  assert.equal(normalizeTypographyValue("modern"), "modern")
  assert.equal(normalizeTypographyValue("technical"), "technical")
  assert.equal(normalizeTypographyValue("book"), "book")
  assert.equal(normalizeTypographyValue("dark"), "book")
  assert.equal(normalizeTypographyValue(""), "book")
})

test("style normalization strips quotes and whitespace-introduced comments", () => {
  assert.equal(normalizeThemeValue('"dark"'), "dark")
  assert.equal(normalizeThemeValue("'light'"), "light")
  assert.equal(normalizeThemeValue('"dark'), "match")
  assert.equal(normalizeThemeValue("dark # work theme"), "dark")
  assert.equal(normalizeThemeValue('"dark" # work theme'), "dark")
  assert.equal(normalizeThemeValue("  dark   \t# work theme"), "dark")
  assert.equal(normalizeThemeValue("dark#x"), "match")
  assert.equal(normalizeTypographyValue("'modern' # body"), "modern")
  assert.equal(normalizeTypographyValue("modern#x"), "book")
})

test("style overrides report explicit valid values and null otherwise", () => {
  assert.deepEqual(readStyleOverrides("---\ntheme: dark\ntypography: modern\n---\n# T"), { theme: "dark", typography: "modern" })
  assert.deepEqual(readStyleOverrides("---\ntheme: unknown\n---\n# T"), { theme: null, typography: null })
  assert.deepEqual(readStyleOverrides("---\ntitle: A\n---\n# T"), { theme: null, typography: null })
  assert.deepEqual(readStyleOverrides("# T\n\ntheme: dark\n"), { theme: null, typography: null })
  assert.deepEqual(readStyleOverrides("---\ntheme: dark\ntheme: light\n---\n# T"), { theme: "dark", typography: null })
  assert.deepEqual(readStyleOverrides("---\ntheme: unknown\ntheme: dark\n---\n# T"), { theme: null, typography: null })
  assert.deepEqual(readStyleOverrides("---\ntheme: \"dark\" # x\n---\n# T"), { theme: "dark", typography: null })
  assert.deepEqual(readStyleOverrides("---\ntitle: theme: dark\n---\n# T"), { theme: null, typography: null })
  assert.deepEqual(readStyleOverrides("---\ntitle: A\n---\ntheme: dark\n"), { theme: null, typography: null })
  assert.deepEqual(readStyleOverrides("---\r\ntheme: dark\r\n---\r\n# T"), { theme: "dark", typography: null })
  assert.deepEqual(readStyleOverrides("\uFEFF---\ntheme: dark\n---\n# T"), { theme: "dark", typography: null })
  assert.deepEqual(readStyleOverrides("---\n theme: dark\ntitle: x\n---\n# T"), { theme: null, typography: null })
})

test("appearance updates preserve quoted keys and find YAML comments outside scalar values", () => {
  const quotedKey = "---\ntitle: A\n\"theme\": dark\n---\n# Body"
  assert.equal(withFrontMatterValue(quotedKey, "theme", "light"), "---\ntitle: A\n\"theme\": light\n---\n# Body")
  assert.equal(withFrontMatterValue(quotedKey, "theme", null), "---\ntitle: A\n---\n# Body")
  assert.equal(
    withFrontMatterValue('---\ntheme: "A # B"\n---\n# Body', "theme", '"C"'),
    '---\ntheme: "C"\n---\n# Body'
  )
  assert.equal(
    withFrontMatterValue('---\ntheme: "A # B" # rationale\n---\n# Body', "theme", '"C"'),
    '---\ntheme: "C" # rationale\n---\n# Body'
  )
  const notedValue = '---\ntheme: <!-- keep --> dark # rationale\n---\n# Body'
  const updatedNotedValue = withFrontMatterValue(notedValue, "theme", "light")
  assert.equal(updatedNotedValue, '---\ntheme: <!-- keep --> light # rationale\n---\n# Body')
  assert.equal(readStyle(updatedNotedValue).theme, "light")

  assert.equal(
    withFrontMatterValue("---\nlabel: Paul's # rationale\n---\n# Body", "label", "New label"),
    "---\nlabel: New label # rationale\n---\n# Body"
  )

  const flow = "---\nitems: [a, # keep this note\n  b]\n---\n# Body"
  assert.equal(
    withFrontMatterValue(flow, "items", "[c]"),
    "---\nitems: [c]\n# keep this note\n---\n# Body"
  )
  assert.equal(
    withFrontMatterValue(flow, "items", null),
    "<!-- # keep this note -->\n# Body"
  )
  const anchoredFlow = "---\nitems: &items [a, # keep this note\n  b]\n---\n# Body"
  assert.equal(
    withFrontMatterValue(anchoredFlow, "items", "[c]"),
    "---\nitems: &items [c]\n# keep this note\n---\n# Body"
  )
  assert.equal(
    withFrontMatterValue('---\nitems: [!foo "Paul # literal", b] # rationale\n---\n# Body', "items", "[c]"),
    "---\nitems: [c] # rationale\n---\n# Body"
  )
  const notedAnchoredFlow = '---\nitems: &items [\n  "A",\n  <!-- keep this note -->\n  "B"]\nother: x\n---\n# Body'
  assert.equal(
    withFrontMatterValue(notedAnchoredFlow, "items", "[c]"),
    '---\nitems: &items [c] <!-- keep this note -->\nother: x\n---\n# Body'
  )
  assert.equal(
    withFrontMatterValue(notedAnchoredFlow, "items", null),
    '---\n<!-- keep this note -->\nother: x\n---\n# Body'
  )
  const bracketNoteFlow = '---\nitems: [a,\n  <!-- keep ] -->\n  b]\nother: x\n---\n# Body'
  assert.equal(
    withFrontMatterValue(bracketNoteFlow, "items", "[c]"),
    '---\nitems: [c] <!-- keep ] -->\nother: x\n---\n# Body'
  )
  assert.equal(
    withFrontMatterValue(bracketNoteFlow, "items", null),
    '---\n<!-- keep ] -->\nother: x\n---\n# Body'
  )
  const lastFieldFlowNote = '---\nitems: [a,\n  # keep this note\n  b]\n---\n# Body'
  assert.equal(
    withFrontMatterValue(lastFieldFlowNote, "items", null),
    '<!-- # keep this note -->\n# Body'
  )
  assert.equal(
    withFrontMatterValue('---\nitems: [a] # rationale\n---\n# Body', "items", null),
    '<!-- # rationale -->\n# Body'
  )
  assert.equal(
    withFrontMatterValue('---\ntheme: dark # note <!-- opener --> --!> tail\n---\n# Body', "theme", null),
    '<!-- # note &lt;!-- opener --&gt; --!&gt; tail -->\n# Body'
  )
  const interleavedFlowNotes = '---\nitems: [a,\n  <!-- first note -->\n  # second note\n  b]\nother: x\n---\n# Body'
  assert.equal(
    withFrontMatterValue(interleavedFlowNotes, "items", null),
    '---\n<!-- first note -->\n# second note\nother: x\n---\n# Body'
  )
  const trailingFlowNote = '---\nitems: [a] <!-- keep after value # literal -->\nother: x\n---\n# Body'
  assert.equal(
    withFrontMatterValue(trailingFlowNote, "items", null),
    '---\n<!-- keep after value # literal -->\nother: x\n---\n# Body'
  )
  const trailingFlowMarkdownAndYamlNotes = '---\nitems: [a] <!-- keep before the YAML note --> # rationale\nother: x\n---\n# Body'
  assert.equal(
    withFrontMatterValue(trailingFlowMarkdownAndYamlNotes, "items", null),
    '---\n<!-- keep before the YAML note -->\n# rationale\nother: x\n---\n# Body'
  )
})

test("removing a YAML block scalar drops its data without exposing comment-like content", () => {
  const finalField = '---\ndescription: |\n  # literal block-scalar data\n---\n# Body'
  assert.equal(withFrontMatterValue(finalField, "description", null), "# Body")

  const retainedField = '---\ndescription: |\n  # literal block-scalar data\ntheme: dark\n---\n# Body'
  assert.equal(
    withFrontMatterValue(retainedField, "description", null),
    '---\ntheme: dark\n---\n# Body'
  )

  const retainedNote = '---\ndescription: |\n  # literal block-scalar data\n# keep this YAML note\n---\n# Body'
  assert.equal(
    withFrontMatterValue(retainedNote, "description", null),
    '<!-- # keep this YAML note -->\n# Body'
  )

  const explicitScalar = '---\ndescription: |2\n    literal block-scalar text\n  # literal comment-like data\n# keep this YAML note\n---\n# Body'
  assert.equal(
    withFrontMatterValue(explicitScalar, "description", null),
    '<!-- # keep this YAML note -->\n# Body'
  )

  const nextLineIndicator = '---\ndescription:\n  |2-\n    # literal block-scalar data\ntheme: dark\n---\n# Body'
  assert.equal(
    withFrontMatterValue(nextLineIndicator, "description", null),
    '---\ntheme: dark\n---\n# Body'
  )

  const nextLineExplicitIndent = '---\ndescription:\n  |2-\n  # literal block-scalar data\ntheme: dark\n---\n# Body'
  assert.equal(
    withFrontMatterValue(nextLineExplicitIndent, "description", null),
    '---\ntheme: dark\n---\n# Body'
  )

  const dottedKey = '---\na.b: |2\n  literal data\n  # literal comment-like data\ntheme: dark\n---\n# Body'
  assert.equal(
    withFrontMatterValue(dottedKey, "a.b", null),
    '---\ntheme: dark\n---\n# Body'
  )

  const colonKey = '---\na:b: |2\n  literal data\n  # literal comment-like data\ntheme: dark\n---\n# Body'
  assert.equal(
    withFrontMatterValue(colonKey, "a:b", null),
    '---\ntheme: dark\n---\n# Body'
  )
})

test("front matter key lookup matches whole keys at line start", () => {
  const source = "---\ntheme: dark\ntypography: modern\n---\n# T"
  assert.equal(frontMatterHasKey(source, "theme"), true)
  assert.equal(frontMatterHasKey(source, "typography"), true)
  assert.equal(frontMatterHasKey(source, "missing"), false)
  assert.equal(frontMatterHasKey(source, "the"), false)
  assert.equal(frontMatterHasKey("# T\n\ntheme: dark\n", "theme"), null)
  assert.equal(frontMatterHasKey("---\n theme: dark\ntitle: x\n---\n# T", "theme"), true)
  assert.equal(frontMatterHasKey("---\ntitle: x\n---\n# T", "a.b"), false)
  assert.equal(frontMatterHasKey("---\na.b: 1\ntitle: x\n---\n# T", "a.b"), true)
  assert.equal(withFrontMatterValue("---\n123abc: old\n---\n# Body", "123abc", "new"), "---\n123abc: new\n---\n# Body")
  assert.throws(() => frontMatterHasKey(null, "theme"), TypeError)
})

test("front matter writes create, replace, and remove values", () => {
  assert.equal(withFrontMatterValue("# T\n", "theme", "dark"), "---\ntheme: dark\n---\n# T\n")
  assert.equal(
    withFrontMatterValue("---\ntitle: A\n---\n# T\n", "theme", "dark"),
    "---\ntitle: A\ntheme: dark\n---\n# T\n"
  )
  assert.equal(
    withFrontMatterValue("---\ntheme: light\ntitle: A\n---\n# T\n", "theme", "dark"),
    "---\ntheme: dark\ntitle: A\n---\n# T\n"
  )
  assert.equal(
    withFrontMatterValue("---\ntheme: light\ntitle: A\n---\n# T\n", "theme", null),
    "---\ntitle: A\n---\n# T\n"
  )
  assert.equal(
    withFrontMatterValue("---\ntheme: light\ntitle: A\n---\n# T\n", "theme", undefined),
    "---\ntitle: A\n---\n# T\n"
  )
  assert.equal(
    withFrontMatterValue("---\ntheme: light\ntitle: A\n---\n# T\n", "theme", ""),
    "---\ntheme: \ntitle: A\n---\n# T\n"
  )
})

test("front matter removal strips the last key and its empty block", () => {
  assert.equal(withFrontMatterValue("---\ntheme: light\n---\n# T\n", "theme", null), "# T\n")
  assert.equal(
    withFrontMatterValue("---\ntheme: dark\n<!-- note -->\n---\n# Body", "theme", null),
    "<!-- note -->\n# Body"
  )
  assert.equal(
    withFrontMatterValue("---\ntheme: dark\n--- <!-- note\ncontinuation -->\n# Body", "theme", null),
    "<!-- note\ncontinuation -->\n# Body"
  )
  assert.equal(withFrontMatterValue("# T\n", "theme", null), "# T\n")
  assert.equal(withFrontMatterValue("---\ntitle: A\n---\n# T\n", "theme", null), "---\ntitle: A\n---\n# T\n")
})

test("front matter writes preserve the file line endings and match keys literally", () => {
  assert.equal(
    withFrontMatterValue("---\r\ntitle: A\r\n---\r\n# T\r\n", "theme", "dark"),
    "---\r\ntitle: A\r\ntheme: dark\r\n---\r\n# T\r\n"
  )
  assert.equal(
    withFrontMatterValue("---\rtheme: light\r---\r# T\r", "theme", "dark"),
    "---\rtheme: dark\r---\r# T\r"
  )
  assert.equal(
    withFrontMatterValue("---\ntitle: x\n---\n# T\n", "a.b", "1"),
    "---\ntitle: x\na.b: 1\n---\n# T\n"
  )
  assert.throws(() => withFrontMatterValue(null, "theme", "dark"), TypeError)
  assert.throws(() => withFrontMatterValue("# T\n", "", "dark"), TypeError)
})

test("deleting a slide counts CRLF as one line ending when joining an unfinished quote note", () => {
  const source = "> <!-- unfinished\r\n---\r\nRemoved\r\n> suffix"
  const delimiterStart = source.indexOf("---")
  const suffixStart = source.indexOf("> suffix")
  const result = deleteSlide(source, [
    { range: { start: 0, end: delimiterStart }, delimiter_range: { start: delimiterStart, end: delimiterStart + 5 } },
    { range: { start: delimiterStart + 5, end: suffixStart }, delimiter_range: null }
  ], 1)
  assert.equal(result, "> <!-- unfinished\r\n\r\n> suffix")
})

test("appearance values still validate before delegating", () => {
  assert.equal(withAppearanceValue("# T\n", "theme", "dark"), "---\ntheme: dark\n---\n# T\n")
  assert.throws(() => withAppearanceValue("# T\n", "theme", "unknown"), TypeError)
  assert.throws(() => withAppearanceValue("# T\n", "title", "x"), TypeError)
})

test("heading replacement rewrites the first level-one heading", () => {
  assert.equal(replaceFirstHeading("# Old\n\nBody\n", "New"), "# New\n\nBody\n")
  assert.equal(replaceFirstHeading("  # Old\n", "New"), "  # New\n")
  assert.equal(replaceFirstHeading("# Old #\n", "New"), "# New\n")
  assert.equal(replaceFirstHeading("#\n\nBody\n", "New"), "# New\n\nBody\n")
  assert.equal(replaceFirstHeading("## Sub\n\n# Real\n", "New"), "## Sub\n\n# New\n")
  assert.equal(
    replaceFirstHeading("---\ntitle: x\n---\n# Old\n", "New"),
    "---\ntitle: x\n---\n# New\n"
  )
  assert.equal(replaceFirstHeading("# <!-- note -->\n# Public", "New"), "# <!-- note -->\n# New")
  assert.equal(replaceFirstHeading("# <!-- note --> ###\n# Public", "New"), "# <!-- note --> ###\n# New")
  assert.equal(replaceFirstHeading("# ###\n# Public", "New"), "# New\n# Public")
})

test("heading replacement skips fenced code and normalizes the title", () => {
  assert.equal(replaceFirstHeading("```md\n# Fake\n```\n\n# Real\n", "New"), "```md\n# Fake\n```\n\n# New\n")
  assert.equal(replaceFirstHeading("# Old\n", "a\r\nb  c"), "# a b c\n")
  assert.equal(replaceFirstHeading("# Old\r\n\r\nBody\r\n", "New"), "# New\r\n\r\nBody\r\n")
})

test("block deletion keeps a quote prefix on an unfinished note at a container boundary", () => {
  const source = "align{right}\n\n> <!-- draft\n\n# Remove\n\n# Keep\n\n<!-- second -->\n\nTail"
  const slide = buildEditorMap(source).slides[0]
  const block = slide?.blocks.find(candidate => candidate.markdown === "# Remove")
  assert.ok(slide && block)
  const updated = removeBlock(source, slide, block)
  assert.ok(updated)
  assert.match(updated, /> <!-- draft/)
  assert.match(omitMarkdownComments(updated), /# Keep/)
})

test("heading replacement inserts a heading when none exists", () => {
  assert.equal(replaceFirstHeading("Body text\n", "New"), "# New\n\nBody text\n")
  assert.equal(replaceFirstHeading("", "New"), "# New")
  assert.equal(replaceFirstHeading("---\ntitle: x\n---\nBody\n", "New"), "---\ntitle: x\n---\n# New\n\nBody\n")
  assert.equal(replaceFirstHeading("Body\r\n", "New"), "# New\r\n\r\nBody\r\n")
  assert.equal(replaceFirstHeading("Body\rmore\r", "New"), "# New\r\rBody\rmore\r")
  assert.equal(replaceFirstHeading("Body <!-- keep -->", "New <!--"), "# New \\<!--\n\nBody <!-- keep -->")
  for (const source of [
    "---\ntheme: dark\n--- <!-- keep\nnotes\n-->\nBody",
    "---\ntheme: dark\n--- <!-- keep\nnotes\n-->"
  ]) {
    const updated = replaceFirstHeading(source, "New")
    assert.ok(updated.includes("<!-- keep\nnotes\n-->"))
    assert.equal(extractFirstMarkdownHeading(updated), "New")
  }
  assert.throws(() => replaceFirstHeading(null, "New"), TypeError)
})

test("anchor lines number content lines after front matter", () => {
  assert.deepEqual(sourceAnchorLines("---\ntheme: dark\n---\n# Title\n\nParagraph.\n\n- Item"), [4, 6, 8])
  assert.deepEqual(sourceAnchorLines("# Title\n\nBody\n"), [1, 3])
  assert.deepEqual(sourceAnchorLines(":::section{A}\n\n# Title\n"), [3])
  assert.deepEqual(sourceAnchorLines(""), [1])
  assert.deepEqual(sourceAnchorLines("---\ntitle: x\n---\n"), [4])
  assert.deepEqual(sourceAnchorLines("---\r\ntitle: x\r\n---\r\n# T\r\n"), [4])
  assert.throws(() => sourceAnchorLines(null), TypeError)
})

test("source anchors follow the first visible character after comments", () => {
  assert.deepEqual(sourceAnchorLines("  <!-- draft\n--> # Title"), [2])
  assert.deepEqual(sourceAnchorLines("  <!-- one --> <!-- two -->\n  # Title"), [2])
  assert.deepEqual(sourceAnchorLines("---\ntheme: dark\n--- <!-- closing note\ncontinued -->\n:::align{center}\n"), [5])
  assert.deepEqual(sourceAnchorLines("---\ntheme: dark\n--- <!-- closing note\n--> Tail\n"), [4])
  assert.deepEqual(sourceAnchorLines("---\ntheme: dark\n--- <!-- closing\n--> :::align{center}"), [4])
})

test("heading renames keep retained note delimiters outside a newly typed code span", () => {
  const tick = String.fromCharCode(96)
  const source = "# Old <!-- draft " + tick + " -->\n"
  const renamed = replaceFirstHeading(source, "New" + tick)
  assert.doesNotMatch(omitMarkdownComments(renamed), /draft/)
  assert.match(renamed, /<!-- draft/);

  const crossing = replaceFirstHeading("# Old <!-- keep ` -->\n", "`new <!--")
  assert.match(crossing, /\\<!--/)
  assert.match(crossing, /<!-- keep/)
  assert.match(omitMarkdownComments(crossing), /`new \\<!--/)
})

test("moving slides accepts closed fences and inline code containing fence markers", () => {
  const source = "`contains ``` ticks`\n\n> ```\n> code\n> ```\n---\nB\n---\nC"
  const map = buildEditorMap(source)
  assert.equal(map.slides.length, 3)
  assert.ok(moveSlide(source, map, 0, 1))
})

test("moving slides refuses to place a separator after an open display-math fence", () => {
  const source = "$$\n---\nB\n---\nC"
  const firstSeparator = source.indexOf("---")
  const secondSeparator = source.indexOf("---", firstSeparator + 3)
  const map = { slides: [
    { range: { start: 0, end: firstSeparator }, delimiter_range: { start: firstSeparator, end: firstSeparator + 4 } },
    { range: { start: firstSeparator + 4, end: secondSeparator }, delimiter_range: { start: secondSeparator, end: secondSeparator + 4 } },
    { range: { start: secondSeparator + 4, end: source.length }, delimiter_range: null }
  ] }
  assert.equal(moveSlide(source, map, 0, 1), null)
})

test("moving slides refuses an unfinished comment that could capture a moved slide", () => {
  const source = "A\n---\nB\n\n<!-- unfinished"
  const map = buildEditorMap(source)

  assert.equal(map.slides.length, 2)
  assert.equal(moveSlide(source, map, 0, 1), null)
})

test("rename, source anchors and block removal preserve source notes", () => {
  const source = "<!--\n# Hidden\n-->\n\n# Visible <!-- inline -->\n\n:::align{right}\n\n<!-- keep this -->\n\nBlock"
  assert.equal(replaceFirstHeading(source, "Renamed"), source.replace("Visible", "Renamed"))
  assert.deepEqual(sourceAnchorLines(source), [5, 11])
  const slide = buildEditorMap(source, { mode: "presentation" }).slides[0]
  assert.equal(removeBlock(source, slide, slide?.blocks[1]), source.slice(0, source.indexOf(":::align")) + "<!-- keep this -->\n")
})

test("appearance updates preserve standalone and multiline source notes in front matter", () => {
  const source = "---\n<!-- Keep\nthis note -->\ntheme: light\n<!--\ntheme: ignored\n---\n-->\n---\n# One"
  const updated = withAppearanceValue(source, "theme", "dark")
  assert.equal(readStyleOverrides(updated).theme, "dark")
  assert.ok(updated.includes("<!-- Keep\nthis note -->"))
  assert.ok(updated.includes("<!--\ntheme: ignored\n---\n-->"))
  assert.deepEqual(sourceAnchorLines("A <!-- note\nsecret\n--> B\n\nC"), [1, 5])
})

test("front matter insertion stays before a comment crossing the closing delimiter", () => {
  const source = "---\ntheme: dark\n<!-- keep\n--> ---\n# Body"
  const updated = withFrontMatterValue(source, "typography", "modern")
  assert.equal(updated, "---\ntheme: dark\ntypography: modern\n<!-- keep\n--> ---\n# Body")
  assert.equal(readStyleOverrides(updated).typography, "modern")
})

test("slide operations keep source notes on separators and preserve contiguous ranges", () => {
  const source = "A\n<!-- preface -->\n--- <!-- keep -->\nB"
  const map = buildEditorMap(source)
  assert.equal(map.slides.length, 2)
  const delimiter = map.slides[0]?.delimiter_range
  assert.equal(delimiter?.start, map.slides[0]?.range.end)
  assert.equal(delimiter?.end, map.slides[1]?.range.start)
  assert.equal(deleteSlide(source, map.slides, 0), "<!-- preface -->\n<!-- keep -->\nB")
  assert.equal(deleteSlide(source, map.slides, 1), "A\n<!-- preface -->\n<!-- keep -->\n")
  const moved = moveSlide(source, map, 1, 0)
  assert.match(moved ?? "", /<!-- preface -->/)
  assert.match(moved ?? "", /<!-- keep -->/)
})

test("deleting a slide keeps a note immediately before its separator", () => {
  const source = "A\n<!-- keep --> ---\nB"
  const map = buildEditorMap(source)
  assert.equal(deleteSlide(source, map.slides, 0), "<!-- keep -->\nB")
})

test("moving a slide keeps same-line separator comments in one contiguous delimiter range", () => {
  const source = "A\n<!-- note --> ---\nB\n---\nC"
  const map = buildEditorMap(source)
  assert.equal(map.slides.length, 3)
  assert.equal(map.slides[0]?.range.end, map.slides[0]?.delimiter_range?.start)
  const moved = moveSlide(source, map, 0, 2)
  assert.ok(moved)
  assert.equal((moved.match(/<!-- note -->/g) || []).length, 1)
  assert.equal(buildEditorMap(moved).slides.length, 3)
})

test("moving a slide keeps a multiline note attached to the separator it exposes", () => {
  const source = "A\n<!-- note\n--> ---\nB"
  const map = buildEditorMap(source)
  assert.equal(map.slides.length, 2)
  const moved = moveSlide(source, map, 1, 0)
  assert.ok(moved)
  assert.equal((moved.match(/<!-- note/g) ?? []).length, 1)
  assert.equal(buildEditorMap(moved).slides.length, 2)
})

test("end-of-source separators and moved blocks own their full comment ranges", () => {
  const source = "A\n--- <!-- personal -->"
  const map = buildEditorMap(source)
  assert.equal(map.slides[0]?.delimiter_range?.end, source.length)
  assert.equal(map.slides[1]?.range.start, source.length)
  assert.equal(deleteSlide(source, map.slides, 1), "A\n<!-- personal -->\n")

  const mixedEndings = "A\r\n\r\nB<!--\na\n-->"
  const slide = buildEditorMap(mixedEndings).slides[0]
  assert.equal(moveBlock(mixedEndings, slide, 0, 1), "B<!--\na\n-->\r\n\r\nA")

  const metadata = "---\ntheme: light\n--- <!-- note -->"
  assert.equal(buildEditorMap(metadata).front_matter?.body_start, metadata.length)
  assert.equal(replaceFirstHeading(metadata, "New"), metadata + "\n# New")
})

test("the first slide insertion boundary follows the complete front-matter note", () => {
  const source = "---\ntheme: dark\n--- <!-- note -->\n# Body\n"
  const map = buildEditorMap(source)
  assert.equal(map.front_matter?.body_start, source.indexOf("# Body"))
  const inserted = addSlide(source, map.slides, 0)
  assert.ok(inserted)
  assert.ok(inserted.includes("<!-- note -->"))
  assert.match(inserted, /<!-- note -->\n# New slide/)
  assert.match(inserted, /Start writing here\.\n---\n# Body/)

  const multiline = "---\ntheme: dark\n--- <!-- keep\nnotes -->\n# Body\n"
  assert.equal(initialFrontMatter(multiline)?.bodyStart, multiline.indexOf("# Body"), "front matter body start")
  const multilineMap = buildEditorMap(multiline)
  assert.equal(multilineMap.front_matter?.body_start, multiline.indexOf("# Body"), "editor map body start")
  const multilineInserted = addSlide(multiline, multilineMap.slides, 0)
  assert.ok(multilineInserted)
  assert.ok(multilineInserted.includes("--- <!-- keep\nnotes -->\n# New slide"))
  assert.ok(buildEditorMap(multilineInserted).front_matter)

  const withSecondSlide = `${multiline}\n---\n# Second\n`
  const secondSlideMap = buildEditorMap(withSecondSlide)
  const moved = moveSlide(withSecondSlide, secondSlideMap, 0, 1)
  assert.ok(moved)
  assert.equal(
    moved.slice(0, secondSlideMap.front_matter?.range.end),
    withSecondSlide.slice(0, multiline.indexOf("# Body"))
  )
})

test("a body separator note does not move the first slide boundary", () => {
  const source = "---\ntheme: dark\n---\n<!-- note --> ---\n# Body"
  const map = buildEditorMap(source)

  assert.equal(map.front_matter?.body_start, source.indexOf("<!-- note -->"))
  const firstSlide = map.slides[0]
  assert.ok(firstSlide)
  assert.ok(firstSlide.range.start <= firstSlide.range.end)

  const moveSource = "---\ntheme: dark\n---\n# First\n<!-- note --> ---\n# Body"
  const moveMap = buildEditorMap(moveSource)
  const moved = moveSlide(moveSource, moveMap, 0, 1)
  assert.ok(moved)
  assert.equal((moved.match(/<!-- note -->/g) ?? []).length, 1)
  assert.equal(buildEditorMap(moved).slides.length, 2)
})

test("a front matter closing note is not assigned to a body slide delimiter", () => {
  const source = "---\ntheme: dark\n--- <!-- closing\n-->---\nB"
  const map = buildEditorMap(source)
  assert.ok(map.slides.every(slide => slide.range.start <= slide.range.end))
})

test("a body note stays attached to its separator after a front matter closing note", () => {
  const source = "---\ntheme: dark\n--- <!-- closing\n--><!-- body -->---\nB"
  const map = buildEditorMap(source)
  const delimiter = map.slides[0]?.delimiter_range

  assert.ok(delimiter)
  assert.equal(delimiter.start, source.indexOf("<!-- body -->"))
  assert.equal(source.slice(delimiter.start, delimiter.end), "<!-- body -->---\n")
})

test("a spaced body note does not hide a thematic slide separator", () => {
  const source = "---\ntheme: dark\n--- <!-- closing\n--> <!-- body -->---\nA\n---\nB"
  const map = buildEditorMap(source)
  const delimiter = map.slides[0]?.delimiter_range

  assert.equal(map.slides.length, 3)
  assert.ok(delimiter)
  assert.equal(source.slice(delimiter.start, delimiter.end), " <!-- body -->---\n")
})

test("moving a slide keeps a body-note separator on its own line", () => {
  for (const lineEnding of ["\n", "\r\n"]) {
    const source = ["---", "theme: dark", "--- <!-- closing", "--><!-- body -->---", "A", "---", "B"].join(lineEnding)
    const map = buildEditorMap(source)
    assert.equal(map.slides.length, 3)

    const moved = moveSlide(source, map, 2, 0)
    assert.ok(moved)
    assert.equal(buildEditorMap(moved).slides.length, 3)
    assert.ok(moved.includes(`B${lineEnding}<!-- body -->---${lineEnding}`))
  }
})

test("moving an empty last slide keeps an EOF separator before following content", () => {
  const source = "A\n---\nB\n--- <!-- note -->"
  const map = buildEditorMap(source)
  assert.equal(map.slides.length, 3)

  const moved = moveSlide(source, map, 2, 0)
  assert.ok(moved)
  assert.equal(buildEditorMap(moved).slides.length, 3)
  assert.match(moved, /<!-- note -->\nB/)
})
