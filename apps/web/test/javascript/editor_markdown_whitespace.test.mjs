import assert from "node:assert/strict"
import test from "node:test"
import { parseHTML } from "linkedom"
import { markdownCommentProjectionUrl } from "./shared/markdown_comment_projection.mjs"
import { loadPackageBundle, loadPackageSource } from "./shared/package_source.mjs"

const mathSourceUrl = `data:text/javascript;base64,${Buffer.from(await loadPackageBundle("packages/work-model/src/math_source.ts")).toString("base64")}`
const originalModuleSource = await loadPackageSource("packages/editor-runtime/src/controllers/editor_markdown.ts")
const moduleSource = originalModuleSource
  .replaceAll('"@elef/work-model/math-source"', JSON.stringify(mathSourceUrl))
  .replaceAll('"@elef/work-model/markdown-comments"', JSON.stringify(markdownCommentProjectionUrl))
const source = moduleSource.replace('import { cachedKatex, loadKatex } from "../lib/katex_loader.js"', "const cachedKatex = () => ({ renderToString: () => '' }); const loadKatex = () => Promise.resolve(cachedKatex())")
const editorMarkdown = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`)
const markdownComments = await import(markdownCommentProjectionUrl)

test("end-insertions land past invisible trailing whitespace", () => {
  assert.equal(editorMarkdown.markdownForVisibleText("See ", "Seex", "paragraph", null), "See x")
  assert.equal(
    editorMarkdown.markdownForVisibleText("See ", "Seex", "paragraph", null, { documentMode: true }),
    "See x"
  )
})

test("range operations never swallow unselected trailing whitespace", () => {
  assert.equal(editorMarkdown.markdownForVisibleText("aXb ", "ab", "paragraph", null), "ab ")
})

test("trimmed trailing whitespace round-trips byte-identical when nothing changed", () => {
  assert.equal(editorMarkdown.markdownForVisibleText("See ", "See", "paragraph", null), "See ")
})

test("whitespace the DOM never rendered survives lagging flushes once internal", () => {
  // The projection strips the trailing space ("See " renders "<p>See</p>"),
  // so after precise commits the DOM lags the engine by that space; a later
  // legacy batch (the space in "Research ta" declines to legacy) must not
  // read the inherited gap as a user deletion.
  assert.equal(
    editorMarkdown.markdownForVisibleText("See [[Research", "See[[Research ta", "paragraph", null, { documentMode: true }),
    "See [[Research ta"
  )
  assert.equal(
    editorMarkdown.markdownForVisibleText("See ", "See[[Research ta", "paragraph", null, { documentMode: true }),
    "See [[Research ta"
  )
})

test("lagging whitespace survives mid-block insertions and adjacent deletions", () => {
  assert.equal(
    editorMarkdown.markdownForVisibleText("See [[Research", "See[[ResXearch", "paragraph", null, { documentMode: true }),
    "See [[ResXearch"
  )
  assert.equal(
    editorMarkdown.markdownForVisibleText("See [[R", "See[[", "paragraph", null, { documentMode: true }),
    "See [["
  )
})

test("genuine whitespace deletions still fall back to the unaligned diff", () => {
  assert.equal(editorMarkdown.markdownForVisibleText("a b", "ab", "paragraph", null), "ab")
})

test("just-typed trailing whitespace is evidence, not round-trip noise", () => {
  // Flush #2 of the link-palette batch: the DOM still shows the just-typed
  // trailing space, which the trim hides; the trimmed diff looks like an
  // empty diff with lag skips, but the run proves a real insertion.
  assert.equal(
    editorMarkdown.markdownForVisibleText("See [[Research", "See[[Research ", "paragraph", null, { documentMode: true }),
    "See [[Research "
  )
  assert.equal(editorMarkdown.markdownForVisibleText("ab", "aXb ", "paragraph", null), "aXb ")
  assert.equal(editorMarkdown.markdownForVisibleText("ab", "abX ", "paragraph", null), "abX ")
})

test("trailing whitespace round-trips when nothing was typed", () => {
  assert.equal(editorMarkdown.markdownForVisibleText("See ", "See ", "paragraph", null), "See ")
})

test("visual text projection hides comments, maps their zero-width gap, and keeps them through edits", () => {
  const source = "a<!-- note -->b"
  assert.equal(editorMarkdown.sourceOffsetForVisiblePosition(source, null, 1), source.indexOf("b"))
  assert.equal(editorMarkdown.markdownForVisibleText(source, "aXb", "paragraph", null), "a<!-- note -->Xb")
  assert.equal(
    editorMarkdown.markdownForVisibleText("left <!-- $x$ draft --> right", "left edited right", "paragraph", null),
    "left <!-- $x$ draft --> edited right"
  )
})

test("document link labels omit comments without shifting source boundaries", () => {
  const source = "[[Target|a<!--n-->b]]"
  assert.equal(editorMarkdown.sourceOffsetForVisiblePosition(source, null, 1), source.indexOf("b"))
  assert.equal(editorMarkdown.sourceOffsetForVisiblePosition(source, null, 2), source.indexOf("b") + 1)

  const plain = "[[Target|ab]]"
  assert.equal(editorMarkdown.sourceOffsetForVisiblePosition(plain, null, 1), plain.indexOf("b"))
})

test("comments between Markdown link tokens preserve the destination through edits", () => {
  const source = "[label]<!-- note -->(https://example.com) tail"
  assert.equal(editorMarkdown.sourceOffsetForVisiblePosition(source, null, 3), source.indexOf("label") + 3)
  assert.equal(
    editorMarkdown.markdownForVisibleText(source, "label tail!", "paragraph", null),
    "[label]<!-- note -->(https://example.com) tail!"
  )
})

test("replacing visible text across a hidden comment preserves the note", () => {
  assert.equal(
    editorMarkdown.markdownForVisibleText("before <!-- draft --> after", "rewritten", "paragraph", null),
    "rewritten<!-- draft -->"
  )
})

test("replacing text immediately before a hidden note cannot absorb its code span", () => {
  const tick = String.fromCharCode(96);
  const source = "a cd<!-- note " + tick + " -->";
  const changed = editorMarkdown.markdownForVisibleText(source, "a" + tick, "paragraph", null);
  assert.equal(markdownComments.projectMarkdownComments(changed).sourceCommentRanges.length, 1);
  assert.doesNotMatch(markdownComments.projectMarkdownComments(changed).text, /note/);
});

test("an edit ending at a hidden note keeps a note-owned backtick from opening a code span", () => {
  const tick = String.fromCharCode(96)
  const source = "a cd<!-- note " + tick + " --> tail"
  const changed = editorMarkdown.markdownForVisibleText(source, "a " + tick + " tail", "paragraph", null)
  assert.equal(markdownComments.projectMarkdownComments(changed).sourceCommentRanges.length, 1)
  const slash = String.fromCharCode(92)
  assert.equal(markdownComments.projectMarkdownComments(changed).text, "a " + slash + tick + " tail")
});

test("a legacy end insertion cannot pull an earlier hidden note into a code span", () => {
  const tick = String.fromCharCode(96)
  const source = `a${tick}b<!-- draft -->c tail`
  const visible = markdownComments.projectMarkdownComments(source).text
  const changed = editorMarkdown.markdownForVisibleText(source, visible + tick, "paragraph", null)
  const projection = markdownComments.projectMarkdownComments(changed)

  assert.equal(projection.sourceCommentRanges.length, 1)
  assert.doesNotMatch(projection.text, /draft/)
  assert.equal(changed, `a\\${tick}b<!-- draft -->c tail${tick}`)
});

test("hidden comment delimiters cannot close visible emphasis during an edit", () => {
  const source = "*a<!--*-->b* tail"
  const changed = editorMarkdown.markdownForVisibleText(source, "ab tailX", "paragraph", null)
  assert.equal(changed, "*a<!--*-->b* tailX")
})

test("a retained note remains hidden after replacement text ending in a backslash", () => {
  const source = "before <!-- note --> after"
  const changed = editorMarkdown.markdownForVisibleText(source, "rewritten\\", "paragraph", null)
  assert.match(changed, /rewritten\\\\<!-- note -->/)
  assert.equal(markdownComments.projectMarkdownComments(changed).text, "rewritten\\\\")
})

test("active display math edits retain hidden comments in their source range", () => {
  const { document } = parseHTML('<div><span class="editor-math-active editor-live-math-display" data-editor-math-active="true" data-editor-math-open="$$" data-editor-math-close="$$">$$\nx  + z\n$$</span></div>')
  const source = "$$\nx <!-- draft --> + y\n$$"
  const changed = editorMarkdown.markdownForVisibleText(source, "", "paragraph", document.querySelector("div"))
  assert.equal(changed, "$$\nx <!-- draft --> + z\n$$")
})

test("image caption reconciliation retains comments in alt text", () => {
  const source = "![alt<!-- note --> text](images/photo.png)"
  const { document } = parseHTML('<figure><figcaption class="editor-media-caption">alt text</figcaption></figure>')
  const figure = document.querySelector("figure")
  assert.equal(editorMarkdown.markdownForVisibleText(source, "alt text", "image", figure), source)

  const { document: changedDocument } = parseHTML('<figure><figcaption class="editor-media-caption">changed text</figcaption></figure>')
  const changed = editorMarkdown.markdownForVisibleText(source, "changed text", "image", changedDocument.querySelector("figure"))
  assert.match(changed, /<!-- note -->/)
  assert.equal(markdownComments.projectMarkdownComments(changed).text, "![changed text](images/photo.png)")

  const trailingComment = "![abc<!-- note -->](images/photo.png)"
  const { document: trailingDocument } = parseHTML('<figure><figcaption class="editor-media-caption">abcX</figcaption></figure>')
  const trailingChanged = editorMarkdown.markdownForVisibleText(trailingComment, "abcX", "image", trailingDocument.querySelector("figure"))
  assert.equal((trailingChanged.match(/<!-- note -->/g) ?? []).length, 1)
  assert.equal(markdownComments.projectMarkdownComments(trailingChanged).text, "![abcX](images/photo.png)")
})

test("image alt comments survive edits when the original alt has four leading spaces", () => {
  const source = "![    alt<!-- note -->](images/photo.png)"
  const { document } = parseHTML('<figure><figcaption class="editor-media-caption">changed alt</figcaption></figure>')
  const changed = editorMarkdown.markdownForVisibleText(source, "changed alt", "image", document.querySelector("figure"))

  assert.equal((changed.match(/<!-- note -->/g) ?? []).length, 1)
  assert.equal(markdownComments.projectMarkdownComments(changed).text, "![changed alt](images/photo.png)")
})

test("image caption edits parse closing brackets inside hidden alt comments", () => {
  const source = "![alt<!-- note ] --> text](images/photo.png)"
  const { document } = parseHTML('<figure><figcaption class="editor-media-caption">changed text</figcaption></figure>')
  const changed = editorMarkdown.markdownForVisibleText(source, "changed text", "image", document.querySelector("figure"))
  assert.equal((changed.match(/<!-- note \] -->/g) ?? []).length, 1)
  assert.equal(markdownComments.projectMarkdownComments(changed).text, "![changed text](images/photo.png)")
})

test("visual edits preserve full multiline comments and identical comment occurrences", () => {
  const multiline = "> before <!-- note\n> hidden --> after"
  const changedMultiline = editorMarkdown.markdownForVisibleText(multiline, "rewritten", "paragraph", null)
  assert.equal(changedMultiline, "rewritten\n> <!-- note\n> hidden -->")
  assert.equal(markdownComments.projectMarkdownComments(changedMultiline).text.trim(), "rewritten")

  const repeated = "a<!-- note -->b<!-- note -->c"
  const changedRepeated = editorMarkdown.markdownForVisibleText(repeated, "rewritten", "paragraph", null)
  assert.equal(changedRepeated, "rewritten<!-- note --><!-- note -->")
})

test("visual edits protect unclosed inserted comment openers from retained closers", () => {
  const source = "before <!-- note --> after"
  const changed = editorMarkdown.markdownForVisibleText(source, "rewritten <!--", "paragraph", null)
  assert.equal(changed, "rewritten \\<!--<!-- note -->")
  assert.equal(markdownComments.projectMarkdownComments(changed).text, "rewritten \\<!--")
})

test("visual edits close inserted fences before retaining hidden notes", () => {
  const source = "Before\n\n<!-- secret -->\n\nAfter"
  const changed = editorMarkdown.markdownForVisibleText(source, "```html", "paragraph", null)
  assert.equal(changed, "```html\n```\n<!-- secret -->")
  assert.equal(markdownComments.projectMarkdownComments(changed).text, "```html\n```\n")
})

