import { cachedKatex, loadKatex } from "../lib/katex_loader.js"
import { outermostRevealables, pairRevealables } from "./editor_reveal.js"
import type { RevealActives, RevealToken } from "./editor_reveal.js"

import { mathSourceAt, scanMathSource } from "@elef/work-model/math-source"
import { parseArtMarkdown, renderProjectedArtBlock } from "@elef/renderer/projection"
import {
  expandDeletionAcrossEmptyInlineCode,
  markdownCodeFenceMarkerAt,
  markdownCodeRanges,
  prepareMarkdownCommentInsertion,
  projectMarkdownComments
} from "@elef/work-model/markdown-comments"

type HiddenCommentRange = { from: number; to: number; containerPrefix?: string }
type MathCommentRange = { start: number; end: number }
type ActiveEmptyMathToken = InlineToken & { commentGap?: boolean }

export interface InlineToken {
  length: number;
  content: string;
  contentOffset?: number;
  contentSourceStart?: number;
  contentSourceEnd?: number;
  kind: string;
  formatType?: "strong" | "emphasis" | "strike";
}

export interface InlineProjection {
  text: string;
  boundaries: number[];
  hasSyntax: boolean;
  atomCount: number;
  mathCount?: number;
}

export interface FormatBudget {
  strong: number;
  emphasis: number;
  strike: number;
}

export function markdownForVisibleText(markdown: string, text: string, kind: string, element: Element | null = null, { documentMode = false, revealActives = undefined }: { documentMode?: boolean; revealActives?: RevealActives | null } = {}): string {
  const source = markdown || ""
  const commentProjection = projectMarkdownComments(source)
  const commentRanges = commentProjection.removedRanges
  const sourceCommentRanges = commentProjection.sourceCommentRanges
  const rawValue = rawVisibleText(text)

  if (kind === "table") return markdownForTable(source, element)
  if (kind === "image") return markdownForImage(source, element, visibleText(text), commentProjection)
  if (kind === "code") return markdownForCode(source, rawValue)

  const protectedElements = protectedElementsFor(element)
  const allMathElements = allMathElementsFor(element)
  const activeCount = allMathElements.filter((candidate) => candidate.dataset.editorMathActive === "true").length
  const activeDisplayMath = activeDisplayMathBlock(source, allMathElements)
  if (activeDisplayMath !== null) return activeDisplayMath
  const sourceAtoms = sourceAtomCounts(source, commentRanges, 0, sourceCommentRanges)
  const expectedAtoms = protectedElements.length + activeCount
  if (element?.querySelectorAll && sourceAtoms.total !== expectedAtoms &&
    !hasMatchingActiveMathDelimiter(source, allMathElements, sourceAtoms.total, protectedElements.length, expectedAtoms, commentRanges, sourceCommentRanges)) return source
  // Revealed inline constructs project their source slices; a pairing
  // mismatch (null map from the host) refuses, the batch staying in the
  // DOM for the next flush. Absent maps are the legacy concealed path.
  if (revealActives === null) return source
  const actives: RevealActives = revealActives ?? new Map()
  const structured = kind === "list" || kind === "quote"
  const sourceText = documentMode && structured ? String(text || "") : rawValue
  const art = kind === "list" && element?.querySelector?.(".elef-art-list .elef-art-description")
  if (art && element) return markdownForArtItems(source, element, protectedElements, revealActives)
  const atomText = protectedElements.length || art
    ? visibleTextWithProtectedAtoms(element as Element, protectedElements.length, art ? source : undefined)
    : sourceText
  // Collapse ASCII-only runs: NBSP breaks runs, preserving the width of
  // just-typed whitespace (see rawVisibleText). Pure-ASCII runs can only
  // be layout/textContent artifacts (innerText already collapsed them).
  const normalizedText = atomText.replace(/[ \t]+/g, " ")
  const valueTrimmed = !(documentMode && structured)
  const renderedText = valueTrimmed ? visibleText(normalizedText, true) : normalizedText
  // The trim hides just-typed trailing whitespace from the differ (a flush
  // can re-read the DOM while the typed space is still trailing); keep the
  // trimmed run as evidence so the alignment cannot mistake a hidden
  // insertion for a whitespace deletion.
  const trailingExtra = valueTrimmed ? (normalizedText.match(/[ \t\u00a0]*$/)?.[0] ?? "") : ""
  const value = structured ? renderedText : normalizeInlineRenderedText(renderedText)
  const formatBudget = inlineFormatBudget(element)
  if (actives.size > 0 && !revealTokensAgree(source, actives, formatBudget, sourceCommentRanges)) return source

  if (kind === "list" || kind === "quote") {
    const projection = structuredBlockProjection(source, kind, protectedElements, formatBudget, { preserveEmptyLines: documentMode }, allMathElements, actives, commentRanges, sourceCommentRanges)
    const structuredValue = documentMode ? addStructuredMarkers(source, value, kind) : value
    const preserved = preserveProjectedMarkdown(source, structuredValue, projection, { preserveLineBreaks: documentMode, trailingExtra }, sourceCommentRanges)
    if (preserved !== null) return preserved
  }

  if (source === "" && documentMode) return value.replace(/\u00a0/g, " ")

  const preserved = preserveInlineMarkdown(source, value, protectedElements, formatBudget, allMathElements, trailingExtra, actives, commentRanges, sourceCommentRanges)
  // A failed source projection must never serialize display-only atoms or
  // lossy rendered text into canonical Markdown. Atom markers are never
  // legitimate source: if one survived the differ, the alignment was
  // wrong and keeping the current source is the only safe answer.
  if (preserved !== null && preserved.includes("\uE000")) return source
  return preserved === null ? source : preserved
}

export function sourceOffsetForVisiblePosition(source: string, element: Element | null, visiblePosition: number, revealActives?: RevealActives | null): number | null {
  const commentProjection = projectMarkdownComments(source)
  const commentRanges = commentProjection.removedRanges
  const sourceCommentRanges = commentProjection.sourceCommentRanges
  const protectedElements = protectedElementsFor(element)
  const allMathElements = allMathElementsFor(element)
  const activeCount = allMathElements.filter((candidate) => candidate.dataset.editorMathActive === "true").length
  const sourceAtoms = sourceAtomCounts(source, commentRanges, 0, sourceCommentRanges).total
  const expectedAtoms = protectedElements.length + activeCount
  if (sourceAtoms !== expectedAtoms &&
    !hasMatchingActiveMathDelimiter(source, allMathElements, sourceAtoms, protectedElements.length, expectedAtoms, commentRanges, sourceCommentRanges)) return null

  if (revealActives === null) return null
  const actives: RevealActives = revealActives ?? new Map()
  const formatBudget = inlineFormatBudget(element)
  if (actives.size > 0 && !revealTokensAgree(source, actives, formatBudget, sourceCommentRanges)) return null
  const projection = inlineProjection(source, 0, protectedElements, 0, formatBudget, allMathElements, actives, commentRanges, sourceCommentRanges)
  return projection.boundaries[visiblePosition] ?? null
}

// Server-rendered math is held while its contenteditable block has focus so
// that its HTML and source map stay atomic. Project completed expressions into
// the active block locally, keeping their Markdown delimiters in the source.
interface MathSegment {
  from: number;
  to: number;
  node: ChildNode;
  textNode?: Text;
  type: string;
  displayMode?: boolean;
}

export function renderInlineMath(element: Element | null): number {
  // KaTeX not yet loaded (interaction outran the post-settle preload):
  // render nothing now (today's missing-KaTeX behavior) and retry once
  // it arrives. The retry re-reads live text nodes and selection, so
  // caret placement stays exact; already-rendered math is skipped by
  // the data-editor-math-source guard below.
  const katex = cachedKatex()
  if (!katex?.renderToString) {
    if (element) {
      loadKatex().then(
        () => {
          if (element.isConnected) renderInlineMath(element)
        },
        () => {}
      )
    }
    return 0
  }
  if (!element) return 0

  const textNodes: Text[] = []
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const node = walker.currentNode
    if (!node.parentElement?.closest("pre, code, [data-editor-math-source], [data-editor-math-active]")) textNodes.push(node as Text)
  }

  let renderedCount = 0
  textNodes.forEach((node) => {
    const matches = scanMathSource(node.textContent ?? "").filter((math) => math.interior !== "")
    if (matches.length === 0) return

    const selection = window.getSelection()
    const anchorOffset = selection?.anchorNode === node ? selection.anchorOffset : null
    const focusOffset = selection?.focusNode === node ? selection.focusOffset : null
    const fragment = document.createDocumentFragment()
    const segments: MathSegment[] = []
    let cursor = 0

    const appendText = (from: number, to: number): void => {
      const textNode = document.createTextNode((node.textContent ?? "").slice(from, to))
      fragment.append(textNode)
      segments.push({ from, to, node: textNode, type: "text" })
    }

    matches.forEach((match) => {
      const from = match.start
      const to = match.end
      appendText(cursor, from)

      const expression = match.interior
      const displayMode = match.display
      const openDelimiter = match.open
      const closeDelimiter = match.close

      if (selection?.isCollapsed && selection.anchorNode === node && typeof anchorOffset === "number" &&
        anchorOffset >= from + openDelimiter.length && anchorOffset <= to - closeDelimiter.length) {
        const activeMath = document.createElement("span")
        activeMath.className = "editor-math-active"
        activeMath.dataset.editorMathActive = "true"
        activeMath.dataset.editorMathOpen = openDelimiter
        activeMath.dataset.editorMathClose = closeDelimiter
        activeMath.dataset.editorMathSource = expression
        if (displayMode) activeMath.classList.add("editor-live-math-display")
        activeMath.contentEditable = "true"
        activeMath.spellcheck = false

        const activeText = document.createTextNode((node.textContent ?? "").slice(from, to))
        activeMath.append(activeText)
        fragment.append(activeMath)
        segments.push({ from, to, node: activeMath, textNode: activeText, type: "active-math" })
        cursor = to
        return
      }

      const rendered = document.createElement("span")
      try {
        rendered.innerHTML = katex.renderToString(expression, { displayMode, throwOnError: true, output: "mathml" })
        const math = rendered.firstElementChild as HTMLElement | null
        if (!math) throw new Error("KaTeX produced no output")
        math.dataset.editorMathSource = expression
        math.dataset.editorMathOpen = openDelimiter
        math.dataset.editorMathClose = closeDelimiter
        // MathML output drops KaTeX's katex-display marker; restore it on
        // the element (the reader wraps it, the live span carries it
        // flat) so display selectors match. Editor CSS keeps forcing
        // inline-block layout here regardless of the class.
        if (displayMode) math.classList.add("editor-live-math-display", "katex-display")
        math.contentEditable = "false"
        fragment.append(math)
        segments.push({ from, to, node: math, type: "math", displayMode })
        renderedCount += 1
      } catch (_error) {
        const mathError = document.createElement("span")
        mathError.className = "math-error"
        mathError.dataset.editorMathSource = expression
        mathError.dataset.editorMathOpen = openDelimiter
        mathError.dataset.editorMathClose = closeDelimiter
        mathError.contentEditable = "false"
        mathError.title = "Invalid TeX"
        mathError.textContent = expression
        fragment.append(mathError)
        segments.push({ from, to, node: mathError, type: "math" })
      }
      cursor = to
    })

    // Preserve an empty trailing text node so the caret can sit just after a
    // completed expression and subsequent keystrokes remain ordinary text.
    appendText(cursor, (node.textContent ?? "").length)
    node.replaceWith(fragment)

    const pointFor = (offset: number | null): [Node, number] | null => {
      if (offset === null) return null
      // appendText keeps an empty text segment after completed math.
      // Prefer it for insertion, including display math at block end.
      const segment = segments.find((candidate) => candidate.type === "text" && offset >= candidate.from && offset <= candidate.to)
      if (segment) return [segment.node, offset - segment.from]

      const activeMath = segments.find((candidate) => candidate.type === "active-math" && offset >= candidate.from && offset <= candidate.to)
      if (activeMath) return [activeMath.textNode as Text, offset - activeMath.from]

      const math = segments.find((candidate) => candidate.type === "math" && offset > candidate.from && offset < candidate.to)
      if (!math) return null
      const after = segments.find((candidate) => candidate.type === "text" && candidate.from === math.to)
      const mathParent = math.node.parentNode as Node
      return after ? [after.node, 0] : [mathParent, [...mathParent.childNodes].indexOf(math.node) + 1]
    }

    const anchor = pointFor(anchorOffset)
    const focus = pointFor(focusOffset)
    if (selection && (anchor || focus)) {
      const [nextAnchor, nextAnchorOffset] = anchor || [selection.anchorNode, selection.anchorOffset]
      const [nextFocus, nextFocusOffset] = focus || [selection.focusNode, selection.focusOffset]
      selection.setBaseAndExtent(nextAnchor as Node, nextAnchorOffset, nextFocus as Node, nextFocusOffset)
    }
  })

  return renderedCount
}

