import { EditorSelection, EditorState, RangeSet, StateEffect, StateField } from "@codemirror/state"
import type { ChangeDesc, Extension, Range } from "@codemirror/state"
import { ensureSyntaxTree, language, syntaxTree } from "@codemirror/language"
import { Decoration, EditorView, ViewPlugin, WidgetType } from "@codemirror/view"
import type { ViewUpdate } from "@codemirror/view"
import type { DecorationSet } from "@codemirror/view"
import { MERMAID_ERROR_CLASS, renderMermaidSvg } from "./mermaid_runtime.js"
import { mountPythonExecutionResult, mountPythonRunButton, normalizePythonCode, runPythonCode } from "./python_runtime.js"
import { parsePythonFenceInfo, projectMarkdownComments } from "@elef/work-model/document-map"
import { commentSplicedPythonFenceOffsets } from "@elef/renderer"

export const livePreviewMode = StateEffect.define<boolean>()
export const pythonFenceRunEffect = StateEffect.define<number>()
const livePreviewError = StateEffect.define<string | null>()
const livePreviewLayoutEffect = StateEffect.define<DecorationSet>()
const LIVE_PREVIEW_REPLACEMENT = "elefLivePreviewReplacement"
interface PythonFenceBounds {
  from: number
  to: number
}

const pendingPythonFenceRuns = new WeakMap<EditorView, Map<number, PythonFenceBounds>>()
let nextPythonFenceRunId = 1

