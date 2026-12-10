// Shared visual-projection key routing. Documents and presentations execute
// identical key behavior by delegating here: Vim owns unmodified keys in
// normal mode, and modified shortcuts plus Tab run through the engine's own
// keymap — the same command implementations source mode uses. Plain caret
// keys stay native so screen-dependent movement resolves against the visible
// layout, and Enter/Backspace/Delete stay with the visual structural
// handlers. This mirrors source precedence exactly (the Vim plugin handles
// keys before keymaps in the engine extension order), so visual key behavior
// cannot drift from source behavior.
import { vimPassthroughKey } from "./projection_input.js"
import { adjustTableColumnMove, skipTableDelimiterRow } from "./table_motion.js"

export interface ProjectionKeyEventLike {
  readonly key: string
  readonly isComposing: boolean
  readonly altKey: boolean
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly shiftKey: boolean
  preventDefault(): void
}

export interface PendingProjectionCaretRestore {
  sourceOffset: number
  preferredBlockId: string | null
  anchorSourceOffset?: number
  expectedActiveElementAfterBlur?: Element | null
  expectedSourceValue?: string
}

const invalidatedCaretRestores = new WeakSet<PendingProjectionCaretRestore>()
const caretRestoreFocusCleanups = new WeakMap<PendingProjectionCaretRestore, () => void>()
type OrderedListMoveHistoryEntry = { before: string; after: string; phase: "applied" | "undone" }
const orderedListMoveHistory = new WeakMap<object, OrderedListMoveHistoryEntry[]>()

type ProjectionCaretRestoreOwner<T extends PendingProjectionCaretRestore> = {
  pendingCaretRestore: T | null | undefined
  cancelPendingCaretRestoreFrame?(): void
}

export function disposeProjectionCaretRestoreFocusTracking(pending: PendingProjectionCaretRestore | null | undefined): void {
  if (!pending) return
  caretRestoreFocusCleanups.get(pending)?.()
  caretRestoreFocusCleanups.delete(pending)
}

export function observeProjectionCaretRestoreFocus(
  pending: PendingProjectionCaretRestore,
  ownerDocument: Pick<Document, "addEventListener" | "removeEventListener"> | null | undefined
): void {
  if (!ownerDocument || typeof ownerDocument.addEventListener !== "function" ||
      typeof ownerDocument.removeEventListener !== "function") return
  const onFocusIn = () => {
    invalidatedCaretRestores.add(pending)
    disposeProjectionCaretRestoreFocusTracking(pending)
  }
  caretRestoreFocusCleanups.set(pending, () => ownerDocument.removeEventListener("focusin", onFocusIn, true))
  ownerDocument.addEventListener("focusin", onFocusIn, true)
}

export function setPendingProjectionCaretRestore<T extends PendingProjectionCaretRestore>(
  owner: ProjectionCaretRestoreOwner<T>,
  pending: T | null | undefined
): void {
  if (owner.pendingCaretRestore !== pending) {
    disposeProjectionCaretRestoreFocusTracking(owner.pendingCaretRestore)
    owner.cancelPendingCaretRestoreFrame?.()
  }
  owner.pendingCaretRestore = pending
}

export function projectionCaretRestoreFocusMatches(
  pending: PendingProjectionCaretRestore,
  activeElement: Element | null
): boolean {
  const matches = !invalidatedCaretRestores.has(pending) &&
    (pending.expectedActiveElementAfterBlur === undefined || pending.expectedActiveElementAfterBlur === activeElement)
  if (!matches) disposeProjectionCaretRestoreFocusTracking(pending)
  return matches
}

export interface ProjectionKeyEditor {
  readonly value: string
  readonly selectionStart: number
  readonly selectionEnd: number
  readonly selectionHead: number
  readonly selectionRangeCount: number
  readonly selectionRanges?: Array<{ anchor: number; head: number }>
  readonly undoDepth?: number
  readonly redoDepth?: number
  readonly vimEnabled: boolean
  readonly insertMode: boolean
  readonly projectionPanelFocused?: boolean
  setSelectionRange(anchor: number, head?: number): void
  handleVimKey(event: ProjectionKeyEventLike): boolean
  runKeymap(event: ProjectionKeyEventLike): boolean
  hasOrderedListMoveContext?(): boolean
  hasOrderedListMoveContextAt?(sourceOffset: number): boolean
  hasOrderedListMoveContextInRange?(from: number, to: number): boolean
}

