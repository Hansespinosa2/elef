import assert from "node:assert/strict"
import test from "node:test"
import { parseHTML } from "linkedom"
import { markdownCommentProjectionUrl } from "./shared/markdown_comment_projection.mjs"
import { loadPackageBundle, loadPackageSource } from "./shared/package_source.mjs"

// Differ side of visual inline revelation: the projection holds the
// base source slice for revealed constructs so edits inside them map
// positionally, delimiter deletions commit, and pairing mismatches
// refuse (the batch stays in the DOM for the next flush). The host
// resolves the verified map and injects it; the differ stays
// dependency-free. editor_reveal.ts runs from source; math_source.ts is
// bundled from source because its Markdown parser imports packages.
const revealSource = (await loadPackageSource("packages/editor-runtime/src/controllers/editor_reveal.ts"))
  .replace('"@elef/work-model/markdown-comments"', JSON.stringify(markdownCommentProjectionUrl))
const reveal = await import(
  `data:text/javascript;base64,${Buffer.from(revealSource).toString("base64")}`
)
const mathSourceUrl = `data:text/javascript;base64,${Buffer.from(await loadPackageBundle("packages/work-model/src/math_source.ts")).toString("base64")}`
const originalModuleSource = await loadPackageSource("packages/editor-runtime/src/controllers/editor_markdown.ts")
const moduleSource = originalModuleSource
  .replaceAll('"@elef/work-model/math-source"', JSON.stringify(mathSourceUrl))
  .replaceAll('"@elef/work-model/markdown-comments"', JSON.stringify(markdownCommentProjectionUrl))
const source = moduleSource
  .replace('import { cachedKatex, loadKatex } from "../lib/katex_loader.js"', "const cachedKatex = () => ({ renderToString: () => '' }); const loadKatex = () => Promise.resolve(cachedKatex())")
const editorMarkdown = await import(
  `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`
)

// Host-style call: resolve the map and inject it through options.
function commit(base, text, element) {
  return editorMarkdown.markdownForVisibleText(base, text, "paragraph", element, {
    documentMode: true,
    revealActives: reveal.activeInlineMap(base, element)
  })
}

const ACTIVE = (kind, format, text) =>
  `<span data-editor-inline-active="true" data-editor-inline-kind="${kind}" data-editor-inline-format="${format}" data-editor-inline-source="${text}">${text}</span>`

function block(inner) {
  const { document } = parseHTML(`<div data-editor-block-id="b1">${inner}</div>`)
  const element = document.querySelector("[data-editor-block-id]")
  return { element, text: element.textContent ?? "" }
}

test("revealed emphasis round-trips with delimiters in the DOM", () => {
  const { element, text } = block(`<p>A ${ACTIVE("format", "emphasis", "*warm*")} word</p>`)
  assert.equal(text, "A *warm* word")
  assert.equal(commit("A *warm* word", text, element), "A *warm* word")
})

test("typing inside revealed emphasis commits positionally", () => {
  const { element } = block(`<p>A ${ACTIVE("format", "emphasis", "*warm*")} word</p>`)
  assert.equal(commit("A *warm* word", "A *warXm* word", element), "A *warXm* word")
})

test("revealed formatting after a source comment keeps its original source offset", () => {
  const { element } = block(`<p>A${ACTIVE("format", "strong", "**bold**")} tail</p>`)
  assert.equal(commit("A<!-- note -->**bold** tail", "A**boXld** tail", element), "A<!-- note -->**boXld** tail")
})

test("comments do not introduce hidden reveal tokens before visible formatting", () => {
  const source = "A<!-- *hidden* --> **bold** tail"
  const { element } = block("<p>A <strong>bold</strong> tail</p>")
  const strong = element.querySelector("strong")
  assert.ok(strong)
  const pairs = reveal.pairRevealables(source, [strong])
  assert.equal(pairs?.[0]?.token.start, source.indexOf("**bold**"))
})

test("formatting that crosses a hidden comment stays concealed during reveal", () => {
  const source = "**a<!-- private note -->b**"
  const { element } = block("<p><strong>ab</strong></p>")
  const strong = element.querySelector("strong")
  assert.ok(strong)

  const pairs = reveal.pairRevealables(source, [strong])
  assert.equal(pairs?.[0]?.token.containsHiddenComment, true)
  assert.equal(reveal.inlinePointForSourceOffset([element], source, source.indexOf("b")), null)
  assert.equal(element.querySelector("[data-editor-inline-active='true']"), null)
})

