import { ensureSyntaxTree, language, syntaxTree } from "@codemirror/language"
import { invertedEffects, isolateHistory } from "@codemirror/commands"
import { ChangeSet, countColumn, EditorSelection, Prec, StateEffect } from "@codemirror/state"
import type { EditorState, Transaction } from "@codemirror/state"
import { keymap } from "@codemirror/view"
import type { Command } from "@codemirror/view"

type MarkdownNode = ReturnType<ReturnType<typeof syntaxTree>["resolve"]>
type MarkdownTree = ReturnType<typeof syntaxTree>
type ItemLookup = { kind: "item"; item: MarkdownNode } | { kind: "blocked"; consume: boolean } | { kind: "none" }
type OrderedListMoveView = {
  state: EditorState
  dispatch(transaction: Transaction): void
}

export const orderedListMoveHistoryEffect = StateEffect.define<boolean>()

export const orderedListMoveHistoryEffects = invertedEffects.of(transaction => {
  const effect = transaction.effects.find(effect => effect.is(orderedListMoveHistoryEffect))
  return effect ? [orderedListMoveHistoryEffect.of(!effect.value)] : []
})

export class OrderedListMoveHistory {
  private changeVersion = 0

  get version(): number {
    return this.changeVersion
  }

  record(transactions: readonly Transaction[]): void {
    for (const transaction of transactions) {
      if (transaction.effects.some(effect => effect.is(orderedListMoveHistoryEffect))) {
        this.changeVersion++
      }
    }
  }
}

function siblingItem(item: MarkdownNode, direction: -1 | 1): MarkdownNode | null {
  let sibling = direction < 0 ? item.prevSibling : item.nextSibling
  while (sibling && sibling.name !== "ListItem") {
    sibling = direction < 0 ? sibling.prevSibling : sibling.nextSibling
  }
  return sibling
}

