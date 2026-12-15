// Native selections can span independent contenteditable hosts (or page
// fragments). Browsers cannot reliably edit that range as one operation.
// Resolve both endpoints before mutation and commit the same source range
// the editing engine would replace in source mode.
import {
  expandDeletionAcrossEmptyInlineCode,
  markdownCodeFenceMarkerAt,
  markdownCodeRanges,
  prepareMarkdownCommentInsertion,
  projectMarkdownComments
} from "@elef/work-model/markdown-comments"

export interface ProjectionRangeInput {
  readonly inputType: string
  readonly data?: string | null | undefined
  readonly cancelable?: boolean | undefined
  readonly isComposing?: boolean | undefined
  preventDefault?(): void
  readonly dataTransfer?: {
    getData(type: string): string
  } | null | undefined
}

export interface ProjectionRangeEdit {
  from: number
  to: number
  insert: string
  insertedLength?: number
}

function markdownCodeRangeAt(ranges: readonly { start: number; end: number }[], offset: number): { start: number; end: number } | null {
  let left = 0
  let right = ranges.length
  while (left < right) {
    const middle = (left + right) >>> 1
    const candidate = ranges[middle]
    if (!candidate) break
    if (candidate.end <= offset) left = middle + 1
    else right = middle
  }
  const range = ranges[left]
  return range && range.start <= offset && offset < range.end ? range : null
}

function firstCommentFrom(
  comments: readonly { from: number; to: number }[],
  offset: number,
  inclusive: boolean
): { from: number; to: number } | null {
  let left = 0
  let right = comments.length
  while (left < right) {
    const middle = (left + right) >>> 1
    const comment = comments[middle]
    if (!comment) break
    const startsBefore = inclusive ? comment.from < offset : comment.from <= offset
    if (startsBefore) left = middle + 1
    else right = middle
  }
  return comments[left] ?? null
}

// Text-only collapsed inserts after a word character cannot create or remove
// a comment delimiter or change a Markdown block boundary. This local check
// keeps ordinary typing out of the full-document comment parser.
export function canSkipCommentProjectionForPlainTextEdit(source: string, edit: ProjectionRangeEdit): boolean {
  if (edit.from !== edit.to || edit.from < 0 || edit.from > source.length || !edit.insert) return false
  if (!/^[\p{L}\p{N}\p{M} ]+$/u.test(edit.insert)) return false
  const isWordCharacter = (character: string | undefined): boolean => Boolean(character && /[\p{L}\p{N}\p{M}]/u.test(character))
  if (!isWordCharacter(source[edit.from - 1])) return false
  const context = source.slice(Math.max(0, edit.from - 4), edit.from) + source.slice(edit.from, edit.from + 4)
  if (/^\d+$/.test(edit.insert) && extendsMaximumOrderedListMarker(source, edit.from, edit.insert.length)) return false
  return /^[\p{L}\p{N}\p{M} ]*$/u.test(context)
}

// Safe collapsed text edits inside an already-read visual block need no
// document-wide comment projection. Deletions are limited to a plain-text
// neighborhood so they cannot join Markdown punctuation into an HTML comment
// delimiter or remove part of one. Edits near a block edge use the full
// source path because the surrounding source is not available here.
export function canSkipCommentProjectionForPlainTextChange(source: string, edit: ProjectionRangeEdit): boolean {
  if (canSkipCommentProjectionForPlainTextEdit(source, edit)) return true
  if (edit.insert !== "" || edit.from >= edit.to || edit.from < 4 || edit.to > source.length - 4) return false
  const neighborhood = source.slice(edit.from - 4, edit.from) +
    source.slice(edit.from, edit.to) +
    source.slice(edit.to, edit.to + 4)
  return /^[\p{L}\p{N}\p{M} ]+$/u.test(neighborhood)
}