export interface ProjectionKeyHost {
  editorController: ProjectionKeyEditor | null | undefined
  pendingProjectionEdits: { readonly size: number } | null | undefined
  pendingCaretRestore: PendingProjectionCaretRestore | null | undefined
  suppressProjectionInput: boolean
  flushPendingProjectionEdits(): void
  restoreCaret(sourceOffset: number, preferredBlockId: string | null): boolean
  restoreSelection?(anchorSourceOffset: number, headSourceOffset: number, preferredBlockId: string | null): boolean
  refreshVimNormalCaret?(): void
  restoreSelections?(): void
  syncEngineSelectionFromCaret?(): void
  syncEngineSelectionFromProjectionRange?(): boolean
  hasProjectionRangeSelection?(): boolean
  hasProjectionOrderedListMoveContext?(): boolean
  refreshProjectionPreviewNow?(): void
  projectionSelectionMatchesEngine?(): boolean
  regionRangeForBlock?(blockId: string | null): { start: number; end: number } | null
}

function hasModifier(event: ProjectionKeyEventLike): boolean {
  return event.altKey || event.ctrlKey || event.metaKey
}

function isOrderedListMove(event: ProjectionKeyEventLike): boolean {
  return event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
    (event.key === "ArrowUp" || event.key === "ArrowDown")
}

function projectionHistoryAction(event: ProjectionKeyEventLike): "undo" | "redo" | null {
  if (event.altKey) return null
  const key = event.key.toLowerCase()
  if (Number(event.ctrlKey) + Number(event.metaKey) === 1 && key === "z") return event.shiftKey ? "redo" : "undo"
  if (event.ctrlKey && !event.metaKey && key === "y") return "redo"
  if (!event.ctrlKey && !event.metaKey && !event.shiftKey && key === "u") return "undo"
  if (event.ctrlKey && !event.metaKey && key === "r") return "redo"
  return null
}

function releasesProjectionForListHistory(
  host: ProjectionKeyHost,
  editor: ProjectionKeyEditor,
  before: string,
  after: string,
  listMove: boolean,
  action: "undo" | "redo" | null
): boolean {
  if (before === after) return false
  let history = orderedListMoveHistory.get(host) ?? []
  let changedOrderedList = false
  if (listMove) {
    const activeHistory = history.filter((entry) => entry.phase === "applied")
    activeHistory.push({ before, after, phase: "applied" })
    history = activeHistory
    changedOrderedList = true
  }
  else if (action === "undo") {
    for (let index = history.length - 1; index >= 0; index--) {
      const entry = history[index]
      if (entry?.phase === "applied" && entry.after === before && entry.before === after) {
        entry.phase = "undone"
        changedOrderedList = true
        break
      }
    }
  } else if (action === "redo") {
    for (let index = history.length - 1; index >= 0; index--) {
      const entry = history[index]
      if (entry?.phase === "undone" && entry.before === before && entry.after === after) {
        entry.phase = "applied"
        changedOrderedList = true
        break
      }
    }
  }
  const active = history.filter((entry) => entry.phase === "applied")
  const undone = history.filter((entry) => entry.phase === "undone")
  const undoDepth = editor.undoDepth ?? active.length
  const redoDepth = editor.redoDepth ?? undone.length
  const withinDepth = (entries: OrderedListMoveHistoryEntry[], depth: number) => {
    if (!Number.isFinite(depth)) return entries
    const count = Math.max(0, Math.floor(depth))
    return count === 0 ? [] : entries.slice(-count)
  }
  const retained = new Set([...withinDepth(active, undoDepth), ...withinDepth(undone, redoDepth)])
  history = history.filter((entry) => retained.has(entry))
  if (history.length) orderedListMoveHistory.set(host, history)
  else orderedListMoveHistory.delete(host)
  return changedOrderedList
}

