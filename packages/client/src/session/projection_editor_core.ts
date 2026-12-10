import { fragmentedTableSourceOffset, tableRelativeForVisible, tableVisibleForSource } from "./table_motion.js"
import { alignSourceOffset, alignVisibleOffset, visibleBlockText } from "./projection_input.js"
import { applyVisualAssistInsert, type AssistInsertEdit } from "./projection_assist.js"
import { mathEndPlacement, mathMatchForSpan } from "./projection_math.js"
import { paintProjectionSelections } from "./projection_selections.js"

export interface ProjectionEditorRange {
  start: number
  end: number
}

export interface ProjectionEditorRegion {
  id: string
  block_id?: string
  kind: string
  role?: string
  editable: boolean
  range?: ProjectionEditorRange
  source_range?: ProjectionEditorRange
  content_range: ProjectionEditorRange
  delimiter_range?: ProjectionEditorRange
}

interface ProjectionEditorShiftable {
  id?: string
  block_id?: string
  range?: ProjectionEditorRange
  source_range?: ProjectionEditorRange
  content_range?: ProjectionEditorRange
  delimiter_range?: ProjectionEditorRange
}

interface ProjectionEditorBlock {
  id: string
  range: ProjectionEditorRange
}

interface ProjectionEditorSlide extends ProjectionEditorShiftable {
  blocks?: ProjectionEditorBlock[]
  directives?: ProjectionEditorShiftable[]
  editable_regions?: ProjectionEditorRegion[]
}

export interface ProjectionEditorMap extends ProjectionEditorShiftable {
  source_length?: number
  slides?: ProjectionEditorSlide[]
  directives?: ProjectionEditorShiftable[]
  editable_regions?: ProjectionEditorRegion[]
}

export interface ProjectionEditorEngine {
  value: string
  selectionStart: number
  selectionEnd: number
  selectionHead: number
  selectionRanges?: Array<{ anchor: number; head: number }>
  vimEnabled: boolean
  insertMode: boolean
  replaceRanges(changes: Array<{ from: number; to: number; insert: string }>): void
  setSelectionRange(anchor: number, head?: number): void
}

export interface ProjectionEditorCoreDeps {
  syncActiveMath(root: Element | null, flush: () => void): void
  syncActiveInline(root: Element | null, getSource: (block: Element) => string | null, flush: () => void): void
  inlinePointForSourceOffset(fragments: Element[], source: string, offset: number): [Node, number] | null
  visibleOffsetAtPoint(block: Element, node: Node | null, offset: number): number | null
  sourceOffsetForVisibleOffset(source: string, offset: number): number
  visibleOffsetForSourceOffset(source: string, offset: number): number
  pointAtVisibleOffset(block: Element, offset: number): [Node, number]
  renderInlineMath(element: Element): void
}

export interface ProjectionCaret {
  blockId: string
  visibleOffset: number
}

export interface ProjectionCaretRestore {
  sourceOffset: number
  preferredBlockId: string | null
}

export interface ProjectionSelectionPoint {
  element: HTMLElement
  node: Node
  offset: number
  visibleOffset: number
  blockId: string
}

