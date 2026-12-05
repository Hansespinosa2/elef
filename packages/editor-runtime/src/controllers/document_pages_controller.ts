import { Controller } from "@hotwired/stimulus"
import { appendPageFragment } from "@elef/client"
import { pointAtVisibleOffset, visibleOffsetAtPoint } from "./editor_caret.js"
import { markStage } from "../lib/stage_marks.js"
import { preserveSurfaceScroll } from "../lib/scroll_preservation.js"
import { PrintFreezeListeners, type PrintFreezeOptions } from "../lib/print_freeze.js"

interface DocumentPage {
  content: HTMLElement;
  number: number;
  page: HTMLElement;
  frame: HTMLElement;
}

interface TextMapEntry {
  node: Node;
  start: number;
  end: number;
}

interface TextMap {
  nodes: TextMapEntry[];
  text: string;
  root: Element;
}

interface CapturedCaret {
  blockId: string | undefined;
  flowId: string | undefined;
  visibleOffset: number;
  caretTargetId: string | null;
  caretTargetOffset: number | null;
}

const DESIGN_WIDTH = 794

const FLOW_TEXT_SELECTOR = "p, h1, h2, h3, h4, h5, h6, pre, li, td, th"
const HIDDEN_TEXT_SELECTOR = ".katex, .katex-mathml, [aria-hidden='true'], [contenteditable='false']"
const ART_ITEM_TOO_TALL = "ART_ITEM_TOO_TALL"

// S4 paginate counters: overflows() is the forced-layout hot spot, so the
// benchmark reads counts + accumulated ms from here (reset per pass).
type PaginateStats = {
  overflows: number
  overflowsMs: number
  overflowsMax: number
  probeOverflows: number
  probeOverflowsMs: number
  flows: number
  units: number
  batches: number
  replays: number
}

function paginateStats(): PaginateStats {
  const host = globalThis as { __paginateStats?: PaginateStats }
  host.__paginateStats ??= { overflows: 0, overflowsMs: 0, overflowsMax: 0, probeOverflows: 0, probeOverflowsMs: 0, flows: 0, units: 0, batches: 0, replays: 0 }
  return host.__paginateStats
}

function resetPaginateStats(): void {
  const stats = paginateStats()
  stats.overflows = 0
  stats.overflowsMs = 0
  stats.overflowsMax = 0
  stats.probeOverflows = 0
  stats.probeOverflowsMs = 0
  stats.flows = 0
  stats.units = 0
  stats.batches = 0
  stats.replays = 0
}

function now(): number {
  return typeof performance === "undefined" ? 0 : performance.now()
}

export default class extends Controller<HTMLElement> {
  static targets = ["surface"]

  declare active: boolean
  declare nextFlowId: number
  declare nextCaretTargetId: number
  declare paginationGeneration: number
  declare probingDepth: number
  declare openPage: DocumentPage | null
  declare resizeFrame: number | null
  declare reflowFrame: number | null
  declare reflowTimer: ReturnType<typeof setTimeout> | null
  declare paginatedOnce: boolean
  declare firstPassWithoutFonts: boolean
  declare resourceConnection: object | null
  declare resourceTimer: ReturnType<typeof setTimeout> | null
  declare watchedImages: Map<HTMLImageElement, () => void>
  declare boundResize: () => void
  declare form: Element | null
  declare modeChangedHandler: () => void
  declare boundFocusOut: () => void
  declare resizeObserver: ResizeObserver | null
  declare mutationObserver: MutationObserver | null
  declare surfaceTarget: HTMLElement
  declare pendingCaretRestore: CapturedCaret | null

  frozenForPrint = false
  pendingReflowWhileFrozen = false
  private readonly printFreezeListeners = new PrintFreezeListeners(
    () => this.unfreezeForPrint(),
    () => this.active,
    () => this.frozenForPrint
  )

  connect() {
    markStage("pages-connect")
    this.active = true
    this.frozenForPrint = false
    this.pendingReflowWhileFrozen = false
    this.element.documentPagesController = this
    this.nextFlowId = 0
    this.nextCaretTargetId = 0
    this.paginationGeneration = 0
    this.probingDepth = 0
    this.openPage = null
    this.resizeFrame = null
    this.reflowFrame = null
    this.reflowTimer = null
    this.paginatedOnce = false
    this.firstPassWithoutFonts = false
    const connection = {}
    this.resourceConnection = connection
    this.resourceTimer = null
    this.watchedImages = new Map<HTMLImageElement, () => void>()
    this.boundResize = () => this.resizeFrames()
    this.form = this.element.closest(".visual-editor-form")
    this.modeChangedHandler = () => this.resizeFrames()
    this.form?.addEventListener("elef:editor-mode-change", this.modeChangedHandler)
    this.boundFocusOut = () => queueMicrotask(() => {
      if (this.active && !this.focusedEditable()) this.schedulePagination()
    })
    this.resizeObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(this.boundResize)
    this.mutationObserver = typeof MutationObserver === "undefined" ? null : new MutationObserver((records) => {
      const onlyPythonSliderScrub = records.length > 0 && records.every((record) => {
        const node = record.target as Element | Node | null
        const el = node && (node as Element).nodeType === 1 ? (node as Element) : node?.parentElement
        return Boolean(el?.closest?.(".elef-python-controls"))
      })
      if (onlyPythonSliderScrub) return
      this.schedulePagination()
    })

    window.addEventListener("resize", this.boundResize)
    this.surfaceTarget.addEventListener("focusout", this.boundFocusOut)
    this.surfaceTarget.dataset.documentPagesSettled = "false"
    this.mutationObserver?.observe(this.surfaceTarget, { childList: true, characterData: true, subtree: true })

    // Resources-first single pagination: webfont arrival shifts every line
    // box and unloaded images measure at zero height, so a pre-resources
    // pass is always thrown away (2.0s mixed / 4.7s math of the cold-open
    // profile). When fonts or surface images are still loading, await
    // them before the first pass instead of paginating twice; a timeout
    // keeps a slow host from holding the page hostage (the late pass
    // then repaginates once resources land, as before). Cached resources
    // paginate immediately with no second pass.
    this.watchSurfaceImages()
    if (this.resourcesReady()) {
      this.paginate()
    } else {
      const firstPass = () => {
        this.resourceTimer = null
        if (this.paginatedOnce || !this.active) return
        if (this.isPrinting()) {
          this.pendingReflowWhileFrozen = true
          return
        }
        this.paginate()
      }
      this.resourceTimer = setTimeout(firstPass, 3000)
      document.fonts?.ready.then(() => {
        if (!this.active || this.resourceConnection !== connection) return
        if (this.paginatedOnce) {
          if (this.firstPassWithoutFonts) this.schedulePagination()
        }
        else this.maybeFirstPass()
      })
    }
  }

  // True when the first pass may measure: fonts settled (or unsupported)
  // and every surface image finished loading (error counts: broken
  // images render deterministically at their alt box).
  resourcesReady(): boolean {
    const fonts = (typeof document === "undefined" ? undefined : document.fonts) as FontFaceSet | undefined
    if (fonts && fonts.status !== "loaded") return false
    const images = this.surfaceTarget.querySelectorAll("img")
    for (const image of images) {
      if (!(image as HTMLImageElement).complete) return false
    }
    return true
  }

  // Re-check the first-pass gate after any resource trigger (font ready,
  // image load/error, surface mutation from install). Clears the timeout
  // once resources settle so the late pass never double-fires.
  maybeFirstPass(): void {
    if (this.paginatedOnce || !this.active) return
    if (this.isPrinting()) {
      this.pendingReflowWhileFrozen = true
      return
    }
    this.watchSurfaceImages()
    if (!this.resourcesReady()) return
    if (this.resourceTimer !== null) clearTimeout(this.resourceTimer)
    this.resourceTimer = null
    this.paginate()
  }

