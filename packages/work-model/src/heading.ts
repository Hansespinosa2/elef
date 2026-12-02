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
  const lines = source.split(/\r\n?|\n/)
  let firstBodyLine = 0

  if (lines[0]?.replace(/^\uFEFF/, "").trimEnd() === "---") {
    const closingLine = lines.findIndex((line, index) => index > 0 && line.trimEnd() === "---")
    if (closingLine > 0 && lines.slice(1, closingLine).some(line => /^[A-Za-z_][\w-]*\s*:/.test(line))) {
      firstBodyLine = closingLine + 1
    }
  }

  let fence: CodeFence | null = null
  for (const line of lines.slice(firstBodyLine)) {
    const marker = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/)
    if (marker) {
      const run = marker[1] ?? ""
      const rest = marker[2] ?? ""
      if (!fence) fence = { character: run[0] ?? "", length: run.length }
      else if (run[0] === fence.character && run.length >= fence.length && !rest.trim()) fence = null
      continue
    }
    if (fence) continue

    const heading = line.match(/^\s{0,3}#(?!#)\s+(.+?)\s*#*\s*$/)
    if (heading) return (heading[1] ?? "").trim()
  }
  return null
}

export function extractMarkdownSearchHeadings(source: string, _mode: "document" | "presentation"): string {
  return compactSearchHeadingProjection(source, null)
}

export interface CompactSearchHeadingProjection {
  headingText: string;
  headingCheckpoints: SearchHeadingOffsetCheckpoint[];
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
  const headingCheckpoints: SearchHeadingOffsetCheckpoint[] = []
  const headingText = compactSearchHeadingProjection(source, headingCheckpoints)
  return { headingText, headingCheckpoints }
}

function compactSearchHeadingProjection(
  source: string,
  headingCheckpoints: SearchHeadingOffsetCheckpoint[] | null
): string {
  if (typeof source !== "string") return ""
  const chunks: string[] = []
  let chunk = ""
  let hasHeading = false
  let headingTextByteOffset = 0
  let nextSourceCheckpoint = 16 * 1024
  forEachMarkdownSearchHeading(source, (line, sourceStartByte) => {
    if (headingCheckpoints) {
      if (hasHeading) headingTextByteOffset += 1
      if (!hasHeading || sourceStartByte >= nextSourceCheckpoint) {
        headingCheckpoints.push({ headingTextOffset: headingTextByteOffset, sourceOffset: sourceStartByte })
        nextSourceCheckpoint = (Math.floor(sourceStartByte / (16 * 1024)) + 1) * (16 * 1024)
      }
      let localByteOffset = 0
      for (const character of line) {
        const absoluteSourceOffset = sourceStartByte + localByteOffset
        while (absoluteSourceOffset >= nextSourceCheckpoint) {
          headingCheckpoints.push({
            headingTextOffset: headingTextByteOffset + localByteOffset,
            sourceOffset: absoluteSourceOffset
          })
          nextSourceCheckpoint += 16 * 1024
        }
        localByteOffset += utf8ByteLength(character)
      }
      headingTextByteOffset += localByteOffset
    }
    const addition = `${hasHeading ? "\n" : ""}${line}`
    if (chunk.length > 0 && chunk.length + addition.length > 64 * 1024) {
      chunks.push(chunk)
      chunk = ""
    }
    chunk += addition
    hasHeading = true
  })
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
  return markdownSearchHeadingLines(source)
}

export function extractMarkdownSearchHeadingLines(
  source: string,
  _mode: "document" | "presentation"
): SearchHeadingLine[] {
  if (typeof source !== "string") return []
  return markdownSearchHeadingLines(source)
}

/**
 * Shared search projection. It retains the historical search whitespace
 * rule (`\s{0,3}` before ATX markers) while excluding fenced code and YAML
 * front matter. Offsets point to the original UTF-8 bytes for desktop slices.
 */
function markdownSearchHeadingLines(source: string): SearchHeadingLine[] {
  const headings: SearchHeadingLine[] = []
  forEachMarkdownSearchHeading(source, (markdown, sourceStartByte) => {
    headings.push({ markdown, sourceStartByte })
  })
  return headings
}

/** Visit heading lines without retaining one object per heading. */
function forEachMarkdownSearchHeading(
  source: string,
  visit: (markdown: string, sourceStartByte: number) => void
): void {
  const firstBodyLine = frontMatterBodyLine(source)
  let lineNumber = 0
  let utf16Offset = 0
  let byteOffset = 0
  let fence: CodeFence | null = null

  while (utf16Offset <= source.length) {
    const { end: lineEnd, length: newlineLength } = lineEnding(source, utf16Offset)
    const line = source.slice(utf16Offset, lineEnd)

    if (lineNumber >= firstBodyLine) {
      const marker = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/)
      if (marker) {
        const run = marker[1] ?? ""
        const rest = marker[2] ?? ""
        if (!fence) fence = { character: run[0] ?? "", length: run.length }
        else if (run[0] === fence.character && run.length >= fence.length && !rest.trim()) fence = null
      } else if (!fence && /^\s{0,3}#{1,6}\s+/.test(line)) {
        visit(line, byteOffset)
      }
    }

    byteOffset += utf8ByteLength(line) + newlineLength
    utf16Offset = lineEnd + newlineLength
    lineNumber += 1
    if (!newlineLength) break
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
    bytes += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4
  }
  return bytes
}

function searchHeadingLinesFromStructure(
  structure: EditorStructure
): Array<{ markdown: string; sourceStartUtf16: number; sourceStartByte?: number }> {
  return structure.slides
    .flatMap((slide) => slide.map.blocks)
    .filter((block) => block.kind === "heading" && block.range.end > block.range.start)
    .map((block) => ({ markdown: block.markdown, sourceStartUtf16: block.range.start }))
}