export interface ProjectionEditorCoreHost {
  getMap(): ProjectionEditorMap | null | undefined
  getRoot(): Element | null
  getEditor(): ProjectionEditorEngine | null | undefined
  getSelection(): Selection | null
  hasEditorHost(): boolean
  captureCaret(): { blockId: string; sourceOffset: number } | null
  selectionPointForSourceOffset(sourceOffset: number, preferredBlockId?: string | null): ProjectionSelectionPoint | null
  syncEngineSelectionFromCaret(): void
  shiftMapAfterEdit(from: number, to: number, replacementLength: number, editedBlockId?: string | null): void
  getElementNodeType(): number
  getBlockFragments(blockId: string | undefined, liveBlock?: Element | null): Element[]
  getVisibleTextLength(element: Element): number
  getVisibleOffsetInBlockGroup(element: Element, node: Node | null, offset: number): number | null
  getProjectionFresh(): boolean | undefined
  setPendingCaretRestore(value: ProjectionCaretRestore): void
  getLastProjectionCaret(): ProjectionCaret | null | undefined
  setLastProjectionCaret(value: ProjectionCaret): void
  getLastRevealSyncKey(): { blockId: string | null | undefined; span: Element | null | undefined }
  setLastRevealSyncKey(blockId: string | null, span: Element | null): void
  hasPendingProjectionEdits(): boolean
  getCaretSyncEstablished(): boolean
  setCaretSyncEstablished(value: boolean): void
  isSourceMode(): boolean
  getPendingProjectionFrame(): number | undefined
  setPendingProjectionFrame(value: number | undefined): void
  scheduleFrame(callback: () => void): number | undefined
  cancelFrame(handle: number): void
  flushPendingProjectionEdits(): void
  inlineRevealSource(block: Element): string | null
  getBlock(blockId: string | undefined): ProjectionEditorBlock | undefined
  deps: ProjectionEditorCoreDeps
}

const REVEAL_MARKER_SELECTOR = ".editor-math-active, .editor-inline-active, [data-editor-math-source], em, strong, del, s, code, a, span.document-link.unresolved"

class ProjectionEditorCoreAlgorithms {
  constructor(private readonly host: ProjectionEditorCoreHost) {}

  allRegions(): ProjectionEditorRegion[] {
    const map = this.host.getMap()
    return map?.editable_regions || map?.slides?.flatMap((slide) => slide.editable_regions || []) || []
  }

  regionForBlock(blockId: string | undefined): ProjectionEditorRegion | null {
    return this.allRegions().find((region) => region.block_id === blockId) || null
  }

  regionRangeForBlock(blockId: string | null): ProjectionEditorRange | null {
    if (!blockId) return null
    const region = this.regionForBlock(blockId)
    if (!region) return null
    return { start: region.content_range.start, end: region.content_range.end }
  }

  shiftMapAfterEdit(from: number, to: number, replacementLength: number, editedBlockId: string | null = null): void {
    const map = this.host.getMap()
    if (!map) return

    const delta = replacementLength - (to - from)
    const shifted = new Set<object>()
    const shiftRange = (range: ProjectionEditorRange | undefined, editedBlock: boolean): void => {
      if (!range) return
      const shiftStart = (position: number): number => {
        if (position === from && editedBlock) return position
        if (position <= from) return position
        if (position >= to) return position + delta
        return from
      }
      const shiftEnd = (position: number): number => {
        if (from === to && position === from) return editedBlock ? from + replacementLength : position
        if (position <= from) return position
        if (position >= to) return position + delta
        return editedBlock ? from + replacementLength : from
      }
      range.start = shiftStart(range.start)
      range.end = Math.max(range.start, shiftEnd(range.end))
    }
    const shiftObject = (object: ProjectionEditorShiftable | null | undefined): void => {
      if (!object || shifted.has(object)) return
      shifted.add(object)
      const editedBlock = object.id === editedBlockId || object.block_id === editedBlockId
      shiftRange(object.range, editedBlock)
      shiftRange(object.source_range, editedBlock)
      shiftRange(object.content_range, editedBlock)
      shiftRange(object.delimiter_range, editedBlock)
    }

    map.source_length = Number(map.source_length || 0) + delta
    map.slides?.forEach((slide) => {
      shiftObject(slide)
      slide.blocks?.forEach(shiftObject)
      slide.directives?.forEach(shiftObject)
      slide.editable_regions?.forEach(shiftObject)
    })
    map.directives?.forEach(shiftObject)
    map.editable_regions?.forEach(shiftObject)
  }

