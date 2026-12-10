import { omitMarkdownComments, projectMarkdownComments } from "./markdown_comments.js"
import { initialFrontMatter } from "./style_vocab.js"

// First-h1 extraction shared by every host. This lives outside the document
// link/graph slices on purpose: the desktop Stable profile excludes those
// modules from its bundle (OQ-A4), but host code such as the Tauri title
// sync still needs the heading. Pure string parsing, no link machinery.
import { buildEditorStructure } from "@elef/work-model/document-map"
import type { EditorStructure } from "@elef/work-model/document-map"

interface CodeFence {
  character: string;
  length: number;
}

export function extractFirstMarkdownHeading(source: string = ""): string | null {
  if (typeof source !== "string") return null
  const frontMatter = initialFrontMatter(source)
  const projection = frontMatter ? projectMarkdownComments(source) : null
  const visibleSource = projection?.text ?? omitMarkdownComments(source)
  const bodyStart = frontMatter && projection ? projection.projectedOffset(frontMatter.bodyStart) : 0
  const lines = visibleSource.slice(bodyStart).split(/\r\n?|\n/)

  let fence: CodeFence | null = null
  for (const line of lines) {
    let marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
    if (marker?.[1]?.startsWith("`") && (marker[2] ?? "").includes("`")) marker = null
    if (marker) {
      const run = marker[1] ?? ""
      const rest = marker[2] ?? ""
      if (!fence) fence = { character: run[0] ?? "", length: run.length }
      else if (run[0] === fence.character && run.length >= fence.length && !rest.trim()) fence = null
      continue
    }
    if (fence) continue

    const heading = line.match(/^\s{0,3}#(?!#)(?:[ \t]+(.*?))?[ \t]*$/)
    const title = heading?.[1]?.replace(/(?:^|[ \t]+)#+[ \t]*$/, "").trim()
    if (title) return title
  }
  return null
}

export function extractMarkdownSearchHeadings(source: string, _mode: "document" | "presentation"): string {
  return extractMarkdownSearchProjection(source, _mode).headingText
}

export interface CompactSearchHeadingProjection {
  headingText: string;
  headingCheckpoints: SearchHeadingOffsetCheckpoint[];
  sourceRemovedRanges: Array<{ from: number; to: number }>;
  commentProjectionComplete: boolean;
}

export interface SearchHeadingOffsetCheckpoint {
  headingTextOffset: number;
  sourceOffset: number;
}

/**
 * Compact heading text plus sparse shared UTF-8 source checkpoints for local
 * excerpt mapping. Dense documents retain one checkpoint per 16 KiB, not one
 * object per heading.
 */
export function extractMarkdownSearchProjection(
  source: string,
  _mode: "document" | "presentation"
): CompactSearchHeadingProjection {
  const projection = searchCommentProjection(source)
  if (!projection.complete) {
    return {
      headingText: "",
      headingCheckpoints: [],
      sourceRemovedRanges: [],
      commentProjectionComplete: false
    }
  }
  const headingCheckpoints: SearchHeadingOffsetCheckpoint[] = []
  const headingText = compactSearchHeadingProjection(source, headingCheckpoints, projection.ranges)
  return {
    headingText,
    headingCheckpoints,
    sourceRemovedRanges: projection.removedRanges,
    commentProjectionComplete: true
  }
}

function compactSearchHeadingProjection(
  source: string,
  headingCheckpoints: SearchHeadingOffsetCheckpoint[] | null,
  commentRanges: readonly { readonly from: number; readonly to: number }[] = []
): string {
  if (typeof source !== "string") return ""
  const chunks: string[] = []
  let chunk = ""
  let hasHeading = false
  let headingTextByteOffset = 0
  let nextSourceCheckpoint = 16 * 1024
  forEachMarkdownSearchHeading(source, (line, sourceStartByte, sourceStartUtf16, sourceEndUtf16) => {
    if (headingCheckpoints) {
      if (hasHeading) headingTextByteOffset += 1
      if (!hasHeading) {
        headingCheckpoints.push({ headingTextOffset: headingTextByteOffset, sourceOffset: sourceStartByte })
        nextSourceCheckpoint = (Math.floor(sourceStartByte / (16 * 1024)) + 1) * (16 * 1024)
      }
      let localProjectedByteOffset = 0
      let localSourceByteOffset = sourceStartByte
      let sourceOffset = sourceStartUtf16
      let commentIndex = 0
      while (sourceOffset < sourceEndUtf16) {
        while (commentIndex < commentRanges.length && commentRanges[commentIndex]!.to <= sourceOffset) {
          commentIndex += 1
        }
        if (localSourceByteOffset >= nextSourceCheckpoint) {
          headingCheckpoints.push({
            headingTextOffset: headingTextByteOffset + localProjectedByteOffset,
            sourceOffset: localSourceByteOffset
          })
          nextSourceCheckpoint =
            (Math.floor(localSourceByteOffset / (16 * 1024)) + 1) * (16 * 1024)
        }
        const codePoint = source.codePointAt(sourceOffset) ?? 0
        const utf16Length = codePoint > 0xffff ? 2 : 1
        const sourceByteLength = utf8CodePointByteLength(codePoint)
        const comment = commentRanges[commentIndex]
        const isComment = Boolean(comment && comment.from <= sourceOffset && sourceOffset < comment.to)
        localProjectedByteOffset += isComment ? utf16Length : sourceByteLength
        localSourceByteOffset += sourceByteLength
        sourceOffset += utf16Length
      }
      headingTextByteOffset += localProjectedByteOffset
    }
    const addition = `${hasHeading ? "\n" : ""}${line}`
    if (chunk.length > 0 && chunk.length + addition.length > 64 * 1024) {
      chunks.push(chunk)
      chunk = ""
    }
    chunk += addition
    hasHeading = true
  }, commentRanges)
  if (chunk) chunks.push(chunk)
  return chunks.join("")
}

export function searchHeadingsFromStructure(structure: EditorStructure): string {
  return searchHeadingLinesFromStructure(structure).map((heading) => heading.markdown).join("\n")
}

export interface SearchHeadingLine {
  markdown: string;
  sourceStartByte: number;
}

/**
 * Search headings use one shared source scan so desktop and web retain the
 * same whitespace, front matter, and fence semantics. Offsets are UTF-8 bytes
 * because the desktop index reads source excerpts directly from Markdown.
 */
export function searchHeadingLinesFromSource(
  source: string,
  _structure: EditorStructure
): SearchHeadingLine[] {
  if (typeof source !== "string") return []
  const projection = searchCommentProjection(source)
  return projection.complete ? markdownSearchHeadingLines(source, projection.ranges) : []
}

export function extractMarkdownSearchHeadingLines(
  source: string,
  _mode: "document" | "presentation"
): SearchHeadingLine[] {
  if (typeof source !== "string") return []
  const projection = searchCommentProjection(source)
  return projection.complete ? markdownSearchHeadingLines(source, projection.ranges) : []
}

/**
 * Shared search projection. It retains the historical search whitespace
 * rule (`\s{0,3}` before ATX markers) while excluding fenced code and YAML
 * front matter. Offsets point to the original UTF-8 bytes for desktop slices.
 */
function markdownSearchHeadingLines(
  source: string,
  commentRanges: readonly { readonly from: number; readonly to: number }[] = []
): SearchHeadingLine[] {
  const headings: SearchHeadingLine[] = []
  forEachMarkdownSearchHeading(source, (markdown, sourceStartByte) => {
    headings.push({ markdown, sourceStartByte })
  }, commentRanges)
  return headings
}

/** Visit heading lines without retaining one object per heading. */
function forEachMarkdownSearchHeading(
  source: string,
  visit: (markdown: string, sourceStartByte: number, sourceStartUtf16: number, sourceEndUtf16: number) => void,
  commentRanges: readonly { readonly from: number; readonly to: number }[] = []
): void {
  const firstBodyLine = frontMatterBodyLine(source)
  let lineNumber = 0
  let utf16Offset = 0
  let byteOffset = 0
  let fence: CodeFence | null = null

  while (utf16Offset <= source.length) {
    const { end: lineEnd, length: newlineLength } = lineEnding(source, utf16Offset)
    const { markdown: line, sourceByteLength } = markdownSearchLineWithoutComments(
      source,
      utf16Offset,
      lineEnd,
      commentRanges
    )

    if (lineNumber >= firstBodyLine) {
      const marker = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/)
      if (marker) {
        const run = marker[1] ?? ""
        const rest = marker[2] ?? ""
        if (!fence) fence = { character: run[0] ?? "", length: run.length }
        else if (run[0] === fence.character && run.length >= fence.length && !rest.trim()) fence = null
      } else if (!fence && /^\s{0,3}#{1,6}\s+/.test(line)) {
        visit(line, byteOffset, utf16Offset, lineEnd)
      }
    }

    byteOffset += sourceByteLength + newlineLength
    utf16Offset = lineEnd + newlineLength
    lineNumber += 1
    if (!newlineLength) break
  }
}

const MAX_SEARCH_COMMENT_PROJECTION_BYTES = 50 * 1024 * 1024
const MAX_SEARCH_COMMENT_RANGES = 100_000

function searchCommentProjection(source: string): {
  complete: boolean;
  ranges: Array<{ from: number; to: number }>;
  removedRanges: Array<{ from: number; to: number }>;
} {
  if (!source.includes("<!--")) return { complete: true, ranges: [], removedRanges: [] }
  let markerCount = 0
  for (let marker = source.indexOf("<!--"); marker >= 0; marker = source.indexOf("<!--", marker + 4)) {
    markerCount += 1
    if (markerCount > MAX_SEARCH_COMMENT_RANGES) {
      return { complete: false, ranges: [], removedRanges: [] }
    }
  }
  let bytes = 0
  for (const character of source) {
    const codePoint = character.codePointAt(0) ?? 0
    bytes += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4
    if (bytes > MAX_SEARCH_COMMENT_PROJECTION_BYTES) {
      return { complete: false, ranges: [], removedRanges: [] }
    }
  }
  try {
    const projection = projectMarkdownComments(source)
    if (
      projection.sourceCommentRanges.length > MAX_SEARCH_COMMENT_RANGES ||
      projection.removedRanges.length > MAX_SEARCH_COMMENT_RANGES
    ) {
      return { complete: false, ranges: [], removedRanges: [] }
    }
    return {
      complete: true,
      ranges: projection.sourceCommentRanges,
      removedRanges: sourceCharacterRanges(source, projection.removedRanges)
    }
  } catch (_error) {
    return { complete: false, ranges: [], removedRanges: [] }
  }
}

function sourceCharacterRanges(
  source: string,
  ranges: readonly { readonly from: number; readonly to: number }[]
): Array<{ from: number; to: number }> {
  let sourceOffset = 0
  let characterOffset = 0
  const mapped: Array<{ from: number; to: number }> = []
  const advance = (target: number): void => {
    while (sourceOffset < target) {
      const codePoint = source.codePointAt(sourceOffset)
      sourceOffset += codePoint !== undefined && codePoint > 0xffff ? 2 : 1
      characterOffset += 1
    }
  }
  for (const range of ranges) {
    advance(range.from)
    const from = characterOffset
    advance(range.to)
    mapped.push({ from, to: characterOffset })
  }
  return mapped
}

function markdownSearchLineWithoutComments(
  source: string,
  from: number,
  to: number,
  ranges: readonly { readonly from: number; readonly to: number }[]
): { markdown: string; sourceByteLength: number } {
  let left = 0
  let right = ranges.length
  while (left < right) {
    const middle = (left + right) >>> 1
    if (ranges[middle]!.to <= from) left = middle + 1
    else right = middle
  }
  let rangeIndex = left
  const line = source.slice(from, to)
  const sourceByteLength = utf8ByteLength(line)
  if (rangeIndex >= ranges.length || ranges[rangeIndex]!.from >= to) {
    return { markdown: line, sourceByteLength }
  }
  let cursor = from
  const parts: string[] = []
  while (rangeIndex < ranges.length) {
    const range = ranges[rangeIndex]!
    if (range.from >= to) break
    const hiddenFrom = Math.max(cursor, range.from)
    const hiddenTo = Math.min(to, range.to)
    if (hiddenFrom > cursor) parts.push(source.slice(cursor, hiddenFrom))
    if (hiddenTo > hiddenFrom) {
      parts.push(source.slice(hiddenFrom, hiddenTo).replace(/[^\r\n]/g, " "))
      cursor = hiddenTo
    }
    rangeIndex += 1
  }
  if (cursor < to) parts.push(source.slice(cursor, to))
  return {
    markdown: parts.length === 0 ? line : parts.join(""),
    sourceByteLength
  }
}

function frontMatterBodyLine(source: string): number {
  const first = lineEnding(source, 0)
  const firstLine = source.slice(0, first.end).replace(/^\uFEFF/, "")
  if (firstLine.trimEnd() !== "---" || !first.length) return 0

  let lineNumber = 1
  let offset = first.end + first.length
  let hasFields = false
  while (offset <= source.length) {
    const { end: lineEnd, length: newlineLength } = lineEnding(source, offset)
    const line = source.slice(offset, lineEnd)
    if (line.trimEnd() === "---") return hasFields ? lineNumber + 1 : 0
    if (/^[A-Za-z_][\w-]*\s*:/.test(line)) hasFields = true
    if (!newlineLength) break
    offset = lineEnd + newlineLength
    lineNumber += 1
  }
  return 0
}

function lineEnding(source: string, start: number): { end: number; length: number } {
  // Walk forward from the previous line boundary. Searching for both newline
  // characters with indexOf on every line rescans the remaining suffix for
  // LF-only Markdown and turns dense documents into O(lines × bytes) work.
  let end = start
  while (end < source.length) {
    const character = source.charCodeAt(end)
    if (character === 10 || character === 13) break
    end += 1
  }
  if (end === source.length) return { end, length: 0 }
  return {
    end,
    length: source.charCodeAt(end) === 13 && source.charCodeAt(end + 1) === 10 ? 2 : 1
  }
}

function utf8ByteLength(value: string): number {
  let bytes = 0
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0
    bytes += utf8CodePointByteLength(codePoint)
  }
  return bytes
}

function utf8CodePointByteLength(codePoint: number): number {
  return codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4
}

function searchHeadingLinesFromStructure(
  structure: EditorStructure
): Array<{ markdown: string; sourceStartUtf16: number; sourceStartByte?: number }> {
  return structure.slides
    .flatMap((slide) => slide.map.blocks)
    .filter((block) => block.kind === "heading" && block.range.end > block.range.start)
    .map((block) => ({ markdown: block.markdown, sourceStartUtf16: block.range.start }))
}
