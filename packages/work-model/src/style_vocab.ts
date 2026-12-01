import { projectFrontMatterComments, startsWithFrontMatter, type FrontMatterCommentRange } from "./front_matter_comments.js"

// Tiny style vocabulary shared without the 179K document map: position
// words, theme/typography normalization, metadata assist choices, the
// presentation theme derivation, and pure front-matter read/write (line
// scan, parse, value update, appearance commit). Keep this package entry free
// of third-party parser dependencies so open-path importers (authoring merge,
// metadata assist, presentation chrome, appearance controller) skip the map
// parser. The map re-exports these names so both entries keep one public surface.

// Canonical align position vocabulary (F7): the host authoring-registry
// merge derives its directive grammar from this export instead of
// restating the word lists, and positionFromBlock in the map parses from it.
export const POSITION_VOCABULARY: {
  readonly horizontal: readonly string[];
  readonly vertical: readonly string[];
} = {
  horizontal: ["left", "center", "right"],
  vertical: ["top", "middle", "bottom"]
};

// Live shared Sets (exported for the map parser only): the value lists and
// the parser must read the same Sets. Never mutate; the frozen snapshots
// below are the public values.
export const THEMES = new Set(["light", "dark", "match"])
export const TYPOGRAPHIES = new Set(["book", "modern", "technical"])

// Canonical front-matter vocabulary for the metadata assist. The value lists
// derive from the same Sets the parser/validator reads, so suggestions can
// never drift from accepted values. Top-level keys are the user-facing
// fields (theme, typography, show-in-margin); portable document keys
// (elef_document_key, elef_aliases) stay system-managed and unsuggested.
// Margin subkeys accept kebab, snake, and camel spellings at parse time;
// the assist suggests the kebab and snake forms.
export const THEME_VALUES: readonly string[] = [...THEMES]
export const TYPOGRAPHY_VALUES: readonly string[] = [...TYPOGRAPHIES]
export const METADATA_TOP_LEVEL_KEYS: readonly string[] = ["theme", "typography", "show-in-margin"]
export const MARGIN_SETTING_KEYS: readonly string[] = ["section", "subsection", "footnote", "slide-count", "slide_count"]
export const METADATA_BOOLEAN_VALUES: readonly string[] = ["true", "false"]

export function metadataValueChoices(key: string): readonly string[] | null {
  const normalized = String(key ?? "").trim().toLowerCase()
  if (normalized === "theme") return THEME_VALUES
  if (normalized === "typography") return TYPOGRAPHY_VALUES
  const marginKey = normalized.replace(/-([a-z])/g, (_, letter: string) => `_${letter}`).replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`).replace(/^_/, "")
  if (marginKey === "section" || marginKey === "subsection" || marginKey === "footnote" || marginKey === "slide_count") {
    return METADATA_BOOLEAN_VALUES
  }
  return null
}

// Canonical presentation themes: each pairs one color mode with one font, so
// slides render three genuinely distinct looks. Legacy front-matter/workspace
// theme/typography values keep parsing unchanged (no migration, no rejects);
// the slide surface derives one of these at render time. Explicit dark always
// stays dark; otherwise typography selects the theme. Exactly 2 of the 9
// legacy (theme, typography) pairs render pixel-identical — (match, book)
// (the preserved Book Light default) and (dark, modern). The technical
// pairs render the mid-tone treatment (neither legacy light nor match), and
// dark now always pairs with the modern face. Body copy keeps legacy metrics
// by design: hybrid pairs such as (dark, technical) render modern-dark
// headings over technical-density (0.96em) body. Mirrored by
// Work#presentation_theme.
export const PRESENTATION_THEMES = ["book-light", "modern-dark", "technical-light"] as const
export type PresentationTheme = (typeof PRESENTATION_THEMES)[number]

export function presentationTheme(theme: unknown, typography: unknown): PresentationTheme {
  if (normalizeThemeValue(theme) === "dark") return "modern-dark"
  if (normalizeTypographyValue(typography) === "technical") return "technical-light"
  return "book-light"
}

export function normalizeThemeValue(value: unknown): string {
  return normalizeStyleValue(value, THEMES, "match")
}

// Shared new-work seed: visible YAML front matter carrying the workspace
// theme default, mirroring Document.available_default_source and
// Presentation.available_default_source on Rails. The web host passes its
// workspace default; hosts without a workspace style setting (desktop)
// omit it for the canonical "match" default. Unknown themes fall back to
// "match" exactly like Workspace#default_theme; only kind/title misuse
// throws.
export function buildNewWorkSource(input: { kind: unknown; title: unknown; theme?: unknown }): string {
  const kind = (input as { kind?: unknown } | null)?.kind
  if (kind !== "document" && kind !== "presentation") {
    throw new TypeError("New works need kind \"document\" or \"presentation\".")
  }
  const title = String((input as { title?: unknown } | null)?.title ?? "")
    .replace(/[\r\n]/g, " ")
    .trim()
    .replace(/\s+/g, " ")
  if (title === "") throw new TypeError("New works need a title.")
  const provided = (input as { theme?: unknown } | null)?.theme
  const theme = provided === undefined ? "match" : normalizeThemeValue(provided)
  return `---\ntheme: ${theme}\n---\n# ${title}\n\n`
}

