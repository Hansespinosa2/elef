import assert from "node:assert/strict"
import test from "node:test"
import { buildEditorStructure, initialFrontMatter, omitMarkdownComments, presentationTheme, PRESENTATION_THEMES, readStyle, withAppearanceValue } from "../src/index.js"

test("appearance writes preserve unrelated metadata, body bytes, Unicode, and line endings", () => {
  for (const eol of ["\n", "\r\n", "\r"]) {
    const source = ["---", "author: Café 😀", "theme: light # override", "show-in-margin:", "  section: false", "---", "# Title", "", "Body with a --- separator", ""].join(eol)
    const themed = withAppearanceValue(source, "theme", "dark")
    assert.equal(themed, source.replace("theme: light # override", "theme: dark # override"))
    const styled = withAppearanceValue(themed, "typography", "technical")
    assert.equal(styled, themed.replace(`${eol}---${eol}#`, `${eol}typography: technical${eol}---${eol}#`))
    assert.deepEqual(readStyle(styled), { theme: "dark", typography: "technical" })
    assert.equal(withAppearanceValue(styled, "typography", ""), themed)
  }
})

test("workspace defaults remove only the chosen override", () => {
  const body = "# Original\n\n---\nBody\n"
  const themed = withAppearanceValue(body, "theme", "dark")
  assert.equal(themed, "---\ntheme: dark\n---\n" + body)
  assert.equal(withAppearanceValue(themed, "theme", ""), body)
  assert.equal(withAppearanceValue(body, "theme", ""), body)
  const both = withAppearanceValue(themed, "typography", "technical")
  assert.equal(withAppearanceValue(both, "theme", ""), "---\ntypography: technical\n---\n" + body)
  assert.throws(() => withAppearanceValue(body, "author", "somebody"), TypeError)
  assert.throws(() => withAppearanceValue(body, "theme", "dark\nextra: value"), TypeError)
})

test("clearing an appearance setting keeps a preceding comment separated from the closing delimiter", () => {
  const source = '---\nelef_document_key: "portable-key"\n<!-- keep --> theme: dark\n---\n# Body'
  const updated = withAppearanceValue(source, "theme", "")
  assert.equal(updated, '---\nelef_document_key: "portable-key"\n<!-- keep -->\n---\n# Body')
  assert.ok(initialFrontMatter(updated))
})