test("visual fence insertion keeps an adjacent note outside a preceding paragraph", () => {
  const source = "before<!-- note -->after"
  const changed = editorMarkdown.markdownForVisibleText(source, "before```after", "paragraph", null)

  assert.equal((changed.match(/<!-- note -->/g) ?? []).length, 1)
  assert.doesNotMatch(changed, /before```\n```\n/)
  assert.equal(markdownComments.projectMarkdownComments(changed).sourceCommentRanges.length, 1)
})

test("visual replacement keeps a later note hidden across whitespace", () => {
  const tick = String.fromCharCode(96)
  const source = "before <!-- secret " + tick + " note --> after"
  const changed = editorMarkdown.markdownForVisibleText(source, tick + "  after", "paragraph", null)
  const projected = markdownComments.projectMarkdownComments(changed)

  assert.equal(projected.sourceCommentRanges.length, 1)
  assert.doesNotMatch(projected.text, /secret/)
  assert.ok(projected.text.startsWith("\\" + tick))
})

test("visual replacement closes code formatting before retaining a note", () => {
  const tick = String.fromCharCode(96)
  const source = tick + "a" + tick + " cd<!-- note " + tick + " --> tail"
  const changed = editorMarkdown.markdownForVisibleText(source, "a tail", "paragraph", null)
  const projected = markdownComments.projectMarkdownComments(changed)

  assert.equal(projected.sourceCommentRanges.length, 1)
  assert.doesNotMatch(projected.text, /note/)
})

