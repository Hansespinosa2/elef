import { collectMediaReferences, renderArtBlock, renderMarkdownBlock as renderMarkdownBlockCore, renderPreviewCore } from "@elef/renderer"
import type { MarkdownBlockOptions, RenderPreviewInput } from "@elef/renderer"
import { editorChrome } from "./preview_chrome.js"
import {
  extractMarkdownSearchHeadings,
  presentationTheme,
  searchHeadingLinesFromSource
} from "@elef/work-model"

// Editor-runtime-owned composition of bare projection with editor chrome,
// so every bundle consumer (MiniRacer, workers, importmap) keeps
// byte-identical output with the previous renderer-owned entry. Renderer
// entries stay bare (no editor-runtime import); this entry is the only
// place that composes chrome. Built self-contained (format-iife,
// external: []) for MiniRacer eval; see packages/editor-runtime/build.mjs.
const renderPreview = (input?: RenderPreviewInput) => renderPreviewCore(input, { chrome: editorChrome })
const renderMarkdownBlock = (source?: string, options?: MarkdownBlockOptions) => renderMarkdownBlockCore(source, { ...options, chrome: editorChrome })
// Bare core alongside the composed block render: export flows (notably the
// PPTX model builder) that must not carry editor chrome call this member.
// Any caller-passed chrome is dropped so the core falls back to bareChrome.
const renderMarkdownBlockBare = (source?: string, options?: MarkdownBlockOptions) => {
  const bareOptions = { ...options }
  delete bareOptions.chrome
  return renderMarkdownBlockCore(source, bareOptions)
}
const MAX_MATERIALIZED_DOCUMENT_LINK_TOKENS = 10_000
const buildWorkMetadata = (
  source: string,
  options: { sourceName: string; mode: "document" | "presentation"; defaultTheme?: string; defaultTypography?: string; mediaBaseUrl?: string }
) => {
  const styleOverrides = readStyleOverrides(source)
  const theme = styleOverrides.theme ?? options.defaultTheme ?? "match"
  const typography = styleOverrides.typography ?? options.defaultTypography ?? "book"
  const documentLinkTokens = options.mode === "document"
    ? extractDocumentLinkTokens(source, MAX_MATERIALIZED_DOCUMENT_LINK_TOKENS + 1)
    : []
  const documentLinkTokensOmitted = documentLinkTokens.length > MAX_MATERIALIZED_DOCUMENT_LINK_TOKENS
  const structure = buildEditorStructure(source, options)
  const searchHeadingLines = searchHeadingLinesFromSource(source, structure)
  const searchHeadings = searchHeadingLines.map((heading) => heading.markdown).join("\n")
  const searchAliases = options.mode === "document" ? parsePortableDocumentLinks(source).aliases : []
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
    searchHeadingLines,
    searchAliases,
    documentLinkTokens: documentLinkTokensOmitted ? [] : documentLinkTokens,
    documentLinkTokensOmitted,
    styleOverrides,
    resolvedTheme,
    resolvedTypography,
    presentationTheme: presentationTheme(theme, typography),
    lineageCardHtml
  }
}
import {
  buildDocumentGraph,
  buildEditorMap,
  buildEditorStructure,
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
  sourceAnchorLines,
  withAppearanceValue,
  withFrontMatterValue
} from "@elef/work-model"
import { slidePositionLayout } from "@elef/work-model/slide-position-layout"

declare global {
  // Bundle seam for MiniRacer, workers and importmap consumers: untyped by
  // design, since only JS/Ruby read it. TypeScript consumers import the
  // package entries instead.
  var ElefRenderer: unknown
}

globalThis.ElefRenderer = Object.freeze({
  collectMediaReferences,
  renderArtBlock,
  renderMarkdownBlock,
  renderMarkdownBlockBare,
  renderPreview,
  renderPreviewCore,
  buildEditorMap,
  buildEditorStructure,
  buildWorkMetadata,
  presentationTheme,
  extractMarkdownSearchHeadings,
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
  sourceAnchorLines,
  withAppearanceValue,
  withFrontMatterValue,
  slidePositionLayout
})
