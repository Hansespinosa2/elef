import { Controller } from "@hotwired/stimulus"
import { editorFor } from "../lib/editor_controller_lookup.js"
import { forwardEscapeToVim } from "../lib/vim_escape.js"
import { mirrorPopupAccessibility, placePaletteBelow, placeVisualCaret, projectionHostFor, visualCaretRect } from "../lib/visual_assist.js"
import type { EditorHandle } from "@elef/client/editor"

// Prefix matches score 0, later substring matches score their index, and titles
// that miss the query entirely drop out. Ties fall back to the title so the
// palette order is stable while the author keeps typing.
export function scoreLinkTitle(title: string, query: string): number | null {
  const value = title.toLowerCase()
  if (!query) return 0
  if (value.startsWith(query)) return 0
  const index = value.indexOf(query)
  return index === -1 ? null : index + 1
}

interface RankedLinkTitle {
  title: string;
  score: number;
}

export function rankLinkTitles(titles: string[], query: string): string[] {
  return titles
    .map((title) => ({ title, score: scoreLinkTitle(title, query) }))
    .filter((result): result is RankedLinkTitle => result.score !== null)
    .sort((a, b) => a.score - b.score || a.title.localeCompare(b.title))
    .map((result) => result.title)
}

// Autocomplete stays closed inside code, so this walks the source up to the
// caret looking for an indented line, an open fence, or an unbalanced inline
// code span. Only the line holding the caret decides.
export function insideCode(source: string): boolean {
  const lines = source.split("\n")
  let fenced = false
  let fenceCharacter: string | null = null
  let fenceLength = 0

  for (const [index, line] of lines.entries()) {
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
    const fenceMarker = fence?.[1] ?? ""
    const fenceInfo = fence?.[2] ?? ""
    if (fenced) {
      if (fence && fenceMarker[0] === fenceCharacter && fenceMarker.length >= fenceLength && /^[ \t]*$/.test(fenceInfo)) {
        fenced = false
      } else if (index === lines.length - 1) {
        return true
      }
    } else if (fence) {
      fenced = true
      fenceCharacter = fenceMarker[0] ?? ""
      fenceLength = fenceMarker.length
      if (index === lines.length - 1) return true
    } else if (index === lines.length - 1 && /^( {4}|\t)/.test(line)) {
      return true
    }
  }

  if (fenced) return true
  return insideInlineCode(lines.at(-1) ?? "")
}

export function insideInlineCode(line: string): boolean {
  let markerLength = 0

  for (let index = 0; index < line.length; index += 1) {
    if (line[index] !== "`") continue

    let length = 1
    while (line[index + length] === "`") length += 1
    if (markerLength === 0) markerLength = length
    else if (length === markerLength) markerLength = 0
    index += length - 1
  }

  return markerLength > 0
}

export default class extends Controller {
  static targets = ["editor", "palette"]
  static values = { titles: Array }

  declare matches: string[]
  declare selectedIndex: number
  declare visualKeydown: (event: Event) => void
  declare editorController: EditorHandle | null
  declare paletteTarget: HTMLElement
  declare visualScroll: () => void
  declare editorReady: () => void
  declare assistTriggerInserted: () => void
  declare nativeScrollBound: boolean
  declare editorTarget: HTMLElement
  declare scrollBound: boolean
  declare keydownBound: boolean
  declare handleEditorKeydown: (event: Event) => void
  declare query: string
  declare queryStart: number
  declare titlesValue: string[]

  connect() {
    this.matches = []
    this.selectedIndex = 0
    this.positionPalette = this.positionPalette.bind(this)
    this.visualKeydown = (event: Event) => {
      if (this.editorController?.editingMode !== "visual") return
      if (this.paletteTarget.hidden) return
      this.keydown(event as KeyboardEvent)
    }
    this.visualScroll = () => {
      if (this.editorController?.editingMode === "visual") this.positionPalette()
    }
    this.paletteTarget.setAttribute("aria-live", "polite")
    this.editorController = editorFor(this.element)
    this.editorReady = () => this.setupEditor()
    this.element.addEventListener("elef:editor-ready", this.editorReady)
    // The shared Edit-actions menu inserts triggers programmatically, then
    // dispatches this so palettes re-refresh against the restored caret.
    this.assistTriggerInserted = () => this.refresh()
    this.element.addEventListener("elef:assist-trigger-inserted", this.assistTriggerInserted)
    window.addEventListener("resize", this.positionPalette)
    // Document capture precedes the form-level projection router
    // deterministically; idle visual keys never reach the palette.
    document.addEventListener("keydown", this.visualKeydown, true)
    window.addEventListener("scroll", this.visualScroll, { capture: true, passive: true })
    this.setupEditor()
  }

