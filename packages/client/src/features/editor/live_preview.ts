import { EditorSelection, EditorState, StateEffect, StateField } from "@codemirror/state"
import type { Range } from "@codemirror/state"
import { ensureSyntaxTree, language, syntaxTree } from "@codemirror/language"
import { Decoration, EditorView, WidgetType } from "@codemirror/view"
import type { DecorationSet } from "@codemirror/view"
import { MERMAID_ERROR_CLASS, renderMermaidSvg } from "./mermaid_runtime.js"
import { mountPythonExecutionResult, normalizePythonCode, runPythonCode } from "./python_runtime.js"
import { parsePythonFenceInfo, projectMarkdownComments } from "@elef/work-model/document-map"

export const livePreviewMode = StateEffect.define<boolean>()
export const pythonFenceRunEffect = StateEffect.define<number>()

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

function renderLiveMath(element: HTMLElement, value: string, displayMode: boolean): void {
  loadKatex().then(
    (katex) => {
      if (!element.isConnected) return
      try {
        element.innerHTML = katex.renderToString(value, {
          displayMode,
          throwOnError: true,
          output: "mathml"
        })
      } catch (_error) {
        element.classList.add("math-error")
        element.textContent = value
      }
    },
    () => {
      if (!element.isConnected) return
      element.classList.add("math-error")
      element.textContent = value
    }
  )
}

class PreviewWidget extends WidgetType {
  kind: string;
  value: string;
  attributes: Record<string, string>;

  constructor(kind: string, value: string, attributes: Record<string, string> = {}) {
    super()
    this.kind = kind
    this.value = value
    this.attributes = attributes
  }

  eq(other: PreviewWidget) {
    return other.kind === this.kind && other.value === this.value && JSON.stringify(other.attributes) === JSON.stringify(this.attributes)
  }

  toDOM() {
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
      if (assetDigest && assetBaseUrl) image.src = `${assetBaseUrl}/${assetDigest}`
      else if (assetDigest && uploadUrl) image.src = `${uploadUrl}/${assetDigest}`
      else if (assetBaseUrl && source.startsWith("images/")) {
        image.src = `${assetBaseUrl}/path/${source.split("/").map(encodeURIComponent).join("/")}`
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
      // Mermaid resolves asynchronously, so the placeholder renders
      // synchronously and the SVG is swapped in once it arrives.
      const diagram = document.createElement("div")
      diagram.className = "cm-live-widget cm-live-widget-mermaid"
      diagram.setAttribute("aria-label", this.value)
      renderMermaidSvg(this.value, diagram).then(
        (svg) => {
          if (diagram.isConnected) diagram.innerHTML = svg
        },
        () => {
          if (!diagram.isConnected) return
          diagram.classList.add(MERMAID_ERROR_CLASS)
          diagram.setAttribute("title", "Invalid Mermaid diagram")
          diagram.textContent = this.value
        }
      )
      return diagram
    }

    if (this.kind === "python") {
      const showCode = this.attributes.showCode === "true"
      const block = document.createElement("div")
      block.className = `cm-live-widget cm-live-widget-python elef-python-block${showCode ? " elef-python-show-code" : ""}`
      block.setAttribute("aria-label", this.value)
      if (showCode) {
        const pre = document.createElement("pre")
        pre.className = "elef-python-code"
        const codeEl = document.createElement("code")
        codeEl.className = "highlight python"
        codeEl.textContent = this.value
        pre.appendChild(codeEl)
        block.appendChild(pre)
      }
      const output = document.createElement("div")
      output.className = "elef-python-output"
      block.appendChild(output)
      runPythonCode(this.value, block).then((result) => {
        if (block.isConnected) mountPythonExecutionResult(block, result)
      })
      return block
    }

    if (this.kind === "python-controls") {
      const panel = document.createElement("div")
      panel.className = "cm-live-widget cm-live-widget-python-controls elef-python-editor-controls"
      panel.dataset.pythonCode = this.value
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
        const codeToRun = panel.dataset.pythonCode ?? this.value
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
      if (this.attributes.autorun === "true") {
        runPythonCode(this.value, panel).then((result) => {
          if (panel.isConnected) mountPythonExecutionResult(panel, result)
        })
      }
      return panel
    }

    const element = document.createElement("span")
    element.className = `cm-live-widget cm-live-widget-${this.kind}${this.kind === "quote-marker" ? " cm-live-syntax-marker" : ""}`
    if (this.kind === "math" || this.kind === "math-display") {
      // Synchronous TeX placeholder; MathML swaps in once KaTeX arrives
      // (preloaded at idle after open, so no flash in practice).
      element.setAttribute("aria-label", this.value)
      element.textContent = this.value
      renderLiveMath(element, this.value, this.kind === "math-display")
      return element
    }
    element.textContent = this.value
    return element
  }

