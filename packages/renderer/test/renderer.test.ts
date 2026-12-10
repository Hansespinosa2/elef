import test from "node:test"
import assert from "node:assert/strict"
import { collectMediaReferences, commentSplicedPythonFenceOffsets, renderArtBlock, renderMarkdownBlock, renderPreviewCore, renderProjectedMarkdownBlock } from "../src/index.js"
import type { RendererChrome } from "../src/index.js"
import { renderMarkdownBlock as renderProjectionBlock } from "../src/projection.js"
import { buildEditorMap, buildEditorStructure } from "../src/index.js"

test("presentation preview builds editable source ranges and ignores slide delimiters in code fences", () => {
  const source = "---\ntheme: dark\n---\n# One\n\nText 😀\n\n```md\n---\n```\n---\n# Two"
  const preview = renderPreviewCore({ source, title: "Work" })

  assert.equal(preview.editor_map.slides.length, 2)
  assert.equal(preview.editor_map.front_matter?.body_start, source.indexOf("# One"))
  assert.equal(preview.editor_map.source_length, source.length)
  assert.match(preview.html, /<div class="presentation">/)
  assert.equal((preview.html.match(/<section class="slide slide-body">/g) || []).length, 2)
  assert.match(preview.html, /<code[^>]*>---/)
  const secondSlide = preview.editor_map.slides[1]
  assert.ok(secondSlide)
  assert.equal(secondSlide.blocks[0]?.markdown, "# Two")

  const firstSlideOnly = renderPreviewCore({ source, title: "Work", firstSlideOnly: true })
  assert.equal(firstSlideOnly.editor_map.slides.length, 2)
  assert.equal((firstSlideOnly.html.match(/<section class="slide slide-body">/g) || []).length, 1)
  assert.doesNotMatch(firstSlideOnly.html, />Two</)
})

test("desktop presentation structure comes from the same source map exported to Rails", () => {
  const source = [
    "---",
    "theme: dark",
    "show-in-margin:",
    "  section: true",
    "---",
    ":::section{Planning}",
    "# Roadmap 😀",
    "",
    "## First",
    "",
    "First column.",
    "",
    "## Second",
    "",
    "Second column.",
    "---",
    "# Code sample",
    "",
    "```md",
    "---",
    "```"
  ].join("\n")
  const preview = renderPreviewCore({ source, title: "Quarterly plan" })

  assert.deepEqual(preview.editor_map, buildEditorMap(source, {
    sourceName: "Quarterly plan",
    mode: "presentation"
  }))
  assert.equal(preview.editor_map.source_length, source.length)
  const firstSlide = preview.editor_map.slides[0]
  const secondSlide = preview.editor_map.slides[1]
  assert.ok(firstSlide)
  assert.ok(secondSlide)
  assert.equal(firstSlide.layout, "two-column")
  assert.equal(firstSlide.directives[0]?.type, "section")
  assert.equal(secondSlide.blocks.length, 2)
  assert.match(preview.html, /<section class="slide slide-two-column">/)
  assert.match(preview.html, /class="slide-regions"/)
  assert.match(preview.html, /class="slide-margin-section"/)
})