  disconnect() {
    window.removeEventListener("resize", this.positionPalette)
    document.removeEventListener("keydown", this.visualKeydown, true)
    window.removeEventListener("scroll", this.visualScroll, { capture: true })
    this.element.removeEventListener("elef:editor-ready", this.editorReady)
    this.element.removeEventListener("elef:assist-trigger-inserted", this.assistTriggerInserted)
    if (this.nativeScrollBound) this.editorTarget.removeEventListener("scroll", this.positionPalette)
    if (this.scrollBound) this.editorController?.scrollElement.removeEventListener("scroll", this.positionPalette)
    if (this.keydownBound) this.editorController?.dom.removeEventListener("keydown", this.handleEditorKeydown, true)
  }

  setupEditor() {
    this.editorController ||= editorFor(this.element)
    if (this.editorController) this.setupAccessibility()
    if (this.editorController) {
      if (this.nativeScrollBound) {
        this.editorTarget.removeEventListener("scroll", this.positionPalette)
        this.nativeScrollBound = false
      }
      if (!this.scrollBound) {
        this.editorController.scrollElement.addEventListener("scroll", this.positionPalette)
        this.scrollBound = true
      }
      if (!this.keydownBound) {
        this.handleEditorKeydown = (event: Event) => this.keydown(event as KeyboardEvent)
        this.editorController.dom.addEventListener("keydown", this.handleEditorKeydown, true)
        this.keydownBound = true
      }
    } else if (!this.nativeScrollBound) {
      this.editorTarget.addEventListener("scroll", this.positionPalette)
      this.nativeScrollBound = true
    }
  }

  setupAccessibility() {
    const editor = this.editorController?.dom
    if (!editor) return

    const controls = new Set((editor.getAttribute("aria-controls") || "").split(/\s+/).filter(Boolean))
    controls.add(this.paletteTarget.id)
    editor.setAttribute("aria-controls", [...controls].join(" "))
    editor.setAttribute("aria-autocomplete", "list")
    this.updateAccessibility()
  }

  updateAccessibility() {
    const editor = this.editorController?.dom
    if (!editor) return

    const openPalette = [...this.element.querySelectorAll<HTMLElement>('[role="listbox"]')].find((palette) => !palette.hidden)
    editor.setAttribute("aria-expanded", String(Boolean(openPalette)))
    const selected = openPalette?.querySelector('[aria-selected="true"]')
    if (selected) editor.setAttribute("aria-activedescendant", selected.id)
    else editor.removeAttribute("aria-activedescendant")
    if (this.editorController?.editingMode !== "visual") return
    mirrorPopupAccessibility(this.element, { open: Boolean(openPalette), selectedId: selected?.id ?? null })
  }

  input() {
    this.refresh()
  }

  keydown(event: KeyboardEvent) {
    if (this.editorController && event.currentTarget === this.editorTarget) return
    if (this.paletteTarget.hidden) return

    if (event.key === "ArrowDown") {
      event.preventDefault()
      this.selectedIndex = Math.min(this.selectedIndex + 1, Math.min(this.matches.length, 5) - 1)
      this.renderPalette()
    } else if (event.key === "ArrowUp") {
      event.preventDefault()
      this.selectedIndex = Math.max(this.selectedIndex - 1, 0)
      this.renderPalette()
    } else if (["Enter", "Tab"].includes(event.key)) {
      event.preventDefault()
      this.insertSelected()
    } else if (event.key === "Escape") {
      event.preventDefault()
      this.close()
      forwardEscapeToVim(this.editorController, event)
    }
  }