  // Image triggers are idempotent: newly installed images get listeners
  // on the next mutation recheck; fired listeners drop out of the set.
  // A post-first-pass image arrival repaginates (late images previously
  // overflowed their pages silently).
  watchSurfaceImages(): void {
    // A shared fetch can complete several images before their individual
    // load events dispatch. Retire every completed watcher before measuring
    // so queued events cannot repaginate dimensions already included in the
    // pass. Preview replacement can also detach pending images.
    for (const [element, cleanup] of this.watchedImages) {
      if (element.complete || !this.surfaceTarget.contains(element)) cleanup()
    }
    const images = this.surfaceTarget.querySelectorAll("img")
    for (const image of images) {
      const element = image as HTMLImageElement
      if (element.complete || this.watchedImages.has(element)) continue
      const cleanup = () => {
        element.removeEventListener("load", settled)
        element.removeEventListener("error", settled)
        this.watchedImages.delete(element)
      }
      const settled = () => {
        cleanup()
        if (!this.active) return
        if (this.paginatedOnce) this.schedulePagination()
        else this.maybeFirstPass()
      }
      this.watchedImages.set(element, cleanup)
      element.addEventListener("load", settled, { once: true })
      element.addEventListener("error", settled, { once: true })
    }
  }

  disconnect() {
    this.active = false
    this.unfreezeForPrint()
    if (this.element.documentPagesController === this) delete this.element.documentPagesController
    this.resourceConnection = null
    window.removeEventListener("resize", this.boundResize)
    this.form?.removeEventListener("elef:editor-mode-change", this.modeChangedHandler)
    this.surfaceTarget.removeEventListener("focusout", this.boundFocusOut)
    this.resizeObserver?.disconnect()
    this.mutationObserver?.disconnect()
    if (this.resizeFrame !== null) cancelAnimationFrame(this.resizeFrame)
    if (this.reflowFrame !== null) cancelAnimationFrame(this.reflowFrame)
    if (this.reflowTimer !== null) clearTimeout(this.reflowTimer)
    if (this.resourceTimer !== null) clearTimeout(this.resourceTimer)
    this.resourceTimer = null
    for (const cleanup of this.watchedImages.values()) cleanup()
  }

  resizeFrames(): void {
    if (!this.surfaceTarget || this.isPrinting()) return
    markStage("resize-frames-start")
    const preview = this.element.closest(".library-preview") || this.sourceModePreview()
    const previewStyle = preview && getComputedStyle(preview)
    const fittedWidth = previewStyle
      ? Math.max(0, Math.min(
        DESIGN_WIDTH,
        preview.clientWidth - parseFloat(previewStyle.paddingLeft) - parseFloat(previewStyle.paddingRight),
        (preview.clientHeight - parseFloat(previewStyle.paddingTop) - parseFloat(previewStyle.paddingBottom)) * 210 / 297
      ))
      : null

    const frames = [...this.surfaceTarget.querySelectorAll<HTMLElement>(".document-page-frame")]
    frames.forEach((frame: HTMLElement) => {
      if (fittedWidth === null) frame.style.removeProperty("width")
      else frame.style.width = `${fittedWidth}px`
    })
    // Every frame shares the same CSS width, so one layout read serves
    // all of them. Prefer a rendered frame: settled pages are sealed or
    // quieted (content-visibility) and report intrinsic size rather than
    // measured width. Falls back to the first frame once all are quiet
    // (post-pass calls), preserving today's behavior there. The scale
    // feeds a transform (compositor only).
    const measured = frames.find((frame) => !frame.classList.contains("is-quiet") && !frame.classList.contains("is-sealed")) ?? frames[0]
    const firstWidth = measured?.clientWidth
    const scale = firstWidth === undefined ? "1" : String(firstWidth / DESIGN_WIDTH)
    frames.forEach((frame: HTMLElement) => {
      frame.style.setProperty("--document-page-scale", scale)
    })
    markStage("resize-frames-end")
  }

  sourceModePreview(): Element | null {
    if ((this.form as HTMLElement | null)?.dataset.editorMode !== "source") return null
    return this.element.closest(".preview-pane")
  }

  schedulePagination(): void {
    if (!this.active) return
    if (this.isPrinting()) {
      this.pendingReflowWhileFrozen = true
      return
    }
    this.watchSurfaceImages()
    // Pre-first-pass schedules re-check the resources gate (install
    // swaps in new images; user interaction during the wait must not
    // force an early pass). The gate keeps single pagination.
    if (!this.paginatedOnce) {
      this.maybeFirstPass()
      return
    }
    this.surfaceTarget.dataset.documentPagesSettled = "false"
    if (this.focusedEditable()) {
      if (this.reflowTimer !== null) clearTimeout(this.reflowTimer)
      this.reflowTimer = null
      return
    }
    if (this.reflowTimer !== null) clearTimeout(this.reflowTimer)
    this.reflowTimer = setTimeout(() => {
      this.reflowTimer = null
      if (!this.active) return
      if (this.isPrinting()) {
        this.pendingReflowWhileFrozen = true
        return
      }
      if (this.reflowFrame) return
      this.reflowFrame = requestAnimationFrame(() => {
        this.reflowFrame = null
        if (!this.active) return
        if (this.isPrinting()) {
          this.pendingReflowWhileFrozen = true
          return
        }
        if (this.focusedEditable() || !this.projectionFresh()) return
        this.paginate()
      })
    }, 300)
  }

  paginate({ quietFrames = true, immediateFinish = false, preserveCaret = true }: { quietFrames?: boolean; immediateFinish?: boolean; preserveCaret?: boolean } = {}): void {
    if (!this.surfaceTarget || !this.active) return
    if (this.isPrinting()) {
      this.pendingReflowWhileFrozen = true
      return
    }
    this.pendingReflowWhileFrozen = false
    this.watchSurfaceImages()
    if (!this.paginatedOnce || this.firstPassWithoutFonts) {
      this.firstPassWithoutFonts = document.fonts?.status === "loading"
    }

    markStage("paginate-start")
    resetPaginateStats()
    this.openPage = null
    const generation = ++this.paginationGeneration
    const caret = preserveCaret ? (this.captureCaret() || this.pendingCaretRestore) : null
    this.pendingCaretRestore = caret
    this.resizeObserver?.disconnect()
    const blocks = this.logicalBlocks()
    blocks.forEach((block) => this.clearArtItemTooTall(block))
    blocks.forEach((block) => this.ensureFlowId(block))

    // Replacing the surface collapses its scroll height and clamps every
    // scroller to the top; capture first so the rebuild below restores the
    // viewport. Caret restore in the finalize frame refines this when a
    // caret survived, but the no-caret case (blurred repagination) would
    // otherwise strand the reader at page one.
    const preservedScroll = preserveSurfaceScroll(this.surfaceTarget)
    this.surfaceTarget.replaceChildren()
    this.surfaceTarget.classList.add("is-paginated")
    const pages: DocumentPage[] = []
    let currentPage = this.createPage(pages.length + 1)
    pages.push(currentPage)

    // NOTE: batched appends (append N units, measure once, replay on
    // overflow) were tried and reverted: breaks are too dense (a break
    // every ~13 units), so 38-69% of batches replayed and the wasted
    // full-state measures plus double DOM churn beat the savings.
    const units = this.pageUnits(blocks)
    paginateStats().units = units.length
    units.forEach((unit) => {
      unit.forEach((block) => currentPage.content.append(block))
      if (!this.overflows(currentPage)) return

      unit.forEach((block) => currentPage.content.removeChild(block))
      if (unit.length > 1) {
        unit.slice(0, -1).forEach((block) => currentPage.content.append(block))
        this.flowBlock(unit.at(-1), pages, currentPage, unit.slice(0, -1))
      } else {
        this.flowBlock(unit[0], pages, currentPage)
      }
      currentPage = pages.at(-1) ?? currentPage
    })

    markStage("paginate-finalize-start")
    pages.forEach(({ page, number, frame }) => {
      page.setAttribute("aria-label", `Document page ${number} of ${pages.length}`)
      const pageNumber = page.querySelector(".document-page-number")
      if (pageNumber) pageNumber.textContent = `Page ${number} of ${pages.length}`
      if (this.resizeObserver) this.resizeObserver.observe(frame)
    })
    const preview = this.element.closest(".library-preview") || this.element.closest(".preview-pane")
    if (preview && this.resizeObserver) this.resizeObserver.observe(preview)

    this.resizeFrames()
    // Restore synchronously in the same task so no paint shows the
    // collapsed top; the finalize frame then places any surviving caret.
    preservedScroll.restore()
    this.mutationObserver?.takeRecords()
    this.paginatedOnce = true
    // Perf Q2: quiet settled frames so off-screen pages skip rendering
    // (style, layout, paint) until near the viewport. Earlier pages were
    // sealed progressively as the pass advanced (see createPage); swap
    // seal for quiet and quiet the final open page. The next pass
    // rebuilds bare frames, so its measurements stay exact.
    pages.forEach(({ frame }) => {
      frame.classList.remove("is-sealed")
      if (quietFrames && !this.isPrinting()) frame.classList.add("is-quiet")
      else frame.classList.remove("is-quiet")
    })
    markStage("paginate-finalize-end")
    const finalize = () => {
      if (!this.active || generation !== this.paginationGeneration) return
      markStage("paginate-end")
      if (caret) this.restoreCaret(caret)
      this.pendingCaretRestore = null
      this.finishPagination({ paginated: true })
    }
    if (immediateFinish) finalize()
    else requestAnimationFrame(finalize)
  }

