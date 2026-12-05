import { ensureSyntaxTree, language, syntaxTree } from "@codemirror/language"
import { ChangeSet, countColumn, EditorSelection, Prec } from "@codemirror/state"
import type { EditorState, Transaction } from "@codemirror/state"
import { keymap } from "@codemirror/view"
import type { Command } from "@codemirror/view"

type MarkdownNode = ReturnType<ReturnType<typeof syntaxTree>["resolve"]>

function siblingItem(item: MarkdownNode, direction: -1 | 1): MarkdownNode | null {
  let sibling = direction < 0 ? item.prevSibling : item.nextSibling
  while (sibling && sibling.name !== "ListItem") {
    sibling = direction < 0 ? sibling.prevSibling : sibling.nextSibling
  }
  return sibling
}

export function moveOrderedListItems(state: EditorState, direction: -1 | 1): Transaction | null {
  if (state.readOnly || state.selection.ranges.length !== 1) return null

  const { from, to, anchor, head } = state.selection.main
  // The parser usually has the visible text ready. Give it a small margin
  // beyond the selection so a list cut off at the parse boundary stays intact.
  const parsed = syntaxTree(state)
  const target = Math.min(state.doc.length, to + 2048)
  const tree = parsed.length >= target ? parsed : ensureSyntaxTree(state, target)
  // Without enough syntax to identify the item and its neighbor, a raw
  // line move could separate a marker from its continuation.
  if (!tree) return state.facet(language) ? state.update() : null

  // Keep nested code and unordered items from falling through to an enclosing ordered item.
  type ItemLookup = { kind: "item"; item: MarkdownNode } | { kind: "blocked" } | { kind: "none" }
  const orderedItemAtNestedPrefix = (line: { from: number; to: number }, start: number): MarkdownNode | null => {
    let position = start
    while (position < line.to) {
      let mark: MarkdownNode | null = tree.resolve(position, 1)
      while (mark && mark.name !== "ListMark") mark = mark.parent
      if (!mark || mark.parent?.name !== "ListItem") return null
      const item = mark.parent
      if (item.parent?.name === "OrderedList") return item
      if (item.parent?.name !== "BulletList") return null
      position = mark.to
      const padding = /^[ \t]+/.exec(state.doc.sliceString(position, line.to))?.[0]
      if (!padding) return null
      position += padding.length
    }
    return null
  }
  const itemAt = (position: number, side: -1 | 1): ItemLookup => {
    const line = state.doc.lineAt(position)
    if (/^(?:[ \t]*>)*[ \t]*$/.test(line.text)) return { kind: "none" }
    if (side > 0) {
      // Resolve an indentation caret against the marker on its own line.
      const markerStart = /^(?:[ \t]*>)*[ \t]*/.exec(line.text)?.[0].length ?? 0
      const wrappedItem = orderedItemAtNestedPrefix(line, line.from + markerStart)
      if (wrappedItem) return { kind: "item", item: wrappedItem }
      position = Math.max(position, line.from + markerStart)
    }
    for (let item: MarkdownNode | null = tree.resolve(position, side); item; item = item.parent) {
      if (item.name === "FencedCode" || item.name === "CodeBlock") return { kind: "blocked" }
      if (item.name === "ListItem") {
        return item.parent?.name === "OrderedList" ? { kind: "item", item } : { kind: "blocked" }
      }
    }
    return { kind: "none" }
  }

  const forward = itemAt(from, 1)
  const firstLookup = forward.kind === "none" ? itemAt(from, -1) : forward
  const first = firstLookup.kind === "item" ? firstLookup.item : null
  const end = to > from && state.doc.lineAt(to).from === to ? to - 1 : to
  const lastLookup = to === from ? firstLookup : itemAt(end, -1)
  const last = lastLookup.kind === "item" ? lastLookup.item : null
  if (!first || !last || first.parent?.from !== last.parent?.from || first.parent?.to !== last.parent?.to) return null

  const before = direction < 0 ? siblingItem(first, -1) : first
  const after = direction > 0 ? siblingItem(last, 1) : last
  // An ordered-list move stops at the edge of its list. Falling back to a
  // raw line move could split the item or change the list's starting marker.
  if (!before || !after || (after.to === tree.length && tree.length < state.doc.length)) return state.update()

  let quoteDepth = 0
  for (let parent = first.parent?.parent; parent; parent = parent.parent) {
    if (parent.name === "Blockquote") quoteDepth++
  }

  const slots = []
  for (let item: MarkdownNode | null = before; item; item = siblingItem(item, 1)) {
    const marker = item.getChild("ListMark")
    if (!marker) return null
    const line = state.doc.lineAt(marker.from)
    let end = item.to
    // Lezer can include an outer quote's blank separator in the item.
    while (end > line.to) {
      const lastLine = state.doc.lineAt(end)
      const quoteEnd = afterQuotes(lastLine.text, quoteDepth)
      if (quoteEnd === null || lastLine.text.slice(quoteEnd, end - lastLine.from).trim() ||
          isCodeContent(state, tree.resolve(lastLine.from + quoteEnd, 1), lastLine.number)) break
      end = lastLine.from - 1
    }
    if (end > line.to && !line.text.slice(marker.to - line.from).trim()) {
      // An empty marker followed by a blank line can end the item in the
      // renderer even when the editor tree includes a subsequent paragraph.
      const next = state.doc.line(line.number + 1)
      const quoteEnd = afterQuotes(next.text, quoteDepth)
      if (quoteEnd !== null && !next.text.slice(quoteEnd).trim()) return state.update()
    }
    slots.push({ marker, item, line, end })
    if (item.from === after.from) break
  }

  const neighbor = direction < 0 ? slots.shift() : slots.pop()
  if (!neighbor) return null
  const moved = slots.slice()
  if (direction < 0) {
    slots.unshift(neighbor)
    moved.push(neighbor)
  } else {
    slots.push(neighbor)
    moved.unshift(neighbor)
  }

  // Keep the marker and container prefix of each position. Reindent
  // continuation lines when moving to a marker with a different width.
  const changes = []
  let shift = 0
  let mappedAnchor = anchor
  let mappedHead = head
  for (const [index, slot] of slots.entries()) {
    const entry = moved[index]
    if (!entry) return null
    const entryMarkerEnd = entry.marker.to - entry.line.from
    const markerEnd = slot.marker.to - slot.line.from
    const entryTail = entry.line.text.slice(entryMarkerEnd)
    const slotPrefix = slot.line.text.slice(0, markerEnd)
    const indentChanges = []
    const padding = leadingWhitespace(entryTail)
    const slotPadding = leadingWhitespace(slot.line.text.slice(markerEnd))
    const originColumn = countColumn(entry.line.text.slice(0, entryMarkerEnd), 4)
    const destinationColumn = countColumn(slotPrefix, 4)
    const paddingWidth = countColumn(entry.line.text.slice(0, entryMarkerEnd + padding.length), 4) - originColumn
    const slotPaddingWidth = countColumn(slotPrefix + slotPadding, 4) - destinationColumn
    if (entryTail.trim() && (paddingWidth > 4 || slotPaddingWidth > 4)) return state.update()
    let newPadding = padding
    if (entryTail.trim() && paddingWidth <= 4 && slotPaddingWidth <= 4) {
      // The slot's indent also determines whether following blocks are part
      // of the list. Keep it when the padding is purely structural.
      newPadding = slotPadding || " "
    } else if (padding.includes("\t") && originColumn % 4 !== destinationColumn % 4) {
      newPadding = " ".repeat(paddingWidth)
    }
    if (newPadding !== padding) {
      indentChanges.push({ from: 0, to: padding.length, insert: newPadding })
    }
    const oldStart = contentColumn(entry.line.text, entryMarkerEnd)
    const newStart = contentColumn(slotPrefix + newPadding + entryTail.slice(padding.length), markerEnd)

    // An empty first item needs a blank line after a paragraph to stay a list.
    const list = slot.item.parent
    if (slot.item.from === list?.firstChild?.from && !entryTail.trim()) {
      let previous = list.prevSibling
      while (previous?.name === "QuoteMark") previous = previous.prevSibling
      if (previous?.name === "Paragraph" && state.doc.lineAt(previous.to).number + 1 === slot.line.number) {
        const quoteEnd = slotPrefix.lastIndexOf(">") + 1
        const insert = state.toText(slotPrefix.slice(0, quoteEnd) + state.lineBreak)
        changes.push({ from: slot.line.from, insert })
        shift += insert.length
      }
    }

    if (newStart !== oldStart && entry.line.to < entry.end) {
      for (let number = entry.line.number + 1; number <= state.doc.lineAt(entry.end).number; number++) {
        const line = state.doc.line(number)
        const quoteEnd = afterQuotes(line.text, quoteDepth)
        const indent = quoteEnd === null ? "" : leadingWhitespace(line.text.slice(quoteEnd))
        if (quoteEnd !== null && indent) {
          const end = quoteEnd + indent.length
          const prefixWidth = countColumn(line.text.slice(0, quoteEnd), 4)
          const width = countColumn(line.text.slice(0, end), 4) - prefixWidth
          if (width >= oldStart) {
            // Replace only the indentation consumed by the container. A code
            // block can contain significant whitespace after that boundary.
            let structuralEnd = quoteEnd
            let structuralWidth = 0
            while (structuralWidth < oldStart) {
              structuralEnd++
              structuralWidth = countColumn(line.text.slice(0, structuralEnd), 4) - prefixWidth
            }
            // Expand tabs that affect Markdown indentation. Inside a fence,
            // tabs after the item's indent are part of the code itself.
            if ((newStart - oldStart) % 4 !== 0 &&
                line.text.slice(structuralEnd, end).includes("\t") &&
                !isCodeContent(state, tree.resolve(line.from + end, end === line.length ? -1 : 1), number)) {
              structuralEnd = end
              structuralWidth = width
            }
            indentChanges.push({
              from: line.from + quoteEnd - entry.marker.to,
              to: line.from + structuralEnd - entry.marker.to,
              insert: " ".repeat(structuralWidth + newStart - oldStart)
            })
          } else if (width >= newStart && line.text.slice(end).trim()) {
            // Reindenting a lazy continuation can turn it into a new block.
            // Consume the shortcut without changing the document in that case.
            return state.update()
          }
        }
      }
    }

    const body = state.doc.slice(entry.marker.to, entry.end)
    const indentation = ChangeSet.of(indentChanges, body.length)
    const insert = indentation.apply(body)
    const destination = slot.marker.to + shift
    const mapPosition = (position: number) => {
      if (position < entry.marker.to) {
        const sourceMarkerStart = entry.marker.from - entry.line.from
        const relative = position - entry.line.from
        const destinationMarkerStart = slot.marker.from - slot.line.from
        if (relative < sourceMarkerStart) {
          return slot.line.from + shift + Math.min(relative, destinationMarkerStart)
        }
        const destinationMarkerLength = slot.marker.to - slot.marker.from
        return slot.line.from + shift + destinationMarkerStart +
          Math.min(relative - sourceMarkerStart, destinationMarkerLength)
      }
      if (position > entry.end) return destination + insert.length + 1
      return destination + indentation.mapPos(position - entry.marker.to)
    }
    if (entry.item.from === first.from) {
      if (anchor <= head) mappedAnchor = mapPosition(anchor)
      else mappedHead = mapPosition(head)
    }
    if (entry.item.from === last.from) {
      if (anchor <= head) mappedHead = mapPosition(head)
      else mappedAnchor = mapPosition(anchor)
    }
    changes.push({ from: slot.marker.to, to: slot.end, insert })
    shift += insert.length - (slot.end - slot.marker.to)

    if (!siblingItem(slot.item, 1)) {
      let following = slot.item.parent?.nextSibling
      while (following?.name === "QuoteMark") following = following.nextSibling
      const lastLine = state.doc.lineAt(slot.end)
      if (following?.name === "Paragraph" && state.doc.lineAt(following.from).number === lastLine.number + 1) {
        // A paragraph following the list could become a lazy continuation
        // after a heading or another non-paragraph item moves away.
        const quoteEnd = slotPrefix.lastIndexOf(">") + 1
        const separator = state.toText(state.lineBreak + slotPrefix.slice(0, quoteEnd))
        changes.push({ from: lastLine.to, insert: separator })
        shift += separator.length
      }
    }
  }

  return state.update({
    changes,
    selection: EditorSelection.range(
      Math.min(state.doc.length + shift, mappedAnchor),
      Math.min(state.doc.length + shift, mappedHead)
    ),
    scrollIntoView: true,
    userEvent: "move.line"
  })
}