  captureCaret(): { blockId: string; sourceOffset: number } | null {
    const root = this.host.getRoot()
    const selection = this.host.getSelection()
    const focusNode = selection?.focusNode ?? null
    const container = focusNode
      ? (focusNode.nodeType === this.host.getElementNodeType() ? focusNode : focusNode.parentElement) as Element | null
      : null
    const block = container?.closest?.("[data-editor-block-id]") as HTMLElement | null | undefined
    const liveBlock = block && root?.contains(block) ? block : null
    const current: ProjectionCaret | null | undefined = liveBlock
      ? { blockId: liveBlock.dataset.editorBlockId ?? "", visibleOffset: this.host.getVisibleOffsetInBlockGroup(liveBlock, focusNode, selection?.focusOffset ?? 0) ?? -1 }
      : this.host.getLastProjectionCaret()
    if (!current || current.visibleOffset < 0) return null

    const region = this.regionForBlock(current.blockId)
    const editor = this.host.getEditor()
    if (!region || !editor) return null
    const source = editor.value.slice(region.content_range.start, region.content_range.end)
    const fragments = this.host.getBlockFragments(current.blockId, liveBlock)

    const activeDisplayMath = container?.closest?.(".editor-math-active.editor-live-math-display")
    if (focusNode && activeDisplayMath && source === activeDisplayMath.textContent) {
      const offset = this.host.deps.visibleOffsetAtPoint(activeDisplayMath, focusNode, selection?.focusOffset ?? 0)
      if (offset !== null) return { blockId: current.blockId, sourceOffset: region.content_range.start + offset }
    }
    const activeMath = container?.closest?.(".editor-math-active")
    if (focusNode && activeMath) {
      const match = mathMatchForSpan(fragments, source, activeMath)
      if (match) {
        const offset = this.host.deps.visibleOffsetAtPoint(activeMath, focusNode, selection?.focusOffset ?? 0)
        if (offset !== null) return { blockId: current.blockId, sourceOffset: region.content_range.start + match.start + offset }
      }
    }

    if (fragments.length > 1 && fragments.some((fragment) => fragment.querySelector?.("table"))) {
      if (!focusNode || !block || !fragments.includes(block)) return null
      const point = fragmentedTableSourceOffset(source, fragments, focusNode, selection?.focusOffset ?? 0)
      return point.kind === "mapped"
        ? { blockId: current.blockId, sourceOffset: region.content_range.start + point.offset }
        : null
    }
    for (const fragment of fragments) {
      const tableRelative = tableRelativeForVisible(source, fragment, current.visibleOffset)
      if (tableRelative !== null) return { blockId: current.blockId, sourceOffset: region.content_range.start + tableRelative }
    }
    const visibleText = fragments.map((fragment) => visibleBlockText(fragment)).join("")
    const aligned = fragments.length > 0 ? alignVisibleOffset(source, visibleText, current.visibleOffset) : null
    return {
      blockId: current.blockId,
      sourceOffset: region.content_range.start + (aligned ?? this.host.deps.sourceOffsetForVisibleOffset(source, current.visibleOffset))
    }
  }

  mapNativePointToSource(node: Node | null, offset: number): number | null {
    if (!node) return null
    const container = (node.nodeType === this.host.getElementNodeType() ? node : node.parentElement) as Element | null
    const block = container?.closest?.("[data-editor-block-id]") as HTMLElement | null | undefined
    const root = this.host.getRoot()
    const blockId = block?.dataset.editorBlockId
    if (!block || !blockId || !root?.contains(block)) return null
    const visibleOffset = this.host.getVisibleOffsetInBlockGroup(block, node, offset)
    const region = this.regionForBlock(blockId)
    const editor = this.host.getEditor()
    if (visibleOffset === null || !region || !editor) return null
    const source = editor.value.slice(region.content_range.start, region.content_range.end)
    const fragments = this.host.getBlockFragments(blockId, block)

    const activeDisplayMath = container?.closest?.(".editor-math-active.editor-live-math-display")
    if (activeDisplayMath && source === activeDisplayMath.textContent) {
      const mathOffset = this.host.deps.visibleOffsetAtPoint(activeDisplayMath, node, offset)
      if (mathOffset !== null) return region.content_range.start + mathOffset
    }
    const activeMath = container?.closest?.(".editor-math-active")
    if (activeMath) {
      const match = mathMatchForSpan(fragments, source, activeMath)
      if (match) {
        const mathOffset = this.host.deps.visibleOffsetAtPoint(activeMath, node, offset)
        if (mathOffset !== null) return region.content_range.start + match.start + mathOffset
      }
    }
    if (fragments.length > 1 && fragments.some((fragment) => fragment.querySelector?.("table"))) {
      if (!fragments.includes(block)) return null
      const point = fragmentedTableSourceOffset(source, fragments, node, offset)
      return point.kind === "mapped" ? region.content_range.start + point.offset : null
    }
    for (const fragment of fragments) {
      const tableRelative = tableRelativeForVisible(source, fragment, visibleOffset)
      if (tableRelative !== null) return region.content_range.start + tableRelative
    }
    const visibleText = fragments.map((fragment) => visibleBlockText(fragment)).join("")
    const aligned = fragments.length > 0 ? alignVisibleOffset(source, visibleText, visibleOffset) : null
    return region.content_range.start + (aligned ?? this.host.deps.sourceOffsetForVisibleOffset(source, visibleOffset))
  }

