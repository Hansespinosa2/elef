// Barrel uses self-referential bare specifiers (never relative imports) so
// the browser can load the built dist entry through the importmap, which does
// not rewrite relative module specifiers. Node and esbuild resolve the same
// specifiers through the package exports map.
export {
  buildEditorMap,
  buildEditorStructure,
  buildNewWorkSource,
  frontMatterHasKey,
  initialFrontMatter,
  omitMarkdownComments,
  isExecutablePythonFence,
  MARGIN_SETTING_KEYS,
  METADATA_BOOLEAN_VALUES,
  METADATA_TOP_LEVEL_KEYS,
  metadataValueChoices,
  normalizeThemeValue,
  normalizeTypographyValue,
  parsePythonFenceInfo,
  POSITION_VOCABULARY,
  presentationTheme,
  PRESENTATION_THEMES,
  projectMarkdownComments,
  readStyle,
  readStyleOverrides,
  replaceFirstHeading,
  sourceAnchorLines,
  THEME_VALUES,
  TYPOGRAPHY_VALUES,
  withAppearanceValue,
  withFrontMatterValue
} from "@elef/work-model/document-map"
export type {
  EditorMapOptions,
  EditorMap,
  EditorStructure,
  EditorStyle,
  FrontMatter,
  MapArtDiagnostic,
  MapBlock,
  MapBlockArt,
  MapDirective,
  MapRegion,
  MapSlide,
  MarginSettings,
  ParsedBlock,
  ParsedSlide,
  PresentationTheme,
  PythonFenceInfo,
  SlideMetadata,
  SourceLine,
  SourcePosition,
  SourceRange
} from "@elef/work-model/document-map"
export {
  addSlide,
  blockOperationRange,
  blockOperationStart,
  deleteSlide,
  directiveLineSpan,
  exciseRange,
  exciseRanges,
  expandSnippet,
  insertAlignDirective,
  insertBlock,
  mediaInsertText,
  moveBlock,
  moveSlide,
  parseAlignment,
  removeBlock
} from "@elef/work-model/document-transforms"
export type {
  AlignInsertion,
  Alignment,
  BlockOperationSpan,
  CaretRange,
  DirectiveLineSpan,
  RangeExcision,
  SnippetExpansion,
  SnippetStop,
  TransformBlock,
  TransformDirective,
  TransformMap,
  TransformRange,
  TransformSlide
} from "@elef/work-model/document-transforms"
export {
  buildDocumentGraph,
  createDocumentLinkResolver,
  extractDocumentLinkTitles,
  extractDocumentLinkTokens,
  isLinkableDocumentTitle,
  linkableDocumentTitles,
  parseDocumentLinkAt,
  parsePortableDocumentLinks,
  rewriteDocumentLinkTitle
} from "@elef/work-model/document-links"
export {
  extractFirstMarkdownHeading,
  extractMarkdownSearchHeadingLines,
  extractMarkdownSearchHeadings,
  extractMarkdownSearchProjection,
  searchHeadingLinesFromSource,
  searchHeadingsFromStructure
} from "@elef/work-model/heading"
export type { SearchHeadingLine } from "@elef/work-model/heading"
export type { CompactSearchHeadingProjection } from "@elef/work-model/heading"
export type { SearchHeadingOffsetCheckpoint } from "@elef/work-model/heading"
export type {
  DocumentGraph,
  DocumentGraphEdge,
  DocumentGraphNode,
  DocumentLinkToken,
  LinkableDocument,
  PortableDocumentLinks,
  ResolvedDocument
} from "@elef/work-model/document-links"
export {
  analyzeArtList,
  ART_DIAGNOSTICS,
  markdownBoundaryMap,
  resolveArtBindings
} from "@elef/work-model/art-source"
export type {
  ArtMarkdownParser,
  ArtMarkdownToken,
  ArtBinding,
  ArtBindings,
  ArtBoundaryMap,
  ArtDiagnostic,
  ArtDiagnosticCode,
  ArtDirective,
  ArtListAnalysis,
  ArtListRange,
  ArtSourceRange,
  ArtTargetLines
} from "@elef/work-model/art-source"
export { mathSourceAt, scanMathSource, sourceIsEscaped } from "@elef/work-model/math-source"
export type { MathSource } from "@elef/work-model/math-source"
export {
  NON_TRAILING_BOTTOM_WARNING,
  slidePositionClasses,
  slidePositionLayout
} from "@elef/work-model/slide-position-layout"
export type {
  SlideBlockEntry,
  SlideBottomEntry,
  SlideMiddleEntry,
  SlidePositionBlock,
  SlidePositionEntry,
  SlidePositionLayout
} from "@elef/work-model/slide-position-layout"