function orderedItemAtNestedPrefix(
  state: EditorState,
  tree: MarkdownTree,
  line: { from: number; to: number },
  start: number
): MarkdownNode | null {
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

function parsedTree(state: EditorState, position: number): MarkdownTree | null {
  const parsed = syntaxTree(state)
  const target = Math.min(state.doc.length, position + 2048)
  return parsed.length >= target ? parsed : ensureSyntaxTree(state, target) ?? parsed
}

function parsedParagraphAt(tree: MarkdownTree, position: number): boolean {
  for (let node: MarkdownNode | null = tree.resolve(position, 1); node; node = node.parent) {
    if (node.name === "Paragraph") return true
    if (node.name === "ListItem" || node.name === "FencedCode" || node.name === "CodeBlock") return false
  }
  return false
}

function confirmedPlainParagraphMove(
  state: EditorState,
  tree: MarkdownTree,
  from: number,
  to: number,
  direction: -1 | 1
): boolean {
  if (from !== to) return false
  const line = state.doc.lineAt(from)
  const neighborNumber = line.number + direction
  if (neighborNumber < 1 || neighborNumber > state.doc.lines) return false
  const neighbor = state.doc.line(neighborNumber)
  if (Math.max(line.to, neighbor.to) > tree.length) return false
  return parsedParagraphAt(tree, line.from) && parsedParagraphAt(tree, neighbor.from)
}

function isBlankSeparatorLine(text: string): boolean {
  return /^(?:[ \t]*>)*[ \t]*$/.test(text)
}

function orderedListItemAt(state: EditorState, tree: MarkdownTree, position: number, side: -1 | 1): ItemLookup {
  const line = state.doc.lineAt(position)
  if (isBlankSeparatorLine(line.text)) {
    // Whitespace-only lines still belong to fenced/indented code in a list.
    // Consume the shortcut there so CodeMirror's raw line mover cannot pull
    // the blank payload line across the code fence. Outside list code these
    // remain ordinary blank separators and keep their native behavior.
    for (let node: MarkdownNode | null = tree.resolve(line.from, side); node; node = node.parent) {
      if (node.name === "FencedCode" || node.name === "CodeBlock") {
        return { kind: "blocked", consume: insideOrderedList(node) }
      }
    }
    if (blankLineBetweenItems(state, tree, line)) return { kind: "blocked", consume: true }
    return { kind: "none" }
  }
  if (side > 0) {
    // Resolve the actual caret first. Only use the line prefix when the
    // caret is still in indentation or a quote/list marker; otherwise a
    // same-line nested list would incorrectly resolve to its outer item.
    const markerStart = /^(?:[ \t]*>)*[ \t]*/.exec(line.text)?.[0].length ?? 0
    if (position <= line.from + markerStart) {
      const wrappedItem = orderedItemAtNestedPrefix(state, tree, line, line.from + markerStart)
      if (wrappedItem) return { kind: "item", item: wrappedItem }
      position = line.from + markerStart
    }
  }
  for (let item: MarkdownNode | null = tree.resolve(position, side); item; item = item.parent) {
    if (item.name === "FencedCode" || item.name === "CodeBlock") {
      return { kind: "blocked", consume: insideOrderedList(item) }
    }
    if (item.name === "ListItem") {
      return item.parent?.name === "OrderedList"
        ? { kind: "item", item }
        : { kind: "blocked", consume: insideOrderedList(item) }
    }
  }
  return { kind: "none" }
}

function blankLineBetweenItems(state: EditorState, tree: MarkdownTree, line: { from: number; to: number; number: number }): boolean {
  let previous = line.number > 1 ? state.doc.line(line.number - 1) : null
  while (previous && isBlankSeparatorLine(previous.text)) previous = previous.number > 1 ? state.doc.line(previous.number - 1) : null
  let next = line.number < state.doc.lines ? state.doc.line(line.number + 1) : null
  while (next && isBlankSeparatorLine(next.text)) next = next.number < state.doc.lines ? state.doc.line(next.number + 1) : null
  if (!previous || !next) return false
  const previousLists = orderedListsContaining(tree, previous.to, -1)
  const nextLists = orderedListsContaining(tree, next.from, 1)
  if (previousLists.some(previousList => nextLists.some(nextList =>
    previousList.from === nextList.from && previousList.to === nextList.to
  ))) return true
  const previousItem = orderedListItemAtCaret(state, tree, previous.to)
  const nextItem = orderedListItemAtCaret(state, tree, next.from)
  return previousItem.kind === "item" && nextItem.kind === "item" &&
    previousItem.item.parent?.name === "OrderedList" &&
    previousItem.item.parent?.from === nextItem.item.parent?.from &&
    previousItem.item.parent?.to === nextItem.item.parent?.to
}

function orderedListsContaining(tree: MarkdownTree, position: number, side: -1 | 1): MarkdownNode[] {
  const lists: MarkdownNode[] = []
  for (let node: MarkdownNode | null = tree.resolve(position, side); node; node = node.parent) {
    if (node.name === "OrderedList") lists.push(node)
  }
  return lists
}

function orderedListItemAtCaret(state: EditorState, tree: MarkdownTree, position: number): ItemLookup {
  const forward = orderedListItemAt(state, tree, position, 1)
  // At the end of an item, Lezer's forward-biased lookup can resolve to the
  // surrounding document. Retry left only when the forward position is not
  // inside code or an unordered item.
  return forward.kind === "none" ? orderedListItemAt(state, tree, position, -1) : forward
}

function routesOrderedListMove(lookup: ItemLookup): boolean {
  return lookup.kind === "item" || (lookup.kind === "blocked" && lookup.consume)
}

function orderedListContextInTree(tree: MarkdownTree, from: number, to: number): boolean {
  if (from === to) return false
  let found = false
  tree.iterate({
    from,
    to,
    enter(node) {
      if (node.name === "OrderedList" && node.from < to && node.to > from) found = true
      return !found
    }
  })
  return found
}

export function hasOrderedListItemContextInRange(state: EditorState, from: number, to: number): boolean {
  if (!Number.isFinite(from) || !Number.isFinite(to)) return Boolean(state.facet(language))
  from = Math.max(0, Math.min(state.doc.length, Math.trunc(from)))
  to = Math.max(0, Math.min(state.doc.length, Math.trunc(to)))
  if (from > to) [from, to] = [to, from]
  if (from === to) return hasOrderedListItemContextAt(state, from)
  const tree = parsedTree(state, to)
  if (!tree || tree.length < to) return Boolean(state.facet(language))
  return orderedListContextInTree(tree, from, to)
}

export function hasOrderedListItemContextAt(state: EditorState, position: number): boolean {
  if (!Number.isFinite(position)) return false
  position = Math.max(0, Math.min(state.doc.length, Math.trunc(position)))
  const tree = parsedTree(state, position)
  // An incomplete Markdown parse cannot distinguish an ordered-list item
  // from nearby source. Route the shortcut to the shared keymap so its
  // move command can consume the key without moving a presentation block.
  if (!tree || tree.length < position) return Boolean(state.facet(language))
  return routesOrderedListMove(orderedListItemAtCaret(state, tree, position))
}

export function hasOrderedListItemContext(state: EditorState): boolean {
  if (state.selection.ranges.length !== 1) {
    return state.selection.ranges.some(({ from, to }) => hasOrderedListItemContextInRange(state, from, to))
  }
  const { from, to, head } = state.selection.main
  const tree = parsedTree(state, to)
  // An incomplete Markdown parse cannot distinguish an ordered-list item
  // from nearby source. Route the shortcut to the shared keymap so its
  // move command can consume the key without moving a presentation block.
  if (!tree || tree.length < to) return Boolean(state.facet(language))
  if (orderedListContextInTree(tree, from, to)) return true
  const positions = from === to ? [head] : [head, from, to - 1]
  for (const position of positions) {
    const side = position === to - 1 && from !== to ? -1 : 1
    const lookup = orderedListItemAt(state, tree, position, side)
    if (routesOrderedListMove(lookup)) return true
    if (lookup.kind === "none" && side > 0 && routesOrderedListMove(orderedListItemAt(state, tree, position, -1))) return true
  }
  return false
}

function insideOrderedList(node: MarkdownNode): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.name === "OrderedList") return true
  }
  return false
}

