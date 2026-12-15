/// <reference path="./types/markdown-it.d.ts" />
/// <reference path="./types/highlightjs-common.d.ts" />
import MarkdownIt, { type MarkdownItInstance } from "markdown-it"
import hljs from "highlight.js/lib/common"
import katex from "katex"
import {
  createDocumentLinkResolver,
  isLinkableDocumentTitle,
  mathSourceAt,
  omitMarkdownComments,
  parseDocumentLinkAt,
  parsePythonFenceInfo,
  projectMarkdownComments,
  slidePositionClasses,
  slidePositionLayout,
  sourceIsEscaped
} from "@elef/work-model"
import { analyzeArtList, ART_DIAGNOSTICS } from "./art_source.js"
import { buildEditorStructure } from "./document_map.js"
import type {
  EditorMap,
  EditorStyle,
  LinkableDocument,
  MapArtDiagnostic,
  MapBlock,
  MapDirective,
  MapRegion,
  MarginSettings,
  ParsedBlock,
  EditorStructure,
  ResolvedDocument,
  SourcePosition,
  SourceRange
} from "@elef/work-model"

export interface MediaMapEntry {
  readonly src?: unknown
  readonly contentType?: unknown
}

export type MediaMap = Readonly<Record<string, MediaMapEntry>>

export type DocumentLinkResolver = (target: string) => ResolvedDocument | null

export interface RendererChrome {
  imageAttributes(): string
  mathAttributes(input: { source: string; open: string; close: string }): string
  mediaFigure(input: { rendered: string; alt: string }): string
  documentBlockAttributes(input: {
    valid: boolean
    mapped: MapBlock | null | undefined
    region: MapRegion | null | undefined
    positionClass: string
  }): string
  documentBlockShell(input: { attributes: string; rendered: string; positionControl: string }): string
  emptyDocumentBlock(input: { mapped: MapBlock }): string
  positionControl(input: { block: MapBlock }): string
  documentRoot(input: { style: EditorStyle; inner: string }): string
  presentationBlockAttributes(input: {
    valid: boolean
    mapped: MapBlock | null | undefined
    region: MapRegion | null | undefined
    label: string
  }): string
  presentationBlockControls(input: {
    slideIndex: number
    blockIndex: number
    blockCount: number
    position: SourcePosition | null
  }): string
  emptyPresentationBlock(input: { mapped: MapBlock }): string
  slideBlock(input: { className: string; attributes: string; content: string; controls: string; revealEvent?: number | undefined }): string
  emptySlide(input: { index: number }): string
  slideToolbar(input: { index: number; slideCount: number }): string
  slideFrame(input: {
    index: number
    layout: string
    toolbar: string
    topMargin: string
    content: string
    bottomMargin: string
    artHost?: boolean
    revealEventCount?: number
  }): string
  presentationRoot(input: { style: EditorStyle; inner: string; artController?: boolean }): string
}

export interface MarkdownBlockOptions {
  readonly artHorizontal?: boolean
  readonly mediaBaseUrl?: string
  readonly mediaMap?: MediaMap
  readonly allowRemoteMedia?: boolean
  readonly documentNodes?: readonly unknown[]
  readonly resolveDocumentLink?: DocumentLinkResolver
  readonly chrome?: RendererChrome
  readonly isCommentSplicedPythonFenceLine?: (line: number) => boolean
  readonly staticPythonFenceLines?: readonly number[]
}

export interface PreviewStyleOverrides {
  readonly theme?: string
  readonly typography?: string
}

export interface RenderPreviewInput {
  readonly source?: string
  readonly kind?: string
  readonly title?: string
  readonly workId?: string
  readonly mediaBaseUrl?: string
  readonly documentNodes?: readonly unknown[]
  readonly mediaMap?: MediaMap
  readonly allowRemoteMedia?: boolean
  readonly style?: PreviewStyleOverrides
  readonly marginSettings?: Partial<MarginSettings>
  readonly firstSlideOnly?: boolean
}

const MAX_RENDER_BYTES = 50 * 1024 * 1024

export interface RenderPreviewOutput {
  readonly html: string
  readonly warnings: string[]
  readonly editor_map: EditorMap
  readonly style: EditorStyle
}

export interface RenderPreviewOptions {
  readonly chrome?: RendererChrome
  readonly structure?: EditorStructure
}

// Client-flavored aliases (packages/client re-exports these names for card
// previews, which touch only html + style). Shapes mirror the seam the client
// declared while this package was untyped JS, so either resolution outcome
// compiles identically.
export interface ClientPreviewStyle {
  readonly theme: string
  readonly typography: string
}

export interface ClientPreviewOutput {
  readonly html: string
  readonly style: ClientPreviewStyle
}

export interface ClientPreviewInput {
  readonly source?: string
  readonly kind?: string
  readonly title?: string
  readonly workId?: string
  readonly mediaBaseUrl?: string
  readonly documentNodes?: readonly unknown[]
  readonly allowRemoteMedia?: boolean
}

interface RenderEnv {
  artDescriptions?: boolean
  readonly artHorizontal?: boolean
  mediaBaseUrl: string
  mediaMap: MediaMap
  allowRemoteMedia: boolean
  documentNodes: readonly unknown[]
  resolveDocumentLink: DocumentLinkResolver
  chrome: RendererChrome
  isCommentSplicedPythonFenceLine?: (line: number) => boolean
}

interface ProjectedSourceContext {
  projection: ReturnType<typeof projectMarkdownComments>
  lines: string[]
  lineStarts: number[]
}

const projectedSourceContextCache = new WeakMap<object, ProjectedSourceContext>()

interface ResolvedAsset {
  readonly src: string
  readonly contentType?: unknown
}

// One map slide joined with its parsed metadata, as renderPreviewCore builds
// it: map blocks stay in `blocks`, parsed blocks move to `parsed_blocks`.
interface RenderSlide {
  id: string
  index: number
  layout: string
  range: SourceRange
  source_range: SourceRange
  delimiter_range: SourceRange | null
  blocks: MapBlock[]
  directives: MapDirective[]
  art_diagnostics?: MapArtDiagnostic[]
  editable_regions: MapRegion[]
  title: string | null
  regions: ParsedBlock[][]
  section: string | null
  subsection: string | null
  footnote: string | null
  warnings: string[]
  reveal_event_count: number
  parsed_blocks: ParsedBlock[]
}

// Every markdown-it parse/render call below passes a complete RenderEnv, so
// rule callbacks narrow the untyped `env` back to it here.
function asRenderEnv(env: unknown): RenderEnv {
  return env as RenderEnv
}