function visibleText(text: string, preserveNbsp = false): string {
  const value = preserveNbsp ? (text || "") : (text || "").replace(/\u00a0/g, " ")
  return value.replace(/\n+$/, "").trim()
}

function rawVisibleText(text: string): string {
  // NBSPs are never renderer output: the browser mints one when a typed
  // space lands beside another space, so NBSP marks just-typed
  // whitespace. Keep it through run collapsing (ASCII-only runs
  // collapse; NBSP breaks runs) and canonicalize to ASCII only when
  // diffing, so typed spaces beside existing spaces survive flushes.
  return (text || "").replace(/\n+$/, "")
}

function normalizeInlineRenderedText(text: string): string {
  // Inline projection treats Markdown soft line breaks as ordinary spaces,
  // while a blank line inserted in a contenteditable block starts a new
  // paragraph and must remain structural Markdown.
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.replace(/\n/g, " ").replace(/[ \t]+/g, " "))
    .join("\n\n")
}

function markdownForCode(source: string, value: string): string {
  const fencedCode = source.match(/^([ \t]*)(`{3,}|~{3,})([^\r\n]*?)(\r\n|\n|\r)([\s\S]*?)(\r\n|\n|\r)([`~]{3,})([ \t]*)$/)
  if (!fencedCode) return value

  const [, indentation = "", openingFence = "", info = "", openingLineEnding = "", originalCode = "", closingLineEnding = "", closingFence = "", closingWhitespace = ""] = fencedCode
  const marker = openingFence[0] ?? ""
  if (closingFence[0] !== marker || ![...closingFence].every((character) => character === marker)) return value
  if (closingFence.length < openingFence.length) return value

  const sourceContent = originalCode.replace(/\r\n?/g, "\n")
  const sourceBoundaries = normalizedLineBoundaries(originalCode)
  const { prefix, suffix } = commonEditBounds(sourceContent, value)
  const from = sourceBoundaries[prefix]
  const to = sourceBoundaries[sourceContent.length - suffix]
  const insertion = value.slice(prefix, value.length - suffix).replace(/\n/g, openingLineEnding)
  const updatedCode = `${originalCode.slice(0, from)}${insertion}${originalCode.slice(to)}`

  const longestContentFence = longestFenceRun(updatedCode, marker)
  const openingLength = Math.max(openingFence.length, longestContentFence + 1)
  const closingLength = Math.max(closingFence.length, openingLength)
  const nextOpeningFence = marker.repeat(openingLength)
  const nextClosingFence = marker.repeat(closingLength)

  return `${indentation}${nextOpeningFence}${info}${openingLineEnding}${updatedCode}${closingLineEnding}${nextClosingFence}${closingWhitespace}`
}

function normalizedLineBoundaries(source: string): number[] {
  const boundaries = [0]
  for (let offset = 0; offset < source.length;) {
    if (source[offset] === "\r" && source[offset + 1] === "\n") {
      offset += 2
      boundaries.push(offset)
    } else {
      offset += 1
      boundaries.push(offset)
    }
  }
  return boundaries
}