function extendsMaximumOrderedListMarker(source: string, offset: number, insertedDigits: number): boolean {
  const lineStart = Math.max(source.lastIndexOf("\n", offset - 1), source.lastIndexOf("\r", offset - 1)) + 1
  const lineEndCandidates = [source.indexOf("\n", offset), source.indexOf("\r", offset)].filter(index => index >= 0)
  const lineEnd = lineEndCandidates.length ? Math.min(...lineEndCandidates) : source.length
  const line = source.slice(lineStart, lineEnd)
  const marker = /^ {0,3}(\d{9})[.)][ \t]/.exec(line)
  if (!marker) return false
  const markerDigits = marker[1]
  if (!markerDigits) return false
  const digitStart = lineStart + (marker.index ?? 0) + marker[0].indexOf(markerDigits)
  return offset >= digitStart && offset <= digitStart + markerDigits.length && insertedDigits > 0
}

// An opener can be formed across the edit's left or right edge. When a hidden
// note is retained to the right, escape a new opener that would consume it.
function protectBoundaryCommentOpener(
  source: string,
  from: number,
  to: number,
  insert: string,
  retainsComment: boolean,
  retainedCommentStart?: number,
  retainedText = ""
): ProjectionRangeEdit | null {
  if (!retainsComment) return null
  const candidate = source.slice(0, from) + insert + retainedText + source.slice(to)
  const insertedEnd = from + insert.length
  const retainedStartAfterEdit = retainedText
    ? retainedCommentStart
    : retainedCommentStart !== undefined && retainedCommentStart >= to
    ? retainedCommentStart + insert.length - (to - from)
    : retainedCommentStart
  if (retainedStartAfterEdit !== undefined) {
    const fence = markdownCodeFenceMarkerAt(candidate, retainedStartAfterEdit)
    const markerCrossesEditBoundary = fence && (fence.from < from || fence.to > insertedEnd)
    if (fence && markerCrossesEditBoundary && fence.from <= insertedEnd && fence.to >= from) {
      const safeFrom = Math.min(fence.from, from)
      const markerOffset = fence.from - safeFrom
      const segment = candidate.slice(safeFrom, insertedEnd)
      const safeInsert = `${segment.slice(0, markerOffset)}\\${segment.slice(markerOffset)}`
      return { from: safeFrom, to, insert: safeInsert, insertedLength: safeInsert.length }
    }
  }
  const formedOpeners: number[] = []
  const openerSearchEnd = Math.min(candidate.length, insertedEnd + (insert ? 0 : 1))
  for (let cursor = Math.max(0, from - "<!--".length + 1); cursor <= openerSearchEnd;) {
    const openerStart = candidate.indexOf("<!--", cursor)
    if (openerStart < 0 || openerStart > openerSearchEnd) break
    cursor = openerStart + 1
    const openerEnd = openerStart + "<!--".length
    const touchesEdit = insert
      ? openerStart < insertedEnd && openerEnd > from
      : openerStart < from && openerEnd > from
    if (touchesEdit) formedOpeners.push(openerStart)
  }
  if (!formedOpeners.length) return null

  const codeRanges = markdownCodeRanges(candidate)
  const comments = projectMarkdownComments(candidate).sourceCommentRanges
  const commentsByStart = new Map(comments.map(comment => [comment.from, comment]))
  for (const openerStart of formedOpeners) {
    if (markdownCodeRangeAt(codeRanges, openerStart)) continue
    const comment = commentsByStart.get(openerStart)
    if (!comment) continue
    if (retainedStartAfterEdit !== undefined && comment.to <= retainedStartAfterEdit) continue

    const safeFrom = Math.min(openerStart, from)
    const relativeOpener = openerStart - safeFrom
    const segment = candidate.slice(safeFrom, insertedEnd)
    const safeInsert = `${segment.slice(0, relativeOpener)}\\${segment.slice(relativeOpener)}`
    return { from: safeFrom, to, insert: safeInsert, insertedLength: safeInsert.length }
  }
  return null
}

export function projectionRangeCrossesHiddenComment(source: string, from: number, to: number): boolean {
  if (from >= to || !source.includes("<!--")) return false
  const comments = projectMarkdownComments(source).sourceCommentRanges
  const range = resolveCommentTouchingRange(from, to, comments)
  return comments.some(comment => comment.from < range.to && comment.to > range.from)
}

