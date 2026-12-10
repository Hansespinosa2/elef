import type { ElefError } from "./errors.js";
import type { WorkId, WorkKind, WorkspaceId } from "./ids.js";

export interface PersistenceBaseline {
  revision: string;
}

export interface WorkSummary {
  id: WorkId;
  workspaceId: WorkspaceId;
  title: string;
  kind: WorkKind;
  // ISO-8601 last-modified timestamp for library card metadata. Optional in
  // the type for backward compatibility; every adapter populates it and the
  // conformance suite asserts its presence.
  updatedAt?: string;
  // Host-provided source revision for derived previews. It must change when
  // saved content changes, even when two writes share one timestamp tick.
  previewVersion?: string;
  // Optional native-library binding. Switchable local roots use this to
  // reject reads that outlive the Work summary that initiated them.
  libraryGeneration?: number;
  // Non-blocking library notices for the card (name/path notices). Optional
  // in the type; every adapter populates it (possibly empty) and the
  // conformance suite asserts its presence.
  warnings?: readonly string[];
}

export interface WorkSnapshot extends WorkSummary {
  text: string;
  baseline: PersistenceBaseline;
  // False only when a host can identify the current source revision but must
  // not load its content (for example, an oversized external edit).
  textAvailable?: boolean;
  // Host sessions may report the disk filename for file-backed work and mark
  // a snapshot as removed when its source file disappears.
  sourceFile?: string;
  removed?: boolean;
}

export type TextChange = { from: number; to: number; insert: string };

export type SaveResult =
  | { kind: "saved"; baseline: PersistenceBaseline }
  | { kind: "conflict"; current: WorkSnapshot };

export type FlushResult =
  | { kind: "clean" | "saved"; baseline: PersistenceBaseline }
  | { kind: "conflict"; current: WorkSnapshot }
  | { kind: "failed"; error: ElefError };

export type SessionStatus =
  | { kind: "clean" | "dirty" | "saving" }
  | { kind: "error"; error: ElefError };

export interface WorkSession {
  readonly workId: WorkId;
  readonly kind: WorkKind;
  /** True while an asynchronous editor adapter is applying a local edit. */
  readonly hasPendingEditorEdits: boolean;
  getText(): string;
  /** Apply a local edit; await before flushing when the host editor is asynchronous. */
  applyLocalChange(change: TextChange): Promise<void>;
  /** Replace the editor text; await before flushing when the host editor is asynchronous. */
  replaceText(text: string): Promise<void>;
  /** Wait until editor adapter writes already started have settled. */
  waitForPendingEdits(): Promise<void>;
  onExternalChange(h: (snapshot: WorkSnapshot) => void): () => void;
  onStatus(h: (status: SessionStatus) => void): () => void;
  /**
   * Persist the current text. The result describes the persistence attempt(s)
   * joined by this call; edits made after their snapshot is selected may leave
   * the session dirty. Before a destructive final flush, hosts must block new
   * edits, await edits already started, and keep input blocked through dispose;
   * a clean status alone does not mean the editor is quiescent.
   */
  flush(): Promise<FlushResult>;
  dispose(): void;
}
