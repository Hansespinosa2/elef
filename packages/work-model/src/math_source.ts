import { GFM, parser } from "@lezer/markdown"
import { protectedFrontMatterCommentOpeners } from "./front_matter_comments.js"

// Math delimiter semantics shared by the reader and editor projections.
// Offsets index UTF-16 source. Markdown context (code, images, escapes) is
// excluded by scanMathSource; renderer rules call mathSourceAt from their
// existing Markdown parser context instead.
export interface MathSource {
  start: number
  end: number
  interior: string
  open: string
  close: string
  display: boolean
  contentStart?: number
}

export function sourceIsEscaped(source: string, index: number): boolean {
  let slashes = 0
  for (let cursor = index - 1; cursor >= 0 && source[cursor] === "\\"; cursor -= 1) slashes += 1
  return slashes % 2 === 1
}

function nextUnescapedCommentStart(source: string, from: number, before = source.length): number {
  const end = Math.min(before, source.length) - 4
  for (let start = Math.max(0, from); start <= end; start += 1) {
    if (source[start] !== "<" || !source.startsWith("<!--", start)) continue
    if (!sourceIsEscaped(source, start)) return start
    start += 3
  }
  return -1
}

interface MathContainerRange {
  start: number
  end: number
  id: number
  parent: number | null
}

interface MathInlineContext {
  start: number
  end: number
  id: number
}

function markdownRanges(source: string): {
  code: Array<{ start: number; end: number }>
  fences: Array<{ start: number; end: number }>
  containers: MathContainerRange[]
  inlineContexts: MathInlineContext[]
} {
  const codeRanges: Array<{ start: number; end: number }> = []
  const fences: Array<{ start: number; end: number }> = []
  const containers: MathContainerRange[] = []
  const inlineContexts: MathInlineContext[] = []
  // Lezer consumes LF endings. Replacing lone CR with LF keeps every offset
  // unchanged while allowing fenced code to close correctly on old Mac files.
  const normalized = source.replace(/\r(?!\n)/g, "\n")
  parser.configure([GFM]).parse(normalized).iterate({
    enter(node) {
      if (node.name === "InlineCode" || node.name === "FencedCode" || node.name === "CodeBlock") {
        codeRanges.push({ start: node.from, end: node.to })
      }
      if (node.name === "FencedCode") fences.push({ start: node.from, end: node.to })
      if (node.name === "Blockquote" || node.name === "ListItem") {
        containers.push({ start: node.from, end: node.to, id: containers.length, parent: null })
      }
      if (node.name === "Paragraph" || node.name === "TableCell" ||
          node.name.startsWith("ATXHeading") || node.name.startsWith("SetextHeading")) {
        inlineContexts.push({ start: node.from, end: node.to, id: inlineContexts.length })
      }
    }
  })
  codeRanges.sort((left, right) => left.start - right.start)
  containers.sort((left, right) => left.start - right.start || right.end - left.end)
  const active: MathContainerRange[] = []
  containers.forEach((range, id) => {
    range.id = id
    while (active.length && (active.at(-1)?.end ?? 0) <= range.start) active.pop()
    range.parent = active.at(-1)?.id ?? null
    active.push(range)
  })
  return { code: codeRanges, fences, containers, inlineContexts }
}

export function displayMathFenceOpenAtEnd(source: string): boolean {
  const fences = markdownRanges(source).fences
  let fenceIndex = 0
  let mathFence: string | null = null
  let lineStart = 0
  while (lineStart <= source.length) {
    let contentEnd = lineStart
    while (contentEnd < source.length && source[contentEnd] !== "\r" && source[contentEnd] !== "\n") contentEnd += 1
    const line = source.slice(lineStart, contentEnd)
    while (fences[fenceIndex] && fences[fenceIndex]!.end <= lineStart) fenceIndex += 1
    const fenced = Boolean(fences[fenceIndex] && fences[fenceIndex]!.start < (contentEnd < source.length ? contentEnd + 1 : contentEnd) && lineStart < fences[fenceIndex]!.end)
    if (!fenced) {
      if (mathFence) {
        if (displayMathLineCloses(line, mathFence)) mathFence = null
      } else {
        mathFence = displayMathLineOpener(line)
      }
    }
    if (contentEnd === source.length) break
    lineStart = contentEnd + (source[contentEnd] === "\r" && source[contentEnd + 1] === "\n" ? 2 : 1)
  }
  return mathFence !== null
}