export function appendMediaAssetPath(assetBaseUrl: string, components: readonly string[]): string {
  const suffixIndex = assetBaseUrl.search(/[?#]/)
  const basePath = suffixIndex < 0 ? assetBaseUrl : assetBaseUrl.slice(0, suffixIndex)
  const suffix = suffixIndex < 0 ? "" : assetBaseUrl.slice(suffixIndex)
  return `${basePath.replace(/\/+$/, "")}/${components.map((component) => encodeURIComponent(component)).join("/")}${suffix}`
}

// KaTeX (262K vendored ESM) stays out of the open path: math widgets render a
// TeX-source placeholder synchronously and swap in MathML once KaTeX
// arrives (same placeholder/swap shape as mermaid widgets below).
// Failures to LOAD retry on the next widget; failures to RENDER mark the
// widget exactly like today's synchronous error path.
type KatexApi = {
  renderToString: (tex: string, options?: Record<string, unknown>) => string
}

let katexPromise: Promise<KatexApi> | null = null

function loadKatex(): Promise<KatexApi> {
  katexPromise ??= (import("katex") as Promise<unknown>).then(
    (module) => {
      const holder = module as { default?: KatexApi }
      return holder.default ?? (module as KatexApi)
    },
    (error: unknown) => {
      katexPromise = null
      throw error
    }
  )
  return katexPromise
}

function idlePreloadKatex(): void {
  const idle = typeof requestIdleCallback === "function"
    ? (callback: () => void) => requestIdleCallback(() => callback(), { timeout: 5000 })
    : (callback: () => void) => setTimeout(callback, 500)
  idle(() => {
    loadKatex().catch(() => {
      // Retry on first actual math render; never fail the open path.
    })
  })
}

// Preload once the open settles (never during it: KaTeX eval on the main
// thread must not collide with pagination). The timeout covers hosts and
// modes without a document settle event. Browser-only: importing KaTeX in
// node test runs would only delay process exit.
if (typeof document !== "undefined") {
  document.addEventListener("elef:document-pages-settled", () => idlePreloadKatex(), { once: true })
  setTimeout(() => idlePreloadKatex(), 8000)
}

// A cache belongs to one mounted editor. A distant jump can reuse MathML
// prepared at open without keeping the corresponding DOM mounted.
const preparedMath = new WeakMap<EditorView, Map<string, string>>()

function typeset(katex: KatexApi, tex: string, displayMode: boolean) {
  return katex.renderToString(tex, { displayMode, throwOnError: true, output: "mathml" })
}

export function prepareMath(view: EditorView, decorations: DecorationSet): () => void {
  const cache = new Map<string, string>()
  preparedMath.set(view, cache)
  const expressions = new Set<PreviewWidget>()
  decorations.between(0, view.state.doc.length, (_from, _to, mark) => {
    const widget = mark.spec.widget
    if (widget instanceof PreviewWidget && (widget.kind === "math" || widget.kind === "math-display")) {
      expressions.add(widget)
    }
  })
  const ready = () => {
    if (preparedMath.get(view) === cache) view.dom.dataset.paperReady = "true"
  }
  if (!expressions.size) ready()
  else loadKatex().then(katex => {
    if (preparedMath.get(view) !== cache) return
    let size = 0
    for (const widget of expressions) {
      const key = widget.kind + widget.value
      if (cache.has(key)) continue
      try {
        const html = typeset(katex, widget.value, widget.kind === "math-display")
        size += html.length
        if (size > 8 * 1024 * 1024) break
        cache.set(key, html)
      } catch { /* An incomplete equation stays editable. */ }
    }
  }).then(ready, ready)
  return () => {
    preparedMath.delete(view)
    delete view.dom.dataset.paperReady
  }
}

function renderLiveMath(view: EditorView, element: HTMLElement, widget: PreviewWidget): void {
  const key = widget.kind + widget.value
  const prepared = preparedMath.get(view)?.get(key)
  if (prepared) {
    element.innerHTML = prepared
    return
  }
  element.textContent = widget.value
  loadKatex().then(katex => {
    if (!element.isConnected) return
    element.innerHTML = preparedMath.get(view)?.get(key) ?? typeset(katex, widget.value, widget.kind === "math-display")
  }).catch(() => element.classList.add("math-error"))
}

class PreviewWidget extends WidgetType {
  kind: string;
  value: string;
  attributes: Record<string, string>;
  codeProvider: (() => string) | undefined;
  contentIdentity?: unknown;

  constructor(
    kind: string,
    value: string,
    attributes: Record<string, string> = {},
    codeProvider?: () => string,
    contentIdentity?: unknown
  ) {
    super()
    this.kind = kind
    this.value = value
    this.attributes = attributes
    this.codeProvider = codeProvider
    this.contentIdentity = contentIdentity
  }

  eq(other: PreviewWidget) {
    return other.kind === this.kind && other.value === this.value && this.contentIdentity === other.contentIdentity &&
      JSON.stringify(other.attributes) === JSON.stringify(this.attributes)
  }

  toDOM(view: EditorView) {
    if (this.kind === "rule") {
      const rule = document.createElement("hr")
      rule.className = "cm-live-rule"
      return rule
    }

    if (this.kind === "image") {
      const image = document.createElement("img")
      image.className = "cm-live-image"
      image.alt = this.attributes.alt || ""
      const source = this.attributes.src || ""
      const assetDigest = source.match(/^elef-asset:([0-9a-f]{64})$/)?.[1]
      const mediaForm = document.querySelector<HTMLElement>("form[data-media-upload-url-value]")
      const assetBaseUrl = mediaForm?.dataset.mediaAssetBaseUrlValue
      const uploadUrl = mediaForm?.dataset.mediaUploadUrlValue
      if (assetDigest && assetBaseUrl) image.src = appendMediaAssetPath(assetBaseUrl, [assetDigest])
      else if (assetDigest && uploadUrl) image.src = appendMediaAssetPath(uploadUrl, [assetDigest])
      else if (assetBaseUrl && source.startsWith("images/")) {
        image.src = appendMediaAssetPath(assetBaseUrl, ["path", ...source.split("/")])
      } else image.src = source
      image.title = this.attributes.alt || ""
      return image
    }

    if (this.kind === "syntax") {
      const marker = document.createElement("span")
      marker.className = "cm-live-syntax-marker"
      marker.textContent = this.value
      marker.setAttribute("aria-hidden", "true")
      return marker
    }

    if (this.kind === "mermaid") {
      const source = this.codeProvider?.() ?? this.value
      // Mermaid resolves asynchronously, so the placeholder renders
      // synchronously and the SVG is swapped in once it arrives.
      const diagram = document.createElement("div")
      diagram.className = "cm-live-widget cm-live-widget-mermaid"
      diagram.setAttribute("aria-label", source)
      renderMermaidSvg(source, diagram).then(
        (svg) => {
          if (diagram.isConnected) diagram.innerHTML = svg
        },
        () => {
          if (!diagram.isConnected) return
          diagram.classList.add(MERMAID_ERROR_CLASS)
          diagram.setAttribute("title", "Invalid Mermaid diagram")
          diagram.textContent = source
        }
      )
      return diagram
    }

    if (this.kind === "python") {
      const source = this.codeProvider?.() ?? this.value
      const showCode = this.attributes.showCode === "true"
      const block = document.createElement("div")
      block.className = `cm-live-widget cm-live-widget-python elef-python-block${showCode ? " elef-python-show-code" : ""}`
      block.setAttribute("aria-label", source)
      if (showCode) {
        const pre = document.createElement("pre")
        pre.className = "elef-python-code"
        const codeEl = document.createElement("code")
        codeEl.className = "highlight python"
        codeEl.textContent = source
        pre.appendChild(codeEl)
        block.appendChild(pre)
      }
      const output = document.createElement("div")
      output.className = "elef-python-output"
      block.appendChild(output)
      mountPythonRunButton(block, source)
      return block
    }

    if (this.kind === "python-controls") {
      const panel = document.createElement("div")
      panel.className = "cm-live-widget cm-live-widget-python-controls elef-python-editor-controls"
      panel.dataset.pythonCode = this.codeProvider?.() ?? this.value
      panel.dataset.pythonFrom = this.attributes.from ?? ""
      panel.dataset.pythonTo = this.attributes.to ?? ""
      const toolbar = document.createElement("div")
      toolbar.className = "elef-python-editor-toolbar"
      const runBtn = document.createElement("button")
      runBtn.type = "button"
      runBtn.className = "elef-python-run-button"
      runBtn.textContent = "Run"
      runBtn.title = "Run Python block (Cmd+Enter / Ctrl+Enter)"
      const hint = document.createElement("span")
      hint.className = "elef-python-run-hint"
      hint.textContent = "Cmd+Enter / Ctrl+Enter to run"
      const output = document.createElement("div")
      output.className = "elef-python-output"
      const triggerRun = (event?: Event) => {
        event?.preventDefault()
        event?.stopPropagation()
        const codeToRun = this.codeProvider?.() ?? panel.dataset.pythonCode ?? this.value
        panel.dataset.pythonCode = codeToRun
        runPythonCode(codeToRun, panel, { force: true }).then((result) => {
          if (panel.isConnected) mountPythonExecutionResult(panel, result)
        })
      }
      runBtn.addEventListener("mousedown", (event) => {
        event.preventDefault()
        event.stopPropagation()
      })
      runBtn.addEventListener("click", triggerRun)
      toolbar.append(runBtn, hint)
      panel.append(toolbar, output)
      return panel
    }

    const element = document.createElement("span")
    element.className = `cm-live-widget cm-live-widget-${this.kind}${this.kind === "quote-marker" ? " cm-live-syntax-marker" : ""}`
    if (this.kind === "math" || this.kind === "math-display") {
      // Synchronous TeX placeholder; MathML swaps in once KaTeX arrives
      // (preloaded at idle after open, so no flash in practice).
      element.setAttribute("aria-label", this.value)
      renderLiveMath(view, element, this)
      return element
    }
    element.textContent = this.value
    return element
  }

  ignoreEvent() {
    return false
  }
}

const replaceDecoration = (widget: WidgetType | null = null) => Decoration.replace({
  ...(widget ? { widget } : {}),
  [LIVE_PREVIEW_REPLACEMENT]: true,
  inclusive: false
})
const markDecoration = (className: string) => Decoration.mark({ class: className })
const lineDecorations = new WeakSet<object>()
const lineDecoration = (className: string) => {
  const decoration = Decoration.line({ class: className })
  lineDecorations.add(decoration)
  return decoration
}

function activeRange(state: EditorState, from: number, to: number): boolean {
  const projected = projectedSourceSelections.get(state)
  if (projected) {
    if (!projected.selections.length) return false
    if (!projected.selections.some(selection => selection.projectedFrom <= to && selection.projectedTo >= from)) return false
    const originalRanges = projected.projection.originalRanges(from, to)
    const originalStart = originalRanges[0]?.from
    const originalEnd = originalRanges.at(-1)?.to
    if (originalStart === undefined || originalEnd === undefined) return false
    const absoluteStart = projected.baseOffset + originalStart
    const absoluteEnd = projected.baseOffset + originalEnd
    return projected.selections.some(selection => selection.from > absoluteStart && selection.from < absoluteEnd)
  }
  const directlyActive = state.selection.ranges.some((range) => {
    const cursor = range.from === range.to
      ? range.from >= from && range.from <= to
      : range.from < to && range.to > from
    return cursor
  })
  return directlyActive
}

const projectedSourceSelections = new WeakMap<object, {
  baseOffset: number
  projection: ReturnType<typeof projectMarkdownComments>
  selections: Array<{ from: number; to: number; projectedFrom: number; projectedTo: number }>
}>()

function safeUrl(url: string): boolean {
  return /^(?:https?:|mailto:|tel:|#|\/|\.\.?\/|[^:]*$)/i.test(url)
}

function addHidden(decorations: Range<Decoration>[], state: EditorState, from: number, to: number, widget: WidgetType | null = null, context: [number, number] | null = null): void {
  if (from >= to) return
  const [activeFrom = from, activeTo = to] = context || [from, to]
  if (activeRange(state, activeFrom, activeTo)) {
    decorations.push(markDecoration("cm-live-active-syntax").range(from, to))
    if (widget instanceof PreviewWidget && widget.kind === "math-display") {
      decorations.push(Decoration.widget({ widget, side: -1 }).range(from))
    }
    return
  }
  decorations.push(markDecoration("cm-live-syntax-marker").range(from, to))
  decorations.push(replaceDecoration(widget || new PreviewWidget("syntax", state.doc.sliceString(from, to))).range(from, to))
}

function addMark(decorations: Range<Decoration>[], state: EditorState, from: number, to: number, className: string): void {
  if (from >= to) return
  decorations.push(markDecoration(className).range(from, to))
}

function addInlineMarkup(
  decorations: Range<Decoration>[],
  state: EditorState,
  source: string,
  ranges: readonly { from: number; to: number }[],
  baseOffset = 0,
  includeMath = true,
  mathWidgetRanges?: Set<string>
): void {
  for (const range of ranges) {
    const segment = source.slice(range.from, range.to)
    const absolute = (offset: number): number => baseOffset + range.from + offset
    const codeRanges: Array<[number, number]> = []
    const codePattern = /(`+)([^`\r\n]+?)\1/g

    for (const match of segment.matchAll(codePattern)) {
      const from = absolute(match.index ?? 0)
      const to = from + (match[0] ?? "").length
      const contentStart = from + (match[1] ?? "").length
      const contentEnd = contentStart + (match[2] ?? "").length
      codeRanges.push([from, to])
      addHidden(decorations, state, from, contentStart, null, [from, to])
      addHidden(decorations, state, contentEnd, to, null, [from, to])
      addMark(decorations, state, contentStart, contentEnd, "cm-live-inline-code")
    }

    const overlapsCode = (from: number, to: number): boolean => codeRanges.some(([codeFrom, codeTo]) => from < codeTo && to > codeFrom)

    // Images are widgets only when their destination is safe. Unknown or
    // malformed media stays as editable Markdown instead of disappearing.
    const imagePattern = /!\[([^\]]*)\]\(([^\s)]+)(?:\s+["']([^"']*)["'])?\)/g
    for (const match of segment.matchAll(imagePattern)) {
      const from = absolute(match.index ?? 0)
      const to = from + (match[0] ?? "").length
      if (!overlapsCode(from, to) && (safeUrl(match[2] ?? "") || /^elef-asset:[0-9a-f]{64}$/.test(match[2] ?? ""))) {
        addHidden(decorations, state, from, to, new PreviewWidget("image", "", { alt: match[1] ?? "", src: match[2] ?? "" }), [from, to])
      }
    }

    const linkPattern = /\[([^\]]+)\]\(([^\s)]+)(?:\s+["']([^"']*)["'])?\)/g
    for (const match of segment.matchAll(linkPattern)) {
      const from = absolute(match.index ?? 0)
      const labelStart = from + 1
      const labelEnd = labelStart + (match[1] ?? "").length
      const destinationEnd = from + match[0].length
      if (overlapsCode(from, destinationEnd) || !safeUrl(match[2] ?? "") || segment[(match.index ?? 0) - 1] === "!") continue
      addHidden(decorations, state, from, labelStart, null, [from, destinationEnd])
      addHidden(decorations, state, labelEnd, destinationEnd, null, [from, destinationEnd])
      addMark(decorations, state, labelStart, labelEnd, "cm-live-link")
    }

    const documentLinkPattern = /\[\[([^\]\r\n]+)\]\]/g
    for (const match of segment.matchAll(documentLinkPattern)) {
      const from = absolute(match.index ?? 0)
      const labelStart = from + 2
      const labelEnd = labelStart + (match[1] ?? "").length
      const to = from + (match[0] ?? "").length
      if (overlapsCode(from, to)) continue
      addHidden(decorations, state, from, labelStart, null, [from, to])
      addHidden(decorations, state, labelEnd, to, null, [from, to])
      addMark(decorations, state, labelStart, labelEnd, "cm-live-document-link")
    }

    if (includeMath) {
      const mathPattern = /(?<!\\)\\\[([\s\S]+?)\\\]|(?<!\\)\$\$([\s\S]+?)\$\$|(?<!\\)\\\(([^\r\n]+?)\\\)|(?<!\$)\$(?!\s)(.+?)(?<!\s)\$(?!\$)/gs
      for (const match of segment.matchAll(mathPattern)) {
        const from = absolute(match.index ?? 0)
        const to = from + (match[0] ?? "").length
        if (overlapsCode(from, to)) continue
        const key = `${from}:${to}`
        if (mathWidgetRanges?.has(key)) continue
        mathWidgetRanges?.add(key)
        const expression = match[1] ?? match[2] ?? match[3] ?? match[4] ?? ""
        const isDisplay = match[1] !== undefined || match[2] !== undefined
        const widget = new PreviewWidget(isDisplay ? "math-display" : "math", expression.trim())
        addHidden(decorations, state, from, to, widget, [from, to])
      }
    }

    const strongPattern = /(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g
    for (const match of segment.matchAll(strongPattern)) {
      const from = absolute(match.index ?? 0)
      const to = from + (match[0] ?? "").length
      if (overlapsCode(from, to)) continue
      const contentStart = from + (match[1] ?? "").length
      const contentEnd = contentStart + (match[2] ?? "").length
      addHidden(decorations, state, from, contentStart, null, [from, to])
      addHidden(decorations, state, contentEnd, to, null, [from, to])
      addMark(decorations, state, contentStart, contentEnd, "cm-live-strong")
    }

    const emphasisPattern = /(?<!\*)\*(?!\s)(.+?)(?<!\s)\*(?!\*)|(?<!_)_(?!\s)(.+?)(?<!\s)_(?!_)/g
    for (const match of segment.matchAll(emphasisPattern)) {
      const from = absolute(match.index ?? 0)
      const to = from + (match[0] ?? "").length
      if (overlapsCode(from, to)) continue
      const text = match[1] || match[2] || ""
      const contentStart = from + 1
      const contentEnd = contentStart + text.length
      addHidden(decorations, state, from, contentStart, null, [from, to])
      addHidden(decorations, state, contentEnd, to, null, [from, to])
      addMark(decorations, state, contentStart, contentEnd, "cm-live-emphasis")
    }
  }
}

