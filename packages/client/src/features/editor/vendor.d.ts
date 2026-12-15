/// <reference path="./vendor_modules.d.ts" />
import type { EditorEngine } from "./engine.js";
import type { ProjectionControllerHandle } from "./engine.js";
import type { PresentationEditor } from "../presentation/editor.js";

export interface ElefPreviewControllerHandle {
  projectionFresh?: boolean;
  refreshNow?(): void;
  refresh?(): Promise<unknown>;
  finishEditing?(): boolean;
  freezeForPrint?(options?: { armInteractionRecovery?: boolean }): void;
  unfreezeForPrint?(options?: { replayPending?: boolean }): void;
  armPrintInteractionRecovery?(): void;
}

declare global {
  interface Element {
    editorController?: EditorEngine | null | undefined;
    previewController?: ElefPreviewControllerHandle | null | undefined;
    visualEditorController?: ProjectionControllerHandle | null | undefined;
    presentationEditorController?: PresentationEditor | null | undefined;
  }
  var mermaid: { initialize(config: unknown): void; render(id: string, source: string): Promise<{svg: string}>; run(options: {nodes: unknown; suppressErrors?: boolean}): Promise<void> } | undefined;
}