const SAFE_LINK = /^(?:https?:|mailto:|tel:|#|\/|\.\.?\/|[^:]*$)/i

let markdown: MarkdownItInstance
markdown = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: false,
  typographer: false,
  highlight(code, language) {
    if (language?.trim().toLowerCase() === "mermaid") {
      return `<pre class="mermaid">${markdown.utils.escapeHtml(code)}</pre>`
    }
    if (language && hljs.getLanguage(language)) {
      try {
        const highlighted = hljs.highlight(code, { language, ignoreIllegals: true }).value
        return `<pre><code class="highlight ${escapeAttribute(language)}">${highlighted}</code></pre>`
      } catch (_error) {
        // A lexer error should degrade to escaped code, not stop editing.
      }
    }
    return ""
  },
  validateLink(url) {
    const trimmed = url.trim()
    return /^(?:https?:|mailto:|tel:|elef-asset:)/i.test(trimmed) || (SAFE_LINK.test(trimmed) && !/^[a-z][a-z0-9+.-]*:/i.test(trimmed))
  }
})

// Trailing whitespace is inert in Elef: spaces or tabs at a line end must
// not force a visible break. This replaces markdown-it's `newline` rule
// with an identical copy that never emits a hard break; the trailing space
// run is still consumed so no invisible text leaks into output. Backslash
// hard breaks come from the separate `escape` rule and keep working.
markdown.inline.ruler.at("newline", (state, silent) => {
  let pos = state.pos
  if (state.src.charCodeAt(pos) !== 10) return false
  const max = state.posMax
  if (!silent) {
    const pending = state.pending
    let end = pending.length
    while (end > 0 && (pending.charCodeAt(end - 1) === 32 || pending.charCodeAt(end - 1) === 9)) end -= 1
    state.pending = pending.slice(0, end)
    state.push("softbreak", "br", 0)
  } else {
    state.push("softbreak", "br", 0)
  }
  pos += 1
  while (pos < max && (state.src.charCodeAt(pos) === 32 || state.src.charCodeAt(pos) === 9)) pos += 1
  state.pos = pos
  return true
})

markdown.block.ruler.before("fence", "elef_display_math", (state, startLine, endLine, silent) => {
  const opener = state.getLines(startLine, startLine + 1, state.blkIndent, false).trim()
  const openDelimiter = opener === "$$" ? "$$" : opener === "\\[" ? "\\[" : null
  if (!openDelimiter) return false
  const closeDelimiter = openDelimiter === "$$" ? "$$" : "\\]"
  for (let line = startLine + 1; line < endLine; line += 1) {
    const closer = state.getLines(line, line + 1, state.blkIndent, false).trim()
    if (closer !== closeDelimiter) continue
    if (silent) return true
    const env = asRenderEnv(state.env)
    const expression = state.getLines(startLine + 1, line, state.blkIndent, false)
    const token = state.push("html_block", "", 0)
    token.map = [startLine, line + 1]
    const startMark = state.eMarks[startLine]
    const endMark = state.bMarks[line]
    const sourceContent = startMark === undefined || endMark === undefined ? "" : state.src.slice(startMark, endMark)
    token.content = `<p>${renderMath(expression.trim(), true, openDelimiter, closeDelimiter, env.chrome, sourceContent)}</p>\n`
    state.line = line + 1
    return true
  }
  return false
})

markdown.inline.ruler.before("escape", "elef_bracket_math", (state, silent) => {
  const source = state.src
  const start = state.pos
  if (source[start] === "\\" && source[start + 1] === "$" && !sourceIsEscaped(source, start)) {
    if (!silent) {
      const token = state.push("text", "", 0)
      token.content = "\\$"
    }
    state.pos += 2
    return true
  }
  if (source[start] !== "\\") return false
  const math = mathSourceAt(source, start)
  if (!math) return false
  if (silent) {
    state.pos = math.end
    return true
  }
  const env = asRenderEnv(state.env)
  const token = state.push("html_inline", "", 0)
  token.content = renderMath(math.interior, math.display, math.open, math.close, env.chrome)
  state.pos = math.end
  return true
})

markdown.inline.ruler.after("backticks", "elef_math", (state, silent) => {
  const source = state.src
  const start = state.pos
  if (source[start] !== "$") return false
  const math = mathSourceAt(source, start)
  if (!math) return false
  if (silent) {
    state.pos = math.end
    return true
  }
  const env = asRenderEnv(state.env)
  const token = state.push("html_inline", "", 0)
  token.content = renderMath(math.interior, math.display, math.open, math.close, env.chrome)
  state.pos = math.end
  return true
})

markdown.inline.ruler.after("backticks", "elef_wiki_link", (state, silent) => {
  const start = state.pos
  const token = parseDocumentLinkAt(state.src, start)
  if (!token) return false
  const close = token.end - 2
  const raw = token.title.trim()
  const [targetText, displayText] = raw.split("|", 2)
  const target = (targetText || "").trim()
  if (!target || target.length > 200 || /[\u0000-\u001f]/.test(target) || !isLinkableDocumentTitle(target)) return false
  if (silent) {
    state.pos = close + 2
    return true
  }

  // collectMediaReferences parses with an empty env: link resolution is
  // optional there and every target stays unresolved, as in the retired JS.
  const resolveDocumentLink = (state.env as Partial<RenderEnv> | undefined)?.resolveDocumentLink
  const node = resolveDocumentLink?.(target) ?? null
  const nodeTitle = typeof node?.title === "string" ? node.title : ""
  const label = (displayText || nodeTitle || target).trim()
  if (!node) {
    const unresolved = state.push("html_inline", "", 0)
    unresolved.content = `<span class="document-link unresolved" aria-label="Unresolved document link">${escapeHtml(`[[${(displayText || target).trim()}]]`)}</span>`
    state.pos = close + 2
    return true
  }
  const href = String(node.href || `#work/${encodeURIComponent(String(node.id))}`)
  const open = state.push("link_open", "a", 1)
  open.attrSet("href", href)
  open.attrSet("class", "document-link")
  if (typeof node.title === "string" && node.title) open.attrSet("data-document-link-title", node.title)
  if (typeof node.title === "string" && node.title) open.attrSet("aria-label", `Open document preview: ${node.title}`)
  const text = state.push("text", "", 0)
  text.content = label
  state.push("link_close", "a", -1)
  state.pos = close + 2
  return true
})

markdown.core.ruler.after("inline", "elef_strip_unsafe_link_text", (state) => {
  for (const token of state.tokens) {
    if (token.type !== "inline") continue
    for (const child of token.children || []) {
      if (child.type === "text") child.content = stripUnsafeMarkdownLinks(child.content)
    }
  }
})