  ignoreEvent() {
    return false
  }
}

const replaceDecoration = (widget: WidgetType | null = null) => Decoration.replace({ ...(widget ? { widget } : {}), inclusive: false })
const markDecoration = (className: string) => Decoration.mark({ class: className })
const lineDecorationValues = new WeakSet<object>()
const lineDecoration = (className: string) => {
  const decoration = Decoration.line({ class: className })
  lineDecorationValues.add(decoration)
  return decoration
}

type SelectionState = {
  selection: { ranges: readonly { from: number; to: number }[] }
  sourceSelection?: readonly { from: number; to: number; projectedFrom: number; projectedTo: number }[]
  originalRanges?: (from: number, to: number) => Array<{ from: number; to: number }>
}

type ProjectionState = SelectionState & {
  sliceDoc(from: number, to: number): string
  originalRanges(from: number, to: number): Array<{ from: number; to: number }>
  hasOnlyWhitespaceBeforeOnSourceLine(offset: number): boolean
  hasCommentEndingOnSourceLineBefore(offset: number): boolean
  isRemovedOffset(offset: number): boolean
}

function activeRange(state: SelectionState, from: number, to: number): boolean {
  const projectedSelectionIsActive = state.selection.ranges.some((range) => {
    const cursor = range.from === range.to
      ? range.from >= from && range.from <= to
      : range.from < to && range.to > from
    return cursor
  })
  if (projectedSelectionIsActive || !state.sourceSelection?.length || !state.originalRanges) return projectedSelectionIsActive
  const sourceSelectionOverlaps = state.sourceSelection.some(range =>
    range.projectedFrom <= to && range.projectedTo >= from
  )
  if (!sourceSelectionOverlaps) return false

  const originalRanges = state.originalRanges(from, to)
  const originalStart = originalRanges[0]?.from
  const originalEnd = originalRanges.at(-1)?.to
  if (originalStart === undefined || originalEnd === undefined) return false
  return state.sourceSelection.some((range) => range.from > originalStart && range.from < originalEnd)
}