function fenceLanguage(info: string): string {
  return (info.trim().split(/[\s{]/)[0] ?? "").toLowerCase()
}

function fencedDiagramSource(fencedSource: string): string {
  return fencedSource.split("\n").slice(1, -1).join("\n")
}

function addMermaidFence(
  decorations: Range<Decoration>[],
  state: EditorState,
  from: number,
  to: number,
  codeProvider: () => string,
  contentIdentity: unknown
): void {
  if (from >= to) return
  if (activeRange(state, from, to)) {
    decorations.push(markDecoration("cm-live-active-syntax").range(from, to))
    return
  }
  decorations.push(markDecoration("cm-live-syntax-marker").range(from, to))
  decorations.push(
    Decoration.replace({
      widget: new PreviewWidget("mermaid", "", {}, codeProvider, contentIdentity),
      block: true,
      [LIVE_PREVIEW_REPLACEMENT]: true
    }).range(from, to)
  )
}

function addPythonFence(
  decorations: Range<Decoration>[],
  state: EditorState,
  from: number,
  to: number,
  codeProvider: () => string,
  showCode: boolean,
  contentIdentity: unknown
): void {
  if (from >= to) return
  if (activeRange(state, from, to)) {
    decorations.push(markDecoration("cm-live-active-syntax").range(from, to))
    decorations.push(
      Decoration.widget({
        widget: new PreviewWidget("python-controls", "", {
          showCode: String(showCode),
          from: String(from),
          to: String(to)
        }, codeProvider, contentIdentity),
        side: 1,
        block: true
      }).range(to)
    )
    return
  }
  decorations.push(markDecoration("cm-live-syntax-marker").range(from, to))
  decorations.push(
    Decoration.replace({
      widget: new PreviewWidget("python", "", { showCode: String(showCode) }, codeProvider, contentIdentity),
      block: true,
      [LIVE_PREVIEW_REPLACEMENT]: true
    }).range(from, to)
  )
}

export interface ExecutablePythonFenceRange {
  from: number
  to: number
  code: string
  showCode: boolean
}

export function rebasePythonFenceRunBounds(
  bounds: PythonFenceBounds,
  changes: ChangeDesc
): PythonFenceBounds | null {
  let intersects = false
  changes.iterChangedRanges((from, to) => {
    if (from === to) intersects ||= from > bounds.from && from < bounds.to
    else intersects ||= from < bounds.to && to > bounds.from
  })
  if (intersects) return null
  return {
    from: changes.mapPos(bounds.from, 1),
    to: changes.mapPos(bounds.to, -1)
  }
}

function rebasePendingPythonFenceRuns(view: EditorView, changes: ChangeDesc): void {
  const runs = pendingPythonFenceRuns.get(view)
  if (!runs) return
  for (const [runId, bounds] of runs) {
    const rebased = rebasePythonFenceRunBounds(bounds, changes)
    if (rebased) runs.set(runId, rebased)
    else runs.delete(runId)
  }
}

function registerPendingPythonFenceRun(view: EditorView, bounds: PythonFenceBounds): number {
  const runId = nextPythonFenceRunId++
  let runs = pendingPythonFenceRuns.get(view)
  if (!runs) {
    runs = new Map()
    pendingPythonFenceRuns.set(view, runs)
  }
  runs.set(runId, { ...bounds })
  return runId
}

type FenceMarkerMatch = RegExpMatchArray

const MAX_LIVE_PREVIEW_MARKUP_SCAN_CHARS = 64 * 1024
const MAX_LIVE_PREVIEW_COMMENT_PROJECTION_CHARS = 64 * 1024
const MAX_LIVE_PREVIEW_LINE_SCAN_CHARS = 32 * 1024

function previewLineText(state: EditorState, from: number, to: number): string {
  return state.doc.sliceString(from, Math.min(to, from + MAX_LIVE_PREVIEW_LINE_SCAN_CHARS))
}

function matchFenceMarker(line: string): FenceMarkerMatch | null {
  const match = line.match(/^(\s{0,3})(`{3,}|~{3,})(.*)$/)
  if (match?.[2]?.startsWith("`") && (match[3] ?? "").includes("`")) return null
  return match
}

function hasUnclosedFenceBefore(state: EditorState, lineNumber: number): boolean {
  if (lineNumber <= 1) return false
  let expected: { character: string; length: number } | null = null
  const firstLine = Math.max(1, lineNumber - 2048)
  let prefixStartLine = firstLine
  let prefixEnd = state.doc.line(lineNumber - 1).to
  while (prefixStartLine < lineNumber - 1 && prefixEnd - state.doc.line(prefixStartLine).from > 64 * 1024) {
    prefixStartLine += 1
  }
  const prefixStart = state.doc.line(prefixStartLine).from
  if (prefixEnd - prefixStart > MAX_LIVE_PREVIEW_MARKUP_SCAN_CHARS) return true
  const prefix = projectMarkdownComments(state.doc.sliceString(prefixStart, prefixEnd)).text
  const lines = prefix.split(/\r\n|\r|\n/)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const marker = matchFenceMarker(lines[index] ?? "")
    if (!marker) continue
    const character = marker[2]?.[0] ?? ""
    const length = (marker[2] ?? "").length
    const rest = marker[3] ?? ""
    if (expected) {
      if (character === expected.character && length >= expected.length) expected = null
    } else if (rest.trim() === "") {
      expected = { character, length }
    } else {
      return true
    }
  }
  // If the bounded context omitted older lines, an unresolved fence is treated
  // as an outer fence so an inner Python block cannot become executable.
  return expected !== null || prefixStartLine > firstLine
}

function isClosingFenceLine(
  opener: FenceMarkerMatch,
  closer: FenceMarkerMatch | null,
  isLaterLine: boolean
): boolean {
  const marker = opener[2]?.[0] ?? ""
  const markerLength = (opener[2] ?? "").length
  return isLaterLine && closer !== null && marker === (closer[2]?.[0] ?? "") &&
    (closer[2] ?? "").length >= markerLength && (closer[3] ?? "").trim() === ""
}

export function findExecutablePythonFenceAt(
  state: EditorState,
  pos: number,
  options: { includeCode?: boolean } = {}
): ExecutablePythonFenceRange | null {
  const tree = syntaxTree(state)
  const findFence = (side: -1 | 1): ReturnType<typeof tree.resolveInner> | null => {
    let node: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(pos, side)
    while (node) {
      if (node.name === "FencedCode") return node
      node = node.parent
    }
    return null
  }
  const fence = findFence(1) ?? findFence(-1)
  if (!fence) return null

  const openLine = state.doc.lineAt(fence.from)
  const closeLine = state.doc.lineAt(Math.max(fence.from, fence.to - 1))
  if (closeLine.number <= openLine.number || pos < openLine.from || pos > closeLine.to) return null
  if (hasUnclosedFenceBefore(state, openLine.number)) return null
  const opener = matchFenceMarker(previewLineText(state, openLine.from, openLine.to))
  const closerText = previewLineText(state, closeLine.from, closeLine.to)
  const closer = closerText.length === closeLine.length ? matchFenceMarker(closerText) : null
  if (!opener || !isClosingFenceLine(opener, closer, closeLine.number > openLine.number)) return null

  const python = parsePythonFenceInfo(opener[3] ?? "")
  if (!python.executable) return null
  return {
    from: openLine.from,
    to: closeLine.to,
    code: options.includeCode === false ? "" : fencedDiagramSource(state.doc.sliceString(openLine.from, closeLine.to)),
    showCode: python.showCode
  }
}

export function runActivePythonFence(view: EditorView): boolean {
  const head = view.state.selection.main.head
  const fence = findExecutablePythonFenceAt(view.state, head)
  if (!fence || !fence.code.trim()) return false
  const normalizedTarget = normalizePythonCode(fence.code)
  const runId = registerPendingPythonFenceRun(view, fence)
  runPythonCode(fence.code, view.dom, { force: true }).then((result) => {
    const currentBounds = pendingPythonFenceRuns.get(view)?.get(runId)
    if (!currentBounds || !view.dom.isConnected) return
    const currentFence = findExecutablePythonFenceAt(view.state, currentBounds.from)
    if (!currentFence || normalizePythonCode(currentFence.code) !== normalizedTarget) return
    const controls = view.dom.querySelectorAll<HTMLElement>(".elef-python-editor-controls")
    let mountedCurrentResult = false
    controls.forEach((panel) => {
      const sameFence = panel.dataset.pythonFrom === String(currentFence.from) &&
        panel.dataset.pythonTo === String(currentFence.to)
      if (sameFence && normalizePythonCode(panel.dataset.pythonCode ?? "") === normalizedTarget) {
        mountPythonExecutionResult(panel, result)
        mountedCurrentResult = true
      }
    })
    if (!mountedCurrentResult) return
    view.dom.dispatchEvent(
      new CustomEvent("elef:python-fence-run", {
        bubbles: true,
        detail: { code: currentFence.code, result }
      })
    )
    if (view.dom.isConnected) {
      view.dispatch({ effects: pythonFenceRunEffect.of(Date.now()) })
    }
  }).finally(() => {
    pendingPythonFenceRuns.get(view)?.delete(runId)
  })
  return true
}

// Invisible-directive line shapes, mirrored from the work-model owners
// (document_map align/step parsing, art_source). Only these conceal when
// inactive; unknown or malformed ::: lines stay visible so broken syntax is
// never hidden from its author.
function invisibleDirectiveLine(line: string): boolean {
  if (/^:::art[ \t]*$/.test(line)) return true
  if (/^ {0,3}:::step(?:\{[0-9]+\})?[ \t]*$/.test(line)) return true
  if (/^ {0,3}:::(align|position)[ \t]*\{[^}]*\}[ \t]*$/.test(line)) return true
  return /^ {0,3}:::[ \t]*$/.test(line)
}

function addSyntaxTreeHints(
  decorations: Range<Decoration>[],
  state: EditorState,
  ranges: readonly { readonly from: number; readonly to: number }[]
): void {
  // The Markdown parser is the authority for fenced regions and inline node
  // boundaries. Regex projections above are intentionally conservative; this
  // traversal adds the same styling to parser-recognized nodes without
  // hiding unknown syntax.
  const tree = syntaxTree(state)
  for (const range of ranges) {
    tree.iterate({
      from: range.from,
      to: range.to,
      enter(node) {
        if (node.name === "Blockquote") {
          decorations.push(lineDecoration("cm-live-quote").range(node.from))
        } else if (node.name === "ElefMetadata") {
          if (projectedSourceSelections.has(state)) return
          if (!invisibleDirectiveLine(previewLineText(state, node.from, node.to))) {
            addMark(
              decorations,
              state,
              node.from,
              node.to,
              activeRange(state, node.from, node.to) ? "cm-live-active-syntax" : "cm-live-syntax-marker"
            )
            return
          }
          // Hide directive text while retaining its line break. Replacing
          // line breaks from a view plugin destabilizes CodeMirror's block
          // layout when the source editor is mounted beside a projection.
          if (activeRange(state, node.from, node.to)) {
            addMark(decorations, state, node.from, node.to, "cm-live-active-syntax")
          } else {
            decorations.push(replaceDecoration().range(node.from, node.to))
          }
        }
      }
    })
  }
}

interface VisibleFence {
  readonly from: number
  readonly to: number
  readonly opener: { readonly from: number; readonly to: number; readonly match: RegExpMatchArray }
  readonly closer: { readonly from: number; readonly to: number } | null
  readonly language: string
  readonly pythonExecutable: boolean
  readonly pythonShowCode: boolean
}

export interface LivePreviewFenceCacheEntry {
  from: number
  to: number
  doc: EditorState["doc"]
  identity: object
}

export type LivePreviewFenceCache = Map<string, LivePreviewFenceCacheEntry>

const MAX_LIVE_PREVIEW_FENCE_CACHE_ENTRIES = 4_096

function fenceCacheKey(from: number, to: number): string {
  return `${from}:${to}`
}

export function rebaseLivePreviewFenceCache(
  cache: LivePreviewFenceCache,
  changes: ChangeDesc,
  doc: EditorState["doc"]
): void {
  const entries = [...cache.values()]
  cache.clear()
  for (const entry of entries) {
    let intersects = false
    changes.iterChangedRanges((from, to) => {
      if (from === to) intersects ||= from >= entry.from && from <= entry.to
      else intersects ||= from <= entry.to && to >= entry.from
    })
    if (intersects) continue

    entry.from = changes.mapPos(entry.from, 1)
    entry.to = changes.mapPos(entry.to, -1)
    entry.doc = doc
    if (entry.from < entry.to) cache.set(fenceCacheKey(entry.from, entry.to), entry)
  }
}

function fenceWidgetContent(
  state: EditorState,
  from: number,
  to: number,
  cache?: LivePreviewFenceCache
): { codeProvider: () => string; identity: unknown } {
  if (!cache) {
    const source = state.doc.sliceString(from, to)
    const code = fencedDiagramSource(source)
    return { codeProvider: () => code, identity: source }
  }

  const key = fenceCacheKey(from, to)
  let entry = cache.get(key)
  if (!entry || entry.doc !== state.doc) entry = { from, to, doc: state.doc, identity: {} }
  cache.delete(key)
  cache.set(key, entry)
  while (cache.size > MAX_LIVE_PREVIEW_FENCE_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value as string | undefined
    if (oldest === undefined) break
    cache.delete(oldest)
  }
  return {
    codeProvider: () => fencedDiagramSource(entry.doc.sliceString(entry.from, entry.to)),
    identity: entry.identity
  }
}

function normalizedVisibleRanges(
  state: EditorState,
  ranges: readonly { readonly from: number; readonly to: number }[]
): Array<{ from: number; to: number }> {
  const length = state.doc.length
  const expanded = ranges.map(({ from, to }) => {
    const start = Math.max(0, Math.min(from, length))
    const end = Math.max(start, Math.min(to, length))
    const firstLine = state.doc.lineAt(start)
    const lastLine = state.doc.lineAt(end > start ? end - 1 : end)
    return { from: firstLine.from, to: lastLine.to }
  }).filter((range) => range.from < range.to)
    .sort((left, right) => left.from - right.from)
  const merged: Array<{ from: number; to: number }> = []
  for (const range of expanded) {
    const previous = merged.at(-1)
    if (previous && range.from <= previous.to) previous.to = Math.max(previous.to, range.to)
    else merged.push({ ...range })
  }
  return merged
}

function visibleRangesKey(ranges: readonly { readonly from: number; readonly to: number }[]): string {
  return ranges.map(({ from, to }) => `${from}:${to}`).join(",")
}

function visibleFences(
  state: EditorState,
  ranges: readonly { readonly from: number; readonly to: number }[]
): VisibleFence[] {
  const tree = syntaxTree(state)
  const fences: VisibleFence[] = []
  const seen = new Set<string>()
  for (const range of ranges) {
    tree.iterate({
      from: range.from,
      to: range.to,
      enter(node) {
        if (node.name !== "FencedCode") return
        const key = `${node.from}:${node.to}`
        if (seen.has(key)) return false
        seen.add(key)
        const openLine = state.doc.lineAt(node.from)
        const closeLine = state.doc.lineAt(Math.max(node.from, node.to - 1))
        const openMatch = matchFenceMarker(previewLineText(state, openLine.from, openLine.to))
        if (!openMatch) return false
        const closeMatch = previewLineText(state, closeLine.from, closeLine.to).length === closeLine.length
          ? matchFenceMarker(closeLine.text)
          : null
        const closes = isClosingFenceLine(openMatch, closeMatch, closeLine.number > openLine.number)
        const info = openMatch[3] ?? ""
        const python = parsePythonFenceInfo(info)
        fences.push({
          from: openLine.from,
          to: closeLine.to,
          opener: { from: openLine.from, to: openLine.to, match: openMatch },
          closer: closes ? { from: closeLine.from, to: closeLine.to } : null,
          language: fenceLanguage(info),
          pythonExecutable: python.executable,
          pythonShowCode: python.showCode
        })
        return false
      }
    })
  }
  return fences.sort((left, right) => left.from - right.from)
}

function addVisibleBlockMarkup(
  decorations: Range<Decoration>[],
  state: EditorState,
  ranges: readonly { readonly from: number; readonly to: number }[],
  fences: readonly VisibleFence[],
  fenceCache?: LivePreviewFenceCache,
  staticPythonFenceStarts: ReadonlySet<number> = new Set()
): void {
  let fenceIndex = 0
  for (const range of ranges) {
    let line = state.doc.lineAt(range.from)
    while (line.from < range.to) {
      while (fenceIndex < fences.length && (fences[fenceIndex]?.to ?? 0) < line.from) fenceIndex += 1
      const fence = fences[fenceIndex]
      if (fence && line.from >= fence.from && line.from <= fence.to) {
        const match = fence.opener.match
        const indent = match[1] ?? ""
        const marker = match[2] ?? ""
        const info = match[3] ?? ""
        const staticPython = fence.pythonExecutable && staticPythonFenceStarts.has(fence.opener.from + indent.length)
        if (fence.language === "mermaid" || (fence.pythonExecutable && !staticPython)) {
          // A special fence is projected as one block below. Its source is
          // read only when that fence intersects the visible ranges.
        } else if (line.from === fence.opener.from) {
          const markerStart = line.from + indent.length
          addHidden(decorations, state, markerStart, markerStart + marker.length, null, [line.from, line.to])
          if (info.trim()) addHidden(decorations, state, line.to - info.length, line.to, null, [line.from, line.to])
          decorations.push(lineDecoration("cm-live-code-fence").range(line.from))
        } else if (fence.closer && line.from === fence.closer.from) {
          const closeText = previewLineText(state, line.from, line.to)
          const closeMatch = closeText.length === line.length
            ? closeText.match(/^(\s{0,3})(`{3,}|~{3,})(.*)$/)
            : null
          if (closeMatch) {
            const closeStart = line.from + (closeMatch[1] ?? "").length
            addHidden(decorations, state, closeStart, line.to, null, [line.from, line.to])
          }
          decorations.push(lineDecoration("cm-live-code-fence").range(line.from))
        } else {
          decorations.push(lineDecoration("cm-live-code-line").range(line.from))
        }
      } else {
        const lineStart = line.from
        const lineEnd = line.to
        const text = previewLineText(state, line.from, line.to)
        const heading = text.match(/^(\s{0,3})(#{1,6})(\s+)(.*)$/)
        if (heading) {
          const markerStart = lineStart + (heading[1] ?? "").length
          addMark(
            decorations,
            state,
            markerStart,
            markerStart + (heading[2] ?? "").length,
            activeRange(state, lineStart, lineEnd) ? "cm-live-active-syntax" : "cm-live-syntax-marker"
          )
          addHidden(decorations, state, markerStart, markerStart + (heading[2] ?? "").length + (heading[3] ?? "").length, null, [lineStart, lineEnd])
          const headingTextStart = markerStart + (heading[2] ?? "").length + (heading[3] ?? "").length
          decorations.push(lineDecoration(`cm-live-heading cm-live-heading-${(heading[2] ?? "").length}`).range(lineStart))
          addMark(decorations, state, headingTextStart, lineEnd, `cm-live-heading-text cm-live-heading-text-${(heading[2] ?? "").length}`)
        }

        const list = text.match(/^(\s*)([-+*]|\d+[.)])(\s+)/)
        if (list) {
          const markerStart = lineStart + (list[1] ?? "").length
          addHidden(
            decorations,
            state,
            markerStart,
            markerStart + (list[2] ?? "").length + (list[3] ?? "").length,
            new PreviewWidget("list-marker", (list[2] ?? "").match(/\d/) ? list[2] ?? "" : "•"),
            [lineStart, lineEnd]
          )
          decorations.push(lineDecoration("cm-live-list-item").range(lineStart))
        }

        const quote = text.match(/^(\s{0,3}>\s?)/)
        if (quote) {
          const markerStart = lineStart + (quote[1] ?? "").indexOf(">")
          addMark(
            decorations,
            state,
            markerStart,
            markerStart + 1,
            activeRange(state, lineStart, lineEnd) ? "cm-live-active-syntax" : "cm-live-syntax-marker"
          )
          addHidden(decorations, state, markerStart, markerStart + 1, new PreviewWidget("quote-marker", ">"), [lineStart, lineEnd])
          decorations.push(lineDecoration("cm-live-quote").range(lineStart))
        }

        const directive = projectedSourceSelections.has(state) && text.match(/^ {0,3}:::[^\r\n]*$/)
        if (directive) {
          if (invisibleDirectiveLine(text)) {
            if (activeRange(state, lineStart, lineEnd)) {
              addMark(decorations, state, lineStart, lineEnd, "cm-live-active-syntax")
            } else {
              decorations.push(replaceDecoration().range(lineStart, lineEnd))
            }
          } else {
            addMark(
              decorations,
              state,
              lineStart,
              lineEnd,
              activeRange(state, lineStart, lineEnd) ? "cm-live-active-syntax" : "cm-live-syntax-marker"
            )
          }
        }

        if (line.length <= MAX_LIVE_PREVIEW_LINE_SCAN_CHARS && /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(text)) {
          addHidden(decorations, state, lineStart, lineEnd, new PreviewWidget("rule", ""), [lineStart, lineEnd])
        }
      }
      if (line.number >= state.doc.lines) break
      line = state.doc.line(line.number + 1)
    }
  }

  for (const fence of fences) {
    const { codeProvider, identity } = fenceWidgetContent(state, fence.from, fence.to, fenceCache)
    if (fence.language === "mermaid" && fence.closer) {
      addMermaidFence(decorations, state, fence.from, fence.to, codeProvider, identity)
    } else if (fence.pythonExecutable && fence.closer && !staticPythonFenceStarts.has(fence.opener.from + (fence.opener.match[1] ?? "").length)) {
      addPythonFence(
        decorations,
        state,
        fence.from,
        fence.to,
        codeProvider,
        fence.pythonShowCode,
        identity
      )
    }
  }
}