function longestFenceRun(source: string, marker: string): number {
  const expression = marker === "`" ? /`+/g : /~+/g
  return Math.max(0, ...[...source.matchAll(expression)].map((match) => (match[0] ?? "").length))
}

function markdownForTable(source: string, element: Element | null): string {
  const rows = [...(element?.querySelectorAll?.("tr") || [])]
  if (rows.length < 2) return source
  const sourceRows = source.split(/\r?\n/)
  if (sourceRows.length !== rows.length + 1) return source

  const outputRows = [...sourceRows]
  let changed = false
  rows.forEach((row, rowIndex) => {
    const sourceRowIndex = rowIndex === 0 ? 0 : rowIndex + 1
    const sourceRow = sourceRows[sourceRowIndex] ?? ""
    const sourceCells = tableCells(sourceRow)
    const visibleCells = [...row.querySelectorAll<HTMLElement>("th, td")]
    if (sourceCells.length !== visibleCells.length) return

    let updatedRow = sourceRow
    for (let cellIndex = visibleCells.length - 1; cellIndex >= 0; cellIndex -= 1) {
      const range = sourceCells[cellIndex]
      if (!range) continue
      const original = sourceRow.slice(range.start, range.end)
      const [, before = "", content = "", after = ""] = original.match(/^(\s*)([\s\S]*?)(\s*)$/) ?? []
      const cell = visibleCells[cellIndex] as HTMLElement
      const value = visibleText(cell.innerText || cell.textContent)
      const replacement = markdownForVisibleText(content, value, "paragraph", cell)
      if (replacement !== content) changed = true
      updatedRow = `${updatedRow.slice(0, range.start)}${before}${replacement}${after}${updatedRow.slice(range.end)}`
    }
    outputRows[sourceRowIndex] = updatedRow
  })

  const lineEnding = source.includes("\r\n") ? "\r\n" : "\n"
  return changed ? outputRows.join(lineEnding) : source
}

function tableCells(line: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = []
  let start = /^\s*\|/.test(line) ? line.indexOf("|") + 1 : 0
  let escaped = false
  for (let index = start; index < line.length; index += 1) {
    const character = line[index]
    if (character === "\\" && !escaped) {
      escaped = true
      continue
    }
    if (character === "|" && !escaped) {
      ranges.push({ start, end: index })
      start = index + 1
    }
    escaped = false
  }
  const end = /\|\s*$/.test(line) ? line.lastIndexOf("|") : line.length
  if (start <= end) ranges.push({ start, end })
  return ranges
}

function markdownForImage(source: string, element: Element | null, fallback: string, sourceProjection = projectMarkdownComments(source)): string {
  const image = sourceProjection.text.match(/^([ \t]*)!\[([^\]]*)\]\(([^)\s]+)(?:\s+([^)]*?))?\)([ \t]*)$/)
  if (!image) return fallback

  const caption = element?.querySelector?.(".editor-media-caption") as HTMLElement | null | undefined
  const alt = visibleText(caption?.innerText || caption?.textContent || fallback)
  const projectedAlt = image[2] ?? ""
  const altStart = (image.index ?? 0) + (image[1] ?? "").length + 2
  const originalAltStart = sourceProjection.originalOffset(altStart, "before")
  const originalAltEnd = sourceProjection.originalOffset(altStart + projectedAlt.length, "after")
  const originalAlt = source.slice(originalAltStart, originalAltEnd)
  const altCommentRanges = sourceProjection.sourceCommentRanges
    .filter(range => range.from >= originalAltStart && range.to <= originalAltEnd)
    .map(range => ({ from: range.from - originalAltStart, to: range.to - originalAltStart }))
  if (alt === projectedAlt) return source
  const bounds = commonEditBounds(projectedAlt, alt)
  const visibleEnd = projectedAlt.length - bounds.suffix
  const from = sourceProjection.originalOffset(altStart + bounds.prefix, "after") - originalAltStart
  const to = bounds.prefix === visibleEnd
    ? from
    : sourceProjection.originalOffset(altStart + visibleEnd, "before") - originalAltStart
  const inserted = alt.slice(bounds.prefix, alt.length - bounds.suffix)
  const editedAlt = replaceSourceRangeKeepingComments(originalAlt, from, to, inserted, altCommentRanges)
  return `${source.slice(0, originalAltStart)}${editedAlt}${source.slice(originalAltEnd)}`
}

function activeDisplayMathBlock(source: string, allMathElements: HTMLElement[]): string | null {
  const activeMath = allMathElements.find((candidate) => candidate.dataset.editorMathActive === "true")
  if (!activeMath) return null

  const opening = activeMath.dataset.editorMathOpen || "$"
  const closing = activeMath.dataset.editorMathClose || opening
  if (!["$$", "\\["].includes(opening)) return null

  const fullText = activeMath.textContent || ""
  if (!fullText.startsWith(opening) || !fullText.endsWith(closing)) return null

  const openingIndex = source.indexOf(opening)
  const closingIndex = source.lastIndexOf(closing)
  if (openingIndex < 0 || closingIndex < openingIndex + opening.length) return null

  const before = source.slice(0, openingIndex)
  const after = source.slice(closingIndex + closing.length)
  if (!/^[ \t]{0,3}$/.test(before) || !/^[ \t]*$/.test(after)) return null

  const projection = projectMarkdownComments(source)
  const projectedStart = projection.projectedOffset(openingIndex)
  const projectedEnd = projection.projectedOffset(closingIndex + closing.length)
  const projectedBlock = projection.text.slice(projectedStart, projectedEnd)
  if (fullText === projectedBlock) return source

  const bounds = commonEditBounds(projectedBlock, fullText)
  const visibleEnd = projectedBlock.length - bounds.suffix
  const from = projection.originalOffset(projectedStart + bounds.prefix, "after")
  const to = bounds.prefix === visibleEnd
    ? from
    : projection.originalOffset(projectedStart + visibleEnd, "before")
  const insertion = fullText.slice(bounds.prefix, fullText.length - bounds.suffix)
  return replaceSourceRangeKeepingComments(source, from, to, insertion, projection.sourceCommentRanges)
}

function preserveInlineMarkdown(source: string, value: string, protectedElements: HTMLElement[], formatBudget: FormatBudget | null, allMathElements: HTMLElement[] = [], trailingExtra = "", revealActives: RevealActives = new Map(), commentRanges: readonly HiddenCommentRange[] = [], sourceCommentRanges: readonly HiddenCommentRange[] = []): string | null {
  const projection = inlineProjection(source, 0, protectedElements, 0, formatBudget, allMathElements, revealActives, commentRanges, sourceCommentRanges)
  const segmented = preserveSegmentedByMarkers(source, value, projection, trailingExtra, revealActives, sourceCommentRanges)
  if (segmented !== undefined) return segmented
  return preserveProjectedMarkdown(source, value, projection, { trailingExtra }, sourceCommentRanges)
}

// Diff text around protected atoms as independent segments, emitting
// each atom's source slice verbatim. A single prefix/suffix diff cannot
// express insertions on both sides of an atom (lag whitespace before it
// plus a fresh keystroke after it): it reads the whole span as one
// replacement and serializes the display-only marker into canonical
// Markdown. Markers pair positionally (both sides enumerate protected
// elements in document order), so identical marker sequences anchor the
// split; anything else falls back to the single diff.
function preserveSegmentedByMarkers(
  source: string,
  value: string,
  projection: InlineProjection,
  trailingExtra: string,
  revealActives: RevealActives,
  sourceCommentRanges: readonly HiddenCommentRange[]
): string | undefined {
  if (revealActives.size > 0) return undefined
  const splitMarkers = (text: string): string[] => text.split(/(\uE000[0-9a-z]+\uE001)/)
  const previousParts = splitMarkers(projection.text)
  const valueParts = splitMarkers(value)
  if (previousParts.length < 3 || previousParts.length !== valueParts.length) return undefined
  for (let index = 1; index < previousParts.length; index += 2) {
    if (previousParts[index] !== valueParts[index]) return undefined
  }
  const output: string[] = []
  let previousOffset = 0
  for (let index = 0; index < previousParts.length; index += 1) {
    const previousPart = previousParts[index] ?? ""
    const valuePart = valueParts[index] ?? ""
    if (index % 2 === 1) {
      const boundFrom = projection.boundaries[previousOffset]
      const boundTo = projection.boundaries[previousOffset + previousPart.length]
      if (boundFrom === undefined || boundTo === undefined) return undefined
      output.push(source.slice(boundFrom, boundTo))
      previousOffset += previousPart.length
      continue
    }
    const segmentStart = projection.boundaries[previousOffset]
    const segmentEnd = projection.boundaries[previousOffset + previousPart.length]
    if (segmentStart === undefined || segmentEnd === undefined) return undefined
    const segmentComments = sourceCommentRanges.filter(range => range.from < segmentEnd && range.to > segmentStart)
    if (segmentComments.some(range => range.from < segmentStart || range.to > segmentEnd)) return undefined
    const isLast = index === previousParts.length - 1
    const preserved = preserveProjectedMarkdown(
      source.slice(segmentStart, segmentEnd),
      valuePart,
      {
        text: previousPart,
        boundaries: projection.boundaries.slice(previousOffset, previousOffset + previousPart.length + 1).map((bound) => bound - segmentStart),
        // The differ only reads text/boundaries; carry the parent flags
        // for the projection shape.
        hasSyntax: projection.hasSyntax,
        atomCount: projection.atomCount
      },
      // Segments are marker-bounded middle text, never block edges: the
      // value keeps marker-adjacent spaces the edge trims would hide
      // from `previous`, so trimming either side duplicates whitespace
      // (and arms consumedRun on a middle run). Diff untrimmed.
      { preserveLineBreaks: true, trailingExtra: isLast ? trailingExtra : "" },
      segmentComments.map(range => ({
        from: range.from - segmentStart,
        to: range.to - segmentStart,
        ...(range.containerPrefix ? { containerPrefix: range.containerPrefix } : {})
      }))
    )
    if (preserved === null) return undefined
    output.push(preserved)
    previousOffset += previousPart.length
  }
  const sourceStart = projection.boundaries[0] ?? 0
  const sourceEnd = projection.boundaries[projection.text.length] ?? source.length
  return source.slice(0, sourceStart) + output.join("") + source.slice(sourceEnd)
}

function preserveProjectedMarkdown(source: string, value: string, projection: InlineProjection, { preserveLineBreaks = false, trailingExtra = "" }: { preserveLineBreaks?: boolean; trailingExtra?: string } = {}, sourceCommentRanges: readonly HiddenCommentRange[] = projectMarkdownComments(source).sourceCommentRanges): string | null {
  // Projections never contain carriage returns (structured lines are stripped
  // before projection; inline whitespace is collapsed), so normalize the
  // edited value the same way before diffing — otherwise every CRLF line
  // break reads as a phantom edit and the splice deletes structure.
  // Canonicalize NBSP here, after run widths were fixed upstream: the
  // differ is positional, so conversion no longer collapses anything,
  // and source stays ASCII (a source-literal NBSP canonicalizes once,
  // then round-trips).
  const normalizedValue = value.replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ")
  const leading = preserveLineBreaks ? 0 : projection.text.match(/^\s*/)?.[0]?.length || 0
  const trailing = preserveLineBreaks ? 0 : projection.text.match(/\s*$/)?.[0]?.length || 0
  const end = projection.text.length - trailing
  const previous = projection.text.slice(leading, end)
  const boundaries = projection.boundaries.slice(leading, end + 1)
  // The trimmed trailing run is invisible in the DOM; its true end boundary
  // sits past it at end-of-source.
  const endBoundary = trailing > 0 ? projection.boundaries[projection.text.length] : undefined
  if (previous === normalizedValue) return source
  // The DOM already shows the source verbatim (modulo line-ending and
  // NBSP forms the source owns): no edit is detectable, so any differ
  // output would be spurious. This also covers escapes the projection
  // resolves but the editable DOM shows literally (`\$` pre-reinstall):
  // without it the positional diff re-inserts the visible backslash.
  if (source === normalizedValue) return source

  // The DOM can lag the engine by whitespace it never rendered: the
  // projection strips trailing runs, and precise commits preserve source
  // whitespace the editable DOM never contained. Once such a space sits
  // inside the base (e.g. "See [[Research" typed after "See "), a naive
  // diff against the lagging DOM ("See[[Research ta") reads the inherited
  // gap as a user deletion. Align first, skipping previous-whitespace the
  // value lacks; the walks stop at real divergence, so skipped runs always
  // sit outside the edit and are preserved. Only an empty diff with skips
  // (a genuine whitespace deletion) falls back to the unaligned diff so
  // user deletions are still honored.
  const aligned = alignedEditBounds(previous, normalizedValue, trailingExtra)
  const fallback = aligned === null
  const { prefix, suffix, prefixValue, suffixValue } = fallback
    ? { ...commonEditBounds(previous, normalizedValue), prefixValue: 0, suffixValue: 0 }
    : aligned
  // The projection strips the source's trailing run, but the DOM shows it
  // once committed: without consuming it here the differ re-inserts the
  // already-committed whitespace beside every end-append (a doubled
  // space after each completed math atom). Consume the run at the
  // aligned site only when it fits strictly between the aligned prefix
  // and suffix with nothing but horizontal whitespace: a middle edit's
  // whitespace never qualifies, and anything longer than the stripped
  // run still diffs as a genuine insertion.
  let consumedRun = 0
  if (!fallback && trailing > 0) {
    const run = normalizedValue.slice(prefixValue, prefixValue + trailing)
    if (run.length === trailing && /^[ \t]*$/.test(run) && prefixValue + trailing <= normalizedValue.length - suffixValue) {
      consumedRun = trailing
    }
  }
  const valuePrefix = fallback ? prefix : prefixValue + consumedRun
  const valueSuffix = fallback ? suffix : suffixValue
  // Pure end-insertions land past the invisible trailing run (matching the
  // caret map's end affinity); every other edit keeps the original
  // boundaries so range operations never swallow unselected whitespace.
  const endInsertion = prefix === previous.length && endBoundary !== undefined
  const from = endInsertion ? endBoundary : boundaries[prefix]
  const to = endInsertion ? endBoundary : boundaries[previous.length - suffix]
  if (from === undefined || to === undefined || from > to) return null

  // New line breaks introduced by the edit adopt the block's own convention
  // so a CRLF block is never silently rewritten to mixed endings.
  const lineEnding = source.includes("\r\n") ? "\r\n" : "\n"
  let insertion = normalizedValue.slice(valuePrefix, normalizedValue.length - valueSuffix).replace(/\n/g, lineEnding)
  // A trimmed trailing run is user-typed content, not round-trip noise:
  // fold it into end-site insertions (end-insertions always land here),
  // or re-append it after middle-site edits. Round-trips early-return
  // before reaching here, and deletions fall back (which implies no
  // trailing run), so any run seen here was typed during this batch.
  if (trailingExtra) {
    // Evidence canonicalizes to ASCII: NBSP marked just-typed width, but
    // source stays ASCII.
    const trailingEvidence = trailingExtra.replace(/\u00a0/g, " ")
    if (suffix === 0 && valueSuffix === 0) insertion += trailingEvidence
    else return `${replaceSourceRangeKeepingComments(source, from, to, insertion, sourceCommentRanges)}${trailingEvidence}`
  }
  const result = replaceSourceRangeKeepingComments(source, from, to, insertion, sourceCommentRanges)
  return result
}

function hiddenCommentRanges(source: string): HiddenCommentRange[] {
  if (!source.includes("<!--") || !source.includes("-->")) return []
  return projectMarkdownComments(source).removedRanges
}

function commentRangeAt(ranges: readonly HiddenCommentRange[], offset: number): HiddenCommentRange | null {
  let left = 0
  let right = ranges.length
  while (left < right) {
    const middle = (left + right) >>> 1
    const range = ranges[middle]
    if (!range || range.to <= offset) left = middle + 1
    else right = middle
  }
  const range = ranges[left]
  return range && range.from <= offset && offset < range.to ? range : null
}

function nextCommentRangeAt(ranges: readonly HiddenCommentRange[], offset: number): HiddenCommentRange | null {
  let left = 0
  let right = ranges.length
  while (left < right) {
    const middle = (left + right) >>> 1
    const range = ranges[middle]
    if (!range || range.to <= offset) left = middle + 1
    else right = middle
  }
  return ranges[left] ?? null
}

function mathCommentRanges(ranges: readonly HiddenCommentRange[]): MathCommentRange[] {
  return ranges.map(({ from, to }) => ({ start: from, end: to }))
}

function replaceSourceRangeKeepingComments(
  source: string,
  from: number,
  to: number,
  insertion: string,
  commentRanges: readonly HiddenCommentRange[]
): string {
  let safeFrom = from
  let safeTo = to
  for (const range of commentRanges) {
    if (range.from < safeFrom && safeFrom < range.to) safeFrom = range.from
    if (range.from < safeTo && safeTo < range.to) safeTo = range.to
  }
  const emptyCodeDeletion = expandDeletionAcrossEmptyInlineCode(source, safeFrom, safeTo, insertion)
  if (emptyCodeDeletion) {
    safeFrom = emptyCodeDeletion.from
    safeTo = emptyCodeDeletion.to
  }
  const crossed = commentRanges.filter(range => range.from < safeTo && range.to > safeFrom)
  if (!crossed.length) {
    const adjacentBefore = commentRanges.find(range => range.from === safeFrom)
    const adjacentAfter = commentRanges.find(range => range.from === safeTo)
    let safeInsertion = insertion
    const retained = adjacentAfter ?? nextCommentRangeAt(commentRanges, safeTo)
    if (retained) {
      const retainedStartAfter = retained.from + safeInsertion.length - (safeTo - safeFrom)
      const protectedEdit = protectSpliceCommentOpener(source, safeFrom, safeTo, safeInsertion, retainedStartAfter)
      if (protectedEdit) {
        safeFrom = protectedEdit.from
        safeInsertion = protectedEdit.insert
      }
    }
    const protectedCodeOpener = protectSpliceCommentCodeOpener(source, safeFrom, safeTo, safeInsertion, commentRanges)
    if (protectedCodeOpener) {
      safeFrom = protectedCodeOpener.from
      safeInsertion = protectedCodeOpener.insert
    }
    if (adjacentAfter && hasOddTrailingBackslashes(source, safeFrom, safeInsertion)) safeInsertion += "\\"
    if (adjacentBefore || adjacentAfter) {
      safeInsertion = prepareMarkdownCommentInsertion(
        safeInsertion,
        adjacentBefore ? source.slice(adjacentBefore.from, adjacentBefore.to) : "",
        source.slice(adjacentAfter?.from ?? safeTo),
        source.slice(0, safeFrom),
        adjacentAfter ? { start: 0, end: adjacentAfter.to - adjacentAfter.from } : undefined,
        source
      )
    } else {
      const laterComment = nextCommentRangeAt(commentRanges, safeTo)
      if (laterComment) {
        safeInsertion = prepareMarkdownCommentInsertion(
          safeInsertion,
          "",
          source.slice(safeTo),
          source.slice(0, safeFrom),
          { start: laterComment.from - safeTo, end: laterComment.to - safeTo },
          source
        )
      }
    }
    return `${source.slice(0, safeFrom)}${safeInsertion}${source.slice(safeTo)}`
  }
  let preservedInsertion = insertion
  let retainedComments = ""
  for (const range of crossed) {
    const comment = source.slice(range.from, range.to)
    if (range.containerPrefix) {
      if (!/[\r\n]$/.test(`${preservedInsertion}${retainedComments}`)) retainedComments += sourceLineEnding(source)
      retainedComments += range.containerPrefix
    } else if (hasOddTrailingBackslashes(source, safeFrom, `${preservedInsertion}${retainedComments}`)) {
      preservedInsertion += "\\"
    }
    retainedComments += comment
  }
  preservedInsertion = prepareMarkdownCommentInsertion(
    preservedInsertion,
    retainedComments,
    source.slice(safeTo),
    source.slice(0, safeFrom),
    undefined,
    source
  )
  return `${source.slice(0, safeFrom)}${preservedInsertion}${retainedComments}${source.slice(safeTo)}`
}

function protectSpliceCommentOpener(
  source: string,
  from: number,
  to: number,
  insertion: string,
  retainedCommentStart: number
): { from: number; insert: string } | null {
  const candidate = `${source.slice(0, from)}${insertion}${source.slice(to)}`
  const insertedEnd = from + insertion.length
  const openerSearchEnd = Math.min(candidate.length, insertedEnd + (insertion ? 0 : 1))
  const codeRanges = markdownCodeRanges(candidate)
  const comments = projectMarkdownComments(candidate).sourceCommentRanges
  let cursor = Math.max(0, from - "<!--".length + 1)
  while (cursor <= openerSearchEnd) {
    const openerStart = candidate.indexOf("<!--", cursor)
    if (openerStart < 0 || openerStart > openerSearchEnd) return null
    cursor = openerStart + 1
    const openerEnd = openerStart + "<!--".length
    const touchesEdit = insertion
      ? openerStart < insertedEnd && openerEnd > from
      : openerStart < from && openerEnd > from
    if (!touchesEdit) continue
    if (codeRanges.some(range => range.start <= openerStart && openerStart < range.end)) continue
    const comment = comments.find(range => range.from === openerStart)
    if (!comment || comment.to <= retainedCommentStart) continue
    const safeFrom = Math.min(openerStart, from)
    const relativeOpener = openerStart - safeFrom
    const segment = candidate.slice(safeFrom, insertedEnd)
    const safeInsert = `${segment.slice(0, relativeOpener)}\\${segment.slice(relativeOpener)}`
    return { from: safeFrom, insert: safeInsert }
  }
  return null
}

function protectSpliceCommentCodeOpener(
  source: string,
  from: number,
  to: number,
  insertion: string,
  retainedComments: readonly HiddenCommentRange[]
): { from: number; insert: string } | null {
  if (!retainedComments.length || !insertion.includes("`")) return null

  // A newly inserted backtick can pair with an older opener before a hidden
  // note, making that note part of inline code. Escape the opener to preserve
  // the existing projection.
  const candidate = `${source.slice(0, from)}${insertion}${source.slice(to)}`
  const insertedEnd = from + insertion.length
  const projectedCommentStarts = new Set(projectMarkdownComments(candidate).sourceCommentRanges.map(range => range.from))
  const codeRanges = markdownCodeRanges(candidate)
  let codeRangeIndex = 0
  for (const comment of retainedComments) {
    const candidateCommentStart = comment.from < from
      ? comment.from
      : comment.from + insertion.length - (to - from)
    if (projectedCommentStarts.has(candidateCommentStart)) continue

    let codeRange = codeRanges[codeRangeIndex]
    while (codeRange && codeRange.end <= candidateCommentStart) {
      codeRangeIndex += 1
      codeRange = codeRanges[codeRangeIndex]
    }
    if (!codeRange || codeRange.start > candidateCommentStart) continue
    if (codeRange.start >= insertedEnd || codeRange.end <= from) continue
    if (markdownCodeFenceMarkerAt(candidate, candidateCommentStart)) continue

    const opener = /^`+/.exec(candidate.slice(codeRange.start))?.[0]
    if (!opener) continue
    const safeFrom = Math.min(from, codeRange.start)
    const prefix = candidate.slice(safeFrom, codeRange.start)
    const suffix = candidate.slice(codeRange.start + opener.length, insertedEnd)
    const escapedOpener = [...opener].map(character => `\\${character}`).join("")
    return { from: safeFrom, insert: `${prefix}${escapedOpener}${suffix}` }
  }
  return null
}

function sourceLineEnding(source: string): string {
  return source.includes("\r\n") ? "\r\n" : source.includes("\r") && !source.includes("\n") ? "\r" : "\n"
}

function hasOddTrailingBackslashes(source: string, sourceOffset: number, insertion: string): boolean {
  let count = 0
  let cursor = insertion.length - 1
  while (cursor >= 0 && insertion[cursor] === "\\") {
    count += 1
    cursor -= 1
  }
  if (cursor >= 0) return count % 2 === 1
  for (cursor = sourceOffset - 1; cursor >= 0 && source[cursor] === "\\"; cursor -= 1) count += 1
  return count % 2 === 1
}

function isLagWhitespace(char: string | undefined): boolean {
  return char === " " || char === "\t"
}

// Aligns previous (projection) against next (DOM), skipping horizontal
// whitespace the DOM lacks. Returns null when the skipped runs intersect
// the edit (or the diff is empty with skips), signalling the caller to
// use the unaligned diff instead. Separate previous/value cursors track
// both sides across skips.
function alignedEditBounds(previous: string, next: string, trailingExtra = ""): { prefix: number; suffix: number; prefixValue: number; suffixValue: number } | null {
  let prefix = 0
  let prefixValue = 0
  let skipped = 0
  while (prefixValue < next.length) {
    if (prefix >= previous.length) break
    if (previous[prefix] === next[prefixValue]) {
      prefix += 1
      prefixValue += 1
      continue
    }
    if (!isLagWhitespace(previous[prefix])) break
    prefix += 1
    skipped += 1
  }
  let suffix = 0
  let suffixValue = 0
  while (suffixValue < next.length - prefixValue) {
    const prevIndex = previous.length - suffix - 1
    if (prevIndex < prefix) break
    if (previous[prevIndex] === next[next.length - suffixValue - 1]) {
      suffix += 1
      suffixValue += 1
      continue
    }
    if (!isLagWhitespace(previous[prevIndex])) break
    suffix += 1
    skipped += 1
  }
  // The loops bound both cursors so ranges cannot overlap; the only
  // fallback is an empty diff with skips (a genuine whitespace deletion),
  // which the unaligned diff owns. A trimmed trailing run proves the
  // "empty" verdict is an artifact of the trim (the user typed trailing
  // whitespace the trimmed value hides), so it stays aligned and the
  // caller folds the run into the end-site insertion.
  const empty = prefix + suffix >= previous.length && prefixValue + suffixValue >= next.length
  if (empty && skipped > 0 && !trailingExtra) return null
  return { prefix, suffix, prefixValue, suffixValue }
}

function commonEditBounds(previous: string, next: string): { prefix: number; suffix: number } {
  let prefix = 0
  while (prefix < previous.length && prefix < next.length && previous[prefix] === next[prefix]) prefix += 1

  let suffix = 0
  while (suffix < previous.length - prefix && suffix < next.length - prefix &&
    previous[previous.length - suffix - 1] === next[next.length - suffix - 1]) suffix += 1

  return { prefix, suffix }
}

function inlineProjection(
  source: string,
  sourceOffset = 0,
  protectedElements: HTMLElement[] = [],
  protectedStartIndex = 0,
  formatBudget: FormatBudget | null = null,
  allMathElements: HTMLElement[] = [],
  revealActives: RevealActives = new Map(),
  commentRanges: readonly HiddenCommentRange[] = [],
  sourceCommentRanges: readonly HiddenCommentRange[] = commentRanges,
  sourceMathCommentRanges: readonly MathCommentRange[] = mathCommentRanges(sourceCommentRanges)
): InlineProjection {
  const tokenSource = maskCommentRanges(source, sourceOffset, sourceCommentRanges)
  const tokenProjection = inlineCommentTokenProjection(source, sourceOffset, sourceCommentRanges)
  let text = ""
  const boundaries: number[] = []
  let hasSyntax = false
  let protectedIndex = 0
  let mathIndex = 0

  const appendPlain = (value: string, sourceStart: number): void => {
    if (!value) return
    if (boundaries.length === 0) boundaries[0] = sourceStart
    for (let offset = 0; offset < value.length;) {
      if (/[\t\n\f\r \u00a0]/.test(value[offset] ?? "")) {
        while (offset < value.length && /[\t\n\f\r \u00a0]/.test(value[offset] ?? "")) offset += 1
        if (text.endsWith(" ")) {
          boundaries[text.length] = sourceStart + offset
        } else {
          text += " "
          boundaries[text.length] = sourceStart + offset
        }
        continue
      }
      const codePoint = value.codePointAt(offset) ?? 0
      const width = codePoint > 0xffff ? 2 : 1
      text += value.slice(offset, offset + width)
      boundaries[text.length] = sourceStart + offset + width
      offset += width
    }
  }

  const appendCommentAwarePlain = (start: number, end: number): void => {
    let cursor = start
    while (cursor < end) {
      const absoluteOffset = sourceOffset + cursor
      const comment = commentRangeAt(sourceCommentRanges, absoluteOffset)
      if (comment) {
        const skipTo = Math.min(end, comment.to - sourceOffset)
        if (boundaries.length === 0) boundaries[0] = absoluteOffset
        boundaries[text.length] = sourceOffset + skipTo
        cursor = skipTo
        continue
      }
      const nextComment = nextCommentRangeAt(sourceCommentRanges, absoluteOffset)
      const segmentEnd = Math.min(end, nextComment ? nextComment.from - sourceOffset : end)
      appendPlain(source.slice(cursor, segmentEnd), absoluteOffset)
      cursor = segmentEnd
    }
  }

  const appendProjection = (projection: InlineProjection): void => {
    if (!projection.text) return
    boundaries[text.length] = projection.boundaries[0] as number
    for (let offset = 0; offset < projection.text.length;) {
      const codePoint = projection.text.codePointAt(offset) ?? 0
      const width = codePoint > 0xffff ? 2 : 1
      text += projection.text.slice(offset, offset + width)
      boundaries[text.length] = projection.boundaries[offset + width] as number
      offset += width
    }
  }

  const appendProtected = (value: string, sourceStart: number, sourceEnd: number): void => {
    if (!value) return
    if (boundaries.length === 0) boundaries[0] = sourceStart
    const start = text.length
    text += value
    for (let offset = 1; offset < value.length; offset += 1) boundaries[start + offset] = sourceStart
    boundaries[text.length] = sourceEnd
  }

  for (let index = 0; index < source.length;) {
    const absoluteOffset = sourceOffset + index
    const comment = commentRangeAt(commentRanges, absoluteOffset)
    if (comment) {
      hasSyntax = true
      if (boundaries.length === 0) boundaries[0] = absoluteOffset
      const skipTo = Math.min(comment.to, sourceOffset + source.length)
      boundaries[text.length] = skipTo
      index += skipTo - absoluteOffset
      continue
    }
    const emptyActiveMath = activeEmptyMathTokenAt(source, index, allMathElements[mathIndex], sourceOffset, sourceCommentRanges)
    const token = (emptyActiveMath?.commentGap ? emptyActiveMath : null) ||
      inlineTokenAtProjectedSource(tokenProjection, index, formatBudget) ||
      commentAwareMathTokenAt(source, index, sourceOffset, sourceMathCommentRanges, source[index - 1] ?? "", tokenSource) ||
      emptyActiveMath
    if (!token) {
      const codePoint = source.codePointAt(index) ?? 0
      const width = codePoint > 0xffff ? 2 : 1
      appendPlain(source.slice(index, index + width), sourceOffset + index)
      index += width
      continue
    }

    hasSyntax = true
    if (token.formatType && formatBudget) formatBudget[token.formatType] = Math.max(0, formatBudget[token.formatType] - 1)
    if (token.kind === "math") {
      const mathElement = allMathElements[mathIndex]
      const isActive = mathElement?.dataset?.editorMathActive === "true"
      if (isActive) {
        appendCommentAwarePlain(index, index + token.length)
      } else {
        const protectedElement = protectedElements[protectedIndex]
        appendProtected(protectedElement ? atomMarker(protectedStartIndex + protectedIndex) : token.content, sourceOffset + index, sourceOffset + index + token.length)
        protectedIndex += 1
      }
      mathIndex += 1
    } else if (token.kind === "image") {
      const protectedElement = protectedElements[protectedIndex]
      appendProtected(protectedElement ? atomMarker(protectedStartIndex + protectedIndex) : token.content, sourceOffset + index, sourceOffset + index + token.length)
      protectedIndex += 1
    } else if (token.kind === "code") {
      // Revealed code projects its source slice (delimiters included);
      // concealed code projects content only.
      const revealed = revealActives.get(sourceOffset + index)
      if (revealed) {
        appendCommentAwarePlain(index, index + token.length)
      } else {
        const contentStart = token.contentSourceStart ?? index + (token.contentOffset ?? 0)
        appendPlain(token.content, sourceOffset + contentStart)
      }
    } else if (token.kind === "document_link") {
      // Revealed document links project the full [[slice]]; concealed
      // ones project the label only.
      const revealed = revealActives.get(sourceOffset + index)
      if (revealed) {
        appendCommentAwarePlain(index, index + token.length)
      } else {
        const contentStart = token.contentSourceStart ?? index + (token.contentOffset ?? 0)
        const contentEnd = token.contentSourceEnd ?? contentStart + token.content.length
        appendCommentAwarePlain(contentStart, contentEnd)
      }
    } else if (token.kind === "escape") {
      const contentStart = token.contentSourceStart ?? index + (token.contentOffset ?? 0)
      appendPlain(token.content, sourceOffset + contentStart)
    } else {
      // Revealed formats and links bypass recursion: the full slice
      // (with nested delimiters as plain text) is already visible in
      // the DOM.
      const revealed = token.kind === "format" || token.kind === "link" ? revealActives.get(sourceOffset + index) : undefined
      if (revealed) {
        appendCommentAwarePlain(index, index + token.length)
        index += token.length
        continue
      }
      const contentStart = token.contentSourceStart ?? index + (token.contentOffset ?? 0)
      const contentEnd = token.contentSourceEnd ?? contentStart + token.content.length
      const contentSource = source.slice(contentStart, contentEnd)
      const content = inlineProjection(
        contentSource,
        sourceOffset + contentStart,
        protectedElements.slice(protectedIndex),
        protectedStartIndex + protectedIndex,
        formatBudget,
        allMathElements.slice(mathIndex),
        revealActives,
        commentRanges,
        sourceCommentRanges,
        sourceMathCommentRanges
      )
      appendProjection(content)
      protectedIndex += content.atomCount
      mathIndex += content.mathCount || 0
    }
    index += token.length
  }

  return { text, boundaries, hasSyntax, atomCount: protectedIndex, mathCount: mathIndex }
}

function structuredBlockProjection(source: string, kind: string, protectedElements: HTMLElement[], formatBudget: FormatBudget | null = null, { preserveEmptyLines = false }: { preserveEmptyLines?: boolean } = {}, allMathElements: HTMLElement[] = [], revealActives: RevealActives = new Map(), commentRanges: readonly HiddenCommentRange[] = [], sourceCommentRanges: readonly HiddenCommentRange[] = commentRanges): InlineProjection {
  const lines = source.split("\n")
  const boundaries: number[] = []
  let text = ""
  let hasSyntax = false
  let sourceOffset = 0
  let protectedIndex = 0
  let mathIndex = 0
  const sourceMathCommentRanges = mathCommentRanges(sourceCommentRanges)

  lines.forEach((line, lineIndex) => {
    // Strip a CRLF carriage return for projection: the editable DOM never
    // contains it, so projecting it would misalign every later boundary and
    // read each line break as an edit. Offset accounting below deliberately
    // keeps using the raw line length so source offsets stay exact.
    const content = line.endsWith("\r") ? line.slice(0, -1) : line
    const prefix = kind === "quote"
      ? content.match(/^[ \t]*>[ \t]?/)
      : content.match(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/)
    const prefixLength = (prefix?.[0] ?? "").length || 0
    hasSyntax ||= prefixLength > 0
    const projection = inlineProjection(
      content.slice(prefixLength),
      sourceOffset + prefixLength,
      protectedElements.slice(protectedIndex),
      protectedIndex,
      formatBudget,
      allMathElements.slice(mathIndex),
      revealActives,
      commentRanges,
      sourceCommentRanges,
      sourceMathCommentRanges
    )
    protectedIndex += projection.atomCount
    mathIndex += projection.mathCount || 0
    hasSyntax ||= projection.hasSyntax

    if (projection.text) {
      boundaries[text.length] = projection.boundaries[0] as number
      for (let offset = 0; offset < projection.text.length;) {
        const codePoint = projection.text.codePointAt(offset) ?? 0
        const width = codePoint > 0xffff ? 2 : 1
        text += projection.text.slice(offset, offset + width)
        boundaries[text.length] = projection.boundaries[offset + width] as number
        offset += width
      }
    } else if (preserveEmptyLines && prefixLength) {
      boundaries[text.length] = sourceOffset + prefixLength
    }

    if (lineIndex < lines.length - 1) {
      // The stripped length: position 0 must map before the carriage return,
      // not between it and the newline (which would strand a lone \r).
      if (boundaries.length === 0) boundaries[0] = sourceOffset + content.length
      text += "\n"
      boundaries[text.length] = sourceOffset + line.length + 1
    }
    sourceOffset += line.length + 1
  })

  return { text, boundaries, hasSyntax, atomCount: protectedIndex }
}

function addStructuredMarkers(source: string, value: string, kind: string): string {
  const sourceLines = source.split("\n")
  const lines = value.split("\n")
  if (lines.length <= sourceLines.length) return value

  const lastLine = sourceLines.at(-1) || ""
  const marker = kind === "quote"
    ? lastLine.match(/^[ \t]*>[ \t]?/)?.[0] || "> "
    : lastLine.match(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/)?.[0] || "- "
  for (let index = sourceLines.length; index < lines.length; index += 1) lines[index] = `${marker}${lines[index]}`
  return lines.join("\n")
}

function maskCommentRanges(source: string, sourceOffset: number, ranges: readonly HiddenCommentRange[]): string {
  if (!ranges.length) return source
  let left = 0
  let right = ranges.length
  while (left < right) {
    const middle = (left + right) >>> 1
    const range = ranges[middle]
    if (!range || range.to <= sourceOffset) left = middle + 1
    else right = middle
  }
  let cursor = 0
  const sourceEnd = sourceOffset + source.length
  const parts: string[] = []
  let masked = false
  for (let index = left; index < ranges.length; index += 1) {
    const range = ranges[index]
    if (!range) continue
    if (range.from >= sourceEnd) break
    const from = Math.max(0, range.from - sourceOffset)
    const to = Math.min(source.length, range.to - sourceOffset)
    if (to <= cursor) continue
    if (from > cursor) parts.push(source.slice(cursor, from))
    parts.push(source.slice(Math.max(cursor, from), to).replace(/[^\r\n]/g, " "))
    cursor = to
    masked = true
  }
  if (!masked) return source
  parts.push(source.slice(cursor))
  return parts.join("")
}

interface InlineCommentTokenProjection {
  text: string
  identity: boolean
  projectedOffsets: number[]
  sourceStarts: number[]
  sourceEnds: number[]
}

function inlineCommentTokenProjection(
  source: string,
  sourceOffset: number,
  ranges: readonly HiddenCommentRange[]
): InlineCommentTokenProjection {
  let left = 0
  let right = ranges.length
  while (left < right) {
    const middle = (left + right) >>> 1
    if (ranges[middle]!.to <= sourceOffset) left = middle + 1
    else right = middle
  }
  const firstPossibleComment = ranges[left]
  if (!firstPossibleComment || firstPossibleComment.from >= sourceOffset + source.length) {
    return { text: source, identity: true, projectedOffsets: [], sourceStarts: [], sourceEnds: [] }
  }
  const projectedOffsets = new Array<number>(source.length + 1)
  const sourceStarts: number[] = [0]
  const sourceEnds: number[] = [0]
  const parts: string[] = []
  let projectedOffset = 0
  let sourceIndex = 0
  while (sourceIndex < source.length) {
    const comment = commentRangeAt(ranges, sourceOffset + sourceIndex)
    if (comment) {
      const skipTo = Math.min(source.length, comment.to - sourceOffset)
      while (sourceIndex < skipTo) {
        projectedOffsets[sourceIndex] = projectedOffset
        const character = source[sourceIndex] ?? ""
        if (character === "\r" || character === "\n") {
          sourceEnds[projectedOffset] = sourceIndex
          parts.push(character)
          projectedOffset += 1
          sourceStarts[projectedOffset] = sourceIndex + 1
          sourceEnds[projectedOffset] = sourceIndex + 1
        } else {
          sourceEnds[projectedOffset] = sourceIndex + 1
        }
        sourceIndex += 1
        projectedOffsets[sourceIndex] = projectedOffset
      }
      continue
    }
    projectedOffsets[sourceIndex] = projectedOffset
    sourceStarts[projectedOffset] ??= sourceIndex
    sourceEnds[projectedOffset] ??= sourceIndex
    parts.push(source[sourceIndex] ?? "")
    projectedOffset += 1
    sourceStarts[projectedOffset] = sourceIndex + 1
    sourceEnds[projectedOffset] = sourceIndex + 1
    sourceIndex += 1
    projectedOffsets[sourceIndex] = projectedOffset
  }
  projectedOffsets[source.length] ??= projectedOffset
  return { text: parts.join(""), identity: false, projectedOffsets, sourceStarts, sourceEnds }
}

function inlineTokenAtProjectedSource(
  projection: InlineCommentTokenProjection,
  sourceIndex: number,
  formatBudget: FormatBudget | null = null
): InlineToken | null {
  if (projection.identity) {
    const token = inlineTokenAt(projection.text.slice(sourceIndex), formatBudget, projection.text[sourceIndex - 1] ?? "", false)
    if (!token) return null
    return {
      ...token,
      contentSourceStart: sourceIndex + (token.contentOffset ?? 0),
      contentSourceEnd: sourceIndex + (token.contentOffset ?? 0) + token.content.length
    }
  }
  const projectedIndex = projection.projectedOffsets[sourceIndex]
  if (projectedIndex === undefined) return null
  const token = inlineTokenAt(projection.text.slice(projectedIndex), formatBudget, projection.text[projectedIndex - 1] ?? "", false)
  if (!token) return null
  const tokenEnd = projection.sourceStarts[projectedIndex + token.length] ?? sourceIndex + token.length
  const contentStartIndex = projectedIndex + (token.contentOffset ?? 0)
  const contentEndIndex = contentStartIndex + token.content.length
  const contentSourceStart = projection.sourceEnds[contentStartIndex] ?? sourceIndex + (token.contentOffset ?? 0)
  const contentSourceEnd = projection.sourceStarts[contentEndIndex] ?? contentSourceStart + token.content.length
  return {
    ...token,
    length: Math.max(0, tokenEnd - sourceIndex),
    contentSourceStart,
    contentSourceEnd
  }
}

function inlineTokenAt(source: string, formatBudget: FormatBudget | null = null, previousCharacter = "", recognizeMath = true): InlineToken | null {
  let match = source.match(/^\\\$/)
  if (match) return { length: (match[0] ?? "").length, content: "$", contentOffset: 1, kind: "escape" }

  match = source.match(/^!\[([^\]]*)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/)
  if (match) return { length: (match[0] ?? "").length, content: match[1] ?? "", contentOffset: 2, kind: "image" }

  match = source.match(/^(\[([^\]]+)\]\(([^\s)]+)(?:\s+["'][^"']*["'])?\))/)
  if (match) return { length: (match[0] ?? "").length, content: match[2] ?? "", contentOffset: 1, kind: "link" }

  match = source.match(/^(\[\[([^\]|]+)(?:\|([^\]]*))?\]\])/)
  if (match) {
    const content = match[3] ?? match[2] ?? ""
    const contentOffset = match[3] === undefined ? 2 : 2 + (match[2] ?? "").length + 1
    return { length: (match[0] ?? "").length, content, contentOffset, kind: "document_link" }
  }

  match = source.match(/^(`+)([^`\r\n]+?)\1/)
  if (match) return { length: (match[0] ?? "").length, content: match[2] ?? "", contentOffset: (match[1] ?? "").length, kind: "code" }

  match = source.match(/^(\*\*|__)(?=\S)(.+?)(?<=\S)\1/)
  if (match) return { length: (match[0] ?? "").length, content: match[2] ?? "", contentOffset: (match[1] ?? "").length, kind: "format", formatType: "strong" }

  match = source.match(/^(~~)(?=\S)(.+?)(?<=\S)\1/)
  if (match) return { length: (match[0] ?? "").length, content: match[2] ?? "", contentOffset: (match[1] ?? "").length, kind: "format", formatType: "strike" }

  match = source.match(/^(?<!\*)(\*)(?!\s)(.+?)(?<!\s)\1(?!\*)/)
  if (match) return { length: (match[0] ?? "").length, content: match[2] ?? "", contentOffset: 1, kind: "format", formatType: "emphasis" }

  match = source.match(/^(?<!_)(_)(?!\s)(.+?)(?<!\s)\1(?!_)/)
  if (match) return { length: (match[0] ?? "").length, content: match[2] ?? "", contentOffset: 1, kind: "format", formatType: "emphasis" }

  // While the server projection is queued, the active DOM still contains its
  // semantic formatting elements. Keep paired delimiters mapped through
  // transient Markdown-invalid keystrokes (for example, a trailing space in
  // an italic span) instead of deleting the author's formatting on that key.
  if (formatBudget?.strong && formatBudget.strong > 0) {
    match = source.match(/^(\*\*|__)([\s\S]+?)\1/)
    if (match) return { length: (match[0] ?? "").length, content: match[2] ?? "", contentOffset: (match[1] ?? "").length, kind: "format", formatType: "strong" }
  }
  if (formatBudget?.strike && formatBudget.strike > 0) {
    match = source.match(/^(~~)([\s\S]+?)\1/)
    if (match) return { length: (match[0] ?? "").length, content: match[2] ?? "", contentOffset: (match[1] ?? "").length, kind: "format", formatType: "strike" }
  }
  if (formatBudget?.emphasis && formatBudget.emphasis > 0) {
    match = source.match(/^(?<!\*)(\*)([\s\S]+?)\1(?!\*)/)
    if (match) return { length: (match[0] ?? "").length, content: match[2] ?? "", contentOffset: 1, kind: "format", formatType: "emphasis" }

    match = source.match(/^(?<!_)(_)([\s\S]+?)\1(?!_)/)
    if (match) return { length: (match[0] ?? "").length, content: match[2] ?? "", contentOffset: 1, kind: "format", formatType: "emphasis" }
  }

  if (recognizeMath) {
    const math = mathSourceAt(source)
    if (math && math.interior !== "" && (math.open !== "$" || previousCharacter !== "$")) {
      return { length: math.end, content: math.interior, kind: "math" }
    }
  }

  return null
}

function inlineFormatBudget(element: Element | null): FormatBudget | null {
  if (!element?.querySelectorAll) return null

  // Revealed spans replaced their elements; count them by dataset so
  // the tokenizer budget still matches the source constructs.
  return {
    strong: element.querySelectorAll("strong, b, [data-editor-inline-format='strong']").length,
    emphasis: element.querySelectorAll("em, i, [data-editor-inline-format='emphasis']").length,
    strike: element.querySelectorAll("del, s, strike, [data-editor-inline-format='strike']").length
  }
}

// The reveal tokenizer must agree with inlineTokenAt on every mapped
// token boundary; any divergence refuses (safe direction: recover).
// Walk top-level tokens with a throwaway budget clone: mapped starts
// are always top-level (pairing is outermost-only), so each must
// appear here with equal length and kind.
function revealTokensAgree(source: string, actives: RevealActives, budget: FormatBudget | null, commentRanges: readonly HiddenCommentRange[] = []): boolean {
  const seen = new Map<number, { length: number; kind: string; formatType: string | undefined }>()
  const walk = budget ? { ...budget } : null
  const tokenSource = maskCommentRanges(source, 0, commentRanges)
  const tokenProjection = inlineCommentTokenProjection(source, 0, commentRanges)
  const sourceMathCommentRanges = mathCommentRanges(commentRanges)
  let index = 0
  while (index < source.length) {
    const comment = commentRangeAt(commentRanges, index)
    if (comment) {
      index += Math.min(comment.to, source.length) - index
      continue
    }
    const token = inlineTokenAtProjectedSource(tokenProjection, index, walk) ||
      commentAwareMathTokenAt(source, index, 0, sourceMathCommentRanges, source[index - 1] ?? "", tokenSource)
    if (!token) {
      index += 1
      continue
    }
    if (token.formatType && walk) walk[token.formatType] -= 1
    if (token.kind === "format" || token.kind === "code" || token.kind === "link" || token.kind === "document_link") {
      seen.set(index, { length: token.length, kind: token.kind, formatType: token.formatType })
    }
    index += token.length
  }
  for (const [start, entry] of actives) {
    const found = seen.get(start)
    if (!found || found.length !== entry.token.end - entry.token.start) return false
    if (entry.token.kind === "code" && found.kind !== "code") return false
    if (entry.token.kind === "format" && (found.kind !== "format" || found.formatType !== entry.token.formatType)) return false
    if (entry.token.kind === "link" && found.kind !== "link") return false
    if (entry.token.kind === "document_link" && found.kind !== "document_link") return false
  }
  return true
}

export function protectedElementsFor(element: Element | null): HTMLElement[] {
  return [...(element?.querySelectorAll<HTMLElement>("[data-editor-math-source]:not([data-editor-math-active]), [data-editor-image-source]") || [])]
}

export function allMathElementsFor(element: Element | null): HTMLElement[] {
  return [...(element?.querySelectorAll<HTMLElement>("[data-editor-math-source], [data-editor-math-active]") || [])]
}

function hasMatchingActiveMathDelimiter(source: string, allMathElements: HTMLElement[], sourceAtoms: number, protectedAtomCount: number, expectedAtoms: number, commentRanges: readonly HiddenCommentRange[], sourceCommentRanges: readonly HiddenCommentRange[] = commentRanges): boolean {
  const missingAtoms = expectedAtoms - sourceAtoms
  if (missingAtoms <= 0 || sourceAtoms < protectedAtomCount) return false

  // An active span can outlive the source token while its empty delimiters
  // are being edited. Count that mismatch only when a delimiter pair appears
  // at the same math position in the source and DOM.
  return matchingEmptyActiveMathCount(source, allMathElements, commentRanges, 0, { mathIndex: 0, count: 0 }, sourceCommentRanges) === missingAtoms
}

function matchingEmptyActiveMathCount(
  source: string,
  allMathElements: HTMLElement[],
  commentRanges: readonly HiddenCommentRange[],
  sourceOffset = 0,
  state: { mathIndex: number; count: number } = { mathIndex: 0, count: 0 },
  sourceCommentRanges: readonly HiddenCommentRange[] = commentRanges
): number {
  const tokenSource = maskCommentRanges(source, sourceOffset, sourceCommentRanges)
  const tokenProjection = inlineCommentTokenProjection(source, sourceOffset, sourceCommentRanges)
  const sourceMathCommentRanges = mathCommentRanges(sourceCommentRanges)
  for (let index = 0; index < source.length;) {
    const comment = commentRangeAt(commentRanges, sourceOffset + index)
    if (comment) {
      index += Math.min(source.length, comment.to - sourceOffset) - index
      continue
    }
    const emptyMath = activeEmptyMathTokenAt(source, index, allMathElements[state.mathIndex], sourceOffset, sourceCommentRanges)
    if (emptyMath?.commentGap) {
      state.mathIndex += 1
      state.count += 1
      index += emptyMath.length
      continue
    }

    const token = inlineTokenAtProjectedSource(tokenProjection, index) ||
      commentAwareMathTokenAt(source, index, sourceOffset, sourceMathCommentRanges, source[index - 1] ?? "", tokenSource)
    if (token) {
      if (token.kind === "math") state.mathIndex += 1
      else if (token.kind === "link" || token.kind === "format") {
        const contentStart = token.contentSourceStart ?? index + (token.contentOffset ?? 0)
        const contentEnd = token.contentSourceEnd ?? contentStart + token.content.length
        const contentSource = source.slice(contentStart, contentEnd)
        matchingEmptyActiveMathCount(contentSource, allMathElements, commentRanges, sourceOffset + contentStart, state, sourceCommentRanges)
      }
      index += token.length
      continue
    }

    if (emptyMath) {
      state.mathIndex += 1
      state.count += 1
      index += emptyMath.length
      continue
    }

    const codePoint = source.codePointAt(index) ?? 0
    index += codePoint > 0xffff ? 2 : 1
  }

  return state.count
}

function activeEmptyMathTokenAt(
  source: string,
  index: number,
  element: HTMLElement | undefined,
  sourceOffset = 0,
  sourceCommentRanges: readonly HiddenCommentRange[] = []
): ActiveEmptyMathToken | null {
  if (element?.dataset?.editorMathActive !== "true") return null

  const open = element.dataset.editorMathOpen || "$"
  const close = element.dataset.editorMathClose || open
  if (!source.startsWith(open, index)) return null

  let closeStart = index + open.length
  let commentGap = false
  while (true) {
    const comment = commentRangeAt(sourceCommentRanges, sourceOffset + closeStart)
    if (!comment || comment.from !== sourceOffset + closeStart) break
    const next = Math.min(source.length, comment.to - sourceOffset)
    if (next <= closeStart) break
    closeStart = next
    commentGap = true
  }
  if (!source.startsWith(close, closeStart)) return null
  const length = closeStart + close.length - index

  if (open.startsWith("$") && close.startsWith("$")) {
    if (source[index - 1] === "$" || source[index + length] === "$") return null
  } else if (isEscapedAt(source, index)) {
    return null
  }

  return { length, content: "", kind: "math", ...(commentGap ? { commentGap: true } : {}) }
}

function isEscapedAt(source: string, index: number): boolean {
  let backslashes = 0
  for (let offset = index - 1; offset >= 0 && source[offset] === "\\"; offset -= 1) backslashes += 1
  return backslashes % 2 === 1
}

function atomMarker(index: number): string {
  return `\uE000${index.toString(36)}\uE001`
}

// Match rendered root items with their source slices before comparing edits.
// A baseline rendered from the current source distinguishes layout whitespace
// from an actual whitespace edit, including inside loose nested lists.
function markdownForArtItems(source: string, element: Element, protectedElements: HTMLElement[], revealActives?: RevealActives | null): string {
  if (revealActives === null) return source
  const list = element.querySelector(".elef-art-list")
  if (!list) return source
  const lineOffsets = [0]
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === "\n") lineOffsets.push(index + 1)
  }
  const roots = parseArtMarkdown(source)
    .filter(token => token.type === "list_item_open" && token.level === 1 && token.map)
    .map(token => ({ index: lineOffsets[token.map?.[0] ?? -1] }))
  if (roots[0]?.index !== 0) return source
  const items = [...list.children] as HTMLElement[]
  if (roots.length !== items.length) return source

  const current: string[] = []
  visibleTextWithProtectedAtoms(element, protectedElements.length, source, current)
  const baseline = element.cloneNode(true) as HTMLElement
  const baselineList = baseline.querySelector(".elef-art-list")
  if (!baselineList) return source
  const rendered = document.createElement("div")
  try {
    rendered.innerHTML = renderProjectedArtBlock(projectMarkdownComments(source).text)
  } catch {
    return source
  }
  const renderedList = rendered.querySelector(".elef-art-list")
  if (!renderedList) return source
  baselineList.replaceWith(renderedList)
  if (revealActives?.size) {
    const pairs = pairRevealables(source, outermostRevealables(baseline))
    if (!pairs) return source
    for (const [offset, active] of revealActives) {
      const pair = pairs.find(candidate => candidate.token.start === offset && candidate.token.end === active.token.end)
      if (!pair) return source
      const span = active.span.cloneNode(false) as HTMLElement
      span.textContent = source.slice(active.token.start, active.token.end)
      pair.element.replaceWith(span)
    }
  }
  // The renderer emits bare math and images; the live editor wraps those
  // atoms with source metadata. Pair them in document order before extracting
  // text, and refuse a mismatch rather than guessing at their source ranges.
  const renderedAtoms = [...baseline.querySelectorAll(".katex, img")].filter(candidate => !candidate.parentElement?.closest(".katex"))
  if (renderedAtoms.length !== protectedElements.length) return source
  for (let index = 0; index < renderedAtoms.length; index += 1) {
    const renderedAtom = renderedAtoms[index]
    const liveAtom = protectedElements[index]
    if (!renderedAtom || !liveAtom || (renderedAtom.matches(".katex") !== liveAtom.hasAttribute("data-editor-math-source"))) return source
    renderedAtom.replaceWith(liveAtom.cloneNode(true))
  }
  if (protectedElementsFor(baseline).length !== protectedElements.length) return source
  const original: string[] = []
  visibleTextWithProtectedAtoms(baseline, protectedElements.length, source, original)
  if (original.length !== items.length || current.length !== items.length) return source

  const output: string[] = []
  let atomOffset = 0
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    const start = roots[index]?.index
    const next = roots[index + 1]?.index ?? source.length
    if (!item || start === undefined) return source
    const end = next < source.length ? next - (source.slice(next - 2, next) === "\r\n" ? 2 : 1) : next
    const itemSource = source.slice(start, end)
    const itemProtected = protectedElementsFor(item)
    const localize = (value: string) => value.replace(/\uE000([0-9a-z]+)\uE001/g, (_match, number: string) => atomMarker(parseInt(number, 36) - atomOffset))
    const before = localize(original[index] ?? "")
    const after = localize(current[index] ?? "")
    atomOffset += itemProtected.length
    if (before === after) {
      output.push(source.slice(start, next))
      continue
    }
    const comments = projectMarkdownComments(itemSource)
    const itemActives: RevealActives = new Map()
    for (const [offset, active] of revealActives ?? []) {
      if (offset >= start && offset < end) itemActives.set(offset - start, active)
    }
    const projection = structuredBlockProjection(itemSource, "list", itemProtected, inlineFormatBudget(item), { preserveEmptyLines: true }, allMathElementsFor(item), itemActives, comments.removedRanges, comments.sourceCommentRanges)
    const mapping = artTextBoundaries(before, projection.text)
    if (!mapping) return source
    const { prefix, suffix } = commonEditBounds(before, after)
    const projectedFrom = mapping[prefix]
    const projectedTo = mapping[before.length - suffix]
    if (projectedFrom === undefined || projectedTo === undefined) return source
    const from = projection.boundaries[projectedFrom]
    const to = projection.boundaries[projectedTo]
    if (from === undefined || to === undefined || from > to) return source
    const markerWidth = itemSource.match(/^( {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+)/)?.[0].length ?? 2
    const insertion = after.slice(prefix, after.length - suffix).replace(/\u00a0/g, " ")
      .replace(/\n/g, (itemSource.includes("\r\n") ? "\r\n" : "\n") + " ".repeat(markerWidth))
    if (insertion.includes("\uE000")) return source
    output.push(replaceSourceRangeKeepingComments(itemSource, from, to, insertion, comments.sourceCommentRanges) + source.slice(end, next))
  }
  return output.join("")
}

// Only map whitespace boundaries when their correspondence is unambiguous.
// Unmappable edits are retained in the editor rather than spliced across
// Markdown syntax or an unrelated list item.
function artTextBoundaries(rendered: string, projected: string): Array<number | undefined> | null {
  const map: Array<number | undefined> = []
  let left = 0
  let right = 0
  const assign = (at: number, value: number) => {
    if (map[at] === undefined) map[at] = value
    else if (map[at] !== value) map[at] = -1
  }
  while (left < rendered.length || right < projected.length) {
    assign(left, right)
    if (/\s/.test(rendered[left] ?? "") || /\s/.test(projected[right] ?? "")) {
      const startLeft = left
      const startRight = right
      while (/\s/.test(rendered[left] ?? "")) left += 1
      while (/\s/.test(projected[right] ?? "")) right += 1
      if (rendered.slice(startLeft, left) === projected.slice(startRight, right)) {
        for (let i = 1; i < left - startLeft; i += 1) assign(startLeft + i, startRight + i)
      }
      assign(left, right)
      continue
    }
    if (rendered[left] !== projected[right] || left >= rendered.length || right >= projected.length) return null
    left += 1
    right += 1
  }
  assign(left, right)
  return map.map(value => value === -1 ? undefined : value)
}

function visibleTextWithProtectedAtoms(element: Element, count: number, artSource?: string, artItems?: string[]): string {
  const clone = element.cloneNode(true) as HTMLElement
  const nodes = protectedElementsFor(clone)
  if (nodes.length !== count) return (element as HTMLElement).innerText || element.textContent || ""

  nodes.forEach((node, index) => node.replaceWith(document.createTextNode(atomMarker(index))))
  // Art columns and rows create visual line breaks inside a single source
  // item. Restore the inline separator on this detached copy only.
  const list = clone.querySelector(".elef-art-list")
  if (list) {
    list.classList.remove("elef-art-list")
    for (const description of list.querySelectorAll(".elef-art-description")) {
      description.classList.remove("elef-art-description")
      description.before("- ")
    }
    for (const paragraph of list.querySelectorAll(":scope > li > p:only-child, :scope > li > p:first-child:has(+ ul, + ol)")) {
      paragraph.replaceWith(...paragraph.childNodes)
    }
    // Markdown soft breaks are literal newlines in rendered text nodes, but
    // innerText normally collapses them to spaces. Keep those boundaries for
    // the source differ without exposing whitespace between block elements.
    const walker = document.createTreeWalker(list, NodeFilter.SHOW_TEXT)
    const multiline: Text[] = []
    while (walker.nextNode()) {
      const node = walker.currentNode as Text
      if (!node.data.includes("\n")) continue
      const parent = node.parentElement
      // A soft break between inline elements can be a text node containing
      // only a newline. Whitespace directly inside list containers, however,
      // also includes renderer formatting between block elements.
      const inlineBoundary = parent && !parent.matches("ul, ol, li")
      const inlineSibling = (sibling: ChildNode | null) => sibling instanceof Element &&
        !sibling.matches("ul, ol, li, p, div, section, blockquote, pre")
      if (/\S/.test(node.data) || inlineBoundary ||
          (parent?.matches("li") && inlineSibling(node.previousSibling) && inlineSibling(node.nextSibling))) multiline.push(node)
    }
    for (const node of multiline) {
      const span = document.createElement("span")
      span.style.whiteSpace = "pre-line"
      node.replaceWith(span)
      span.append(node)
    }
  }
  clone.setAttribute("aria-hidden", "true")
  clone.contentEditable = "false"
  clone.style.cssText += ";position:fixed!important;left:-100000px!important;top:0!important;pointer-events:none!important;z-index:-1!important"
  const parent = element.parentElement || document.body
  parent.append(clone)
  try {
    if (list && artItems) {
      for (const item of list.children) {
        const htmlItem = item as HTMLElement
        artItems.push((htmlItem.innerText || htmlItem.textContent || "").replace(/\n+$/, ""))
      }
    }
    if (list && artSource) {
      const gaps = artSource.split(/\n(?=[-*+][ \t]|\d+[.)][ \t])/)
      const items = [...list.children] as HTMLElement[]
      if (gaps.length === items.length) {
        return items.map((item, index) => {
          const text = (item.innerText || item.textContent || "").replace(/\n+$/, "")
          const lines = gaps[index]?.split(/\r?\n/) ?? []
          let blankCount = 0
          while (lines.length > 1 && lines.at(-1)?.trim() === "") { lines.pop(); blankCount += 1 }
          return index < items.length - 1 ? text + "\n".repeat(blankCount) : text
        }).join("\n")
      }
    }
    return clone.innerText || clone.textContent || ""
  } finally {
    clone.remove()
  }
}

function commentAwareMathTokenAt(
  source: string,
  index: number,
  sourceOffset: number,
  comments: readonly MathCommentRange[],
  previousCharacter: string,
  projectedSource: string
): InlineToken | null {
  const math = mathSourceAt(source, index, comments, sourceOffset)
  if (!math || math.interior === "" || (math.open === "$" && previousCharacter === "$")) return null
  return {
    length: math.end - index,
    content: projectedSource.slice(math.contentStart ?? index + math.open.length, math.end - math.close.length),
    contentOffset: math.open.length,
    kind: "math"
  }
}

function sourceAtomCounts(
  source: string,
  commentRanges: readonly HiddenCommentRange[] = hiddenCommentRanges(source),
  sourceOffset = 0,
  sourceCommentRanges: readonly HiddenCommentRange[] = commentRanges,
  sourceMathCommentRanges: readonly MathCommentRange[] = mathCommentRanges(sourceCommentRanges)
): { math: number; image: number; total: number } {
  const counts = { math: 0, image: 0 }
  const tokenSource = maskCommentRanges(source, sourceOffset, sourceCommentRanges)
  const tokenProjection = inlineCommentTokenProjection(source, sourceOffset, sourceCommentRanges)
  for (let index = 0; index < source.length;) {
    const comment = commentRangeAt(commentRanges, sourceOffset + index)
    if (comment) {
      index += Math.min(comment.to, sourceOffset + source.length) - (sourceOffset + index)
      continue
    }
    const token = inlineTokenAtProjectedSource(tokenProjection, index) ||
      commentAwareMathTokenAt(source, index, sourceOffset, sourceMathCommentRanges, source[index - 1] ?? "", tokenSource)
    if (!token) {
      const codePoint = source.codePointAt(index) ?? 0
      index += codePoint > 0xffff ? 2 : 1
      continue
    }
    if (token.kind === "math") counts.math += 1
    else if (token.kind === "image") counts.image += 1
    else if (token.kind === "link" || token.kind === "format") {
      const contentStart = token.contentSourceStart ?? index + (token.contentOffset ?? 0)
      const contentEnd = token.contentSourceEnd ?? contentStart + token.content.length
      const contentSource = source.slice(contentStart, contentEnd)
      const nested = sourceAtomCounts(contentSource, commentRanges, sourceOffset + contentStart, sourceCommentRanges, sourceMathCommentRanges)
      counts.math += nested.math
      counts.image += nested.image
    }
    index += token.length
  }
  return { ...counts, total: counts.math + counts.image }
}