// Work on parsed text, before markdown-it merges escaped punctuation into it.
// Only the opening paragraph of a root item can introduce a description.
markdown.core.ruler.after("inline", "elef_art_descriptions", (state) => {
  if (!(state.env as RenderEnv | undefined)?.artDescriptions) return
  for (const [index, token] of state.tokens.entries()) {
    // Give mixed inline labels a single layout box above nested details.
    // Horizontal milestones also need a block after their native marker.
    if (token.type === "paragraph_open" && token.level === 2) {
      const next = state.tokens[index + 3]?.type
      const close = state.tokens[index + 2]
      if (close?.type === "paragraph_close" &&
          (asRenderEnv(state.env).artHorizontal || next === "bullet_list_open" || next === "ordered_list_open")) {
        token.hidden = close.hidden = false
      }
    }
    if (token.type !== "inline" || token.level !== 3 || state.tokens[index - 2]?.type !== "list_item_open") continue
    const children = token.children ?? []
    for (const [i, child] of children.entries()) {
      if (child.type === "softbreak" || child.type === "hardbreak") break
      if (child.type !== "text" || child.level !== 0) continue
      const match = /[ \t]-[ \t]/.exec(child.content)
      if (!match) continue
      const lead = child.content.slice(0, match.index)
      const rest = child.content.slice(match.index + match[0].length)
      if ((!lead && !i) || (!rest && i === children.length - 1)) break
      const label = new state.Token("span_open", "span", 1)
      label.attrSet("class", "elef-art-label")
      const description = new state.Token("span_open", "span", 1)
      description.attrSet("class", "elef-art-description")
      const body = new state.Token("text", "", 0)
      body.content = rest
      child.content = lead
      const space = new state.Token("text", "", 0)
      space.content = " "
      children.splice(i + 1, 0, new state.Token("span_close", "span", -1), space, description, body)
      children.unshift(label)
      children.push(new state.Token("span_close", "span", -1))
      break
    }
  }
})

markdown.renderer.rules.image = (tokens, index, _options, env) => {
  const token = tokens[index]
  if (!token) return ""
  const renderEnv = asRenderEnv(env)
  const source = token.attrGet("src") || ""
  const title = token.attrGet("title") || ""
  const fit = /^fit:(contain|cover)$/.exec(title)?.[1] || "contain"
  const alt = token.content || ""
  const resolved = resolveAssetSource(source, renderEnv)
  if (!resolved) return ""
  if (resolved.contentType === "video/mp4") {
    return `<video class="presentation-media presentation-media-${fit}" src="${escapeAttribute(resolved.src)}" controls playsinline preload="metadata" aria-label="${escapeAttribute(alt)}"></video>`
  }
  const titleAttribute = title && !/^fit:/.test(title) ? ` title="${escapeAttribute(title)}"` : ""
  const chrome = renderEnv.chrome
  return `<img class="presentation-media presentation-media-${fit}" src="${escapeAttribute(resolved.src)}" alt="${escapeAttribute(alt)}"${titleAttribute}${chrome.imageAttributes()}>`
}

markdown.renderer.rules.s_open = () => "<del>"
markdown.renderer.rules.s_close = () => "</del>"

const defaultFenceRenderer = markdown.renderer.rules.fence
markdown.renderer.rules.fence = (tokens, index, options, env, self) => {
  const token = tokens[index]
  const parsedPython = token ? parsePythonFenceInfo(token.info ?? "") : { executable: false, showCode: false }
  const renderEnv = asRenderEnv(env)
  const line = token?.map?.[0]
  if (token && parsedPython.executable && !renderEnv.isCommentSplicedPythonFenceLine?.(line ?? -1)) {
    const code = token.content
    const escapedSource = markdown.utils.escapeHtml(code)
    const showCodeClass = parsedPython.showCode ? " elef-python-show-code" : ""
    let codeHtml = ""
    if (parsedPython.showCode) {
      let highlighted = escapedSource
      if (hljs.getLanguage("python")) {
        try {
          highlighted = hljs.highlight(code, { language: "python", ignoreIllegals: true }).value
        } catch (_error) {
          highlighted = escapedSource
        }
      }
      codeHtml = `<pre class="elef-python-code"><code class="highlight python">${highlighted}</code></pre>`
    }
    return `<div class="elef-python-block${showCodeClass}">${codeHtml}<pre class="elef-python-source">${escapedSource}</pre><div class="elef-python-output"></div></div>\n`
  }
  return defaultFenceRenderer ? defaultFenceRenderer(tokens, index, options, env, self) : ""
}