function addVisibleInlineMarkup(
  decorations: Range<Decoration>[],
  state: EditorState,
  ranges: readonly { readonly from: number; readonly to: number }[],
  fences: readonly VisibleFence[],
  mathWidgetRanges: Set<string>
): void {
  const addSegment = (from: number, to: number): void => {
    if (from >= to) return
    const source = state.doc.sliceString(from, to)
    addInlineMarkup(decorations, state, source, [{ from: 0, to: source.length }], from, true, mathWidgetRanges)
  }

  const addBoundedSegment = (from: number, to: number): void => {
    let segmentStart = from
    let line = state.doc.lineAt(from)
    while (line.from < to) {
      const lineFrom = Math.max(from, line.from)
      const lineTo = Math.min(to, line.to)
      if (lineTo - lineFrom > MAX_LIVE_PREVIEW_MARKUP_SCAN_CHARS) {
        addSegment(segmentStart, lineFrom)
        const head = state.selection.main.head
        const center = head >= lineFrom && head <= lineTo ? head : lineFrom
        const halfWindow = Math.floor(MAX_LIVE_PREVIEW_MARKUP_SCAN_CHARS / 2)
        const scanFrom = Math.max(
          lineFrom,
          Math.min(center - halfWindow, lineTo - MAX_LIVE_PREVIEW_MARKUP_SCAN_CHARS)
        )
        addSegment(scanFrom, scanFrom + MAX_LIVE_PREVIEW_MARKUP_SCAN_CHARS)
        segmentStart = Math.min(to, lineTo + (lineTo < to ? 1 : 0))
      } else if (lineTo - segmentStart > MAX_LIVE_PREVIEW_MARKUP_SCAN_CHARS) {
        addSegment(segmentStart, lineFrom)
        segmentStart = lineFrom
      }
      if (line.number >= state.doc.lines) break
      line = state.doc.line(line.number + 1)
    }
    addSegment(segmentStart, to)
  }

  for (const range of ranges) {
    let cursor = range.from
    for (const fence of fences) {
      if (fence.to <= cursor || fence.from >= range.to) continue
      if (cursor < fence.from) {
        const end = Math.min(fence.from, range.to)
        addBoundedSegment(cursor, end)
      }
      cursor = Math.max(cursor, fence.to)
      if (cursor >= range.to) break
    }
    if (cursor < range.to) {
      addBoundedSegment(cursor, range.to)
    }
  }
}

