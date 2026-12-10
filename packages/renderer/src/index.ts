export {
  bareChrome,
  commentSplicedPythonFenceOffsets,
  collectMediaReferences,
  collectProjectedMediaReferences,
  renderArtBlock,
  renderMarkdownBlock,
  renderProjectedArtBlock,
  renderProjectedMarkdownBlock,
  renderPreviewCore,
  staticPythonFenceLinesForBlock
} from "./renderer.js"
export { analyzeArtList, markdownBoundaryMap, resolveArtBindings, ART_DIAGNOSTICS } from "./art_source.js"
export type { ArtBindings, ArtBoundaryMap, ArtListAnalysis } from "@elef/work-model"
export { buildEditorMap, buildEditorStructure } from "./document_map.js"
export type { RendererEditorMapOptions } from "./document_map.js"
export { renderSourceProjection } from "./source_projection.js"
export type { ProjectionNode, SourceProjection } from "./source_projection.js"
export type {
  ClientPreviewInput,
  ClientPreviewOutput,
  ClientPreviewStyle,
  DocumentLinkResolver,
  MarkdownBlockOptions,
  MediaMap,
  MediaMapEntry,
  PreviewStyleOverrides,
  RendererChrome,
  RenderPreviewInput,
  RenderPreviewOptions,
  RenderPreviewOutput
} from "./renderer.js"
