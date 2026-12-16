import { deferPaperInput } from "./paper_input.js"
/// <reference path="./vendor.d.ts" />
import { slideFrames, slidePlacement } from "./paper_slides.js"
import { tableNavigation } from "./paper_tables.js"
import { paperLayout } from "./paper_layout.js"
import { paper, paperAppearance } from "./paper.js"
import { createDocumentState } from "./document_state.js"
import { Compartment, EditorState } from "@codemirror/state"
import type { ChangeSet, Extension } from "@codemirror/state"
import { EditorView, panels, runScopeHandlers } from "@codemirror/view"
import type { ViewUpdate } from "@codemirror/view"
import { foldEffect, foldedRanges, unfoldEffect } from "@codemirror/language"
import { basicSetup } from "codemirror"
import { markdown } from "@codemirror/lang-markdown"
import { tags } from "@lezer/highlight"
import { Vim, getCM, vim } from "@replit/codemirror-vim"
import { livePreviewField, livePreviewMode, livePreviewViewExtension } from "./live_preview.js"
import { elefMath, elefSourceHighlighting } from "./source_highlighting.js"
import {
  ENABLED_STORAGE_KEY,
  ESCAPE_KEY_STORAGE_KEY,
  LINE_NUMBERS_STORAGE_KEY,
  MODE_AWARE_CURSOR_STORAGE_KEY,
  escapeKeyDisplay,
  readBoolean,
  readEscapeKey,
  readLineNumberMode,
  readMetadataVisible,
  normalizeLineNumberMode,
  vimKeyFromEvent,
  writeBoolean,
  writeMetadataVisible,
  writeValue
} from "@elef/client/vim-preferences"
import type { LineNumberMode } from "@elef/client/vim-preferences"

interface EditorSession {
  disposed?: boolean;
  replaceText(source: string): Promise<unknown>;
}

interface MediaInsertRange {
  from: number;
  to: number;
}

export interface ProjectionControllerHandle {
  flushPendingProjectionEdits?(): void;
  captureCaret?(): { blockId: string; sourceOffset: number } | null;
  restoreCaret(sourceOffset: number, preferredBlockId?: string | null): boolean;
  restoreSelection?(anchor: number, head: number, preferredBlockId: string | null): boolean;
  restoreSelections?(): void;
  applyVisualAssistInsert?(edit: {
    from: number;
    to: number;
    insert: string;
    caret: number;
    selectionBefore?: number;
    replaced?: string;
  }): boolean;
  syncActiveMathAfterCaretMove?(): void;
}

interface PendingMediaRange extends MediaInsertRange {
  collapsed: boolean;
}

interface SourceChange extends MediaInsertRange {
  insert: string;
}
import { snippetStopsField } from "./snippet_stops.js"
import { editorTabKeymap } from "./tab_keymap.js"
import { markdownSelectionWrapping } from "./markdown_wrap.js"
import { editorLineNumbers } from "./line_numbers.js"
import {
  caretAfterInsert,
  clampSelection,
  detectLineSeparator,
  diffSource,
  frontmatterRangeFor,
  frontmatterRevealAction,
  normalizeLineEndings,
  offsetSelection
} from "../../session/source_ops.js"

const VIM_ESCAPE_MODES = ["normal", "insert", "visual", "operatorPending"]
let activeEscapeKey = ""

// Shared with the live-preview suite so tests parse with the identical
// ElefMetadata block grammar the engine ships.
export const elefMetadata = {
  defineNodes: [{ name: "ElefMetadata", block: true, style: tags.processingInstruction }],
  parseBlock: [{
    name: "ElefMetadata",
    before: "FencedCode",
    parse: (context: any, line: any) => {
      if (!line.text.slice(line.pos).startsWith(":::")) return false

      context.addElement(context.elt("ElefMetadata", context.lineStart + line.pos, context.lineStart + line.text.length))
      context.nextLine()
      return true
    }
  }]
}

const theme = EditorView.theme({
  "&": {
    backgroundColor: "#11161a",
    color: "#e9eee9",
    fontSize: "0.9rem",
    minHeight: "24rem"
  },
  ".cm-scroller": {
    fontFamily: "SFMono-Regular, Consolas, Liberation Mono, monospace",
    lineHeight: "1.55",
    minHeight: "24rem",
    overflow: "auto"
  },
  ".cm-content": {
    caretColor: "#9fc5a9",
    minHeight: "24rem",
    padding: "0.75rem 0"
  },
  // CodeMirror positions multiline selection edges using line padding, not
  // content padding. Keep the text inset on the lines so the edges coincide.
  ".cm-line": { padding: "0 0.75rem" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "#9fc5a9" },
  ".cm-fat-cursor": { backgroundColor: "#9fc5a9", minWidth: "1ch" },
  ".cm-selectionBackground, ::selection": { backgroundColor: "#304047" },
  ".cm-focused": { outline: "none" },
  ".cm-gutters": { backgroundColor: "#11161a", borderRight: "1px solid #304047" },
  ".cm-activeLine": { backgroundColor: "rgba(255, 255, 255, 0.035)" },
  ".cm-activeLineGutter": { backgroundColor: "#182126" },
  ".cm-source-code-mark, .cm-source-code-mark span": { color: "#6b7872" },
  ".cm-source-code-info, .cm-source-code-info span": { color: "#d7c28e", fontWeight: "600" },
  ".cm-source-code-text, .cm-source-code-text span": { color: "#aab7b1" },
  ".cm-source-code-line": { backgroundColor: "rgba(255, 255, 255, 0.02)" },
  ".cm-source-math-mark, .cm-source-math-mark span": { color: "#6b7872" },
  ".cm-source-math-content, .cm-source-math-content span": { color: "#9fc5a9", fontStyle: "italic" }
}, { dark: true })

export const EDITOR_TARGETS = ["surface", "input", "mode", "command", "vimToggle", "escapeKey", "editingMode", "visualButton", "sourceButton", "lineNumbers", "modeAwareCursor", "metadataToggle"] as const