function mathWidgetParts(source: string): { expression: string; display: boolean } | null {
  let match = /^\\\[([\s\S]+?)\\\]$/.exec(source)
  if (match) return { expression: match[1] ?? "", display: true }
  match = /^\$\$([\s\S]+?)\$\$$/.exec(source)
  if (match) return { expression: match[1] ?? "", display: true }
  match = /^\\\(([^\r\n]+?)\\\)$/.exec(source)
  if (match) return { expression: match[1] ?? "", display: false }
  match = /^\$([^\r\n]+?)\$$/.exec(source)
  if (match) return { expression: match[1] ?? "", display: false }
  return null
}

function addVisibleMathMarkup(
  decorations: Range<Decoration>[],
  state: EditorState,
  ranges: readonly { readonly from: number; readonly to: number }[],
  mathWidgetRanges: Set<string>
): void {
  const tree = syntaxTree(state)
  const seen = new Set<string>()
  for (const range of ranges) {
    tree.iterate({
      from: range.from,
      to: range.to,
      enter(node) {
        if (node.name !== "InlineMath" && node.name !== "BlockMath") return
        if (node.to - node.from > MAX_LIVE_PREVIEW_MARKUP_SCAN_CHARS) return false
        const key = `${node.from}:${node.to}`
        if (seen.has(key)) return false
        seen.add(key)
        if (mathWidgetRanges.has(key)) return false
        const parts = mathWidgetParts(state.doc.sliceString(node.from, node.to))
        if (!parts) return false
        mathWidgetRanges.add(key)
        const widget = new PreviewWidget(parts.display ? "math-display" : "math", parts.expression.trim())
        addHidden(decorations, state, node.from, node.to, widget, [node.from, node.to])
        return false
      }
    })
  }
}

