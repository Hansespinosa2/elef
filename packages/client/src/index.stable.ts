// Stable-profile barrel: the full client surface except the slices the
// Stable desktop profile excludes (D1 true exclusion): the document graph
// (graph/*), the slide overview, the document visual editor, and the
// presentation visual editor. Presenting, source editing, library, export,
// settings, and sessions stay. The desktop Stable build resolves the bare
// "@elef/client" specifier to the dist entry built from here; importing an
// excluded export from the Stable editor-runtime build fails that build.
export { ADAPTER_METHODS, assertEditorAdapter } from "./session/editor_adapter.js";
export { createSaveFlow } from "./session/save_flow.js";
export { createTitleSaveFlow } from "./session/title_save_flow.js";
export { createWorkSession } from "./session/work_session.js";
export type { WorkSessionTransport } from "./session/work_session.js";
export type { SessionSnapshotNotification, SessionStatus, WorkSession } from "./session/work_session.js";
export { createPortSession } from "./session/port_session.js";
export {
  caretAfterInsert,
  clampSelection,
  detectLineSeparator,
  diffSource,
  frontmatterRangeFor,
  normalizeLineEndings,
  offsetSelection,
  toEditorLineEndings,
} from "./session/source_ops.js";
export { mountElef } from "./application/shell.js";
export { mountNewWorkMenu } from "./application/new_work_menu_mount.js";
export type { NewWorkMenuHandle } from "./application/new_work_menu_mount.js";
export { isSettingsRoute, isWorkRoute, parseLibraryRoute, parseSettingsRoute, parseWorkRoute } from "./application/router.js";
export type { SettingsRoute, WorkRoute, WorkView } from "./application/router.js";
export { CREATE_WORK_EVENT } from "./features/library/LibraryApp.js";
export { isDefaultWorkTitle, nextDefaultWorkTitle } from "./features/library/default_titles.js";
export { NewWorkMenu } from "./features/library/NewWorkMenu.js";
export type { NewWorkMenuProps } from "./features/library/NewWorkMenu.js";
export { CommandPalette } from "./features/library/CommandPalette.js";
export type { PaletteMode } from "./application/types.js";
export {
  PALETTE_ACTION_IDS,
  RESERVED_WEB_CHORDS,
  SHORTCUT_ACTIONS,
  chordDisplay,
  eventMatchesChord,
  shortcutById,
} from "./features/shortcuts/shortcuts.js";
export type { ShortcutAction, ShortcutChord, ShortcutKeyEvent } from "./features/shortcuts/shortcuts.js";
export { createPresentationNavigation, presentationActionForKey } from "./features/presentation/navigation.js";
export { attachCanvasScaling, PresentationController, mountPresentation } from "./features/presentation/presentation.js";
export { exportPptxModel, downloadBlob, dataUriToBlob } from "./features/export/pptx.js";
export { EXPORT_FORMATS, exportFormatsFor, exportFormatById } from "./features/export/registry.js";
export { ExportMenu, exportMenuOptionsFor, mountExportMenu } from "./features/export/ExportMenu.js";
export type {
  ExportDelivery,
  ExportEdition,
  ExportMenuEditionSeams,
  ExportMenuFormat,
  ExportMenuHandle,
  ExportMenuOption,
  ExportMenuProps,
} from "./features/export/ExportMenu.js";
export {
  ALL_PRINT_MARKERS,
  DOCUMENT_PRINT_GEOMETRY,
  PRESENTATION_PRINT_GEOMETRY,
  PRINT_DOCUMENT_MARKER,
  PRINT_MARKER,
  PRINT_PAGE_SIZE_STYLE_ID,
  PRINT_PRESENTATION_MARKER,
  clearPrintPageSizeStyle,
  pausePrintVideos,
  printMarkerClasses,
  printPageSizeCss,
  printWorkKindForSourceFile,
  suggestedPdfFilename,
  syncPrintPageSizeStyle,
} from "./features/export/print.js";
export type { DesktopPrintRequest, PrintDeliveryMode, PrintWorkKind } from "./features/export/print.js";
export {
  presentationBlockAttributes,
  presentationBlockControls,
  presentationEmptyBlock,
  presentationEmptySlide,
  presentationRoot,
  presentationSlideBlock,
  presentationSlideFrame,
  presentationSlideToolbar,
} from "./features/presentation/chrome.js";
export { SettingsApp } from "./features/settings/SettingsApp.js";
export { VimSettings, mountVimSettings } from "./features/settings/VimSettings.js";
export type { VimEditorBridge, VimSettingsProps } from "./features/settings/VimSettings.js";
export type {
  AuthoringSeam,
  CardAction,
  ElefMountOptions,
  ElefShell,
  LibraryFilter,
  LibraryOperation,
  LibraryPaletteCommand,
  LibraryPaletteSeam,
  NoticeTone,
  UpdaterSeam,
  UpdaterStatus,
} from "./application/types.js";
export type { AuthoringRegistries, AuthoringRegistryTransport } from "./features/settings/authoringRegistry.js";
export type { ElefHost } from "@elef/contracts";
export { appendPageFragment } from "./features/document/page_fragments.js";

export { setupAppToolbar } from "./application/app_toolbar.js";