export class EditorEngine {
  declare view: EditorView;
  declare surfaceTarget: HTMLElement;
  declare inputTarget: HTMLTextAreaElement;
  declare modeTarget: HTMLElement;
  declare commandTarget: HTMLElement;
  declare vimToggleTarget: HTMLInputElement;
  declare escapeKeyTarget: HTMLInputElement;
  declare editingModeTarget: HTMLElement;
  declare visualButtonTarget: HTMLButtonElement;
  declare sourceButtonTarget: HTMLButtonElement;
  declare lineNumbersTarget: HTMLSelectElement;
  declare modeAwareCursorTarget: HTMLInputElement;
  declare metadataToggleTarget: HTMLButtonElement;
  declare hasSurfaceTarget: boolean;
  declare hasInputTarget: boolean;
  declare hasModeTarget: boolean;
  declare hasCommandTarget: boolean;
  declare hasVimToggleTarget: boolean;
  declare hasEscapeKeyTarget: boolean;
  declare hasEditingModeTarget: boolean;
  declare hasVisualButtonTarget: boolean;
  declare hasSourceButtonTarget: boolean;
  declare hasLineNumbersTarget: boolean;
  declare hasModeAwareCursorTarget: boolean;
  declare hasMetadataToggleTarget: boolean;
  declare editorController: EditorEngine | null;
  declare editorReady: boolean;
  declare destroyed: boolean;
  declare pendingMediaRanges: Map<number, PendingMediaRange>;
  declare nextMediaRangeId: number;
  declare vimEnabled: boolean;
  declare escapeKey: string;
  declare lineNumberMode: LineNumberMode;
  declare modeAwareCursor: boolean;
  declare metadataVisible: boolean | undefined;
  declare initialSource: string;
  declare lineSeparator: string;
  declare panelCompartment: Compartment;
  declare visualPanels: HTMLDivElement;
  declare vimCompartment: Compartment;
  declare lineNumbersCompartment: Compartment;
  declare updateVisualSurfaceGeometry: () => void;
  declare resizeObserver: ResizeObserver | null;
  declare toolbar: HTMLElement | null;
  declare handleExternalInput: () => void;
  declare handleExternalChange: () => void;
  declare handleProxyClick: () => void;
  declare handleSurfaceClick: (event: MouseEvent) => void;
  private readonly canvasLayout = new Compartment()
  declare documentExtensions: Extension[];
  declare handleFocusIn: () => void;
  declare changedSinceFocusOut: boolean;
  declare handleFocusOut: () => void;
  declare handleVimKeydown: () => void;
  declare handleEscapeTabFocus: (event: KeyboardEvent) => void;
  declare handleProxyKeydown: (event: KeyboardEvent) => void;
  declare form: HTMLFormElement | null;
  declare handleSubmit: () => void;
  declare handleFormData: (event: FormDataEvent) => void;
  declare frontmatterAutoRevealed: boolean;
  declare editingMode: string;
  declare projectionNavigationOccurred: boolean;
  declare pendingProjectionInteraction: {
    doc: EditorState["doc"];
    anchorNode: Node | null | undefined;
    anchorOffset: number | undefined;
    focusNode: Node | null | undefined;
    focusOffset: number | undefined;
  } | null;
  declare handleProjectionNavigation: (event: Event) => void;
  declare suppressSourceEditScroll: boolean;
  declare livePreviewError: string | null;
  declare session: EditorSession | null;
  declare frontmatterRange: { from: number; to: number } | null;
  declare vim: ReturnType<typeof getCM> | null;
  declare handleVimModeChange: () => void;
  declare handleVimCommandDone: () => void;
  declare syncingInput: boolean;

  constructor(readonly element: HTMLElement) {
    for (const name of EDITOR_TARGETS) {
      const find = () => element.querySelector(`[data-editor-target~="${name}"]`)
      Object.defineProperty(this, `has${name[0]?.toUpperCase()}${name.slice(1)}Target`, { get: () => Boolean(find()) })
      Object.defineProperty(this, `${name}Target`, { get: () => {
        const target = find()
        if (!target) throw new Error(`Editor mount requires ${name} target`)
        return target
      } })
    }
  }

  dispose(): void { this.disconnect() }