function concealProjectedComments(
  decorations: Range<Decoration>[],
  state: EditorState,
  baseOffset: number,
  ranges: readonly { readonly from: number; readonly to: number }[]
): void {
  for (const range of ranges) {
    const from = baseOffset + range.from
    const to = baseOffset + range.to
    if (activeRange(state, from, to)) {
      decorations.push(markDecoration("cm-live-active-syntax").range(from, to))
    } else {
      decorations.push(markDecoration("cm-live-syntax-marker").range(from, to))
      let line = state.doc.lineAt(from)
      while (line.from < to) {
        const segmentFrom = Math.max(from, line.from)
        const segmentTo = Math.min(to, line.to)
        if (segmentFrom < segmentTo) decorations.push(replaceDecoration().range(segmentFrom, segmentTo))
        if (line.to >= to || line.number >= state.doc.lines) break
        line = state.doc.line(line.number + 1)
      }
    }
  }
}

function concealSyntaxTreeComments(
  decorations: Range<Decoration>[],
  state: EditorState,
  range: { readonly from: number; readonly to: number }
): void {
  const comments: Array<{ from: number; to: number }> = []
  syntaxTree(state).iterate({
    from: range.from,
    to: range.to,
    enter(node) {
      if (node.name !== "Comment") return
      comments.push({ from: node.from - range.from, to: node.to - range.from })
      return false
    }
  })
  concealProjectedComments(decorations, state, range.from, comments)
}

