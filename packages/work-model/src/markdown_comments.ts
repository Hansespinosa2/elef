// Source comments use CommonMark's <!-- ... --> delimiters. Elef requires a
// closer, so an unfinished comment cannot hide the rest of a Work.
import { GFM, parser, type MarkdownConfig } from "@lezer/markdown"
import { mathSourceAt } from "./math_source.js"

interface CommentRange {
  start: number
  end: number
}

const commentOpen = "<!--"
const commentClose = "-->"

function commentParser(source: string): MarkdownConfig {
  const lastClose = source.lastIndexOf(commentClose)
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
      parse(cx, line) {
        const opener = line.text.slice(line.pos).trimEnd()
        if (opener !== "$$" && opener !== "\\[") return false
        const closer = opener === "$$" ? "$$" : "\\]"
        const start = cx.lineStart + line.pos
        const remaining = source.slice(cx.lineStart + line.text.length)
        const close = new RegExp(`\n[ \t]*${closer === "$$" ? "\\$\\$" : "\\\\\\]"}[ \t]*(?=\r?\n|$)`).exec(remaining)
        if (!close) return false
        const end = cx.lineStart + line.text.length + close.index + close[0].length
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

export function markdownCommentRanges(source: string): CommentRange[] {
  if (!source.includes(commentOpen) || !source.includes(commentClose)) return []
  // Lezer treats LF as the line break. Normalize lone CR without shifting offsets.
  const normalized = source.replace(/\r(?!\n)/g, "\n")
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

export function projectMarkdownComments(source: string): {
  text: string
  originalOffset(offset: number, afterComment?: boolean): number
} {
  const comments = markdownCommentRanges(source)
  if (!comments.length) return { text: source, originalOffset: offset => offset }
  const parts: string[] = []
  const cuts: Array<{ offset: number; removed: number }> = []
  let previousEnd = 0
  let removed = 0
  for (const { start, end } of comments) {
    parts.push(source.slice(previousEnd, start))
    let cutEnd = end
    // Whitespace after a leading comment is a separator, and can otherwise
    // turn the visible suffix into an indented code block.
    let before = start - 1
    while (source[before] === " " || source[before] === "\t") before -= 1
    if (before < 0 || source[before] === "\r" || source[before] === "\n") {
      while (source[cutEnd] === " " || source[cutEnd] === "\t") cutEnd += 1
    }
    cuts.push({ offset: start - removed, removed: removed + cutEnd - start })
    removed += cutEnd - start
    previousEnd = cutEnd
  }
  parts.push(source.slice(previousEnd))
  return {
    text: parts.join(""),
    originalOffset(offset, afterComment = false) {
      let left = 0
      let right = cuts.length
      while (left < right) {
        const middle = (left + right) >>> 1
        const cut = cuts[middle]!
        if (cut.offset < offset || (afterComment && cut.offset === offset)) left = middle + 1
        else right = middle
      }
      return offset + (cuts[left - 1]?.removed ?? 0)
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
export function removeSourceKeepingComments(source: string, start: number, end: number): string {
  const comments = markdownCommentRanges(source).filter(comment => comment.start < end && start < comment.end)
  if (comments.some(comment => comment.start < start || end < comment.end)) return source
  const lineEnding = source.match(/\r\n|\r|\n/)?.[0] ?? "\n"
  const retained = comments.map(comment => source.slice(comment.start, comment.end) + lineEnding).join("")
  return source.slice(0, start) + retained + source.slice(end)
}