  selectionPointForSourceOffset(sourceOffset: number, preferredBlockId: string | null = null): ProjectionSelectionPoint | null {
    const root = this.host.getRoot()
    const editor = this.host.getEditor()
    if (!root || !editor) return null
    const regions = this.allRegions().filter((region) => region.editable)
    let gapRegion: ProjectionEditorRegion | null = null
    let prevEnd = -1
    for (const candidate of regions) {
      if (sourceOffset > prevEnd && sourceOffset < candidate.content_range.start) {
        gapRegion = candidate
        break
      }
      prevEnd = candidate.content_range.end
    }
    const region = regions.find((candidate) => candidate.block_id === preferredBlockId) ||
      regions.find((candidate) => sourceOffset >= candidate.content_range.start && sourceOffset <= candidate.content_range.end) ||
      gapRegion ||
      regions.reduce((closest, candidate) => {
        if (!closest) return candidate
        const distance = Math.min(Math.abs(sourceOffset - candidate.content_range.start), Math.abs(sourceOffset - candidate.content_range.end))
        const closestDistance = Math.min(Math.abs(sourceOffset - closest.content_range.start), Math.abs(sourceOffset - closest.content_range.end))
        return distance < closestDistance ? candidate : closest
      }, null as ProjectionEditorRegion | null)
    if (!region) return null

    const source = editor.value.slice(region.content_range.start, region.content_range.end)
    const blocks = this.host.getBlockFragments(region.block_id)
    const relative = sourceOffset - region.content_range.start
    if (blocks.length > 1 && blocks.some((fragment) => fragment.querySelector?.("table"))) {
      for (const fragment of blocks) {
        for (const cell of fragment.querySelectorAll("th, td")) {
          const start = fragmentedTableSourceOffset(source, blocks, cell, 0)
          if (start.kind !== "mapped") continue
          let remaining = relative - start.offset
          if (remaining < 0 || remaining > (cell.textContent ?? "").length) continue
          let node: Node = cell
          while (node.childNodes.length) {
            let next: Node | null = null
            for (const child of node.childNodes) {
              const length = (child.textContent ?? "").length
              if (remaining <= length) { next = child; break }
              remaining -= length
            }
            if (!next) break
            node = next
          }
          const offset = node.nodeType === 3 ? remaining : 0
          const verified = fragmentedTableSourceOffset(source, blocks, node, offset)
          if (verified.kind !== "mapped" || verified.offset !== relative) continue
          const visibleOffset = this.host.getVisibleOffsetInBlockGroup(fragment, node, offset)
          if (visibleOffset === null) return null
          return { element: fragment as HTMLElement, node, offset, visibleOffset, blockId: region.block_id ?? "" }
        }
      }
      return null
    }

    const fragmentTexts = blocks.map((fragment) => visibleBlockText(fragment))
    const aligned = alignSourceOffset(source, fragmentTexts.join(""), relative)
    let visibleOffset: number
    let block: Element | undefined
    if (aligned !== null) {
      let remaining = aligned
      block = blocks.at(-1)
      for (let index = 0; index < blocks.length; index += 1) {
        const length = fragmentTexts[index]?.length ?? 0
        const candidate = blocks[index]
        if (!candidate) continue
        if (remaining <= length) {
          block = candidate
          break
        }
        remaining -= length
      }
      visibleOffset = remaining
    } else {
      visibleOffset = this.host.deps.visibleOffsetForSourceOffset(source, relative)
      block = blocks.at(-1)
      for (const candidate of blocks) {
        const length = this.host.getVisibleTextLength(candidate)
        if (visibleOffset <= length) {
          block = candidate
          break
        }
        visibleOffset -= length
      }
    }
    if (!block) return null
    const mathPoint = mathEndPlacement(blocks, source, relative)
    if (mathPoint) {
      const fragment = mathPoint.fragment as HTMLElement
      let preceding = 0
      for (const candidate of blocks) {
        if (candidate === mathPoint.fragment) break
        preceding += this.host.getVisibleTextLength(candidate)
      }
      const local = this.host.deps.visibleOffsetAtPoint(fragment, mathPoint.node, mathPoint.offset) ?? visibleOffset
      return { element: fragment, node: mathPoint.node, offset: mathPoint.offset, visibleOffset: preceding + local, blockId: region.block_id ?? "" }
    }
    const tableOffset = tableVisibleForSource(source, block, relative)
    if (tableOffset !== null) visibleOffset = tableOffset
    const point = this.host.deps.pointAtVisibleOffset(block, visibleOffset)
    return { element: block as HTMLElement, node: point[0], offset: point[1], visibleOffset, blockId: region.block_id ?? "" }
  }

