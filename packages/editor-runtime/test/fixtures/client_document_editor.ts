export class DocumentEditor {
  options: unknown
  calls: string[] = []

  constructor(options: unknown) {
    this.options = options
  }

  connect() { this.calls.push("connect") }
  disconnect() { this.calls.push("disconnect") }
  blockFocus() { this.calls.push("blockFocus") }
  blockBlur() { this.calls.push("blockBlur") }
  projectionInput() { this.calls.push("projectionInput") }
  projectionKeydown() { this.calls.push("projectionKeydown") }
  alignmentChanged() { this.calls.push("alignmentChanged") }
  positionControlOpened() { this.calls.push("positionControlOpened") }
  positionControlKeydown() { this.calls.push("positionControlKeydown") }
  flushPendingProjectionEdits() { this.calls.push("flushPendingProjectionEdits") }
  captureCaret() { this.calls.push("captureCaret"); return "caret" }
  restoreCaret() { this.calls.push("restoreCaret"); return true }
}