function displayMathLineOpener(line: string): string | null {
  const marker = /^[ \t]{0,3}(\$\$|\\\[|\\\])[ \t]*$/.exec(line)?.[1]
  if (marker === "$$") return "$$"
  if (marker === "\\[") return "\\]"
  const inlineDisplayOpener = /^[ \t]{0,3}\$\$[ \t]*(\S.*)$/.exec(line)
  return inlineDisplayOpener && !hasUnescapedDoubleDollar(inlineDisplayOpener[1] ?? "") ? "$$" : null
}

function hasUnescapedDoubleDollar(source: string): boolean {
  for (let index = source.indexOf("$$"); index >= 0; index = source.indexOf("$$", index + 2)) {
    let backslashes = 0
    for (let cursor = index - 1; cursor >= 0 && source[cursor] === "\\"; cursor -= 1) backslashes += 1
    if (backslashes % 2 === 0) return true
  }
  return false
}

function displayMathLineCloses(line: string, fence: string): boolean {
  const marker = /^[ \t]{0,3}(\$\$|\\\[|\\\])[ \t]*$/.exec(line)?.[1]
  if (marker === fence) return true
  let index = line.indexOf(fence)
  while (index >= 0) {
    let backslashes = 0
    for (let cursor = index - 1; cursor >= 0 && line[cursor] === "\\"; cursor -= 1) backslashes += 1
    if (backslashes % 2 === 0) return true
    index = line.indexOf(fence, index + fence.length)
  }
  return false
}

function containerContextAt(ranges: readonly MathContainerRange[], offset: number): number[] {
  let left = 0
  let right = ranges.length
  while (left < right) {
    const middle = (left + right) >>> 1
    if (ranges[middle]!.start <= offset) left = middle + 1
    else right = middle
  }
  let active = ranges[left - 1]
  while (active && !(active.start <= offset && offset < active.end)) {
    active = active.parent === null ? undefined : ranges[active.parent]
  }
  const context: number[] = []
  while (active) {
    context.push(active.id)
    active = active.parent === null ? undefined : ranges[active.parent]
  }
  return context
}

function sameContainerContext(
  ranges: readonly MathContainerRange[],
  leftOffset: number,
  rightOffset: number
): boolean {
  const left = containerContextAt(ranges, leftOffset)
  const right = containerContextAt(ranges, rightOffset)
  return left.length === right.length && left.every((id, index) => id === right[index])
}

function containerContextKey(ranges: readonly MathContainerRange[], offset: number): string {
  return containerContextAt(ranges, offset).join(",")
}

function offsetAtOrAfter(offsets: readonly number[] | undefined, target: number): number {
  if (!offsets) return -1
  let left = 0
  let right = offsets.length
  while (left < right) {
    const middle = (left + right) >>> 1
    if (offsets[middle]! < target) left = middle + 1
    else right = middle
  }
  return offsets[left] ?? -1
}

function withoutCommentRanges(
  source: string,
  start: number,
  end: number,
  comments: readonly { start: number; end: number }[]
): string {
  if (!comments.length) return source.slice(start, end)
  const parts: string[] = []
  let cursor = start
  for (const comment of comments) {
    if (comment.end <= cursor) continue
    if (comment.start >= end) break
    const commentStart = Math.max(cursor, comment.start)
    if (commentStart > cursor) parts.push(source.slice(cursor, commentStart))
    cursor = Math.min(end, Math.max(cursor, comment.end))
    if (cursor >= end) break
  }
  if (cursor < end) parts.push(source.slice(cursor, end))
  return parts.join("")
}

function commentContainingOffset(
  ranges: readonly { start: number; end: number }[],
  offset: number
): { start: number; end: number } | undefined {
  let left = 0
  let right = ranges.length
  while (left < right) {
    const middle = (left + right) >>> 1
    if (ranges[middle]!.end <= offset) left = middle + 1
    else right = middle
  }
  const range = ranges[left]
  return range && range.start <= offset ? range : undefined
}

