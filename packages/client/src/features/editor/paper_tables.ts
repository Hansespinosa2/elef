import { type EditorState, type Range, Prec } from "@codemirror/state"
import { Decoration, keymap, type EditorView } from "@codemirror/view"
import { syntaxTree } from "@codemirror/language"
import { isDelimiterRow, isTableRow, splitRowCells } from "../../session/table_motion.js"

function tableAt(state: EditorState, number: number) {
  const doc = state.doc
  if (!isTableRow(doc.line(number).text)) return null
  let first = number
  while (first > 1 && isTableRow(doc.line(first - 1).text)) first--
  if (first === doc.lines || !isDelimiterRow(doc.line(first + 1).text)) return null
  const head = doc.line(first)
  for (let node = syntaxTree(state).resolveInner(head.from, 1); node.parent; node = node.parent) {
    if (node.name === "FencedCode" || node.name === "CodeBlock") return null
  }
  const width = splitRowCells(head.text, head.from).length
  const rows = []
  for (let i = first; i <= doc.lines; i++) {
    const line = doc.line(i)
    if (!isTableRow(line.text)) break
    const cells = splitRowCells(line.text, line.from)
    // Keep malformed tables fully accessible until the source is unambiguous.
    if (cells.length !== width || !line.text.trimEnd().endsWith("|")) return null
    rows.push({ line, cells, separator: i === first + 1 })
  }
  return rows
}

export function tableLayout(state: EditorState, from: number, to: number): Range<Decoration>[] {
  const result: Range<Decoration>[] = []
  const last = state.doc.lineAt(to).number
  for (let i = state.doc.lineAt(from).number; i <= last; i++) {
    const line = state.doc.line(i)
    if (!line.text.trimStart().startsWith("|")) continue
    const rows = tableAt(state, i)
    if (!rows) continue
    for (const row of rows) {
      const { line, cells } = row
      if (line.from < from || line.to > to) continue
      const active = state.selection.ranges.some(range => range.from <= line.to && range.to >= line.from)
      if (row.separator) {
        if (!active) result.push(Decoration.line({ class: "cm-paper-divider" }).range(line.from))
        continue
      }
      result.push(Decoration.line({ class: row === rows[0] ? "cm-paper-row cm-paper-header" : "cm-paper-row" }).range(line.from))
      const cellMark = Decoration.mark({ class: "cm-paper-cell", attributes: {
        style: "width: calc((100% - " + (cells.length + 1) + "ch) / " + cells.length + ")"
      } })
      const pipe = Decoration.mark({ class: active ? "cm-paper-edge cm-paper-edge-active" : "cm-paper-edge" })
      for (const cell of cells) {
        result.push(pipe.range(cell.start - 1, cell.start))
        if (cell.length) result.push(cellMark.range(cell.start, cell.start + cell.length))
      }
      const end = line.from + line.text.trimEnd().length
      result.push(pipe.range(end - 1, end))
    }
    i = rows.at(-1)?.line.number ?? i
  }
  return result
}

export function advanceCell(view: EditorView, direction: 1 | -1): boolean {
  const { state } = view
  const { head, empty } = state.selection.main
  if (!empty || state.selection.ranges.length !== 1) return false
  const rows = tableAt(state, state.doc.lineAt(head).number)
  const last = rows?.at(-1)
  if (!rows || !last) return false
  const cells = rows.flatMap(row => row.separator ? [] : row.cells)
  const index = cells.findIndex(cell => head >= cell.start && head <= cell.start + cell.length)
  if (index < 0) return false
  const target = cells[index + direction]
  if (target) {
    const value = state.doc.sliceString(target.start, target.start + target.length)
    const offset = value.length - value.trimStart().length
    view.dispatch({ selection: { anchor: target.start + Math.min(offset, Math.max(0, target.length - 1)) }, scrollIntoView: true })
  } else if (direction > 0) {
    const insert = state.lineBreak + "|" + "  |".repeat(last.cells.length)
    view.dispatch({ changes: { from: last.line.to, insert }, selection: { anchor: last.line.to + 3 }, userEvent: "input", scrollIntoView: true })
  }
  return true
}

export const tableNavigation = Prec.high(keymap.of([
  { key: "Tab", run: view => advanceCell(view, 1), shift: view => advanceCell(view, -1) }
]))
