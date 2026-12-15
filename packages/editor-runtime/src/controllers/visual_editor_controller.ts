import { Controller } from "@hotwired/stimulus"
import { DocumentEditor } from "@elef/client"
import { asEditorSeam, editorFor } from "../lib/editor_controller_lookup.js"
import { mountHostEditActions } from "../lib/edit_actions_host.js"
import { enableVisualModeAfterPreview, enableVisualModeFromInstalledPreview } from "../lib/editor_view.js"
import { documentEditorDeps } from "../lib/presentation_editor_host.js"
import type { EditActionsMount } from "@elef/client"

// Thin host adapter: all document visual-editing behavior lives in the
// client DocumentEditor feature. This controller only wires Stimulus targets,
// values, host lookups, and action bindings to it.
export default class extends Controller {
  static targets = ["projection"]
  static values = { kind: String, focusTitle: Boolean }

  declare editor: DocumentEditor
  declare hasProjectionTarget: boolean
  declare projectionTarget: HTMLElement
  declare kindValue: string
  declare focusTitleValue: boolean
  declare editActions: EditActionsMount | null

  connect() {
    this.editor = new DocumentEditor({
      element: this.element,
      projection: this.hasProjectionTarget ? this.projectionTarget : null,
      kind: this.kindValue,
      focusTitle: this.focusTitleValue,
      lookupEditor: (element) => asEditorSeam(editorFor(element)),
      afterPreview: (element, detail) => enableVisualModeAfterPreview(element, detail),
      restorePreviewToggle: (element) => enableVisualModeFromInstalledPreview(element),
      deps: documentEditorDeps()
    })
    this.element.visualEditorController = this
    this.editor.connect()
    this.editActions = mountHostEditActions(this.element, () => this.editor?.editorController ?? null, this.editor)
  }

  disconnect() {
    this.editActions?.dispose()
    this.editActions = null
    this.editor?.disconnect()
    if (this.element.visualEditorController === this) delete this.element.visualEditorController
  }

  // Desktop switches work kinds without remounting the form; push the host
  // value into the live feature so document key handling follows the work.
  kindValueChanged() {
    this.editor?.setKind?.(this.kindValue)
  }

  blockFocus() {
    this.editor.blockFocus()
  }

  blockBlur() {
    this.editor.blockBlur()
  }

  projectionInput(event: InputEvent) {
    this.editor.projectionInput(event)
  }

  projectionKeydown(event: KeyboardEvent) {
    this.editor.projectionKeydown(event)
  }

  alignmentChanged(event: Event) {
    this.editor.alignmentChanged(event)
  }

  positionControlOpened(event: Event) {
    this.editor.positionControlOpened(event)
  }

  positionControlKeydown(event: KeyboardEvent) {
    this.editor.positionControlKeydown(event)
  }

  // Host-owned editor surface: flush, caret capture/restore through the
  // shared feature; the implementation lives in the client.
  flushPendingProjectionEdits() {
    this.editor.flushPendingProjectionEdits()
  }

  captureCaret() {
    return this.editor.captureCaret()
  }

  restoreCaret(sourceOffset: any, preferredBlockId: any) {
    return this.editor.restoreCaret(sourceOffset, preferredBlockId)
  }

  restoreSelection(anchor: number, head: number, preferredBlockId: string | null) {
    return this.editor.restoreSelection(anchor, head, preferredBlockId)
  }

  restoreSelections() {
    return this.editor.restoreSelections()
  }

  applyVisualAssistInsert(edit: any) {
    return this.editor.applyVisualAssistInsert(edit)
  }

  syncActiveMathAfterCaretMove() {
    return this.editor.syncActiveMathAfterCaretMove()
  }
}