function skipImmediateComments(
  source: string,
  offset: number,
  commentRanges: readonly { start: number; end: number }[] | undefined,
  sourceOffset: number,
  commentIndex: number
): { offset: number; commentIndex: number; skipped: Array<{ start: number; end: number }> } {
  const skipped: Array<{ start: number; end: number }> = []
  let cursor = offset
  let index = commentIndex
  while (cursor < source.length) {
    if (commentRanges) {
      const comment = commentRanges[index]
      const absolute = sourceOffset + cursor
      if (!comment || comment.start !== absolute) break
      const end = Math.min(source.length, comment.end - sourceOffset)
      if (end <= cursor) break
      skipped.push({ start: cursor, end })
      cursor = end
      index += 1
      continue
    }
    if (!source.startsWith("<!--", cursor) || sourceIsEscaped(source, cursor)) break
    const close = source.indexOf("-->", cursor + 4)
    if (close < 0) break
    const end = close + 3
    skipped.push({ start: cursor, end })
    cursor = end
  }
  return { offset: cursor, commentIndex: index, skipped }
}

function visibleCharacterBefore(
  source: string,
  offset: number,
  commentRanges: readonly { start: number; end: number }[] | undefined,
  sourceOffset: number,
  skippedComments: readonly { start: number; end: number }[]
): string | undefined {
  let cursor = offset - 1
  while (cursor >= 0) {
    const skipped = commentContainingOffset(skippedComments, cursor)
    if (skipped) {
      cursor = skipped.start - 1
      continue
    }
    if (commentRanges) {
      const absolute = sourceOffset + cursor
      const comment = commentContainingOffset(commentRanges, absolute)
      if (comment) {
        cursor = comment.start - sourceOffset - 1
        continue
      }
    }
    return source[cursor]
  }
  return undefined
}

function visibleCharacterAfter(
  source: string,
  offset: number,
  commentRanges: readonly { start: number; end: number }[] | undefined,
  sourceOffset: number
): string | undefined {
  let cursor = offset
  while (cursor < source.length) {
    const absolute = sourceOffset + cursor
    const comment = commentRanges ? commentContainingOffset(commentRanges, absolute) : undefined
    if (comment) {
      cursor = comment.end - sourceOffset
      continue
    }
    if (!commentRanges && source.startsWith("<!--", cursor) && !sourceIsEscaped(source, cursor)) {
      const close = source.indexOf("-->", cursor + 4)
      if (close >= 0) {
        cursor = close + 3
        continue
      }
    }
    return source[cursor]
  }
  return undefined
}

function commentSplicedDoubleDollarCloser(
  source: string,
  from: number,
  commentRanges: readonly { start: number; end: number }[] | undefined,
  sourceOffset: number,
  commentIndex: number
): { start: number; end: number } | null {
  let cursor = from
  let nextCommentIndex = commentIndex
  while (cursor < source.length) {
    const firstDollar = source.indexOf("$", cursor)
    if (firstDollar < 0) return null

    if (commentRanges) {
      while (commentRanges[nextCommentIndex] && commentRanges[nextCommentIndex]!.start - sourceOffset <= firstDollar) {
        const comment = commentRanges[nextCommentIndex]!
        const commentStart = comment.start - sourceOffset
        const commentEnd = comment.end - sourceOffset
        if (commentEnd <= firstDollar) {
          nextCommentIndex += 1
          continue
        }
        if (commentStart <= firstDollar) {
          cursor = Math.max(firstDollar + 1, commentEnd)
          nextCommentIndex += 1
          continue
        }
        break
      }
      if (cursor > firstDollar) continue
    } else {
      const commentStart = nextUnescapedCommentStart(source, cursor, firstDollar + 1)
      if (commentStart >= 0) {
        const commentEnd = source.indexOf("-->", commentStart + 4)
        if (commentEnd >= 0) {
          cursor = commentEnd + 3
          continue
        }
      }
    }

    if (sourceIsEscaped(source, firstDollar)) {
      cursor = firstDollar + 1
      continue
    }
    const lookahead = skipImmediateComments(source, firstDollar + 1, commentRanges, sourceOffset, nextCommentIndex)
    if (source[lookahead.offset] === "$" && !sourceIsEscaped(source, lookahead.offset)) {
      return { start: firstDollar, end: lookahead.offset + 1 }
    }
    cursor = firstDollar + 1
  }
  return null
}

