import assert from "node:assert/strict"
import test from "node:test"

import {
  buildDocumentGraph,
  createDocumentLinkResolver,
  extractDocumentLinkTitles,
  extractDocumentLinkTokens,
  extractFirstMarkdownHeading,
  isLinkableDocumentTitle,
  linkableDocumentTitles,
  parsePortableDocumentLinks,
  rewriteDocumentLinkTitle
} from "../src/document_links.js"

test("document link extraction ignores escaped, inline, fenced, and indented code", () => {
  const source = [
    "[[Visible|label]] `[[Inline]]` \\[[Escaped]]",
    "",
    "```markdown",
    "[[Fenced]]",
    "````",
    "    [[Indented]]",
    "~~~js",
    "[[Tilde fence]]",
    "~~~"
  ].join("\r\n")

  assert.deepEqual(extractDocumentLinkTitles(`${source}\r\n[[[Not a link]]]`), ["Visible|label"])
})

test("document links inside invalid backtick fences stay visible to extraction", () => {
  const source = "```bad`info\n[[Target]]\n```"

  assert.deepEqual(extractDocumentLinkTitles(source), ["Target"])
})

test("document link tokens preserve UTF-16 source ranges and share title validation", () => {
  const source = "😀 [[Target]] [[Bad\rTitle]] [[[Triple]]]"
  const tokens = extractDocumentLinkTokens(source)
  assert.deepEqual(tokens.map(({ title }) => title), ["Target"])
  const token = tokens[0]
  assert.ok(token)
  assert.equal(token.start, source.indexOf("[[Target]]"))
  assert.equal(token.end, source.indexOf("[[Target]]") + "[[Target]]".length)
  assert.equal(isLinkableDocumentTitle("Readable title"), true)
  assert.equal(isLinkableDocumentTitle("Title with ]"), false)
  assert.deepEqual(linkableDocumentTitles(["Readable title", "", "Title with `code`"]), ["Readable title"])
})

test("document link title rewrites preserve only comments recognized by shared projection", () => {
  assert.equal(
    rewriteDocumentLinkTitle("[[Ta<!-- draft -->rget]] [[Target \\<!-- literal -->]]", "Target", "Renamed"),
    "[[<!-- draft -->Renamed]] [[Target \\<!-- literal -->]]"
  )
  assert.equal(
    rewriteDocumentLinkTitle("[<!-- note -->[Target]]", "Target", "Renamed"),
    "[[<!-- note -->Renamed]]"
  )

  const escapedSuffix = rewriteDocumentLinkTitle("[[Old<!-- keep -->]]", "Old", "New\\")
  assert.equal(escapedSuffix, "[[<!-- keep -->New\\]]")
  assert.deepEqual(extractDocumentLinkTitles(escapedSuffix), ["New\\"])

  const escaped = "[[Target \\<!-- literal -->]]"
  const escapedTitle = extractDocumentLinkTokens(escaped)[0]?.title
  assert.equal(escapedTitle, "Target \\<!-- literal -->")
  assert.equal(rewriteDocumentLinkTitle(escaped, escapedTitle ?? "", "Renamed"), "[[Renamed]]")
})

test("renamed document titles with comment syntax remain resolvable", () => {
  const title = "New <!-- literal --> title"
  const rewritten = rewriteDocumentLinkTitle("[[Old]]", "Old", title)

  assert.equal(rewritten, "[[New <![elef-comment-open]!--v2 literal <![elef-comment-close]!--v2 title]]")
  assert.deepEqual(extractDocumentLinkTitles(rewritten), [title])
  assert.equal(isLinkableDocumentTitle(title), true)
  assert.equal(createDocumentLinkResolver([{ id: "target", title }])(title)?.id, "target")
})

test("document link encoding round trips a literal backslash after an angle bracket", () => {
  const title = String.raw`New <\!-- literal --> title`
  const rewritten = rewriteDocumentLinkTitle("[[Old]]", "Old", title)

  assert.equal(rewritten, `[[${title}]]`)
  assert.deepEqual(extractDocumentLinkTitles(rewritten), [title])
})

