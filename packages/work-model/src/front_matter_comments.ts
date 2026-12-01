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
  closingDelimiterStart: number | null
}

export function startsWithFrontMatter(source: string): boolean {
  const firstBreak = source.search(/[\r\n]/)
  const firstLine = firstBreak < 0 ? source : source.slice(0, firstBreak)
  return firstLine.replace(/^\uFEFF/, "").trimEnd() === "---"
}

function metadataColonSeparator(line: string, index: number, inFlow: boolean, hasMappingKeyPrefix: boolean): boolean {
  const next = line[index + 1] ?? ""
  return !next || /\s/.test(next) ||
    (line.startsWith(commentOpen, index + 1) && hasMappingKeyPrefix) ||
    (inFlow && /[\[\]{},:'"]/.test(next))
}

function metadataBlockScalarIndent(line: string, index: number): number | null | false {
  const suffix = line.slice(index + 1).replace(/\r$/, "")
  const match = /^(?:(?:([+-])?([1-9])([+-])?)|([+-]))?(?:[ \t]+(?:#.*)?)?$/.exec(suffix)
  if (!match) return false
  return match[2] ? Number(match[2]) : null
}

interface MetadataMappingIndent {
  leadingWhitespace: number
  keyColumn: number
}

function metadataMappingIndent(line: string): MetadataMappingIndent {
  const leadingWhitespace = /^[ \t]*/.exec(line)?.[0].length ?? 0
  let cursor = leadingWhitespace
  while ((line[cursor] === "-" || line[cursor] === "?") && (!line[cursor + 1] || /\s/.test(line[cursor + 1] ?? ""))) {
    cursor += 1
    while (/\s/.test(line[cursor] ?? "")) cursor += 1
  }
  return { leadingWhitespace, keyColumn: cursor }
}

function metadataMappingKeyIndent(indent: MetadataMappingIndent, index: number): number {
  return indent.keyColumn <= index ? indent.keyColumn : indent.leadingWhitespace
}

function metadataBlockMappingKeyPrefix(line: string, maskedRanges: readonly { start: number; end: number }[]): (index: number) => boolean {
  let cursor = 0
  let rangeIndex = 0
  let state: "leading" | "key" | "trailing" | "invalid" = "leading"
  let hasKey = false
  let hasIndicator = false
  const advanceCharacter = (character: string, next: string): void => {
    if (state === "invalid") return
    if (state === "leading") {
      if (/[ \t]/.test(character)) return
      if ((character === "-" || character === "?") && /[ \t]/.test(next)) {
        hasIndicator = true
        return
      }
      if (/[A-Za-z_]/.test(character) || (character === "-" && hasIndicator && !/[ \t]/.test(next))) {
        state = "key"
        hasKey = true
        return
      }
      state = "invalid"
      return
    }
    if (state === "key" && /[A-Za-z0-9_-]/.test(character)) return
    if (state === "key" && /['"]/.test(character)) return
    if (/[ \t]/.test(character)) {
      state = "trailing"
      return
    }
    state = "invalid"
  }
  return (index: number): boolean => {
    while (cursor < index) {
      const range = maskedRanges[rangeIndex]
      if (range && cursor >= range.start && cursor < range.end) {
        advanceCharacter(" ", " ")
        cursor += 1
        if (cursor >= range.end) rangeIndex += 1
        continue
      }
      const character = line[cursor] ?? ""
      const next = line[cursor + 1] ?? ""
      advanceCharacter(character, next)
      cursor += 1
    }
    return hasKey && (state === "key" || state === "trailing")
  }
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

interface MetadataFlowRange {
  start: number
  end: number
}

function metadataCommentClosers(source: string): Map<number, number> {
  const openers: number[] = []
  const closers: number[] = []
  for (let index = source.indexOf(commentOpen); index >= 0; index = source.indexOf(commentOpen, index + commentOpen.length)) {
    openers.push(index)
  }
  for (let index = source.indexOf(commentClose); index >= 0; index = source.indexOf(commentClose, index + commentClose.length)) {
    closers.push(index)
  }

  const result = new Map<number, number>()
  let closerIndex = 0
  for (const opener of openers) {
    while (closers[closerIndex] !== undefined && closers[closerIndex]! < opener + commentOpen.length) closerIndex += 1
    result.set(opener, closers[closerIndex] ?? -1)
  }
  return result
}

function metadataFlowRanges(source: string, commentClosers: ReadonlyMap<number, number>): Map<number, MetadataFlowRange> {
  const ranges = new Map<number, MetadataFlowRange>()
  const stack: Array<{ start: number; closer: string }> = []
  let quote: "'" | '"' | null = null
  let lineStart = 0
  let lastNonWhitespace = -1
  let tokenStart = 0
  let quoteBoundaryAfterComment = false
  let index = 0
  const advanceTo = (end: number): void => {
    while (index < end) {
      const character = source[index] ?? ""
      if (character === "\n") {
        lineStart = index + 1
        lastNonWhitespace = -1
        tokenStart = lineStart
        quoteBoundaryAfterComment = false
      } else if (character !== " " && character !== "\t") {
        if (index === lineStart || /[ \t]/.test(source[index - 1] ?? "")) tokenStart = index
        lastNonWhitespace = index
        quoteBoundaryAfterComment = false
      }
      index += 1
    }
  }
  const startsQuotedToken = (): boolean => {
    if (quoteBoundaryAfterComment || lastNonWhitespace < lineStart) return true
    const previous = source[lastNonWhitespace] ?? ""
    if (previous === "-" || previous === "?") return tokenStart === lastNonWhitespace
    if (":,[{".includes(previous)) return true
    const tokenStartCharacter = source[tokenStart] ?? ""
    return tokenStartCharacter === "&" || tokenStartCharacter === "!"
  }

  while (index < source.length) {
    const character = source[index] ?? ""
    if (quote === '"') {
      if (character === "\\") advanceTo(index + 2)
      else {
        if (character === '"') quote = null
        advanceTo(index + 1)
      }
      continue
    }
    if (quote === "'") {
      if (character === "'" && source[index + 1] === "'") advanceTo(index + 2)
      else {
        if (character === "'") quote = null
        advanceTo(index + 1)
      }
      continue
    }
    if (source.startsWith(commentOpen, index)) {
      const close = commentClosers.get(index) ?? -1
      if (close >= 0) {
        advanceTo(close + commentClose.length)
        quoteBoundaryAfterComment = true
        continue
      }
    }
    if ((character === '"' || character === "'") && startsQuotedToken()) {
      quote = character
      advanceTo(index + 1)
      continue
    }
    if (character === "#" && (index === 0 || /[\s]/.test(source[index - 1] ?? ""))) {
      const newline = source.indexOf("\n", index)
      advanceTo(newline < 0 ? source.length : newline + 1)
      continue
    }
    if (character === "[" || character === "{") {
      stack.push({ start: index, closer: character === "[" ? "]" : "}" })
      advanceTo(index + 1)
      continue
    }
    const opening = stack.at(-1)
    if (opening && character === opening.closer) {
      stack.pop()
      ranges.set(opening.start, { start: opening.start, end: index + 1 })
    }
    advanceTo(index + 1)
  }
  return ranges
}

function flowCommentStartsAnotherNode(source: string, commentStart: number, flowEnd: number, commentClosers: ReadonlyMap<number, number>): boolean {
  const commentEnd = commentClosers.get(commentStart) ?? -1
  if (commentEnd < 0) return false
  let cursor = commentEnd + commentClose.length
  while (cursor < flowEnd - 1 && /\s/.test(source[cursor] ?? "")) cursor += 1
  const next = source[cursor] ?? ""
  if (next === "'" || next === '"') return true
  while (cursor < flowEnd - 1 && !/[\s,:\]}]/.test(source[cursor] ?? "")) cursor += 1
  while (cursor < flowEnd - 1 && /\s/.test(source[cursor] ?? "")) cursor += 1
  return source[cursor] === ":" && metadataColonSeparator(source, cursor, true, true)
}

function maskFrontMatterLine(line: string, ranges: readonly { start: number; end: number }[]): string {
  if (!ranges.length) return line
  const parts: string[] = []
  let cursor = 0
  for (const range of ranges) {
    parts.push(line.slice(cursor, range.start), " ".repeat(range.end - range.start))
    cursor = range.end
  }
  parts.push(line.slice(cursor))
  return parts.join("")
}

function isCommentPrefixedDelimiter(line: string, ranges: readonly { start: number; end: number }[]): boolean {
  if (!ranges.length || ranges[0]?.start !== 0) return false
  let cursor = 0
  for (let index = 0; index < ranges.length; index += 1) {
    const range = ranges[index]
    if (!range) return false
    if (range.start !== cursor) return false
    cursor = range.end
    const nextComment = ranges[index + 1]
    if (nextComment) {
      const gap = line.slice(cursor, nextComment.start)
      if (gap !== "" && gap !== " ") return false
      cursor = nextComment.start
    } else {
      if (line[cursor] === " ") cursor += 1
    }
  }
  return line.slice(cursor).replace(/[\t\s]+$/, "") === "---"
}

function scanFrontMatterComments(source: string): FrontMatterCommentScan {
  if (!startsWithFrontMatter(source)) return { comments: [], protectedOpeners: [], closed: false, closingDelimiterStart: null }

  // Lezer consumes LF line endings. Replacing lone CR with LF preserves all
  // UTF-16 offsets while giving this metadata scan the same line boundaries.
  const normalized = source.replace(/\r(?!\n)/g, "\n")
  const commentClosers = metadataCommentClosers(normalized)
  const flowRangesByStart = metadataFlowRanges(normalized, commentClosers)
  const comments: FrontMatterCommentRange[] = []
  const protectedOpeners: number[] = []
  let insideComment = false
  let commentStart = -1
  let lastCommentEnd = -1
  let closingDelimiterCommentStart: number | null = null
  let quote: "'" | '"' | null = null
  let scalarExpected = true
  let plainScalarIndent: number | null = null
  let plainScalarParentIndent: number | null = null
  let blockScalarBaseIndent: number | null = null
  let blockScalarParentIndent: number | null = null
  let blockScalarContentIndent: number | null = null
  const flowClosers: string[] = []
  const flowRangeEnds: Array<number | null> = []
  let closed = false
  let closingDelimiterStart: number | null = null
  let start = normalized.indexOf("\n") + 1

  while (start > 0 && start < normalized.length) {
    const newline = normalized.indexOf("\n", start)
    const end = newline < 0 ? normalized.length : newline
    const line = normalized.slice(start, end)
    const maskedRanges: Array<{ start: number; end: number }> = []
    const hasBlockMappingKeyPrefix = metadataBlockMappingKeyPrefix(line, maskedRanges)
    const lineIndent = /^[ \t]*/.exec(line)?.[0].length ?? 0
    const mappingIndent = metadataMappingIndent(line)
    const startsPlainScalarOnContinuationLine: boolean = !insideComment && scalarExpected && plainScalarIndent === null &&
      flowClosers.length === 0 && plainScalarParentIndent !== null &&
      lineIndent > plainScalarParentIndent && lineIndent >= (blockScalarBaseIndent ?? 0)
    const blockScalarContentLine: boolean = !insideComment && blockScalarParentIndent !== null && (
      !line.trim() ||
      (blockScalarContentIndent === null
        ? lineIndent > blockScalarParentIndent
        : lineIndent >= blockScalarContentIndent)
    )
    const continuesPlainScalar: boolean = !insideComment && quote === null && plainScalarIndent !== null &&
      (flowClosers.length > 0
        ? !scalarExpected
        : (!line.trim() || lineIndent > plainScalarIndent))
    const closingDelimiterLine: boolean = /^---(?:\s|$)/.test(line)
    const commentOnlyLine: boolean = quote === null && metadataCommentOnlyLine(line, insideComment) &&
      !blockScalarContentLine && !continuesPlainScalar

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
      const preservesScalarAcrossComment: boolean = commentOnlyLine && plainScalarIndent !== null
      scalarExpected = !continuesPlainScalar && !preservesScalarAcrossComment
      if (!continuesPlainScalar && !preservesScalarAcrossComment) plainScalarIndent = null
    }

    let linePrefixOnlyIndicators = true
    let protectCommentDelimitersInPlainScalar = continuesPlainScalar
    let mappingColonCommentAt = -1
    for (let index = 0; index < line.length;) {
      if (insideComment) {
        const close = line.indexOf(commentClose, index)
        const maskEnd = close < 0 ? line.length : close + commentClose.length
        maskedRanges.push({ start: index, end: maskEnd })
        index = maskEnd
        if (close < 0) break
        const closedCommentStart = commentStart
        lastCommentEnd = start + close + commentClose.length
        comments.push({ start: closedCommentStart, end: lastCommentEnd })
        insideComment = false
        commentStart = -1
        if (closingDelimiterCommentStart === closedCommentStart) {
          closed = true
          break
        }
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
        const withinPlainScalar = !commentOnlyLine && !closingDelimiterLine &&
          !scalarExpected && plainScalarIndent !== null && (flowClosers.length === 0 || flowRangeEnds.at(-1) !== null)
        const flowEnd = flowRangeEnds.at(-1)
        const startsFlowScalar = flowEnd !== null && flowEnd !== undefined && scalarExpected
        const literalFlowScalar = startsFlowScalar && !commentOnlyLine &&
          !flowCommentStartsAnotherNode(normalized, absoluteStart, flowEnd, commentClosers)
        if (protectCommentDelimitersInPlainScalar || withinPlainScalar || literalFlowScalar) {
          protectedOpeners.push(absoluteStart)
          index += commentOpen.length
          continue
        }
        const followsComment = absoluteStart === lastCommentEnd
        const followsMappingColon = mappingColonCommentAt === index
        const followsFlowValueBoundary = flowClosers.length > 0 && scalarExpected &&
          (line[index - 1] === "," || line[index - 1] === "[" || line[index - 1] === "{")
        if (index > 0 && !/\s/.test(line[index - 1] ?? "") && !followsComment &&
            !followsMappingColon && !followsFlowValueBoundary) {
          protectedOpeners.push(absoluteStart)
          index += commentOpen.length
          continue
        }
        const pairedClose = commentClosers.get(absoluteStart) ?? -1
        if (pairedClose >= 0) {
          const close = line.indexOf(commentClose, index + commentOpen.length)
          const maskEnd = close < 0 ? line.length : close + commentClose.length
          maskedRanges.push({ start: index, end: maskEnd })
          if (close < 0) {
            insideComment = true
            commentStart = absoluteStart
          } else {
            lastCommentEnd = start + close + commentClose.length
            comments.push({ start: absoluteStart, end: lastCommentEnd })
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
        flowRangeEnds.pop()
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
        if (linePrefixOnlyIndicators && (character === "-" || character === "?") &&
            (index + 1 === line.length || /\s/.test(line[index + 1] ?? ""))) {
          blockScalarBaseIndent = character === "-" ? index : lineIndent
          index += 1
          continue
        }
        if (linePrefixOnlyIndicators && (character === "-" || character === "?") &&
            (line[index + 1] === "'" || line[index + 1] === '"')) {
          protectCommentDelimitersInPlainScalar = true
        }
        if (flowClosers.length > 0 && character === "?" &&
            (index + 1 === line.length || /\s/.test(line[index + 1] ?? ""))) {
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
          flowRangeEnds.push(flowRangesByStart.get(start + index)?.end ?? null)
          plainScalarIndent = null
          linePrefixOnlyIndicators = false
          index += 1
          continue
        }
        scalarExpected = false
        plainScalarIndent = startsPlainScalarOnContinuationLine ? lineIndent - 1 : lineIndent
        if (flowClosers.length === 0) plainScalarParentIndent = null
        linePrefixOnlyIndicators = false
      } else if (flowClosers.length > 0 && character === ",") {
        scalarExpected = true
        linePrefixOnlyIndicators = false
        index += 1
        continue
      } else if (character === ":" && metadataColonSeparator(
        line,
        index,
        flowClosers.length > 0 || scalarExpected ||
          (/^[\[\]{},:'"]$/.test(line[index + 1] ?? "") && hasBlockMappingKeyPrefix(index)),
        hasBlockMappingKeyPrefix(index)
      )) {
        mappingColonCommentAt = line.startsWith(commentOpen, index + 1) && hasBlockMappingKeyPrefix(index)
          ? index + 1
          : -1
        scalarExpected = true
        protectCommentDelimitersInPlainScalar = false
        if (flowClosers.length === 0) {
          blockScalarBaseIndent = metadataMappingKeyIndent(mappingIndent, index)
          plainScalarParentIndent = mappingIndent.leadingWhitespace
        }
        plainScalarIndent = null
        linePrefixOnlyIndicators = false
        index += 1
        continue
      } else {
        linePrefixOnlyIndicators = false
      }
      index += 1
    }

    if (closed) break
    const visibleLine = maskFrontMatterLine(line, maskedRanges)
    const commentPrefixedDelimiter = isCommentPrefixedDelimiter(line, maskedRanges)
    if (visibleLine.replace(/[\t\s]+$/, "") === "---" || commentPrefixedDelimiter) {
      if (!insideComment) {
        closed = true
        closingDelimiterStart = start
        break
      }
      if (commentStart >= start + 3) {
        closingDelimiterCommentStart = commentStart
        closingDelimiterStart = start
      }
    }
    start = newline + 1
  }

  return { comments, protectedOpeners, closed, closingDelimiterStart: closed ? closingDelimiterStart : null }
}

export function projectFrontMatterComments(source: string): {
  text: string
  comments: FrontMatterCommentRange[]
  closingDelimiterStart: number | null
} {
  const scan = scanFrontMatterComments(source)
  if (!scan.closed || scan.comments.length === 0) {
    return { text: source, comments: [], closingDelimiterStart: scan.closingDelimiterStart }
  }

  const parts: string[] = []
  let cursor = 0
  for (const comment of scan.comments) {
    parts.push(source.slice(cursor, comment.start))
    parts.push(source.slice(comment.start, comment.end).replace(/[^\r\n]/g, " "))
    cursor = comment.end
  }
  parts.push(source.slice(cursor))
  return { text: parts.join(""), comments: scan.comments, closingDelimiterStart: scan.closingDelimiterStart }
}

export function protectedFrontMatterCommentOpeners(source: string): number[] {
  const scan = scanFrontMatterComments(source)
  return scan.closed ? scan.protectedOpeners : []
}
