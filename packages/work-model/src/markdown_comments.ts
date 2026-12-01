// Complete HTML comments are source-only notes: previews, documents, and
// visual editor text omit them while authored Markdown keeps the bytes.
// Unfinished comments stay visible so one missing closer cannot hide a Work.
import { GFM, parser, type BlockContext, type Element, type InlineContext, type Line, type MarkdownConfig } from "@lezer/markdown"
import { projectFrontMatterComments, protectedFrontMatterCommentOpeners, startsWithFrontMatter } from "./front_matter_comments.js"
import { mathSourceAt, sourceIsEscaped } from "./math_source.js"
export { startsWithFrontMatter } from "./front_matter_comments.js"

interface CommentRange {
  start: number
  end: number
  inContainer: boolean
  preserveStart?: number
  listItemEnd?: number
  listItemHasVisibleContentAfter?: boolean
}

interface MarkdownCommentBlockContext {
  start: number
  end: number
  blockquotes: string[]
  listItems: string[]
  listItemEnd?: number
}

const commentOpen = "<!--"
const commentClose = "-->"
const EMPTY_COMMENT_FAST_PATH_MIN_LENGTH = 64_000

function markdownParserSource(source: string): string {
  // Lezer consumes LF endings. Replacing lone CR with LF keeps UTF-16 offsets
  // unchanged while allowing Markdown block parsing to follow the source lines.
  return source.replace(/\r(?!\n)/g, "\n")
}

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