test("document links preserve the legacy literal single backslash after an angle bracket", () => {
  const source = String.raw`[[Doc <\!-- literal -->]]`

  assert.deepEqual(extractDocumentLinkTitles(source), [String.raw`Doc <\!-- literal -->`])
})

test("document links preserve literal HTML entities and round trip escaped ampersands", () => {
  assert.deepEqual(extractDocumentLinkTitles("[[A &lt;!-- B]]"), ["A &lt;!-- B"])
  assert.deepEqual(extractDocumentLinkTitles("[[Rock &amp; Roll]]"), ["Rock &amp; Roll"])

  const marker = "<![elef-comment-open!--"
  const encodedOpenMarker = "<![elef-comment-open]!--v2"
  const encodedCloseMarker = "<![elef-comment-close]!--v2"
  const title = `A &lt;!-- B &amp; C ${marker} <!-- note -->`
  const rewritten = rewriteDocumentLinkTitle("[[Old]]", "Old", title)
  assert.equal(rewritten, `[[A &lt;!-- B &amp; C ${marker} ${encodedOpenMarker} note ${encodedCloseMarker}]]`)
  assert.deepEqual(extractDocumentLinkTitles(rewritten), [title])
})

test("literal comment escape markers are not decoded as encoded comment delimiters", () => {
  const marker = "<![elef-comment-open!--"
  const closeMarker = "<![elef-comment-close!--"
  const unmatchedMarker = "<![elef-comment-unmatched-open!--"
  const reservedMarker = "<![elef-comment-unmatched-open]!--v2"

  assert.deepEqual(extractDocumentLinkTitles(`[[A ${marker} B]]`), [`A ${marker} B`])
  assert.deepEqual(extractDocumentLinkTitles(`[[A ${marker} B -->]]`), [`A ${marker} B -->`])
  assert.deepEqual(extractDocumentLinkTitles(`[[A ${closeMarker}]]`), [`A ${closeMarker}`])
  assert.deepEqual(extractDocumentLinkTitles(`[[A ${unmatchedMarker} B]]`), [`A ${unmatchedMarker} B`])
  assert.deepEqual(extractDocumentLinkTitles(`[[A ${marker} B ${closeMarker}]]`), [`A ${marker} B ${closeMarker}`])
  assert.equal(isLinkableDocumentTitle(reservedMarker), false)

  const legacyMarkerTitle = `A ${marker} B ${closeMarker}`
  const rewritten = rewriteDocumentLinkTitle("[[Old]]", "Old", legacyMarkerTitle)
  assert.deepEqual(extractDocumentLinkTitles(rewritten), [legacyMarkerTitle])
})

test("an unmatched comment opener in a renamed link cannot consume a later note", () => {
  const source = rewriteDocumentLinkTitle("[[Old]]\n<!-- note -->", "Old", "A <!--")

  assert.equal(extractDocumentLinkTitles(source)[0], "A <!--")
  assert.match(source, /<!-- note -->/)
})

test("renaming to many unmatched comment openers stays linear and preserves the title", () => {
  const title = "<!-- draft".repeat(20_000)
  const source = rewriteDocumentLinkTitle("[[Old]]", "Old", title)

  assert.deepEqual(extractDocumentLinkTitles(source), [title])
})

test("many literal link escape markers decode in a linear scan", () => {
  const marker = "<![elef-comment-open!--"
  const title = `${marker}x`.repeat(32_000)

  assert.deepEqual(extractDocumentLinkTitles(`[[${title}]]`), [title])
})