  connect(): void {
    this.editorController = this
    this.element.editorController = this
    this.editorReady = false
    this.destroyed = false
    this.pendingMediaRanges = new Map()
    this.nextMediaRangeId = 0
    this.vimEnabled = readBoolean(ENABLED_STORAGE_KEY)
    this.escapeKey = readEscapeKey()
    this.lineNumberMode = readLineNumberMode()
    this.modeAwareCursor = readBoolean(MODE_AWARE_CURSOR_STORAGE_KEY)
    this.metadataVisible = readMetadataVisible()
    this.initialSource = this.readInitialSource()
    this.lineSeparator = detectLineSeparator(this.initialSource)
    this.panelCompartment = new Compartment()
    this.visualPanels = document.createElement("div")
    this.visualPanels.className = "visual-engine-panels"
    this.element.appendChild(this.visualPanels)
    this.vimCompartment = new Compartment()
    this.lineNumbersCompartment = new Compartment()
    this.updateVisualSurfaceGeometry = () => this.syncVisualSurfaceGeometry()
    this.resizeObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(this.updateVisualSurfaceGeometry)
    window.addEventListener("resize", this.updateVisualSurfaceGeometry)
    this.toolbar = this.element.querySelector(".editor-toolbar")
    this.resizeObserver?.observe(this.element)
    if (this.toolbar) this.resizeObserver?.observe(this.toolbar)
    this.syncVisualSurfaceGeometry()
    this.inputTarget.addEventListener("input", this.handleExternalInput = () => this.handleExternalInputEvent())
    this.inputTarget.addEventListener("change", this.handleExternalChange = () => this.handleExternalInputEvent())
    this.inputTarget.addEventListener("click", this.handleProxyClick = () => this.focus())
    this.surfaceTarget.addEventListener("click", this.handleSurfaceClick = (event: MouseEvent) => this.focusFromSurface(event))

    this.documentExtensions = [
      this.panelCompartment.of(panels()),
      this.canvasLayout.of(livePreviewViewExtension),
      this.vimCompartment.of(this.vimEnabled ? vim() : []),
      this.lineNumbersCompartment.of(editorLineNumbers(this.lineNumberMode)),
      ...basicSetup.slice(1),
      markdownSelectionWrapping,
      editorTabKeymap,
      markdown({ extensions: [elefMetadata, elefMath] }),
      elefSourceHighlighting,
      livePreviewField,
      snippetStopsField,
      theme,
      EditorView.updateListener.of((update: ViewUpdate) => this.handleUpdate(update))
    ]
    this.view = new EditorView({
      state: createDocumentState(EditorState, this.initialSource, this.documentExtensions).state,
      parent: this.surfaceTarget
    })
    this.view.dom.setAttribute("aria-label", "Markdown source")
    this.view.dom.setAttribute("role", "textbox")
    this.view.dom.setAttribute("aria-multiline", "true")
    const labelledBy = this.surfaceTarget.getAttribute("aria-labelledby")
    if (labelledBy) this.view.dom.setAttribute("aria-labelledby", labelledBy)
    Object.defineProperties(this.surfaceTarget, {
      value: { configurable: true, get: () => this.value, set: (value: string) => this.setExternalValue(value) },
      selectionStart: { configurable: true, get: () => this.selectionStart },
      selectionEnd: { configurable: true, get: () => this.selectionEnd },
      setSelectionRange: { configurable: true, value: (anchor: number, head: number = anchor) => this.setSelectionRange(anchor, head) }
    })
    this.view.dom.addEventListener("focusin", this.handleFocusIn = () => {
      this.changedSinceFocusOut = false
    })
    this.view.dom.addEventListener("focusout", this.handleFocusOut = () => {
      if (this.changedSinceFocusOut) {
        this.changedSinceFocusOut = false
        this.dispatchFieldEvent("change")
      } else {
        this.syncInput()
      }
    })
    this.view.dom.addEventListener("keydown", this.handleVimKeydown = () => queueMicrotask(() => this.updateMode()))
    // CodeMirror arms a 2-second Tab-exit window on every Escape; a Tab
    // inside that window skips all key bindings and moves focus out. The
    // source editor never surrenders Tab, so this bubble listener (which
    // runs after CodeMirror's own content handlers armed the window) clears
    // the temporary window while leaving a deliberate Ctrl-M permanent
    // mode untouched. Keyboard users can still exit via Ctrl-M.
    this.view.dom.addEventListener("keydown", this.handleEscapeTabFocus = (event: KeyboardEvent) => {
      if (event.key === "Escape") this.suppressEscapeTabFocusWindow()
    })
    this.inputTarget.addEventListener("keydown", this.handleProxyKeydown = (event: KeyboardEvent) => this.forwardProxyKeydown(event))
    this.form = this.element.closest("form")
    this.observeProjectionNavigation()
    this.form?.addEventListener("submit", this.handleSubmit = () => {
      this.projectionController()?.flushPendingProjectionEdits?.()
      this.syncInput()
    })
    this.reportLivePreviewState(this.view.state)
    this.form?.addEventListener("formdata", this.handleFormData = (event: FormDataEvent) => {
      this.projectionController()?.flushPendingProjectionEdits?.()
      if (this.inputTarget.name) event.formData.set(this.inputTarget.name, this.sourceValue)
    })

    if (this.hasVimToggleTarget) this.vimToggleTarget.checked = this.vimEnabled
    if (this.hasEscapeKeyTarget) this.escapeKeyTarget.value = escapeKeyDisplay(this.escapeKey)
    if (this.hasLineNumbersTarget) this.lineNumbersTarget.value = this.lineNumberMode
    if (this.hasModeAwareCursorTarget) this.modeAwareCursorTarget.checked = this.modeAwareCursor
    this.applyMapping()
    this.applyLineNumbers()
    this.applyCursorStyle()
    this.bindVimEvents()
    this.setEditingMode(this.form?.dataset.editorMode || "visual", { silent: true })
    this.updateMode()
    this.collapseFrontmatter()
    this.editorReady = true
    this.element.dispatchEvent(new CustomEvent("elef:editor-ready", { detail: { editor: this }, bubbles: true }))
  }

  disconnect(): void {
    this.pendingInput?.flush()
    this.editorReady = false
    this.destroyed = true
    this.session = null
    this.pendingMediaRanges?.clear()
    this.form?.removeEventListener("submit", this.handleSubmit)
    this.stopObservingProjectionNavigation()
    this.resizeObserver?.disconnect()
    window.removeEventListener("resize", this.updateVisualSurfaceGeometry)
    this.form?.removeEventListener("formdata", this.handleFormData)
    this.inputTarget.removeEventListener("input", this.handleExternalInput)
    this.inputTarget.removeEventListener("change", this.handleExternalChange)
    this.inputTarget.removeEventListener("click", this.handleProxyClick)
    this.inputTarget.removeEventListener("keydown", this.handleProxyKeydown)
    this.surfaceTarget.removeEventListener("click", this.handleSurfaceClick)
    this.view?.dom.removeEventListener("focusin", this.handleFocusIn)
    this.view?.dom.removeEventListener("focusout", this.handleFocusOut)
    this.view?.dom.removeEventListener("keydown", this.handleVimKeydown)
    this.view?.dom.removeEventListener("keydown", this.handleEscapeTabFocus)
    this.unbindVimEvents()
    this.view?.destroy()
    this.visualPanels?.remove()
    if (this.element.editorController === this) delete this.element.editorController
  }

  toggleVim(event: Event | boolean | null | undefined): void {
    const checked = event instanceof Event ? (event.target as HTMLInputElement | null)?.checked : undefined
    const enabled = typeof checked === "boolean"
      ? checked
      : typeof event === "boolean" ? event : !this.vimEnabled
    this.setVimEnabled(enabled, { focus: true })
  }

  setVimEnabled(enabled: boolean, { focus = false }: { focus?: boolean } = {}): void {
    this.vimEnabled = Boolean(enabled)
    writeBoolean(ENABLED_STORAGE_KEY, this.vimEnabled)
    if (this.hasVimToggleTarget) this.vimToggleTarget.checked = this.vimEnabled
    this.view.dispatch({
      effects: this.vimCompartment.reconfigure(this.vimEnabled ? vim() : [])
    })
    this.applyMapping()
    setTimeout(() => {
      if (this.destroyed) return
      this.bindVimEvents()
      this.updateMode()
      if (focus) this.view.focus()
    }, 0)
  }

  captureEscapeKey(event: KeyboardEvent): void {
    const key = vimKeyFromEvent(event)
    if (!key) return

    event.preventDefault()
    event.stopPropagation()
    this.setEscapeKey(key)
  }