function hasVisibleListItemContentAfter(source: string, comments: readonly CommentRange[], index: number): boolean {
  const comment = comments[index]
  const listItemEnd = comment?.listItemEnd
  if (!comment || listItemEnd === undefined) return false
  if (comment.listItemHasVisibleContentAfter !== undefined) return comment.listItemHasVisibleContentAfter

  let cursor = Math.min(comment.end, listItemEnd)
  for (let next = index + 1; next < comments.length; next += 1) {
    const following = comments[next]!
    if (following.start >= listItemEnd) break
    if (source.slice(cursor, following.start).trim()) {
      comment.listItemHasVisibleContentAfter = true
      return true
    }
    cursor = Math.min(listItemEnd, Math.max(cursor, following.end))
    if (cursor >= listItemEnd) break
  }
  comment.listItemHasVisibleContentAfter = Boolean(source.slice(cursor, listItemEnd).trim())
  return comment.listItemHasVisibleContentAfter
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

function mathCommentChildren(
  source: string,
  cx: Pick<BlockContext, "elt"> | Pick<InlineContext, "elt">,
  from: number,
  to: number,
  lastClose: number,
  commentRanges: readonly { start: number; end: number }[]
): Element[] {
  const children: Element[] = []
  let left = 0
  let right = commentRanges.length
  while (left < right) {
    const middle = (left + right) >>> 1
    if (commentRanges[middle]!.end <= from) left = middle + 1
    else right = middle
  }
  for (let index = left; index < commentRanges.length; index += 1) {
    const comment = commentRanges[index]!
    if (comment.start >= to) break
    if (comment.end <= to && comment.end - commentClose.length <= lastClose) {
      children.push(cx.elt("Comment", comment.start, comment.end))
    }
  }
  return children
}

function fencedCodeRanges(source: string): Array<{ start: number; end: number; inContainer: boolean }> {
  const ranges: Array<{ start: number; end: number; inContainer: boolean }> = []
  let containerDepth = 0
  parser.configure([GFM]).parse(markdownParserSource(source)).iterate({
    enter(node) {
      if (node.name === "Blockquote" || node.name === "ListItem") containerDepth += 1
      if (node.name === "FencedCode") ranges.push({ start: node.from, end: node.to, inContainer: containerDepth > 0 })
    },
    leave(node) {
      if (node.name === "Blockquote" || node.name === "ListItem") containerDepth -= 1
    }
  })
  return ranges
}

function markdownCodeRegions(source: string): Array<{ start: number; end: number; name: string }> {
  const regions: Array<{ start: number; end: number; name: string }> = []
  parser.configure([GFM]).parse(markdownParserSource(source)).iterate({
    enter(node) {
      if (node.name === "InlineCode" || node.name === "FencedCode" || node.name === "CodeBlock") {
        regions.push({ start: node.from, end: node.to, name: node.name })
      }
    }
  })
  return regions.sort((left, right) => left.start - right.start)
}

export function markdownCodeRanges(source: string): Array<{ start: number; end: number }> {
  return markdownCodeRegions(source).map(({ start, end }) => ({ start, end }))
}

export function isMarkdownCodeOffset(source: string, offset: number): boolean {
  return markdownCodeRanges(source).some(range => range.start <= offset && offset < range.end)
}

export function markdownCodeFenceMarkerAt(source: string, offset: number): { from: number; to: number } | null {
  let marker: { from: number; to: number } | null = null
  parser.configure([GFM]).parse(markdownParserSource(source)).iterate({
    enter(node) {
      if (marker || node.name !== "FencedCode" || node.from > offset || offset >= node.to) return
      const lineEnd = source.slice(node.from).search(/[\r\n]/)
      const openerLine = source.slice(node.from, lineEnd < 0 ? source.length : node.from + lineEnd)
      const opener = /^(`{3,}|~{3,})/.exec(openerLine)?.[0]
      if (opener) marker = { from: node.from, to: node.from + opener.length }
    }
  })
  return marker
}

function maskCodeCommentDelimiters(source: string, ranges: readonly { start: number; end: number }[]): string {
  if (!ranges.length) return source
  const parts: string[] = []
  let cursor = 0
  for (const range of ranges) {
    if (range.end <= cursor) continue
    const start = Math.max(cursor, range.start)
    parts.push(source.slice(cursor, start))
    parts.push(source.slice(start, range.end).replace(/<!--|-->/g, delimiter => " ".repeat(delimiter.length)))
    cursor = range.end
  }
  if (cursor === 0) return source
  parts.push(source.slice(cursor))
  return parts.join("")
}

function completeMarkdownCommentRanges(
  source: string,
  codeRanges: readonly { start: number; end: number }[]
): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = []
  const protectedOpeners = new Set(protectedFrontMatterCommentOpeners(source))
  let codeIndex = 0
  let cursor = 0
  while (cursor < source.length) {
    const start = source.indexOf(commentOpen, cursor)
    if (start < 0) break
    if (sourceIsEscaped(source, start) || protectedOpeners.has(start)) {
      cursor = start + commentOpen.length
      continue
    }
    while (codeRanges[codeIndex] && (codeRanges[codeIndex]?.end ?? 0) <= start) codeIndex += 1
    const codeRange = codeRanges[codeIndex]
    if (codeRange && codeRange.start <= start && start < codeRange.end) {
      cursor = codeRange.end
      continue
    }
    let close = source.indexOf(commentClose, start + commentOpen.length)
    while (close >= 0) {
      while (codeRanges[codeIndex] && (codeRanges[codeIndex]?.end ?? 0) <= close) codeIndex += 1
      const closerCode = codeRanges[codeIndex]
      if (!closerCode || close < closerCode.start || close >= closerCode.end) break
      close = source.indexOf(commentClose, closerCode.end)
    }
    if (close < 0) break
    ranges.push({ start, end: close + commentClose.length })
    cursor = close + commentClose.length
  }
  return ranges
}

function maskCommentTablePipes(source: string, comments: readonly { start: number; end: number }[]): string {
  if (!comments.length || !source.includes("|")) return source
  const parts: string[] = []
  let cursor = 0
  for (const comment of comments) {
    const text = source.slice(comment.start, comment.end)
    if (!text.includes("|")) continue
    parts.push(source.slice(cursor, comment.start), text.replace(/\|/g, " "))
    cursor = comment.end
  }
  if (!cursor) return source
  parts.push(source.slice(cursor))
  return parts.join("")
}

function isInsideFencedCode(offset: number, ranges: readonly { start: number; end: number; inContainer?: boolean }[], inContainer?: boolean): boolean {
  let left = 0
  let right = ranges.length
  while (left < right) {
    const middle = (left + right) >>> 1
    if (ranges[middle]!.end <= offset) left = middle + 1
    else right = middle
  }
  const range = ranges[left]
  return Boolean(range && range.start < offset && offset < range.end &&
    (range.inContainer !== true || inContainer !== false))
}

function commentsInsideExposedFences(source: string, comments: CommentRange[]): CommentRange[] {
  const possibleFenceSuffix = (comment: CommentRange): boolean => {
    let cursor = comment.end
    while (source[cursor] === " " || source[cursor] === "\t") {
      cursor += 1
    }
    const marker = source[cursor]
    if (marker !== "`" && marker !== "~") return false
    let length = 0
    while (source[cursor + length] === marker) length += 1
    return length >= 3
  }
  if (!comments.some(possibleFenceSuffix)) return comments

  const rawComments: Array<{ start: number; end: number }> = []
  for (let opener = source.indexOf(commentOpen); opener >= 0;) {
    const close = source.indexOf(commentClose, opener + commentOpen.length)
    if (close < 0) break
    rawComments.push({ start: opener, end: close + commentClose.length })
    opener = source.indexOf(commentOpen, close + commentClose.length)
  }
  const commentLineStarts: number[] = []
  const hasVisiblePrefixes: boolean[] = []
  let lineScanOffset = 0
  let sourceLineStart = 0
  let prefixLineStart = -1
  let prefixSourceOffset = 0
  let prefixText = ""
  let pendingAsciiWhitespace = 0
  let pendingOtherWhitespace: string[] = []
  let prefixHasVisibleText = false
  let containerPrefixLength = 0
  let rawCommentIndex = 0
  const appendVisiblePrefix = (text: string): void => {
    if (!text || prefixHasVisibleText) return
    if (text.trim() === "") {
      if (/^[ \t]*$/.test(text)) pendingAsciiWhitespace += text.length
      else pendingOtherWhitespace.push(text)
      return
    }
    const pendingWhitespace = `${" ".repeat(pendingAsciiWhitespace)}${pendingOtherWhitespace.join("")}`
    const addition = pendingWhitespace + text
    if (prefixText && containerPrefixLength === prefixText.length && leadingContainerPrefixLength(addition) === addition.length) {
      prefixText += addition
      containerPrefixLength = prefixText.length
      pendingAsciiWhitespace = 0
      pendingOtherWhitespace = []
      return
    }
    prefixText += addition
    pendingAsciiWhitespace = 0
    pendingOtherWhitespace = []
    const containerPrefix = leadingContainerPrefixLength(prefixText)
    prefixHasVisibleText = Boolean(prefixText.slice(containerPrefix).trim())
    containerPrefixLength = containerPrefix
  }
  for (const comment of comments) {
    while (lineScanOffset < comment.start) {
      if (source[lineScanOffset] === "\r" && source[lineScanOffset + 1] === "\n") {
        lineScanOffset += 2
        sourceLineStart = lineScanOffset
      } else if (source[lineScanOffset] === "\n" || source[lineScanOffset] === "\r") {
        lineScanOffset += 1
        sourceLineStart = lineScanOffset
      } else {
        lineScanOffset += 1
      }
    }
    commentLineStarts.push(sourceLineStart)
    if (sourceLineStart !== prefixLineStart) {
      prefixLineStart = sourceLineStart
      prefixSourceOffset = sourceLineStart
      prefixText = ""
      pendingAsciiWhitespace = 0
      pendingOtherWhitespace = []
      prefixHasVisibleText = false
      containerPrefixLength = 0
      while (rawComments[rawCommentIndex] && rawComments[rawCommentIndex]!.end <= sourceLineStart) rawCommentIndex += 1
    }
    while (rawComments[rawCommentIndex] && rawComments[rawCommentIndex]!.start < comment.start) {
      const rawComment = rawComments[rawCommentIndex]!
      if (rawComment.start < sourceLineStart) {
        if (rawComment.end <= sourceLineStart) {
          rawCommentIndex += 1
          continue
        }
        if (rawComment.end > comment.start) break
        appendVisiblePrefix(source.slice(prefixSourceOffset, rawComment.end))
        prefixSourceOffset = rawComment.end
        rawCommentIndex += 1
        continue
      }
      if (rawComment.end > comment.start) break
      appendVisiblePrefix(source.slice(prefixSourceOffset, rawComment.start))
      prefixSourceOffset = rawComment.end
      rawCommentIndex += 1
    }
    appendVisiblePrefix(source.slice(prefixSourceOffset, comment.start))
    prefixSourceOffset = comment.start
    // Keep quote/list markers in the fence-discovery projection even when the
    // marker is the only source prefix. Otherwise a fence exposed after an
    // inline note appears top-level and comments outside its container look
    // like literal code to the simulation.
    hasVisiblePrefixes.push(prefixHasVisibleText || containerPrefixLength > 0 || comment.inContainer)
  }

  const retained = new Set<number>()
  while (true) {
    const parts: string[] = []
    const projectedStarts: number[] = []
    let cursor = 0
    let removed = 0
    for (const [index, comment] of comments.entries()) {
      if (comment.start < cursor) continue
      const lineStart = commentLineStarts[index] ?? 0
      const hasVisiblePrefix = hasVisiblePrefixes[index] ?? false
      const start = Math.max(cursor, retained.has(index) || hasVisiblePrefix ? comment.start : lineStart)
      let end = comment.end
      if (!retained.has(index)) {
        while (source[end] === " " || source[end] === "\t") end += 1
      }
      projectedStarts[index] = start - removed
      parts.push(source.slice(cursor, start))
      if (retained.has(index)) {
        parts.push(source.slice(comment.start, comment.end))
      } else {
        // Fence discovery must see the same source that the final projection
        // will produce. Preserving line breaks inside a removed multiline note
        // can invent a fence that disappears when the note is actually cut.
        removed += end - start
      }
      cursor = end
    }
    parts.push(source.slice(cursor))
    const projected = parts.join("")
    const fences = fencedCodeRanges(projected.replace(/\r(?!\n)/g, "\n"))
    if (!fences.length) return comments.filter((_comment, index) => !retained.has(index))
    const unclosedFenceAtEndOfSource = fences.some(range => range.end === projected.length) &&
      unclosedFenceAtEnd(projected) !== null
    let changed = false
    for (const [index] of comments.entries()) {
      const projectedStart = projectedStarts[index] ?? -1
      const atUnclosedFenceEnd = unclosedFenceAtEndOfSource && projectedStart === projected.length
      if (retained.has(index) || (!atUnclosedFenceEnd &&
          !isInsideFencedCode(projectedStart, fences, comments[index]?.inContainer))) continue
      retained.add(index)
      changed = true
    }
    if (!changed) return comments.filter((_comment, index) => !retained.has(index))
  }
}

function commentParser(
  source: string,
  codeRanges: readonly { start: number; end: number }[],
  completeComments: readonly { start: number; end: number }[]
): MarkdownConfig {
  const lastClose = source.lastIndexOf(commentClose)
  const mathClosers = new Map<string, Array<{ start: number; end: number; indent: number }>>()
  const closerMatches = [...source.matchAll(/^((?:[ \t]*>)*)([ \t]*)(\$\$|\\\])[ \t]*\r?$/gm)]
  const nextCompleteComment = (offset: number): { start: number; end: number } | undefined => {
    let left = 0
    let right = completeComments.length
    while (left < right) {
      const middle = (left + right) >>> 1
      if (completeComments[middle]!.start < offset) left = middle + 1
      else right = middle
    }
    return completeComments[left]
  }
  const isInsideCompleteComment = (offset: number): boolean => {
    let left = 0
    let right = completeComments.length
    while (left < right) {
      const middle = (left + right) >>> 1
      if (completeComments[middle]!.end <= offset) left = middle + 1
      else right = middle
    }
    const comment = completeComments[left]
    return Boolean(comment && comment.start < offset && offset < comment.end)
  }
  for (const match of closerMatches) {
    const depth = match[1]?.match(/>/g)?.length ?? 0
    const key = `${match[3]}:${depth}`
    const start = match.index ?? 0
    if (isInsideFencedCode(start, codeRanges)) continue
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
    let candidate = candidates[left]
    while (candidate && isInsideCompleteComment(candidate.start)) {
      left += 1
      candidate = candidates[left]
    }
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
        const start = cx.lineStart + line.pos
        return !codeRangeAt(codeRanges, start) && start + commentOpen.length <= lastClose && line.text.startsWith(commentOpen, line.pos)
      },
      parse(cx, line) {
        const start = cx.lineStart + line.pos
        if (codeRangeAt(codeRanges, start)) return false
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
        let tailComment = nextCompleteComment(end)
        while (tailComment && tailComment.start < blockEnd) {
          while (tailComment.end > blockEnd) {
            if (!cx.nextLine()) {
              blockEnd = cx.prevLineEnd()
              break
            }
            firstLine = false
            if ((line as Line & { depth: number }).depth < (cx as BlockContext & { depth: number }).depth) {
              reachedContainerBoundary = true
              blockEnd = cx.prevLineEnd()
              break
            }
            blockEnd = cx.lineStart + line.text.length
          }
          if (reachedContainerBoundary || tailComment.end > blockEnd) break
          tailComment = nextCompleteComment(tailComment.end)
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
        cx.addElement(cx.elt("InlineCode", start, end, mathCommentChildren(source, cx, start, end, lastClose, completeComments)))
        cx.nextLine()
        return true
      }
    }],
    parseInline: [{
      name: "ElefComment",
      before: "HTMLTag",
      parse(cx, next, pos) {
        const opener = pos - cx.offset
        if (next !== 60 || !cx.text.startsWith(commentOpen, opener) || pos + commentOpen.length > lastClose) return -1
        const comment = nextCompleteComment(pos)
        return comment?.start === pos && comment.end <= cx.offset + cx.text.length
          ? cx.addElement(cx.elt("Comment", pos, comment.end))
          : -1
      }
    }, {
      name: "ElefMath",
      before: "Escape",
      parse(cx, next, pos) {
        if (next !== 36 && next !== 92) return -1
        const math = mathSourceAt(cx.text, pos - cx.offset, completeComments, cx.offset)
        return math
          ? cx.addElement(cx.elt(
              "InlineCode",
              pos,
              cx.offset + math.end,
              mathCommentChildren(source, cx, pos, cx.offset + math.end, lastClose, completeComments)
            ))
          : -1
      }
    }]
  }
}

// Front matter can contain HTML-like values inside YAML scalars. Mask only
// their opening '<' for Lezer, keeping UTF-16 offsets intact.
function protectQuotedMetadata(source: string): string {
  const protectedOpeners = protectedFrontMatterCommentOpeners(source)
  if (!protectedOpeners.length) return source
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
  const codeRanges = markdownCodeRanges(normalized)
  const completeComments = completeMarkdownCommentRanges(normalized, codeRanges)
  const parseSource = maskCodeCommentDelimiters(normalized, codeRanges)
  const comments: CommentRange[] = []
  const tableSafeSource = maskCommentTablePipes(parseSource, completeComments)
  const paragraphs: MarkdownCommentBlockContext[] = []
  const closingBlocks: MarkdownCommentBlockContext[] = []
  const inlineCodeRanges: Array<{ start: number; end: number }> = []
  let blockquoteDepth = 0
  let listItemDepth = 0
  const listItemEnds: number[] = []
  const blockquoteStack: string[] = []
  const listItemStack: string[] = []
  let scannedOffset = 0
  let scannedLineStart = 0
  let quotePrefixOnly = true
  let lineInQuote = false
  const scanSource = (end: number, hidden = false, hiddenCommentIsQuoted = false): void => {
    while (scannedOffset < end) {
      const character = source[scannedOffset]
      if (character === "\r") {
        scannedOffset += source[scannedOffset + 1] === "\n" ? 2 : 1
        scannedLineStart = scannedOffset
        quotePrefixOnly = !hidden
        lineInQuote = hidden && hiddenCommentIsQuoted
      } else if (character === "\n") {
        scannedOffset += 1
        scannedLineStart = scannedOffset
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
  parser.configure([GFM, commentParser(tableSafeSource, codeRanges, completeComments)]).parse(tableSafeSource).iterate({
    enter(node) {
      if (node.name === "Blockquote") {
        blockquoteDepth += 1
        blockquoteStack.push(`${node.from}:${node.to}`)
        return
      }
      if (node.name === "ListItem") {
        listItemDepth += 1
        listItemEnds.push(node.to)
        listItemStack.push(`${node.from}:${node.to}`)
        return
      }
      if (node.name === "Paragraph" || /Heading/.test(node.name)) {
        const listItemEnd = listItemEnds.at(-1)
        const block: MarkdownCommentBlockContext = {
          start: node.from,
          end: node.to,
          blockquotes: [...blockquoteStack],
          listItems: [...listItemStack],
          ...(listItemEnd !== undefined ? { listItemEnd } : {})
        }
        closingBlocks.push(block)
        if (node.name === "Paragraph" || /Heading/.test(node.name)) paragraphs.push(block)
        return
      }
      if (node.name === "InlineCode" || node.name === "FencedCode" || node.name === "CodeBlock") {
        inlineCodeRanges.push({ start: node.from, end: node.to })
        return
      }
      if (node.name === "Comment") {
        scanSource(node.from)
        const commentIsQuoted = blockquoteDepth > 0 || lineInQuote
        const inContainer = commentIsQuoted || listItemDepth > 0
        const listItemEnd = listItemEnds.at(-1)
        closingBlocks.push({
          start: node.from,
          end: node.to,
          blockquotes: [...blockquoteStack],
          listItems: [...listItemStack],
          ...(listItemEnd !== undefined ? { listItemEnd } : {})
        })
        const body = source.slice(node.from, node.to)
        const lineStart = scannedLineStart
        const containerPrefix = !body.endsWith(commentClose) && inContainer
          ? leadingContainerPrefixLength(source.slice(lineStart, node.from))
          : 0
        comments.push({
          start: node.from,
          end: node.to,
          inContainer,
          ...(containerPrefix ? { preserveStart: lineStart } : {}),
          ...(listItemEnd !== undefined ? { listItemEnd } : {})
        })
        scanSource(node.to, true, commentIsQuoted)
        return false
      }
    },
    leave(node) {
      if (node.name === "Blockquote") {
        blockquoteDepth -= 1
        blockquoteStack.pop()
      }
      if (node.name === "ListItem") {
        listItemDepth -= 1
        listItemEnds.pop()
        listItemStack.pop()
      }
    }
  })

  // Inline parsing is paragraph-local, so its text window stops at a blank
  // line even when a complete source comment continues into a later
  // paragraph. Recover only those cross-paragraph comments, and only when
  // both delimiters remain inside the same Markdown container. Code spans
  // and fenced code keep their literal comment markers.
  const frontMatter = projectFrontMatterComments(source)
  let frontMatterBodyStart = 0
  if (frontMatter.closingDelimiterStart !== null) {
    let lineBreak = frontMatter.closingDelimiterStart
    while (lineBreak < source.length && source[lineBreak] !== "\r" && source[lineBreak] !== "\n") lineBreak += 1
    const closingNote = frontMatter.comments.find(comment =>
      comment.start >= frontMatter.closingDelimiterStart! && comment.start < lineBreak && comment.end > lineBreak
    )
    if (closingNote) lineBreak = closingNote.end
    frontMatterBodyStart = lineBreak
    if (source.startsWith("\r\n", lineBreak)) frontMatterBodyStart += 2
    else if (source[lineBreak] === "\r" || source[lineBreak] === "\n") frontMatterBodyStart += 1
  }
  const sortedInlineCode = inlineCodeRanges.sort((left, right) => left.start - right.start)
  const existingComments = [...comments].sort((left, right) => left.start - right.start)
  const rangeAt = (offset: number): { start: number; end: number } | undefined => {
    let left = 0
    let right = sortedInlineCode.length
    while (left < right) {
      const middle = (left + right) >>> 1
      if (sortedInlineCode[middle]!.end <= offset) left = middle + 1
      else right = middle
    }
    const range = sortedInlineCode[left]
    return range && range.start <= offset && offset < range.end ? range : undefined
  }
  const sameContext = (left: readonly string[], right: readonly string[]): boolean =>
    left.length === right.length && left.every((container, index) => container === right[index])
  const sortedParagraphs = paragraphs.sort((left, right) => left.start - right.start)
  const sortedClosingBlocks = closingBlocks.sort((left, right) => left.start - right.start)
  const closingBlockAt = (offset: number): MarkdownCommentBlockContext | undefined => {
    let left = 0
    let right = sortedClosingBlocks.length
    while (left < right) {
      const middle = (left + right) >>> 1
      if (sortedClosingBlocks[middle]!.end <= offset) left = middle + 1
      else right = middle
    }
    const block = sortedClosingBlocks[left]
    return block && block.start <= offset ? block : undefined
  }
  const contextKey = (block: MarkdownCommentBlockContext): string =>
    JSON.stringify([block.blockquotes, block.listItems, block.listItemEnd ?? null])
  const eligibleCommentCloserOffsets: number[] = []
  const commentClosersByContext = new Map<string, number[]>()
  for (let close = source.indexOf(commentClose); close >= 0; close = source.indexOf(commentClose, close + commentClose.length)) {
    if (rangeAt(close)) continue
    eligibleCommentCloserOffsets.push(close)
    const block = closingBlockAt(close)
    if (!block || close + commentClose.length > block.end) continue
    const key = contextKey(block)
    const existing = commentClosersByContext.get(key)
    if (existing) existing.push(close)
    else commentClosersByContext.set(key, [close])
  }
  const closerAtOrAfter = (offsets: readonly number[] | undefined, target: number): number => {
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
  const commentOpenerOffsets: number[] = []
  for (let opener = source.indexOf(commentOpen); opener >= 0; opener = source.indexOf(commentOpen, opener + commentOpen.length)) {
    commentOpenerOffsets.push(opener)
  }
  const nextCommentOpener = (offset: number): number => {
    let left = 0
    let right = commentOpenerOffsets.length
    while (left < right) {
      const middle = (left + right) >>> 1
      if (commentOpenerOffsets[middle]! < offset) left = middle + 1
      else right = middle
    }
    return commentOpenerOffsets[left] ?? -1
  }
  const hasExistingCommentAt = (offset: number): boolean => {
    let left = 0
    let right = existingComments.length
    while (left < right) {
      const middle = (left + right) >>> 1
      if (existingComments[middle]!.end <= offset) left = middle + 1
      else right = middle
    }
    const comment = existingComments[left]
    return Boolean(comment && comment.start <= offset && offset < comment.end)
  }
  const crossParagraphComments: CommentRange[] = []
  for (const paragraph of sortedParagraphs) {
      let opener = nextCommentOpener(paragraph.start)
      while (opener >= 0 && opener < paragraph.end) {
        const enclosingComment = crossParagraphComments.at(-1)
        if (enclosingComment && enclosingComment.start < opener && opener < enclosingComment.end) {
          opener = nextCommentOpener(enclosingComment.end)
          continue
        }
        const nextCode = rangeAt(opener)
        if (nextCode) {
          opener = nextCommentOpener(nextCode.end)
          continue
        }
        if (sourceIsEscaped(source, opener) || hasExistingCommentAt(opener)) {
          opener = nextCommentOpener(opener + commentOpen.length)
          continue
        }
        const firstClose = closerAtOrAfter(eligibleCommentCloserOffsets, opener + commentOpen.length)
        if (firstClose < 0) break
        if (firstClose < paragraph.end) {
          opener = nextCommentOpener(opener + commentOpen.length)
          continue
        }
        const close = closerAtOrAfter(
          commentClosersByContext.get(contextKey(paragraph)),
          Math.max(opener + commentOpen.length, paragraph.end)
        )
        if (close < 0) {
          opener = nextCommentOpener(opener + commentOpen.length)
          continue
        }
        const closingBlock = closingBlockAt(close)
        const sameListItem = paragraph.listItemEnd === closingBlock?.listItemEnd
        if (closingBlock && close + commentClose.length <= closingBlock.end &&
            sameContext(paragraph.blockquotes, closingBlock.blockquotes) &&
            sameContext(paragraph.listItems, closingBlock.listItems) && sameListItem &&
            opener >= frontMatterBodyStart) {
          crossParagraphComments.push({
            start: opener,
            end: close + commentClose.length,
            inContainer: paragraph.blockquotes.length > 0 || paragraph.listItems.length > 0,
            ...(paragraph.listItemEnd !== undefined ? { listItemEnd: paragraph.listItemEnd } : {})
          })
          opener = nextCommentOpener(close + commentClose.length)
        } else {
          opener = nextCommentOpener(opener + commentOpen.length)
        }
      }
  }
  const sortedCrossParagraphComments = crossParagraphComments.sort((left, right) => left.start - right.start)
  const isInsideCrossParagraphComment = (offset: number): boolean => {
    let left = 0
    let right = sortedCrossParagraphComments.length
    while (left < right) {
      const middle = (left + right) >>> 1
      if (sortedCrossParagraphComments[middle]!.end <= offset) left = middle + 1
      else right = middle
    }
    const comment = sortedCrossParagraphComments[left]
    return Boolean(comment && comment.start < offset && offset < comment.end)
  }
  let retainedCommentCount = 0
  for (const comment of comments) {
    if (isInsideCrossParagraphComment(comment.start)) continue
    comments[retainedCommentCount] = comment
    retainedCommentCount += 1
  }
  comments.length = retainedCommentCount
  for (const comment of sortedCrossParagraphComments) comments.push(comment)
  for (const comment of frontMatter.comments) {
    comments.push({ start: comment.start, end: comment.end, inContainer: false })
  }
  comments.sort((left, right) => left.start - right.start)
  const unique: CommentRange[] = []
  for (const comment of comments) {
    const previous = unique.at(-1)
    if (previous?.start === comment.start && previous.end === comment.end) continue
    unique.push(comment)
  }
  for (let index = unique.length - 1; index >= 0; index -= 1) {
    const comment = unique[index]
    const listItemEnd = comment?.listItemEnd
    if (!comment || listItemEnd === undefined) continue
    const following = unique[index + 1]
    const continues = following?.listItemEnd === listItemEnd && following.start < listItemEnd
    comment.listItemHasVisibleContentAfter = continues
      ? Boolean(source.slice(comment.end, following.start).trim()) || following.listItemHasVisibleContentAfter === true
      : Boolean(source.slice(comment.end, listItemEnd).trim())
  }
  return commentsInsideExposedFences(source, unique)
}

// When an edit retains a hidden note, keep any incomplete opener in the new
// visible text from pairing with the retained note's closer.
function escapeUnclosedMarkdownOpenersAsBatch(
  candidateSource: string,
  codeContext: string,
  sourceOffset: number,
  replacedSourceLength: number,
  startingAt: number
): string {
  const openers: number[] = []
  let opener = candidateSource.indexOf(commentOpen, startingAt)
  while (opener >= 0) {
    if (!sourceIsEscaped(candidateSource, opener)) openers.push(opener)
    opener = candidateSource.indexOf(commentOpen, opener + commentOpen.length)
  }
  if (!openers.length) return candidateSource

  const originalCodeRegions = markdownCodeRegions(codeContext)
  const provisionalParts: string[] = []
  let provisionalCursor = 0
  for (const candidate of openers) {
    provisionalParts.push(candidateSource.slice(provisionalCursor, candidate), "\\")
    provisionalCursor = candidate
  }
  provisionalParts.push(candidateSource.slice(provisionalCursor))
  const provisionalSource = provisionalParts.join("")
  const provisionalContext = codeContext.slice(0, sourceOffset) + provisionalSource +
    codeContext.slice(sourceOffset + replacedSourceLength)
  const provisionalCodeRegions = markdownCodeRegions(provisionalContext)
  const toEscape = openers.filter((candidate, index) => {
    if (codeRangeAt(originalCodeRegions, sourceOffset + candidate)) return false
    const provisionalRegion = codeRangeAt(provisionalCodeRegions, sourceOffset + candidate + index)
    // Escaping an opener can reveal a fence or indented code block that owns
    // later literal delimiters. Inline spans revealed by that same escape
    // remain ambiguous: treating the opener as code would let a retained
    // closer consume newly authored text.
    return !provisionalRegion || provisionalRegion.name === "InlineCode"
  })
  if (!toEscape.length) return candidateSource

  const parts: string[] = []
  let cursor = 0
  for (const candidate of toEscape) {
    parts.push(candidateSource.slice(cursor, candidate), "\\")
    cursor = candidate
  }
  parts.push(candidateSource.slice(cursor))
  return parts.join("")
}

export function protectUnclosedMarkdownCommentOpeners(
  source: string,
  codeContext = source,
  sourceOffset = 0
): string {
  if (!source.includes(commentOpen)) return source
  if (!source.includes(commentClose)) {
    return escapeUnclosedMarkdownOpenersAsBatch(source, codeContext, sourceOffset, source.length, 0)
  }

  const codeRanges = codeContext === source && sourceOffset === 0
    ? markdownCodeRanges(source)
    : markdownCodeRanges(codeContext)
      .filter(range => range.start < sourceOffset + source.length && range.end > sourceOffset)
      .map(range => ({
        start: Math.max(0, range.start - sourceOffset),
        end: Math.min(source.length, range.end - sourceOffset)
      }))
  const firstOpener = source.indexOf(commentOpen)
  const tail = source.slice(firstOpener)
  const indentedCodeMarker = /(?:^|[\r\n])(?: {4}|\t)[ \t]*\S/.exec(tail)
  const indentedCodeHasCommentDelimiter = indentedCodeMarker !== null && (
    tail.indexOf(commentOpen, indentedCodeMarker.index + indentedCodeMarker[0].length) >= 0 ||
    tail.indexOf(commentClose, indentedCodeMarker.index + indentedCodeMarker[0].length) >= 0
  )
  // Keep the batched scan when code delimiters cannot be exposed. A possible
  // indented-code line only needs the slower path when it contains comment
  // delimiters whose code ownership could change after escaping.
  const canBatchUnclosedOpeners = !tail.includes("`") && !/~{3,}/.test(tail) &&
    !indentedCodeHasCommentDelimiter
  if (canBatchUnclosedOpeners) {
    const insertions: number[] = []
    let cursor = 0
    let opener = source.indexOf(commentOpen, cursor)
    let closer = source.indexOf(commentClose, cursor)
    const advanceCursor = (next: number): void => {
      cursor = next
      if (opener >= 0 && opener < cursor) opener = source.indexOf(commentOpen, cursor)
      if (closer >= 0 && closer < cursor) closer = source.indexOf(commentClose, cursor)
    }
    while (cursor < source.length && (opener >= 0 || closer >= 0)) {
      let delimiter = -1
      while (opener >= 0 || closer >= 0) {
        delimiter = opener < 0 ? closer : closer < 0 ? opener : Math.min(opener, closer)
        const codeRange = codeRangeAt(codeRanges, delimiter)
        if (codeRange) {
          advanceCursor(codeRange.end)
          continue
        }
        break
      }
      if (delimiter < 0) break
      if (delimiter === opener) {
        const openerStart = opener
        const openerIsEscaped = sourceIsEscaped(source, openerStart)
        advanceCursor(openerStart + commentOpen.length)
        if (openerIsEscaped) continue
      } else {
        advanceCursor(closer + commentClose.length)
        continue
      }

      // The next unescaped closer completes this comment. Delimiters inside
      // it are comment text, so advance beyond the closer before scanning for
      // another opener.
      let nextCloser = source.indexOf(commentClose, cursor)
      while (nextCloser >= 0) {
        const codeRange = codeRangeAt(codeRanges, nextCloser)
        if (!codeRange) break
        nextCloser = source.indexOf(commentClose, codeRange.end)
      }
      if (nextCloser >= 0) {
        advanceCursor(nextCloser + commentClose.length)
      } else {
        insertions.push(delimiter)
        // With no closer, inner openers become candidates once this opener
        // is escaped. Collect them in the same pass, skipping code and
        // already escaped delimiters.
        let nested = source.indexOf(commentOpen, delimiter + commentOpen.length)
        while (nested >= 0) {
          const codeRange = codeRangeAt(codeRanges, nested)
          if (codeRange) {
            nested = source.indexOf(commentOpen, codeRange.end)
            continue
          }
          if (!sourceIsEscaped(source, nested)) insertions.push(nested)
          nested = source.indexOf(commentOpen, nested + commentOpen.length)
        }
        break
      }
    }
    if (!insertions.length) return source
    const parts: string[] = []
    cursor = 0
    for (const opener of insertions) {
      parts.push(source.slice(cursor, opener), "\\")
      cursor = opener
    }
    parts.push(source.slice(cursor))
    return parts.join("")
  }
  let protectedSource = source
  let protectedCodeRanges = codeRanges
  let cursor = 0
  while (cursor < protectedSource.length) {
    let opener = protectedSource.indexOf(commentOpen, cursor)
    while (opener >= 0) {
      const codeRange = codeRangeAt(protectedCodeRanges, opener)
      if (codeRange) {
        cursor = codeRange.end
        opener = protectedSource.indexOf(commentOpen, cursor)
      } else if (sourceIsEscaped(protectedSource, opener)) {
        cursor = opener + commentOpen.length
        opener = protectedSource.indexOf(commentOpen, cursor)
      } else {
        break
      }
    }
    if (opener < 0) break
    let close = protectedSource.indexOf(commentClose, opener + commentOpen.length)
    while (close >= 0) {
      const codeRange = codeRangeAt(protectedCodeRanges, close)
      if (!codeRange) break
      close = protectedSource.indexOf(commentClose, codeRange.end)
    }
    if (close < 0) {
      return escapeUnclosedMarkdownOpenersAsBatch(protectedSource, codeContext, sourceOffset, source.length, opener)
    } else {
      cursor = close + commentClose.length
    }
  }
  return protectedSource
}

// When the edit removes all code content, include both delimiters so
// comment-boundary repair cannot turn an empty span into visible backticks.
export function expandDeletionAcrossEmptyInlineCode(
  source: string,
  from: number,
  to: number,
  insertion: string
): { from: number; to: number } | null {
  if (insertion || from < 0 || from >= to) return null
  let markerBeforeStart = from
  while (markerBeforeStart > 0 && source[markerBeforeStart - 1] === "`") markerBeforeStart -= 1
  const markerBefore = source.slice(markerBeforeStart, from)
  let markerAtStartEnd = from
  while (markerAtStartEnd < source.length && source[markerAtStartEnd] === "`") markerAtStartEnd += 1
  const markerAtStart = source.slice(from, markerAtStartEnd)
  const marker = markerBefore || markerAtStart
  if (!marker) return null
  const codeStart = markerBefore ? from - marker.length : from
  if (sourceIsEscaped(source, codeStart)) return null
  const contentStart = codeStart + marker.length
  if (markerBefore && from !== contentStart) return null
  const possibleClosers = source.slice(contentStart, Math.min(source.length, to + marker.length))
  let possibleClosingOffset = possibleClosers.indexOf(marker)
  let possibleClosingDelimiter = possibleClosingOffset < 0 ? -1 : contentStart + possibleClosingOffset
  while (possibleClosingDelimiter >= 0 && possibleClosingDelimiter <= to) {
    const possibleClosingEnd = possibleClosingDelimiter + marker.length
    if ((possibleClosingDelimiter === 0 || source[possibleClosingDelimiter - 1] !== "`") &&
        (possibleClosingEnd >= source.length || source[possibleClosingEnd] !== "`")) break
    possibleClosingOffset = possibleClosers.indexOf(marker, possibleClosingOffset + 1)
    possibleClosingDelimiter = possibleClosingOffset < 0 ? -1 : contentStart + possibleClosingOffset
  }
  if (possibleClosingDelimiter < 0 || possibleClosingDelimiter > to) return null
  let codeEnd = -1
  parser.configure([GFM]).parse(markdownParserSource(source)).iterate({
    enter(node) {
      if (node.name === "InlineCode" && node.from === codeStart && node.to > contentStart) codeEnd = node.to
    }
  })
  const parsedMarker = /^`+/.exec(source.slice(codeStart))?.[0]
  const closingDelimiterStart = codeEnd - marker.length
  if (parsedMarker !== marker || codeEnd < 0 || to < closingDelimiterStart) return null
  return { from: codeStart, to: Math.max(to, codeEnd) }
}

// Retained comments are appended to visual edits. Keep unfinished Markdown
// fences from turning those comments into visible code, while preserving
// comment-like text that the inserted fence already owns.
export function prepareMarkdownCommentInsertion(
  source: string,
  retainedComments = "",
  trailingSource = "",
  leadingSource = "",
  trailingCommentRange?: { start: number; end: number },
  lineEndingSourceHint = ""
): string {
  const codeContext = `${leadingSource}${source}${retainedComments}${trailingSource}`
  let protectedSource = protectUnclosedMarkdownCommentOpeners(source, codeContext, leadingSource.length)
  const context = `${leadingSource}${protectedSource}`
  const projected = projectMarkdownComments(context)
  const fence = unclosedFenceAtEnd(projected.text)
  const lineEndingSegments = [lineEndingSourceHint, leadingSource, protectedSource, retainedComments, trailingSource]
  const lineEnding = lineEndingSegments.some(segment => segment.includes("\r\n"))
    ? "\r\n"
    : lineEndingSegments.some(segment => segment.includes("\r")) &&
      !lineEndingSegments.some(segment => segment.includes("\n")) ? "\r" : "\n"
  const retainedCommentIsInsideCrossingNode = (nodeName: string, combined: string, boundary: number): boolean => {
    const retainedComment = retainedComments.indexOf(commentOpen)
    const retainedOpener = retainedComment < 0 ? -1 : boundary + retainedComment
    const trailingOpener = trailingCommentRange && trailingCommentRange.start >= 0 &&
      trailingCommentRange.end > trailingCommentRange.start &&
      trailingCommentRange.end <= trailingSource.length &&
      trailingSource.startsWith(commentOpen, trailingCommentRange.start)
      ? boundary + retainedComments.length + trailingCommentRange.start
      : -1
    if (retainedOpener < 0 && trailingOpener < 0) return false
    let contains = false
    parser.configure([GFM]).parse(markdownParserSource(combined)).iterate({
      enter(node) {
        if (!contains && node.name === nodeName && node.from < boundary && node.to > boundary &&
            (retainedOpener >= node.from && retainedOpener < node.to ||
             trailingOpener >= node.from && trailingOpener < node.to)) contains = true
      }
    })
    return contains
  }
  const fenceBoundary = leadingSource.length + protectedSource.length
  const fenceCombined = `${leadingSource}${protectedSource}${retainedComments}${trailingSource}`
  const hasTrailingCommentRange = Boolean(trailingCommentRange && trailingCommentRange.start >= 0 &&
    trailingCommentRange.end > trailingCommentRange.start &&
    trailingCommentRange.end <= trailingSource.length &&
    trailingSource.startsWith(commentOpen, trailingCommentRange.start))
  if (fence && (!hasTrailingCommentRange || retainedComments.includes(commentOpen) ||
      retainedCommentIsInsideCrossingNode("FencedCode", fenceCombined, fenceBoundary))) {
    const separated = /[\r\n]$/.test(protectedSource) ? protectedSource : `${protectedSource}${lineEnding}`
    protectedSource = `${separated}${fence.prefix}${fence.marker}${lineEnding}`
  }
  if (!retainedComments && !trailingSource) return protectedSource

  // A source-only note is appended after the user's visible insertion. Keep
  // the note outside an indented code block and prevent a newly typed
  // unmatched code span from pairing with a backtick inside the note.
  const spansBoundary = (nodeName: string): { from: number; marker: string } | null => {
    const boundary = leadingSource.length + protectedSource.length
    const combined = `${leadingSource}${protectedSource}${retainedComments}${trailingSource}`
    let crossing: { from: number; marker: string } | null = null
    parser.configure([GFM]).parse(markdownParserSource(combined)).iterate({
      enter(node) {
        if (!crossing && node.name === nodeName && node.from < boundary && node.to > boundary) {
          if ((node.name === "InlineCode" || node.name === "CodeBlock") &&
              !retainedCommentIsInsideCrossingNode(node.name, combined, boundary)) return
          const marker = node.name === "InlineCode"
            ? /^`+/.exec(combined.slice(node.from))?.[0] ?? ""
            : ""
          crossing = { from: node.from - leadingSource.length, marker }
        }
      }
    })
    return crossing
  }

  if (spansBoundary("CodeBlock") && !/[\r\n]$/.test(protectedSource)) protectedSource += lineEnding
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const inlineCode = spansBoundary("InlineCode")
    if (!inlineCode) break
    if (inlineCode.from < 0) {
      if (!inlineCode.marker) break
      protectedSource += inlineCode.marker
      continue
    }
    if (inlineCode.from >= protectedSource.length) break
    protectedSource = `${protectedSource.slice(0, inlineCode.from)}\\${protectedSource.slice(inlineCode.from)}`
  }
  const insertionBoundary = leadingSource.length + protectedSource.length
  const finalContext = `${leadingSource}${protectedSource}${retainedComments}${trailingSource}`
  const trailingRetainedCommentStart = trailingCommentRange && trailingCommentRange.start >= 0 &&
    trailingCommentRange.end > trailingCommentRange.start &&
    trailingCommentRange.end <= trailingSource.length &&
    trailingSource.startsWith(commentOpen, trailingCommentRange.start)
    ? insertionBoundary + retainedComments.length + trailingCommentRange.start
    : null
  const retainedBoundary = retainedComments.includes(commentOpen) ? insertionBoundary : trailingRetainedCommentStart
  const crossingOpeners = projectMarkdownComments(finalContext).sourceCommentRanges
    .filter(comment => comment.from < insertionBoundary && (
      (comment.from >= leadingSource.length && comment.to > insertionBoundary) ||
      (retainedBoundary !== null && comment.from + commentOpen.length > leadingSource.length && comment.to > retainedBoundary)
    ))
    .map(comment => Math.max(0, comment.from - leadingSource.length))
  for (const opener of crossingOpeners.reverse()) {
    protectedSource = `${protectedSource.slice(0, opener)}\\${protectedSource.slice(opener)}`
  }
  protectedSource = protectUnclosedMarkdownCommentOpeners(
    protectedSource,
    `${leadingSource}${protectedSource}${retainedComments}${trailingSource}`,
    leadingSource.length
  )
  return protectedSource
}