  finishPagination({ paginated = false }: { paginated?: boolean } = {}): void {
    if (!this.active || !this.surfaceTarget) return
    this.surfaceTarget.dataset.documentPagesSettled = "true"
    this.surfaceTarget.dispatchEvent(new CustomEvent("elef:document-pages-settled", { bubbles: true }))
    if (paginated) this.surfaceTarget.dispatchEvent(new CustomEvent("elef:document-paginated", { bubbles: true }))
  }

  isPrinting(): boolean {
    return this.frozenForPrint || (typeof window !== "undefined" && Boolean(window.matchMedia?.("print")?.matches))
  }

  flushForPrint(): void {
    this.unfreezeForPrint()
    this.pendingReflowWhileFrozen = false
    if (!this.active || !this.surfaceTarget) return
    const hadPendingReflow = Boolean(this.reflowTimer || this.reflowFrame)
    if (this.reflowTimer) {
      clearTimeout(this.reflowTimer)
      this.reflowTimer = null
    }
    if (this.reflowFrame) {
      cancelAnimationFrame(this.reflowFrame)
      this.reflowFrame = null
    }
    if (this.resourceTimer) {
      clearTimeout(this.resourceTimer)
      this.resourceTimer = null
    }

    const unsettled = this.surfaceTarget.dataset.documentPagesSettled !== "true"
    const fontsReadyAfterFallback = this.firstPassWithoutFonts && document.fonts?.status === "loaded"
    if (!this.paginatedOnce || hadPendingReflow || unsettled || fontsReadyAfterFallback) {
      this.pendingCaretRestore = null
      this.paginate({ quietFrames: false, immediateFinish: true, preserveCaret: false })
    } else {
      ++this.paginationGeneration
    }

    this.surfaceTarget.querySelectorAll<HTMLElement>(".document-page-frame.is-quiet, .document-page-frame.is-sealed").forEach((frame) => {
      frame.classList.remove("is-quiet", "is-sealed")
    })
    if (this.surfaceTarget.dataset.documentPagesSettled !== "true") {
      this.finishPagination({ paginated: false })
    }
  }

  freezeForPrint(options: PrintFreezeOptions = {}): void {
    this.unfreezeForPrint()
    if (!this.active) return
    this.frozenForPrint = true
    this.printFreezeListeners.arm(options)
  }

  armPrintInteractionRecovery(): void {
    this.printFreezeListeners.armInteractionRecovery()
  }

  unfreezeForPrint(): void {
    const wasFrozen = this.frozenForPrint
    const needsReflow = this.pendingReflowWhileFrozen
    this.frozenForPrint = false
    this.pendingReflowWhileFrozen = false
    this.printFreezeListeners.dispose()
    if (wasFrozen && this.active) {
      this.resizeFrames()
      if (needsReflow) this.schedulePagination()
    }
  }

  logicalBlocks(): HTMLElement[] {
    const frames = [...this.surfaceTarget.children].filter((child): child is HTMLElement =>
      child instanceof HTMLElement && child.classList.contains("document-page-frame")
    )
    const blocks = frames.length
      ? frames.flatMap((frame) => {
        const content = frame.querySelector<HTMLElement>(".document-page-content")
        return content ? [...content.children] as HTMLElement[] : []
      })
      : [...this.surfaceTarget.children] as HTMLElement[]

    const logical: HTMLElement[] = []
    const positions = new Map<string, number>()
    blocks.forEach((block) => {
      const flowId = block.dataset.documentPageFlowId
      const existingIndex = flowId ? positions.get(flowId) : null
      if (existingIndex === undefined || existingIndex === null) {
        if (flowId) positions.set(flowId, logical.length)
        logical.push(block)
        return
      }

      const existing = logical[existingIndex]
      if (existing) this.mergeFlowFragment(existing, block)
    })

    logical.forEach((block) => {
      (block.matches("[data-document-page-flow-content]") ? block : block.querySelector("[data-document-page-flow-content]"))
        ?.removeAttribute("data-document-page-flow-content")
    })

    return logical
  }

  mergeFlowFragment(first: HTMLElement, next: HTMLElement): void {
    const firstTarget = first.matches("[data-document-page-flow-content]")
      ? first
      : first.querySelector("[data-document-page-flow-content]")
    const nextTarget = next.matches("[data-document-page-flow-content]")
      ? next
      : next.querySelector("[data-document-page-flow-content]")
    if (!firstTarget || !nextTarget || firstTarget.tagName !== nextTarget.tagName) return

    appendPageFragment(firstTarget, nextTarget)
    next.remove()
  }

  ensureFlowId(block: HTMLElement): void {
    if (block.dataset.documentPageFlowId) return
    this.nextFlowId += 1
    block.dataset.documentPageFlowId = `flow-${this.nextFlowId}`
  }

  pageUnits(blocks: HTMLElement[]): HTMLElement[][] {
    const units: HTMLElement[][] = []

    let index = 0
    while (index < blocks.length) {
      const unit: HTMLElement[] = []
      let anchor = blocks[index]
      while (anchor?.matches(".document-source-anchor")) {
        unit.push(anchor)
        index += 1
        anchor = blocks[index]
      }

      const block = blocks[index]
      if (!block) {
        if (unit.length) units.push(unit)
        break
      }

      unit.push(block)
      index += 1
      if (this.isHeading(block)) {
        while (true) {
          let keepAnchor = blocks[index]
          while (keepAnchor?.matches(".document-source-anchor")) {
            unit.push(keepAnchor)
            index += 1
            keepAnchor = blocks[index]
          }

          const next = blocks[index]
          if (!next) break
          unit.push(next)
          index += 1
          if (!this.isHeading(next)) break
        }
      }
      units.push(unit)
    }

    return units
  }

  isHeading(block: HTMLElement): boolean {
    return /^H[1-6]$/.test(block.tagName) || Boolean(block.querySelector(":scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6"))
  }