export function expandProjectionRangeToComments(source: string, from: number, to: number): { from: number; to: number } {
  if (from >= to || !source.includes("<!--")) return { from, to }
  const comments = projectMarkdownComments(source).sourceCommentRanges
  const range = resolveCommentTouchingRange(from, to, comments)
  return expandRangeToComments(range.from, range.to, comments)
}

function resolveCommentTouchingRange(
  from: number,
  to: number,
  comments: readonly { from: number; to: number }[]
): { from: number; to: number } {
  let resolvedFrom = from
  for (const comment of comments) {
    if (comment.from > resolvedFrom) break
    if (comment.from === resolvedFrom) resolvedFrom = comment.to
  }

  let resolvedTo = to
  for (let index = comments.length - 1; index >= 0; index -= 1) {
    const comment = comments[index]
    if (!comment || comment.to > resolvedTo) continue
    if (comment.to < resolvedTo) break
    resolvedTo = comment.from
  }

  return resolvedFrom < resolvedTo ? { from: resolvedFrom, to: resolvedTo } : { from, to }
}

function expandRangeToComments(from: number, to: number, comments: readonly { from: number; to: number }[]): { from: number; to: number } {
  let expandedFrom = from
  let expandedTo = to
  for (const range of comments) {
    if (range.from < expandedFrom && expandedFrom < range.to) expandedFrom = range.from
    if (range.from < expandedTo && expandedTo < range.to) expandedTo = range.to
  }
  return { from: expandedFrom, to: expandedTo }
}

export function preserveProjectionComments(source: string, edit: ProjectionRangeEdit): ProjectionRangeEdit {
  return preventEditFromExposingHiddenComment(source, preserveProjectionCommentsCore(source, edit))
}