test("deleting visible code before a later note cannot expose its text", () => {
  const tick = String.fromCharCode(96)
  const source = tick + "a" + tick + " cd <!-- note " + tick + " --> tail"
  const changed = editorMarkdown.markdownForVisibleText(source, " cd tail", "paragraph", null)
  const projected = markdownComments.projectMarkdownComments(changed)

  assert.equal(changed, "cd <!-- note " + tick + " --> tail")
  assert.equal(projected.sourceCommentRanges.length, 1)
  assert.equal(projected.text.replace(/[ \t]+/g, " "), "cd tail")
})

test("deleting inline-code content beside a note removes both code delimiters", () => {
  const source = "`a`<!-- note -->"
  const changed = editorMarkdown.markdownForVisibleText(source, "", "paragraph", null)

  assert.equal(changed, "<!-- note -->")
  assert.equal(markdownComments.projectMarkdownComments(changed).text, "")
})

test("fence repair uses the document line ending around retained notes", () => {
  for (const lineEnding of ["\r\n", "\r"]) {
    const source = `Before${lineEnding}${lineEnding}<!-- secret -->${lineEnding}${lineEnding}After`
    const changed = editorMarkdown.markdownForVisibleText(source, "```html", "paragraph", null, { documentMode: true })

    assert.equal(changed, `\`\`\`html${lineEnding}\`\`\`${lineEnding}<!-- secret -->`)
  }
})