  flowBlock(block: HTMLElement | undefined, pages: DocumentPage[], page: DocumentPage, keepWith: HTMLElement[] = []): void {
    markStage("paginate-flow-start")
    paginateStats().flows += 1
    try {
      this.flowBlockInner(block, pages, page, keepWith)
    } finally {
      markStage("paginate-flow-end")
    }
  }

  flowBlockInner(block: HTMLElement | undefined, pages: DocumentPage[], page: DocumentPage, keepWith: HTMLElement[] = []): void {
    let remainder = block
    let currentPage = page

    while (remainder) {
      currentPage.content.append(remainder)
      if (!this.overflows(currentPage)) return
      currentPage.content.removeChild(remainder)

      let split = this.splitBlock(remainder, currentPage)

      if (!split && keepWith.length && keepWith.every((node) => currentPage.content.contains(node))) {
        if (currentPage.content.childElementCount > keepWith.length) {
          keepWith.forEach((node) => currentPage.content.removeChild(node))
          currentPage = this.createPage(pages.length + 1)
          pages.push(currentPage)
          currentPage.content.append(...keepWith)
          currentPage.content.append(remainder)
          if (!this.overflows(currentPage)) return
          currentPage.content.removeChild(remainder)
          split = this.splitBlock(remainder, currentPage)
        }
      }

      if (!split && currentPage.content.childElementCount > 0) {
        if (keepWith.length && keepWith.every((node) => currentPage.content.contains(node))) {
          currentPage.content.append(remainder)
          currentPage.page.classList.add("is-overflowing-content")
          this.markOversizedArtItem(remainder, currentPage)
          return
        }

        currentPage = this.createPage(pages.length + 1)
        pages.push(currentPage)
        currentPage.content.append(remainder)
        if (!this.overflows(currentPage)) return
        currentPage.content.removeChild(remainder)
        split = this.splitBlock(remainder, currentPage)
      }

      if (!split) {
        // Keep otherwise indivisible media or tables visible. Their intrinsic
        // content remains intact and the following Markdown block starts on
        // the next fixed-size page.
        currentPage.content.append(remainder)
        currentPage.page.classList.add("is-overflowing-content")
        this.markOversizedArtItem(remainder, currentPage)
        return
      }

      currentPage.content.append(split[0])
      keepWith = []
      remainder = split[1]
      currentPage = this.createPage(pages.length + 1)
      pages.push(currentPage)
    }
  }

  splitBlock(block: HTMLElement, page: DocumentPage): [HTMLElement, HTMLElement] | null {
    if (block.matches(".elef-python-block") || block.querySelector(".elef-python-block")) return null
    const art = this.artRoot(block)
    if (art) return this.splitArtBlock(block, art, page)

    const groupedSplit = this.splitGroupedChildren(block, page)
    if (groupedSplit) return groupedSplit

    const childTextSplit = this.splitLeadingGroupText(block, page)
    if (childTextSplit) return childTextSplit

    const nestedSplit = this.splitNestedGroupText(block, page)
    if (nestedSplit) return nestedSplit

    // Never split a descendant while cloning its siblings into both halves.
    // Grouped content needs the structural merge handled above.
    if (block.matches("ul, ol, blockquote") || block.querySelector("ul, ol, blockquote")) return null

    const target = this.splittableTextTarget(block)
    if (!target || !this.isolatedTarget(block, target)) return null
    const textMap = this.textMap(target)
    if (textMap.text.length < 2) return null

    const wordBoundaries = this.wordBoundaries(textMap.text)
    let best = this.largestFittingTextBoundary(block, target, textMap, wordBoundaries, page)
    if (!best) {
      const characterBoundaries = this.characterBoundaries(textMap.text)
      best = this.largestFittingTextBoundary(block, target, textMap, characterBoundaries, page)
    }
    if (!best) return null

    return [
      this.textFragment(block, target, textMap, 0, best),
      this.textFragment(block, target, textMap, best, textMap.text.length)
    ]
  }

  // A group can contain another list or quote that is itself taller than a
  // page. Range cloning preserves the ancestor chain at the break, while the
  // continuation markers let both the paginator and editor rejoin it.
  splitNestedGroupText(block: HTMLElement, page: DocumentPage): [HTMLElement, HTMLElement] | null {
    const group = block.matches("ul, ol, blockquote") ? block : block.querySelector("ul, ol, blockquote")
    if (!group || !this.isolatedTarget(block, group) || !group.querySelector("ul, ol, blockquote")) return null
    const map = this.textMap(group)
    const insideText = (offset: number): boolean => map.nodes.some(entry =>
      offset > entry.start && offset < entry.end && Boolean(entry.node.textContent?.trim()) &&
      !entry.node.parentElement?.closest("table, pre, [data-elef-art-root], .elef-python-block"))
    let stop = this.largestFittingNestedItemBoundary(block, group, page)
    if (!stop) {
      const words = this.wordBoundaries(map.text).filter(insideText)
      let best = this.largestFittingTextBoundary(block, group, map, words, page)
      if (!best) best = this.largestFittingTextBoundary(block, group, map, this.characterBoundaries(map.text).filter(insideText), page)
      if (!best) return null
      stop = this.pointAtTextOffset(map, best)
    }
    let ancestor = stop.node instanceof Element ? stop.node : stop.node.parentElement
    const chain: Element[] = []
    while (ancestor && ancestor !== group) {
      chain.unshift(ancestor)
      ancestor = ancestor.parentElement
    }
    if (ancestor !== group) return null
    const left = this.rangeFragment(block, group, stop, true)
    const right = this.rangeFragment(block, group, stop, false)
    const path = this.nodePath(block, group)
    let leftParent: Element = this.nodeAtPath(left, path)
    let rightParent: Element = this.nodeAtPath(right, path)
    let originalParent: Element = group
    for (const original of chain) {
      const leftChild = leftParent.lastElementChild
      const rightChild = rightParent.firstElementChild
      if (!leftChild || !rightChild || leftChild.tagName !== original.tagName || rightChild.tagName !== original.tagName) return null
      if (originalParent instanceof HTMLOListElement && original.tagName === "LI") {
        this.continueOrderedList(originalParent, original, leftParent, rightParent)
      }
      rightChild.setAttribute("data-document-page-continuation", "true")
      originalParent = original
      leftParent = leftChild
      rightParent = rightChild
    }
    if (originalParent instanceof HTMLOListElement && stop.node === originalParent) {
      const nextItem = [...originalParent.childNodes].slice(stop.offset).find(node => node instanceof Element && node.tagName === "LI")
      if (nextItem instanceof Element) this.continueOrderedList(originalParent, nextItem, leftParent, rightParent)
    }
    return [left, right]
  }

  largestFittingNestedItemBoundary(block: HTMLElement, group: Element, page: DocumentPage): { node: Node; offset: number } | null {
    const points = [...group.querySelectorAll("li")].flatMap(item => {
      const parent = item.parentElement
      if (!parent || !parent.matches("ul, ol")) return []
      return [{ node: parent as Node, offset: [...parent.childNodes].indexOf(item) + 1 }]
    })
    const rangeFor = (point: { node: Node; offset: number }): Range => {
      const range = document.createRange()
      range.setStart(group, 0)
      range.setEnd(point.node, point.offset)
      return range
    }
    points.sort((a, b) => rangeFor(a).compareBoundaryPoints(Range.END_TO_END, rangeFor(b)))
    let low = 0
    let high = points.length - 1
    let best: { node: Node; offset: number } | null = null
    while (low <= high) {
      const middle = Math.floor((low + high) / 2)
      const point = points[middle]
      if (!point) break
      const probe = this.rangeFragment(block, group, point, true)
      page.content.append(probe)
      this.probingDepth += 1
      const fits = !this.overflows(page)
      this.probingDepth -= 1
      page.content.removeChild(probe)
      if (fits) { best = point; low = middle + 1 } else high = middle - 1
    }
    // A boundary after the final item makes no progress.
    if (best && !this.rangeFragment(block, group, best, false).textContent?.trim()) return null
    return best
  }