test("document preview renders basic Markdown with safe content-addressed local assets", () => {
  const digest = "a".repeat(64)
  const preview = renderPreviewCore({
    kind: "document",
    workId: "document-1",
    source: "# Notes\n\n![Diagram](elef-asset:" + digest + " \"fit:cover\")\n\n![Remote](https://example.com/diagram.png)\n\n<script>alert(1)</script>",
    mediaBaseUrl: "elefasset://localhost/document-1"
  })

  assert.match(preview.html, /<h1>Notes<\/h1>/)
  assert.match(preview.html, new RegExp(`src="elefasset://localhost/document-1/${digest}"`))
  assert.doesNotMatch(preview.html, /example\.com/)
  assert.doesNotMatch(preview.html, /<script>/)
  assert.match(preview.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
})

test("renderer preserves generation query parameters when appending local media paths", () => {
  const digest = "a".repeat(64)
  const html = renderMarkdownBlock(`![Digest](elef-asset:${digest}) ![Path](images/diagram.png)`, {
    mediaBaseUrl: "elefasset://localhost/document-1?library_generation=9"
  })

  assert.match(html, new RegExp(`src="elefasset://localhost/document-1/${digest}\\?library_generation=9"`))
  assert.match(html, /src="elefasset:\/\/localhost\/document-1\/path\/images\/diagram\.png\?library_generation=9"/)
})

test("document preview joins blocks without inserting punctuation between them", () => {
  const html = renderPreviewCore({
    kind: "document",
    source: "# Notes\n\nFirst, don't change this punctuation.\n\nSecond block.\n"
  }).html

  assert.doesNotMatch(html, /<\/div>,<div/)
  assert.match(html, /<p>First, don't change this punctuation\.<\/p>/)
  assert.match(html, /<p>Second block\.<\/p>/)
})

test("full projection accepts platform document links, settings, and assets", () => {
  const preview = renderPreviewCore({
    source: "# Notes\n\n[[Target alias|Open target]] and [[document:target-key]] and [[Missing|Missing target]]\n\n![diagram](elef-asset:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)",
    kind: "document",
    title: "Notes",
    documentNodes: [{ id: "target-id", title: "Target", documentKey: "target-key", aliases: ["Target alias"], href: "/documents/target-id" }],
    mediaMap: { "elef-asset:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa": { src: "/media/asset.png", contentType: "image/png" } },
    style: { theme: "dark", typography: "technical" }
  })

  assert.equal(preview.editor_map.mode, "document")
  assert.deepEqual(preview.warnings, [])
  assert.match(preview.html, /href="\/documents\/target-id"/)
  assert.match(preview.html, /data-document-link-title="Target"/)
  assert.match(preview.html, />Open target<\/a>/)
  assert.match(preview.html, />Target<\/a>/)
  assert.match(preview.html, /class="document-link unresolved" aria-label="Unresolved document link">\[\[Missing target\]\]<\/span>/)
  assert.match(preview.html, /src="\/media\/asset\.png"/)
})

test("renderer links resolve portable document keys and aliases from Markdown", () => {
  const preview = renderPreviewCore({
    kind: "document",
    source: "# Source\n\n[[document:portable-key|by key]] [[Earlier title|by alias]]",
    documentNodes: [{
      id: "manifest-id",
      title: "Current title",
      source: `---\nelef_document_key: "portable-key"\nelef_aliases: ["Earlier title"]\n---\n# Current title`
    }]
  })

  assert.equal((preview.html.match(/href="#work\/manifest-id"/g) || []).length, 2)
  assert.match(preview.html, />by key<\/a>/)
  assert.match(preview.html, />by alias<\/a>/)
})

test("document projection keeps trailing list and quote lines editable", () => {
  const list = renderPreviewCore({ kind: "document", source: "# Notes\n\n- First item\n- " }).html
  const quote = renderPreviewCore({ kind: "document", source: "# Notes\n\n> First line\n> " }).html

  assert.match(list, /<li>First item<\/li>\s*<li><br><\/li>/)
  assert.match(quote, /<blockquote>\s*<p>First line<\/p>\s*<p><br><\/p>/)
})

test("trailing whitespace at a line end never breaks the paragraph", () => {
  // Two spaces, tabs, or a mix at a line end must flow like plain text:
  // invisible trailing whitespace must not force a visible break.
  for (const ending of ["  \n", " \n", "\t\n", " \t \n"]) {
    const html = renderPreviewCore({ kind: "document", source: `He drives a small car.${ending}He can now buy his medicine.` }).html
    assert.ok(!html.includes("<br"), `trailing ${JSON.stringify(ending)} must not emit a break`)
    assert.match(html, /He drives a small car\.\s*He can now buy his medicine\./)
  }
  // An explicit backslash is a deliberate break, not whitespace: it stays.
  const backslash = renderPreviewCore({ kind: "document", source: "He drives a small car.\\\nHe can now buy his medicine." }).html
  assert.match(backslash, /He drives a small car\.<br>\s*He can now buy his medicine\./)
  // Fenced code keeps trailing spaces byte for byte.
  const fenced = renderPreviewCore({ kind: "document", source: "```\ncode  \nmore\n```" }).html
  assert.match(fenced, /<code>code  \nmore\n<\/code>/)
})

test("wiki links resolve through local document IDs and math stays inert", () => {
  const preview = renderPreviewCore({
    kind: "document",
    workId: "source",
    source: "# Source\n\n[[Target|open target]] and $x^2$.",
    documentNodes: [{ id: "target-id", title: "Target" }]
  })

  assert.match(preview.html, /href="#work\/target-id"/)
  assert.match(preview.html, />open target<\/a>/)
  assert.match(preview.html, /<span class="katex"/)
  assert.doesNotMatch(preview.html, /javascript:/i)
})

test("renderer handles many unmatched wiki openers without rescanning the source suffix", () => {
  const source = "[[".repeat(20_000)
  const html = renderMarkdownBlock(source)

  assert.ok(html.includes(source))
  assert.doesNotMatch(html, /document-link/)
})

test("preview rejects non-text and oversized source with typed errors", () => {
  assert.throws(() => renderPreviewCore({ source: 42 as unknown as string }), { code: "invalid_input", retryable: false })
  assert.throws(() => renderPreviewCore({ source: "x".repeat(50 * 1024 * 1024 + 1) }), { code: "too_large", retryable: false })
  const unicodeSource = "😀".repeat(13_107_201)
  assert.ok(unicodeSource.length < 50 * 1024 * 1024)
  assert.throws(() => renderPreviewCore({ source: unicodeSource }), { code: "too_large", retryable: false })
  assert.throws(() => renderMarkdownBlock(unicodeSource), { code: "too_large", retryable: false })
})

test("shared Markdown block renderer keeps media resolution explicit and supports web media", () => {
  const source = "![Photo](images/diagram.png) ![Clip](elef-asset:clip) ![Remote](https://example.com/a.png)"
  const references = collectMediaReferences(source)
  assert.deepEqual(references, ["images/diagram.png", "elef-asset:clip", "https://example.com/a.png"])
  // Wiki links parse without a resolver and contribute no references.
  assert.deepEqual(collectMediaReferences("See [[Target|Display]] and [[Other]] for context."), [])

  const local = renderMarkdownBlock(source, {
    mediaBaseUrl: "elefasset://localhost/work-id",
    mediaMap: { "elef-asset:clip": { src: "/media/clip.mp4", contentType: "video/mp4" } }
  })
  assert.match(local, /elefasset:\/\/localhost\/work-id\/path\/images\/diagram\.png/)
  assert.match(local, /<video[^>]+src="\/media\/clip\.mp4"[^>]+controls playsinline/)
  assert.doesNotMatch(local, /example\.com/)

  const web = renderMarkdownBlock(source, { allowRemoteMedia: true })
  assert.match(web, /src="images\/diagram\.png"/)
  assert.match(web, /src="https:\/\/example\.com\/a\.png"/)
})

test("bare projections omit remote images without a media base", () => {
  const desktop = renderPreviewCore({
    source: "![Remote diagram](/diagram.svg)",
    kind: "document",
    title: "Diagram",
    workId: "work-id"
  })
  assert.doesNotMatch(desktop.html, /src="\/diagram\.svg"/)
})

test("the shared renderer does not invent a desktop asset protocol when no media base is supplied", () => {
  const digest = "a".repeat(64)
  const preview = renderPreviewCore({
    source: `![Missing](elef-asset:${digest})`,
    workId: "work-id"
  })

  assert.doesNotMatch(preview.html, /elefasset:\/\//)
})

test("shared Markdown block renderer supports both KaTeX delimiter families and autolinks", () => {
  const html = renderMarkdownBlock("Inline \\(\\bar{x}\\), display \\[x^2\\], and https://example.com")
  assert.match(html, /<span class="katex-display">/)
  assert.match(html, /href="https:\/\/example\.com"/)
})

test("Markdown comments inside inline and display math do not reach KaTeX", () => {
  const inline = renderMarkdownBlock("Before $x <!-- draft --> + y$ after")
  const display = renderMarkdownBlock("$$\nx <!-- draft --> + y\n$$")

  assert.match(inline, /class="katex"/)
  assert.doesNotMatch(inline, /draft|math-error/)
  assert.match(display, /class="katex-display"/)
  assert.doesNotMatch(display, /draft|math-error/)
})

test("paragraph-spanning comments are omitted from preview output", () => {
  const html = renderMarkdownBlock("before <!-- note\n\ncontinued --> after")

  assert.equal(html, "<p>before  after</p>\n")
  assert.doesNotMatch(html, /note|continued|<!--|-->/)
})

test("comments closed inside a later heading stay hidden in previews", () => {
  const html = renderMarkdownBlock("before <!-- hidden\n\n# Secret --> after\n\n# Visible")

  assert.doesNotMatch(html, /hidden|Secret|<!--|-->/)
  assert.match(html, /<h1>Visible<\/h1>/)
})

test("bare projection carries no editor chrome, Stimulus hooks or controls", () => {
  const documentHtml = renderPreviewCore({
    kind: "document",
    source: "# Notes\n\nText.\n\n![Diagram](/diagram.svg)\n\n$x^2$"
  }).html
  const presentationHtml = renderPreviewCore({ source: "# One\n\nBody" }).html
  const blockHtml = renderMarkdownBlock("# Title\n\n![Alt](/a.png)\n\n$x$")

  for (const html of [documentHtml, presentationHtml, blockHtml]) {
    assert.doesNotMatch(html, /data-action/)
    assert.doesNotMatch(html, /data-controller/)
    assert.doesNotMatch(html, /contenteditable/)
    assert.doesNotMatch(html, /<button/)
    assert.doesNotMatch(html, /<select/)
    assert.doesNotMatch(html, /presentation-editor/)
    assert.doesNotMatch(html, /visual-editor/)
  }
})

test("the projection entry renders the bare default with no editor chrome", () => {
  const source = "# Title\n\n![Alt](/a.png)\n\n$x$"
  const html = renderProjectionBlock(source)

  assert.equal(html, renderMarkdownBlock(source))
  assert.doesNotMatch(html, /data-editor-/)
  assert.doesNotMatch(html, /contenteditable/)
  assert.doesNotMatch(html, /data-action/)
  assert.doesNotMatch(html, /visual-editor/)
})

test("shared Markdown rendering preserves styled transpose and inverse atoms", () => {
  for (const expression of ["\\mathbf{x}^{\\mathsf{T}}", "\\vec{x}^{\\mathsf{T}}", "\\mathbf{x}^{-1}", "\\vec{x}^{-1}"]) {
    const html = renderMarkdownBlock(`$${expression}$`)

    assert.match(html, /class="katex"/, `${expression} should render as math`)
    assert.doesNotMatch(html, /class="math-error"/, `${expression} should not produce a math error`)
  }
})

test("CRLF sources keep multi-line blocks editable in visual mode", () => {
  const seen: boolean[] = []
  const chrome: RendererChrome = {
    imageAttributes: () => "",
    mathAttributes: () => "",
    mediaFigure: ({ rendered }) => rendered,
    documentBlockAttributes: ({ valid }) => {
      seen.push(valid)
      return `data-valid="${valid}"`
    },
    documentBlockShell: ({ attributes, rendered }) => `<div ${attributes}>${rendered}</div>`,
    emptyDocumentBlock: () => "",
    positionControl: () => "",
    documentRoot: ({ inner }) => `<div>${inner}</div>`,
    presentationBlockAttributes: ({ valid }) => {
      seen.push(valid)
      return `data-valid="${valid}"`
    },
    presentationBlockControls: () => "",
    slideBlock: ({ attributes, content }) => `<div ${attributes}>${content}</div>`,
    emptyPresentationBlock: () => "",
    emptySlide: () => "",
    slideToolbar: () => "",
    slideFrame: ({ content }) => `<section>${content}</section>`,
    presentationRoot: ({ inner }) => `<div>${inner}</div>`
  }
  // Single-line heading plus multi-line paragraph and list: the editor map
  // slices the raw CRLF source while the parsed blocks are LF-normalized,
  // so a strict markdown comparison would mark only the heading editable.
  const source = "# Title\r\n\r\nFirst line\r\nsecond line\r\n\r\n- one\r\n- two\r\n"

  renderPreviewCore({ kind: "document", source, title: "CRLF" }, { chrome })
  assert.deepEqual(seen, [true, true, true])

  seen.length = 0
  renderPreviewCore({ source, title: "CRLF" }, { chrome })
  assert.deepEqual(seen, [true, true, true])

  seen.length = 0
  const commentedSource = "Before <!-- reviewer note --> after"
  renderPreviewCore({ kind: "document", source: commentedSource }, { chrome })
  assert.deepEqual(seen, [true])

  seen.length = 0
  renderPreviewCore({ source: commentedSource }, { chrome })
  assert.deepEqual(seen, [true])
})

test("ART-SRC-INVALID-PARITY: invalid Art is consumed with only its stable Art diagnostic", () => {
  const source = ":::art{flow}\n- A"
  const structure = buildEditorStructure(source, { sourceName: "invalid-art", mode: "document" })
  const preview = renderPreviewCore({ kind: "document", source, title: "Invalid Art" })

  assert.equal(structure.editorMap.slides[0]?.directives[0]?.type, "art_invalid")
  assert.deepEqual(structure.editorMap.art_diagnostics?.map((diagnostic) => diagnostic.code), ["ART_INVALID_SYNTAX"])
  assert.ok(structure.warnings.some((warning) => warning.includes("syntax is invalid")))
  assert.ok(structure.warnings.every((warning) => !warning.includes("Unknown or malformed presentation directive")))
  assert.doesNotMatch(preview.html, /:::art\{flow\}/)
  assert.doesNotMatch(preview.html, /data-elef-art-root/)
})

test("consecutive non-blank lines render in a single aligned and stepped block", () => {
  const source = [
    "# Slide",
    "",
    ":::align{center}",
    ":::step{1}",
    "## Fitzgerald",
    "American novelist",
    "- The Great Gatsby",
    "- Tender Is the Night"
  ].join("\n")
  const preview = renderPreviewCore({ kind: "presentation", source, title: "Grouped" })

  assert.equal((preview.html.match(/class="slide-block[^"]*"/g) || []).length, 2)
  assert.match(
    preview.html,
    /<div class="slide-block position-center position-top" data-elef-reveal-event="0"><h2>Fitzgerald<\/h2>\s*<p>American novelist<\/p>\s*<ul>\s*<li>The Great Gatsby<\/li>\s*<li>Tender Is the Night<\/li>\s*<\/ul>\s*<\/div>/
  )
})

test("grouped blocks starting with headings do not hijack slide title or two-column layout", () => {
  const mixedTitle = [
    "# Slide Title",
    "Body paragraph",
    "",
    "## Col 1",
    "",
    "Left",
    "",
    "## Col 2",
    "",
    "Right"
  ].join("\n")
  const mixedPreview = renderPreviewCore({ kind: "presentation", source: mixedTitle, title: "Mixed" })
  assert.match(mixedPreview.html, /<section class="slide slide-body">/)
  assert.doesNotMatch(mixedPreview.html, /slide-title/)
  assert.doesNotMatch(mixedPreview.html, /slide-two-column/)

  const twoCards = [
    "# Authors",
    "",
    ":::align{center}",
    ":::step{1}",
    "## Fitzgerald",
    "American novelist",
    "- The Great Gatsby",
    "",
    ":::align{center}",
    ":::step{2}",
    "## Hemingway",
    "American novelist"
  ].join("\n")
  const cardsPreview = renderPreviewCore({ kind: "presentation", source: twoCards, title: "Cards" })
  assert.match(cardsPreview.html, /<section class="slide slide-body"/)
  assert.doesNotMatch(cardsPreview.html, /slide-two-column/)
  assert.match(cardsPreview.html, /data-elef-reveal-event="0"><h2>Fitzgerald<\/h2>/)
  assert.match(cardsPreview.html, /data-elef-reveal-event="1"><h2>Hemingway<\/h2>/)

  const singleGroupedCard = renderPreviewCore({
    kind: "presentation",
    title: "Single card",
    source: "# Authors\n\n:::align{center}\n## Fitzgerald\nAmerican novelist\n- The Great Gatsby\n- Tender Is the Night"
  })
  assert.match(singleGroupedCard.html, /<section class="slide slide-body"/)
  assert.doesNotMatch(singleGroupedCard.html, /slide-statement/)
  assert.match(singleGroupedCard.html, /<div class="slide-block position-center position-top"><h2>Fitzgerald<\/h2>/)

  const paraPlusList = renderPreviewCore({
    kind: "presentation",
    title: "Para and list",
    source: "# Intro\n\nParagraph line\n- Bullet"
  })
  assert.match(paraPlusList.html, /<section class="slide slide-body"/)
  assert.doesNotMatch(paraPlusList.html, /slide-statement/)
})

test("executable python fences render output-first and show-code containers while static python fences stay highlighted code", () => {
  const staticHtml = renderMarkdownBlock("```python\nx = 1 < 2\n```")
  assert.match(staticHtml, /<pre><code class="highlight python">/)
  assert.doesNotMatch(staticHtml, /elef-python-block/)

  const runHtml = renderMarkdownBlock("```python run\nimport matplotlib.pyplot as plt\nplt.plot([1, 2])\n```")
  assert.match(runHtml, /^<div class="elef-python-block"><pre class="elef-python-source">import matplotlib\.pyplot as plt\nplt\.plot\(\[1, 2\]\)\n<\/pre><div class="elef-python-output"><\/div><\/div>\n$/)
  assert.doesNotMatch(runHtml, /elef-python-code/)

  const showCodeHtml = renderMarkdownBlock("```python run show-code\nx = 1 + 2\nprint(x)\n```")
  assert.match(showCodeHtml, /^<div class="elef-python-block elef-python-show-code"><pre class="elef-python-code"><code class="highlight python">/)
  assert.match(showCodeHtml, /<pre class="elef-python-source">x = 1 \+ 2\nprint\(x\)\n<\/pre><div class="elef-python-output"><\/div><\/div>\n$/)
})

test("Python run fence info accepts Unicode parser line separators", () => {
  for (const separator of ["\u2028", "\u2029"]) {
    const html = renderMarkdownBlock(`\`\`\`python${separator}run\nprint(1)\n\`\`\``)
    assert.match(html, /elef-python-block/)
  }
})

test("removing a same-line comment does not activate a Python run fence", () => {
  const html = renderMarkdownBlock("<!-- draft note -->```python run\nprint(1)\n```")
  assert.doesNotMatch(html, /elef-python-block/)
  assert.match(html, /<pre><code class="highlight python">/)
})

test("comment-spliced Python fence provenance survives structure projection", () => {
  const source = "<!-- draft note -->```python run\nprint(1)\n```"
  const markerOffset = source.indexOf("```python")
  assert.deepEqual(commentSplicedPythonFenceOffsets(source), [markerOffset])
  assert.doesNotMatch(renderMarkdownBlock("```python run\nprint(1)\n```", { staticPythonFenceLines: [0] }), /elef-python-block/)
  assert.match(renderMarkdownBlock("```python run\nprint(2)\n```", { staticPythonFenceLines: [] }), /elef-python-block/)
})

test("full previews keep Python fences static when comments splice their source line", () => {
  for (const kind of ["document", "presentation"]) {
    for (const source of [
      "<!-- draft note -->```python run\nprint(1)\n```",
      "``<!-- seam -->`python run\nprint(1)\n```",
      "```python<!-- seam --> run\nprint(1)\n```",
      "```python run<!-- seam -->\nprint(1)\n```",
      "> <!-- draft note -->```python run\n> print(1)\n> ```"
    ]) {
      const html = renderPreviewCore({ source, kind }).html
      assert.doesNotMatch(html, /elef-python-block/, `${kind} preview must not activate ${JSON.stringify(source)}`)
      assert.doesNotMatch(html, /draft note|seam/, `${kind} preview must omit the comment text`)
    }
  }
  for (const kind of ["document", "presentation"]) {
    for (const source of ["```python run\nprint(1)\n```", "<!-- draft note -->\n```python run\nprint(1)\n```"]) {
      const html = renderPreviewCore({ source, kind }).html
      assert.match(html, /elef-python-block/)
    }
  }
})

test("comments cannot splice an executable Python fence opener or info string", () => {
  for (const source of [
    "``<!-- seam -->`python run\nprint(1)\n```",
    "```python<!-- seam --> run\nprint(1)\n```",
    "```python run<!-- seam -->\nprint(1)\n```"
  ]) {
    const html = renderMarkdownBlock(source)
    assert.doesNotMatch(html, /elef-python-block/)
  }
})

test("same-line and multiline comment splices cannot activate a quoted Python run fence", () => {
  for (const source of [
    "> <!-- draft -->```python run\n> print(1)\n> ```",
    "> <!-- draft\n> note -->```python run\n> print(1)\n> ```"
  ]) {
    const html = renderMarkdownBlock(source)
    assert.doesNotMatch(html, /elef-python-block/)
    assert.match(html, /<pre><code class="highlight python">/)
  }
})

test("nested list continuation indentation before a quoted Python fence is recognized", () => {
  const fence = String.fromCharCode(96).repeat(3);
  const source = ["- outer", "  - inner", "    > " + fence + "python run", "    > print(1)", "    > " + fence].join("\n");
  assert.match(renderMarkdownBlock(source), /elef-python-block/);
});

test("an unquoted nested-list continuation Python run fence remains executable", () => {
  const fence = "`".repeat(3)
  const source = ["- outer", "  - inner", `    ${fence}python run`, "    print(1)", `    ${fence}`].join("\n")
  assert.match(renderMarkdownBlock(source), /elef-python-block/)
})

test("Python run fences after nested list markers remain executable", () => {
  const fence = "`".repeat(3)
  const source = ["- outer", "  - inner", `    - ${fence}python run`, "      print(1)", `      ${fence}`].join("\n")

  assert.match(renderMarkdownBlock(source), /elef-python-block/)
})

test("document links can resolve a renamed title containing comment syntax", () => {
  const title = "New <!-- literal --> title"
  const html = renderPreviewCore({
    kind: "document",
    source: "[[New <![elef-comment-open]!--v2 literal <![elef-comment-close]!--v2 title]]",
    documentNodes: [{ id: "target", title }]
  }).html

  assert.match(html, /class="document-link"/)
  assert.match(html, /New &lt;!-- literal --&gt; title/)
})

test("a comment-spliced unquoted nested-list Python fence stays static", () => {
  const fence = "`".repeat(3)
  const source = ["- outer", "  - inner", `    <!-- draft -->${fence}python run`, "    print(1)", `    ${fence}`].join("\n")
  const html = renderMarkdownBlock(source)

  assert.doesNotMatch(html, /elef-python-block/)
  assert.doesNotMatch(html, /draft/)
  assert.match(html, /<pre><code class="highlight python">/)
})

test("an existing Python run fence inside a blockquote keeps its execution behavior", () => {
  const html = renderMarkdownBlock("> ```python run\n> print(1)\n> ```")
  assert.match(html, /elef-python-block/)
})

test("a multiline comment cannot activate a Python run fence in a list continuation", () => {
  const html = renderMarkdownBlock("- <!-- draft\n  note -->```python run\n  print(1)\n  ```")
  assert.doesNotMatch(html, /elef-python-block/)
  assert.match(html, /<pre><code class="highlight python">/)
})

test("source comments are omitted before work structure and Markdown rendering", () => {
  const source = [
    "# Visible heading",
    "",
    "<!--",
    "# Hidden heading",
    "",
    "---",
    ":::step",
    ":::position{bottom}",
    ":::art",
    "- Hidden item",
    "![hidden](hidden.png)",
    "-->",
    "",
    "Keep **bold** <!-- hidden inline --> next.",
    "",
    "---",
    "",
    "# Second slide"
  ].join("\r\n")

  for (const kind of ["document", "presentation"]) {
    const result = renderPreviewCore({ source, kind })
    assert.doesNotMatch(result.html, /Hidden|hidden inline|&lt;!--|<!--/)
    assert.match(result.html, /Visible heading/)
    assert.match(result.html, /<strong>bold<\/strong> +next/)
    assert.match(result.html, /Second slide/)
    assert.deepEqual(result.warnings, [])
    assert.equal(result.editor_map.slides.length, kind === "document" ? 1 : 2)
    assert.deepEqual(result.editor_map.directives, [])
    const region = result.editor_map.editable_regions.find(region => region.text.includes("hidden inline"))
    assert.ok(region)
    assert.equal(region.editable, true)
    assert.equal(source.slice(region.range.start, region.range.end), region.text)
    assert.equal(result.editor_map.editable_regions.at(-1)?.text, "Second slide")
  }
  assert.deepEqual(collectMediaReferences(source), [])
})

test("already-projected presentation blocks are not projected a second time", () => {
  const source = "<<!-- seam -->!--visible-->"
  const block = buildEditorStructure(source, { mode: "presentation" }).slides[0]?.blocks[0]?.markdown
  assert.equal(block, "<!--visible-->")
  assert.match(renderProjectedMarkdownBlock(block ?? ""), /&lt;!--visible--&gt;/)
  assert.match(renderPreviewCore({ source }).html, /&lt;!--visible--&gt;/)
})

test("direct Art rendering classifies the same comment-free list that it renders", () => {
  const html = renderArtBlock("- First <!-- ![hidden](hidden.png) -->\n- Second")
  assert.match(html, /data-art-status="ready"/)
  assert.doesNotMatch(html, /hidden|<!--/)
})

test("comments exposed inside a projected code fence render as literal code", () => {
  const html = renderMarkdownBlock("<!-- label --> ```text\n<!-- literal -->\n```\n")
  assert.match(html, /&lt;!-- literal --&gt;/)
  assert.doesNotMatch(html, /<!-- literal -->/)
})

test("comment delimiters remain literal in Markdown code and escaped prose", () => {
  const source = [
    "`<!-- inline -->`",
    "",
    "    <!-- indented -->",
    "",
    "```html",
    "<!-- fenced -->",
    "```",
    "",
    "\\<!-- escaped -->",
    "",
    "<!-- hidden --><!-- also hidden --> **visible**",
    "",
    "<!-- unfinished"
  ].join("\n")
  const html = renderMarkdownBlock(source)
  for (const word of ["inline", "indented", "fenced", "escaped"]) assert.match(html, new RegExp(word))
  assert.doesNotMatch(html, /hidden|unfinished|<code>\s*<strong>/)
  assert.match(html, /<strong>visible<\/strong>/)
  assert.match(renderMarkdownBlock("<script>script text</script>"), /&lt;script&gt;/)
})

test("keeps a multiline inline comment inside a single source block", () => {
  const source = "Before <!-- hidden\r\nworking note --> after.\r\n\r\nFollowing"
  const { html, editor_map: map } = renderPreviewCore({ source, kind: "document" })
  const blocks = map.slides[0]?.blocks
  assert.equal(blocks?.length, 2)
  assert.equal(blocks?.[0]?.markdown, "Before <!-- hidden\r\nworking note --> after.")
  assert.equal(blocks?.[1]?.range.start, source.indexOf("Following"))
  assert.match(html, /<p>Before +after\.<\/p>/)
  assert.doesNotMatch(html, /working note/)
})

test("preview blocks are not projected a second time after source projection", () => {
  const source = "<<!-- seam -->!--visible-->"
  const direct = renderMarkdownBlock(source)
  assert.match(direct, /&lt;!--visible--&gt;/)

  for (const kind of ["document", "presentation"]) {
    const preview = renderPreviewCore({ source, kind }).html
    assert.match(preview, /&lt;!--visible--&gt;/)
  }
})

test("comment parsing respects Markdown and math context around the comment", () => {
  assert.equal(renderMarkdownBlock("<!-- hidden -->    **visible**"), "<p><strong>visible</strong></p>\n")
  assert.equal(renderMarkdownBlock("> <!--\n> hidden\n> --> visible"), "<blockquote>\n<p>visible</p>\n</blockquote>\n")
  assert.match(renderMarkdownBlock("<span>\n<!-- hidden -->"), /&lt;span&gt;/)
  assert.doesNotMatch(renderMarkdownBlock("<span>\n<!-- hidden -->"), /hidden/)
  assert.doesNotMatch(renderMarkdownBlock("a <!----> <!-- x--y --> b"), /!--|x--y/)
  assert.doesNotMatch(renderMarkdownBlock("\\(a\n\n<!-- hidden -->\n\nb\\)"), /hidden/)
  assert.match(renderMarkdownBlock("$$\n<!-- math -->\n$$"), /katex-display/)
})

test("multiline comments preserve surrounding list content", () => {
  const html = renderMarkdownBlock("- <!-- draft\n  hidden --> visible\n- next")
  assert.match(html, /<li>visible<\/li>\s*<li>next<\/li>/)
  assert.doesNotMatch(html, /hidden/)
})

test("standalone comments leave list and reveal adjacency intact", () => {
  assert.equal(renderMarkdownBlock("<!-- a -->    <!-- b -->    visible"), "<p>visible</p>\n")
  assert.equal(
    renderMarkdownBlock("- a\n  <!-- hidden\n  -->\n- b"),
    "<ul>\n<li>a</li>\n<li>b</li>\n</ul>\n"
  )
  const preview = renderPreviewCore({ source: ":::step\n<!-- draft -->\nReveal me" })
  assert.deepEqual(preview.warnings, [])
  assert.equal(preview.editor_map.slides[0]?.reveal_event_count, 1)
  assert.doesNotMatch(renderMarkdownBlock("> $$\n> <!-- math -->\n> $$"), /&lt;!-- math --&gt;/)
  assert.doesNotMatch(renderMarkdownBlock("> $$\n\n<!-- hidden -->\n\n> $$"), /hidden/)
  assert.doesNotMatch(renderMarkdownBlock("paragraph\n$$\n<!-- math -->\n$$"), /&lt;!-- math --&gt;/)
})

test("inline rules advance parser position in silent link/image label mode", () => {
  const bracketAlt = "![Arch \\[v0\\]](images/a.png)"
  const escapedDollarAlt = "![Price \\$5](images/b.png)"
  const inlineMathAlt = "![Plot $x^2$](images/c.png)"
  const wikiLinkAlt = "![See [[Doc]]](images/d.png)"

  for (const [snippet, expectedRef] of [
    [bracketAlt, "images/a.png"],
    [escapedDollarAlt, "images/b.png"],
    [inlineMathAlt, "images/c.png"],
    [wikiLinkAlt, "images/d.png"],
  ] as const) {
    assert.deepEqual(collectMediaReferences(snippet), [expectedRef])
    const preview = renderPreviewCore({
      source: snippet,
      mediaMap: { [expectedRef]: { src: `/${expectedRef}`, contentType: "image/png" } },
    })
    assert.match(preview.html, /<img\b/)
  }

  const linkWithWiki = "[Open [[Doc]]](https://example.com)"
  const linkPreview = renderPreviewCore({ source: linkWithWiki })
  assert.match(linkPreview.html, /href="https:\/\/example\.com"/)
})