function openingFence(line: string): { marker: string; length: number; info: string; inContainer: boolean; indent: number } | null {
  let remaining = line
  let inContainer = false
  while (true) {
    const quote = /^[ \t]*>[ \t]?/.exec(remaining)
    if (quote) {
      remaining = remaining.slice(quote[0].length)
      inContainer = true
      continue
    }
    const listItem = /^[ \t]*(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/.exec(remaining)
    if (listItem) {
      remaining = remaining.slice(listItem[0].length)
      inContainer = true
      continue
    }
    break
  }
  // This guard only receives lines that Markdown parsed as fences. Allow
  // container continuation indentation here (which can exceed three spaces
  // in nested lists) so the original source line can still be checked.
  const match = /^([ \t]*)(`{3,}|~{3,})([^\r\n]*)$/.exec(remaining)
  if (!match) return null
  return {
    marker: match[2] ?? "",
    length: (match[2] ?? "").length,
    info: match[3] ?? "",
    inContainer,
    indent: line.length - remaining.length + (match[1] ?? "").length
  }
}

function followsCommentOnSourceLine(projection: ReturnType<typeof projectMarkdownComments>, offset: number): boolean {
  return projection.hasCommentEndingOnSourceLineBefore(offset)
}

function projectedSourceContext(projection: ReturnType<typeof projectMarkdownComments>): ProjectedSourceContext {
  const cached = projectedSourceContextCache.get(projection)
  if (cached) return cached
  const lines = projection.text.split(/\r\n|\r|\n/)
  const lineStarts = [0]
  for (let offset = 0; offset < projection.text.length; offset += 1) {
    if (projection.text[offset] === "\r" && projection.text[offset + 1] === "\n") {
      offset += 1
      lineStarts.push(offset + 1)
    } else if (projection.text[offset] === "\n" || projection.text[offset] === "\r") {
      lineStarts.push(offset + 1)
    }
  }
  const context = { projection, lines, lineStarts }
  projectedSourceContextCache.set(projection, context)
  return context
}

function sourceLineIndexAtOffset(lineStarts: number[], offset: number): number {
  let left = 0
  let right = lineStarts.length
  while (left < right) {
    const middle = (left + right) >>> 1
    if (lineStarts[middle]! <= offset) left = middle + 1
    else right = middle
  }
  return Math.max(0, left - 1)
}

function parsedBlockPythonFenceGuard(
  sourceContext: ProjectedSourceContext,
  markdownSource: string,
  sourceRangeStart: number | undefined
): (line: number) => boolean {
  if (sourceRangeStart === undefined) return () => true

  const { projection, lines: sourceLines, lineStarts: sourceLineStarts } = sourceContext
  const projectedStart = projection.projectedOffset(sourceRangeStart)
  const blockLine = sourceLineIndexAtOffset(sourceLineStarts, projectedStart)
  const markdownLines = markdownSource.split(/\r\n|\r|\n/)

  return (line) => {
    const sourceLineIndex = blockLine + line
    const sourceLine = sourceLines[sourceLineIndex]
    const sourceLineStart = sourceLineStarts[sourceLineIndex]
    const markdownLine = markdownLines[line]
    const fence = markdownLine === undefined ? null : openingFence(markdownLine)
    // Keep a parsed fence static if its original source context cannot be mapped.
    if (sourceLine === undefined || sourceLineStart === undefined || !fence) return true

    const fenceOffset = sourceLineStart + fence.indent
    const lineEnd = sourceLineStart + sourceLine.length
    return projection.hasCommentEndingOnSourceLineBefore(fenceOffset) ||
      projection.hasCommentEndingOnSourceLineBefore(lineEnd) ||
      (!fence.inContainer && !projection.hasOnlyWhitespaceBeforeOnSourceLine(fenceOffset))
  }
}

// Lines classified as static after Markdown comments are omitted. Export
// builders that already hold projected block text use this to retain the
// original source context for executable Python fences.
export function staticPythonFenceLinesForBlock(
  source: string,
  markdownSource: string,
  sourceRangeStart?: number,
  existingProjection?: ReturnType<typeof projectMarkdownComments>
): number[] {
  const projection = existingProjection ?? projectMarkdownComments(source)
  const guard = parsedBlockPythonFenceGuard(projectedSourceContext(projection), markdownSource, sourceRangeStart)
  return markdownSource.split(/\r\n|\r|\n/).flatMap((line, index) => {
    const fence = openingFence(line)
    return fence && parsePythonFenceInfo(fence.info).executable && guard(index) ? [index] : []
  })
}

function markdownOptionsForParsedBlock(
  env: RenderEnv,
  sourceContext: ProjectedSourceContext,
  markdownSource: string,
  mapped: MapBlock | undefined
): RenderEnv {
  return {
    ...env,
    isCommentSplicedPythonFenceLine: parsedBlockPythonFenceGuard(sourceContext, markdownSource, mapped?.range.start)
  }
}

export function collectMediaReferences(source = ""): string[] {
  if (typeof source !== "string") throw typedError("invalid_input", "Markdown source must be text.")
  return collectProjectedMediaReferences(omitMarkdownComments(source))
}

export function collectProjectedMediaReferences(source = ""): string[] {
  if (typeof source !== "string") throw typedError("invalid_input", "Markdown source must be text.")
  const references: string[] = []
  for (const token of markdown.parse(source, {})) {
    for (const child of token.children || []) {
      if (child.type === "image") references.push(child.attrGet("src") || "")
    }
  }
  return [...new Set(references.filter(Boolean))]
}

export function renderMarkdownBlock(source = "", options: MarkdownBlockOptions = {}): string {
  if (typeof source !== "string") throw typedError("invalid_input", "Markdown source must be text.")
  if (exceedsUtf8ByteLimit(source, MAX_RENDER_BYTES)) throw typedError("too_large", "This Work is too large to render.")
  const projection = projectMarkdownComments(source)
  return renderProjectedMarkdown(projection.text, options, commentSplicedPythonFenceGuard(projection, options))
}

export function commentSplicedPythonFenceOffsets(
  source: string,
  existingProjection?: ReturnType<typeof projectMarkdownComments>
): number[] {
  const projection = existingProjection ?? projectMarkdownComments(source)
  const context = projectedSourceContext(projection)
  const isStatic = commentSplicedPythonFenceGuard(projection, {})
  const offsets: number[] = []
  for (const [line, text] of context.lines.entries()) {
    const fence = openingFence(text)
    if (!fence || !parsePythonFenceInfo(fence.info).executable || !isStatic(line)) continue
    offsets.push(projection.originalOffset(context.lineStarts[line]! + fence.indent, "after"))
  }
  return offsets
}

function commentSplicedPythonFenceGuard(
  projection: ReturnType<typeof projectMarkdownComments>,
  options: MarkdownBlockOptions
): (line: number) => boolean {
  const explicitlyStaticLines = new Set(options.staticPythonFenceLines ?? [])
  const lines = projection.text.split(/\r\n|\r|\n/)
  const lineOffsets = [0]
  for (let offset = 0; offset < projection.text.length; offset += 1) {
    if (projection.text[offset] === "\r" && projection.text[offset + 1] === "\n") {
      offset += 1
      lineOffsets.push(offset + 1)
    } else if (projection.text[offset] === "\n" || projection.text[offset] === "\r") {
      lineOffsets.push(offset + 1)
    }
  }
  return (line: number): boolean => {
    const fence = openingFence(lines[line] ?? "")
    if (!fence) return true
    const lineStart = lineOffsets[line] ?? 0
    const offset = lineStart + fence.indent
    const lineEnd = lineStart + (lines[line]?.length ?? 0)
    return explicitlyStaticLines.has(line) ||
      options.isCommentSplicedPythonFenceLine?.(line) === true ||
      followsCommentOnSourceLine(projection, offset) ||
      projection.hasCommentEndingOnSourceLineBefore(lineEnd) ||
      (!fence.inContainer && !projection.hasOnlyWhitespaceBeforeOnSourceLine(offset))
  }
}

function renderAlreadyProjectedMarkdownBlock(source: string, options: MarkdownBlockOptions = {}): string {
  const explicitlyStaticLines = new Set(options.staticPythonFenceLines ?? [])
  return renderProjectedMarkdown(source, options, line =>
    explicitlyStaticLines.has(line) || (options.isCommentSplicedPythonFenceLine?.(line) ?? true)
  )
}

export function renderProjectedMarkdownBlock(source: string, options: MarkdownBlockOptions = {}): string {
  if (typeof source !== "string") throw typedError("invalid_input", "Markdown source must be text.")
  if (exceedsUtf8ByteLimit(source, MAX_RENDER_BYTES)) throw typedError("too_large", "This Work is too large to render.")
  return renderAlreadyProjectedMarkdownBlock(source, options)
}

function renderProjectedMarkdown(
  source: string,
  options: MarkdownBlockOptions & { artDescriptions?: boolean },
  isCommentSplicedPythonFenceLine: (line: number) => boolean
): string {
  const documentNodes = options.documentNodes || []
  return markdown.render(source, {
    mediaBaseUrl: options.mediaBaseUrl || "",
    mediaMap: options.mediaMap || {},
    allowRemoteMedia: options.allowRemoteMedia === true,
    documentNodes,
    resolveDocumentLink: options.resolveDocumentLink || createDocumentLinkResolver(documentNodes as readonly LinkableDocument[]),
    chrome: options.chrome ?? bareChrome,
    artDescriptions: options.artDescriptions === true,
    artHorizontal: options.artHorizontal === true,
    isCommentSplicedPythonFenceLine
  })
}

export function renderArtBlock(source: string, env: MarkdownBlockOptions = {}, hostMode = "flowing"): string {
  if (typeof source !== "string") throw typedError("invalid_input", "Markdown source must be text.")
  if (exceedsUtf8ByteLimit(source, MAX_RENDER_BYTES)) throw typedError("too_large", "This Work is too large to render.")
  const projection = projectMarkdownComments(source)
  const projectedOptions: MarkdownBlockOptions = {
    ...env,
    isCommentSplicedPythonFenceLine: commentSplicedPythonFenceGuard(projection, env)
  }
  return renderArtBlockWithRenderer(projection.text, projectedOptions, hostMode, renderAlreadyProjectedMarkdownBlock)
}

export function renderProjectedArtBlock(source: string, env: MarkdownBlockOptions = {}, hostMode = "flowing"): string {
  if (typeof source !== "string") throw typedError("invalid_input", "Markdown source must be text.")
  if (exceedsUtf8ByteLimit(source, MAX_RENDER_BYTES)) throw typedError("too_large", "This Work is too large to render.")
  return renderArtBlockWithRenderer(source, env, hostMode, renderAlreadyProjectedMarkdownBlock)
}

function renderArtBlockWithRenderer(
  source: string,
  env: MarkdownBlockOptions,
  hostMode: string,
  renderContent: (source: string, options: MarkdownBlockOptions) => string
): string {
  const horizontal = env.artHorizontal === true
  const analysis = analyzeArtList(source)
  let status = hostMode === "fixed" ? "pending" : "ready"
  let layout = analysis?.mode === "sequence"
    ? (horizontal && analysis.itemCount > 1 ? "sequence-horizontal" : "sequence-vertical")
    : (horizontal ? "peers-wrap" : "peers-vertical")
  let diagnostic = ""
  if (!analysis) {
    status = "error"
    layout = "plain-list"
    diagnostic = ART_DIAGNOSTICS.INTERNAL_ERROR
  } else if (!analysis.supported) {
    status = "fallback-unsupported"
    layout = "plain-list"
    diagnostic = ART_DIAGNOSTICS.UNSUPPORTED_CONTENT
  }

  const options = { ...env, artDescriptions: analysis?.supported === true }
  let content = renderContent(source, options)
  content = content.replace(/<(ul|ol)(?=\s|>)/, (opening: string, tag: string) => {
    let decorated = /\bclass=/.test(opening)
      ? opening.replace(/\bclass=(['"])(.*?)\1/, (_match: string, quote: string, value: string) => `class=${quote}${value} elef-art-list${quote}`)
      : `<${tag} class="elef-art-list"`
    if (tag === "ul" && !/\brole=/.test(decorated)) {
      const complete = decorated.endsWith(">")
      decorated = `${complete ? decorated.slice(0, -1) : decorated} role="list"${complete ? ">" : ""}`
    }
    return decorated
  })
  const direction = horizontal ? ' data-art-direction="horizontal"' : ""
  const modeAttribute = analysis ? ` data-art-mode="${analysis.mode}"` : ""
  const densityAttribute = analysis ? ` data-art-density="${analysis.density}"` : ""
  const diagnosticAttribute = diagnostic ? ` data-art-diagnostic="${diagnostic}"` : ""
  const settled = status === "pending" ? "false" : "true"
  return `<section class="elef-art" data-elef-art-root data-art-status="${status}" data-art-layout="${layout}" data-art-settled="${settled}"${modeAttribute}${densityAttribute}${direction}${diagnosticAttribute}>${content}</section>`
}

function equivalentMarkdown(left: string, right: string): boolean {
  return String(left).replace(/\r\n?/g, "\n") === String(right).replace(/\r\n?/g, "\n")
}

export function renderPreviewCore({
  source = "",
  kind = "presentation",
  title = "Untitled",
  workId = "",
  mediaBaseUrl = "",
  documentNodes = [],
  mediaMap = {},
  allowRemoteMedia = false,
  style: styleOverrides = {},
  marginSettings: marginOverrides = {},
  firstSlideOnly = false
}: RenderPreviewInput = {}, { chrome = bareChrome, structure: suppliedStructure }: RenderPreviewOptions = {}): RenderPreviewOutput {
  if (typeof source !== "string") throw typedError("invalid_input", "Markdown source must be text.")
  if (exceedsUtf8ByteLimit(source, MAX_RENDER_BYTES)) throw typedError("too_large", "This Work is too large to preview.")
  const mode = kind === "document" ? "document" : "presentation"
  const sourceName = String(title || "Untitled")
  const projection = projectMarkdownComments(source)
  const sourceContext = projectedSourceContext(projection)
  const structure = suppliedStructure?.editorMap.source_length === source.length && suppliedStructure.editorMap.mode === mode
    ? suppliedStructure
    : buildEditorStructure(source, { sourceName, mode }, projection)
  const map = structure.editorMap
  const slides: RenderSlide[] = structure.slides.map(({ map: slideMap, art_diagnostics: structureDiagnostics, ...metadata }) => {
    // Rendered slides carry the map diagnostics (absolute ranges); the
    // structure copy serves the server twin through buildEditorStructure.
    void structureDiagnostics
    return {
      ...slideMap,
      ...metadata,
      parsed_blocks: metadata.blocks,
      blocks: slideMap.blocks,
      editable_regions: slideMap.editable_regions
    }
  })
  const { warnings } = structure
  const style: EditorStyle = {
    ...structure.style,
    ...(styleOverrides.theme ? { theme: styleOverrides.theme } : {}),
    ...(styleOverrides.typography ? { typography: styleOverrides.typography } : {})
  }
  const marginSettings: MarginSettings = { ...structure.marginSettings, ...marginOverrides }
  const env: RenderEnv = {
    mediaBaseUrl,
    mediaMap,
    allowRemoteMedia,
    documentNodes,
    resolveDocumentLink: createDocumentLinkResolver(documentNodes as readonly LinkableDocument[]),
    chrome
  }

  const html = mode === "document"
    ? renderDocument(source, slides[0], style, env, chrome, sourceContext)
    : renderPresentation(source, firstSlideOnly ? slides.slice(0, 1) : slides, style, marginSettings, env, chrome, sourceContext)
  return { html, warnings, editor_map: map, style }
}

function renderDocument(
  source: string,
  slide: RenderSlide | undefined,
  style: EditorStyle,
  env: RenderEnv,
  chrome: RendererChrome,
  sourceContext: ProjectedSourceContext
): string {
  if (!slide) return ""
  const mappedBlocks = slide.blocks.filter(block => !block.empty_placeholder)
  const emptyBlocks = slide.blocks.filter(block => block.empty_placeholder)
  const regions = new Map<string, MapRegion>(slide.editable_regions.map((region): [string, MapRegion] => [region.block_id, region]))
  const blocks: string[] = []
  let emptyIndex = 0
  let mappedIndex = 0
  const appendEmpty = (mapped: MapBlock): void => {
    const region = regions.get(mapped.id)
    if (!region?.editable) return
    blocks.push(chrome.emptyDocumentBlock({ mapped }))
  }
  for (const block of slide.parsed_blocks) {
    const mapped = mappedBlocks[mappedIndex++]
    let empty = emptyBlocks[emptyIndex]
    while (empty && empty.range.start <= (mapped?.range.start ?? Number.POSITIVE_INFINITY)) {
      appendEmpty(empty)
      emptyIndex += 1
      empty = emptyBlocks[emptyIndex]
    }
    const region = mapped ? regions.get(mapped.id) : undefined
    const sourceMatches = mapped !== undefined && equivalentMarkdown(projectMarkdownComments(mapped.markdown).text, block.markdown)
    const valid = mapped !== undefined && region !== undefined && region.editable && sourceMatches && mapped.editable_region_id === region.id && region.block_id === mapped.id
    const positionClass = positionClasses(block.position)
    const attributes = chrome.documentBlockAttributes({ valid, mapped, region, positionClass })
    const structured = mapped !== undefined && valid && !mapped.art && ["list", "quote"].includes(mapped.kind)
      ? editableStructuredSource(block.markdown, mapped.kind)
      : { source: block.markdown, caretToken: null }
    const blockEnv = markdownOptionsForParsedBlock(env, sourceContext, block.markdown, mapped)
    let rendered = region?.empty_heading
      ? "<h1><br></h1>"
      : mapped?.art
        ? renderProjectedArtBlock(block.markdown, { ...blockEnv, artHorizontal: !!mapped.art.horizontal }, "flowing")
        : renderAlreadyProjectedMarkdownBlock(structured.source, blockEnv)
    if (mapped !== undefined && valid && structured.caretToken) {
      rendered = emptyStructuredLine(rendered, structured.caretToken, mapped.kind)
    }
    if (valid && mapped !== undefined && mapped.kind === "image") {
      const alt = /^\s*!\[([^\]]*)\]/.exec(block.markdown)?.[1] || ""
      rendered = chrome.mediaFigure({ rendered, alt })
    }
    const positionControl = mapped ? chrome.positionControl({ block: mapped }) : ""
    blocks.push(chrome.documentBlockShell({ attributes, rendered, positionControl }))
  }
  let tail = emptyBlocks[emptyIndex]
  while (tail) {
    appendEmpty(tail)
    emptyIndex += 1
    tail = emptyBlocks[emptyIndex]
  }
  return chrome.documentRoot({ style, inner: blocks.join("") })
}

function editableStructuredSource(markdown: string, kind: string): { source: string; caretToken: string | null } {
  const lines = markdown.split("\n")
  const lastLine = lines.at(-1) || ""
  const marker = kind === "list"
    ? /^[ \t]*(?:[-*+]|\d+[.)])[ \t]*$/.exec(lastLine)?.[0]
    : /^[ \t]*>[ \t]*$/.exec(lastLine)?.[0]
  if (!marker) return { source: markdown, caretToken: null }

  let caretToken = "ELEFCARETPLACEHOLDER"
  while (markdown.includes(caretToken)) caretToken += "_"
  const separator = /[ \t]$/.test(marker) ? "" : " "
  const formattedMarker = `${marker}${separator}`
  if (kind === "quote" && lines.length > 1) lines.splice(-1, 0, formattedMarker.trimEnd())
  lines[lines.length - 1] = `${formattedMarker}${caretToken}`
  return { source: lines.join("\n"), caretToken }
}

function emptyStructuredLine(rendered: string, caretToken: string, kind: string): string {
  const tokenIndex = rendered.lastIndexOf(caretToken)
  if (tokenIndex < 0) return rendered

  const listStart = kind === "list" ? rendered.lastIndexOf("<li", tokenIndex) : -1
  const quoteStart = kind === "quote"
    ? Math.max(rendered.lastIndexOf("<p", tokenIndex), rendered.lastIndexOf("<div", tokenIndex))
    : -1
  const startTag = kind === "list" ? listStart : quoteStart
  const tagEnd = rendered.indexOf(">", startTag)
  if (startTag < 0 || tagEnd < 0) return rendered.replace(caretToken, "<br>")

  const tagName = kind === "list" ? "li" : rendered.startsWith("<p", startTag) ? "p" : "div"
  const endTag = rendered.indexOf(`</${tagName}>`, tokenIndex)
  if (endTag < 0) return rendered.replace(caretToken, "<br>")

  return `${rendered.slice(0, tagEnd + 1)}<br>${rendered.slice(endTag)}`
}

function renderPresentation(
  source: string,
  slides: RenderSlide[],
  style: EditorStyle,
  margin: MarginSettings,
  env: RenderEnv,
  chrome: RendererChrome,
  sourceContext: ProjectedSourceContext
): string {
  const frames = slides.map((slide, index) => {
    // Positional pairing runs against non-empty blocks only; empty
    // placeholders interleave by source position (mirroring documents)
    // so they never shift parsed alignment.
    const mappedBlocks = slide.blocks.filter(block => !block.empty_placeholder)
    const emptyBlocks = slide.blocks.filter(block => block.empty_placeholder)
    const mappedIndexes = new Map(slide.blocks.map((block, blockIndex) => [block.id, blockIndex]))
    const regions = new Map<string, MapRegion>(slide.editable_regions.map((region): [string, MapRegion] => [region.block_id, region]))
    const blocks = slide.parsed_blocks
    const parsedIndexes = new Map(blocks.map((block, blockIndex) => [block, blockIndex]))
    let emptyIndex = 0
    const flushEmptyBefore = (boundary: number): string => {
      let markup = ""
      let empty = emptyBlocks[emptyIndex]
      while (empty && empty.range.start < boundary) {
        const region = regions.get(empty.id)
        if (region?.editable) markup += chrome.emptyPresentationBlock({ mapped: empty })
        emptyIndex += 1
        empty = emptyBlocks[emptyIndex]
      }
      return markup
    }
    const renderBlock = (
      block: ParsedBlock,
      blockIndex: number,
      title = false,
      vertical: string | null = null,
      { wrapInItem = false, wrapInArtRegion = false }: { wrapInItem?: boolean; wrapInArtRegion?: boolean } = {}
    ): string => {
      const mapped = mappedBlocks[blockIndex]
      const prefix = flushEmptyBefore(mapped?.range.start ?? Number.POSITIVE_INFINITY)
      const region = mapped ? regions.get(mapped.id) : undefined
      const sourceMatches = mapped !== undefined && equivalentMarkdown(projectMarkdownComments(mapped.markdown).text, block.markdown)
      const valid = mapped !== undefined && region !== undefined && sourceMatches && mapped.editable_region_id === region.id && region.block_id === mapped.id
      const className = [title ? "slide-title" : "", "slide-block", slidePositionClasses(block.position, vertical)].filter(Boolean).join(" ")
      const label = title ? "Editable slide title" : "Editable slide block"
      const attributes = chrome.presentationBlockAttributes({ valid, mapped, region, label })
      const blockEnv = markdownOptionsForParsedBlock(env, sourceContext, block.markdown, mapped)
      const rendered = mapped?.art
        ? renderProjectedArtBlock(block.markdown, { ...blockEnv, artHorizontal: !!mapped.art.horizontal }, "fixed")
        : renderAlreadyProjectedMarkdownBlock(block.markdown, blockEnv)
      const content = valid && mapped !== undefined && mapped.kind === "image"
        ? chrome.mediaFigure({ rendered, alt: /^\s*!\[([^\]]*)\]/.exec(block.markdown)?.[1] || "" })
        : rendered
      // Controls address the full mapped list (placeholders included):
      // the client resolves blocks from the same map.
      const mappedIndex = mapped ? (mappedIndexes.get(mapped.id) ?? blockIndex) : blockIndex
      const controls = valid ? chrome.presentationBlockControls({ slideIndex: index, blockIndex: mappedIndex, blockCount: slide.blocks.length, position: block.position }) : ""
      const blockMarkup = chrome.slideBlock({ className, attributes, content, controls, revealEvent: block.reveal_event })
      const markup = wrapInArtRegion
        ? `<div class="slide-region-block ${slidePositionClasses(block.position, vertical)}">${blockMarkup}</div>`
        : blockMarkup
      return prefix + (wrapInItem ? `<div class="slide-block-item">${markup}</div>` : markup)
    }
    const renderPlacedBlocks = (
      placedBlocks: ParsedBlock[],
      globalIndex: (block: ParsedBlock, localIndex: number) => number,
      { artHost = false, wrapArtBlocksInGroupsOnly = false }: { artHost?: boolean; wrapArtBlocksInGroupsOnly?: boolean } = {}
    ): string => {
      const placement = slidePositionLayout(placedBlocks)
      return placement.entries.map((entry) => {
        const grouped = entry.type !== "block"
        const inner = placedBlocks.slice(entry.start, entry.end).map((block, offset) => {
          const localIndex = entry.start + offset
          const blockIndex = globalIndex(block, localIndex)
          return renderBlock(block, blockIndex, false, placement.verticals[localIndex] ?? null, {
            wrapInItem: grouped,
            wrapInArtRegion: artHost && (!wrapArtBlocksInGroupsOnly || (grouped && block.art !== undefined))
          })
        }).join("")
        if (entry.type === "middle") return `<div class="slide-middle-group${entry.flushBottom ? " flush-bottom" : ""}">${inner}</div>`
        if (entry.type === "bottom") return `<div class="slide-bottom-lane">${inner}</div>`
        return inner
      }).join("")
    }
    const firstBlock = blocks[0]
    const titleMarkup = slide.title && firstBlock ? renderBlock(firstBlock, 0, true, "top") : ""
    const contentBlocks = slide.title ? blocks.slice(1) : blocks
    const contentOffset = slide.title ? 1 : 0
    const slideContent = slide.title
      ? `<div class="slide-regions">${slide.regions.map(region => {
        const regionArtHost = region.some(block => block.art)
        const hostAttribute = regionArtHost ? ` data-art-host="fixed" data-art-overfull="false"` : ""
        const regionBlocks = renderPlacedBlocks(region, block => parsedIndexes.get(block) ?? 0, { artHost: regionArtHost })
        return `<div class="slide-region"${hostAttribute}>${regionBlocks}</div>`
      }).join("")}</div>`
      : renderPlacedBlocks(contentBlocks, (_block, localIndex) => localIndex + contentOffset, {
        artHost: contentBlocks.some(block => block.art),
        wrapArtBlocksInGroupsOnly: true
      })
    const empty = blocks.length === 0 ? chrome.emptySlide({ index }) : ""
    const trailingEmpty = flushEmptyBefore(Number.POSITIVE_INFINITY)
    const toolbar = chrome.slideToolbar({ index, slideCount: slides.length })
    const topMargin = margin.section || margin.subsection
      ? `<div class="slide-margin slide-margin-top" aria-hidden="true">${margin.subsection ? `<span class="slide-margin-subsection">${escapeHtml(slide.subsection || "")}</span>` : ""}${margin.section ? `<span class="slide-margin-section">${escapeHtml(slide.section || "")}</span>` : ""}</div>`
      : ""
    const bottomMargin = margin.slide_count || margin.footnote
      ? `<div class="slide-margin slide-margin-bottom" aria-hidden="true">${margin.slide_count ? `<span class="slide-margin-count">${index + 1} / ${slides.length}</span>` : ""}${margin.footnote && slide.footnote ? `<span class="slide-margin-footnote" aria-label="Footnote"><span class="slide-margin-footnote-marker">*</span><span class="slide-margin-footnote-text">${renderAlreadyProjectedMarkdownBlock(slide.footnote, env)}</span></span>` : ""}</div>`
      : ""
    const frameArtHost = !slide.title && contentBlocks.some((block) => block.art)
    return chrome.slideFrame({ index, layout: slide.layout, toolbar, topMargin, content: `${titleMarkup}${slideContent}${trailingEmpty}${empty}`, bottomMargin, artHost: frameArtHost, revealEventCount: slide.reveal_event_count })
  }).join("")
  const artController = slides.some((slide) => slide.blocks.some((block) => block.art))
  return chrome.presentationRoot({ style, inner: frames, artController })
}

// Default chrome: plain structural wrappers with no editor controls, host
// framework hooks or editing affordances. Hosts compose richer chrome (see
// @elef/editor-runtime/editor-chrome) through the `chrome` option.
export const bareChrome: RendererChrome = {
  imageAttributes: () => "",
  mathAttributes: () => "",
  mediaFigure: ({ rendered, alt }) => `<figure>${rendered}<figcaption>${escapeHtml(alt)}</figcaption></figure>`,
  documentBlockAttributes: ({ positionClass }) => `class="${["document-block", positionClass].filter(Boolean).join(" ")}"`,
  documentBlockShell: ({ attributes, rendered }) => `<div class="document-block"><div ${attributes}>${rendered}</div></div>`,
  emptyDocumentBlock: () => "",
  positionControl: () => "",
  documentRoot: ({ inner }) => `<div class="document">${inner}</div>`,
  presentationBlockAttributes: () => "",
  presentationBlockControls: () => "",
  slideBlock: ({ className, content, revealEvent }) => `<div class="${className}"${revealEvent === undefined ? "" : ` data-elef-reveal-event="${revealEvent}"`}>${content}</div>`,
  emptyPresentationBlock: () => "",
  emptySlide: () => "",
  slideToolbar: () => "",
  slideFrame: ({ layout, topMargin, content, bottomMargin, artHost, revealEventCount }) => `<section class="slide slide-${layout}"${(revealEventCount ?? 0) > 0 ? ` data-elef-reveal-event-count="${revealEventCount}"` : ""}>${topMargin}<div class="slide-content"${artHost ? ` data-art-host="fixed" data-art-overfull="false"` : ""}>${content}</div>${bottomMargin}</section>`,
  presentationRoot: ({ inner, artController }) => `<div class="presentation"${artController ? ` data-client-mount="art-layout"` : ""}>${inner}</div>`
}

function positionClasses(position: SourcePosition | null | undefined): string {
  if (!position) return ""
  return [`position-${position.horizontal}`, `position-${position.vertical}`, position.vertical_explicit ? "position-vertical" : ""].filter(Boolean).join(" ")
}

function resolveAssetSource(source: string, env: RenderEnv): ResolvedAsset | null {
  const mapped = env.mediaMap[source]
  if (mapped && typeof mapped.src === "string") {
    return { src: mapped.src, contentType: mapped.contentType || "" }
  }
  const base = env.mediaBaseUrl
  const digest = /^elef-asset:([a-f0-9]{64})$/i.exec(source)
  if (digest) {
    const hash = digest[1]
    if (!hash) return null
    return base ? { src: appendMediaPath(base, [hash.toLowerCase()]) } : null
  }
  if (source.startsWith("images/")) {
    if (source.includes("\\") || /[\u0000-\u001f\u007f]/.test(source)) return null
    const components = source.split("/")
    if (components[0] !== "images" || components.length < 2 || components.some((component) => !component || component === "." || component === "..")) return null
    return base
      ? { src: appendMediaPath(base, ["path", ...components]) }
      : env.allowRemoteMedia ? { src: source } : null
  }
  if (env.allowRemoteMedia && /^https?:\/\//i.test(source)) return { src: source }
  if (env.allowRemoteMedia && SAFE_LINK.test(source)) return { src: source }
  if (env.allowRemoteMedia && !base && SAFE_LINK.test(source) && !/^[a-z][a-z0-9+.-]*:/i.test(source)) return { src: source }
  return null
}

function appendMediaPath(base: string, components: readonly string[]): string {
  const suffixIndex = base.search(/[?#]/)
  const path = suffixIndex < 0 ? base : base.slice(0, suffixIndex)
  const suffix = suffixIndex < 0 ? "" : base.slice(suffixIndex)
  return `${path.replace(/\/+$/, "")}/${components.map(encodeURIComponent).join("/")}${suffix}`
}

function renderMath(expression: string, display: boolean, openDelimiter: string, closeDelimiter: string, chrome: RendererChrome = bareChrome, sourceExpression: string = expression): string {
  try {
    const rendered = katex.renderToString(expression, { displayMode: display, throwOnError: true, trust: false, strict: "ignore", output: "mathml" })
    // MathML output drops KaTeX's katex-display wrapper span; restore it
    // so display equations keep their block layout, margins, centering,
    // and every existing selector, style rule, and test keeps working.
    const wrapped = display ? `<span class="katex-display">${rendered}</span>` : rendered
    const attributes = chrome.mathAttributes({ source: sourceExpression, open: openDelimiter, close: closeDelimiter })
    return wrapped.replace(/^<span\b/, (opening) => `${opening}${attributes}`)
  } catch (_error) {
    const fallback = `<span class="math-error" title="Invalid TeX">${escapeHtml(expression)}</span>`
    const attributes = chrome.mathAttributes({ source: sourceExpression, open: openDelimiter, close: closeDelimiter })
    return fallback.replace(/^<span\b/, (opening) => `${opening}${attributes}`)
  }
}

function stripUnsafeMarkdownLinks(text: string): string {
  const pattern = /(!?)\[([^\]]*)\]\(\s*(?:<)?(?:javascript|data|vbscript):/ig
  let result = ""
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text))) {
    const fullMatch = match[0] ?? ""
    const openParen = text.indexOf("(", match.index + fullMatch.indexOf("]"))
    if (openParen < 0) continue
    let depth = 0
    let closeParen = -1
    for (let index = openParen; index < text.length; index += 1) {
      if (text[index] === "\\") { index += 1; continue }
      if (text[index] === "(") depth += 1
      if (text[index] === ")") {
        depth -= 1
        if (depth === 0) { closeParen = index; break }
      }
    }
    if (closeParen < 0) continue
    result += text.slice(cursor, match.index)
    result += match[1] ? "" : (match[2] ?? "")
    cursor = closeParen + 1
    pattern.lastIndex = cursor
  }
  return cursor === 0 ? text : result + text.slice(cursor)
}

function escapeHtml(value: unknown): string {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}

function escapeAttribute(value: unknown): string {
  return escapeHtml(value).replaceAll('"', "&quot;").replaceAll("'", "&#39;")
}

function exceedsUtf8ByteLimit(source: string, limit: number): boolean {
  if (source.length > limit) return true

  let bytes = 0
  for (let index = 0; index < source.length; index += 1) {
    const code = source.charCodeAt(index)
    if (code <= 0x7f) bytes += 1
    else if (code <= 0x7ff) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < source.length) {
      const next = source.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        index += 1
      } else bytes += 3
    } else bytes += 3

    if (bytes > limit) return true
  }
  return false
}

function typedError(code: string, message: string): Error & { code: string; retryable: boolean } {
  return Object.assign(new Error(message), { code, retryable: false })
}