function sameInlineContext(
  source: string,
  ranges: readonly MathInlineContext[],
  containers: readonly MathContainerRange[],
  leftOffset: number,
  rightOffset: number
): boolean {
  const contextAt = (offset: number): number | null => {
    let left = 0
    let right = ranges.length
    while (left < right) {
      const middle = (left + right) >>> 1
      const range = ranges[middle]
      if (!range) break
      if (range.start <= offset) left = middle + 1
      else right = middle
    }
    const range = ranges[left - 1]
    return range && range.start <= offset && offset < range.end ? range.id : null
  }
  const left = contextAt(leftOffset)
  const right = contextAt(rightOffset)
  if (left !== null || right !== null) return left !== null && left === right

  // Lezer treats an HTML comment followed by inline text as a CommentBlock.
  // Since that note is removed before rendering, source after it still has an
  // inline context. Recover same-paragraph pairs only when no blank line or
  // quote/list boundary separates the delimiters.
  return sameContainerContext(containers, leftOffset, rightOffset) &&
    !/(?:\r\n|\r(?!\n)|\n)[\t ]*(?:\r\n|\r(?!\n)|\n)/.test(source.slice(leftOffset, rightOffset))
}

function completeCommentRanges(
  source: string,
  codeRanges: readonly { start: number; end: number }[],
  containers: readonly MathContainerRange[]
): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = []
  if (!source.includes("<!--")) return ranges
  const protectedOpeners = new Set(protectedFrontMatterCommentOpeners(source))
  const closersByContext = new Map<string, number[]>()
  const eligibleClosers: number[] = []
  let closerCodeIndex = 0
  for (let close = source.indexOf("-->"); close >= 0; close = source.indexOf("-->", close + 3)) {
    while (codeRanges[closerCodeIndex] && codeRanges[closerCodeIndex]!.end <= close) closerCodeIndex += 1
    const codeRange = codeRanges[closerCodeIndex]
    if (codeRange && codeRange.start <= close && close < codeRange.end) continue
    eligibleClosers.push(close)
    const key = containerContextKey(containers, close)
    const existing = closersByContext.get(key)
    if (existing) existing.push(close)
    else closersByContext.set(key, [close])
  }
  let codeIndex = 0
  let cursor = 0
  while (cursor < source.length) {
    const start = nextUnescapedCommentStart(source, cursor)
    if (start < 0) break
    if (protectedOpeners.has(start)) {
      cursor = start + 4
      continue
    }
    while (codeRanges[codeIndex] && codeRanges[codeIndex]!.end <= start) codeIndex += 1
    const codeRange = codeRanges[codeIndex]
    if (codeRange && codeRange.start <= start && start < codeRange.end) {
      cursor = codeRange.end
      continue
    }
    const close = offsetAtOrAfter(closersByContext.get(containerContextKey(containers, start)), start + 4)
    if (close < 0) {
      const container = containerContextAt(containers, start)
        .map(id => containers[id])
        .find(range => range && range.end > start)
      const laterCloser = offsetAtOrAfter(eligibleClosers, start + 4)
      if (container && laterCloser >= 0) {
        ranges.push({ start, end: container.end })
        cursor = container.end
        continue
      }
      cursor = start + 4
      continue
    }
    if (!sameContainerContext(containers, start, close)) {
      cursor = start + 4
      continue
    }
    const end = close + 3
    ranges.push({ start, end })
    cursor = end
  }
  return ranges
}