function preserveProjectionCommentsCore(source: string, edit: ProjectionRangeEdit): ProjectionRangeEdit {
  if (canSkipCommentProjectionForPlainTextEdit(source, edit)) return edit
  if (!source.includes("<!--")) return edit
  const comments = projectMarkdownComments(source).sourceCommentRanges
  if (edit.from === edit.to && isCommentOpenerFormedInCode(source, edit) &&
      !comments.some(range => range.from >= edit.from)) return edit
  if (edit.from === edit.to) {
    const adjacent = comments.find(range => range.from === edit.from)
    if (!adjacent) {
      const laterComment = firstCommentFrom(comments, edit.from, false)
      if (!laterComment) return edit
      const boundary = protectBoundaryCommentOpener(source, edit.from, edit.to, edit.insert, true, laterComment.from)
      if (!boundary && !/[`~<>!-]/.test(edit.insert)) return edit
      const insert = prepareMarkdownCommentInsertion(
        boundary?.insert ?? edit.insert,
        "",
        source.slice(edit.to),
        source.slice(0, boundary?.from ?? edit.from),
        { start: laterComment.from - edit.from, end: laterComment.to - edit.from },
        source
      )
      return insert === edit.insert && !boundary
        ? edit
        : { ...edit, from: boundary?.from ?? edit.from, insert, insertedLength: insert.length }
    }

    let insert = hasOddTrailingBackslashes(source, edit.from, edit.insert) ? `${edit.insert}\\` : edit.insert
    const boundary = protectBoundaryCommentOpener(source, edit.from, edit.to, insert, true, adjacent.from)
    if (boundary) {
      insert = prepareMarkdownCommentInsertion(
        boundary.insert,
        source.slice(adjacent.from, adjacent.to),
        source.slice(adjacent.to),
        source.slice(0, boundary.from),
        undefined,
        source
      )
      return { ...edit, from: boundary.from, insert, insertedLength: insert.length }
    }
    const safeInsert = prepareMarkdownCommentInsertion(
      insert,
      source.slice(adjacent.from, adjacent.to),
      source.slice(adjacent.to),
      source.slice(0, edit.from),
      undefined,
      source
    )
    return { ...edit, insert: safeInsert, insertedLength: safeInsert.length }
  }
  if (edit.from > edit.to) return edit
  let expanded = expandRangeToComments(edit.from, edit.to, comments)
  const emptyCodeDeletion = expandDeletionAcrossEmptyInlineCode(source, expanded.from, expanded.to, edit.insert)
  if (emptyCodeDeletion) {
    expanded = { ...expanded, from: emptyCodeDeletion.from, to: emptyCodeDeletion.to }
  }
  const crossed = comments.filter(range => range.from < expanded.to && range.to > expanded.from)
  if (!crossed.length) {
    const adjacent = comments.find(range => range.from === expanded.to)
    const laterComment = adjacent ? null : firstCommentFrom(comments, expanded.to, true)
    let safeFrom = expanded.from
    let insert = adjacent && hasOddTrailingBackslashes(source, expanded.from, edit.insert)
      ? `${edit.insert}\\`
      : edit.insert
    const retainedComment = adjacent ?? laterComment
    const boundary = protectBoundaryCommentOpener(
      source,
      safeFrom,
      expanded.to,
      insert,
      Boolean(retainedComment),
      retainedComment?.from
    )
    if (boundary) {
      safeFrom = boundary.from
      insert = boundary.insert
    }
    if (adjacent) {
      insert = prepareMarkdownCommentInsertion(
        insert,
        source.slice(adjacent.from, adjacent.to),
        source.slice(adjacent.to),
        source.slice(0, safeFrom),
        undefined,
        source
      )
    } else if (laterComment && (boundary || /[`~<>!-]/.test(insert) || /[`~<>!-]/.test(source.slice(expanded.from, expanded.to)))) {
      insert = prepareMarkdownCommentInsertion(
        insert,
        "",
        source.slice(expanded.to),
        source.slice(0, safeFrom),
        { start: laterComment.from - expanded.to, end: laterComment.to - expanded.to },
        source
      )
    }
    return insert === edit.insert && safeFrom === expanded.from
      ? { ...edit, ...expanded }
      : { ...edit, from: safeFrom, to: expanded.to, insert, insertedLength: insert.length }
  }
  let insert = edit.insert
  let retainedComments = ""
  for (const range of crossed) {
    const preserved = source.slice(range.from, range.to)
    if (range.containerPrefix) {
      if (!/[\r\n]$/.test(`${insert}${retainedComments}`)) retainedComments += sourceLineEnding(source)
      retainedComments += range.containerPrefix
    } else {
      if (hasOddTrailingBackslashes(source, expanded.from, `${insert}${retainedComments}`)) {
        insert += "\\"
      }
    }
    retainedComments += preserved
  }
  let safeFrom = expanded.from
  const retainedCommentOffset = retainedComments.indexOf("<!--")
  const retainedCommentStart = retainedCommentOffset < 0
    ? undefined
    : safeFrom + insert.length + retainedCommentOffset
  const boundary = protectBoundaryCommentOpener(
    source,
    safeFrom,
    expanded.to,
    insert,
    retainedCommentStart !== undefined,
    retainedCommentStart,
    retainedComments
  )
  if (boundary) {
    safeFrom = boundary.from
    insert = boundary.insert
  }
  insert = prepareMarkdownCommentInsertion(
    insert,
    retainedComments,
    source.slice(expanded.to),
    source.slice(0, safeFrom),
    undefined,
    source
  )
  return { from: safeFrom, to: expanded.to, insert: `${insert}${retainedComments}`, insertedLength: insert.length }
}

function preventEditFromExposingHiddenComment(source: string, edit: ProjectionRangeEdit): ProjectionRangeEdit {
  if (!source.includes("<!--") || !/[`~]/.test(edit.insert)) return edit
  const sourceComments = projectMarkdownComments(source).sourceCommentRanges
  if (!sourceComments.length) return edit
  const retainedStarts = sourceComments
    .filter(comment => !(comment.from < edit.to && comment.to > edit.from))
    .map(comment => comment.from < edit.from
      ? comment.from
      : comment.from + edit.insert.length - (edit.to - edit.from))
  if (!retainedStarts.length) return edit

  const originalCandidate = source.slice(0, edit.from) + edit.insert + source.slice(edit.to)
  let candidate = originalCandidate
  let caretOffset = edit.from + (edit.insertedLength ?? edit.insert.length)
  const cancelUnsafeEdit = (): ProjectionRangeEdit => ({ from: edit.from, to: edit.from, insert: "", insertedLength: 0 })
  const editForCandidate = (): ProjectionRangeEdit => {
    let from = 0
    while (from < source.length && from < candidate.length && source[from] === candidate[from]) from += 1
    let to = source.length
    let candidateEnd = candidate.length
    while (to > from && candidateEnd > from && source[to - 1] === candidate[candidateEnd - 1]) {
      to -= 1
      candidateEnd -= 1
    }
    const insert = candidate.slice(from, candidateEnd)
    return { from, to, insert, insertedLength: Math.max(0, Math.min(insert.length, caretOffset - from)) }
  }

  while (true) {
    const projectedStarts = new Set(
      projectMarkdownComments(candidate).sourceCommentRanges.map(comment => comment.from)
    )
    const exposedStart = retainedStarts.find(start => !projectedStarts.has(start))
    if (exposedStart === undefined) return candidate === originalCandidate ? edit : editForCandidate()
    if (!candidate.startsWith("<!--", exposedStart)) return cancelUnsafeEdit()

    const codeRanges = markdownCodeRanges(candidate)
    const code = markdownCodeRangeAt(codeRanges, exposedStart)
    if (!code) return cancelUnsafeEdit()

    const fence = markdownCodeFenceMarkerAt(candidate, exposedStart)
    let inlineCodeMarker = false
    let markerStart: number | null = null
    let markerEnd: number | null = null
    if (fence) {
      markerStart = fence.from
      markerEnd = fence.to
    } else {
      inlineCodeMarker = true
      const marker = /^`+/.exec(candidate.slice(code.start))?.[0]
      if (!marker) return cancelUnsafeEdit()
      const openingEnd = code.start + marker.length
      if (code.start <= exposedStart && exposedStart < code.end) {
        markerStart = code.start
        markerEnd = openingEnd
      }
    }
    if (markerStart === null || markerEnd === null) return cancelUnsafeEdit()

    let precedingBackslashes = 0
    for (let cursor = markerStart - 1; cursor >= 0 && candidate[cursor] === "\\"; cursor -= 1) precedingBackslashes += 1
    if (precedingBackslashes % 2 === 1) return cancelUnsafeEdit()
    const marker = candidate.slice(markerStart, markerEnd)
    const escapedMarker = inlineCodeMarker
      ? marker.replace(/`/g, "\\`")
      : `\\${marker}`
    const delta = escapedMarker.length - marker.length
    candidate = candidate.slice(0, markerStart) + escapedMarker + candidate.slice(markerEnd)
    for (let index = 0; index < retainedStarts.length; index += 1) {
      const start = retainedStarts[index]
      if (start !== undefined && start >= markerEnd) retainedStarts[index] = start + delta
    }
    if (markerEnd <= caretOffset) caretOffset += delta
  }
}

function isCommentOpenerFormedInCode(source: string, edit: ProjectionRangeEdit): boolean {
  const result = `${source.slice(0, edit.from)}${edit.insert}${source.slice(edit.to)}`
  const openerStart = Math.max(0, edit.from - 3)
  const insertedEnd = edit.from + edit.insert.length
  let cursor = openerStart
  let found = false
  while (cursor < insertedEnd) {
    const opener = result.indexOf("<!--", cursor)
    if (opener < 0 || opener >= insertedEnd) break
    if (opener + "<!--".length > edit.from) {
      found = true
    }
    cursor = opener + "<!--".length
  }
  if (!found) return false
  const codeRanges = markdownCodeRanges(result)
  cursor = openerStart
  while (cursor < insertedEnd) {
    const opener = result.indexOf("<!--", cursor)
    if (opener < 0 || opener >= insertedEnd) break
    if (opener + "<!--".length > edit.from && !markdownCodeRangeAt(codeRanges, opener)) return false
    cursor = opener + "<!--".length
  }
  return true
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

export function projectionWrapSelection(
  event: ProjectionRangeInput,
  root: Element,
  selection: Selection | null,
  sourceOffset: (block: HTMLElement, node: Node, offset: number) => number | null,
): { from: number; to: number; anchor: number; head: number; marker: "*" | "`" } | null {
  if (event.cancelable === false || event.isComposing || !event.preventDefault || event.inputType !== "insertText"
      || (event.data !== "*" && event.data !== "`") || !selection || selection.isCollapsed
      || !selection.anchorNode || !selection.focusNode) return null
  const elFor = (node: Node): Element | null => node.nodeType === 1 ? (node as Element) : node.parentElement
  const blockFor = (node: Node): HTMLElement | null =>
    elFor(node)?.closest<HTMLElement>("[data-editor-block-id][contenteditable='true']") ?? null
  const anchorEl = elFor(selection.anchorNode)
  const focusEl = elFor(selection.focusNode)
  const protectedSelector = "pre, [data-editor-math-source], [data-editor-math-active], .editor-math-active, [data-elef-math-source], .editor-reveal-math, .katex"
  if (anchorEl?.closest(protectedSelector) || focusEl?.closest(protectedSelector)) return null
  const first = blockFor(selection.anchorNode)
  const last = blockFor(selection.focusNode)
  if (!first || !last || !root.contains(first) || !root.contains(last)) return null
  const anchorCell = anchorEl?.closest("th, td") ?? null
  const focusCell = focusEl?.closest("th, td") ?? null
  if ((anchorCell || focusCell || first.querySelector("table") || last.querySelector("table"))
      && (!anchorCell || anchorCell !== focusCell)) return null
  const anchor = sourceOffset(first, selection.anchorNode, selection.anchorOffset)
  const head = sourceOffset(last, selection.focusNode, selection.focusOffset)
  if (anchor === null || head === null || anchor === head) return null
  return { from: Math.min(anchor, head), to: Math.max(anchor, head), anchor, head, marker: event.data }
}

export function projectionRangeEdit(
  event: ProjectionRangeInput,
  root: Element,
  selection: Selection | null,
  sourceOffset: (block: HTMLElement, node: Node, offset: number) => number | null,
): ProjectionRangeEdit | null {
  if (event.cancelable === false || !event.preventDefault || !selection || selection.isCollapsed
      || !selection.anchorNode || !selection.focusNode) return null
  const blockFor = (node: Node): HTMLElement | null => {
    const element = node.nodeType === 1 ? node as Element : node.parentElement
    return element?.closest<HTMLElement>("[data-editor-block-id][contenteditable='true']") ?? null
  }
  const anchorBlock = blockFor(selection.anchorNode)
  const focusBlock = blockFor(selection.focusNode)
  if (!anchorBlock || !focusBlock || anchorBlock === focusBlock
      || !root.contains(anchorBlock) || !root.contains(focusBlock)) return null
  let insert: string
  switch (event.inputType) {
    case "deleteContentBackward":
    case "deleteContentForward":
    case "deleteByCut":
    case "deleteByDrag":
      insert = ""
      break
    case "insertText":
      if (typeof event.data !== "string") return null
      insert = event.data
      break
    case "insertFromPaste":
    case "insertFromDrop":
      if (!event.dataTransfer) return null
      try { insert = event.dataTransfer.getData("text/plain") } catch { return null }
      break
    default:
      return null
  }
  const anchor = sourceOffset(anchorBlock, selection.anchorNode, selection.anchorOffset)
  const head = sourceOffset(focusBlock, selection.focusNode, selection.focusOffset)
  if (anchor === null || head === null || anchor === head) return null
  return { from: Math.min(anchor, head), to: Math.max(anchor, head), insert }
}