  setEscapeKey(key: string): void {
    this.escapeKey = key
    if (this.hasEscapeKeyTarget) this.escapeKeyTarget.value = escapeKeyDisplay(key)
    writeValue(ESCAPE_KEY_STORAGE_KEY, key)
    this.applyMapping()
  }

  clearEscapeKey(): void {
    this.setEscapeKey("")
  }

  lineNumbersChanged(event: Event): void {
    this.setLineNumberMode((event.target as HTMLSelectElement).value)
  }

  setLineNumberMode(mode: string): void {
    this.lineNumberMode = normalizeLineNumberMode(mode)
    writeValue(LINE_NUMBERS_STORAGE_KEY, this.lineNumberMode)
    this.applyLineNumbers()
  }

  modeAwareCursorChanged(event: Event): void {
    this.setModeAwareCursor((event.target as HTMLInputElement).checked)
  }

  setModeAwareCursor(enabled: boolean): void {
    this.modeAwareCursor = Boolean(enabled)
    writeBoolean(MODE_AWARE_CURSOR_STORAGE_KEY, this.modeAwareCursor)
    this.applyCursorStyle()
  }

  toggleMetadataVisibility(): void {
    if (!this.view || !this.frontmatterRange) return

    if (this.frontmatterIsFolded()) {
      this.metadataVisible = true
      this.view.dispatch({
        effects: unfoldEffect.of(this.frontmatterRange),
        selection: { anchor: this.frontmatterRange.from },
        scrollIntoView: true
      })
    } else {
      this.metadataVisible = false
      this.view.dispatch({ effects: foldEffect.of(this.frontmatterRange) })
    }
    writeMetadataVisible(this.metadataVisible)

    this.syncMetadataToggle()
    this.focus()
  }

  sync(): void {
    this.syncInput()
  }

  showVisual(event?: Event): void {
    event?.preventDefault()
    if (this.form && this.editingMode === "source" && event && "shiftKey" in event && event.shiftKey) {
      this.form.dataset.editorCanvas = "true"
    }
    this.setEditingMode("visual")
  }

  showSource(event?: Event): void {
    event?.preventDefault()
    this.setEditingMode("source")
  }

  setEditingMode(mode: string, { silent = false, restoreCaret = true }: { silent?: boolean; restoreCaret?: boolean } = {}): void {
    const nextMode = mode === "source" ? "source" : "visual"
    const previousMode = this.editingMode
    if (!silent && previousMode === nextMode) return

    const projectionController = this.projectionController()
    if (!silent && previousMode === "visual") projectionController?.flushPendingProjectionEdits?.()
    if (previousMode === "visual") this.resolveProjectionNavigation()
    // A rendered caret cannot distinguish every source position (a link
    // destination and its closing delimiter share one visible offset). Read
    // it only after the author actually navigated or edited that surface.
    const visualCaret = previousMode === "visual" && this.projectionNavigationOccurred
      ? projectionController?.captureCaret?.() : null
    const sourceOffset = visualCaret?.sourceOffset ?? this.view.state.selection.main.head
    const preferredBlockId = visualCaret?.blockId ?? null

    this.editingMode = nextMode
    const canvas = this.form?.dataset?.editorCanvas === "true" && nextMode === "visual"
    const slides = this.form?.dataset?.visualEditorKindValue === "presentation"
    const layout = canvas
      ? [paper, EditorView.lineWrapping, paperLayout, paperAppearance, tableNavigation, slides ? [slideFrames, slidePlacement] : []]
      : livePreviewViewExtension
    this.view.dispatch({ effects: [
      livePreviewMode.of(nextMode === "visual"),
      this.canvasLayout.reconfigure(layout),
      this.panelCompartment.reconfigure(panels(!canvas && nextMode === "visual"
        ? { topContainer: this.visualPanels, bottomContainer: this.visualPanels } : {}))
    ] })
    if (nextMode === "visual" && previousMode !== "visual") {
      this.projectionNavigationOccurred = false
      this.pendingProjectionInteraction = null
    }
    this.element.dataset.editorEditingMode = this.editingMode
    this.form?.setAttribute("data-editor-mode", this.editingMode)
    const modeInput = this.form?.querySelector<HTMLInputElement>('[name="editor_mode"]')
    if (modeInput) modeInput.value = this.editingMode
    if (this.hasEditingModeTarget) this.editingModeTarget.textContent = this.editingMode === "visual" ? "Visual" : "Source"
    if (this.hasVisualButtonTarget) this.visualButtonTarget.setAttribute("aria-pressed", String(this.editingMode === "visual"))
    if (this.hasSourceButtonTarget) this.sourceButtonTarget.setAttribute("aria-pressed", String(this.editingMode === "source"))
    this.syncFrontmatterVisibility()
    this.syncMetadataToggle()
    if (!silent) {
      const selectionAtModeChange = this.view.state.selection
      this.form?.dispatchEvent(new CustomEvent("elef:editor-mode-change", {
        bubbles: true,
        detail: { mode: this.editingMode, editor: this }
      }))

      requestAnimationFrame(() => {
        if (this.destroyed || this.editingMode !== nextMode) return
        if (canvas || nextMode === "source") {
          if (this.view.dom.contains(document.activeElement)) return
          // A toolbar action or file picker may set a new insertion range
          // before this frame runs. Preserve that deliberate selection.
          if (!this.view.state.selection.eq(selectionAtModeChange)) return
          // Presentation changes keep the live selection and Vim state. A
          // different native projection caret is an explicit navigation;
          // restoring the same head must not collapse a backward selection
          // or terminate a Vim operator/visual selection.
          if (sourceOffset !== this.view.state.selection.main.head) {
            this.view.dispatch({ selection: { anchor: sourceOffset } })
          }
          this.view.focus()
        } else if (restoreCaret) {
          this.projectionController()?.restoreCaret?.(sourceOffset, preferredBlockId)
        }
      })
    }
  }

  projectionController(): ProjectionControllerHandle | null {
    if (this.form?.dataset?.editorCanvas === "true") return null
    return this.form?.presentationEditorController || this.form?.visualEditorController || null
  }

  observeProjectionNavigation(): void {
    this.handleProjectionNavigation = (event: Event) => this.noteProjectionNavigation(event)
    // Existing block navigation runs during form capture. Observe on the
    // document first, independently of controller connection order.
    for (const type of ["pointerdown", "keydown", "beforeinput", "input"]) {
      document.addEventListener(type, this.handleProjectionNavigation, true)
    }
  }

