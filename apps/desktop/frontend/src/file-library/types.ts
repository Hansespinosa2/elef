import type {
  AuthoringRegistries,
  AuthoringRegistryTransport,
  DesktopPrintRequest,
  ElefHost,
  GraphController,
  GraphData,
  LibraryOperation,
  UpdaterSeam,
  WorkSession,
  WorkSessionTransport
} from "@elef/client"
import type { WorkSummary } from "@elef/contracts"

export interface WorkFolder {
  id: string;
  name: string;
  source: string;
  source_file: string;
  content_hash: string;
  notices: string[];
  kind?: string;
  title?: string;
  library_generation?: number;
}

export interface DesktopLibraryConfig {
  schema_version: number;
  theme: string;
  typography: string;
  hotkeys: Record<string, string>;
}

export interface DesktopLibraryHost extends ElefHost {
  noteListedWorkFolders(workFolders: WorkFolder[]): void;
  noteRootChanging(): void;
  noteRootChanged(libraryGeneration: number): void;
  noteRootChangeCancelled(): void;
}

export interface DesktopLibraryEvent {
  type: LibraryOperation;
  work: WorkSummary;
  detail?: unknown;
}

export interface FileLibraryStatus {
  root: string;
  library_generation: number;
  config?: DesktopLibraryConfig;
  config_notice?: string;
  work_folders: WorkFolder[];
}

export interface ImportedWork {
  work_folder: WorkFolder;
  replaced: boolean;
  name_collision: boolean;
}

export interface DesktopPreviewControllerHandle {
  active: boolean;
  requestId: number;
  timer: ReturnType<typeof setTimeout> | null;
  requestController: AbortController | null;
  pendingProjection: unknown | null;
  pendingRefreshWhileFrozen: boolean;
  projectionFresh: boolean;
  flushForPrint?(): Promise<boolean>;
  finishEditing?(): boolean;
  applyPendingProjection?(): void;
  refresh(requestId?: number): Promise<unknown>;
  freezeForPrint?(options?: { armInteractionRecovery?: boolean }): void;
  unfreezeForPrint?(options?: { replayPending?: boolean }): void;
  armPrintInteractionRecovery?(): void;
}

export type DesktopEditorForm = HTMLFormElement & {
  previewController?: DesktopPreviewControllerHandle | null | undefined;
};

export interface DesktopFileLibrary {
  getLibraryStatus(): Promise<FileLibraryStatus | null>;
  listWorkFolders(): Promise<WorkFolder[]>;
  chooseLibraryRoot(): Promise<FileLibraryStatus | null>;
  renameWorkFolder(id: string, name: string, libraryGeneration: number): Promise<WorkFolder>;
  exportElef(id: string): Promise<boolean>;
  exportPptx(id: string, input: { title: string; source: string; libraryGeneration: number }): Promise<boolean>;
  printWork(request?: DesktopPrintRequest): Promise<boolean>;
  exportDiagnostics(): Promise<boolean>;
  importElef(): Promise<ImportedWork | null>;
  importOpenedElef(): Promise<ImportedWork | null>;
  resolveImportConflict(resolution: string): Promise<ImportedWork | null>;
  pendingOpenedElefCount(): Promise<number>;
  confirmAppReady(): Promise<boolean>;
  confirmDiscardUnsavedChanges(): Promise<boolean>;
  readDocumentGraph(): Promise<unknown>;
}

export interface DesktopFeatures {
  visualEditing?: boolean;
  presentationEditing?: boolean;
  slideOverview?: boolean;
  documentGraph?: boolean;
  documentLinks?: boolean;
}

export interface DesktopPreviewContext {
  kind: "document" | "presentation";
  title: string;
  workId: string;
  mediaBaseUrl: string;
  documentNodes: unknown[];
}

export interface DesktopPreviewTrace {
  readonly [key: string]: unknown;
}

export interface DesktopFetchTransport {
  fetchImpl: typeof fetch;
  readTrace(): DesktopPreviewTrace[];
}

export interface DesktopPreviewTransportOptions {
  renderer: {
    warmup(): Promise<unknown>;
    renderMarkdownBlock(source: string): Promise<string>;
  };
  getContext(source: string): Promise<DesktopPreviewContext>;
}

export interface DesktopUpdate {
  version: string;
  dispose(): Promise<void>;
}

