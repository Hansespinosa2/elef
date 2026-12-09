import type { Application } from "@hotwired/stimulus";

declare global {
  interface DocumentPagesControllerHandle {
    flushForPrint?(): void;
    freezeForPrint?(options?: { armInteractionRecovery?: boolean }): void;
    unfreezeForPrint?(options?: { replayPending?: boolean }): void;
    armPrintInteractionRecovery?(): void;
  }

  interface Element {
    documentPagesController?: DocumentPagesControllerHandle | null | undefined;
  }

  interface Window {
    Stimulus?: Application | undefined;
    __elefPerformanceTestHooks?:
      | { interactive(): void; ready(removed: unknown): void }
      | undefined;
  }

  var Stimulus: Application | undefined;

  var __elefE2EControllerErrors: Array<Record<string, string>> | undefined;
  var __elefPreviewTrace: unknown[] | undefined;
  var __elefPresentationTestHooks: unknown;
  var __elefPrintResult: { native: boolean; kind?: string; mode?: string } | undefined;
}

export {};