function codeRangeAt<T extends { start: number; end: number }>(ranges: readonly T[], offset: number): T | null {
  let left = 0
  let right = ranges.length
  while (left < right) {
    const middle = (left + right) >>> 1
    if (ranges[middle]!.end <= offset) left = middle + 1
    else right = middle
  }
  const range = ranges[left]
  return range && range.start <= offset && offset < range.end ? range : null
}

function unclosedFenceAtEnd(source: string): { prefix: string; marker: string } | null {
  const tree = parser.configure([GFM]).parse(markdownParserSource(source))
  let unclosed: { prefix: string; marker: string } | null = null
  const pending = [tree.topNode]
  while (pending.length) {
    const node = pending.pop()!
    if (node.name === "FencedCode" && /^[\r\n]*$/.test(source.slice(node.to))) {
      let codeMarkers = 0
      for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.name === "CodeMark") codeMarkers += 1
      }
      if (codeMarkers === 1) {
        const lineStart = Math.max(source.lastIndexOf("\n", node.from - 1), source.lastIndexOf("\r", node.from - 1)) + 1
        const prefix = source.slice(lineStart, node.from)
          .replace(/(?:[-+*]|[0-9]{1,9}[.)])(?=[ \t])/g, marker => " ".repeat(marker.length))
        const lineEnd = source.slice(node.from).search(/[\r\n]/)
        const openerLine = source.slice(node.from, lineEnd < 0 ? source.length : node.from + lineEnd)
        const marker = /^(`{3,}|~{3,})/.exec(openerLine)?.[0]
        if (marker) unclosed = { prefix, marker }
      }
    }
    for (let child = node.firstChild; child; child = child.nextSibling) pending.push(child)
  }
  return unclosed
}

export function markdownFenceOpenAtEnd(source: string): boolean {
  return unclosedFenceAtEnd(omitMarkdownComments(source)) !== null
}

export type SourceOffsetAffinity = "before" | "after" | "start"

export function projectMarkdownComments(source: string): {
  text: string
  originalOffset(offset: number, affinity?: SourceOffsetAffinity): number
  projectedOffset(offset: number): number
  originalRanges(from: number, to: number): Array<{ from: number; to: number }>
  removedRanges: Array<{ from: number; to: number }>
  sourceCommentRanges: Array<{ from: number; to: number; lineStart?: number; listItemEnd?: number; containerPrefix?: string }>
  hasCommentEndingOnSourceLineBefore(offset: number): boolean
  hasOnlyWhitespaceBeforeOnSourceLine(offset: number): boolean
  isRemovedOffset(offset: number): boolean
} {
  const denseEmptyProjection = projectDenseEmptyCommentSequence(source)
  if (denseEmptyProjection) return denseEmptyProjection

  const frontMatter = projectFrontMatterComments(source)
  const comments = markdownCommentRanges(source)
  let mapOriginalOffset = (offset: number, _affinity?: SourceOffsetAffinity): number => offset
  let sourceLineStarts: number[] | null = null
  const ensureSourceLineStarts = (): number[] => {
    if (sourceLineStarts) return sourceLineStarts
    sourceLineStarts = [0]
    for (let index = 0; index < source.length; index += 1) {
      if (source[index] === "\r" && source[index + 1] === "\n") {
        sourceLineStarts.push(index + 2)
        index += 1
      } else if (source[index] === "\n" || source[index] === "\r") {
        sourceLineStarts.push(index + 1)
      }
    }
    return sourceLineStarts
  }
  const hasOnlyWhitespaceBeforeOnSourceLine = (offset: number): boolean => {
    const original = mapOriginalOffset(offset, "after")
    const lineStarts = ensureSourceLineStarts()
    let left = 0
    let right = lineStarts.length
    while (left < right) {
      const middle = (left + right) >>> 1
      if (lineStarts[middle]! <= original) left = middle + 1
      else right = middle
    }
    const lineStart = lineStarts[Math.max(0, left - 1)] ?? 0
    return !source.slice(lineStart, original).trim()
  }
  if (!comments.length) return {
    text: source,
    originalOffset: offset => offset,
    projectedOffset: offset => offset,
    originalRanges: (from, to) => from < to ? [{ from, to }] : [],
    removedRanges: [],
    sourceCommentRanges: [],
    hasCommentEndingOnSourceLineBefore: () => false,
    hasOnlyWhitespaceBeforeOnSourceLine,
    isRemovedOffset: () => false
  }

  const lineStarts = ensureSourceLineStarts()
  const sourceCommentRanges = comments.map(comment => {
    let left = 0
    let right = lineStarts.length
    while (left < right) {
      const middle = (left + right) >>> 1
      if (lineStarts[middle]! <= comment.start) left = middle + 1
      else right = middle
    }
    const lineStart = lineStarts[Math.max(0, left - 1)] ?? 0
    const linePrefix = source.slice(lineStart, comment.start)
    const containerPrefixLength = leadingContainerPrefixLength(linePrefix)
    return {
      from: comment.start,
      to: comment.end,
      lineStart,
      ...(comment.listItemEnd !== undefined ? { listItemEnd: comment.listItemEnd } : {}),
      ...(containerPrefixLength > 0 ? { containerPrefix: linePrefix.slice(0, containerPrefixLength) } : {})
    }
  })
  const lineEnds: number[] = []
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === "\r" && source[index + 1] === "\n") {
      lineEnds.push(index)
      index += 1
    } else if (source[index] === "\n" || source[index] === "\r") {
      lineEnds.push(index)
    }
  }
  lineEnds.push(source.length)

  const removals: Array<{ start: number; end: number }> = []
  const delimiterBreakComments = new Set<number>()
  let openingLineIndex = 0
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
    if (frontMatter.closingDelimiterStart !== null) {
      while (lineStarts[openingLineIndex + 1] !== undefined && lineStarts[openingLineIndex + 1]! <= comment.start) {
        openingLineIndex += 1
      }
    }
    const openingLineStart = lineStarts[openingLineIndex] ?? 0
    const firstBreak = source.slice(comment.start, comment.end).search(/[\r\n]/)
    const suffixOnClosingLine = source.slice(comment.end, lineEnds[commentLineIndex] ?? source.length)
    if (frontMatter.closingDelimiterStart === openingLineStart && firstBreak >= 0 && suffixOnClosingLine.trim()) {
      const breakStart = comment.start + firstBreak
      const breakLength = source[breakStart] === "\r" && source[breakStart + 1] === "\n" ? 2 : 1
      removals.push({ start: comment.start, end: breakStart })
      removals.push({ start: breakStart + breakLength, end: comment.end })
      delimiterBreakComments.add(comment.start)
      continue
    }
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
    const prefixText = source.slice(sourceLineStart, comment.start)
    const visiblePrefix = prefixText.slice(leadingContainerPrefixLength(prefixText))
    prefixes.push({
      lineStart: sourceLineStart,
      hasVisibleText: hasVisibleText && (Boolean(visiblePrefix.trim()) || startsListItem(prefixText))
    })
    advance(comment.end, true)
  }
  for (let index = 0; index < comments.length; index += 1) {
    const comment = comments[index]!
    if (delimiterBreakComments.has(comment.start)) continue
    const prefix = prefixes[index]!
    if (prefix.hasVisibleText) continue
    let end = comment.end
    while (comments[index + 1] && /^[ \t]*$/.test(source.slice(end, comments[index + 1]!.start))) {
      index += 1
      end = comments[index]!.end
    }
    while (source[end] === " " || source[end] === "\t") end += 1
    let left = 0
    let right = lineStarts.length
    while (left < right) {
      const middle = (left + right) >>> 1
      if (lineStarts[middle]! <= end) left = middle + 1
      else right = middle
    }
    const closingLine = Math.max(0, left - 1)
    if (source.slice(end, lineEnds[closingLine] ?? source.length).trim()) {
      if (!comment.inContainer && /^[ \t]*$/.test(source.slice(prefix.lineStart, comment.start))) {
        removals.push({ start: prefix.lineStart, end: comment.start })
      }
      if (comment.end < end) removals.push({ start: comment.end, end })
      continue
    }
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
        const prefix = prefixes[commentIndex]!
        const commentOnlyListItem = startsListItem(source.slice(prefix.lineStart, comment.start)) &&
          !hasVisibleListItemContentAfter(source, comments, commentIndex)
        if (!commentOnlyListItem) preserveVisiblePrefixCommentBoundary = true
      }
      if (comment.start >= lineStart && comment.start < contentEnd &&
          startsListItem(source.slice(lineStart, comment.start))) {
        preserveListItemMarker = hasVisibleListItemContentAfter(source, comments, commentIndex)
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
      const cut = cuts[middle]
      if (!cut) break
      if (cut.offset < offset) left = middle + 1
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
        const cut = cuts[middle]
        if (!cut) break
        if (cut.end < offset) left = middle + 1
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
    sourceCommentRanges,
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

function projectDenseEmptyCommentSequence(source: string): ReturnType<typeof projectMarkdownComments> | null {
  if (source.length < EMPTY_COMMENT_FAST_PATH_MIN_LENGTH) return null

  let cursor = 0
  let comments = 0
  let lineIndent = 0
  let atLineStart = true
  let firstLineEndingEnd: number | null = null
  while (cursor < source.length) {
    if (source.startsWith(commentOpen, cursor)) {
      if (firstLineEndingEnd !== null) return null
      if (atLineStart && lineIndent >= 4) return null
      if (!source.startsWith(commentClose, cursor + commentOpen.length)) return null
      cursor += commentOpen.length + commentClose.length
      comments += 1
      atLineStart = false
      continue
    }
    const character = source.charCodeAt(cursor)
    if (character === 0x20) {
      if (atLineStart && firstLineEndingEnd === null) lineIndent += 1
      cursor += 1
      continue
    }
    if (character === 0x0a || character === 0x0d) {
      if (character === 0x0d && source.charCodeAt(cursor + 1) === 0x0a) cursor += 1
      cursor += 1
      if (firstLineEndingEnd === null) firstLineEndingEnd = cursor
      lineIndent = 0
      atLineStart = true
      continue
    }
    if (character === 0x09) {
      if (atLineStart && firstLineEndingEnd === null) lineIndent += 4
      cursor += 1
      continue
    }
    return null
  }
  if (comments === 0) return null

  const removedEnd = firstLineEndingEnd ?? source.length
  const text = source.slice(removedEnd)
  let commentRanges: Array<{ from: number; to: number }> | null = null
  const originalOffset = (offset: number, affinity: SourceOffsetAffinity = "before"): number => {
    if (offset < 0) return offset
    if (offset === 0) return affinity === "before" ? 0 : removedEnd
    return offset + removedEnd
  }
  const materializeCommentRanges = (): Array<{ from: number; to: number }> => {
    if (commentRanges) return commentRanges
    commentRanges = []
    for (let cursor = 0; cursor < source.length;) {
      const start = source.indexOf(commentOpen, cursor)
      if (start < 0) break
      const end = start + commentOpen.length + commentClose.length
      commentRanges.push({ from: start, to: end })
      cursor = end
    }
    return commentRanges
  }

  return {
    text,
    originalOffset,
    projectedOffset(offset) {
      if (offset < 0) return offset
      return offset <= removedEnd ? 0 : offset - removedEnd
    },
    originalRanges(from, to) {
      if (from >= to) return []
      const sourceStart = originalOffset(from, "start")
      const sourceEnd = originalOffset(to, "before")
      return sourceEnd > sourceStart ? [{ from: sourceStart, to: sourceEnd }] : []
    },
    removedRanges: [{ from: 0, to: removedEnd }],
    get sourceCommentRanges() {
      return materializeCommentRanges()
    },
    hasCommentEndingOnSourceLineBefore(offset) {
      return offset >= 0 && !atLineStart
    },
    hasOnlyWhitespaceBeforeOnSourceLine(offset) {
      return offset < 0 ? !source.slice(0, offset).trim() : atLineStart
    },
    isRemovedOffset: offset => offset >= 0 && offset < removedEnd
  }
}

export function omitMarkdownComments(source: string): string {
  if (isWhitespaceAndEmptyComments(source)) return ""
  const densePrefix = projectDenseEmptyCommentPrefix(source)
  if (densePrefix !== null) return densePrefix
  return projectMarkdownComments(source).text
}

function projectDenseEmptyCommentPrefix(source: string): string | null {
  if (source.length < EMPTY_COMMENT_FAST_PATH_MIN_LENGTH || !source.includes(commentOpen)) return null
  let cursor = 0
  let comments = 0
  let lineIndent = 0
  let atLineStart = true
  let lineHasComment = false
  let lineStart = 0
  while (cursor < source.length) {
    if (source.startsWith(commentOpen, cursor)) {
      if (atLineStart && lineIndent >= 4) return null
      const close = source.indexOf(commentClose, cursor + commentOpen.length)
      if (close !== cursor + commentOpen.length) return null
      cursor = close + commentClose.length
      comments += 1
      atLineStart = false
      lineHasComment = true
      continue
    }
    const character = source.charCodeAt(cursor)
    if (character === 0x0a || character === 0x0d) {
      if (!lineHasComment) {
        if (comments >= 1_000) break
        return null
      }
      cursor += character === 0x0d && source.charCodeAt(cursor + 1) === 0x0a ? 2 : 1
      atLineStart = true
      lineIndent = 0
      lineHasComment = false
      lineStart = cursor
      continue
    }
    if (character === 0x20) {
      if (atLineStart) {
        lineIndent += 1
        if (lineIndent >= 4) return null
      }
      cursor += 1
      continue
    }
    if (character === 0x09 && !atLineStart) {
      cursor += 1
      continue
    }
    break
  }
  if (comments < 1_000) return null

  const suffixStart = lineHasComment ? cursor : lineStart
  // An inline note that exposes a fence is intentionally retained by the
  // full projection so a comment cannot splice code into the document.
  let fenceCursor = suffixStart
  while (source[fenceCursor] === " " && fenceCursor - suffixStart < 4) fenceCursor += 1
  const marker = source[fenceCursor]
  if (marker === "`" || marker === "~") {
    let fenceLength = 0
    while (source[fenceCursor + fenceLength] === marker) fenceLength += 1
    if (fenceLength >= 3) return null
  }
  const suffix = source.slice(suffixStart)
  if (suffix.includes(commentOpen)) {
    // A dense prefix has no visible Markdown structure, so once it is removed
    // the suffix can be parsed independently. Prefix front-matter-looking
    // suffixes with a blank line so leading notes cannot promote their
    // delimiter to document metadata.
    if (startsWithFrontMatter(suffix)) return projectMarkdownComments(`\n${suffix}`).text.slice(1)
    return projectMarkdownComments(suffix).text
  }
  return suffix
}