  restoreCaret(sourceOffset: number, preferredBlockId: string | null = null): boolean {
    if (!this.host.getRoot() || !this.host.getEditor()) return false
    const point = this.host.selectionPointForSourceOffset(sourceOffset, preferredBlockId)
    if (!point) return false
    if (point.element.contentEditable !== "true") {
      if (this.host.getProjectionFresh() === false) this.host.setPendingCaretRestore({ sourceOffset, preferredBlockId })
      return false
    }
    const region = this.allRegions().find((candidate) => candidate.block_id === point.blockId)
    const fragments = this.host.getBlockFragments(point.blockId)
    const fragmentedTable = fragments.length > 1 && fragments.some((fragment) => fragment.querySelector?.("table"))
    const editor = this.host.getEditor()
    const inlinePoint = region && editor && !fragmentedTable ? this.host.deps.inlinePointForSourceOffset(
      fragments,
      editor.value.slice(region.content_range.start, region.content_range.end),
      sourceOffset - region.content_range.start
    ) : null
    point.element.focus({ preventScroll: true })
    this.host.getSelection()?.setPosition(inlinePoint?.[0] ?? point.node, inlinePoint?.[1] ?? point.offset)
    this.host.setLastProjectionCaret({ blockId: point.blockId, visibleOffset: point.visibleOffset })
    return true
  }

  restoreSelection(anchorSourceOffset: number, headSourceOffset: number, preferredBlockId: string | null = null): boolean {
    if (!this.host.getRoot() || !this.host.getEditor()) return false
    const anchor = this.host.selectionPointForSourceOffset(anchorSourceOffset, preferredBlockId)
    const head = this.host.selectionPointForSourceOffset(headSourceOffset, preferredBlockId)
    if (!anchor || !head || anchor.element.contentEditable !== "true" || head.element.contentEditable !== "true") return false
    head.element.focus({ preventScroll: true })
    this.host.getSelection()?.setBaseAndExtent(anchor.node, anchor.offset, head.node, head.offset)
    this.host.setLastProjectionCaret({ blockId: head.blockId, visibleOffset: head.visibleOffset })
    const root = this.host.getRoot()
    this.host.deps.syncActiveMath(root, () => this.host.flushPendingProjectionEdits())
    this.host.deps.syncActiveInline(root, (block) => this.host.inlineRevealSource(block), () => this.host.flushPendingProjectionEdits())
    return true
  }