export function normalizeTypographyValue(value: unknown): string {
  return normalizeStyleValue(value, TYPOGRAPHIES, "book")
}

function normalizeStyleValue(value: unknown, vocabulary: Set<string>, fallback: string): string {
  const withoutComment = String(value ?? "").trim().replace(/\s+#.*$/, "").trim()
  const unquoted = withoutComment.match(/^(['"])(.*)\1$/)?.[2] ?? withoutComment
  return vocabulary.has(unquoted) ? unquoted : fallback
}

export interface SourceLine {
  start: number;
  end: number;
  text: string;
}

export interface FrontMatter {
  lines: SourceLine[];
  closingLine: number;
  bodyStart: number;
}

export interface FrontMatterField {
  value: string;
}

// Front matter fields used by Elef are root mapping entries. A leading HTML
// comment is masked to spaces for parsing, so use its original source range
// to distinguish real YAML indentation from the width of the hidden note.
export function topLevelFrontMatterField(
  source: string,
  line: SourceLine,
  key: string,
  comments: readonly FrontMatterCommentRange[]
): FrontMatterField | null {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const keySyntax = `(?:"${escapedKey}"|'${escapedKey}'|${escapedKey})`
  const match = new RegExp(`^\\s*${keySyntax}\\s*:\\s*(.*)$`).exec(line.text)
  if (!match) return null
  const keyPrefixLength = /^[ \t]*/.exec(line.text)?.[0].length ?? 0
  const keyStart = line.start + keyPrefixLength
  let left = 0
  let right = comments.length
  while (left < right) {
    const middle = (left + right) >>> 1
    if (comments[middle]!.end <= line.start) left = middle + 1
    else right = middle
  }
  const visiblePrefix: string[] = []
  let cursor = line.start
  let firstComment: FrontMatterCommentRange | null = null
  let followsComment = false
  for (let index = left; index < comments.length; index += 1) {
    const comment = comments[index]!
    if (comment.start >= keyStart) break
    if (comment.end <= line.start) continue
    firstComment ??= comment
    const commentStart = Math.max(line.start, comment.start)
    const commentEnd = Math.min(keyStart, comment.end)
    const between = source.slice(cursor, commentStart)
    if (between && !(followsComment && between === " ")) visiblePrefix.push(between)
    cursor = Math.max(cursor, commentEnd)
    followsComment = true
  }
  const trailing = source.slice(cursor, keyStart)
  if (trailing && !(followsComment && trailing === " ")) visiblePrefix.push(trailing)
  const prefix = visiblePrefix.join("")
  const commentStartsOnLine = firstComment?.start === line.start
  const commentContinuesOnLine = firstComment !== null && firstComment.start < line.start
  const validPrefix = commentStartsOnLine
    ? prefix === "" || prefix === " "
    : commentContinuesOnLine ? prefix === "" || prefix === " " : prefix === ""
  if (!validPrefix) return null
  return { value: match[1] ?? "" }
}

export function sourceLines(source: string, start = 0, end = source.length): SourceLine[] {
  const lines: SourceLine[] = []
  let cursor = start
  while (cursor < end) {
    let newline = cursor
    while (newline < end && source[newline] !== "\n" && source[newline] !== "\r") newline += 1
    let lineEnd = newline
    if (newline < end) lineEnd += source[newline] === "\r" && source[newline + 1] === "\n" ? 2 : 1
    lines.push({ start: cursor, end: lineEnd, text: source.slice(cursor, newline) })
    cursor = lineEnd
  }
  return lines
}

export function initialFrontMatter(source: string): FrontMatter | null {
  if (!startsWithFrontMatter(source)) return null
  const projection = projectFrontMatterComments(source)
  const { text } = projection
  const lines = sourceLines(text)
  const closingIndex = lines.findIndex((line, index) => index > 0 && line.start === projection.closingDelimiterStart)
  if (closingIndex < 0) return null
  const metadataLines = lines.slice(1, closingIndex)
  const hasRootField = metadataLines.some(line => {
    const match = /^[ \t]*(?:"([^"]+)"|'([^']+)'|([A-Za-z_0-9][\w-]*))\s*:/.exec(line.text)
    const key = match?.[1] ?? match?.[2] ?? match?.[3]
    return Boolean(key && topLevelFrontMatterField(source, line, key, projection.comments))
  })
  const closing = lines[closingIndex]
  if (!closing) return null
  const delimiterOffset = closing.start + closing.text.lastIndexOf("---")
  const hasOnlySourceNotes = metadataLines.every(line => !line.text.trim()) &&
    projection.comments.some(comment => comment.start < delimiterOffset && comment.end <= delimiterOffset)
  if (!hasRootField && !hasOnlySourceNotes) return null
  let bodyStart = closing.end
  const closingNote = projection.comments.find(comment =>
    comment.start >= closing.start && comment.start < closing.end && comment.end > closing.end
  )
  if (closingNote) {
    bodyStart = closingNote.end
    if (source.startsWith("\r\n", bodyStart)) bodyStart += 2
    else if (source[bodyStart] === "\r" || source[bodyStart] === "\n") bodyStart += 1
  }
  return {
    lines,
    closingLine: closingIndex,
    bodyStart
  }
}

// The native appearance adapter persists the same flat metadata fields as
// Rails. Retain unrelated metadata, body bytes, and the file's line endings.
export function withAppearanceValue(source: unknown, key: string, value: string): string {
  const vocabulary = key === "theme" ? THEMES : key === "typography" ? TYPOGRAPHIES : null
  if (typeof source !== "string" || !vocabulary || (value !== "" && !vocabulary.has(value))) {
    throw new TypeError("Unsupported appearance value")
  }
  return withFrontMatterValue(source, key, value === "" ? null : value)
}

function replaceFrontMatterKeepingComments(
  source: string,
  start: number,
  end: number,
  replacement = "",
  additionalNotes: readonly { start: number; text: string }[] = []
): string {
  const comments = projectFrontMatterComments(source).comments.filter(comment => comment.start < end && start < comment.end)
  if (comments.some(comment => comment.start < start || end < comment.end)) return source
  const lineEnding = source.match(/\r\n|\r|\n/)?.[0] ?? "\n"
  const retained = [
    ...comments.map(comment => ({ start: comment.start, text: source.slice(comment.start, comment.end) })),
    ...additionalNotes.filter(note => start <= note.start && note.start < end)
  ].sort((left, right) => left.start - right.start)
    .map(note => note.text + lineEnding)
    .join("")
  return source.slice(0, start) + retained + replacement + source.slice(end)
}

function lineContainsOnlyCommentsAndWhitespace(
  source: string,
  line: SourceLine,
  comments: readonly { start: number; end: number }[]
): boolean {
  const contentEnd = line.end - (/(?:\r\n|\r|\n)$/.exec(source.slice(line.start, line.end))?.[0].length ?? 0)
  let cursor = line.start
  for (const comment of comments) {
    if (comment.end <= cursor) continue
    if (comment.start >= contentEnd) break
    if (source.slice(cursor, comment.start).trim()) return false
    cursor = Math.min(contentEnd, Math.max(cursor, comment.end))
  }
  const remaining = source.slice(cursor, contentEnd)
  return !remaining.trim() || /^\s*#/.test(remaining)
}

function yamlPropertyEnd(value: string, index: number, limit = value.length): number | null {
  const marker = value[index]
  if (marker !== "!" && marker !== "&") return null
  if (marker === "!" && value[index + 1] === "<") {
    const close = value.indexOf(">", index + 2)
    return close >= 0 && close < limit ? close + 1 : null
  }

  let end = index + 1
  while (end < limit && !/[\s\[\]{} ,]/.test(value[end] ?? "")) end += 1
  return end > index + 1 || marker === "!" ? end : null
}

function yamlTrailingCommentStart(value: string): number | null {
  let quote: "'" | '"' | null = null
  let flowDepth = 0
  let scalarExpected = true
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]
    if (quote === '"') {
      if (character === "\\") {
        index += 1
      } else if (character === '"') {
        quote = null
      }
      continue
    }
    if (quote === "'") {
      if (character === "'" && value[index + 1] === "'") {
        index += 1
      } else if (character === "'") {
        quote = null
      }
      continue
    }
    if (/\s/.test(character ?? "")) continue
    if (character === "#" && (index === 0 || /[ \t]/.test(value[index - 1] ?? ""))) {
      let start = index
      while (start > 0 && /[ \t]/.test(value[start - 1] ?? "")) start -= 1
      return start
    }
    if (scalarExpected && (character === '"' || character === "'")) {
      quote = character
      scalarExpected = false
      continue
    }
    const propertyEnd = scalarExpected ? yamlPropertyEnd(value, index) : null
    if (propertyEnd !== null) {
      index = propertyEnd - 1
      continue
    }
    if (scalarExpected && (character === "[" || character === "{")) {
      flowDepth += 1
      continue
    }
    if ((character === "]" || character === "}") && flowDepth > 0) {
      flowDepth = Math.max(0, flowDepth - 1)
      scalarExpected = false
      continue
    }
    if (character === "," && flowDepth > 0) {
      scalarExpected = true
      continue
    }
    const next = value[index + 1] ?? ""
    if (character === ":" && (!next || /\s/.test(next) ||
        (flowDepth > 0 && /[\[\]{},:'"]/.test(next)))) {
      scalarExpected = true
      continue
    }
    scalarExpected = false
  }
  return null
}

function yamlTrailingComment(value: string): string {
  const start = yamlTrailingCommentStart(value)
  if (start === null) return ""
  const comment = value.slice(start)
  return start === 0 && comment.startsWith("#") ? ` ${comment}` : comment
}

interface YamlBlockScalarInfo {
  parentIndent: number;
  explicitIndent: number | null;
}

interface YamlBlockScalarSpan {
  end: number;
  skipStart: number;
}

function yamlBlockScalarHeaderInfo(value: string, parentIndent: number): YamlBlockScalarInfo | null {
  let cursor = 0
  while (cursor < value.length) {
    while (/\s/.test(value[cursor] ?? "")) cursor += 1
    const propertyEnd = yamlPropertyEnd(value, cursor)
    if (propertyEnd === null) break
    cursor = propertyEnd
  }
  const indicator = /^([|>])((?:[+-]?[1-9]?)|(?:[1-9]?[+-]))?(?:[ \t]+(?:#.*)?)?$/.exec(value.slice(cursor))
  if (!indicator) return null
  const explicitIndent = indicator[2]?.match(/[1-9]/)?.[0]
  return {
    parentIndent,
    explicitIndent: explicitIndent ? Number(explicitIndent) : null
  }
}

function yamlBlockScalarInfo(line: string): YamlBlockScalarInfo | null {
  const mapping = /^([ \t]*)(?:"(?:[^"\\]|\\.)+"|'(?:[^']|'')+'|[^ \t#].*?)\s*:(?=\s|$)\s*(.*)$/.exec(line)
  if (!mapping) return null
  return yamlBlockScalarHeaderInfo(mapping[2] ?? "", mapping[1]?.length ?? 0)
}

function frontMatterLineWithoutMarkdownComments(
  source: string,
  line: SourceLine,
  markdownComments: readonly { start: number; end: number }[]
): string {
  const contentEnd = line.end - (/(?:\r\n|\r|\n)$/.exec(source.slice(line.start, line.end))?.[0].length ?? 0)
  let visibleLine = source.slice(line.start, contentEnd)
  for (const comment of markdownComments) {
    if (comment.end <= line.start) continue
    if (comment.start >= contentEnd) break
    const start = Math.max(line.start, comment.start) - line.start
    const end = Math.min(contentEnd, comment.end) - line.start
    visibleLine = visibleLine.slice(0, start) + " ".repeat(end - start) + visibleLine.slice(end)
  }
  return visibleLine
}

function yamlBlockScalarSpanForLine(
  source: string,
  line: SourceLine,
  lines: readonly SourceLine[],
  lineIndex: number,
  metadataEnd: number,
  markdownComments: readonly { start: number; end: number }[]
): YamlBlockScalarSpan | null {
  const visibleLine = frontMatterLineWithoutMarkdownComments(source, line, markdownComments)
  let info = yamlBlockScalarInfo(visibleLine)
  let scanStart = line.end
  let spanEnd = line.end
  let skipStart = line.end

  if (!info) {
    const emptyMapping = /^([ \t]*)(?:"(?:[^"\\]|\\.)+"|'(?:[^']|'')+'|[^ \t#].*?)\s*:(?=\s|$)\s*(?:#.*)?$/.exec(visibleLine)
    if (!emptyMapping) return null
    const mappingIndent = emptyMapping[1]?.length ?? 0
    for (let index = lineIndex + 1; index < lines.length; index += 1) {
      const candidate = lines[index]
      if (!candidate) continue
      const candidateText = frontMatterLineWithoutMarkdownComments(source, candidate, markdownComments)
      if (!candidateText.trim()) continue
      if (/^[ \t]*#/.test(candidateText)) continue
      const headerIndent = /^[ \t]*/.exec(candidateText)?.[0].length ?? 0
      if (headerIndent <= mappingIndent) return null
      info = yamlBlockScalarHeaderInfo(candidateText.slice(headerIndent), mappingIndent)
      if (!info) return null
      scanStart = candidate.end
      spanEnd = candidate.end
      skipStart = candidate.end
      break
    }
    if (!info) return null
  }

  let contentIndent = info.explicitIndent === null ? null : info.parentIndent + info.explicitIndent
  for (const continuation of lines) {
    if (continuation.start < scanStart || continuation.start >= metadataEnd) continue
    const content = frontMatterLineWithoutMarkdownComments(source, continuation, markdownComments)
    if (!content.trim()) continue
    const indent = /^[ \t]*/.exec(content)?.[0].length ?? 0
    if (contentIndent === null) {
      if (indent <= info.parentIndent) break
      contentIndent = indent
    } else if (indent < contentIndent) {
      break
    }
    spanEnd = continuation.end
  }
  return { end: spanEnd, skipStart }
}

function yamlBlockScalarNodeEnd(
  source: string,
  line: SourceLine,
  metadataEnd: number,
  markdownComments: readonly { start: number; end: number }[]
): number {
  const lines = sourceLines(source, line.start, metadataEnd)
  const span = yamlBlockScalarSpanForLine(source, line, lines, 0, metadataEnd, markdownComments)
  return span?.end ?? line.end
}

function hiddenYamlComment(text: string): string {
  const safeText = text.replace(/<!--/g, "&lt;!--").replace(/--!>/g, "--!&gt;").replace(/-->/g, "--&gt;")
  return `<!-- ${safeText} -->`
}

function yamlCommentsInLines(
  source: string,
  lines: readonly SourceLine[],
  markdownComments: readonly { start: number; end: number }[]
): Array<{ start: number; text: string }> {
  const notes: Array<{ start: number; text: string }> = []
  let blockScalarSkipStart = -1
  let blockScalarSkipEnd = -1
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]!
    if (line.start >= blockScalarSkipStart && line.start < blockScalarSkipEnd) continue
    const lineEnding = /(?:\r\n|\r|\n)$/.exec(source.slice(line.start, line.end))?.[0] ?? ""
    const contentEnd = line.end - lineEnding.length
    const visibleLine = frontMatterLineWithoutMarkdownComments(source, line, markdownComments)
    const commentStart = yamlTrailingCommentStart(visibleLine)
    if (commentStart !== null) {
      const hashOffset = visibleLine.indexOf("#", commentStart)
      if (hashOffset >= 0) {
        const start = line.start + hashOffset
        notes.push({ start, text: source.slice(start, contentEnd).trimEnd() })
      }
    }
    const span = yamlBlockScalarSpanForLine(source, line, lines, lineIndex, lines.at(-1)?.end ?? line.end, markdownComments)
    if (span) {
      blockScalarSkipStart = span.skipStart
      blockScalarSkipEnd = span.end
    }
  }
  return notes
}

interface YamlFlowValueSpan {
  start: number;
  end: number;
  replaceEnd: number;
  suffix: string;
  lineEnding: string;
  comments: Array<{ start: number; text: string }>;
}

function yamlFlowValueSpan(
  source: string,
  valueStart: number,
  metadataEnd: number,
  markdownComments: readonly { start: number; end: number }[]
): YamlFlowValueSpan | null {
  let collectionStart = valueStart
  let markdownCommentIndex = 0
  while (collectionStart < metadataEnd) {
    while (markdownComments[markdownCommentIndex] && markdownComments[markdownCommentIndex]!.end <= collectionStart) {
      markdownCommentIndex += 1
    }
    const comment = markdownComments[markdownCommentIndex]
    if (comment && comment.start <= collectionStart && collectionStart < comment.end) {
      collectionStart = comment.end
      continue
    }
    if (/\s/.test(source[collectionStart] ?? "")) {
      collectionStart += 1
      continue
    }
    const propertyEnd = yamlPropertyEnd(source, collectionStart, metadataEnd)
    if (propertyEnd !== null) {
      collectionStart = propertyEnd
      continue
    }
    break
  }
  const first = source[collectionStart]
  if (first !== "[" && first !== "{") return null
  const closers = [first === "[" ? "]" : "}"]
  const comments: Array<{ start: number; text: string }> = []
  let quote: "'" | '"' | null = null
  let scalarExpected = true

  for (let index = collectionStart + 1; index < metadataEnd; index += 1) {
    while (markdownComments[markdownCommentIndex] && markdownComments[markdownCommentIndex]!.end <= index) {
      markdownCommentIndex += 1
    }
    const markdownComment = markdownComments[markdownCommentIndex]
    if (markdownComment && markdownComment.start <= index && index < markdownComment.end) {
      index = markdownComment.end - 1
      continue
    }
    const character = source[index] ?? ""
    if (quote === '"') {
      if (character === "\\") index += 1
      else if (character === '"') quote = null
      continue
    }
    if (quote === "'") {
      if (character === "'" && source[index + 1] === "'") index += 1
      else if (character === "'") quote = null
      continue
    }
    if (/\s/.test(character)) continue
    if (character === "#" && (index === valueStart + 1 || /\s/.test(source[index - 1] ?? ""))) {
      let commentEnd = index
      while (commentEnd < metadataEnd && source[commentEnd] !== "\r" && source[commentEnd] !== "\n") commentEnd += 1
      comments.push({ start: index, text: source.slice(index, commentEnd) })
      index = commentEnd - 1
      continue
    }
    if (scalarExpected && (character === '"' || character === "'")) {
      quote = character
      scalarExpected = false
      continue
    }
    const propertyEnd = scalarExpected ? yamlPropertyEnd(source, index, metadataEnd) : null
    if (propertyEnd !== null) {
      index = propertyEnd - 1
      continue
    }
    if (scalarExpected && (character === "[" || character === "{")) {
      closers.push(character === "[" ? "]" : "}")
      continue
    }
    if (character === closers.at(-1)) {
      closers.pop()
      scalarExpected = false
      if (closers.length === 0) {
        let contentEnd = index + 1
        while (contentEnd < metadataEnd && source[contentEnd] !== "\r" && source[contentEnd] !== "\n") contentEnd += 1
        const lineEnding = source.startsWith("\r\n", contentEnd) ? "\r\n"
          : source[contentEnd] === "\r" || source[contentEnd] === "\n" ? source[contentEnd] ?? ""
            : ""
        return {
          start: collectionStart,
          end: index + 1,
          replaceEnd: contentEnd + lineEnding.length,
          suffix: source.slice(index + 1, contentEnd),
          lineEnding,
          comments
        }
      }
      continue
    }
    if (character === ",") {
      scalarExpected = true
      continue
    }
    const next = source[index + 1] ?? ""
    if (character === ":" && (!next || /\s/.test(next) || /[\[\]{},:'"]/.test(next))) {
      scalarExpected = true
      continue
    }
    scalarExpected = false
  }
  return null
}

function yamlFlowValueSpanForLine(
  source: string,
  line: SourceLine,
  key: string,
  metadataEnd: number,
  markdownComments: readonly { start: number; end: number }[]
): YamlFlowValueSpan | null {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const keySyntax = `(?:"${escapedKey}"|'${escapedKey}'|${escapedKey})`
  const valuePrefix = new RegExp(`^\\s*${keySyntax}\\s*:\\s*`).exec(line.text)
  if (!valuePrefix) return null

  return yamlFlowValueSpan(source, line.start + valuePrefix[0].length, metadataEnd, markdownComments)
}

function updateFrontMatterLine(
  source: string,
  line: SourceLine,
  key: string,
  value: string | null | undefined,
  comments: readonly { start: number; end: number }[],
  metadataEnd: number
): string {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const keySyntax = `(?:"${escapedKey}"|'${escapedKey}'|${escapedKey})`
  const field = new RegExp(`^\\s*(${keySyntax})\\s*:`).exec(line.text)
  if (!field) return source
  const keyStartInLine = line.text.indexOf(field[1] ?? key, field.index)
  const keyStart = line.start + Math.max(keyStartInLine, 0)
  const valuePrefix = new RegExp(`^\\s*${keySyntax}\\s*:\\s*`).exec(line.text)
  if (!valuePrefix) return source
  let valueStart = line.start + valuePrefix[0].length
  const lineComments = comments.filter(comment => comment.start < line.end && line.start < comment.end)
  const colonEnd = line.start + field[0].length
  const emptyValueComment = lineComments.find(comment =>
    comment.start >= colonEnd && comment.start < valueStart && !source.slice(colonEnd, comment.start).trim()
  )
  if (emptyValueComment) {
    const whitespace = /^[ \t]*/.exec(source.slice(colonEnd, emptyValueComment.start))?.[0] ?? ""
    valueStart = colonEnd + whitespace.length
  }
  const lineEnding = /(?:\r\n|\r|\n)$/.exec(source.slice(line.start, line.end))?.[0] ?? ""
  const contentEnd = line.end - lineEnding.length
  const remove = value === null || value === undefined
  const blockScalarEnd = remove ? yamlBlockScalarNodeEnd(source, line, metadataEnd, comments) : line.end
  const commentsStayOnLine = lineComments.every(comment => comment.start >= line.start && comment.end <= contentEnd)
  const flowValue = yamlFlowValueSpanForLine(source, line, key, metadataEnd, comments)
  if (flowValue) {
    const indentation = /^[ \t]*/.exec(line.text)?.[0] ?? ""
    const eol = flowValue.lineEnding || lineEnding || "\n"
    const retainedMarkdownComments = comments.filter(comment => comment.start < flowValue.end && flowValue.start < comment.end)
    if (retainedMarkdownComments.some(comment => comment.start < flowValue.start || comment.end > flowValue.end)) return source
    const retainedNotes = retainedMarkdownComments.map(comment => `${indentation}${source.slice(comment.start, comment.end)}`)
    const movedYamlComments = flowValue.comments.map(comment => `${indentation}${comment.text}`).join(eol)
    if (remove) {
      const removedMarkdownComments = comments.filter(comment =>
        comment.start < flowValue.replaceEnd && line.start < comment.end
      )
      if (removedMarkdownComments.some(comment => comment.start < line.start || comment.end > flowValue.replaceEnd)) return source
      const suffixLine: SourceLine = {
        start: flowValue.end,
        end: flowValue.end + flowValue.suffix.length,
        text: flowValue.suffix
      }
      const visibleSuffix = frontMatterLineWithoutMarkdownComments(source, suffixLine, comments)
      const trailingCommentStart = yamlTrailingCommentStart(visibleSuffix)
      const trailingHashOffset = trailingCommentStart === null
        ? -1
        : visibleSuffix.indexOf("#", trailingCommentStart)
      const trailingMarkdownCommentStart = trailingHashOffset < 0
        ? null
        : removedMarkdownComments
          .filter(comment => comment.start >= flowValue.end + trailingHashOffset)
          .reduce<number | null>((start, comment) => start === null ? comment.start : Math.min(start, comment.start), null)
      const trailingYamlComment = trailingHashOffset < 0
        ? null
        : {
          start: flowValue.end + trailingHashOffset,
          text: flowValue.suffix.slice(
            trailingHashOffset,
            trailingMarkdownCommentStart === null ? undefined : trailingMarkdownCommentStart - flowValue.end
          ).trimEnd()
        }
      const retainedComments = [
        ...flowValue.comments,
        ...(trailingYamlComment ? [trailingYamlComment] : []),
        ...removedMarkdownComments.map(comment => ({
          start: comment.start,
          text: source.slice(comment.start, comment.end)
        }))
      ].sort((left, right) => left.start - right.start)
        .map(comment => `${indentation}${comment.text}`)
        .join(eol)
      const replacement = retainedComments ? `${retainedComments}${eol}` : ""
      return source.slice(0, line.start) + replacement + source.slice(flowValue.replaceEnd)
    }
    const noteSuffix = retainedNotes.length ? ` ${retainedNotes.join(" ")}` : ""
    const replacement = source.slice(line.start, flowValue.start) + value + noteSuffix + flowValue.suffix +
      (movedYamlComments ? `${eol}${movedYamlComments}` : "") + flowValue.lineEnding
    return source.slice(0, line.start) + replacement + source.slice(flowValue.replaceEnd)
  }
  if (remove && blockScalarEnd > line.end) {
    const scalarLines = sourceLines(source, line.start, blockScalarEnd)
    const yamlNotes = yamlCommentsInLines(source, scalarLines, comments)
      .map(note => ({ ...note, text: hiddenYamlComment(note.text) }))
    return replaceFrontMatterKeepingComments(source, line.start, blockScalarEnd, "", yamlNotes)
  }
  if (!lineComments.length) {
    if (remove) return replaceFrontMatterKeepingComments(source, line.start, blockScalarEnd)
    const separator = source.slice(line.start, valueStart).endsWith(":") ? " " : ""
    const yamlComment = yamlTrailingComment(source.slice(valueStart, contentEnd))
    return source.slice(0, valueStart) + separator + value + yamlComment + lineEnding + source.slice(line.end)
  }

  if (remove) {
    if (commentsStayOnLine) {
      const firstComment = lineComments[0]!
      const indentation = /^[ \t]*/.exec(source.slice(line.start, firstComment.start))?.[0] ?? ""
      const retained = lineComments.map(comment => source.slice(comment.start, comment.end)).join(" ")
      return source.slice(0, line.start) + indentation + retained + lineEnding + source.slice(blockScalarEnd)
    }
    const commentAfterKey = lineComments.find(comment => comment.start >= keyStart && comment.start < line.end)
    const commentBeforeKey = lineComments.some(comment => comment.start < keyStart && comment.end > line.start)
    const removeStart = commentBeforeKey ? keyStart : line.start
    const removeEnd = commentAfterKey?.start ?? (commentBeforeKey ? contentEnd : blockScalarEnd)
    return source.slice(0, removeStart) + source.slice(removeEnd)
  }

  let leadingValueNoteEnd = valueStart
  for (const comment of lineComments) {
    if (comment.start < leadingValueNoteEnd || comment.end > contentEnd) continue
    if (source.slice(leadingValueNoteEnd, comment.start).trim()) break
    leadingValueNoteEnd = comment.end
  }
  if (leadingValueNoteEnd > valueStart) {
    const suffix = source.slice(leadingValueNoteEnd, contentEnd)
    const whitespace = /^[ \t]*/.exec(suffix)?.[0] ?? ""
    const yamlComment = yamlTrailingComment(suffix.slice(whitespace.length))
    return source.slice(0, leadingValueNoteEnd) + (whitespace || " ") + value + yamlComment + lineEnding + source.slice(line.end)
  }

  const trailingComment = lineComments.find(comment => comment.start >= valueStart && comment.start < line.end)
  if (trailingComment) {
    const visibleSuffix = trailingComment.end <= contentEnd &&
      Boolean(line.text.slice(trailingComment.end - line.start).trim())
    if (visibleSuffix && commentsStayOnLine) {
      const retainedComments = lineComments
        .filter(comment => comment.start >= valueStart)
      const retained = retainedComments.map(comment => source.slice(comment.start, comment.end)).join(" ")
      const lastComment = retainedComments.at(-1)
      const suffix = lastComment ? source.slice(lastComment.end, contentEnd) : ""
      const yamlComment = yamlTrailingComment(suffix)
      return source.slice(0, valueStart) + value + ` ${retained}${yamlComment}${lineEnding}` + source.slice(line.end)
    }
    const oldValue = source.slice(valueStart, trailingComment.start)
    const trailingWhitespace = /[ \t]*$/.exec(oldValue)?.[0] ?? ""
    const separator = trailingWhitespace || (valueStart === trailingComment.start ? " " : "")
    return source.slice(0, valueStart) + value + separator + source.slice(trailingComment.start)
  }
  const suffix = source.slice(valueStart, contentEnd)
  return source.slice(0, valueStart) + value + yamlTrailingComment(suffix) + lineEnding + source.slice(line.end)
}

export function withFrontMatterValue(source: unknown, key: string, value: string | null | undefined): string {
  if (typeof source !== "string" || typeof key !== "string" || !key) {
    throw new TypeError("Front matter updates need source text and a key.")
  }
  const remove = value === null || value === undefined
  const front = initialFrontMatter(source)
  const frontMatterComments = projectFrontMatterComments(source).comments
  const ending = (line: SourceLine): string => /(?:\r\n|\r|\n)$/.exec(source.slice(line.start, line.end))?.[0] ?? ""
  const eol = (front?.lines[0] ? ending(front.lines[0]) : "") || (source.includes("\r\n") ? "\r\n" : "\n")
  if (!front) return remove ? source : `---${eol}${key}: ${value}${eol}---${eol}${source}`
  const comments = frontMatterComments
  const matching = front.lines.slice(1, front.closingLine)
    .find(line => topLevelFrontMatterField(source, line, key, comments) !== null)
  if (matching) {
    const closing = front.lines[front.closingLine]
    const metadataEnd = closing?.start ?? source.length
    const flowValue = yamlFlowValueSpanForLine(source, matching, key, metadataEnd, comments)
    const blockScalarEnd = remove ? yamlBlockScalarNodeEnd(source, matching, metadataEnd, comments) : matching.end
    const onlyRemovedMetadataRemains = remove && front.lines
      .slice(1, front.closingLine)
      .every(line => line === matching ||
        (flowValue !== null && line.start < flowValue.replaceEnd && line.end > matching.start) ||
        (blockScalarEnd > matching.end && line.start < blockScalarEnd && line.end > matching.start) ||
        !line.text.trim() || lineContainsOnlyCommentsAndWhitespace(source, line, comments))
    if (onlyRemovedMetadataRemains) {
      const delimiterNote = frontMatterComments.find(comment => comment.start < front.bodyStart && comment.end > front.bodyStart)
      const cleanupEnd = delimiterNote?.end ?? front.bodyStart
      const blank = /^(?:\r\n|\r|\n)/.exec(source.slice(cleanupEnd))?.[0].length ?? 0
      const yamlNotes = yamlCommentsInLines(source, front.lines.slice(1, front.closingLine), comments)
        .map(note => ({ ...note, text: hiddenYamlComment(note.text) }))
      return replaceFrontMatterKeepingComments(source, 0, cleanupEnd + blank, "", yamlNotes)
    }
    return updateFrontMatterLine(source, matching, key, value, frontMatterComments, metadataEnd)
  }
  if (remove) return source
  const closing = front.lines[front.closingLine]
  if (!closing) return source
  const crossingComment = comments.find(comment => comment.start < closing.start && comment.end > closing.start)
  let insertionStart = closing.start
  if (crossingComment) {
    const previousLineEnding = Math.max(source.lastIndexOf("\n", crossingComment.start - 1), source.lastIndexOf("\r", crossingComment.start - 1))
    insertionStart = previousLineEnding + 1
    while (true) {
      const coveringComment = comments.find(comment => comment.start < insertionStart && comment.end > insertionStart)
      if (!coveringComment) break
      const lineStart = Math.max(source.lastIndexOf("\n", coveringComment.start - 1), source.lastIndexOf("\r", coveringComment.start - 1)) + 1
      if (lineStart === insertionStart) break
      insertionStart = lineStart
    }
  }
  return source.slice(0, insertionStart) + `${key}: ${value}${eol}` + source.slice(insertionStart)
}

export function frontMatterHasKey(source: unknown, key: string): boolean | null {
  if (typeof source !== "string" || typeof key !== "string" || !key) {
    throw new TypeError("Front matter key lookup needs source text and a key.")
  }
  const front = initialFrontMatter(source)
  if (!front) return null
  const pattern = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:`)
  return front.lines.slice(1, front.closingLine).some(line => pattern.test(line.text))
}