function addVisibleRangeDecorations(
  decorations: Range<Decoration>[],
  state: EditorState,
  range: { readonly from: number; readonly to: number },
  fenceCache?: LivePreviewFenceCache
): void {
  if (range.to - range.from > MAX_LIVE_PREVIEW_COMMENT_PROJECTION_CHARS) {
    // CodeMirror exposes a whole logical line as visible even when the line is
    // enormous. Use its already-built comment nodes to hide comments without
    // slicing and rescanning the full line on every cursor or viewport update.
    concealSyntaxTreeComments(decorations, state, range)
    const visible = [range]
    const fences = visibleFences(state, visible)
    addVisibleBlockMarkup(decorations, state, visible, fences, fenceCache)
    const mathWidgetRanges = new Set<string>()
    addVisibleMathMarkup(decorations, state, visible, mathWidgetRanges)
    addVisibleInlineMarkup(decorations, state, visible, fences, mathWidgetRanges)
    addSyntaxTreeHints(decorations, state, visible)
    return
  }

  const source = state.doc.sliceString(range.from, range.to)
  if (!source.includes("<!--")) {
    const visible = [range]
    const fences = visibleFences(state, visible)
    addVisibleBlockMarkup(decorations, state, visible, fences, fenceCache)
    const mathWidgetRanges = new Set<string>()
    addVisibleMathMarkup(decorations, state, visible, mathWidgetRanges)
    addVisibleInlineMarkup(decorations, state, visible, fences, mathWidgetRanges)
    addSyntaxTreeHints(decorations, state, visible)
    return
  }

  const projection = projectMarkdownComments(source)
  if (projection.text === source && projection.removedRanges.length === 0) {
    const visible = [range]
    const fences = visibleFences(state, visible)
    addVisibleBlockMarkup(decorations, state, visible, fences, fenceCache)
    const mathWidgetRanges = new Set<string>()
    addVisibleMathMarkup(decorations, state, visible, mathWidgetRanges)
    addVisibleInlineMarkup(decorations, state, visible, fences, mathWidgetRanges)
    addSyntaxTreeHints(decorations, state, visible)
    return
  }

  const currentLanguage = state.facet(language)
  const selections = state.selection.ranges.map((selection) => {
    const start = Math.max(range.from, Math.min(range.to, selection.from)) - range.from
    const end = Math.max(range.from, Math.min(range.to, selection.to)) - range.from
    const projectedFrom = projection.projectedOffset(start)
    const projectedTo = projection.projectedOffset(end)
    const collapsedByComment = projectedFrom === projectedTo && (
      selection.from === selection.to
        ? projection.isRemovedOffset(start)
        : projection.removedRanges.some(removed => start < removed.to && end > removed.from)
    )
    return { from: selection.from, to: selection.to, projectedFrom, projectedTo, collapsedByComment }
  })
  const projectedSelections = selections.filter(selection => !selection.collapsedByComment)
    .map(selection => EditorSelection.range(selection.projectedFrom, selection.projectedTo))
  const projectedState = EditorState.create({
    doc: projection.text,
    selection: projectedSelections.length ? EditorSelection.create(projectedSelections) : EditorSelection.cursor(0),
    extensions: currentLanguage ? [currentLanguage.extension] : []
  })
  projectedSourceSelections.set(projectedState, {
    baseOffset: range.from,
    projection,
    selections: selections.filter(selection => selection.collapsedByComment)
      .map(({ from, to, projectedFrom, projectedTo }) => ({ from, to, projectedFrom, projectedTo }))
  })
  ensureSyntaxTree(projectedState, projectedState.doc.length, 100)
  const projectedRanges = [{ from: 0, to: projectedState.doc.length }]
  const projectedDecorations: Range<Decoration>[] = []
  const mathWidgetRanges = new Set<string>()
  const fences = visibleFences(projectedState, projectedRanges)
  const staticPythonFenceStarts = new Set(commentSplicedPythonFenceOffsets(source, projection)
    .map(offset => projection.projectedOffset(offset)))
  addVisibleBlockMarkup(projectedDecorations, projectedState, projectedRanges, fences, undefined, staticPythonFenceStarts)
  addVisibleMathMarkup(projectedDecorations, projectedState, projectedRanges, mathWidgetRanges)
  addVisibleInlineMarkup(projectedDecorations, projectedState, projectedRanges, fences, mathWidgetRanges)
  addSyntaxTreeHints(projectedDecorations, projectedState, projectedRanges)

  const widgetReplacementRanges: Array<{ from: number; to: number }> = []
  for (const decoration of projectedDecorations) {
    if (decoration.from === decoration.to) {
      const local = projection.originalOffset(decoration.from, "start")
      const absolute = range.from + local
      const position = lineDecorations.has(decoration.value)
        ? state.doc.lineAt(absolute).from
        : absolute
      decorations.push(decoration.value.range(position))
      continue
    }

    const originalRanges = projection.originalRanges(decoration.from, decoration.to)
    if (decoration.value.spec.widget && originalRanges.length !== 1) {
      const widget = decoration.value.spec.widget
      if (widget instanceof PreviewWidget && widget.kind === "syntax") {
        for (const original of originalRanges) {
          const from = range.from + original.from
          const to = range.from + original.to
          decorations.push(markDecoration("cm-live-syntax-marker").range(from, to))
          decorations.push(replaceDecoration().range(from, to))
        }
      } else if (originalRanges.length > 0) {
        const from = range.from + originalRanges[0]!.from
        const to = range.from + originalRanges.at(-1)!.to
        decorations.push(decoration.value.range(from, to))
        widgetReplacementRanges.push({ from, to })
      }
      continue
    }
    for (const original of originalRanges) {
      decorations.push(decoration.value.range(range.from + original.from, range.from + original.to))
    }
  }

  widgetReplacementRanges.sort((left, right) => left.from - right.from)
  let replacementIndex = 0
  for (const removed of projection.removedRanges) {
    const from = range.from + removed.from
    const to = range.from + removed.to
    while (widgetReplacementRanges[replacementIndex] && widgetReplacementRanges[replacementIndex]!.to <= from) {
      replacementIndex += 1
    }
    const replacement = widgetReplacementRanges[replacementIndex]
    if (replacement && replacement.from <= from && to <= replacement.to) continue
    concealProjectedComments(decorations, state, range.from, [removed])
  }
}