// The reader's existing rule: an unescaped matching delimiter closes;
// a single dollar surrounded by another dollar cannot close inline math.
export function mathSourceAt(
  source: string,
  start = 0,
  commentRanges?: readonly { start: number; end: number }[],
  sourceOffset = 0
): MathSource | null {
  if (sourceIsEscaped(source, start)) return null
  const bracket = source[start] === "\\" && (source[start + 1] === "(" || source[start + 1] === "[")
  if (!bracket && source[start] !== "$") return null
  let commentIndex = 0
  if (commentRanges) {
    const absoluteStart = sourceOffset + start
    let left = 0
    let right = commentRanges.length
    while (left < right) {
      const middle = (left + right) >>> 1
      if (commentRanges[middle]!.end <= absoluteStart) left = middle + 1
      else right = middle
    }
    commentIndex = left
    const containingComment = commentRanges[commentIndex]
    if (containingComment && containingComment.start <= absoluteStart && absoluteStart < containingComment.end) return null
  }
  let open = bracket ? source.slice(start, start + 2) : source[start + 1] === "$" ? "$$" : "$"
  let openingEnd = start + open.length
  const openingComments: Array<{ start: number; end: number }> = []
  if (!bracket && open === "$") {
    const lookahead = skipImmediateComments(source, start + 1, commentRanges, sourceOffset, commentIndex)
    if (source[lookahead.offset] === "$") {
      open = "$$"
      openingEnd = lookahead.offset + 1
      commentIndex = lookahead.commentIndex
      openingComments.push(...lookahead.skipped)
    } else if (/\s/.test(source[lookahead.offset] || "")) {
      return null
    }
  }
  const close = open === "\\(" ? "\\)" : open === "\\[" ? "\\]" : open
  const display = open === "$$" || open === "\\["
  let end = openingEnd
  let foundClose = false
  let searchCommentClosers = true
  const skippedComments: Array<{ start: number; end: number }> = openingComments
  const findCloser = (offset: number): { start: number; end: number } | null => {
    const rawStart = source.indexOf(close, offset)
    if (close !== "$$") return rawStart < 0 ? null : { start: rawStart, end: rawStart + close.length }

    const commentBeforeRawCloser = rawStart >= 0 && (commentRanges
      ? (commentRanges[commentIndex]?.start ?? Number.POSITIVE_INFINITY) - sourceOffset < rawStart
      : nextUnescapedCommentStart(source, offset, rawStart) >= 0)
    if (rawStart >= 0 && !commentBeforeRawCloser) return { start: rawStart, end: rawStart + close.length }

    return commentSplicedDoubleDollarCloser(source, offset, commentRanges, sourceOffset, commentIndex)
  }
  let closer = findCloser(end)
  let closeStart = closer?.start ?? -1
  let closeEnd = closer?.end ?? -1
  let commentStart = commentRanges
    ? (commentRanges[commentIndex]?.start ?? Number.POSITIVE_INFINITY) - sourceOffset
    : -1
  while (end < source.length) {
    if (closeStart < 0) break
    if (!commentRanges && searchCommentClosers) commentStart = nextUnescapedCommentStart(source, end, closeStart)
    else if (!commentRanges) commentStart = -1
    if (commentStart >= 0 && commentStart < closeStart) {
      if (commentRanges) {
        const comment = commentRanges[commentIndex]
        if (!comment) break
        const skippedStart = Math.max(0, comment.start - sourceOffset)
        const skippedEnd = Math.min(source.length, comment.end - sourceOffset)
        if (skippedEnd > skippedStart) skippedComments.push({ start: skippedStart, end: skippedEnd })
        end = comment.end - sourceOffset
        commentIndex += 1
        commentStart = (commentRanges[commentIndex]?.start ?? Number.POSITIVE_INFINITY) - sourceOffset
        if (closeStart < end) {
          closer = findCloser(end)
          closeStart = closer?.start ?? -1
          closeEnd = closer?.end ?? -1
        }
        continue
      }
      const commentEnd = source.indexOf("-->", commentStart + 4)
      if (commentEnd >= 0) {
        skippedComments.push({ start: commentStart, end: commentEnd + 3 })
        end = commentEnd + 3
        if (closeStart < end) {
          closer = findCloser(end)
          closeStart = closer?.start ?? -1
          closeEnd = closer?.end ?? -1
        }
        continue
      }
      // An incomplete opener has no closer to search for again. It remains
      // visible source, so later math delimiters can still close the span.
      commentStart = -1
      searchCommentClosers = false
    }
    end = closeStart
    const previousVisible = close === "$"
      ? visibleCharacterBefore(source, end, commentRanges, sourceOffset, skippedComments)
      : undefined
    const nextVisible = close === "$"
      ? visibleCharacterAfter(source, closeEnd, commentRanges, sourceOffset)
      : undefined
    if (!sourceIsEscaped(source, end) && (close !== "$" || previousVisible !== "$" && nextVisible !== "$")) {
      foundClose = true
      break
    }
    end += close === "$$" ? 1 : close.length
    closer = findCloser(end)
    closeStart = closer?.start ?? -1
    closeEnd = closer?.end ?? -1
  }
  if (!foundClose) return null
  const interiorStart = openingEnd
  const interior = source.slice(openingEnd, end)
  const visibleInterior = withoutCommentRanges(source, interiorStart, end, skippedComments)
  if (open === "$" && (!visibleInterior || /^\s|\s$/.test(visibleInterior))) return null
  return {
    start,
    end: closeEnd,
    interior,
    open,
    close,
    display,
    ...(openingEnd !== start + open.length ? { contentStart: openingEnd } : {})
  }
}