test("clearing the final appearance field removes its metadata envelope and retains notes", () => {
  const source = "---\ntheme: dark\n<!-- keep this note -->\n---\n# Body"
  const updated = withAppearanceValue(source, "theme", "")

  assert.equal(updated, "<!-- keep this note -->\n# Body")
  assert.equal(initialFrontMatter(updated), null)
  assert.doesNotMatch(omitMarkdownComments(updated), /keep this note|^---$/m)
  assert.match(omitMarkdownComments(updated), /# Body/)
})

test("appearance fields after leading notes remain root metadata during reads and writes", () => {
  const source = "---\nmeta:\n  theme: light\n<!-- note --> theme: dark\ntypography: modern\n---\n# Body"
  assert.deepEqual(readStyle(source), { theme: "dark", typography: "modern" })

  const changed = withAppearanceValue(source, "theme", "match")
  assert.match(changed, /  theme: light/)
  assert.match(changed, /<!-- note --> theme: match/)
  assert.deepEqual(readStyle(changed), { theme: "match", typography: "modern" })

  const cleared = withAppearanceValue(changed, "theme", "")
  assert.ok(cleared.includes("<!-- note -->\ntypography: modern"))
  assert.deepEqual(readStyle(cleared), { theme: "match", typography: "modern" })
})

test("new front matter fields are inserted outside overlapping retained notes", () => {
  const source = "---\ntitle: A <!-- first\n--> <!-- second\n--> ---\n# Body"
  const updated = withAppearanceValue(source, "theme", "dark")

  assert.deepEqual(readStyle(updated), { theme: "dark", typography: "book" })
  assert.ok(updated.indexOf("theme: dark") < updated.indexOf("<!-- first"))
})

test("appearance writes preserve standalone multiline notes and YAML comments", () => {
  const emptyValue = "---\n<!-- keep\nnote -->\ntheme:\ntypography: modern\n---\n# Body"
  const filled = withAppearanceValue(emptyValue, "theme", "dark")
  assert.ok(filled.includes("<!-- keep\nnote -->\ntheme: dark"))
  assert.deepEqual(readStyle(filled), { theme: "dark", typography: "modern" })

  const rationale = "---\n<!-- appearance note --> theme: light # keep this rationale\n---\n# Body"
  assert.equal(
    withAppearanceValue(rationale, "theme", "dark"),
    "---\n<!-- appearance note --> theme: dark # keep this rationale\n---\n# Body"
  )
})

test("comment-looking text inside a YAML plain scalar remains metadata data", () => {
  const source = "---\ntheme: dark <!-- literal metadata -->\n---\n# Body"
  assert.equal(omitMarkdownComments(source), source)
  assert.deepEqual(readStyle(source), { theme: "match", typography: "book" })
})

test("comment-only front matter keeps its delimiters out of the document", () => {
  const source = "---\n<!-- theme: dark -->\n---\n# Body"
  const structure = buildEditorStructure(source, { mode: "document" })

  assert.ok(structure.editorMap.front_matter)
  assert.deepEqual(structure.slides[0]?.blocks.map(block => block.markdown), ["# Body"])
})

test("a source note before the closing delimiter makes comment-only front matter readable", () => {
  const source = "---\n<!-- note --> ---\n# Body"
  const structure = buildEditorStructure(source, { mode: "document" })

  assert.ok(initialFrontMatter(source))
  assert.deepEqual(structure.slides[0]?.blocks.map(block => block.markdown), ["# Body"])
})

test("multiline notes after the closing delimiter keep front matter readable", () => {
  const source = "---\ntheme: dark\n--- <!-- note\ncontinued -->\n# Body"
  assert.ok(initialFrontMatter(source))
  assert.deepEqual(readStyle(source), { theme: "dark", typography: "book" })
  const updated = withAppearanceValue(source, "theme", "light")
  assert.equal(updated, "---\ntheme: light\n--- <!-- note\ncontinued -->\n# Body")
  assert.equal((updated.match(/^---$/gm) ?? []).length, 1)
})

test("a leading note before the closing delimiter does not count as YAML indentation", () => {
  const source = "---\ntheme: dark\n<!-- note --> ---\n# Body"
  assert.ok(initialFrontMatter(source))
  assert.deepEqual(readStyle(source), { theme: "dark", typography: "book" })
  assert.equal(initialFrontMatter("---\ntheme: dark\n  ---\n# Body"), null)
})

test("nested list fields do not make a malformed front matter block look like root metadata", () => {
  const source = "---\n- name: A\n theme: dark\n# Public\n---\n# Later"
  assert.equal(initialFrontMatter(source), null)
  assert.deepEqual(readStyle(source), { theme: "match", typography: "book" })
})

test("front matter scanning closes after malformed flow metadata and respects YAML scalars", () => {
  const malformed = "---\ntitle: \"Literal <!-- keep -->\"\nitems: [\ntheme: light <!-- preserve me -->\n---\n# Body"
  assert.ok(initialFrontMatter(malformed))
  assert.match(omitMarkdownComments(malformed), /<!-- keep -->/)
  assert.doesNotMatch(omitMarkdownComments(malformed), /<!-- preserve me -->/)
  const updated = withAppearanceValue(malformed, "theme", "dark")
  assert.match(updated, /<!-- preserve me -->/)
  assert.deepEqual(readStyle(updated), { theme: "dark", typography: "book" })

  const scalar = "---\ntheme: dark<!-- literal -->\n---\n# Body"
  assert.equal(omitMarkdownComments(scalar), scalar)
  assert.deepEqual(readStyle(scalar), { theme: "match", typography: "book" })
})

test("front matter flow scanning handles many quoted items on one line", () => {
  const items = Array.from({ length: 20_000 }, () => '"x"').join(", ")
  const source = `---\nitems: [${items}, <!-- HiddenFlowNote --> "tail"]\n---\n# Body`

  const projected = omitMarkdownComments(source)

  assert.doesNotMatch(projected, /HiddenFlowNote/)
  assert.match(projected, /"tail"/)
  assert.ok(initialFrontMatter(projected))
})

test("comment markers at the start of flow plain scalars remain metadata data", () => {
  const source = "---\nmeta: [<!-- literal --> suffix]\n---\n# Visible"

  assert.equal(omitMarkdownComments(source), source)
  assert.ok(initialFrontMatter(source))
})

test("a multiline note does not hide real YAML indentation before a nested field", () => {
  const source = "---\nmeta:\n  theme: light\n<!-- note\n-->  theme: dark\n---\n# Body"
  assert.deepEqual(readStyle(source), { theme: "match", typography: "book" })
  const updated = withAppearanceValue(source, "theme", "dark")
  assert.match(updated, /^theme: dark$/m)
  assert.match(updated, /  theme: light/)
  assert.match(updated, /-->  theme: dark/)
  assert.deepEqual(readStyle(updated), { theme: "dark", typography: "book" })
})

test("a leading note does not turn an indented YAML field into a root appearance setting", () => {
  const source = "---\nmeta:\n<!-- note -->  theme: light\n---\n# Body"
  assert.deepEqual(readStyle(source), { theme: "match", typography: "book" })

  const updated = withAppearanceValue(source, "theme", "dark")
  assert.equal(updated, "---\nmeta:\n<!-- note -->  theme: light\ntheme: dark\n---\n# Body")
  assert.deepEqual(readStyle(updated), { theme: "dark", typography: "book" })
})

test("front matter comment scanning stays offset-safe on large and unmatched notes", () => {
  const large = `---\ntheme: dark\n<!-- ${"x".repeat(1_000_000)}\ncontinued -->\n---\n# Body`
  const front = initialFrontMatter(large)
  assert.ok(front)
  assert.equal(large.slice(front.bodyStart), "# Body")
  assert.equal(readStyle(large).theme, "dark")

  const unmatched = `---\ntheme: dark\nnote: --> ${"<!-- ".repeat(3_000)}\n---\n# Body`
  assert.ok(initialFrontMatter(unmatched))
  assert.equal(omitMarkdownComments(unmatched), unmatched)
})

test("legacy style pairs map onto three presentation themes", () => {
  assert.deepEqual([...PRESENTATION_THEMES], ["book-light", "modern-dark", "technical-light"])
  assert.equal(presentationTheme("match", "book"), "book-light")
  assert.equal(presentationTheme("light", "book"), "book-light")
  for (const typography of ["book", "modern", "technical"]) {
    assert.equal(presentationTheme("dark", typography), "modern-dark")
  }
  assert.equal(presentationTheme("light", "technical"), "technical-light")
  assert.equal(presentationTheme("match", "technical"), "technical-light")
  assert.equal(presentationTheme("light", "modern"), "book-light")
  assert.equal(presentationTheme("match", "modern"), "book-light")
  assert.equal(presentationTheme("nope", "nope"), "book-light")
  assert.equal(presentationTheme(undefined, undefined), "book-light")
})
