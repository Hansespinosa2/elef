import {
  buildEditorMap,
  buildEditorStructure as buildEditorStructureCore,
  collectMediaReferences,
  collectProjectedMediaReferences,
  commentSplicedPythonFenceOffsets,
  renderArtBlock,
  renderMarkdownBlock as renderMarkdownBlockCore,
  renderProjectedArtBlock as renderProjectedArtBlockCore,
  renderProjectedMarkdownBlock as renderProjectedMarkdownBlockCore,
  renderPreviewCore,
  resolveArtBindings
} from "@elef/renderer"
import type { MarkdownBlockOptions, RenderPreviewInput } from "@elef/renderer"
import {
  buildDocumentGraph,
  extractDocumentLinkTokens,
  extractFirstMarkdownHeading,
  extractMarkdownSearchHeadings,
  frontMatterHasKey,
  isLinkableDocumentTitle,
  linkableDocumentTitles,
  normalizeThemeValue,
  normalizeTypographyValue,
  omitMarkdownComments,
  parsePortableDocumentLinks,
  presentationTheme,
  projectMarkdownComments,
  readStyle,
  readStyleOverrides,
  replaceFirstHeading,
  rewriteDocumentLinkTitle,
  sourceAnchorLines,
  withAppearanceValue,
  withFrontMatterValue
} from "@elef/work-model"
import { slidePositionLayout } from "@elef/work-model/slide-position-layout"
import { editorChrome } from "./preview_chrome.js"

// Editor-runtime-owned composition of bare projection with editor chrome,
// so every bundle consumer (MiniRacer, workers, importmap) keeps
// byte-identical output with the previous renderer-owned entry. Renderer
// entries stay bare (no editor-runtime import); this entry is the only
// place that composes chrome. Built self-contained (format-iife,
// external: []) for MiniRacer eval; see packages/editor-runtime/build.mjs.
const renderPreview = (input?: RenderPreviewInput) => renderPreviewCore(input, { chrome: editorChrome })
const renderMarkdownBlock = (source?: string, options?: MarkdownBlockOptions) => renderMarkdownBlockCore(source, { ...options, chrome: editorChrome })
const buildEditorStructure = (
  source: Parameters<typeof buildEditorStructureCore>[0],
  options?: Parameters<typeof buildEditorStructureCore>[1],
  existingProjection?: Parameters<typeof buildEditorStructureCore>[2]
) => {
  const projection = typeof source === "string" && source.includes("<!--")
    ? existingProjection ?? projectMarkdownComments(source)
    : existingProjection
  const structure = buildEditorStructureCore(source, options, projection)
  if (typeof source !== "string" || !source.includes("<!--")) return structure

  const staticFenceOffsets = commentSplicedPythonFenceOffsets(source, projection)
  if (!staticFenceOffsets.length) return structure

  if (!projection) return structure
  const lineStarts = [0]
  for (let offset = 0; offset < projection.text.length; offset += 1) {
    if (projection.text[offset] === "\r" && projection.text[offset + 1] === "\n") {
      offset += 1
      lineStarts.push(offset + 1)
    } else if (projection.text[offset] === "\n" || projection.text[offset] === "\r") {
      lineStarts.push(offset + 1)
    }
  }
  const lineIndexAt = (offset: number): number => {
    let left = 0
    let right = lineStarts.length
    while (left < right) {
      const middle = (left + right) >>> 1
      const lineStart = lineStarts[middle]
      if (lineStart === undefined) break
      if (lineStart <= offset) left = middle + 1
      else right = middle
    }
    return Math.max(0, left - 1)
  }

  for (const slide of structure.slides) {
    const mappedBlocks = slide.map.blocks.filter(block => !block.empty_placeholder)
    slide.blocks.forEach((block, index) => {
      const mapped = mappedBlocks[index]
      if (!mapped) return
      let left = 0
      let right = staticFenceOffsets.length
      while (left < right) {
        const middle = (left + right) >>> 1
        const fenceOffset = staticFenceOffsets[middle]
        if (fenceOffset === undefined) break
        if (fenceOffset < mapped.range.start) left = middle + 1
        else right = middle
      }
      const blockStartLine = lineIndexAt(projection.projectedOffset(mapped.range.start))
      const lines: number[] = []
      for (let fenceIndex = left; fenceIndex < staticFenceOffsets.length; fenceIndex += 1) {
        const offset = staticFenceOffsets[fenceIndex]
        if (offset === undefined) continue
        if (offset >= mapped.range.end) break
        lines.push(lineIndexAt(projection.projectedOffset(offset)) - blockStartLine)
      }
      if (lines.length) block.static_python_fence_lines = lines
    })
  }
  return structure
}
// Bare core alongside the composed block render: export flows (notably the
// PPTX model builder) that must not carry editor chrome call this member.
// Any caller-passed chrome is dropped so the core falls back to bareChrome.
const renderMarkdownBlockBare = (source?: string, options?: MarkdownBlockOptions) => {
  const bareOptions = { ...options }
  delete bareOptions.chrome
  return renderMarkdownBlockCore(source, bareOptions)
}
const renderProjectedMarkdownBlock = (source: string, options?: MarkdownBlockOptions) => {
  const bareOptions = { ...options }
  const staticLines = new Set(bareOptions.staticPythonFenceLines ?? [])
  bareOptions.isCommentSplicedPythonFenceLine = line => staticLines.has(line)
  return renderProjectedMarkdownBlockCore(source, { ...bareOptions, chrome: editorChrome })
}
const renderProjectedMarkdownBlockBare = (source: string, options?: MarkdownBlockOptions) => {
  const bareOptions = { ...options }
  delete bareOptions.chrome
  const staticLines = new Set(bareOptions.staticPythonFenceLines ?? [])
  bareOptions.isCommentSplicedPythonFenceLine = line => staticLines.has(line)
  return renderProjectedMarkdownBlockCore(source, bareOptions)
}
const renderProjectedArtBlockBare = (source: string, options?: MarkdownBlockOptions, hostMode = "flowing") => {
  const bareOptions = { ...options }
  delete bareOptions.chrome
  const staticLines = new Set(bareOptions.staticPythonFenceLines ?? [])
  bareOptions.isCommentSplicedPythonFenceLine = line => staticLines.has(line)
  return renderProjectedArtBlockCore(source, bareOptions, hostMode)
}