// Ctrl/Command-C must reach the browser even when the Vim layer would
// consume it: the engine mirrors the extension's copy yield by letting this
// key fall through to native copy (the post-copy selection collapse the
// extension performs stays engine-side until the clipboard bridge lands).
function isClipboardCopy(event: ProjectionKeyEventLike): boolean {
  if (event.altKey || event.shiftKey || event.key.toLowerCase() !== "c") return false
  return (event.ctrlKey ? 1 : 0) + (event.metaKey ? 1 : 0) === 1
}

// Line-wise motions preserve the source-character column, which the table
// grid must re-pin to the cell column; every other motion lands exactly
// and must not be re-pinned, or horizontal motions freeze inside table
// cells and word motions lose their landing.
const VERTICAL_PROJECTION_KEYS = new Set(["j", "k", "ArrowUp", "ArrowDown", "+", "-", "Enter"])

function afterProjectionEngineKey(
  host: ProjectionKeyHost,
  editor: ProjectionKeyEditor,
  blockElement: Element,
  valueBefore: string,
  headBefore: number,
  vertical: boolean,
  // Vim-path ranges are engine-owned visual selections and must paint
  // end to end; keymap-path ranges (select-all) stay bridge-consumable,
  // so they keep the originating block's scope. The input bridge
  // replaces only block-scoped native ranges (the typing suites
  // enshrine block-scoped replacement), while Vim operators consume
  // the engine range directly.
  freeRange: boolean,
  releaseProjectionFocusForListMove = false,
  historyAction: "undo" | "redo" | null = null,
): void {
  let head = editor.selectionHead
  const blockId = (blockElement as HTMLElement).dataset.editorBlockId ?? null
  // A cross-block motion must not stay pinned to the originating block:
  // the point mapper prefers preferredBlockId even when the head left its
  // range, which strands the caret at the old block's edge. Drop the
  // preference when the head moved out of the originating region.
  let preferredBlockId = blockId
  if (blockId) {
    const range = host.regionRangeForBlock?.(blockId)
    if (range && (head < range.start || head > range.end)) preferredBlockId = null
  }
  // Inside Markdown tables the engine moves line-wise, which overshoots
  // into the wrong column of the next row, and delimiter rows
  // (|---|---|) have no rendered cells at all. Re-land line-wise pure
  // motions (no text change) in the same grid column, preserving the
  // anchor so Vim visual ranges survive the adjustment. Normal-mode
  // motions stay collapsed: keeping the raw delimiter landing as an
  // anchor would paint a phantom range (and flip the mode pill to
  // visual).
  if (editor.value === valueBefore && head !== headBefore) {
    const unDelim = skipTableDelimiterRow(editor.value, headBefore, head)
    const adjusted = vertical ? adjustTableColumnMove(editor.value, headBefore, unDelim) : unDelim
    if (adjusted !== head) {
      if (editor.selectionStart === editor.selectionEnd) {
        editor.setSelectionRange(adjusted, adjusted)
      } else {
        const anchor = editor.selectionStart === head ? editor.selectionEnd : editor.selectionStart
        editor.setSelectionRange(anchor, adjusted)
      }
      head = adjusted
    }
  }
  const changedOrderedList = releasesProjectionForListHistory(
    host, editor, valueBefore, editor.value, releaseProjectionFocusForListMove, historyAction
  )
  if (changedOrderedList) {
    const pending: NonNullable<ProjectionKeyHost["pendingCaretRestore"]> = {
      sourceOffset: head,
      preferredBlockId,
      expectedSourceValue: editor.value
    }
    if (editor.selectionStart !== editor.selectionEnd) {
      pending.anchorSourceOffset = head === editor.selectionEnd ? editor.selectionStart : editor.selectionEnd
    }
    setPendingProjectionCaretRestore(host, pending)
    // The preview controller defers projection replacement while an
    // editable has focus. Save the mapped source caret first, then blur the
    // active editable so the input refresh can install the reordered list.
    const ownerDocument = (blockElement as HTMLElement).ownerDocument
    const active = ownerDocument?.activeElement as HTMLElement | null | undefined
    if (active && blockElement.contains(active)) {
      active.blur?.()
      pending.expectedActiveElementAfterBlur = ownerDocument?.activeElement ?? null
      // Start observing only after the intentional blur. Any later focusin
      // records user navigation even if focus subsequently returns to the
      // same body element, preventing a delayed restore from stealing it.
      observeProjectionCaretRestoreFocus(pending, ownerDocument)
    }
  } else {
    if (!editor.projectionPanelFocused) host.restoreCaret(head, preferredBlockId)
    // A ranged main selection (Vim visual) paints on the rendered text;
    // the collapsed head above stays as the fallback when either end
    // cannot map (concealed syntax) or the host has no range support.
    if (editor.selectionStart !== editor.selectionEnd && !editor.projectionPanelFocused) {
      const anchor = head === editor.selectionEnd ? editor.selectionStart : editor.selectionEnd
      // A Vim visual range that leaves the originating block must not pin
      // either end to it: forcing the origin preference strands the head
      // at the old block's edge (the collapsed path above drops the
      // preference the same way). Either end outside the origin range
      // resolves freely, so cross-block visual ranges paint end to end.
      // Keymap ranges (select-all) keep the forced preference: the input
      // bridge replaces block-scoped native ranges.
      const range = blockId && freeRange ? host.regionRangeForBlock?.(blockId) : null
      const crossed = range && ((anchor < range.start || anchor > range.end) || (head < range.start || head > range.end))
      host.restoreSelection?.(anchor, head, crossed ? null : blockId)
    }
    // Mode switches (normal/insert/visual) rarely move the selection, so
    // the normal-mode block cannot rely on selectionchange alone.
    host.refreshVimNormalCaret?.()
    host.restoreSelections?.()
  }
  if (editor.value !== valueBefore) {
    if (!changedOrderedList) host.pendingCaretRestore = { sourceOffset: head, preferredBlockId }
    // The engine already holds the new source; the block DOM still shows
    // the old text until the refresh lands. Suppress the input
    // reconciliation for this dispatch, or it reads the stale DOM and
    // writes it back over the engine. Preview, dirty, and autosave
    // listeners still run. The flag clears synchronously in case the
    // block detached before its own input handler ran.
    host.suppressProjectionInput = true
    try {
      blockElement.dispatchEvent(new Event("input", { bubbles: true }))
    } finally {
      host.suppressProjectionInput = false
    }
    if (changedOrderedList) host.refreshProjectionPreviewNow?.()
  }
}