function matchingInlineCodeEnd(
  source: string,
  start: number,
  comments: readonly { start: number; end: number }[],
  commentIndex: number,
  inlineContexts: readonly MathInlineContext[],
  containers: readonly MathContainerRange[]
): number | null {
  const tick = String.fromCharCode(96)
  let runEnd = start
  while (source[runEnd] === tick) runEnd += 1
  const runLength = runEnd - start
  let cursor = runEnd
  let index = commentIndex
  while (cursor < source.length) {
    while (comments[index] && (comments[index]?.end ?? 0) <= cursor) index += 1
    const nextTick = source.indexOf(tick, cursor)
    if (nextTick < 0) return null
    const comment = comments[index]
    if (comment && comment.start < nextTick) {
      cursor = comment.end
      index += 1
      continue
    }
    if (!sameInlineContext(source, inlineContexts, containers, start, nextTick)) return null
    let candidateEnd = nextTick
    while (source[candidateEnd] === tick) candidateEnd += 1
    if (candidateEnd - nextTick === runLength) return candidateEnd
    cursor = candidateEnd
  }
  return null
}

export function scanMathSource(source: string): MathSource[] {
  const matches: MathSource[] = []
  const ranges = markdownRanges(source)
  const codeRanges = ranges.code
  const commentRanges = completeCommentRanges(source, codeRanges, ranges.containers)
  let codeIndex = 0
  let commentIndex = 0
  let index = 0
  while (index < source.length) {
    while (codeRanges[codeIndex] && codeRanges[codeIndex]!.end <= index) codeIndex += 1
    const codeRange = codeRanges[codeIndex]
    if (codeRange && codeRange.start <= index && index < codeRange.end) {
      index = codeRange.end
      continue
    }
    while (commentRanges[commentIndex] && (commentRanges[commentIndex]?.end ?? 0) <= index) commentIndex += 1
    const comment = commentRanges[commentIndex]
    if (comment && comment.start <= index && index < comment.end) {
      index = comment.end
      continue
    }
    if (source[index] === String.fromCharCode(96)) {
      const codeEnd = matchingInlineCodeEnd(source, index, commentRanges, commentIndex, ranges.inlineContexts, ranges.containers)
      if (codeEnd !== null) {
        index = codeEnd
        continue
      }
      const tick = String.fromCharCode(96)
      while (source[index] === tick) index += 1
      continue
    }
    if (index === 0 || source[index - 1] === "\n") {
      const lineEnd = source.indexOf("\n", index)
      const line = source.slice(index, lineEnd < 0 ? source.length : lineEnd)
      const fence = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line)
      const marker = fence?.[2]
      if (marker && !(marker[0] === "`" && fence?.[3]?.includes("`"))) {
        const closer = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[ \\t\\r]*$`)
        index = lineEnd < 0 ? source.length : lineEnd + 1
        while (index < source.length) {
          const nextEnd = source.indexOf("\n", index)
          const closed = closer.test(source.slice(index, nextEnd < 0 ? source.length : nextEnd))
          index = nextEnd < 0 ? source.length : nextEnd + 1
          if (closed) break
        }
        continue
      }
      if (/^( {4}|\t)/.test(line)) {
        index = lineEnd < 0 ? source.length : lineEnd + 1
        continue
      }
    }
    const image = source[index] === "!" ? /^!\[(?:\\.|[^\]])*\]\((?:\\.|[^)])*\)/.exec(source.slice(index)) : null
    if (image) { index += image[0].length; continue }
    // Link destinations are metadata; math in a link's label remains prose.
    if (source.startsWith("](", index)) {
      let depth = 1
      index += 2
      while (index < source.length && depth > 0) {
        if (source[index] === "\\") { index += 2; continue }
        if (source[index] === "(") depth += 1
        if (source[index] === ")") depth -= 1
        index += 1
      }
      continue
    }
    const math = mathSourceAt(source, index, commentRanges)
    if (math) { matches.push(math); index = math.end; continue }
    index += source[index] === "\\" ? 2 : 1
  }
  return matches
}
