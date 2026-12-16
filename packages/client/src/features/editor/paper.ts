import { readStyle } from "@elef/work-model/document-map"
import { prepareMath } from "./live_preview.js"
import { paperLayout } from "./paper_layout.js"
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view"

// Keep typography in the same cascade as CodeMirror's source theme.
export const paper = EditorView.theme({
  "&": { backgroundColor: "var(--paper-fill, #fffefa)", color: "var(--work-surface-ink, #292b26)", fontSize: "18px" },
  "&.cm-focused": { outline: "none" },
  "&.work-theme-dark": { "--paper-fill": "#192328" },
  "&.work-theme-dark .cm-paper-header .cm-paper-cell": { backgroundColor: "#344449" },
  "&.work-theme-dark .cm-content .cm-line .cm-live-active-syntax": { color: "#a7ceb5" },
  "&.work-theme-dark .cm-cursor": { borderLeftColor: "#a7ceb5" },
  "&.work-typography-modern .cm-line.cm-live-heading": { fontFamily: 'Baskerville, "Iowan Old Style", Georgia, serif' },
  "&.work-typography-technical .cm-line.cm-live-heading": { fontFamily: "var(--oradia-sans)", fontWeight: "750", letterSpacing: "-0.04em" },
  "&:has(.cm-paper-slide)": { background: "transparent" },
  ".cm-content:has(.cm-paper-slide)": { padding: "0", fontSize: "30px" },
  ".cm-paper-slide .cm-line.cm-live-heading-1": { fontSize: "68px" },
  ".cm-paper-slide .cm-line": { paddingInline: "24px" },
  ".cm-paper-cell": { boxSizing: "border-box", display: "inline-block", verticalAlign: "top", padding: "5px 8px", borderBottom: "1px solid #d5dad6" },
  ".cm-paper-header .cm-paper-cell": { fontWeight: "bold", backgroundColor: "#eaf0eb" },
  ".cm-paper-divider": { height: "1px", fontSize: "0", overflow: "hidden" },
  ".cm-paper-edge": { opacity: "0", width: "1ch", display: "inline-block" },
  ".cm-paper-edge-active": { opacity: "0.35" },
  ".cm-gutters": { display: "none" },
  ".cm-foldPlaceholder": { fontSize: "11px", color: "#557362", border: "none", backgroundColor: "transparent" },
  ".cm-live-heading span:not(.cm-live-strong)": { textDecoration: "none", fontWeight: "inherit" },
  ".cm-live-strong span": { fontStyle: "normal" },
  ".cm-scroller": { fontFamily: 'var(--oradia-sans)', lineHeight: "1.6" },
  ".cm-content": { padding: "16mm 0", caretColor: "#235d46" },
  ".cm-line": { padding: "0 16mm" },
  ".cm-line:has(> br:only-child)": { lineHeight: "16px" },
  ".cm-content .cm-line span": { color: "inherit" },
  ".cm-line.cm-live-heading": { fontFamily: "var(--oradia-serif)", fontWeight: "400", lineHeight: "1.2", fontSize: "25px", paddingTop: "14px" },
  ".cm-line.cm-live-heading-1": { fontSize: "48px", lineHeight: "1.05", paddingTop: "0", paddingBottom: "8px" },
  ".cm-line.cm-live-heading-2": { fontSize: "32px", lineHeight: "1.15", paddingTop: "24px" },
  ".cm-live-strong": { fontWeight: "700" },
  ".cm-live-emphasis": { fontStyle: "italic" },
  ".cm-live-widget-math-display": { display: "block", textAlign: "center", fontSize: "21px", padding: "10px 0" },
  ".cm-live-widget-list-marker": { display: "inline-block", width: "1.5em", textAlign: "center" },
  ".cm-live-link, .cm-live-document-link": { textDecoration: "underline", textUnderlineOffset: "3px" },
  ".cm-live-quote": { fontStyle: "italic" },
  ".cm-live-inline-code": { fontFamily: "var(--oradia-mono)", fontSize: "0.91em" },
  ".cm-live-image": { maxWidth: "100%" },
  ".cm-line.cm-live-heading-4, .cm-line.cm-live-heading-5, .cm-line.cm-live-heading-6": { fontSize: "20px", lineHeight: "1.25", paddingTop: "8px" },
  ".cm-line.cm-live-code-line, .cm-line.cm-live-code-fence": {
    fontFamily: "var(--oradia-mono)", fontSize: "16px", lineHeight: "24px",
    marginInline: "16mm", paddingInline: "17px", backgroundColor: "#191714",
    color: "#fff7e8", caretColor: "#b1f5cc"
  },
  ".cm-line.cm-live-code-fence img.cm-widgetBuffer": { verticalAlign: "middle", height: "0" },
  ".cm-line.cm-live-code-fence": { lineHeight: "17px", borderRadius: "0 0 12px 12px" },
  ".cm-line.cm-live-code-fence:has(+ .cm-live-code-line)": { marginTop: "4px", borderRadius: "12px 12px 0 0" },
  ".cm-content .cm-line.cm-live-code-fence .cm-live-active-syntax": { color: "#b1f5cc" },
  ".cm-content .cm-line.cm-live-code-line span": { color: "inherit" },
  ".cm-content .cm-line .cm-live-active-syntax": { color: "#517566" },
  ".cm-cursor": { borderLeftColor: "#235d46" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": { backgroundColor: "#cee5d9" }
})

export const paperAppearance = ViewPlugin.fromClass(class {
  readonly zoom: HTMLSelectElement
  readonly dispose: () => void
  classes: string[] = []
  constructor(readonly view: EditorView) {
    this.dispose = prepareMath(view, view.state.field(paperLayout))
    this.applyStyle()
    const select = this.zoom = view.dom.ownerDocument.createElement("select")
    select.setAttribute("aria-label", "Canvas zoom")
    select.className = "paper-zoom"
    for (const size of [50, 67, 75, 90, 100, 110, 125, 150, 200]) {
      const option = view.dom.ownerDocument.createElement("option")
      option.value = String(size)
      option.textContent = size + "%"
      select.append(option)
    }
    select.value = "100"
    select.onchange = () => {
      view.dom.style.zoom = select.value + "%"
      view.dom.style.height = 10000 / Number(select.value) + "%"
      view.requestMeasure()
      view.focus()
    }
    view.dom.closest(".source-field")?.querySelector(".editor-toolbar")?.append(select)
  }
  applyStyle() {
    const doc = this.view.state.doc
    const style = readStyle(doc.sliceString(0, Math.min(16384, doc.length)))
    const classes = ["work-theme-" + style.theme, "work-typography-" + style.typography]
    if (this.classes.join(" ") === classes.join(" ")) return
    this.view.dom.classList.remove(...this.classes)
    this.classes = classes
    this.view.dom.classList.add(...this.classes)
  }
  update(update: ViewUpdate) {
    if (update.docChanged && update.changes.touchesRange(0, Math.min(16384, update.startState.doc.length))) this.applyStyle()
  }
  destroy() {
    this.dispose()
    this.zoom.remove()
    this.view.dom.classList.remove(...this.classes)
    this.view.dom.style.removeProperty("zoom")
    this.view.dom.style.removeProperty("height")
  }
})