test("web and desktop graph inputs use one resolver for titles, aliases, and stable keys", () => {
  const graph = buildDocumentGraph([
    {
      id: "source",
      title: "Source",
      source: "[[Alias]] [[document:target-key|by key]] [[Target title]] [[id:target-id]] [[Missing]]"
    },
    {
      id: "target-id",
      title: "Target title",
      documentKey: "target-key",
      aliases: ["Alias"],
      source: ""
    },
    { id: "orphan", title: "Orphan", source: "" }
  ])

  assert.deepEqual(graph.nodes.map(({ id, title }) => ({ id, title })), [
    { id: "source", title: "Source" },
    { id: "target-id", title: "Target title" },
    { id: "orphan", title: "Orphan" }
  ])
  assert.deepEqual(graph.edges, [{ source: "source", target: "target-id" }])
  assert.equal(graph.nodes[1]?.documentKey, "target-key")
  assert.deepEqual(graph.nodes[1]?.aliases, ["Alias"])
})

test("graph uses materialized outgoing links when hosts omit large Markdown sources", () => {
  const graph = buildDocumentGraph([
    {
      id: "source",
      title: "Source",
      source: "[[Ignored source link]]",
      outgoingLinks: ["document:target-key", "document:target-key"]
    },
    { id: "target", title: "Target", documentKey: "target-key", source: "" },
    { id: "ignored", title: "Ignored source link", source: "" }
  ])

  assert.deepEqual(graph.edges, [{ source: "source", target: "target" }])
})

test("graph labels come from shared Markdown heading rules with folder-name fallback", () => {
  const source = "\uFEFF---\r\ntheme: dark\r\n---\r\n\r\n```md\r\n# Fenced heading\r\n```\r\n\t# Actual title ##\r\n    # Indented code"
  assert.equal(extractFirstMarkdownHeading(source), "Actual title")
  assert.equal(extractFirstMarkdownHeading("    # Code block heading\n## Not a title"), null)
  assert.equal(extractFirstMarkdownHeading("---\ntheme: dark\n---\n# Source title"), "Source title")

  const graph = buildDocumentGraph([
    { id: "portable-id", name: "Folder name", source },
    { id: "fallback-id", name: "Fallback folder", source: "## Section" }
  ])
  assert.deepEqual(graph.nodes.map(({ title }) => title), ["Actual title", "Fallback folder"])
})

test("heading extraction skips a heading that contains only a source comment", () => {
  assert.equal(extractFirstMarkdownHeading("# <!-- note -->\n# Public"), "Public")
  assert.equal(extractFirstMarkdownHeading("# ###\n# Public"), "Public")
  assert.equal(extractFirstMarkdownHeading("# Build#"), "Build#")
})

test("Rails graph titles remain authoritative when the record title differs from its source heading", () => {
  const graph = buildDocumentGraph([
    { id: "record-id", title: "Graph orphan with a long mobile document label", source: "# Orphan" }
  ])
  assert.equal(graph.nodes[0]?.title, "Graph orphan with a long mobile document label")
})

test("aliases resolve before titles consistently and graph nodes retain stable positions", () => {
  const graph = buildDocumentGraph([
    { id: "source", title: "Source", source: "[[Shared]]" },
    { id: "alias-owner", title: "Alias owner", aliases: ["Shared"], source: "" },
    { id: "title-owner", title: "Shared", source: "" }
  ])

  assert.deepEqual(graph.edges, [{ source: "source", target: "alias-owner" }])
  assert.deepEqual(graph.nodes.map(({ x, y }) => [x, y]), [[120, 100], [340, 100], [560, 100]])
})

test("portable Markdown front matter resolves stable keys and aliases in the shared graph", () => {
  const targetSource = `---\nelef_document_key: "portable-key"\nelef_aliases: ["Old title", "Earlier name"]\n---\n# Current title`
  assert.deepEqual(parsePortableDocumentLinks(targetSource), {
    documentKey: "portable-key",
    aliases: ["Old title", "Earlier name"]
  })
  assert.equal(createDocumentLinkResolver([{ id: "manifest-uuid", title: "Current title", source: targetSource }])("Earlier name")?.id,
    "manifest-uuid")
  const graph = buildDocumentGraph([
    { id: "source", title: "Source", source: "[[document:portable-key|by key]] [[Earlier name|by alias]]" },
    { id: "manifest-uuid", name: "Target folder", source: targetSource }
  ])

  assert.equal(graph.nodes[1]?.documentKey, "portable-key")
  assert.deepEqual(graph.nodes[1]?.aliases, ["Old title", "Earlier name"])
  assert.deepEqual(graph.edges, [{ source: "source", target: "manifest-uuid" }])
})

