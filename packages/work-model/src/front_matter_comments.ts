const commentOpen = "<!--"
const commentClose = "-->"

export interface FrontMatterCommentRange {
  start: number
  end: number
}

interface FrontMatterCommentScan {
  comments: FrontMatterCommentRange[]
  protectedOpeners: number[]
  closed: boolean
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

function scanFrontMatterComments(source: string): FrontMatterCommentScan {
  if (!startsWithFrontMatter(source)) return { comments: [], protectedOpeners: [], closed: false }

  // Lezer consumes LF line endings. Replacing lone CR with LF preserves all
  // UTF-16 offsets while giving this metadata scan the same line boundaries.
  const normalized = source.replace(/\r(?!\n)/g, "\n")
  const lastClose = normalized.lastIndexOf(commentClose)
  const comments: FrontMatterCommentRange[] = []
  const protectedOpeners: number[] = []
  let insideComment = false
  let commentStart = -1
  let quote: "'" | '"' | null = null
  let scalarExpected = true
  let plainScalarIndent: number | null = null
  let blockScalarBaseIndent: number | null = null
  let blockScalarParentIndent: number | null = null
  let blockScalarContentIndent: number | null = null
  const flowClosers: string[] = []
  let closed = false
  let start = normalized.indexOf("\n") + 1

  while (start > 0 && start < normalized.length) {
    const newline = normalized.indexOf("\n", start)
    const end = newline < 0 ? normalized.length : newline
    const line = normalized.slice(start, end)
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
        comments.push({ start: commentStart, end: start + close + commentClose.length })
        insideComment = false
        commentStart = -1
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
        const absoluteStart = start + index
        const pairedClose = normalized.indexOf(commentClose, absoluteStart + commentOpen.length)
        if (pairedClose >= 0 && pairedClose <= lastClose) {
          const close = line.indexOf(commentClose, index + commentOpen.length)
          const maskEnd = close < 0 ? line.length : close + commentClose.length
          for (let masked = index; masked < maskEnd; masked += 1) visible[masked] = " "
          if (close < 0) {
            insideComment = true
            commentStart = absoluteStart
          } else {
            comments.push({ start: absoluteStart, end: start + close + commentClose.length })
          }
          index = maskEnd
          continue
        }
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

  return { comments, protectedOpeners, closed }
}

export function projectFrontMatterComments(source: string): {
  text: string
  comments: FrontMatterCommentRange[]
} {
  const scan = scanFrontMatterComments(source)
  if (!scan.closed || scan.comments.length === 0) return { text: source, comments: [] }

  const parts: string[] = []
  let cursor = 0
  for (const comment of scan.comments) {
    parts.push(source.slice(cursor, comment.start))
    for (let offset = comment.start; offset < comment.end; offset += 1) {
      const character = source[offset] ?? ""
      parts.push(character === "\r" || character === "\n" ? character : " ")
    }
    cursor = comment.end
  }
  parts.push(source.slice(cursor))
  return { text: parts.join(""), comments: scan.comments }
}

export function protectedFrontMatterCommentOpeners(source: string): number[] {
  const scan = scanFrontMatterComments(source)
  return scan.closed ? scan.protectedOpeners : []
}
