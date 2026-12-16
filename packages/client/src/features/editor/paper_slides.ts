import { StateField, type EditorState, type Range } from "@codemirror/state"
import { BlockWrapper, EditorView, ViewPlugin } from "@codemirror/view"
import { buildEditorMap } from "@elef/renderer"

function slideLayout(state: EditorState) {
  const map = buildEditorMap(state.doc.toString(), { mode: "presentation" })
  const ranges: Range<BlockWrapper>[] = []
  for (const slide of map.slides) {
    const { start, end } = slide.range
    if (start >= end) continue
    const wrap = BlockWrapper.create({ tagName: "section", rank: 2, attributes: {
      class: "cm-paper-slide", "aria-label": "Slide " + (slide.index + 1)
    } })
    ranges.push(wrap.range(start, end))
    for (const block of slide.blocks) {
      if (block.range.start >= block.range.end) continue
      const x = block.position?.horizontal ?? "left"
      const y = block.position?.vertical ?? "top"
      const wrapper = BlockWrapper.create({ tagName: "div", rank: 1, attributes: {
        class: "cm-paper-block cm-paper-" + x + " cm-paper-" + y,
        "data-paper-block": block.id
      } })
      ranges.push(wrapper.range(block.range.start, block.range.end))
    }
  }
  return { map, wrappers: BlockWrapper.set(ranges, true) }
}

export const slideFrames = StateField.define({
  create: slideLayout,
  update(value, transaction) {
    return transaction.docChanged ? slideLayout(transaction.state) : value
  },
  provide: field => EditorView.blockWrappers.from(field, value => value.wrappers)
})

export function placeSlideBlock(state: EditorState, id: string, horizontal: number, vertical: number) {
  const x = horizontal < 1 / 3 ? "left" : horizontal > 2 / 3 ? "right" : "center"
  const y = vertical < 1 / 3 ? "top" : vertical > 2 / 3 ? "bottom" : "middle"
  const slide = state.field(slideFrames).map.slides.find(item => item.blocks.some(block => block.id === id))
  const block = slide?.blocks.find(item => item.id === id)
  if (!slide || !block) return null
  const directive = slide.directives.find(item => item.id === block.position_directive_id)
  const from = directive?.range.start ?? block.range.start
  const to = directive?.range.end ?? from
  const alignment = y === "top" ? x : y + " " + x
  const insert = alignment === "left" ? "" : ":::align{" + alignment + "}" + state.lineBreak
  if (state.sliceDoc(from, to) === insert) return null
  return { changes: { from, to, insert }, userEvent: "input.drop" }
}

// Only the gutter starts a drag. Text selection stays native. Commit once on
// release, and cancel if a concurrent edit invalidated the source offsets.
export const slidePlacement = ViewPlugin.fromClass(class {
  drag: { id: string; slide: HTMLElement; state: EditorState; pointer: number } | null = null
  constructor(readonly view: EditorView) {}
  reset() {
    this.drag?.slide.removeAttribute("data-placing")
    this.drag = null
  }
  destroy() { this.reset() }
}, {
  eventHandlers: {
    pointerdown(event, view) {
      if (event.button !== 0 || !(event.target instanceof Element)) return false
      const block = event.target.closest<HTMLElement>("[data-paper-block]")
      const slide = block?.closest<HTMLElement>(".cm-paper-slide")
      const id = block?.dataset.paperBlock
      if (!slide || !block || !id || event.clientX >= block.getBoundingClientRect().left) return false
      this.drag = { id, slide, state: view.state, pointer: event.pointerId }
      slide.setAttribute("data-placing", "")
      view.contentDOM.setPointerCapture(event.pointerId)
      event.preventDefault()
      return true
    },
    pointercancel() { this.reset() },
    lostpointercapture() { this.reset() },
    pointerup(event, view) {
      const drag = this.drag
      if (!drag || drag.pointer !== event.pointerId) return false
      this.reset()
      const box = drag.slide.getBoundingClientRect()
      const x = (event.clientX - box.left) / box.width
      const y = (event.clientY - box.top) / box.height
      if (x < 0 || x > 1 || y < 0 || y > 1 || drag.state.doc !== view.state.doc) return false
      const edit = placeSlideBlock(view.state, drag.id, x, y)
      if (edit) view.dispatch(edit)
      return true
    }
  }
})