test("an already active span cannot place a caret inside a hidden comment", () => {
  const source = "**a<!-- private note -->b**"
  const { element } = block(`<p>${ACTIVE("format", "strong", source)}</p>`)

  assert.equal(reveal.inlinePointForSourceOffset([element], source, source.indexOf("private")), null)
})

test("a comment adjacent to a formatting token does not change its source end", () => {
  const source = "**bold**<!-- private note --> after"
  const { element } = block("<p><strong>bold</strong> after</p>")
  const point = reveal.inlinePointForSourceOffset([element], source, source.indexOf("bold"))

  assert.ok(point)
  const active = element.querySelector("[data-editor-inline-active='true']")
  assert.equal(active?.textContent, "**bold**")
})

test("edits to a revealed token preserve an adjacent hidden comment", () => {
  const source = "**bold**<!-- private note --> after"
  const { element } = block(`<p>${ACTIVE("format", "strong", "**bold**")} after</p>`)

  assert.equal(
    commit(source, "**boXld** after", element),
    "**boXld**<!-- private note --> after"
  )
})

test("deleting revealed delimiters un-formats in the source", () => {
  const { element } = block(`<p>A ${ACTIVE("format", "emphasis", "*warm*")} word</p>`)
  assert.equal(commit("A *warm* word", "A warm word", element), "A warm word")
})

test("revealed strong and code commit through the same path", () => {
  const strong = block(`<p>A ${ACTIVE("format", "strong", "**bold**")} word</p>`)
  assert.equal(commit("A **bold** word", "A **bolXd** word", strong.element), "A **bolXd** word")
  const code = block(`<p>A ${ACTIVE("code", "", "`cell`")} word</p>`)
  assert.equal(commit("A `cell` word", "A `ceXll` word", code.element), "A `ceXll` word")
})

test("concealed constructs ignore the reveal path entirely", () => {
  const { element, text } = block(`<p>A <em>warm</em> word</p>`)
  assert.equal(text, "A warm word")
  assert.equal(commit("A *warm* word", text, element), "A *warm* word")
  assert.equal(commit("A *warm* word", "A warXm word", element), "A *warXm* word")
})

test("a stray active span refuses instead of corrupting", () => {
  // No emphasis token in source but an active span in the DOM:
  // pairing fails, so the flush refuses and keeps the base.
  const { element } = block(`<p>A ${ACTIVE("format", "emphasis", "*warm*")} word</p>`)
  assert.equal(commit("A plain word", "A *warm* word", element), "A plain word")
})

test("tokenizer disagreement refuses instead of corrupting", () => {
  // Pathological nesting the tokenizers read differently: the strict
  // re-tokenize check fails, so the flush refuses and keeps the base.
  const { element } = block(`<p>${ACTIVE("format", "emphasis", "*x*")}</p>`)
  assert.equal(commit("***x*", "***x*?", element), "***x*")
})

test("revealed links round-trip and commit positionally", () => {
  const { element, text } = block(`<p>See ${ACTIVE("link", "", "[docs](https://x.test/d)")} now</p>`)
  assert.equal(text, "See [docs](https://x.test/d) now")
  assert.equal(commit("See [docs](https://x.test/d) now", text, element), "See [docs](https://x.test/d) now")
  assert.equal(
    commit("See [docs](https://x.test/d) now", "See [docs](https://x.test/dX) now", element),
    "See [docs](https://x.test/dX) now"
  )
})

test("revealed document links commit through the same path", () => {
  const { element } = block(`<p>Open ${ACTIVE("document_link", "", "[[Guide|start here]]")} please</p>`)
  assert.equal(
    commit("Open [[Guide|start here]] please", "Open [[Guide|start here!]] please", element),
    "Open [[Guide|start here!]] please"
  )
})

test("markers inside math, code, images, and escapes mint no tokens", () => {
  // Opaque spans contribute no tokens, so each block pairs exactly
  // its genuine constructs and nothing refuses.
  const cases = [
    ["$a*b$ and *y*", "<p>$a*b$ and <em>y</em></p>"],
    ["`[x](y)` plus *y*", "<p><code>[x](y)</code> plus <em>y</em></p>"],
    ["![a](b) plus *y*", "<p><img alt=\"a\"> plus <em>y</em></p>"],
    ["\\*x\\* plus *y*", "<p>*x* plus <em>y</em></p>"]
  ]
  for (const [source, html] of cases) {
    const { element } = block(html)
    const map = reveal.activeInlineMap(source, element)
    assert.ok(map instanceof Map, `pairs for ${source}`)
  }
})