export interface DesktopUpdateRuntime {
  armPendingUpdate(
    update: DesktopUpdate,
    options: { onProgress(event: { event: string; data: { chunkLength: number; contentLength?: number } }): void }
  ): Promise<boolean>;
  peekArmedUpdate(): DesktopUpdate | null;
  takeArmedUpdate(): DesktopUpdate | null;
  installPendingUpdate(update: DesktopUpdate, options: Record<string, unknown>): Promise<boolean>;
}

export interface DesktopCurrentWindow {
  close(): void | Promise<void>;
  destroy(): Promise<void>;
  onCloseRequested(handler: (event: { preventDefault(): void }) => unknown): Promise<() => void>;
  setFullscreen(fullscreen: boolean): Promise<void>;
}

export interface DesktopBootstrapSteps {
  initialize(): Promise<void>;
  waitForPaint(): Promise<unknown>;
  markInteractive(): void;
  waitForEditor(): Promise<void>;
  confirmReady(): Promise<void>;
}

export interface DesktopCloseOptions {
  isDirty(): boolean;
  flushForClose(): Promise<unknown>;
  close(): void | Promise<void>;
  confirmDiscard?: () => Promise<boolean>;
  onError(error: unknown): void;
  updateRuntime: DesktopUpdateRuntime | null;
  setClosing(closing: boolean): void;
}

export interface DesktopIdleUpdateCheck {
  schedule(delayMs: number): void;
  resume(): Promise<unknown>;
  cancel(): void;
}

export interface DesktopDocumentGraphRuntime {
  build(input: unknown): Promise<GraphData>;
  createCache(load: () => Promise<GraphData>): {
    get(): Promise<GraphData>;
    invalidate(): void;
  };
  renderGraphView(root: HTMLElement, graph: GraphData): void;
  GraphController: new (
    root: HTMLElement,
    graph: GraphData,
    options: { onOpenWork(id: string): void }
  ) => GraphController;
}

export interface DesktopPresentationEditorRuntime {
  mount(form: HTMLElement): DesktopPresentationEditorHandle;
}

export interface DesktopPresentationEditorHandle {
  destroy(): void;
}

export interface DesktopPlatform {
  fileLibrary: DesktopFileLibrary;
  createLibraryHost(initialStatus: FileLibraryStatus | null): DesktopLibraryHost;
  listen(
    event: string,
    handler: (event: { payload: string }) => void
  ): Promise<() => void> | (() => void);
  getCurrentWindow(): DesktopCurrentWindow;
  getAppVersion?(): Promise<string>;
  completeBootstrap(steps: DesktopBootstrapSteps): Promise<void>;
  createCloseFlow(options: DesktopCloseOptions): (event: { preventDefault(): void }) => unknown;
  createTransportAdapter(options: { onConflict(event: Parameters<WorkSession["handleConflict"]>[0]): void }): DesktopTransportAdapter;
  installFetchTransport(options: DesktopPreviewTransportOptions): DesktopFetchTransport;
  mediaUrlsForWorkFolder(workFolder: Pick<WorkFolder, "id" | "library_generation">): {
    assetBaseUrl: string;
    previewUrl: string;
    uploadUrl: string;
  };
  checkForUpdate(): Promise<DesktopUpdate | null>;
  createIdleUpdateCheck(check: () => Promise<unknown>, isBusy: () => boolean): DesktopIdleUpdateCheck;
  desktopAuthoringRegistry(): AuthoringRegistries;
  loadDesktopAuthoringRegistry(): Promise<AuthoringRegistries>;
  quietSavePolicy: { saveDelay: number; externalPollMs: number; snapshotIntervalMs: number };
  registerEditorRuntime(fetchImpl?: typeof fetch): Promise<void>;
  authoringTransport: AuthoringRegistryTransport;
  updaterSeam?: UpdaterSeam;
  recordBootstrapFailure?(): void;
  profile?: "dev" | "stable";
  features?: DesktopFeatures;
  featureFlags?: Record<string, boolean>;
  documentGraphRuntime?: DesktopDocumentGraphRuntime | null;
  presentationEditorRuntime?: DesktopPresentationEditorRuntime | null;
  updateEnabled?: boolean;
  updateRuntime?: DesktopUpdateRuntime | null;
}

export interface DesktopTransportAdapter extends Omit<WorkSessionTransport, "saveSource"> {
  readWorkFolder(id: string): Promise<WorkFolder>;
  activateWorkFolder(workFolder: WorkFolder, requestedId?: string): void;
  saveSource: WorkSessionTransport["saveSource"] & (
    (id: string, source: string) => Promise<{ content_hash: string; source?: unknown; snapshot?: unknown }>
  );
}