  rangeFragment(block: HTMLElement, group: Element, point: { node: Node; offset: number }, before: boolean): HTMLElement {
    const clone = block.cloneNode(true) as HTMLElement
    const target = this.nodeAtPath(clone, this.nodePath(block, group))
    const range = document.createRange()
    if (before) { range.setStart(group, 0); range.setEnd(point.node, point.offset) }
    else { range.setStart(point.node, point.offset); range.setEnd(group, group.childNodes.length) }
    target.replaceChildren(range.cloneContents())
    target.dataset.documentPageFlowContent = "true"
    return clone
  }

  continueOrderedList(original: HTMLOListElement, splitItem: Element, left: Element, right: Element): void {
    const step = original.reversed ? -1 : 1
    const initial = original.hasAttribute("start") ? original.start : (original.reversed ? original.children.length : 1)
    let next = initial
    for (const item of [...original.children]) {
      if (item === splitItem) break
      if (item.hasAttribute("value")) next = (item as HTMLLIElement).value
      next += step
    }
    left.setAttribute("start", String(initial))
    right.setAttribute("start", String(next))
  }

  splitLeadingGroupText(block: HTMLElement, page: DocumentPage): [HTMLElement, HTMLElement] | null {
    const group = block.matches("ul, ol, blockquote, table") ? block : block.querySelector("ul, ol, blockquote, table")
    const first = group?.firstElementChild
    if (!group || !first || !/^(LI|P)$/.test(first.tagName) || !this.isolatedTarget(block, group)) return null
    if ([...group.childNodes].some(node => node.nodeType !== Node.ELEMENT_NODE && node.textContent?.trim())) return null
    const single = this.childFragment(block, group, [first])
    const groupPath = this.nodePath(block, group)
    const singleGroup = this.nodeAtPath(single, groupPath)
    if (group instanceof HTMLOListElement && group.reversed && !group.hasAttribute("start")) {
      singleGroup.setAttribute("start", String(group.children.length))
    }
    const singleChild = singleGroup.firstElementChild
    if (!singleChild) return null
    if (first.tagName === "LI" && first.children.length > 1 &&
        [...first.childNodes].every(node => node.nodeType === Node.ELEMENT_NODE || !node.textContent?.trim()) &&
        [...first.children].every(child => /^(P|UL|OL|BLOCKQUOTE|PRE)$/.test(child.tagName))) {
      const children = [...singleChild.children]
      const count = this.largestFittingChildCount(single, singleChild, children, page)
      if (count > 0 && count < children.length) {
        const left = this.childFragment(single, singleChild, children.slice(0, count))
        const right = this.childFragment(single, singleChild, children.slice(count))
        const leftGroup = this.nodeAtPath(left, groupPath)
        const rightGroup = this.nodeAtPath(right, groupPath)
        leftGroup.firstElementChild?.removeAttribute("data-document-page-flow-content")
        const continued = rightGroup.firstElementChild
        continued?.removeAttribute("data-document-page-flow-content")
        continued?.setAttribute("data-document-page-continuation", "true")
        for (const sibling of [...group.children].slice(1)) rightGroup.append(sibling.cloneNode(true))
        return [left, right]
      }
    }
    let target: Element = singleChild
    let trailing: Node[] = []
    if (first.tagName === "LI" && first.firstElementChild?.tagName === "P" &&
        [...first.childNodes].slice(0, [...first.childNodes].indexOf(first.firstElementChild)).every(node => node.nodeType === Node.TEXT_NODE && !node.textContent?.trim())) {
      const paragraph = singleChild.querySelector(":scope > p")
      if (!paragraph) return null
      const originalParagraph = first.firstElementChild
      trailing = [...first.childNodes].slice([...first.childNodes].indexOf(originalParagraph) + 1)
      singleChild.replaceChildren(paragraph)
      target = paragraph
    } else if (first.querySelector("p, div, ul, ol, blockquote, table, pre")) {
      return null
    }
    if (!target) return null
    const map = this.textMap(target)
    if (map.text.length < 2) return null
    let boundary = this.largestFittingTextBoundary(single, target, map, this.wordBoundaries(map.text), page)
    if (!boundary) boundary = this.largestFittingTextBoundary(single, target, map, this.characterBoundaries(map.text), page)
    if (!boundary) return null
    const left = this.textFragment(single, target, map, 0, boundary)
    const right = this.textFragment(single, target, map, boundary, map.text.length)
    const leftGroup = this.nodeAtPath(left, groupPath)
    const rightGroup = this.nodeAtPath(right, groupPath)
    const leftChild = leftGroup.firstElementChild
    const rightChild = rightGroup.firstElementChild
    if (!leftChild || !rightChild) return null
    leftChild.removeAttribute("data-document-page-flow-content")
    rightChild.removeAttribute("data-document-page-flow-content")
    rightChild.setAttribute("data-document-page-continuation", "true")
    if (target !== singleChild) {
      const leftParagraph = leftChild.querySelector(":scope > p")
      const rightParagraph = rightChild.querySelector(":scope > p")
      leftParagraph?.removeAttribute("data-document-page-flow-content")
      rightParagraph?.removeAttribute("data-document-page-flow-content")
      rightParagraph?.setAttribute("data-document-page-continuation", "true")
      for (const node of trailing) rightChild.append(node.cloneNode(true))
    }
    for (const sibling of [...group.children].slice(1)) rightGroup.append(sibling.cloneNode(true))
    return [left, right]
  }

  splitArtBlock(block: HTMLElement, artRoot: HTMLElement, page: DocumentPage): [HTMLElement, HTMLElement] | null {
    const list = artRoot.querySelector(".elef-art-list")
    if (!list) return null
    const children = [...list.children]
    if (children.length < 2 || !children.every((child) => child.tagName === "LI")) {
      const onlyChild = children[0]
      if (children.length === 1 && onlyChild && page.content.childElementCount === 0 && this.artItemOverflows(block, list, onlyChild, page)) {
        page.page.classList.add("is-overflowing-content")
        this.markArtItemTooTall(block)
      }
      return null
    }

    const bestCount = this.largestFittingChildCount(block, list, children, page)
    if (bestCount > 0 && bestCount < children.length) {
      return this.artFragments(block, list, children, bestCount)
    }

    const leadChild = children[0]
    if (bestCount === 0 && leadChild && page.content.childElementCount === 0 && this.artItemOverflows(block, list, leadChild, page)) {
      page.page.classList.add("is-overflowing-content")
      this.markArtItemTooTall(block)
      return this.artFragments(block, list, children, 1)
    }
    return null
  }

  artFragments(block: HTMLElement, list: Element, children: Element[], splitAt: number): [HTMLElement, HTMLElement] {
    const first = this.childFragment(block, list, children.slice(0, splitAt))
    const remainder = this.childFragment(block, list, children.slice(splitAt))
    if (list.tagName === "OL") {
      const baseStart = list.hasAttribute("start") ? Number(list.getAttribute("start")) : 1
      const remainderList = this.artRootList(remainder)
      remainderList?.setAttribute("start", String(baseStart + splitAt))
    }
    return [first, remainder]
  }

  artItemOverflows(block: HTMLElement, list: Element, item: Element, page: DocumentPage): boolean {
    const candidate = this.childFragment(block, list, [item])
    page.content.append(candidate)
    this.probingDepth += 1
    try {
      return this.overflows(page)
    } finally {
      this.probingDepth -= 1
      page.content.removeChild(candidate)
    }
  }