  stopObservingProjectionNavigation(): void {
    for (const type of ["pointerdown", "keydown", "beforeinput", "input"]) {
      document.removeEventListener(type, this.handleProjectionNavigation, true)
    }
  }

  noteProjectionNavigation(event: Event): void {
    if (this.editingMode !== "visual" || !(event.target instanceof Element)) return
    const projection = event.target.closest(".editor-projection")
    if (!projection || !this.form?.contains(projection)) return
    if (event.type === "pointerdown" && this.selectionRangeCount > 1) {
      this.setSelectionRange(this.selectionHead)
      this.projectionController()?.restoreSelections?.()
    }
    if (event instanceof KeyboardEvent) {
      const movesSelection = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown", "Tab"].includes(event.key)
      const selectsAll = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a"
      if (!movesSelection && !selectsAll) return
    }
    this.resolveProjectionNavigation()
    if (event.type === "input") {
      // Engine-driven visual keys dispatch a synthetic input while the
      // block DOM still shows old text. Only the author's own edits count
      // as surface navigation: trusting the synthetic event reads the
      // lossy native caret over the exact engine head at mode switch and
      // can collapse a ranged selection onto a fabricated offset.
      if (!event.isTrusted) return
      this.projectionNavigationOccurred = true
      return
    }
    if (this.projectionNavigationOccurred) return
    const selection = window.getSelection()
    const before = {
      doc: this.view.state.doc,
      anchorNode: selection?.anchorNode,
      anchorOffset: selection?.anchorOffset,
      focusNode: selection?.focusNode,
      focusOffset: selection?.focusOffset
    }
    this.pendingProjectionInteraction = before
    requestAnimationFrame(() => {
      if (this.destroyed || this.pendingProjectionInteraction !== before) return
      this.resolveProjectionNavigation()
    })
  }

  resolveProjectionNavigation(): void {
    const before = this.pendingProjectionInteraction
    if (!before) return
    this.pendingProjectionInteraction = null
    const selection = window.getSelection()
    if (before.doc !== this.view.state.doc || before.anchorNode !== selection?.anchorNode ||
      before.anchorOffset !== selection?.anchorOffset || before.focusNode !== selection?.focusNode ||
      before.focusOffset !== selection?.focusOffset) {
      this.projectionNavigationOccurred = true
    }
  }

  syncVisualSurfaceGeometry(): void {
    if (!this.toolbar) return

    // Measure both boxes before touching styles. ResizeObserver can report
    // the same geometry after our own CSS-variable writes; skip that no-op
    // to avoid a needless style/layout cycle.
    const toolbarHeight = this.toolbar.getBoundingClientRect().height
    const surfaceHeight = Math.max(0, this.element.getBoundingClientRect().height - toolbarHeight)
    const toolbarValue = `${toolbarHeight}px`
    const surfaceValue = `${surfaceHeight}px`
    if (this.element.style.getPropertyValue("--editor-toolbar-height") !== toolbarValue) {
      this.element.style.setProperty("--editor-toolbar-height", toolbarValue)
    }
    if (this.element.style.getPropertyValue("--editor-surface-height") !== surfaceValue) {
      this.element.style.setProperty("--editor-surface-height", surfaceValue)
    }
  }

  private snapshot?: { doc: EditorState["doc"]; text: string }

  get value() {
    const doc = this.view.state.doc
    if (this.snapshot?.doc !== doc) this.snapshot = { doc, text: doc.sliceString(0, doc.length, "\n") }
    return this.snapshot.text
  }

  readRange(from: number, to: number): string {
    return this.view.state.doc.sliceString(from, to, "\n")
  }

  get sourceValue() {
    return this.lineSeparator === "\n" ? this.value : this.view.state.sliceDoc()
  }

  get selectionStart() {
    return this.view.state.selection.main.from
  }

  get selectionEnd() {
    return this.view.state.selection.main.to
  }

  get scrollElement() {
    return this.view.scrollDOM
  }

  get dom() {
    return this.view.dom
  }

  get vimMode() {
    return this.vim?.state?.vim?.mode || "normal"
  }

  get insertMode() {
    return !this.vimEnabled || Boolean(this.vim?.state?.vim?.insertMode)
  }

  get selectionHead(): number {
    return this.view.state.selection.main.head
  }

  get selectionRangeCount(): number {
    return this.view.state.selection.ranges.length
  }

  get selectionRanges(): Array<{ anchor: number; head: number }> {
    return this.view.state.selection.ranges.map(({ anchor, head }) => ({ anchor, head }))
  }

  replaceSelectionText(insert: string): void {
    if (this.destroyed || !this.view) return
    this.view.dispatch({
      ...this.view.state.replaceSelection(this.toEditorLineEndings(insert)),
      userEvent: "input"
    })
  }

  // Routes one visual-mode key through the live Vim machinery, mirroring
  // the vim extension's own keydown flow (vimKeyFromEvent mapping, status
  // accumulation, multiSelectHandleKey with the "user" origin). Returns
  // whether Vim consumed the key. Callers must have synced the engine
  // selection first and must restore the native caret afterwards; pure
  // motions need no re-render.
  handleVimKey(event: {
    readonly key: string
    readonly ctrlKey?: boolean | undefined
    readonly altKey?: boolean | undefined
    readonly metaKey?: boolean | undefined
    readonly shiftKey?: boolean | undefined
  }): boolean {
    const cm = this.vim
    if (!cm || this.destroyed || !this.view) return false
    const vimState = cm.state.vim as unknown as {
      status?: string
      insertMode?: boolean
      visualMode?: boolean
      expectLiteralNext?: boolean
    } | null | undefined
    if (!vimState) return false
    // The vendor types mark these two entry points unknown; the signatures
    // below are verified against the shipped bundle at runtime.
    const vimApi = Vim as unknown as {
      vimKeyFromEvent(event: KeyboardEvent, vimState: unknown): string | undefined
      multiSelectHandleKey(cm: unknown, key: string, origin: string): unknown
    }
    const key = vimApi.vimKeyFromEvent(event as KeyboardEvent, vimState)
    if (!key) return false
    vimState.status = (vimState.status || "") + key
    return Boolean(vimApi.multiSelectHandleKey(cm, key, "user"))
  }