const omitMarkdownCommentsMany = (sources: string[]) => sources.map(source => {
  try {
    return omitMarkdownComments(source)
  } catch (_error) {
    // Workspace search projects independent stored fields in one call. Fail
    // closed for a malformed field without discarding its batch siblings.
    return ""
  }
})

const MAX_MATERIALIZED_DOCUMENT_LINK_TOKENS = 10_000
function commentRangesInSourceCharacters(
  source: string,
  ranges: readonly { readonly from: number; readonly to: number }[]
): Array<{ from: number; to: number }> {
  const mapped: Array<{ from: number; to: number }> = []
  let sourceOffset = 0
  let characterOffset = 0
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

const buildWorkMetadata = (
  source: string,
  options: { sourceName: string; mode: "document" | "presentation"; defaultTheme?: string; defaultTypography?: string; mediaBaseUrl?: string }
) => {
  const projection = source.includes("<!--") ? projectMarkdownComments(source) : null
  const searchCommentProjectionComplete = !projection || (
    projection.sourceCommentRanges.length <= 100_000 && projection.removedRanges.length <= 100_000
  )
  const metadataSource = projection?.text ?? source
  const styleOverrides = readStyleOverrides(source)
  const theme = styleOverrides.theme ?? options.defaultTheme ?? "match"
  const typography = styleOverrides.typography ?? options.defaultTypography ?? "book"
  const documentLinkTokens = options.mode === "document"
    ? extractDocumentLinkTokens(source, MAX_MATERIALIZED_DOCUMENT_LINK_TOKENS + 1)
    : []
  const documentLinkTokensOmitted = documentLinkTokens.length > MAX_MATERIALIZED_DOCUMENT_LINK_TOKENS
  const structure = buildEditorStructure(source, options, projection ?? undefined)
  const searchHeadings = searchCommentProjectionComplete
    ? extractMarkdownSearchHeadings(metadataSource, options.mode)
    : ""
  const searchAliases = searchCommentProjectionComplete && options.mode === "document"
    ? parsePortableDocumentLinks(source).aliases
    : []
  const resolvedTheme = normalizeThemeValue(theme)
  const resolvedTypography = normalizeTypographyValue(typography)
  const firstSlide = structure.slides[0]
  const previewBlocks = firstSlide?.blocks ?? []
  const previewMarkdownLength = previewBlocks.reduce((sum, block) => sum + block.markdown.length, 0)
  const lineageCardHtml = options.mode === "presentation" &&
    previewBlocks.length <= 32 && previewMarkdownLength <= 8 * 1024
    ? renderPreviewCore({
      source,
      kind: "presentation",
      title: options.sourceName,
      ...(options.mediaBaseUrl ? { mediaBaseUrl: options.mediaBaseUrl } : {}),
      allowRemoteMedia: true,
      style: { theme: resolvedTheme, typography: resolvedTypography },
      marginSettings: structure.marginSettings,
      firstSlideOnly: true
    }, { structure }).html
    : ""
  return {
    structure,
    searchHeadings,
    searchAliases,
    searchSourceRemovedRanges: projection && searchCommentProjectionComplete
      ? commentRangesInSourceCharacters(source, projection.removedRanges)
      : [],
    searchCommentProjectionComplete,
    documentLinkTokens: documentLinkTokensOmitted ? [] : documentLinkTokens,
    documentLinkTokensOmitted,
    styleOverrides,
    resolvedTheme,
    resolvedTypography,
    presentationTheme: presentationTheme(theme, typography),
    lineageCardHtml
  }
}
declare global {
  // Bundle seam for MiniRacer, workers and importmap consumers: untyped by
  // design, since only JS/Ruby read it. TypeScript consumers import the
  // package entries instead.
  var ElefRenderer: unknown
}

globalThis.ElefRenderer = Object.freeze({
  collectMediaReferences,
  collectProjectedMediaReferences,
  buildWorkMetadata,
  renderArtBlock,
  renderMarkdownBlock,
  renderMarkdownBlockBare,
  renderProjectedMarkdownBlock,
  renderProjectedMarkdownBlockBare,
  renderProjectedArtBlockBare,
  renderPreview,
  renderPreviewCore,
  omitMarkdownCommentsMany,
  buildEditorMap,
  buildEditorStructure,
  buildDocumentGraph,
  extractDocumentLinkTokens,
  extractFirstMarkdownHeading,
  frontMatterHasKey,
  isLinkableDocumentTitle,
  linkableDocumentTitles,
  normalizeThemeValue,
  normalizeTypographyValue,
  presentationTheme,
  extractMarkdownSearchHeadings,
  parsePortableDocumentLinks,
  readStyle,
  readStyleOverrides,
  replaceFirstHeading,
  resolveArtBindings,
  rewriteDocumentLinkTitle,
  sourceAnchorLines,
  withAppearanceValue,
  withFrontMatterValue,
  slidePositionLayout
})