// Routes visual-mode keys through the live Vim machinery when Vim is active
// outside insert mode (plus Escape, which leaves insert mode, and modified
// keys, which Vim sees first exactly as in source mode). Handled keys
// preventDefault; the native caret follows the engine head synchronously,
// and source-changing commands schedule a projection refresh with caret
// restoration. Plain keys Vim declines are swallowed except
// navigation/focus keys, which keep native behavior; declined modified keys
// fall through to the shared keymap below. Returns true when Vim owned the
// key and no further handling should run.
//
// Neither router stops propagation: no window-level chord (command palette,
// desktop menu) overlaps an engine-consumed key, and CodeMirror itself only
// preventDefaults keymap-handled keys.
export function routeProjectionVimKey(
  host: ProjectionKeyHost,
  event: ProjectionKeyEventLike,
  blockElement: Element,
): boolean {
  const editor = host.editorController
  if (!editor || !editor.vimEnabled) return false
  if ((blockElement as HTMLElement).contentEditable !== "true") return false
  if (event.isComposing || isClipboardCopy(event)) return false
  const orderedListMove = isOrderedListMove(event)
  if (orderedListMove && host.hasProjectionRangeSelection?.()) {
    // Native ranges are not mirrored into the engine selection. Keep list
    // moves away from stale engine state, but let the host handle ordinary
    // projection ranges (for example, presentation block movement).
    if (host.hasProjectionOrderedListMoveContext?.() ?? true) {
      event.preventDefault()
      return true
    }
    return false
  }
  if (orderedListMove && editor.selectionRangeCount > 1) {
    // Keep an engine-owned multi-cursor selection intact. If any cursor is
    // in an ordered list, consume the chord until multi-range list moves are
    // supported; otherwise let the shared keymap handle all cursors.
    if (editor.hasOrderedListMoveContext?.()) {
      event.preventDefault()
      return true
    }
    return false
  }
  const modified = hasModifier(event)
  if (editor.insertMode && event.key !== "Escape" && !modified) return false
  if (host.pendingProjectionEdits?.size) host.flushPendingProjectionEdits()
  // The engine acts on its own selection: sync it from the native caret
  // first, or motions replay from a stale head and land apparently at
  // random. Visual ranges stay engine-owned (the sync skips them).
  host.syncEngineSelectionFromCaret?.()
  if (orderedListMove && host.projectionSelectionMatchesEngine?.() === false) {
    event.preventDefault()
    return true
  }
  const valueBefore = editor.value
  const headBefore = editor.selectionHead
  if (!editor.handleVimKey(event)) {
    if (modified || vimPassthroughKey(event.key)) return false
    event.preventDefault()
    return true
  }
  event.preventDefault()
  afterProjectionEngineKey(
    host, editor, blockElement, valueBefore, headBefore,
    !modified && VERTICAL_PROJECTION_KEYS.has(event.key), true, false, projectionHistoryAction(event)
  )
  return true
}