  // Runs a genuine projection keydown through the engine's registered
  // editor-scope keymap: the same bindings, precedence, and commands source
  // mode uses. The caller syncs the engine selection from the native caret
  // first (via the selection bridge) and owns after-care — restoring the
  // native caret and refreshing the projection when the document changed.
  runKeymap(event: {
    readonly key: string
    readonly ctrlKey?: boolean | undefined
    readonly altKey?: boolean | undefined
    readonly metaKey?: boolean | undefined
    readonly shiftKey?: boolean | undefined
  }): boolean {
    if (this.destroyed || !this.view) return false
    return runScopeHandlers(this.view, event as KeyboardEvent, "editor")
  }

  get projectionPanelFocused(): boolean {
    return this.editingMode === "visual" && Boolean(this.visualPanels?.contains(document.activeElement))
  }

  focus(): void {
    this.view.focus()
  }

  setSelectionRange(anchor: number, head: number = anchor): void {
    if (this.destroyed || !this.view) return
    const { anchor: safeAnchor, head: safeHead } = clampSelection(anchor, head, this.view.state.doc.length)
    this.view.dispatch({ selection: { anchor: safeAnchor, head: safeHead } })
    this.syncInput()
  }

  replaceServerSource(source: string): void {
    if (typeof source !== "string") return

    const current = this.value
    const change = diffSource(current, source, this.lineSeparator)
    if (!change) return

    const frontmatterWasFolded = this.frontmatterIsFolded()
    this.suppressSourceEditScroll = true
    try {
      this.view.dispatch({ changes: change })
    } finally {
      this.suppressSourceEditScroll = false
    }

    if (frontmatterWasFolded && this.frontmatterRange && !this.frontmatterIsFolded()) {
      this.view.dispatch({ effects: foldEffect.of(this.frontmatterRange) })
    }
  }

  replaceRange(insert: string, from: number, to: number = from): void {
    if (this.destroyed || !this.view) return
    const editorInsert = typeof insert === "string" ? this.toEditorLineEndings(insert) : insert
    const end = caretAfterInsert(from, editorInsert)
    this.view.dispatch({
      changes: { from, to, insert: editorInsert },
      selection: { anchor: end },
      userEvent: "input"
    })
  }

  replaceRangeWithSelection(insert: string, from: number, to: number, selection: { from: number; to: number }): void {
    if (this.destroyed || !this.view) return
    const editorInsert = typeof insert === "string" ? this.toEditorLineEndings(insert) : insert
    const { anchor, head } = offsetSelection(from, selection)
    this.view.dispatch({
      changes: { from, to, insert: editorInsert },
      selection: { anchor, head },
      userEvent: "input",
      scrollIntoView: true
    })
  }

  replaceRanges(changes: SourceChange[] | null | undefined): void {
    if (this.destroyed || !this.view || !changes?.length) return
    const editorChanges = changes.map((change: SourceChange) => typeof change.insert === "string"
      ? { ...change, insert: this.toEditorLineEndings(change.insert) }
      : change)
    this.view.dispatch({ changes: editorChanges, userEvent: "input" })
  }

  attachSession(session: EditorSession | null): void {
    this.session = session || null
  }

  detachSession(session: EditorSession | null): void {
    if (!session || this.session === session) this.session = null
  }

  // Programmatic full-source commit through the bound session (P08-03).
  // Keystroke-equivalent ranged inserts stay on the adapter primitives
  // (replaceRange/replaceRanges) to preserve caret and undo granularity;
  // only whole-buffer replacements funnel here. Without a live session this
  // is the legacy direct replace; with one, stale races resolve to false
  // instead of writing. Caret defaults to the legacy end-of-document.
  commitSource(source: string, { caret }: { caret?: number | null } = {}): Promise<boolean> {
    const live = this.session && !this.session.disposed ? this.session : null
    if (!live) {
      this.replaceRange(source, 0, this.value.length)
      return Promise.resolve(true)
    }
    const caretOffset = caret === undefined ? caretAfterInsert(0, source) : caret
    return live.replaceText(source).then(
      () => {
        if (caretOffset !== null && !this.destroyed) this.setSelectionRange(caretOffset, caretOffset)
        return true
      },
      () => false
    )
  }

  trackMediaRange(range: MediaInsertRange): number {
    const id = ++this.nextMediaRangeId
    const from = Math.max(0, Math.min(range.from, this.view.state.doc.length))
    const to = Math.max(from, Math.min(range.to, this.view.state.doc.length))
    this.pendingMediaRanges.set(id, { from, to, collapsed: from === to })
    return id
  }

  consumeMediaRange(id: number): MediaInsertRange | null {
    const range = this.pendingMediaRanges.get(id)
    this.pendingMediaRanges.delete(id)
    return range ? { from: range.from, to: range.to } : null
  }

  releaseMediaRange(id: number): void {
    this.pendingMediaRanges.delete(id)
  }

  handleUpdate(update: ViewUpdate): void {
    this.reportLivePreviewState(update.state)
    if (update.selectionSet && this.projectionPanelFocused) {
      const field = document.activeElement as HTMLElement
      const { anchor, head } = update.state.selection.main
      queueMicrotask(() => {
        if (this.destroyed || !this.visualPanels.contains(field)) return
        const projection = this.projectionController()
        projection?.restoreCaret?.(head, null)
        projection?.restoreSelection?.(anchor, head, null)
        field.focus({ preventScroll: true })
      })
    }
    if (update.selectionSet) {
      this.element.dispatchEvent(new Event("elef:editor-selection-change"))
      this.revealFrontmatterOnEntry(update.state)
    }
    if (update.docChanged) {
      this.mapPendingMediaRanges(update.changes)
      this.changedSinceFocusOut = true
      this.refreshFrontmatterRange()
      this.syncFrontmatterVisibility()
      this.dispatchFieldEvent("input")
      if (this.editingMode === "source" && !this.suppressSourceEditScroll) {
        const head = update.state.selection.main.head
        const offset = this.lineSeparator === "\n"
          ? head
          : update.state.doc.sliceString(0, head, "\n").length
        this.element.dispatchEvent(new CustomEvent("elef:source-edit", {
          bubbles: true,
          detail: { offset }
        }))
      }
    }
    if (update.selectionSet || update.docChanged) this.updateMode()
    this.syncMetadataToggle()
  }