  artRoot(block: HTMLElement): HTMLElement | null {
    if (block.matches("[data-elef-art-root]")) return block
    return block.querySelector("[data-elef-art-root]") as HTMLElement | null
  }

  artRootList(block: HTMLElement): Element | null {
    return this.artRoot(block)?.querySelector(".elef-art-list") || null
  }

  markArtItemTooTall(block: HTMLElement): void {
    const artRoot = this.artRoot(block)
    if (!artRoot) return
    if (!artRoot.dataset.artDiagnostic) artRoot.dataset.artDiagnostic = ART_ITEM_TOO_TALL
    if (artRoot.dataset.artItemTooTall === "true") return
    artRoot.dataset.artItemTooTall = "true"
    const blockId = block.dataset.editorBlockId || null
    artRoot.dispatchEvent(new CustomEvent("elef:art-diagnostic", {
      bubbles: true,
      detail: {
        code: ART_ITEM_TOO_TALL,
        message: "An Art item is taller than a document page. It remains atomic and is available through the page overflow content.",
        blockId
      }
    }))
  }

  markOversizedArtItem(block: HTMLElement, page: DocumentPage): void {
    const artRoot = this.artRoot(block)
    const list = artRoot?.querySelector(".elef-art-list")
    if (!list || !page.content.contains(block)) return
    const items = [...list.children].filter((child) => child.tagName === "LI")
    page.content.removeChild(block)
    const oversized = items.some((item) => this.artItemOverflows(block, list, item, page))
    page.content.append(block)
    if (oversized) this.markArtItemTooTall(block)
  }

  clearArtItemTooTall(block: HTMLElement): void {
    const artRoot = this.artRoot(block)
    if (!artRoot || artRoot.dataset.artItemTooTall !== "true") return
    artRoot.removeAttribute("data-art-item-too-tall")
    if (artRoot.dataset.artDiagnostic === ART_ITEM_TOO_TALL) artRoot.removeAttribute("data-art-diagnostic")
    artRoot.dispatchEvent(new CustomEvent("elef:art-diagnostic", {
      bubbles: true,
      detail: { code: null, message: null, blockId: block.dataset.editorBlockId || null }
    }))
  }

  splitGroupedChildren(block: HTMLElement, page: DocumentPage): [HTMLElement, HTMLElement] | null {
    // Only split the outermost structural group. Splitting a descendant
    // would clone its surrounding siblings into both page fragments.
    const group = block.matches("ul, ol, blockquote, table") ? block : block.querySelector("ul, ol, blockquote, table")
    if (group && !this.isolatedTarget(block, group)) return null
    if (group && [...group.childNodes].some(node => node.nodeType !== Node.ELEMENT_NODE && node.textContent?.trim())) return null
    const list = group?.matches("ul, ol") ? group : null
    if (list && list.children.length > 1 && [...list.children].every((child) => child.tagName === "LI")) {
      const children = [...list.children]
      const bestCount = this.largestFittingChildCount(block, list, children, page)
      // Avoid leaving a single list item alone at the foot of a page when
      // two or more items remain. If the first item itself is taller than
      // the available space, splitLeadingGroupText handles that item below.
      const minimumItems = 2
      if (bestCount > 0 && bestCount < children.length &&
          (bestCount >= minimumItems || page.content.childElementCount === 0)) {
        const fragments: [HTMLElement, HTMLElement] = [
          this.childFragment(block, list, children.slice(0, bestCount)),
          this.childFragment(block, list, children.slice(bestCount))
        ]
        if (list instanceof HTMLOListElement) {
          const step = list.reversed ? -1 : 1
          let listNumber = list.hasAttribute("start") ? list.start : (list.reversed ? children.length : 1)
          const firstListNumber = listNumber
          for (const child of children.slice(0, bestCount)) {
            if (child.hasAttribute("value")) listNumber = (child as HTMLLIElement).value
            listNumber += step
          }
          for (const [index, fragment] of fragments.entries()) {
            const fragmentList = this.nodeAtPath(fragment, this.nodePath(block, list))
            fragmentList.setAttribute("start", String(index === 0 ? firstListNumber : listNumber))
          }
        }
        return fragments
      }
    }

    const quote = group?.matches("blockquote") ? group : null
    if (quote && quote.children.length > 1 &&
        [...quote.childNodes].every(node => node.nodeType === Node.ELEMENT_NODE || !node.textContent?.trim())) {
      const children = [...quote.children]
      const bestCount = this.largestFittingChildCount(block, quote, children, page)
      if (bestCount > 0 && bestCount < children.length) {
        return [
          this.childFragment(block, quote, children.slice(0, bestCount)),
          this.childFragment(block, quote, children.slice(bestCount))
        ]
      }
    }

    const table = group?.matches("table") ? group : null
    const tableBody = table instanceof HTMLTableElement ? table.tBodies[0] : undefined
    if (table && tableBody && tableBody.rows.length > 1) {
      const children = [...tableBody.rows]
      const bestCount = this.largestFittingChildCount(block, tableBody, children, page)
      if (bestCount > 0 && bestCount < children.length) {
        return [
          this.childFragment(block, tableBody, children.slice(0, bestCount)),
          this.childFragment(block, tableBody, children.slice(bestCount))
        ]
      }
    }

    return null
  }

  isolatedTarget(block: Element, target: Element): boolean {
    let child = target
    while (child !== block) {
      const parent = child.parentElement
      if (!parent) return false
      if ([...parent.childNodes].some(node => node !== child &&
          !(parent.classList.contains("document-editor-block-shell") && node instanceof Element && node.matches(".document-block-position-control")) &&
          (node.nodeType === Node.ELEMENT_NODE || Boolean(node.textContent?.trim())))) return false
      child = parent
    }
    return true
  }

  largestFittingChildCount(block: HTMLElement, target: Element, children: Element[], page: DocumentPage): number {
    // Clone-once probing: one probe shell per split, with each child
    // cloned once and moved between probes (replaceChildren moves nodes,
    // never copies). Every probe measures byte-identical content to a
    // fresh clone per probe; only redundant deep clones are skipped.
    const clone = block.cloneNode(true) as HTMLElement
    const cloneTarget = this.nodeAtPath(clone, this.nodePath(block, target))
    cloneTarget.dataset.documentPageFlowContent = "true"
    const childClones = children.map((child) => child.cloneNode(true))
    page.content.append(clone)
    let low = 1
    let high = children.length - 1
    let best = 0

    try {
      this.probingDepth += 1
      while (low <= high) {
        const count = Math.floor((low + high) / 2)
        cloneTarget.replaceChildren(...childClones.slice(0, count))
        const fits = !this.overflows(page)
        if (fits) {
          best = count
          low = count + 1
        } else {
          high = count - 1
        }
      }
    } finally {
      this.probingDepth -= 1
      page.content.removeChild(clone)
    }

    return best
  }

  childFragment(block: HTMLElement, target: Element, children: Element[]): HTMLElement {
    const clone = block.cloneNode(true) as HTMLElement
    const cloneTarget = this.nodeAtPath(clone, this.nodePath(block, target))
    cloneTarget.replaceChildren(...children.map((child) => child.cloneNode(true)))
    cloneTarget.dataset.documentPageFlowContent = "true"
    return clone
  }

  splittableTextTarget(block: HTMLElement): Element | null {
    const selector = FLOW_TEXT_SELECTOR
    if (block.matches(selector)) return block

    // Only a unique long-text descendant qualifies: stop mapping text
    // once a second one appears (each text map walks the subtree).
    let found: Element | null = null
    for (const element of block.querySelectorAll(selector)) {
      if (this.textMap(element).text.length <= 1) continue
      if (found) return null
      found = element
    }
    return found
  }