test("explicit document links can encode literal comment openers in portable keys", () => {
  const source = "[[document:a<![elef-comment-open]!--v2literal<![elef-comment-close]!--v2b]]"
  assert.equal(extractDocumentLinkTokens(source)[0]?.title, "document:a<!--literal-->b")
  const graph = buildDocumentGraph([
    { id: "target", title: "Target", source: `---\nelef_document_key: "a<!--literal-->b"\n---\n# Target` },
    { id: "source", title: "Source", source }
  ])
  assert.deepEqual(graph.edges, [{ source: "source", target: "target" }])
})

test("document link titles preserve text resembling the former comment escape marker", () => {
  const marker = "<![elef-comment-open]!--"
  assert.deepEqual(extractDocumentLinkTokens(`[[${marker}]]`), [])
})

test("duplicate portable keys and aliases stay unresolved instead of selecting the last document", () => {
  const source = (key: string): string => `---\nelef_document_key: ${JSON.stringify(key)}\nelef_aliases: ["Shared previous title"]\n---\n`
  const resolve = createDocumentLinkResolver([
    { id: "first", title: "First", source: source("shared-key") },
    { id: "second", title: "Second", source: source("shared-key") }
  ])

  assert.equal(resolve("document:shared-key"), null)
  assert.equal(resolve("Shared previous title"), null)
  assert.equal(resolve("id:first")?.id, "first")
  assert.equal(resolve("id:second")?.id, "second")
  assert.deepEqual(buildDocumentGraph([
    { id: "source", title: "Source", source: "[[document:shared-key]] [[Shared previous title]]" },
    { id: "first", title: "First", source: source("shared-key") },
    { id: "second", title: "Second", source: source("shared-key") }
  ]).edges, [])
})

test("duplicate plain titles resolve to the last document instead of staying unresolved", () => {
  const graph = buildDocumentGraph([
    { id: "source", title: "Source", source: "[[Repeated]]" },
    { id: "first", title: "Repeated", source: "" },
    { id: "second", title: "Repeated", source: "" }
  ])

  assert.deepEqual(graph.edges, [{ source: "source", target: "second" }])
})

test("self links produce a self edge instead of being dropped", () => {
  const graph = buildDocumentGraph([
    { id: "solo", title: "Solo", source: "[[Solo]]" }
  ])

  assert.deepEqual(graph.edges, [{ source: "solo", target: "solo" }])
})

test("explicit id and document key forms escape ambiguous aliases at graph level", () => {
  const source = `---\nelef_aliases: ["Shared"]\n---\n`
  const graph = buildDocumentGraph([
    { id: "source", title: "Source", source: "[[Shared]] [[id:second]] [[document:second]]" },
    { id: "first", title: "First", source },
    { id: "second", title: "Second", source }
  ])

  assert.deepEqual(graph.edges, [{ source: "source", target: "second" }])
})

test("malformed portable Markdown metadata safely falls back to the work identity", () => {
  assert.deepEqual(parsePortableDocumentLinks("---\nelef_document_key: [bad\nelef_aliases: nope\n---\n# Notes"), {
    documentKey: null,
    aliases: []
  })
  const graph = buildDocumentGraph([{ id: "manifest-uuid", name: "Notes", source: "---\nelef_document_key: [bad\n---\n# Notes" }])
  assert.equal(graph.nodes[0]?.documentKey, "manifest-uuid")
})

test("commented headings and links do not supply Work metadata", () => {
  const source = "<!--\r\n# Hidden\r\n[[Secret]]\r\n-->\r\n# Visible <!-- note -->\r\n\r\n<!-- draft --> [[Public]]"
  assert.equal(extractFirstMarkdownHeading(source), "Visible")
  assert.deepEqual(extractDocumentLinkTokens(source), [{
    title: "Public",
    start: source.indexOf("[[Public]]"),
    end: source.length
  }])
})