  // Hidden frontmatter reveals in place when the selection enters it and
  // refolds when the selection leaves, in source mode only. Explicit
  // visibility and visual-mode folding stay owned by
  // syncFrontmatterVisibility; this only manages the auto-revealed state.
  revealFrontmatterOnEntry(state: EditorState): void {
    if (this.editingMode !== "source" || !this.frontmatterRange) return
    const action = frontmatterRevealAction(
      state.selection.ranges,
      this.frontmatterRange,
      this.frontmatterIsFolded(),
      this.metadataVisible !== false,
      this.frontmatterAutoRevealed === true
    )
    if (action === "unfold") {
      this.frontmatterAutoRevealed = true
      this.view.dispatch({ effects: unfoldEffect.of(this.frontmatterRange) })
    } else if (action === "refold") {
      this.frontmatterAutoRevealed = false
      this.view.dispatch({ effects: foldEffect.of(this.frontmatterRange) })
    }
  }

  mapPendingMediaRanges(changes: ChangeSet): void {
    // Replacing a value for an existing Map key is safe during iteration and keeps its insertion order.
    for (const [id, range] of this.pendingMediaRanges) {
      if (range.collapsed) {
        // Left bias keeps concurrent insertions at one offset anchored before inserted text.
        // Thus uploads started at the same cursor appear in reverse completion order.
        const position = changes.mapPos(range.from, -1)
        this.pendingMediaRanges.set(id, { from: position, to: position, collapsed: true })
        continue
      }

      const from = changes.mapPos(range.from, 1)
      const to = Math.max(from, changes.mapPos(range.to, -1))
      this.pendingMediaRanges.set(id, { from, to, collapsed: from === to })
    }
  }

  reportLivePreviewState(state: EditorState): void {
    const projection = state.field(livePreviewField, false)
    if (!projection) return

    if (projection.error && projection.error !== this.livePreviewError) {
      this.livePreviewError = projection.error
      this.element.dispatchEvent(new CustomEvent("elef:live-preview-error", {
        bubbles: true,
        detail: {
          message: "Live Markdown projection is unavailable. Your source remains editable; switch to Source mode or reload to restore it."
        }
      }))
    } else if (!projection.error && this.livePreviewError) {
      this.livePreviewError = null
      this.element.dispatchEvent(new CustomEvent("elef:live-preview-recovered", { bubbles: true }))
    }
  }

  handleExternalInputEvent(): void {
    if (this.syncingInput) return
    const source = this.inputTarget.value
    if (source === this.value) return

    const selection = {
      anchor: this.inputTarget.selectionStart ?? source.length,
      head: this.inputTarget.selectionEnd ?? source.length
    }
    this.view.dispatch({
      changes: { from: 0, to: this.view.state.doc.length, insert: this.toEditorLineEndings(source) },
      selection
    })
  }

  loadDocument(source: string): void {
    this.projectionNavigationOccurred = false
    this.pendingProjectionInteraction = null
    this.frontmatterAutoRevealed = false
    const document = createDocumentState(EditorState, source, this.documentExtensions)
    this.lineSeparator = document.lineSeparator
    this.view.setState(document.state)
    this.pendingMediaRanges.clear()
    this.inputTarget.value = source
    this.syncInput()
    this.view.dispatch({ effects: this.vimCompartment.reconfigure(this.vimEnabled ? vim() : []) })
    this.applyMapping()
    this.applyLineNumbers()
    this.applyCursorStyle()
    this.bindVimEvents()
    this.refreshFrontmatterRange()
    this.setEditingMode(this.editingMode || this.form?.dataset.editorMode || "visual", { silent: true })
    this.updateMode()
    this.syncMetadataToggle()
  }

  setExternalValue(value: string): void {
    this.replaceServerSource(value)
    this.syncInput()
  }

  private pendingInput?: ReturnType<typeof deferPaperInput>

  syncInput(): void {
    this.pendingInput?.flush()
    const value = this.value
    this.syncingInput = true
    if (this.inputTarget.value !== value) this.inputTarget.value = value
    this.inputTarget.setSelectionRange(this.selectionStart, this.selectionEnd)
    this.syncingInput = false
  }

  readInitialSource(): string {
    try {
      const source = this.element.dataset.editorInitialSourceValue
      return source ? JSON.parse(source) : this.inputTarget.value
    } catch (_error) {
      return this.inputTarget.value
    }
  }

  normalizeLineEndings(value: string): string {
    return normalizeLineEndings(value)
  }

  toEditorLineEndings(value: string): string {
    const normalized = this.normalizeLineEndings(value)
    return this.lineSeparator === "\n" ? normalized : normalized.replace(/\n/g, this.lineSeparator)
  }

  dispatchFieldEvent(type: string): void {
    if (type === "input" && this.form?.dataset?.editorCanvas === "true" &&
        this.view.state.doc.length > 100_000 && this.view.hasFocus) {
      if (!this.pendingInput?.postpone()) {
        this.pendingInput = deferPaperInput(this.inputTarget, () => this.value, () => [this.selectionStart, this.selectionEnd])
        if (!this.pendingInput) this.syncInput()
      }
    } else {
      this.syncInput()
    }
    this.syncingInput = true
    try {
      this.inputTarget.dispatchEvent(new Event(type, { bubbles: true }))
    } finally {
      this.syncingInput = false
    }
  }

  focusFromSurface(event: MouseEvent): void {
    if (event.target instanceof Element && event.target.closest("button, input, select, summary, .snippet-palette")) return
    this.focus()
  }

  suppressEscapeTabFocusWindow(): void {
    // tabFocusMode is untyped on EditorView (read narrowly): -1 disabled,
    // 0 deliberate permanent mode, positive timestamp temporary window.
    const inputState = (this.view as unknown as { inputState?: { tabFocusMode?: unknown } }).inputState
    if (typeof inputState?.tabFocusMode === "number" && inputState.tabFocusMode > 0) {
      this.view.setTabFocusMode(false)
    }
  }

