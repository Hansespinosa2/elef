// Source comments use CommonMark's <!-- ... --> delimiters. Elef requires a
// closer, so an unfinished comment cannot hide the rest of a Work.
import { GFM, parser, type BlockContext, type Line, type MarkdownConfig } from "@lezer/markdown"
import { mathSourceAt } from "./math_source.js"

interface CommentRange {
  start: number
  end: number
  inContainer: boolean
}

const commentOpen = "<!--"
const commentClose = "-->"

function leadingContainerPrefixLength(prefix: string): number {
  let remaining = prefix
  let consumed = 0
  let foundContainer = false
  while (true) {
    const whitespace = /^[ \t]*/.exec(remaining)?.[0] ?? ""
    remaining = remaining.slice(whitespace.length)
    consumed += whitespace.length
    if (!remaining) return foundContainer ? consumed : 0
    if (remaining.startsWith(">")) {
      remaining = remaining.slice(1)
      consumed += 1
      foundContainer = true
      continue
    }
    const listMarker = /^(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/.exec(remaining)
    if (!listMarker) return foundContainer ? consumed : 0
    remaining = remaining.slice(listMarker[0].length)
    consumed += listMarker[0].length
    foundContainer = true
  }
}

function isOnlyContainerPrefix(prefix: string): boolean {
  const length = leadingContainerPrefixLength(prefix)
  return !prefix.slice(length).trim()
}

function startsListItem(prefix: string): boolean {
  let remaining = prefix
  while (true) {
    remaining = remaining.replace(/^[ \t]*/, "")
    if (remaining.startsWith(">")) {
      remaining = remaining.slice(1)
      continue
    }
    return /^(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/.test(remaining)
  }
}

function withinMathContainer(source: string, from: number, to: number, quoteDepth: number, indent: number): boolean {
  if (!quoteDepth && !indent) return true
  const requiredIndent = new RegExp(`^[ \t]{${indent}}`)
  for (let start = source.indexOf("\n", from) + 1; start > 0 && start < to;) {
    const newline = source.indexOf("\n", start)
    const line = source.slice(start, newline < 0 ? source.length : newline)
    if (quoteDepth) {
      const markers = /^(?:[ \t]*>)*/.exec(line)?.[0].match(/>/g)?.length ?? 0
      if (markers < quoteDepth) return false
    } else if (line.trim() && !requiredIndent.test(line)) {
      return false
    }
    start = newline + 1
  }
  return true
}

function commentParser(source: string): MarkdownConfig {
  const lastClose = source.lastIndexOf(commentClose)
  const mathClosers = new Map<string, Array<{ start: number; end: number; indent: number }>>()
  for (const match of source.matchAll(/^((?:[ \t]*>)*)([ \t]*)(\$\$|\\\])[ \t]*\r?$/gm)) {
    const depth = match[1]?.match(/>/g)?.length ?? 0
    const key = `${match[3]}:${depth}`
    const start = match.index ?? 0
    const end = start + match[0].trimEnd().length
    const entry = { start, end, indent: match[2]?.length ?? 0 }
    const existing = mathClosers.get(key)
    if (existing) existing.push(entry)
    else mathClosers.set(key, [entry])
  }
  function displayMathEnd(cx: BlockContext, line: Line): { end: number } | null {
    if (line.next !== 36 && line.next !== 92) return null
    const opener = line.text.slice(line.pos).trimEnd()
    if (opener !== "$$" && opener !== "\\[") return null
    const closer = opener === "$$" ? "$$" : "\\]"
    const start = cx.lineStart + line.pos
    const depth = line.text.slice(0, line.pos).match(/>/g)?.length ?? 0
    const candidates = mathClosers.get(`${closer}:${depth}`) ?? []
    let left = 0
    let right = candidates.length
    while (left < right) {
      const middle = (left + right) >>> 1
      if (candidates[middle]!.start <= start) left = middle + 1
      else right = middle
    }
    const candidate = candidates[left]
    if (!candidate || (!depth && candidate.indent < line.baseIndent) ||
        !withinMathContainer(source, cx.lineStart, candidate.start, depth, line.baseIndent)) return null
    return candidate
  }
  return {
    // Elef treats ordinary HTML as text, including block tags.
    remove: ["HTMLBlock", "CommentBlock"],
    parseBlock: [{
      name: "HTMLBlock",
      endLeaf(cx, line) {
        return cx.lineStart + line.pos + commentOpen.length <= lastClose && line.text.startsWith(commentOpen, line.pos)
      },
      parse(cx, line) {
        const start = cx.lineStart + line.pos
        if (start + commentOpen.length > lastClose || !line.text.startsWith(commentOpen, line.pos)) return false
        let end = -1
        let blockEnd = -1
        let closed = false
        let reachedContainerBoundary = false
        let firstLine = true
        while (true) {
          if (!firstLine && (line as Line & { depth: number }).depth < (cx as BlockContext & { depth: number }).depth) {
            reachedContainerBoundary = true
            break
          }
          const closeAt = line.text.indexOf(commentClose, line.pos + (firstLine ? commentOpen.length : 0))
          if (closeAt >= 0) {
            end = cx.lineStart + closeAt + commentClose.length
            blockEnd = cx.lineStart + line.text.length
            closed = true
            break
          }
          if (!cx.nextLine()) {
            blockEnd = cx.prevLineEnd()
            break
          }
          firstLine = false
        }
        if (!closed) {
          blockEnd = cx.prevLineEnd()
          end = blockEnd
        }
        const tail = source.slice(end, blockEnd)
        const children = tail.includes(commentOpen) ? cx.parser.parseInline(tail, end) : []
        cx.addElement(cx.elt("CommentBlock", start, blockEnd, [
          cx.elt("Comment", start, end),
          ...children
        ]))
        if (!reachedContainerBoundary) cx.nextLine()
        return true
      }
    }, {
      name: "ElefDisplayMath",
      before: "FencedCode",
      endLeaf: (cx, line) => displayMathEnd(cx, line) !== null,
      parse(cx, line) {
        const candidate = displayMathEnd(cx, line)
        if (candidate === null) return false
        const start = cx.lineStart + line.pos
        const end = candidate.end
        while (cx.lineStart + line.text.length < end && cx.nextLine()) {
          // Display math owns its complete block, including Markdown-looking text.
        }
        cx.addElement(cx.elt("InlineCode", start, end))
        cx.nextLine()
        return true
      }
    }],
    parseInline: [{
      name: "ElefComment",
      before: "HTMLTag",
      parse(cx, next, pos) {
        if (next !== 60 || !cx.text.startsWith(commentOpen, pos - cx.offset)) return -1
        const close = cx.text.indexOf(commentClose, pos - cx.offset + commentOpen.length)
        return close < 0 ? -1 : cx.addElement(cx.elt("Comment", pos, cx.offset + close + commentClose.length))
      }
    }, {
      name: "ElefMath",
      before: "Escape",
      parse(cx, next, pos) {
        if (next !== 36 && next !== 92) return -1
        const math = mathSourceAt(cx.text, pos - cx.offset)
        return math ? cx.addElement(cx.elt("InlineCode", pos, cx.offset + math.end)) : -1
      }
    }]
  }
}

export function startsWithFrontMatter(source: string): boolean {
  const firstBreak = source.search(/[\r\n]/)
  const firstLine = firstBreak < 0 ? source : source.slice(0, firstBreak)
  return firstLine.replace(/^\uFEFF/, "").trimEnd() === "---"
}

function metadataColonSeparator(line: string, index: number, inFlow: boolean): boolean {
  const next = line[index + 1] ?? ""
  return !next || /\s/.test(next) || (inFlow && /[\[\]{},:'"]/.test(next))
}

function metadataBlockScalarIndent(line: string, index: number): number | null | false {
  const suffix = line.slice(index + 1).replace(/\r$/, "")
  const match = /^(?:(?:([+-])?([1-9])([+-])?)|([+-]))?(?:[ \t]+(?:#.*)?)?$/.exec(suffix)
  if (!match) return false
  return match[2] ? Number(match[2]) : null
}

function metadataMappingKeyIndent(line: string, index: number): number {
  let cursor = /^[ \t]*/.exec(line)?.[0].length ?? 0
  while ((line[cursor] === "-" || line[cursor] === "?") && /\s|$/.test(line[cursor + 1] ?? "")) {
    cursor += 1
    while (/\s/.test(line[cursor] ?? "")) cursor += 1
  }
  return cursor <= index ? cursor : /^[ \t]*/.exec(line)?.[0].length ?? 0
}

function metadataCommentOnlyLine(line: string, alreadyInsideComment: boolean): boolean {
  let cursor = 0
  if (alreadyInsideComment) {
    const close = line.indexOf(commentClose)
    if (close < 0) return true
    cursor = close + commentClose.length
  }
  while (cursor < line.length) {
    while (/\s/.test(line[cursor] ?? "")) cursor += 1
    if (cursor === line.length) return true
    if (!line.startsWith(commentOpen, cursor)) return false
    const close = line.indexOf(commentClose, cursor + commentOpen.length)
    if (close < 0) return true
    cursor = close + commentClose.length
  }
  return true
}

// Front matter can contain arbitrary quoted keys and aliases. Mask only
// their opening '<' for the Markdown parser, keeping UTF-16 offsets intact.
// Track scalar and flow boundaries in this pass so punctuation inside a plain
// scalar cannot make a later quote look like a YAML token boundary.
function protectQuotedMetadata(source: string): string {
  if (!startsWithFrontMatter(source)) return source
  const protectedOpeners: number[] = []
  let insideComment = false
  let quote: "'" | '"' | null = null
  let scalarExpected = true
  let plainScalarIndent: number | null = null
  let blockScalarBaseIndent: number | null = null
  let blockScalarParentIndent: number | null = null
  let blockScalarContentIndent: number | null = null
  const flowClosers: string[] = []
  let closed = false
  let start = source.indexOf("\n") + 1
  while (start > 0 && start < source.length) {
    const newline = source.indexOf("\n", start)
    const end = newline < 0 ? source.length : newline
    const line = source.slice(start, end)
    const visible = line.split("")
    const lineIndent = /^[ \t]*/.exec(line)?.[0].length ?? 0
    const blockScalarContentLine = !insideComment && blockScalarParentIndent !== null && (
      !line.trim() ||
      (blockScalarContentIndent === null
        ? lineIndent > blockScalarParentIndent
        : lineIndent >= blockScalarContentIndent)
    )
    const commentOnlyLine = quote === null && metadataCommentOnlyLine(line, insideComment) && !blockScalarContentLine
    if (blockScalarParentIndent !== null && !commentOnlyLine) {
      if (!line.trim()) {
        start = newline + 1
        continue
      }
      if (blockScalarContentIndent === null && lineIndent > blockScalarParentIndent) {
        blockScalarContentIndent = lineIndent
      }
      if (blockScalarContentIndent !== null && lineIndent >= blockScalarContentIndent) {
        for (const match of line.matchAll(/<!--/g)) protectedOpeners.push(start + (match.index ?? 0))
        start = newline + 1
        continue
      }
      blockScalarParentIndent = null
      blockScalarContentIndent = null
    }
    if (quote === null && !insideComment && !commentOnlyLine && flowClosers.length === 0) {
      const continuesPlainScalar = plainScalarIndent !== null && (!line.trim() || lineIndent > plainScalarIndent)
      scalarExpected = !continuesPlainScalar
      if (!continuesPlainScalar) plainScalarIndent = null
    }
    let linePrefixOnlyIndicators = true
    for (let index = 0; index < line.length;) {
      if (insideComment) {
        const close = line.indexOf(commentClose, index)
        const maskEnd = close < 0 ? line.length : close + commentClose.length
        for (let masked = index; masked < maskEnd; masked += 1) visible[masked] = " "
        index = maskEnd
        if (close < 0) break
        insideComment = false
        continue
      }
      const character = line[index]
      if (quote) {
        if (line.startsWith(commentOpen, index)) protectedOpeners.push(start + index)
        if (quote === '"' && character === "\\") {
          index += 2
          continue
        }
        if (character === quote) {
          if (quote === "'" && line[index + 1] === "'") {
            index += 2
            continue
          }
          quote = null
        }
        index += 1
        continue
      }
      if (line.startsWith(commentOpen, index)) {
        const close = line.indexOf(commentClose, index + commentOpen.length)
        const maskEnd = close < 0 ? line.length : close + commentClose.length
        for (let masked = index; masked < maskEnd; masked += 1) visible[masked] = " "
        index = maskEnd
        if (close < 0) insideComment = true
        continue
      }
      if (/\s/.test(character ?? "")) {
        index += 1
        continue
      }
      if (character === "#" && (index === 0 || /\s/.test(line[index - 1] ?? ""))) break
      if (flowClosers.at(-1) === character) {
        flowClosers.pop()
        scalarExpected = false
        plainScalarIndent = null
        linePrefixOnlyIndicators = false
        index += 1
        continue
      }
      if (scalarExpected) {
        const blockScalarIndent = character === "|" || character === ">"
          ? metadataBlockScalarIndent(line, index)
          : false
        if (flowClosers.length === 0 && blockScalarIndent !== false) {
          blockScalarParentIndent = blockScalarBaseIndent ?? lineIndent
          blockScalarContentIndent = blockScalarIndent === null
            ? null
            : blockScalarParentIndent + blockScalarIndent
          scalarExpected = false
          plainScalarIndent = null
          linePrefixOnlyIndicators = false
          break
        }
        if (character === "'" || character === '"') {
          quote = character
          scalarExpected = false
          plainScalarIndent = null
          linePrefixOnlyIndicators = false
          index += 1
          continue
        }
        if (linePrefixOnlyIndicators && (character === "-" || character === "?") && /\s|$/.test(line[index + 1] ?? "")) {
          // For compact sequences, the current dash column is the scalar parent's indentation.
          blockScalarBaseIndent = character === "-" ? index : lineIndent
          index += 1
          continue
        }
        if (flowClosers.length > 0 && character === "?" && /\s|$/.test(line[index + 1] ?? "")) {
          linePrefixOnlyIndicators = false
          index += 1
          continue
        }
        if (character === "&" || character === "!") {
          linePrefixOnlyIndicators = false
          index += 1
          while (index < line.length && !/\s/.test(line[index] ?? "")) index += 1
          continue
        }
        if (character === "[" || character === "{") {
          flowClosers.push(character === "[" ? "]" : "}")
          plainScalarIndent = null
          linePrefixOnlyIndicators = false
          index += 1
          continue
        }
        scalarExpected = false
        if (flowClosers.length === 0) plainScalarIndent = lineIndent
        linePrefixOnlyIndicators = false
      } else if (flowClosers.length > 0 && character === ",") {
        scalarExpected = true
        linePrefixOnlyIndicators = false
        index += 1
        continue
      } else if (character === ":" && metadataColonSeparator(line, index, flowClosers.length > 0)) {
        scalarExpected = true
        blockScalarBaseIndent = metadataMappingKeyIndent(line, index)
        plainScalarIndent = null
        linePrefixOnlyIndicators = false
        index += 1
        continue
      } else {
        linePrefixOnlyIndicators = false
      }
      index += 1
    }
    const visibleLine = visible.join("")
    if (!insideComment && quote === null && flowClosers.length === 0 && visibleLine.replace(/[\t\s]+$/, "") === "---") {
      closed = true
      break
    }
    start = newline + 1
  }
  if (!closed || !protectedOpeners.length) return source
  const parts: string[] = []
  let offset = 0
  for (const opener of protectedOpeners) {
    parts.push(source.slice(offset, opener), " ")
    offset = opener + 1
  }
  parts.push(source.slice(offset))
  return parts.join("")
}

export function markdownCommentRanges(source: string): CommentRange[] {
  if (!source.includes(commentOpen) || !source.includes(commentClose)) return []
  // Lezer treats LF as the line break. Normalize lone CR without shifting offsets.
  const normalized = protectQuotedMetadata(source.replace(/\r(?!\n)/g, "\n"))
  const comments: CommentRange[] = []
  let blockquoteDepth = 0
  let listItemDepth = 0
  let scannedOffset = 0
  let quotePrefixOnly = true
  let lineInQuote = false
  const scanSource = (end: number, hidden = false, hiddenCommentIsQuoted = false): void => {
    while (scannedOffset < end) {
      const character = source[scannedOffset]
      if (character === "\r") {
        scannedOffset += source[scannedOffset + 1] === "\n" ? 2 : 1
        quotePrefixOnly = !hidden
        lineInQuote = hidden && hiddenCommentIsQuoted
      } else if (character === "\n") {
        scannedOffset += 1
        quotePrefixOnly = !hidden
        lineInQuote = hidden && hiddenCommentIsQuoted
      } else {
        if (!hidden && quotePrefixOnly) {
          if (character === ">") lineInQuote = true
          else if (character !== " " && character !== "\t") quotePrefixOnly = false
        }
        scannedOffset += 1
      }
    }
  }
  parser.configure([GFM, commentParser(normalized)]).parse(normalized).iterate({
    enter(node) {
      if (node.name === "Blockquote") {
        blockquoteDepth += 1
        return
      }
      if (node.name === "ListItem") {
        listItemDepth += 1
        return
      }
      if (node.name === "Comment") {
        scanSource(node.from)
        const commentIsQuoted = blockquoteDepth > 0 || lineInQuote
        const inContainer = commentIsQuoted || listItemDepth > 0
        comments.push({
          start: node.from,
          end: node.to,
          inContainer
        })
        scanSource(node.to, true, commentIsQuoted)
        return false
      }
    },
    leave(node) {
      if (node.name === "Blockquote") blockquoteDepth -= 1
      if (node.name === "ListItem") listItemDepth -= 1
    }
  })
  comments.sort((left, right) => left.start - right.start)
  return comments
}

export type SourceOffsetAffinity = "before" | "after" | "start"

export function projectMarkdownComments(source: string): {
  text: string
  originalOffset(offset: number, affinity?: SourceOffsetAffinity): number
  projectedOffset(offset: number): number
  originalRanges(from: number, to: number): Array<{ from: number; to: number }>
  removedRanges: Array<{ from: number; to: number }>
  hasCommentEndingOnSourceLineBefore(offset: number): boolean
  hasOnlyWhitespaceBeforeOnSourceLine(offset: number): boolean
  isRemovedOffset(offset: number): boolean
} {
  const comments = markdownCommentRanges(source)
  let mapOriginalOffset = (offset: number, _affinity?: SourceOffsetAffinity): number => offset
  const hasOnlyWhitespaceBeforeOnSourceLine = (offset: number): boolean => {
    const original = mapOriginalOffset(offset, "after")
    const lineStart = Math.max(source.lastIndexOf("\n", original - 1), source.lastIndexOf("\r", original - 1)) + 1
    return !source.slice(lineStart, original).trim()
  }
  if (!comments.length) return {
    text: source,
    originalOffset: offset => offset,
    projectedOffset: offset => offset,
    originalRanges: (from, to) => from < to ? [{ from, to }] : [],
    removedRanges: [],
    hasCommentEndingOnSourceLineBefore: () => false,
    hasOnlyWhitespaceBeforeOnSourceLine,
    isRemovedOffset: () => false
  }

  const lineStarts = [0]
  const lineEnds: number[] = []
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === "\r" && source[index + 1] === "\n") {
      lineEnds.push(index)
      lineStarts.push(index + 2)
      index += 1
    } else if (source[index] === "\n" || source[index] === "\r") {
      lineEnds.push(index)
      lineStarts.push(index + 1)
    }
  }
  lineEnds.push(source.length)

  const removals: Array<{ start: number; end: number }> = []
  let commentLineIndex = 0
  for (const comment of comments) {
    while (lineStarts[commentLineIndex + 1] !== undefined && lineStarts[commentLineIndex + 1]! <= comment.end) {
      commentLineIndex += 1
    }
    const lineStart = lineStarts[commentLineIndex] ?? 0
    const precedingBreak = source[lineStart - 1]
    const lineBreakStart = precedingBreak === "\n" && source[lineStart - 2] === "\r"
      ? lineStart - 2
      : precedingBreak === "\n" || precedingBreak === "\r" ? lineStart - 1 : lineStart
    const linePrefix = source.slice(lineStart, comment.end - commentClose.length)
    const markerPrefixLength = leadingContainerPrefixLength(linePrefix)
    const indentationLength = /^[ \t]*/.exec(linePrefix)?.[0].length ?? 0
    const prefixLength = comment.inContainer && comment.start < lineStart
      ? markerPrefixLength || indentationLength
      : 0
    const prefixEnd = lineStart + prefixLength
    if (prefixLength && prefixEnd <= comment.end) {
      if (comment.start < lineBreakStart) removals.push({ start: comment.start, end: lineBreakStart })
      if (prefixEnd < comment.end) removals.push({ start: prefixEnd, end: comment.end })
    } else {
      removals.push({ start: comment.start, end: comment.end })
    }
  }
  const prefixes: Array<{ lineStart: number; hasVisibleText: boolean }> = []
  let sourceCursor = 0
  let sourceLineStart = 0
  let hasVisibleText = false
  const advance = (end: number, hidden: boolean): void => {
    while (sourceCursor < end) {
      if (source[sourceCursor] === "\r") {
        sourceCursor += source[sourceCursor + 1] === "\n" ? 2 : 1
        sourceLineStart = sourceCursor
        hasVisibleText = false
      } else if (source[sourceCursor] === "\n") {
        sourceCursor += 1
        sourceLineStart = sourceCursor
        hasVisibleText = false
      } else {
        if (!hidden && !/\s/.test(source[sourceCursor] ?? "")) hasVisibleText = true
        sourceCursor += 1
      }
    }
  }
  for (const comment of comments) {
    advance(comment.start, false)
    prefixes.push({ lineStart: sourceLineStart, hasVisibleText })
    advance(comment.end, true)
  }
  for (let index = 0; index < comments.length; index += 1) {
    const comment = comments[index]!
    const prefix = prefixes[index]!
    if (prefix.hasVisibleText) continue
    let end = comment.end
    while (comments[index + 1] && /^[ \t]*$/.test(source.slice(end, comments[index + 1]!.start))) {
      index += 1
      end = comments[index]!.end
    }
    while (source[end] === " " || source[end] === "\t") end += 1
    removals.push({ start: prefix.lineStart, end })
  }
  let commentIndex = 0
  let activeComment: CommentRange | undefined
  for (let lineIndex = 0; lineIndex < lineStarts.length; lineIndex += 1) {
    const lineStart = lineStarts[lineIndex] ?? 0
    while (comments[commentIndex] && comments[commentIndex]!.end <= lineStart) {
      commentIndex += 1
      activeComment = undefined
    }
    const contentEnd = lineEnds[lineIndex] ?? source.length
    const lineEnd = lineStarts[lineIndex + 1] ?? contentEnd
    let cursor = lineStart
    let hasComment = false
    let preserveListItemMarker = false
    let preserveVisiblePrefixCommentBoundary = false
    while (cursor < contentEnd) {
      const comment = activeComment ?? comments[commentIndex]
      if (!comment || comment.start >= contentEnd) break
      if (comment.end <= cursor) {
        commentIndex += 1
        activeComment = undefined
        continue
      }
      hasComment = true
      if (comment.start < lineStart && prefixes[commentIndex]?.hasVisibleText) {
        preserveVisiblePrefixCommentBoundary = true
      }
      if (comment.start >= lineStart && comment.start < contentEnd && comment.end > contentEnd &&
          startsListItem(source.slice(lineStart, comment.start))) {
        preserveListItemMarker = true
      }
      if (comment.start > cursor && !isOnlyContainerPrefix(source.slice(cursor, comment.start))) break
      cursor = Math.min(contentEnd, comment.end)
      if (comment.end > contentEnd) activeComment = comment
      else {
        commentIndex += 1
        activeComment = undefined
      }
    }
    if (hasComment && !preserveListItemMarker && !preserveVisiblePrefixCommentBoundary && !source.slice(cursor, contentEnd).trim()) {
      removals.push({ start: lineStart, end: lineEnd })
    }
  }

  removals.sort((left, right) => left.start - right.start || left.end - right.end)
  const merged: Array<{ start: number; end: number }> = []
  for (const removal of removals) {
    const previous = merged.at(-1)
    if (previous && removal.start <= previous.end) previous.end = Math.max(previous.end, removal.end)
    else merged.push({ ...removal })
  }

  const parts: string[] = []
  const cuts: Array<{ offset: number; start: number; end: number; removedBefore: number; removedAfter: number }> = []
  let previousEnd = 0
  let removed = 0
  for (const cut of merged) {
    parts.push(source.slice(previousEnd, cut.start))
    const removedBefore = removed
    removed += cut.end - cut.start
    cuts.push({
      offset: cut.start - removedBefore,
      start: cut.start,
      end: cut.end,
      removedBefore,
      removedAfter: removed
    })
    previousEnd = cut.end
  }
  parts.push(source.slice(previousEnd))

  mapOriginalOffset = (offset: number, affinity: SourceOffsetAffinity = "before"): number => {
    let left = 0
    let right = cuts.length
    while (left < right) {
      const middle = (left + right) >>> 1
      if (cuts[middle]!.offset < offset) left = middle + 1
      else right = middle
    }
    const cut = cuts[left]
    if (cut?.offset === offset) return affinity === "before" ? cut.start : cut.end
    const previous = cuts[left - 1]
    return offset + (previous?.removedAfter ?? 0)
  }

  return {
    text: parts.join(""),
    originalOffset: mapOriginalOffset,
    projectedOffset(offset) {
      let left = 0
      let right = cuts.length
      while (left < right) {
        const middle = (left + right) >>> 1
        if (cuts[middle]!.end < offset) left = middle + 1
        else right = middle
      }
      const cut = cuts[left]
      if (cut && cut.start <= offset && offset <= cut.end) return cut.offset
      return offset - (cuts[left - 1]?.removedAfter ?? 0)
    },
    originalRanges(from, to) {
      if (from >= to) return []
      const ranges: Array<{ from: number; to: number }> = []
      let left = 0
      let right = cuts.length
      while (left < right) {
        const middle = (left + right) >>> 1
        if (cuts[middle]!.offset < from) left = middle + 1
        else right = middle
      }
      let sourceStart = mapOriginalOffset(from, "start")
      for (let index = left; index < cuts.length && cuts[index]!.offset <= to; index += 1) {
        const cut = cuts[index]!
        if (cut.start > sourceStart) ranges.push({ from: sourceStart, to: cut.start })
        sourceStart = cut.end
      }
      const sourceEnd = mapOriginalOffset(to, "before")
      if (sourceEnd > sourceStart) ranges.push({ from: sourceStart, to: sourceEnd })
      return ranges
    },
    removedRanges: merged.map(cut => ({ from: cut.start, to: cut.end })),
    hasCommentEndingOnSourceLineBefore(offset) {
      const original = mapOriginalOffset(offset, "after")
      let left = 0
      let right = lineStarts.length
      while (left < right) {
        const middle = (left + right) >>> 1
        if (lineStarts[middle]! <= original) left = middle + 1
        else right = middle
      }
      const lineStart = lineStarts[Math.max(0, left - 1)] ?? 0
      left = 0
      right = comments.length
      while (left < right) {
        const middle = (left + right) >>> 1
        if (comments[middle]!.end <= original) left = middle + 1
        else right = middle
      }
      const comment = comments[left - 1]
      return Boolean(comment && comment.end > lineStart)
    },
    hasOnlyWhitespaceBeforeOnSourceLine,
    isRemovedOffset(offset) {
      let left = 0
      let right = cuts.length
      while (left < right) {
        const middle = (left + right) >>> 1
        if (cuts[middle]!.start <= offset) left = middle + 1
        else right = middle
      }
      const cut = cuts[left - 1]
      return Boolean(cut && cut.start <= offset && offset < cut.end)
    }
  }
}

export function omitMarkdownComments(source: string): string {
  return projectMarkdownComments(source).text
}

// Block deletion can span a position/Art directive, its target, and a
// standalone source note between them. Keep complete comments as source
// and reject a range that would leave an unmatched delimiter.
export function replaceSourceKeepingComments(source: string, start: number, end: number, replacement = ""): string {
  const comments = markdownCommentRanges(source).filter(comment => comment.start < end && start < comment.end)
  if (comments.some(comment => comment.start < start || end < comment.end)) return source
  const lineEnding = source.match(/\r\n|\r|\n/)?.[0] ?? "\n"
  const retained = comments.map(comment => source.slice(comment.start, comment.end) + lineEnding).join("")
  return source.slice(0, start) + retained + replacement + source.slice(end)
}