function buildDecorations(
  state: EditorState,
  enabled: boolean,
  visibleRanges: readonly { readonly from: number; readonly to: number }[],
  fenceCache?: LivePreviewFenceCache
): { decorations: DecorationSet; atomic: DecorationSet; error: string | null } {
  if (!enabled) {
    const activeFence = findExecutablePythonFenceAt(state, state.selection.main.head, { includeCode: false })
    if (activeFence) {
      const { codeProvider, identity } = fenceWidgetContent(state, activeFence.from, activeFence.to, fenceCache)
      const controlWidget = Decoration.widget({
        widget: new PreviewWidget("python-controls", "", {
          showCode: String(activeFence.showCode),
          from: String(activeFence.from),
          to: String(activeFence.to)
        }, codeProvider, identity),
        side: 1,
        block: true
      }).range(activeFence.to)
      return { decorations: Decoration.set([controlWidget], true), atomic: Decoration.none, error: null }
    }
    return { decorations: Decoration.none, atomic: Decoration.none, error: null }
  }

  try {
    const ranges = normalizedVisibleRanges(state, visibleRanges)
    if (ranges.length === 0) return { decorations: Decoration.none, atomic: Decoration.none, error: null }
    const decorations: Range<Decoration>[] = []
    for (const range of ranges) addVisibleRangeDecorations(decorations, state, range, fenceCache)
    const set = Decoration.set(decorations, true)
    const atomic = Decoration.set(decorations.filter((range) => range.value.spec.widget && range.from < range.to), true)
    return { decorations: set, atomic, error: null }
  } catch (error) {
    return {
      decorations: Decoration.none,
      atomic: Decoration.none,
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

export interface LivePreviewValue {
  enabled: boolean;
  error: string | null;
}

export const livePreviewField = StateField.define<LivePreviewValue>({
  create() {
    return { enabled: true, error: null }
  },
  update(value, transaction) {
    let enabled = value.enabled
    let error = value.error
    for (const effect of transaction.effects) {
      if (effect.is(livePreviewMode)) enabled = Boolean(effect.value)
      if (effect.is(livePreviewError)) error = effect.value
    }
    return enabled === value.enabled && error === value.error ? value : { enabled, error }
  },
  provide: () => [
    EditorView.domEventHandlers({
      keydown(event, view) {
        if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key === "Enter") {
          if (runActivePythonFence(view)) {
            event.preventDefault()
            return true
          }
        }
        return false
      }
    })
  ]
})

// Replacements that hide line breaks and block widgets must be supplied by a
// direct decoration field. ViewPlugin decorations are computed after the
// viewport is known and cannot safely change the editor's vertical layout.
const livePreviewLayoutField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    let next = transaction.docChanged ? value.map(transaction.changes) : value
    for (const effect of transaction.effects) {
      if (effect.is(livePreviewLayoutEffect)) next = effect.value
    }
    return next
  },
  provide: (field) => EditorView.decorations.from(field)
})

// During reconfiguration a new state field is created before mode effects
// are applied. Paper always needs visual markup, even when the previous
// compartment was Source.
export function paperDecorations(state: EditorState, ranges = [{ from: 0, to: state.doc.length }]) {
  return buildDecorations(state, true, ranges).decorations
}

export function buildLivePreviewDecorations(
  state: EditorState,
  ranges: readonly { readonly from: number; readonly to: number }[] = [{ from: 0, to: state.doc.length }],
  fenceCache?: LivePreviewFenceCache
): { decorations: DecorationSet; atomic: DecorationSet; error: string | null } {
  return buildDecorations(state, state.field(livePreviewField, false)?.enabled ?? true, ranges, fenceCache)
}

class LivePreviewDecorations {
  decorations: DecorationSet = Decoration.none
  layout: DecorationSet = Decoration.none
  atomic: DecorationSet = Decoration.none
  pendingError: string | null | undefined
  errorVersion = 0
  layoutVersion = 0
  destroyed = false
  fenceCache: LivePreviewFenceCache = new Map()
  private visibleRangeKey = ""

  constructor(view: EditorView) {
    this.layout = view.state.field(livePreviewLayoutField, false) ?? Decoration.none
    this.rebuild(view)
  }

  update(update: ViewUpdate): void {
    if (update.docChanged) {
      rebaseLivePreviewFenceCache(this.fenceCache, update.changes, update.state.doc)
      rebasePendingPythonFenceRuns(update.view, update.changes)
    }
    const previousEnabled = update.startState.field(livePreviewField, false)?.enabled ?? true
    const enabled = update.state.field(livePreviewField, false)?.enabled ?? true
    const forceRebuild = update.transactions.some((transaction) =>
      transaction.effects.some((effect) => effect.is(pythonFenceRunEffect))
    )
    const layoutPublished = update.transactions.some((transaction) =>
      transaction.effects.some((effect) => effect.is(livePreviewLayoutEffect))
    )
    // Block math decorations change CodeMirror geometry; reacting to the
    // viewport change caused by publishing those same decorations loops.
    const viewportChanged = enabled && !layoutPublished && update.viewportChanged &&
      visibleRangesKey(update.view.visibleRanges) !== this.visibleRangeKey
    if (
      update.docChanged ||
      update.selectionSet ||
      previousEnabled !== enabled ||
      forceRebuild ||
      syntaxTree(update.startState) !== syntaxTree(update.state) ||
      viewportChanged
    ) {
      this.rebuild(update.view)
    }
  }

  private rebuild(view: EditorView): void {
    const enabled = view.state.field(livePreviewField, false)?.enabled ?? true
    this.visibleRangeKey = enabled ? visibleRangesKey(view.visibleRanges) : ""
    const result = buildDecorations(view.state, enabled, enabled ? view.visibleRanges : [], this.fenceCache)
    const inlineRanges: Range<Decoration>[] = []
    const layoutRanges: Range<Decoration>[] = []
    result.decorations.between(0, view.state.doc.length, (from, to, decoration) => {
      const replacesLineBreaks = decoration.spec[LIVE_PREVIEW_REPLACEMENT] === true && from < to &&
        view.state.doc.sliceString(from, to).includes("\n")
      const range = { from, to, value: decoration }
      if (decoration.spec.block === true || replacesLineBreaks) layoutRanges.push(range)
      else inlineRanges.push(range)
    })
    this.decorations = Decoration.set(inlineRanges, true)
    const layout = Decoration.set(layoutRanges, true)
    if (!RangeSet.eq([this.layout], [layout])) {
      this.layout = layout
      this.publishLayout(view, layout)
    }
    this.atomic = result.atomic
    this.publishError(view, result.error)
  }

  private publishLayout(view: EditorView, layout: DecorationSet): void {
    const version = ++this.layoutVersion
    queueMicrotask(() => {
      if (this.destroyed || version !== this.layoutVersion) return
      const current = view.state.field(livePreviewLayoutField, false)
      if (!current || RangeSet.eq([current], [layout])) return
      view.dispatch({ effects: livePreviewLayoutEffect.of(layout) })
    })
  }

  private publishError(view: EditorView, error: string | null): void {
    const current = view.state.field(livePreviewField, false)?.error ?? null
    if (current === error) {
      this.pendingError = undefined
      this.errorVersion += 1
      return
    }
    if (this.pendingError === error) return
    this.pendingError = error
    const version = ++this.errorVersion
    queueMicrotask(() => {
      if (this.destroyed || version !== this.errorVersion || !view.dom.isConnected) return
      this.pendingError = undefined
      const actual = view.state.field(livePreviewField, false)?.error ?? null
      if (actual !== error) view.dispatch({ effects: livePreviewError.of(error) })
    })
  }

  destroy(): void {
    this.destroyed = true
    this.errorVersion += 1
    this.layoutVersion += 1
    this.pendingError = undefined
  }
}

export const livePreviewDecorationsPlugin = ViewPlugin.fromClass(LivePreviewDecorations, {
  decorations: (value) => value.decorations
})

export const livePreviewViewExtension: Extension = [
  livePreviewLayoutField,
  livePreviewDecorationsPlugin,
  EditorView.atomicRanges.of((view) => view.plugin(livePreviewDecorationsPlugin)?.atomic ?? Decoration.none)
]