  forwardProxyKeydown(event: KeyboardEvent): void {
    // A visual assist can consume this field event on document capture.
    // Replaying it after the palette closes would execute the engine's
    // ordinary Tab/Enter binding as a second action.
    if (event.defaultPrevented) return
    // WebDriver and assistive tooling may still address the form field. Let
    // printable input take the native textarea path; its input event will
    // update CodeMirror without losing characters from a long fill.
    if (["Shift", "Control", "Alt", "Meta", "CapsLock"].includes(event.key)) return
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) return

    if (this.normalizeLineEndings(this.inputTarget.value) !== this.normalizeLineEndings(this.value)) this.handleExternalInputEvent()
    this.setSelectionRange(this.inputTarget.selectionStart ?? this.selectionStart, this.inputTarget.selectionEnd ?? this.selectionEnd)
    this.focus()

    const forwarded = new KeyboardEvent(event.type, {
      key: event.key,
      code: event.code,
      location: event.location,
      ctrlKey: event.ctrlKey,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      metaKey: event.metaKey,
      repeat: event.repeat,
      bubbles: true,
      cancelable: true
    })
    this.view.contentDOM.dispatchEvent(forwarded)
    event.preventDefault()
  }

  bindVimEvents(): void {
    this.unbindVimEvents()
    this.vim = this.vimEnabled ? getCM(this.view) : null
    if (!this.vim) return
    this.handleVimModeChange = () => this.updateMode()
    this.handleVimCommandDone = () => this.updateMode()
    this.vim.on("vim-mode-change", this.handleVimModeChange)
    this.vim.on("vim-command-done", this.handleVimCommandDone)
  }

  unbindVimEvents(): void {
    if (!this.vim) return
    if (this.handleVimModeChange) this.vim.off("vim-mode-change", this.handleVimModeChange)
    if (this.handleVimCommandDone) this.vim.off("vim-command-done", this.handleVimCommandDone)
    this.vim = null
  }

  updateMode(): void {
    if (!this.vimEnabled) {
      if (this.hasModeTarget) {
        this.modeTarget.textContent = "Standard"
        this.modeTarget.dataset.mode = "standard"
      }
      if (this.hasCommandTarget) this.commandTarget.textContent = ""
      this.element.dataset.editorVimEnabled = "false"
      if (this.form) this.form.dataset.editorVimEnabled = "false"
      this.element.dataset.editorMode = "standard"
      this.applyCursorStyle()
      return
    }

    const mode = this.vimMode
    const label = mode.startsWith("visual") ? "Visual" : mode === "insert" ? "Insert" : "Normal"
    if (this.hasModeTarget) {
      this.modeTarget.textContent = label
      this.modeTarget.dataset.mode = label.toLowerCase()
    }
    this.element.dataset.editorVimEnabled = "true"
    if (this.form) this.form.dataset.editorVimEnabled = "true"
    this.element.dataset.editorMode = label.toLowerCase()
    this.applyCursorStyle()
    if (this.hasCommandTarget) this.commandTarget.textContent = this.vim?.state?.vim?.status || ""
  }

  applyMapping(): void {
    try {
      if (activeEscapeKey) {
        Vim.unmap(activeEscapeKey)
        VIM_ESCAPE_MODES.forEach((mode) => Vim.unmap(activeEscapeKey, mode))
      }
      activeEscapeKey = this.escapeKey === "<Esc>" ? "" : this.escapeKey
      if (activeEscapeKey && activeEscapeKey !== "<Esc>") {
        VIM_ESCAPE_MODES.forEach((mode) => Vim.map(activeEscapeKey, "<Esc>", mode))
      }
    } catch (_error) {
      // A browser without the optional Vim engine should still have a usable editor.
    }
  }

  collapseFrontmatter(): void {
    this.refreshFrontmatterRange()
    if (!this.frontmatterRange) return

    setTimeout(() => {
      if (this.destroyed || !this.frontmatterRange) return
      this.syncFrontmatterVisibility()
      this.syncMetadataToggle()
    }, 0)
  }

  syncFrontmatterVisibility(): void {
    if (!this.view || !this.frontmatterRange) return

    // Source mode respects the global visibility preference so hiding
    // metadata on one Work hides it on the next; visual mode always folds
    // because the projection owns the surface there. Undefined means visible
    // (fresh controllers and legacy callers default to shown metadata).
    const visible = this.metadataVisible !== false
    if (this.editingMode === "source") {
      if (visible && this.frontmatterIsFolded()) {
        this.view.dispatch({
          effects: unfoldEffect.of(this.frontmatterRange)
        })
      } else if (!visible && !this.frontmatterIsFolded() && !this.frontmatterAutoRevealed) {
        this.view.dispatch({ effects: foldEffect.of(this.frontmatterRange) })
      }
    } else if (this.editingMode === "visual") {
      this.frontmatterAutoRevealed = false
      if (!this.frontmatterIsFolded()) {
        this.view.dispatch({ effects: foldEffect.of(this.frontmatterRange) })
      }
    }
  }

  refreshFrontmatterRange(): void {
    this.frontmatterRange = frontmatterRangeFor(this.value)
    this.syncMetadataToggle()
  }

  frontmatterIsFolded(): boolean {
    const frontmatterRange = this.frontmatterRange
    if (!frontmatterRange) return false

    let folded = false
    foldedRanges(this.view.state).between(frontmatterRange.from, frontmatterRange.to, (from, to) => {
      if (from === frontmatterRange.from && to === frontmatterRange.to) folded = true
    })
    return folded
  }

  syncMetadataToggle(): void {
    if (!this.hasMetadataToggleTarget) return

    const hasMetadata = Boolean(this.frontmatterRange)
    this.metadataToggleTarget.hidden = this.editingMode !== "source"
    this.metadataToggleTarget.disabled = !hasMetadata
    this.metadataToggleTarget.textContent = hasMetadata && !this.frontmatterIsFolded() ? "Hide source metadata" : "Reveal source metadata"
  }

  applyLineNumbers(): void {
    this.surfaceTarget.dataset.lineNumbers = this.lineNumberMode
    this.view.dispatch({
      effects: this.lineNumbersCompartment.reconfigure(editorLineNumbers(this.lineNumberMode))
    })
  }

  applyCursorStyle(): void {
    this.surfaceTarget.dataset.editorVimEnabled = String(this.vimEnabled)
    this.surfaceTarget.dataset.modeAwareCursor = String(this.modeAwareCursor)
    this.surfaceTarget.dataset.editorMode = this.element.dataset.editorMode || "standard"
  }
}