  restoreSelections(): void {
    const root = this.host.getRoot()
    const editor = this.host.getEditor()
    if (!this.host.hasEditorHost() || !root || !editor) return
    if (this.host.isSourceMode()) {
      paintProjectionSelections(root, [], () => null)
      return
    }
    paintProjectionSelections(root, editor.selectionRanges ?? [], (sourceOffset) => {
      const point = this.host.selectionPointForSourceOffset(sourceOffset)
      return point ? { node: point.node, offset: point.offset } : null
    })
  }

  scheduleProjectionFlush(): void {
    if (this.host.getPendingProjectionFrame()) return
    this.host.setPendingProjectionFrame(this.host.scheduleFrame(() => {
      this.host.setPendingProjectionFrame(undefined)
      this.host.flushPendingProjectionEdits()
    }))
  }

  rememberProjectionCaret(): void {
    const root = this.host.getRoot()
    const selection = this.host.getSelection()
    const syncReveal = (): void => {
      this.host.deps.syncActiveMath(root, () => this.host.flushPendingProjectionEdits())
      this.host.deps.syncActiveInline(root, (block) => this.host.inlineRevealSource(block), () => this.host.flushPendingProjectionEdits())
      this.host.setLastRevealSyncKey(null, null)
    }
    if (!selection?.focusNode) {
      syncReveal()
      return
    }
    const focusNode = selection.focusNode
    const node = (focusNode.nodeType === this.host.getElementNodeType() ? focusNode : focusNode.parentElement) as Element | null
    const block = node?.closest?.("[data-editor-block-id]")
    if (!block || !root?.contains(block)) {
      syncReveal()
      return
    }
    const blockId = (block as HTMLElement).dataset.editorBlockId ?? ""
    const revealMarker = node?.closest?.(REVEAL_MARKER_SELECTOR) ?? null
    const previous = this.host.getLastRevealSyncKey()
    if (blockId !== previous.blockId || revealMarker !== previous.span) {
      this.host.deps.syncActiveMath(root, () => this.host.flushPendingProjectionEdits())
      this.host.deps.syncActiveInline(root, (element) => this.host.inlineRevealSource(element), () => this.host.flushPendingProjectionEdits())
      this.host.setLastRevealSyncKey(blockId, revealMarker)
    }
    const visibleOffset = this.host.getVisibleOffsetInBlockGroup(block, selection.focusNode, selection.focusOffset)
    if (visibleOffset === null) return
    this.host.setLastProjectionCaret({ blockId, visibleOffset })
    if ((block as HTMLElement).contentEditable === "true") this.host.syncEngineSelectionFromCaret()
  }

  syncEngineSelectionFromCaret(): void {
    const editor = this.host.getEditor()
    if (!editor || this.host.hasPendingProjectionEdits()) return
    if (editor.vimEnabled && !editor.insertMode && editor.selectionStart !== editor.selectionEnd) return
    const selection = this.host.getSelection()
    if (!selection?.isCollapsed || !selection.focusNode) return
    const focusNode = selection.focusNode
    const node = (focusNode.nodeType === this.host.getElementNodeType() ? focusNode : focusNode.parentElement) as Element | null
    const block = node?.closest?.("[data-editor-block-id]")
    const root = this.host.getRoot()
    if (!block || !root?.contains(block) || (block as HTMLElement).contentEditable !== "true") return
    const caret = this.host.captureCaret()
    if (!caret) return
    if (editor.selectionStart === caret.sourceOffset && editor.selectionEnd === caret.sourceOffset) {
      this.host.setCaretSyncEstablished(true)
      return
    }
    if (editor.vimEnabled && !editor.insertMode && this.host.getCaretSyncEstablished()) {
      const enginePoint = this.host.selectionPointForSourceOffset(editor.selectionHead, null)
      const currentSelection = this.host.getSelection()
      if (enginePoint && enginePoint.blockId === caret.blockId && currentSelection?.focusNode === enginePoint.node && currentSelection.focusOffset === enginePoint.offset) return
    }
    editor.setSelectionRange(caret.sourceOffset, caret.sourceOffset)
    this.host.setCaretSyncEstablished(true)
  }