  refresh() {
    const editor = this.editor()
    const caret = editor.selectionStart ?? 0
    const beforeCaret = editor.value.slice(0, caret)
    const match = beforeCaret.match(/\[\[([^\]\r\n]*)$/)
    if (!match) return this.close()
    if (insideCode(beforeCaret)) return this.close()

    this.query = match[1]?.toLowerCase() ?? ""
    this.queryStart = caret - this.query.length - 2
    this.matches = rankLinkTitles(this.titlesValue, this.query)
    this.selectedIndex = 0
    this.renderPalette()
  }

  renderPalette() {
    this.paletteTarget.replaceChildren()
    this.matches.slice(0, 5).forEach((title: any, index: number) => {
      const option = document.createElement("button")
      option.type = "button"
      option.setAttribute("role", "option")
      option.id = `${this.paletteTarget.id}-option-${index}`
      option.setAttribute("aria-selected", String(index === this.selectedIndex))
      option.className = `document-link-option${index === this.selectedIndex ? " is-selected" : ""}`
      option.textContent = title
      option.addEventListener("mousedown", (event) => {
        event.preventDefault()
        this.selectedIndex = index
        this.insertSelected()
      })
      this.paletteTarget.append(option)
    })
    this.paletteTarget.hidden = this.matches.length === 0
    this.updateAccessibility()
    if (!this.paletteTarget.hidden) this.positionPalette()
  }

  positionPalette() {
    if (this.paletteTarget.hidden) return

    // The engine surface hides in visual mode: anchor to the native
    // projection caret instead of engine coordinates.
    if (this.editorController?.editingMode === "visual") {
      const rect = visualCaretRect()
      if (!rect) return
      placePaletteBelow(this.paletteTarget, rect)
      return
    }

    if (this.editorController) {
      const editorRect = this.editorController.dom.getBoundingClientRect()
      const markerRect = this.editorController.view.coordsAtPos(this.editorController.selectionStart) || editorRect
      const paletteRect = this.paletteTarget.getBoundingClientRect()
      const left = Math.max(8, Math.min(markerRect.left, window.innerWidth - paletteRect.width - 8))
      const maxTop = Math.min(editorRect.bottom - paletteRect.height - 4, window.innerHeight - paletteRect.height - 8)
      const top = Math.max(8, Math.min(markerRect.bottom + 4, maxTop))
      this.paletteTarget.style.left = `${left}px`
      this.paletteTarget.style.top = `${top}px`
      return
    }

    const editor = this.editorSurface()
    const editorRect = editor.getBoundingClientRect()
    const styles = getComputedStyle(editor)
    const mirror = document.createElement("div")
    const marker = document.createElement("span")
    mirror.setAttribute("aria-hidden", "true")
    Object.assign(mirror.style, {
      position: "fixed",
      visibility: "hidden",
      top: `${editorRect.top - editor.scrollTop}px`,
      left: `${editorRect.left - editor.scrollLeft}px`,
      width: `${editor.clientWidth}px`,
      boxSizing: "border-box",
      whiteSpace: "pre-wrap",
      overflowWrap: "break-word",
      wordBreak: "break-word",
      font: styles.font,
      lineHeight: styles.lineHeight,
      letterSpacing: styles.letterSpacing,
      padding: styles.padding,
      border: styles.border
    })
    mirror.append(document.createTextNode(editor.value.slice(0, editor.selectionStart ?? 0)), marker)
    document.body.append(mirror)
    const markerRect = marker.getBoundingClientRect()
    mirror.remove()

    const paletteRect = this.paletteTarget.getBoundingClientRect()
    const left = Math.max(8, Math.min(markerRect.left, window.innerWidth - paletteRect.width - 8))
    const top = Math.max(8, Math.min(markerRect.bottom + 4, window.innerHeight - paletteRect.height - 8))
    this.paletteTarget.style.left = `${left}px`
    this.paletteTarget.style.top = `${top}px`
  }

  insertSelected() {
    const title = this.matches[this.selectedIndex]
    if (!title) return this.close()

    const editor = this.editor()
    const before = editor.value.slice(0, this.queryStart)
    let end = editor.selectionStart ?? 0
    if (editor.value.slice(end, end + 2) === "]]") end += 2
    const after = editor.value.slice(end)
    const insertion = `[[${title}]]`
    const caret = before.length + insertion.length
    if (this.editorController) {
      const visual = this.editorController.editingMode === "visual"
      this.editorController.replaceRange(insertion, this.queryStart, end)
      if (visual) {
        projectionHostFor(this.element)?.applyVisualAssistInsert?.({ from: this.queryStart, to: end, insert: insertion, caret })
        placeVisualCaret(this.element, caret)
      } else {
        this.editorController.focus()
        this.editorController.setSelectionRange(caret, caret)
      }
    } else {
      const sourceField = this.editorSurface()
      sourceField.value = before + insertion + after
      sourceField.focus()
      sourceField.setSelectionRange(caret, caret)
      sourceField.dispatchEvent(new Event("input", { bubbles: true }))
    }
    this.close()
  }

  editor() {
    return this.editorController || this.editorSurface()
  }

  editorSurface(): HTMLTextAreaElement {
    const editor = this.element.querySelector<HTMLTextAreaElement>("textarea.editor-input-proxy")
    if (!editor) throw new Error("Document link palette requires an editor source field")
    return editor
  }

  close() {
    this.paletteTarget.hidden = true
    this.matches = []
    this.updateAccessibility()
  }

  focusResult(event: KeyboardEvent) {
    if (event.key !== "ArrowDown") return
    this.paletteTarget.querySelector("button")?.focus()
  }
}