  largestFittingBoundary(block: HTMLElement, target: Element, textMap: TextMap, boundaries: number[], page: DocumentPage): number {
    // Clone-once probing: one probe shell per split; each probe only
    // swaps the clone target's ranged children. Byte-identical to a
    // fresh clone per probe (the rest of the clone copies the same
    // untouched original); only redundant deep clones are skipped.
    const clone = block.cloneNode(true) as HTMLElement
    const cloneTarget = this.nodeAtPath(clone, this.nodePath(block, target))
    cloneTarget.dataset.documentPageFlowContent = "true"
    let low = 0
    let high = boundaries.length - 1
    let best = 0

    // Interpolated probing: fitting is monotonic in length, so every
    // probe narrows [low, high] wherever it lands and best-tracking
    // finds the same maximum as pure binary search. Length-proportional
    // height estimates land near the answer on large ranges; a probe
    // that barely narrows abandons interpolation for midpoints, so the
    // worst case is one wasted probe. Small ranges skip the estimate
    // (binary search already costs ~4 probes there). The base height is
    // read before the probe shell goes in (one layout).
    let interpolate = boundaries.length >= 24
    let interpolations = 0
    const baseScroll = interpolate ? page.content.scrollHeight : 0
    const remaining = interpolate ? page.content.clientHeight - baseScroll : 0
    if (remaining <= 0) interpolate = false
    page.content.append(clone)

    const probe = (index: number): boolean | null => {
      const end = boundaries[index]
      if (end === undefined || end >= textMap.text.length) return null
      const range = document.createRange()
      const start = this.pointAtTextOffset(textMap, 0)
      const stop = this.pointAtTextOffset(textMap, end)
      range.setStart(start.node, start.offset)
      range.setEnd(stop.node, stop.offset)
      cloneTarget.replaceChildren(range.cloneContents())
      const fits = !this.overflows(page)
      if (fits) {
        if (end > best) best = end
        return true
      }
      return false
    }

    const indexNearLength = (length: number): number => {
      let lo = low
      let hi = high
      let nearest = low
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        const value = boundaries[mid] ?? 0
        if (value === length) return mid
        if (value < length) {
          nearest = mid
          lo = mid + 1
        } else {
          hi = mid - 1
        }
      }
      return Math.max(low, Math.min(high, nearest))
    }

    // Density state from the most recent probe: growth px for a
    // fragment of lastLength chars. The first probe is always the
    // midpoint (a plain binary probe); its growth seeds the estimate.
    let lastGrowth = 0
    let lastLength = 0

    try {
      this.probingDepth += 1
      while (low <= high) {
        const span = high - low + 1
        let index = Math.floor((low + high) / 2)
        let estimated = false
        if (interpolate && interpolations < 3 && lastGrowth > 0 && lastLength > 0) {
          index = indexNearLength((remaining * lastLength) / lastGrowth)
          estimated = true
          interpolations += 1
        }
        const end = boundaries[index] ?? 0
        const fits = probe(index)
        if (fits === null) {
          high = index - 1
          continue
        }
        // Growth read rides the probe's forced layout (scrollHeight was
        // just read by overflows), so the density update costs nothing.
        lastGrowth = page.content.scrollHeight - baseScroll
        lastLength = end
        if (fits) {
          low = index + 1
        } else {
          high = index - 1
        }
        if (estimated && high - low + 1 > span * 0.875) interpolate = false
      }
    } finally {
      this.probingDepth -= 1
      page.content.removeChild(clone)
    }