// Routes modified shortcuts and Tab through the engine's registered keymap —
// history, word/line motion, deletion, line move/copy, and structural
// commands — so visual mode executes the same implementations as source
// mode. Native undo/redo in particular must never run against projection
// content. Plain keys and panel-anchored shortcuts keep native behavior;
// unbound Alt combinations (composed characters) fall through to native
// automatically. Returns true when the keymap owned the key.
export function routeProjectionKeymapKey(
  host: ProjectionKeyHost,
  event: ProjectionKeyEventLike,
  blockElement: Element,
): boolean {
  const editor = host.editorController
  if (!editor) return false
  if ((blockElement as HTMLElement).contentEditable !== "true") return false
  if (event.isComposing) return false
  const modified = hasModifier(event)
  const multipleEdit = editor.selectionRangeCount > 1 && ["Backspace", "Delete", "Enter"].includes(event.key)
  if (!modified && event.key !== "Tab" && !multipleEdit) return false
  if (host.pendingProjectionEdits?.size) host.flushPendingProjectionEdits()
  let orderedListMoveWithContext = false
  let projectionRangeSynced = false
  if (isOrderedListMove(event)) {
    if (host.hasProjectionRangeSelection?.()) {
      if (host.hasProjectionOrderedListMoveContext?.() !== false ||
          !host.syncEngineSelectionFromProjectionRange?.()) {
        event.preventDefault()
        return true
      }
      projectionRangeSynced = true
    }
    if (editor.selectionRangeCount > 1) {
      orderedListMoveWithContext = Boolean(editor.hasOrderedListMoveContext?.())
      if (orderedListMoveWithContext) {
        event.preventDefault()
        return true
      }
    } else if (!projectionRangeSynced) {
      host.syncEngineSelectionFromCaret?.()
      if (host.projectionSelectionMatchesEngine?.() === false) {
        event.preventDefault()
        return true
      }
      orderedListMoveWithContext = Boolean(editor.hasOrderedListMoveContext?.())
    }
  }
  const valueBefore = editor.value
  const headBefore = editor.selectionHead
  if (!editor.runKeymap(event)) return false
  event.preventDefault()
  afterProjectionEngineKey(
    host, editor, blockElement, valueBefore, headBefore,
    !modified && VERTICAL_PROJECTION_KEYS.has(event.key), false, orderedListMoveWithContext, projectionHistoryAction(event)
  )
  return true
}