function safeUrl(url: string): boolean {
  return /^(?:https?:|mailto:|tel:|#|\/|\.\.?\/|[^:]*$)/i.test(url)
}

function addHidden(decorations: Range<Decoration>[], state: ProjectionState, from: number, to: number, widget: WidgetType | null = null, context: [number, number] | null = null): void {
  if (from >= to) return
  const [activeFrom = from, activeTo = to] = context || [from, to]
  if (activeRange(state, activeFrom, activeTo)) {
    decorations.push(markDecoration("cm-live-active-syntax").range(from, to))
    return
  }
  decorations.push(markDecoration("cm-live-syntax-marker").range(from, to))
  decorations.push(replaceDecoration(widget || new PreviewWidget("syntax", state.sliceDoc(from, to))).range(from, to))
}

// These decorations are stored on a StateField and provided directly, which
// lets comment-only blocks collapse along with their line breaks.
function concealSourceRange(decorations: Range<Decoration>[], state: SelectionState, from: number, to: number): void {
  if (from >= to) return
  if (activeRange(state, from, to)) {
    decorations.push(markDecoration("cm-live-active-syntax").range(from, to))
    return
  }
  decorations.push(markDecoration("cm-live-syntax-marker").range(from, to))
  decorations.push(replaceDecoration().range(from, to))
}

function addMark(decorations: Range<Decoration>[], state: SelectionState, from: number, to: number, className: string): void {
  if (from >= to) return
  decorations.push(markDecoration(className).range(from, to))
}

function markdownFenceMatch(line: string): RegExpMatchArray | null {
  const match = line.match(/^(\s{0,3})(`{3,}|~{3,})(.*)$/)
  if (match?.[2]?.startsWith("`") && (match[3] ?? "").includes("`")) return null
  return match
}

function inlineRangesOutsideFences(source: string): Array<{ from: number; to: number }> {
  const ranges: Array<{ from: number; to: number }> = []
  let offset = 0
  let rangeStart = 0
  let fence: { marker: string; length: number } | null = null

  source.split("\n").forEach((line) => {
    const lineStart = offset
    const lineEnd = lineStart + line.length
    const match = markdownFenceMatch(line)

    if (fence) {
      const closer = match?.[2] ?? ""
      const info = match?.[3] ?? ""
      if (match && fence.marker === closer[0] && closer.length >= fence.length && info.trim() === "") {
        fence = null
        rangeStart = lineEnd + (lineEnd < source.length ? 1 : 0)
      }
    } else if (match) {
      if (rangeStart < lineStart) ranges.push({ from: rangeStart, to: lineStart })
      fence = { marker: match[2]?.[0] ?? "", length: (match[2] ?? "").length }
    }

    offset = lineEnd + 1
  })

  if (rangeStart < source.length) ranges.push({ from: rangeStart, to: source.length })
  return ranges
}

function addInlineMarkup(decorations: Range<Decoration>[], state: ProjectionState, source: string, ranges: Array<{ from: number; to: number }>): void {
  for (const range of ranges) {
    const segment = source.slice(range.from, range.to)
    const absolute = (offset: number): number => range.from + offset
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

    const mathPattern = /(?<!\\)\\\[([\s\S]+?)\\\]|(?<!\\)\$\$([\s\S]+?)\$\$|(?<!\\)\\\(([^\r\n]+?)\\\)|(?<!\$)\$(?!\s)(.+?)(?<!\s)\$(?!\$)/gs
    for (const match of segment.matchAll(mathPattern)) {
      const from = absolute(match.index ?? 0)
      const to = from + (match[0] ?? "").length
      if (overlapsCode(from, to)) continue
      const expression = match[1] ?? match[2] ?? match[3] ?? match[4] ?? ""
      const isDisplay = match[1] !== undefined || match[2] !== undefined
      const widget = new PreviewWidget(isDisplay ? "math-display" : "math", expression.trim())
      addHidden(decorations, state, from, to, widget, [from, to])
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

function addMermaidFence(decorations: Range<Decoration>[], state: ProjectionState, from: number, to: number, fencedSource: string): void {
  const diagramSource = fencedDiagramSource(fencedSource)
  if (from >= to || !diagramSource.trim()) return
  if (activeRange(state, from, to)) {
    decorations.push(markDecoration("cm-live-active-syntax").range(from, to))
    return
  }
  decorations.push(markDecoration("cm-live-syntax-marker").range(from, to))
  decorations.push(
    Decoration.replace({ widget: new PreviewWidget("mermaid", diagramSource), block: true }).range(from, to)
  )
}

function addPythonFence(
  decorations: Range<Decoration>[],
  state: ProjectionState,
  from: number,
  to: number,
  fencedSource: string,
  showCode: boolean
): void {
  const pythonSource = fencedDiagramSource(fencedSource)
  if (from >= to || !pythonSource.trim()) return
  if (activeRange(state, from, to)) {
    decorations.push(markDecoration("cm-live-active-syntax").range(from, to))
    decorations.push(
      Decoration.widget({
        widget: new PreviewWidget("python-controls", pythonSource, { showCode: String(showCode) }),
        side: 1,
        block: true
      }).range(to)
    )
    return
  }
  decorations.push(markDecoration("cm-live-syntax-marker").range(from, to))
  decorations.push(
    Decoration.replace({
      widget: new PreviewWidget("python", pythonSource, { showCode: String(showCode) }),
      block: true
    }).range(from, to)
  )
}

export interface ExecutablePythonFenceRange {
  from: number
  to: number
  code: string
  showCode: boolean
}

export function findExecutablePythonFenceAt(state: EditorState, pos: number): ExecutablePythonFenceRange | null {
  const projection = projectMarkdownComments(state.doc.toString())
  const source = projection.text
  const lines = source.split("\n")
  let offset = 0
  let fence: { marker: string; length: number; start: number; executable: boolean; showCode: boolean } | null = null

  for (const line of lines) {
    const lineStart = offset
    const lineEnd = lineStart + line.length
    const fenceMatch = markdownFenceMatch(line)
    if (fenceMatch) {
      if (!fence) {
        const py = parsePythonFenceInfo(fenceMatch[3] ?? "")
        fence = {
          marker: fenceMatch[2]?.[0] ?? "",
          length: (fenceMatch[2] ?? "").length,
          start: lineStart,
          executable: py.executable &&
            !projection.hasCommentEndingOnSourceLineBefore(lineEnd) &&
            projection.hasOnlyWhitespaceBeforeOnSourceLine(lineStart + (fenceMatch[1] ?? "").length),
          showCode: py.showCode
        }
      } else if (
        fence.marker === fenceMatch[2]?.[0] &&
        (fenceMatch[2] ?? "").length >= fence.length &&
        (fenceMatch[3] ?? "").trim() === ""
      ) {
        const originalFenceStart = projection.originalOffset(fence.start, "start")
        const originalLineEnd = projection.originalOffset(lineEnd, "after")
        if (fence.executable && pos >= originalFenceStart && pos <= originalLineEnd) {
          return {
            from: originalFenceStart,
            to: originalLineEnd,
            code: fencedDiagramSource(source.slice(fence.start, lineEnd)),
            showCode: fence.showCode
          }
        }
        fence = null
      }
    }
    offset = lineEnd + 1
  }
  return null
}

export function runActivePythonFence(view: EditorView): boolean {
  const head = view.state.selection.main.head
  const fence = findExecutablePythonFenceAt(view.state, head)
  if (!fence || !fence.code.trim()) return false
  const normalizedTarget = normalizePythonCode(fence.code)
  runPythonCode(fence.code, view.dom, { force: true }).then((result) => {
    const controls = view.dom.querySelectorAll<HTMLElement>(".elef-python-editor-controls")
    controls.forEach((panel) => {
      if (normalizePythonCode(panel.dataset.pythonCode ?? "") === normalizedTarget) {
        mountPythonExecutionResult(panel, result)
      }
    })
    view.dom.dispatchEvent(
      new CustomEvent("elef:python-fence-run", {
        bubbles: true,
        detail: { code: fence.code, result }
      })
    )
    if (view.dom.isConnected) {
      view.dispatch({ effects: pythonFenceRunEffect.of(Date.now()) })
    }
  })
  return true
}

function addBlockMarkup(decorations: Range<Decoration>[], state: ProjectionState, source: string): void {
  const lines = source.split("\n")
  let offset = 0
  let fence: { marker: string; length: number; start: number; language: string; pythonExecutable: boolean; pythonShowCode: boolean } | null = null

  lines.forEach((line, index) => {
    const lineStart = offset
    const lineEnd = lineStart + line.length
    const fenceMatch = markdownFenceMatch(line)
    if (fenceMatch) {
      if (!fence) {
        const pyInfo = parsePythonFenceInfo(fenceMatch[3] ?? "")
        const pythonFenceIndent = lineStart + (fenceMatch[1] ?? "").length
        fence = {
          marker: fenceMatch[2]?.[0] ?? "",
          length: (fenceMatch[2] ?? "").length,
          start: lineStart,
          language: fenceLanguage(fenceMatch[3] ?? ""),
          pythonExecutable: pyInfo.executable &&
            !state.hasCommentEndingOnSourceLineBefore(pythonFenceIndent) &&
            !state.hasCommentEndingOnSourceLineBefore(lineEnd) &&
            state.hasOnlyWhitespaceBeforeOnSourceLine(pythonFenceIndent),
          pythonShowCode: pyInfo.showCode
        }
        // A Mermaid or executable Python fence becomes a single block widget once its closing
        // fence arrives, so nothing inside it is decorated line by line.
        if (fence.language === "mermaid" || fence.pythonExecutable) {
          offset = lineEnd + 1
          return
        }
        addHidden(
          decorations,
          state,
          lineStart + (fenceMatch[1] ?? "").length,
          lineStart + (fenceMatch[1] ?? "").length + (fenceMatch[2] ?? "").length,
          null,
          [lineStart, lineEnd]
        )
        if ((fenceMatch[3] ?? "").trim()) addHidden(decorations, state, lineStart + line.length - (fenceMatch[3] ?? "").length, lineEnd, null, [lineStart, lineEnd])
        decorations.push(lineDecoration("cm-live-code-fence").range(lineStart))
      } else if (fence.marker === fenceMatch[2]?.[0] && (fenceMatch[2] ?? "").length >= fence.length && (fenceMatch[3] ?? "").trim() === "") {
        if (fence.language === "mermaid") {
          addMermaidFence(decorations, state, fence.start, lineEnd, source.slice(fence.start, lineEnd))
          fence = null
          offset = lineEnd + 1
          return
        }
        if (fence.pythonExecutable) {
          addPythonFence(decorations, state, fence.start, lineEnd, source.slice(fence.start, lineEnd), fence.pythonShowCode)
          fence = null
          offset = lineEnd + 1
          return
        }
        addHidden(decorations, state, lineStart + (fenceMatch[1] ?? "").length, lineStart + line.length, null, [lineStart, lineEnd])
        decorations.push(lineDecoration("cm-live-code-fence").range(lineStart))
        fence = null
      }
      offset = lineEnd + 1
      return
    }

    if (fence) {
      if (fence.language !== "mermaid" && !fence.pythonExecutable) {
        decorations.push(lineDecoration("cm-live-code-line").range(lineStart))
      }
      offset = lineEnd + 1
      return
    }

    const heading = line.match(/^(\s{0,3})(#{1,6})(\s+)(.*)$/)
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
      offset = lineEnd + 1
      return
    }

    const list = line.match(/^(\s*)([-+*]|\d+[.)])(\s+)/)
    if (list) {
      const markerStart = lineStart + (list[1] ?? "").length
      addHidden(
        decorations,
        state,
        markerStart,
        markerStart + (list[2] ?? "").length + (list[3] ?? "").length,
        new PreviewWidget("list-marker", (list[2] ?? "").match(/\d/) ? "1." : "•"),
        [lineStart, lineEnd]
      )
      decorations.push(lineDecoration("cm-live-list-item").range(lineStart))
    }

    const quote = line.match(/^(\s*>\s?)/)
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

    if (line.match(/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/)) {
      addHidden(decorations, state, lineStart, lineEnd, new PreviewWidget("rule", ""), [lineStart, lineEnd])
    }

    if (index < lines.length - 1) offset = lineEnd + 1
  })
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
  activityState: SelectionState,
  tree: ReturnType<typeof syntaxTree> | null
): void {
  // The Markdown parser is the authority for fenced regions and inline node
  // boundaries. Regex projections above are intentionally conservative; this
  // traversal adds the same styling to parser-recognized nodes without
  // hiding unknown syntax. If the bounded parse timed out, regex projections
  // still provide the conservative hints and the partial syntax tree is
  // deliberately ignored.
  if (!tree) return
  tree.iterate({
    enter(node) {
      if (node.name === "Blockquote") {
        decorations.push(lineDecoration("cm-live-quote").range(node.from))
      } else if (node.name === "ElefMetadata") {
        if (!invisibleDirectiveLine(state.sliceDoc(node.from, node.to))) {
          addMark(
            decorations,
            state,
            node.from,
            node.to,
            activeRange(activityState, node.from, node.to) ? "cm-live-active-syntax" : "cm-live-syntax-marker"
          )
          return
        }
        // Invisible directives occupy no reader output, so inactive lines
        // collapse entirely (including their line break); entering the line
        // reveals the source in place.
        let to = node.to
        const breakAfter = state.sliceDoc(to, to + 2)
        if (breakAfter.startsWith("\r\n")) to += 2
        else if (breakAfter.startsWith("\n")) to += 1
        if (activeRange(activityState, node.from, to)) {
          addMark(decorations, state, node.from, node.to, "cm-live-active-syntax")
        } else {
          decorations.push(Decoration.replace({}).range(node.from, to))
        }
      }
    }
  })
}

function buildDecorations(state: EditorState, enabled: boolean): { decorations: DecorationSet; atomic: DecorationSet; error: string | null } {
  if (!enabled) {
    const activeFence = findExecutablePythonFenceAt(state, state.selection.main.head)
    if (activeFence && activeFence.code.trim()) {
      const controlWidget = Decoration.widget({
        widget: new PreviewWidget("python-controls", activeFence.code, { showCode: String(activeFence.showCode) }),
        side: 1,
        block: true
      }).range(activeFence.to)
      return { decorations: Decoration.set([controlWidget], true), atomic: Decoration.none, error: null }
    }
    return { decorations: Decoration.none, atomic: Decoration.none, error: null }
  }

  try {
    const originalSource = state.doc.toString()
    const projection = projectMarkdownComments(originalSource)
    const source = projection.text
    const selections = state.selection.ranges.map(range => {
      const projectedFrom = projection.projectedOffset(range.from)
      const projectedTo = projection.projectedOffset(range.to)
      const collapsedByComment = projectedFrom === projectedTo && (
        range.from === range.to
          ? projection.isRemovedOffset(range.from)
          : projection.removedRanges.some(removed => range.from < removed.to && range.to > removed.from)
      )
      return { ...range, anchor: range.anchor, head: range.head, projectedFrom, projectedTo, collapsedByComment }
    })
    const projectedState: ProjectionState = {
      selection: {
        ranges: selections
          .filter(range => !range.collapsedByComment)
          .map(range => ({ from: range.projectedFrom, to: range.projectedTo }))
      },
      sourceSelection: selections
        .filter(range => range.collapsedByComment)
        .map(range => ({
          from: range.from,
          to: range.to,
          projectedFrom: range.projectedFrom,
          projectedTo: range.projectedTo
        })),
      sliceDoc(from, to) {
        return state.sliceDoc(
          projection.originalOffset(from, "start"),
          projection.originalOffset(to, "before")
        )
      },
      originalRanges: projection.originalRanges,
      hasOnlyWhitespaceBeforeOnSourceLine: projection.hasOnlyWhitespaceBeforeOnSourceLine,
      hasCommentEndingOnSourceLineBefore: projection.hasCommentEndingOnSourceLineBefore,
      isRemovedOffset: projection.isRemovedOffset
    }
    const syntaxSelectionRanges = selections
      .filter(range => !range.collapsedByComment)
      .map(range => EditorSelection.range(
        projection.projectedOffset(range.anchor),
        projection.projectedOffset(range.head)
      ))
    const currentLanguage = state.facet(language)
    const syntaxState = source !== originalSource && currentLanguage
      ? EditorState.create({
        doc: source,
        selection: syntaxSelectionRanges.length
          ? EditorSelection.create(syntaxSelectionRanges)
          : EditorSelection.cursor(0),
        extensions: currentLanguage.extension
      })
      : state
    const syntaxTreeForHints = syntaxState === state
      ? syntaxTree(syntaxState)
      : ensureSyntaxTree(syntaxState, syntaxState.doc.length, 100)
    const decorations: Range<Decoration>[] = []
    const projectedDecorations: Range<Decoration>[] = []
    const widgetReplacementRanges: Array<{ from: number; to: number }> = []
    addBlockMarkup(projectedDecorations, projectedState, source)
    addInlineMarkup(projectedDecorations, projectedState, source, inlineRangesOutsideFences(source))
    addSyntaxTreeHints(projectedDecorations, syntaxState, projectedState, syntaxTreeForHints)
    for (const decoration of projectedDecorations) {
      if (decoration.from === decoration.to) {
        const mapped = projection.originalOffset(decoration.from, "start")
        const position = lineDecorationValues.has(decoration.value) ? state.doc.lineAt(mapped).from : mapped
        decorations.push(decoration.value.range(position))
        continue
      }
      const originalRanges = projection.originalRanges(decoration.from, decoration.to)
      if (decoration.value.spec.widget && originalRanges.length !== 1) {
        const widget = decoration.value.spec.widget
        if (widget instanceof PreviewWidget && widget.kind === "syntax") {
          for (const range of originalRanges) {
            decorations.push(markDecoration("cm-live-syntax-marker").range(range.from, range.to))
            decorations.push(replaceDecoration().range(range.from, range.to))
          }
        } else if (originalRanges.length > 0) {
          const from = originalRanges[0]!.from
          const to = originalRanges.at(-1)!.to
          decorations.push(decoration.value.range(from, to))
          widgetReplacementRanges.push({ from, to })
        }
        continue
      }
      for (const range of originalRanges) {
        decorations.push(decoration.value.range(range.from, range.to))
      }
    }
    widgetReplacementRanges.sort((left, right) => left.from - right.from)
    let widgetReplacementIndex = 0
    for (const range of projection.removedRanges) {
      while (widgetReplacementRanges[widgetReplacementIndex] && widgetReplacementRanges[widgetReplacementIndex]!.to <= range.from) {
        widgetReplacementIndex += 1
      }
      const widgetReplacement = widgetReplacementRanges[widgetReplacementIndex]
      if (widgetReplacement && widgetReplacement.from <= range.from && range.to <= widgetReplacement.to) continue
      concealSourceRange(decorations, state, range.from, range.to)
    }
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
  decorations: DecorationSet;
  atomic: DecorationSet;
  error: string | null;
}

export const livePreviewField = StateField.define<LivePreviewValue>({
  create(state) {
    return { enabled: true, ...buildDecorations(state, true) }
  },
  update(value, transaction) {
    let enabled = value.enabled
    let forceRebuild = false
    for (const effect of transaction.effects) {
      if (effect.is(livePreviewMode)) enabled = Boolean(effect.value)
      if (effect.is(pythonFenceRunEffect)) forceRebuild = true
    }
    if (transaction.docChanged || transaction.selection || enabled !== value.enabled || forceRebuild) {
      return { enabled, ...buildDecorations(transaction.state, enabled) }
    }
    return value
  },
  provide: (field) => [
    EditorView.decorations.from(field, (value) => value.decorations),
    EditorView.atomicRanges.of((view) => view.state.field(field).atomic),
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
