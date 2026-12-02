import { collectMediaReferences, collectProjectedMediaReferences, commentSplicedPythonFenceOffsets, renderArtBlock, renderMarkdownBlock as renderMarkdownBlockCore, renderProjectedArtBlock as renderProjectedArtBlockCore, renderProjectedMarkdownBlock as renderProjectedMarkdownBlockCore, renderPreviewCore } from "@elef/renderer"
import type { MarkdownBlockOptions, RenderPreviewInput } from "@elef/renderer"
import { projectMarkdownComments } from "@elef/work-model/document-map"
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
import {
  buildDocumentGraph,
  buildEditorMap,
  buildEditorStructure as buildEditorStructureCore,
  extractDocumentLinkTokens,
  extractFirstMarkdownHeading,
  frontMatterHasKey,
  isLinkableDocumentTitle,
  linkableDocumentTitles,
  normalizeThemeValue,
  normalizeTypographyValue,
  omitMarkdownComments,
  parsePortableDocumentLinks,
  readStyle,
  readStyleOverrides,
  replaceFirstHeading,
  resolveArtBindings,
  rewriteDocumentLinkTitle,
  sourceAnchorLines,
  withAppearanceValue,
  withFrontMatterValue
} from "@elef/work-model"
import { slidePositionLayout } from "@elef/work-model/slide-position-layout"

const omitMarkdownCommentsMany = (sources: string[]) => sources.map(source => {
  try {
    return omitMarkdownComments(source)
  } catch (_error) {
    // Workspace search projects independent stored fields in one call. Fail
    // closed for a malformed field without discarding its batch siblings.
    return ""
  }
})

declare global {
  // Bundle seam for MiniRacer, workers and importmap consumers: untyped by
  // design, since only JS/Ruby read it. TypeScript consumers import the
  // package entries instead.
  var ElefRenderer: unknown
}

globalThis.ElefRenderer = Object.freeze({
  collectMediaReferences,
  collectProjectedMediaReferences,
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
