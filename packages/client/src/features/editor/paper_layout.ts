import { tableLayout } from "./paper_tables.js"
import { StateField, type EditorState, type Range, type Transaction } from "@codemirror/state"
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view"
import { syntaxTree } from "@codemirror/language"
import { paperDecorations, pythonFenceRunEffect } from "./live_preview.js"

interface Region { from: number; to: number }

// Keep paragraph delimiters out of inline scans. The cursor can move across
// any number of paragraphs without invalidating the intervening text.
function paragraph(state: EditorState, from: number, to: number): Region {
  const doc = state.doc
  let first = doc.lineAt(from)
  let last = doc.lineAt(to)
  while (first.number > 1 && doc.line(first.number - 1).length) first = doc.line(first.number - 1)
  while (last.number < doc.lines && doc.line(last.number + 1).length) last = doc.line(last.number + 1)
  return { from: first.from, to: last.to }
}

function regions(transaction: Transaction): Region[] | null {
  const touched: Region[] = []
  const { state, startState, changes } = transaction
  for (const range of startState.selection.ranges) {
    touched.push(paragraph(state, changes.mapPos(range.from), changes.mapPos(range.to)))
  }
  for (const range of state.selection.ranges) touched.push(paragraph(state, range.from, range.to))
  let structural = false
  changes.iterChangedRanges((oldStart, oldEnd, from, to) => {
    const area = paragraph(state, from, to)
    touched.push(area)
    // Opening or closing a fence/comment can reclassify distant text.
    const before = paragraph(startState, oldStart, oldEnd)
    const boundary = /```|~~~|<!--|-->|\$\$|\\\[|\\\]/
    structural ||= boundary.test(startState.doc.sliceString(before.from, before.to)) !==
      boundary.test(state.doc.sliceString(area.from, area.to))
  })
  if (structural) return null
  const merged: Region[] = []
  for (const range of touched.sort((a, b) => a.from - b.from)) {
    const end = merged.at(-1)
    if (end && range.from <= end.to) end.to = Math.max(range.to, end.to)
    else merged.push(range)
  }
  return merged
}

function render(state: EditorState, areas?: Region[]) {
  const decorations = paperDecorations(state, areas)
  const add = (areas ?? [{ from: 0, to: state.doc.length }]).flatMap(area => tableLayout(state, area.from, area.to))
  return add.length ? decorations.update({ add, sort: true }) : decorations
}

// Supply replacements directly from state, before CodeMirror computes line
// heights. No DOM patch, synthetic input, independent selection or atomic
// cursor skipping. A single Vim motion can enter any source character.
export const paperLayout = StateField.define<DecorationSet>({
  create: state => render(state),
  update(previous, transaction) {
    if (transaction.effects.some(effect => effect.is(pythonFenceRunEffect))) return render(transaction.state)
    if (!transaction.docChanged && !transaction.selection) {
      return syntaxTree(transaction.state) === syntaxTree(transaction.startState) ? previous : render(transaction.state)
    }
    const areas = regions(transaction)
    if (!areas) return render(transaction.state)
    let result = previous.map(transaction.changes)
    for (const area of areas) {
      const add: Range<Decoration>[] = []
      const local = render(transaction.state, [area])
      local.between(area.from, area.to, (from, to, value) => { add.push(value.range(from, to)) })
      result = result.update({
        filterFrom: area.from, filterTo: area.to,
        filter: (from, to) => to < area.from || from > area.to,
        add, sort: true
      })
    }
    return result
  },
  provide: field => EditorView.decorations.from(field)
})