// Large note-only inputs do not need a Markdown tree. In particular, avoid
// allocating one parser node per empty comment when projecting search fields.
function isWhitespaceAndEmptyComments(source: string): boolean {
  if (source.length < EMPTY_COMMENT_FAST_PATH_MIN_LENGTH || !source.includes(commentOpen)) return false
  let comments = 0
  let lineIndent = 0
  let atLineStart = true
  for (let cursor = 0; cursor < source.length;) {
    if (source.startsWith(commentOpen, cursor)) {
      if (atLineStart && lineIndent >= 4) return false
      const close = source.indexOf(commentClose, cursor + commentOpen.length)
      if (close !== cursor + commentOpen.length) return false
      cursor = close + commentClose.length
      comments += 1
      atLineStart = false
      continue
    }
    const character = source.charCodeAt(cursor)
    if (character === 0x0a || character === 0x0d) {
      cursor += 1
      atLineStart = true
      lineIndent = 0
      continue
    }
    if (character === 0x09) {
      if (atLineStart) return false
      cursor += 1
      continue
    }
    if (character !== 0x20) return false
    if (atLineStart) {
      lineIndent += 1
      if (lineIndent >= 4) return false
    }
    cursor += 1
  }
  return comments > 0
}

// Block deletion can span a position/Art directive, its target, and a
// standalone source note between them. Keep complete comments as source
// and reject a range that would leave an unmatched delimiter.
export function replaceSourceKeepingComments(source: string, start: number, end: number, replacement = ""): string {
  const comments = markdownCommentRanges(source).filter(comment => comment.start < end && start < comment.end)
  if (comments.some(comment => (comment.preserveStart ?? comment.start) < start || end < comment.end)) return source
  const lineEnding = source.match(/\r\n|\r|\n/)?.[0] ?? "\n"
  const retained = comments.map(comment => source.slice(comment.preserveStart ?? comment.start, comment.end) + lineEnding).join("")
  return source.slice(0, start) + retained + replacement + source.slice(end)
}