test("segmented protected-atom edits retain trailing formatting delimiters", () => {
  const source = "**before <!-- note --> ![alt](images/photo.png) after**"
  const { document } = parseHTML('<div><strong>before <span data-editor-image-source="![alt](images/photo.png)"></span> afterX</strong></div>')
  const container = document.querySelector("div")
  const previousDocument = globalThis.document
  globalThis.document = document
  try {
    const changed = editorMarkdown.markdownForVisibleText(source, "", "paragraph", container)
    assert.match(changed, /\*\*$/)
    assert.match(changed, /<!-- note -->/)
    assert.equal(
      markdownComments.projectMarkdownComments(changed).text,
      "**before  ![alt](images/photo.png) afterX**",
    )
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

// The browser mints NBSP when a typed space lands beside another space;
// an NBSP-bearing run is just-typed width evidence, not collapsed-render
// noise, so the differ preserves its width and canonicalizes to ASCII.
const NBSP = String.fromCharCode(160)

test("just-typed medial NBSP runs keep their width", () => {
  assert.equal(
    editorMarkdown.markdownForVisibleText("The is", `The${NBSP} is`, "paragraph", null, { documentMode: true }),
    "The  is"
  )
  assert.equal(
    editorMarkdown.markdownForVisibleText("The is", `The${NBSP} is`, "paragraph", null),
    "The  is"
  )
  assert.equal(editorMarkdown.markdownForVisibleText("ab", `a${NBSP}${NBSP}b`, "paragraph", null), "a  b")
})

test("pure-ASCII runs still collapse as layout noise", () => {
  assert.equal(editorMarkdown.markdownForVisibleText("a b", "a  b", "paragraph", null), "a b")
})

test("trailing NBSP matches ASCII trailing behavior in legacy batches", () => {
  // Pure-trailing changes early-return the source (the precise translator
  // owns live trailing insertion; a legacy trailing run usually means the
  // precise path already committed it, so folding would double-apply).
  // NBSP trailing must behave identically to ASCII trailing here.
  assert.equal(editorMarkdown.markdownForVisibleText("See", `See${NBSP}`, "paragraph", null), "See")
  assert.equal(editorMarkdown.markdownForVisibleText("See", "See ", "paragraph", null), "See")
})