function contentColumn(line: string, markerEnd: number): number {
  const padding = leadingWhitespace(line.slice(markerEnd))
  const markerColumn = countColumn(line.slice(0, markerEnd), 4)
  const paddingWidth = countColumn(line.slice(0, markerEnd + padding.length), 4) - markerColumn
  const quote = line.lastIndexOf(">", markerEnd)
  const quoteEnd = quote < 0 ? 0 : quote + (/^[ \t]/.test(line.slice(quote + 1)) ? 2 : 1)
  const structuralPadding = line.slice(markerEnd).trim() && paddingWidth >= 1 && paddingWidth <= 4 ? paddingWidth : 1
  return markerColumn - countColumn(line.slice(0, quoteEnd), 4) + structuralPadding
}

function leadingWhitespace(text: string): string {
  return /^[ \t]*/.exec(text)?.[0] ?? ""
}

function isCodeContent(state: EditorState, node: MarkdownNode, lineNumber: number): boolean {
  for (let parent: MarkdownNode | null = node; parent; parent = parent.parent) {
    if (parent.name === "FencedCode") {
      const closing = parent.lastChild
      return lineNumber > state.doc.lineAt(parent.from).number &&
        !(closing?.name === "CodeMark" && state.doc.lineAt(closing.from).number === lineNumber)
    }
    if (parent.name === "CodeBlock") {
      return lineNumber >= state.doc.lineAt(parent.from).number &&
        lineNumber <= state.doc.lineAt(parent.to).number
    }
  }
  return false
}

function afterQuotes(line: string, depth: number): number | null {
  let offset = 0
  for (let index = 0; index < depth; index++) {
    const quote = /^[ \t]*>[ \t]?/.exec(line.slice(offset))
    if (!quote) return null
    offset += quote[0].length
  }
  return offset
}

function move(direction: -1 | 1): Command {
  return (view) => {
    const transaction = moveOrderedListItems(view.state, direction)
    if (!transaction) return false
    view.dispatch(transaction)
    return true
  }
}

export const orderedListMoveKeymap = Prec.high(keymap.of([
  { key: "Alt-ArrowUp", run: move(-1) },
  { key: "Alt-ArrowDown", run: move(1) }
]))