    return best
  }

  largestFittingTextBoundary(block: HTMLElement, target: Element, textMap: TextMap, boundaries: number[], page: DocumentPage): number {
    // Word's default widow/orphan control keeps at least two visual lines on
    // either page fragment. Probe the measured line boxes so wrapped text,
    // inline math and font metrics all use the same rule.
    let best = this.largestFittingBoundary(block, target, textMap, boundaries, page)
    const targetPath = this.nodePath(block, target)
    while (best) {
      const left = this.textFragment(block, target, textMap, 0, best)
      const leftTarget = this.nodeAtPath(left, targetPath)
      page.content.append(left)
      let leftLines: number
      try { leftLines = this.visibleLineCount(leftTarget) }
      finally { page.content.removeChild(left) }
      if (leftLines < 2) return 0

      const right = this.textFragment(block, target, textMap, best, textMap.text.length)
      const rightTarget = this.nodeAtPath(right, targetPath)
      page.content.append(right)
      let rightLines: number
      try { rightLines = this.visibleLineCount(rightTarget) }
      finally { page.content.removeChild(right) }
      if (rightLines >= 2) return best

      const index = boundaries.lastIndexOf(best)
      if (index <= 0) return 0
      best = this.largestFittingBoundary(block, target, textMap, boundaries.slice(0, index), page)
    }
    return 0
  }

  visibleLineCount(element: Element): number {
    const range = document.createRange()
    range.selectNodeContents(element)
    const rects = [...range.getClientRects()]
    return new Set(rects.filter(rect => rect.height > 0).map(rect => Math.round(rect.top))).size
  }

  textFragment(block: HTMLElement, target: Element, textMap: TextMap, from: number, to: number): HTMLElement {
    const clone = block.cloneNode(true) as HTMLElement
    const cloneTarget = this.nodeAtPath(clone, this.nodePath(block, target))
    const range = document.createRange()
    const start = this.pointAtTextOffset(textMap, from)
    const end = this.pointAtTextOffset(textMap, to)
    range.setStart(start.node, start.offset)
    range.setEnd(end.node, end.offset)
    cloneTarget.replaceChildren(range.cloneContents())
    cloneTarget.dataset.documentPageFlowContent = "true"
    return clone
  }

  textMap(element: Element): TextMap {
    const nodes: TextMapEntry[] = []
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
      // The source preview marks the entire editor block contenteditable=false.
      // That outer read-only shell must not hide the block's text from the
      // paginator; only non-editable descendants of the text target are atomic.
      acceptNode: (node) => {
        const hidden = node.parentElement?.closest(HIDDEN_TEXT_SELECTOR)
        return hidden && element.contains(hidden) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
      }
    })
    let node: Node | null
    let text = ""
    while ((node = walker.nextNode())) {
      const nodeText = node.textContent ?? ""
      nodes.push({ node, start: text.length, end: text.length + nodeText.length })
      text += nodeText
    }
    return { nodes, text, root: element }
  }

  pointAtTextOffset(textMap: TextMap, offset: number): { node: Node; offset: number } {
    if (offset <= 0) return { node: textMap.root, offset: 0 }
    if (offset >= textMap.text.length) return { node: textMap.root, offset: textMap.root.childNodes.length }
    // Entries are contiguous and sorted by start, so the leftmost entry
    // with end >= offset is exactly the linear scan's first
    // start <= offset <= end match (any earlier entry ends before
    // offset; contiguity guarantees this one's start <= offset).
    const nodes = textMap.nodes
    if (!nodes.length) return { node: textMap.root, offset: 0 }
    let low = 0
    let high = nodes.length - 1
    let index = nodes.length - 1
    while (low <= high) {
      const mid = (low + high) >> 1
      if ((nodes[mid]?.end ?? 0) >= offset) {
        index = mid
        high = mid - 1
      } else {
        low = mid + 1
      }
    }
    const entry = nodes[index] ?? nodes.at(-1)
    if (!entry) return { node: textMap.root, offset: 0 }
    return { node: entry.node, offset: Math.max(0, Math.min(offset - entry.start, (entry.node.textContent ?? "").length)) }
  }

  wordBoundaries(text: string): number[] {
    const boundaries: number[] = []
    for (let index = 0; index < text.length; index += 1) {
      if (/\s/.test(text[index] ?? "")) boundaries.push(index + 1)
    }
    return boundaries.length ? boundaries : this.characterBoundaries(text)
  }

  characterBoundaries(text: string): number[] {
    const boundaries: number[] = []
    for (let index = 1; index <= text.length; index += 1) {
      if (index === text.length || !/[\uDC00-\uDFFF]/.test(text[index] ?? "")) boundaries.push(index)
    }
    return boundaries
  }

  nodePath(root: Element, target: Element): number[] {
    const path: number[] = []
    let node: Element | null = target
    while (node !== null && node !== root) {
      const parent: Element | null = node.parentElement
      if (!parent) break
      path.unshift([...parent.childNodes].indexOf(node))
      node = parent
    }
    return path
  }

  nodeAtPath(root: Node, path: number[]): HTMLElement {
    return path.reduce((node: any, index: number) => node.childNodes[index], root)
  }

  captureCaret(): CapturedCaret | null {
    const selection = window.getSelection()
    if (!selection?.focusNode) return null
    const focusNode = selection.focusNode
    const node = focusNode.nodeType === Node.ELEMENT_NODE ? (focusNode as Element) : focusNode.parentElement
    const block = node?.closest?.("[data-editor-block-id][contenteditable='true']")
    if (!(block instanceof HTMLElement) || !this.surfaceTarget.contains(block)) return null

    // The paginator splits the outer editor-block shell, while selection lives
    // in its inner contenteditable block. Keep the flow ID on the same shell
    // paginate() consumes so offsets can include preceding fragments.
    const flowBlock = block.closest<HTMLElement>("[data-document-page-flow-id]") ||
      block.closest<HTMLElement>(".document-editor-block-shell") || block
    this.ensureFlowId(flowBlock)
    const flowId = flowBlock.dataset.documentPageFlowId
    const fragments = flowId ? this.pageFragments(flowId) : [flowBlock]
    const index = fragments.indexOf(flowBlock)
    const prefix = fragments.slice(0, Math.max(0, index)).reduce((sum, fragment) => {
      const editable = this.editorBlockInFragment(fragment, block.dataset.editorBlockId)
      return sum + this.visibleTextLength(editable || fragment)
    }, 0)
    const local = visibleOffsetAtPoint(block, selection.focusNode, selection.focusOffset)
    if (local === null) return null

    const structuredLine = node?.closest?.("li, blockquote > p, blockquote > div")
    let caretTargetId = null
    let caretTargetOffset = null
    if (structuredLine instanceof HTMLElement && block.contains(structuredLine)) {
      this.nextCaretTargetId += 1
      caretTargetId = `caret-${this.nextCaretTargetId}`
      caretTargetOffset = visibleOffsetAtPoint(structuredLine, selection.focusNode, selection.focusOffset)
      structuredLine.dataset.documentPageCaretTarget = caretTargetId
    }

    return {
      blockId: block.dataset.editorBlockId,
      flowId,
      visibleOffset: prefix + local,
      caretTargetId,
      caretTargetOffset
    }
  }

  restoreCaret(caret: CapturedCaret): void {
    const fragments = caret.flowId ? this.pageFragments(caret.flowId) : []
    const block = fragments
      .map((fragment) => this.editorBlockInFragment(fragment, caret.blockId))
      .find((candidate) => candidate?.contentEditable === "true")
    if (!block) return

    let target = block
    let point = null
    if (caret.caretTargetId) {
      const markedTargets = [...this.surfaceTarget.querySelectorAll<HTMLElement>("[data-document-page-caret-target]")]
      const matches = markedTargets.filter((element) => element.dataset.documentPageCaretTarget === caret.caretTargetId)
      markedTargets.forEach((element) => element.removeAttribute("data-document-page-caret-target"))
      // A split list item or quote paragraph clones the caret marker into
      // both fragments. Its captured local offset belongs to the unsplit
      // block, so only use the marker when it is unique; otherwise the
      // block-wide visible offset below selects the correct fragment.
      const caretTarget = matches.length === 1 ? matches[0] : null
      const targetBlock = caretTarget?.closest?.("[data-editor-block-id]")
      if (caretTarget && targetBlock instanceof HTMLElement && targetBlock.contentEditable === "true") {
        target = targetBlock
        point = pointAtVisibleOffset(caretTarget, caret.caretTargetOffset || 0)
      }
    }

    if (!point) {
      let offset = caret.visibleOffset
      for (const [index, fragment] of fragments.entries()) {
        const editable = this.editorBlockInFragment(fragment, caret.blockId)
        const textRoot = editable || fragment
        const length = this.visibleTextLength(textRoot)
        // At a continuation boundary the same source offset is the end of
        // this fragment and the start of the next one. Prefer the next
        // fragment so repagination keeps the caret on its visible page.
        if (offset < length || index === fragments.length - 1) {
          target = textRoot
          break
        }
        offset -= length
        target = textRoot
      }
      point = pointAtVisibleOffset(target, offset)
    }

    target.focus({ preventScroll: true })
    window.getSelection()?.setPosition(point[0], point[1])
  }

  pageFragments(flowId: string): HTMLElement[] {
    return ([...this.surfaceTarget.querySelectorAll("[data-document-page-flow-id]")] as HTMLElement[])
      .filter((block: HTMLElement) => block.dataset.documentPageFlowId === flowId)
  }

  editorBlockInFragment(fragment: HTMLElement, blockId: string | undefined): HTMLElement | null {
    if (!blockId) return null
    const candidates = fragment.matches("[data-editor-block-id]")
      ? [fragment]
      : [...fragment.querySelectorAll<HTMLElement>("[data-editor-block-id]")]
    return candidates.find((candidate) => candidate.dataset.editorBlockId === blockId) || null
  }

  visibleTextLength(element: Element): number {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => node.parentElement?.closest(HIDDEN_TEXT_SELECTOR) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
    })
    let length = 0
    while (walker.nextNode()) length += (walker.currentNode.textContent ?? "").length
    return length
  }

  createPage(number: number): DocumentPage {
    // Progressive sealing: the previous page is settled (no more appends
    // or probes will touch it), so skip its rendering unconditionally
    // while the pass continues. overflows() then costs O(one page)
    // instead of O(all pages so far). Measurements stay exact: page
    // boxes are fixed-size and only the open page is ever measured.
    // Sealed (hidden) rather than quiet (auto): auto would still render
    // near-viewport pages. The end-of-pass loop swaps seal for quiet.
    this.openPage?.frame.classList.add("is-sealed")
    const frame = document.createElement("div")
    frame.className = "document-page-frame"

    const page = document.createElement("article")
    page.className = "document-page"

    const content = document.createElement("div")
    content.className = "document-page-content"

    const footer = document.createElement("footer")
    footer.className = "document-page-footer"
    footer.setAttribute("aria-hidden", "true")

    const pageNumber = document.createElement("span")
    pageNumber.className = "document-page-number"
    pageNumber.textContent = `Page ${number}`
    footer.append(pageNumber)

    page.append(content, footer)
    frame.append(page)
    this.surfaceTarget.append(frame)
    const created = { content, number, page, frame }
    this.openPage = created
    return created
  }

  overflows({ content }: DocumentPage): boolean {
    const stats = paginateStats()
    const start = now()
    const result = content.scrollHeight > content.clientHeight + 1
    const ms = now() - start
    stats.overflows += 1
    stats.overflowsMs += ms
    if (ms > stats.overflowsMax) stats.overflowsMax = ms
    if (this.probingDepth > 0) {
      stats.probeOverflows += 1
      stats.probeOverflowsMs += ms
    }
    return result
  }

  focusedEditable(): boolean {
    const active = typeof document === "undefined" ? null : document.activeElement
    return Boolean(active instanceof HTMLElement && active.isContentEditable && this.surfaceTarget.contains(active))
  }

  projectionFresh(): boolean {
    return this.element.closest("form")?.previewController?.projectionFresh !== false
  }
}