export function moveOrderedListItems(state: EditorState, direction: -1 | 1): Transaction | null {
  if (state.readOnly) return null
  if (state.selection.ranges.length !== 1) {
    return state.selection.ranges.some(({ from, to }) => hasOrderedListItemContextInRange(state, from, to))
      ? state.update()
      : null
  }

  const { from, to, anchor, head } = state.selection.main
  // The parser usually has the visible text ready. Give it a small margin
  // beyond the selection so a list cut off at the parse boundary stays intact.
  const tree = parsedTree(state, to)
  // Without enough syntax to identify the item and its neighbor, a raw
  // line move could separate a marker from its continuation.
  if (!tree) return state.facet(language) ? state.update() : null
  if (tree.length < to) return state.facet(language) ? state.update() : null

  // Keep nested code and unordered items from falling through to an enclosing ordered item.
  const forward = orderedListItemAt(state, tree, from, 1)
  const firstLookup = forward.kind === "none" ? orderedListItemAt(state, tree, from, -1) : forward
  const first = firstLookup.kind === "item" ? firstLookup.item : null
  const end = to > from && state.doc.lineAt(to).from === to ? to - 1 : to
  const lastLookup = to === from ? firstLookup : orderedListItemAt(state, tree, end, -1)
  const last = lastLookup.kind === "item" ? lastLookup.item : null
  const overlapsOrderedList = orderedListContextInTree(tree, from, to)
  if ((firstLookup.kind === "item") !== (lastLookup.kind === "item")) return state.update()
  if (first && last && (first.parent?.from !== last.parent?.from || first.parent?.to !== last.parent?.to)) {
    // A selected range can cross an outer list and a nested list. Moving its
    // raw lines would detach continuation content from either list item.
    return state.update()
  }
  if (!first || !last || first.parent?.from !== last.parent?.from || first.parent?.to !== last.parent?.to) {
    const consumedContext = overlapsOrderedList || firstLookup.kind === "blocked" && firstLookup.consume ||
      lastLookup.kind === "blocked" && lastLookup.consume
    if (consumedContext) return state.update()
    if (!first && !last && tree.length < state.doc.length) {
      return confirmedPlainParagraphMove(state, tree, from, to, direction) ? null : state.update()
    }
    return null
  }

  const list = first.parent
  // A list at the edge of a partial parse has no confirmed end boundary.
  // Lezer can end the list node just before the tree boundary while leaving
  // more indented continuation paragraphs unparsed, so require either the
  // end of the document or a parsed following block before rewriting it.
  if (list && tree.length < state.doc.length) {
    let following = list.nextSibling
    while (following?.name === "QuoteMark") following = following.nextSibling
    if (!following || list.to >= tree.length) return state.update()
  }

  const neighbor = direction < 0 ? siblingItem(first, -1) : siblingItem(last, 1)
  // An ordered-list move stops at the edge of its list. Falling back to a
  // raw line move could split the item or change the list's starting marker.
  if (!neighbor || (neighbor.to === tree.length && tree.length < state.doc.length)) return state.update()

  let quoteDepth = 0
  for (let parent = first.parent?.parent; parent; parent = parent.parent) {
    if (parent.name === "Blockquote") quoteDepth++
  }

  const slots = []
  for (let item: MarkdownNode | null = list?.firstChild ?? null; item; item = siblingItem(item, 1)) {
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
  }
  const firstIndex = slots.findIndex(slot => slot.item.from === first.from)
  const lastIndex = slots.findIndex(slot => slot.item.from === last.from)
  const neighborIndex = slots.findIndex(slot => slot.item.from === neighbor.from)
  if (firstIndex < 0 || lastIndex < firstIndex || neighborIndex < 0) return state.update()
  const moved = slots.slice()
  if (direction < 0) {
    const selected = moved.slice(firstIndex, lastIndex + 1)
    const adjacent = moved[neighborIndex]
    if (!adjacent) return state.update()
    moved.splice(neighborIndex, selected.length + 1, ...selected, adjacent)
  } else {
    const selected = moved.slice(firstIndex, lastIndex + 1)
    const adjacent = moved[neighborIndex]
    if (!adjacent) return state.update()
    moved.splice(firstIndex, selected.length + 1, adjacent, ...selected)
  }

  const firstMarker = /^(\d+)([.)])$/.exec(slots[0] ? state.doc.sliceString(slots[0].marker.from, slots[0].marker.to) : "")
  if (!firstMarker) return state.update()
  const listStart = Number(firstMarker[1])
  if (!Number.isSafeInteger(listStart) || listStart < 0) return state.update()
  const delimiter = firstMarker[2]
  const numberedMarkers = slots.map((slot, index) => {
    const marker = /^(\d+)([.)])$/.exec(state.doc.sliceString(slot.marker.from, slot.marker.to))
    const number = listStart + index
    return marker && marker[2] === delimiter && number <= 999_999_999 ? `${number}${delimiter}` : null
  })
  if (numberedMarkers.some(marker => marker === null)) return state.update()

  // Keep the marker and container prefix of each position. Reindent
  // continuation lines when moving to a marker with a different width.
  const changes = []
  let shift = 0
  let mappedAnchor = anchor
  let mappedHead = head
  for (const [index, slot] of slots.entries()) {
    const entry = moved[index]
    const numberedMarker = numberedMarkers[index]
    if (!entry || !numberedMarker) return state.update()
    const entryMarkerEnd = entry.marker.to - entry.line.from
    const slotMarkerStart = slot.marker.from - slot.line.from
    const markerEnd = slotMarkerStart + numberedMarker.length
    const entryTail = entry.line.text.slice(entryMarkerEnd)
    const slotPrefix = slot.line.text.slice(0, slotMarkerStart) + numberedMarker
    const indentChanges = []
    const padding = leadingWhitespace(entryTail)
    const oldSlotMarkerEnd = slot.marker.to - slot.line.from
    const slotPadding = leadingWhitespace(slot.line.text.slice(oldSlotMarkerEnd))
    const originColumn = countColumn(entry.line.text.slice(0, entryMarkerEnd), 4)
    const destinationColumn = countColumn(slotPrefix, 4)
    const paddingWidth = countColumn(entry.line.text.slice(0, entryMarkerEnd + padding.length), 4) - originColumn
    const slotPaddingWidth = countColumn(slotPrefix + slotPadding, 4) - destinationColumn
    if (entryTail.trim() && (paddingWidth > 4 || slotPaddingWidth > 4)) return state.update()

    // An empty marker has an implicit one-space content column. Moving it
    // above an indented sibling block could make that outside block part of
    // the empty list item, so leave the source untouched at this boundary.
    if (!entryTail.trim() && entry.end === entry.line.to && !siblingItem(slot.item, 1)) {
      let following = slot.item.parent?.nextSibling
      while (following?.name === "QuoteMark") following = following.nextSibling
      if (following) {
        const followingLine = state.doc.lineAt(following.from)
        const followingQuoteEnd = afterQuotes(followingLine.text, quoteDepth)
        if (followingQuoteEnd !== null) {
          const followingIndent = leadingWhitespace(followingLine.text.slice(followingQuoteEnd))
          const followingPrefixWidth = countColumn(followingLine.text.slice(0, followingQuoteEnd), 4)
          const followingIndentWidth = countColumn(
            followingLine.text.slice(0, followingQuoteEnd + followingIndent.length), 4
          ) - followingPrefixWidth
          if (followingIndentWidth >= contentColumn(slotPrefix, markerEnd)) return state.update()
        }
      }
    }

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

    // Shrinking the final marker can pull an indented sibling block into
    // the last item. Leave the move untouched if its indentation falls
    // between the old and new content columns.
    if (!siblingItem(slot.item, 1)) {
      const oldSlotContentColumn = contentColumn(slot.line.text, slot.marker.to - slot.line.from)
      if (newStart < oldSlotContentColumn) {
        let following = slot.item.parent?.nextSibling
        while (following?.name === "QuoteMark") following = following.nextSibling
        if (following) {
          const followingLine = state.doc.lineAt(following.from)
          const quoteEnd = afterQuotes(followingLine.text, quoteDepth)
          if (quoteEnd !== null) {
            const indent = leadingWhitespace(followingLine.text.slice(quoteEnd))
            const prefixWidth = countColumn(followingLine.text.slice(0, quoteEnd), 4)
            const followingIndent = countColumn(followingLine.text.slice(0, quoteEnd + indent.length), 4) - prefixWidth
            if (followingIndent >= newStart && followingIndent < oldSlotContentColumn) return state.update()
          }
        }
      }
    }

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
            const node = tree.resolve(line.from + end, end === line.length ? -1 : 1)
            const code = enclosingCode(node)
            if (code) {
              const isFenceMarkerLine = code.name === "FencedCode" &&
                [...code.getChildren("CodeMark")].some(mark => state.doc.lineAt(mark.from).number === line.number)
              const hasQuotedTabContent = code.name === "FencedCode" && !isFenceMarkerLine &&
                blockquoteDepthInsideItem(code, entry.item) > 0 &&
                line.text.indexOf("\t", line.text.lastIndexOf(">")) >= 0
              // A quoted fence content line can use its tab's absolute
              // column as rendered code indentation. When shrinking a
              // marker, leave that literal prefix in place; adjusting it
              // from the opening fence's width loses rendered spaces on a
              // move back across the marker-width boundary.
              if (newStart < oldStart && hasQuotedTabContent) continue
              const replacement = codeIndentReplacement(
                state, code, line, quoteEnd, end, quoteDepth, prefixWidth, oldStart, newStart
              )
              if (!replacement) return state.update()
              indentChanges.push({
                from: replacement.from - entry.marker.to,
                to: replacement.to - entry.marker.to,
                insert: replacement.insert
              })
              continue
            }
            let structuralEnd = quoteEnd
            let structuralWidth = 0
            while (structuralWidth < oldStart) {
              structuralEnd++
              structuralWidth = countColumn(line.text.slice(0, structuralEnd), 4) - prefixWidth
            }
            // Tabs that contribute to Markdown indentation must become
            // spaces when a move changes the tab-stop alignment.
            if ((newStart - oldStart) % 4 !== 0 &&
                line.text.slice(structuralEnd, end).includes("\t")) {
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
    const markerDelta = numberedMarker.length - (slot.marker.to - slot.marker.from)
    const destination = slot.marker.to + shift + markerDelta
    const mapPosition = (position: number) => {
      if (position < entry.marker.to) {
        const sourceMarkerStart = entry.marker.from - entry.line.from
        const relative = position - entry.line.from
        const destinationMarkerStart = slot.marker.from - slot.line.from
        if (relative < sourceMarkerStart) {
          return slot.line.from + shift + Math.min(relative, destinationMarkerStart)
        }
        const destinationMarkerLength = numberedMarker.length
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
    if (numberedMarker !== state.doc.sliceString(slot.marker.from, slot.marker.to)) {
      changes.push({ from: slot.marker.from, to: slot.marker.to, insert: numberedMarker })
    }
    const slotBody = state.doc.sliceString(slot.marker.to, slot.end)
    if (insert.toString() !== slotBody) changes.push({ from: slot.marker.to, to: slot.end, insert })
    shift += markerDelta + insert.length - (slot.end - slot.marker.to)

    if (!siblingItem(slot.item, 1)) {
      let following = slot.item.parent?.nextSibling
      while (following?.name === "QuoteMark") following = following.nextSibling
      const lastLine = state.doc.lineAt(slot.end)
      if ((following?.name === "Paragraph" || following?.name === "SetextHeading1" || following?.name === "SetextHeading2" || following?.name === "HTMLBlock" || following?.name === "LinkReference") &&
          state.doc.lineAt(following.from).number === lastLine.number + 1) {
        // A following block could become a lazy continuation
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
    userEvent: "move.line",
    effects: orderedListMoveHistoryEffect.of(true),
    annotations: isolateHistory.of("full")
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

function enclosingCode(node: MarkdownNode): MarkdownNode | null {
  for (let current: MarkdownNode | null = node; current; current = current.parent) {
    if (current.name === "FencedCode" || current.name === "CodeBlock") return current
  }
  return null
}

function blockquoteDepthInsideItem(node: MarkdownNode, item: MarkdownNode): number {
  let depth = 0
  for (let parent = node.parent; parent && parent !== item; parent = parent.parent) {
    if (parent.name === "Blockquote") depth++
  }
  return depth
}

function indentationPayload(text: string, startColumn: number, consumedColumn: number): string {
  let column = startColumn
  for (let index = 0; index < text.length; index++) {
    const character = text[index]
    if (column >= consumedColumn) return text.slice(index)
    const next = character === "\t" ? column + 4 - column % 4 : column + 1
    if (next > consumedColumn) {
      return character === "\t" ? " ".repeat(next - consumedColumn) + text.slice(index + 1) : text.slice(index)
    }
    column = next
  }
  return ""
}

function codeIndentReplacement(
  state: EditorState,
  code: MarkdownNode,
  line: { from: number; number: number; text: string },
  quoteEnd: number,
  indentEnd: number,
  quoteDepth: number,
  prefixWidth: number,
  oldStart: number,
  newStart: number
): { from: number; to: number; insert: string } | null {
  const indent = line.text.slice(quoteEnd, indentEnd)
  const delta = newStart - oldStart
  if (code.name === "CodeBlock") {
    let listItem: MarkdownNode | null = code.parent
    while (listItem && listItem.name !== "ListItem") listItem = listItem.parent
    const listMark = listItem?.getChild("ListMark")
    const markerLine = listMark ? state.doc.lineAt(listMark.from) : null
    const markerQuoteEnd = markerLine ? afterQuotes(markerLine.text, quoteDepth) : null
    const nestedContentColumn = markerLine && listMark && markerQuoteEnd !== null
      ? contentColumn(markerLine.text, listMark.to - markerLine.from)
      : oldStart
    const consumed = prefixWidth + nestedContentColumn + 4
    const payload = indentationPayload(indent, prefixWidth, consumed)
    return {
      from: line.from + quoteEnd,
      to: line.from + indentEnd,
      insert: " ".repeat(nestedContentColumn + delta + 4) + payload
    }
  }

  let openingMark: MarkdownNode | null = null
  for (let child = code.firstChild; child; child = child.nextSibling) {
    if (child.name === "CodeMark") { openingMark = child; break }
  }
  if (!openingMark) return null
  const openingLine = state.doc.lineAt(openingMark.from)
  const openingQuoteEnd = afterQuotes(openingLine.text, quoteDepth)
  if (openingQuoteEnd === null) return null
  const openingMarkerOffset = openingMark.from - openingLine.from
  const openingPrefixWidth = countColumn(openingLine.text.slice(0, openingQuoteEnd), 4)
  const fenceIndent = countColumn(openingLine.text.slice(0, openingMarkerOffset), 4) - openingPrefixWidth
  const marksThisLine = [...code.getChildren("CodeMark")].some(mark => state.doc.lineAt(mark.from).number === line.number)
  const currentIndentWidth = countColumn(line.text.slice(0, indentEnd), 4) - prefixWidth
  if (marksThisLine) {
    return {
      from: line.from + quoteEnd,
      to: line.from + indentEnd,
      insert: " ".repeat(Math.max(0, currentIndentWidth + delta))
    }
  }
  const payload = indentationPayload(indent, prefixWidth, prefixWidth + fenceIndent)
  return {
    from: line.from + quoteEnd,
    to: line.from + indentEnd,
    insert: " ".repeat(Math.max(0, fenceIndent + delta)) + payload
  }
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

export function runOrderedListMove(view: OrderedListMoveView, direction: -1 | 1): boolean {
  const transaction = moveOrderedListItems(view.state, direction)
  if (!transaction) return false
  view.dispatch(transaction)
  return true
}

function move(direction: -1 | 1): Command {
  return view => runOrderedListMove(view, direction)
}

export const orderedListMoveKeymap = Prec.high(keymap.of([
  { key: "Alt-ArrowUp", run: move(-1) },
  { key: "Alt-ArrowDown", run: move(1) }
]))
