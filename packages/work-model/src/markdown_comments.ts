// Source comments use CommonMark's <!-- ... --> delimiters. Elef requires a
// closer, so an unfinished comment cannot hide the rest of a Work.
import { GFM, parser, type BlockContext, type Line, type MarkdownConfig } from "@lezer/markdown"
import { mathSourceAt } from "./math_source.js"

interface CommentRange {
  start: number
  end: number
}

const commentOpen = "<!--"
const commentClose = "-->"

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
    remove: ["HTMLBlock"],
    parseBlock: [{
      name: "HTMLBlock",
      endLeaf(cx, line) {
        return cx.lineStart + line.pos + commentOpen.length <= lastClose && line.text.startsWith(commentOpen, line.pos)
      },
      parse(cx, line) {
        const start = cx.lineStart + line.pos
        if (start + commentOpen.length > lastClose || !line.text.startsWith(commentOpen, line.pos)) return false
        const end = source.indexOf(commentClose, start + commentOpen.length) + commentClose.length
        while (cx.lineStart + line.text.length < end && cx.nextLine()) {
          // The closing marker may be on another line.
        }
        const tail = source.slice(end, cx.lineStart + line.text.length)
        const children = tail.includes(commentOpen) ? cx.parser.parseInline(tail, end) : []
        cx.addElement(cx.elt("CommentBlock", start, cx.lineStart + line.text.length, [
          cx.elt("Comment", start, end),
          ...children
        ]))
        cx.nextLine()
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
  return /^(?:\uFEFF)?---[ \t]*(?:[\r\n]|$)/.test(source)
}

// Front matter can contain arbitrary quoted keys and aliases. Mask only
// their opening '<' for the Markdown parser, keeping UTF-16 offsets intact.
function protectQuotedMetadata(source: string): string {
  if (!startsWithFrontMatter(source)) return source
  const protectedOpeners: number[] = []
  let commentEnd = 0
  let closed = false
  let start = source.indexOf("\n") + 1
  while (start > 0 && start < source.length) {
    const newline = source.indexOf("\n", start)
    const end = newline < 0 ? source.length : newline
    const line = source.slice(start, end)
    if (start >= commentEnd && /^---[ \t]*\r?$/.test(line)) {
      closed = true
      break
    }
    const key = /^[A-Za-z_][\w-]*\s*:/.exec(line)
    const tokens = /"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|<!--/g
    tokens.lastIndex = Math.max(0, commentEnd - start)
    for (let token = tokens.exec(line); token; token = tokens.exec(line)) {
      if (token[0] === commentOpen) {
        const close = source.indexOf(commentClose, start + token.index + commentOpen.length)
        if (close >= 0) {
          commentEnd = close + commentClose.length
          tokens.lastIndex = commentEnd - start
        }
      } else if (key && token.index >= key[0].length) {
        for (const opener of token[0].matchAll(/<!--/g)) {
          protectedOpeners.push(start + token.index + (opener.index ?? 0))
        }
      }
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
  parser.configure([GFM, commentParser(normalized)]).parse(normalized).iterate({
    enter(node) {
      if (node.name === "Comment") {
        comments.push({ start: node.from, end: node.to })
        return false
      }
    }
  })
  return comments
}

export type SourceOffsetAffinity = "before" | "after" | "start"

export function projectMarkdownComments(source: string): {
  text: string
  originalOffset(offset: number, affinity?: SourceOffsetAffinity): number
} {
  const comments = markdownCommentRanges(source)
  if (!comments.length) return { text: source, originalOffset: offset => offset }
  const parts: string[] = []
  const cuts: Array<{ offset: number; after: number; leading: number }> = []
  let previousEnd = 0
  let removed = 0
  let prefixBlank = true
  for (const { start, end } of comments) {
    const between = source.slice(previousEnd, start)
    const lineBreak = Math.max(between.lastIndexOf("\r"), between.lastIndexOf("\n"))
    const linePrefix = between.slice(lineBreak + 1)
    prefixBlank = (lineBreak >= 0 || prefixBlank) && /^[ \t]*$/.test(linePrefix)
    let cutStart = start
    let cutEnd = end
    if (prefixBlank) {
      // Leading comment whitespace is a separator. Strip it to avoid
      // manufacturing indentation before a visible suffix.
      while (source[cutEnd] === " " || source[cutEnd] === "\t") cutEnd += 1
    }
    const eol = source[cutEnd] === "\r" ? (source[cutEnd + 1] === "\n" ? 2 : 1) : source[cutEnd] === "\n" ? 1 : 0
    const standalone = prefixBlank && (eol > 0 || cutEnd === source.length)
    if (standalone) {
      // Drop an entire comment line so it can't loosen a list or interrupt
      // a contiguous reveal group. Keep its original bytes outside nearby
      // editable ranges when the cut lands between two projected lines.
      cutStart -= linePrefix.length
      cutEnd += eol
    }
    parts.push(source.slice(previousEnd, cutStart))
    const offset = cutStart - removed
    const previous = cuts.at(-1)
    const length = cutEnd - cutStart
    const leading = standalone ? length : 0
    if (previous?.offset === offset) {
      if (previous.leading === previous.after) previous.leading += leading
      previous.after += length
    } else {
      cuts.push({ offset, after: removed + length, leading: removed + leading })
    }
    removed += length
    previousEnd = cutEnd
    if (standalone) prefixBlank = true
  }
  parts.push(source.slice(previousEnd))
  return {
    text: parts.join(""),
    originalOffset(offset, affinity = "before") {
      let left = 0
      let right = cuts.length
      while (left < right) {
        const middle = (left + right) >>> 1
        if (cuts[middle]!.offset < offset) left = middle + 1
        else right = middle
      }
      const cut = cuts[left]
      if (cut?.offset === offset && affinity !== "before") {
        return offset + (affinity === "start" ? cut.leading : cut.after)
      }
      return offset + (cuts[left - 1]?.after ?? 0)
    }
  }
}

export function omitMarkdownComments(source: string): string {
  return projectMarkdownComments(source).text
}

export function maskMarkdownComments(source: string): string {
  let start = 0
  const parts: string[] = []
  for (const range of markdownCommentRanges(source)) {
    parts.push(source.slice(start, range.start), source.slice(range.start, range.end).replace(/[^\r\n]/g, " "))
    start = range.end
  }
  parts.push(source.slice(start))
  return parts.join("")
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