  inlineRevealSource(block: Element): string | null {
    const blockId = (block as HTMLElement).dataset.editorBlockId
    const region = this.regionForBlock(blockId)
    const editor = this.host.getEditor()
    if (!region || !editor || ["table", "image"].includes(region.kind)) return null
    if (region.kind === "heading") {
      const start = this.host.getBlock(blockId)?.range.start
      if (typeof start === "number" && start < region.content_range.start) {
        return editor.value.slice(start, region.content_range.end)
      }
    }
    return editor.value.slice(region.content_range.start, region.content_range.end)
  }

  syncActiveMathAfterCaretMove(): void {
    this.host.deps.syncActiveMath(this.host.getRoot(), () => {})
  }

  applyVisualAssistInsert(edit: AssistInsertEdit, selection: Selection | null = this.host.getSelection()): boolean {
    return applyVisualAssistInsert({
      projectionTarget: this.host.getRoot(),
      allRegions: () => this.allRegions(),
      shiftMapAfterEdit: (from, to, length, blockId) => this.host.shiftMapAfterEdit(from, to, length, blockId),
      stageCaretRestore: (restore) => this.host.setPendingCaretRestore(restore)
    }, edit, selection)
  }
}

/** Shared projection behavior used by document and presentation editors. */
export class ProjectionEditorCore {
  private algorithms: ProjectionEditorCoreAlgorithms | null = null

  protected initializeProjectionCore(host: ProjectionEditorCoreHost): void {
    this.algorithms = new ProjectionEditorCoreAlgorithms(host)
  }

  private get core(): ProjectionEditorCoreAlgorithms {
    if (!this.algorithms) throw new Error("ProjectionEditorCore is not initialized.")
    return this.algorithms
  }

  allRegions(): ProjectionEditorRegion[] { return this.core.allRegions() }
  regionForBlock(blockId: string | undefined): ProjectionEditorRegion | null { return this.core.regionForBlock(blockId) }
  regionRangeForBlock(blockId: string | null): ProjectionEditorRange | null { return this.core.regionRangeForBlock(blockId) }
  shiftMapAfterEdit(from: number, to: number, replacementLength: number, editedBlockId: string | null = null): void { this.core.shiftMapAfterEdit(from, to, replacementLength, editedBlockId) }
  captureCaret(): { blockId: string; sourceOffset: number } | null { return this.core.captureCaret() }
  mapNativePointToSource(node: Node | null, offset: number): number | null { return this.core.mapNativePointToSource(node, offset) }
  selectionPointForSourceOffset(sourceOffset: number, preferredBlockId: string | null = null): ProjectionSelectionPoint | null { return this.core.selectionPointForSourceOffset(sourceOffset, preferredBlockId) }
  restoreCaret(sourceOffset: number, preferredBlockId: string | null = null): boolean { return this.core.restoreCaret(sourceOffset, preferredBlockId) }
  restoreSelection(anchorSourceOffset: number, headSourceOffset: number, preferredBlockId: string | null = null): boolean { return this.core.restoreSelection(anchorSourceOffset, headSourceOffset, preferredBlockId) }
  restoreSelections(): void { this.core.restoreSelections() }
  scheduleProjectionFlush(): void { this.core.scheduleProjectionFlush() }
  rememberProjectionCaret(): void { this.core.rememberProjectionCaret() }
  syncEngineSelectionFromCaret(): void { this.core.syncEngineSelectionFromCaret() }
  inlineRevealSource(block: Element): string | null { return this.core.inlineRevealSource(block) }
  syncActiveMathAfterCaretMove(): void { this.core.syncActiveMathAfterCaretMove() }
  applyVisualAssistInsert(edit: AssistInsertEdit, selection?: Selection | null): boolean { return this.core.applyVisualAssistInsert(edit, selection) }
}
