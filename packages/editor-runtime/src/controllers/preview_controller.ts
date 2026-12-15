import { Controller } from "@hotwired/stimulus"
import { installPreviewHtml } from "../lib/editor_view.js"
import { buildPreviewRequestBody } from "../lib/preview_request_body.js"
import { scrollPreviewToSourceOffset } from "../lib/preview_autoscroll.js"
import { markStage } from "../lib/stage_marks.js"
import { attachCanvasScaling } from "@elef/client"
import { PrintFreezeListeners, type PrintFreezeOptions } from "../lib/print_freeze.js"
import { runtimeFetch } from "../lib/runtime_fetch.js"
import type { EditorMap } from "@elef/work-model"

interface PreviewPayload {
  html?: string | null;
  warnings?: unknown;
  editor_map?: EditorMap | null;
}

interface ReadyPreviewPayload extends PreviewPayload {
  html: string;
}

interface PendingProjection {
  payload: ReadyPreviewPayload;
  response: Response;
  source: string;
}

interface PendingPreviewScroll {
  left: number;
  top: number;
  restore: boolean;
  autoscrollOffset: number | null;
}

const ART_WARNING_MESSAGES: Record<string, string> = Object.freeze({
  ART_NO_FIT: "Art does not fit the fixed slide. All authored content remains available.",
  ART_ITEM_TOO_TALL: "An Art item is taller than a document page. It remains intact and can be scrolled in the editor.",
  ART_INTERNAL_ERROR: "Art could not measure its fixed host; the complete Markdown list remains available."
})

export default class extends Controller<HTMLElement> {
  static targets = ["container", "warnings", "status", "retry"]
  static values = { url: String, delay: { type: Number, default: 300 }, timeout: { type: Number, default: 8000 } }

  declare active: boolean
  declare requestFields: Array<(HTMLElement & { name: string; disabled: boolean; value: string }) | null>
  declare timer: ReturnType<typeof setTimeout> | null
  declare requestId: number
  declare queuedRequestId: number | null
  declare pendingProjection: PendingProjection | null
  declare projectionFresh: boolean
  declare serverWarnings: unknown[]
  declare warningsTarget: HTMLElement
  declare localWarnings: string[]
  declare artWarnings: Map<Element, string>
  declare artWarningObserver: MutationObserver | null
  declare containerTarget: HTMLElement
  declare focusoutHandler: EventListener
  declare localPreviewError: EventListener
  declare localPreviewRecovered: EventListener
  declare artDiagnostic: EventListener
  declare sourceEditHandler: EventListener
  declare modeChangeScrollHandler: EventListener
  declare previewUserScrollHandler: () => void
  declare hasContainerTarget: boolean
  declare canvasDetachers: Array<() => void>
  declare cancelPendingPreviewScroll: (() => void) | null
  declare delayValue: number
  declare requestController: AbortController | null
  declare urlValue: string
  declare timeoutValue: number
  declare hasRetryTarget: boolean
  declare retryTarget: HTMLElement
  declare hasStatusTarget: boolean
  declare statusTarget: HTMLElement
  declare pendingPreviewScroll: PendingPreviewScroll | null

  frozenForPrint = false
  pendingRefreshWhileFrozen = false
  pendingSourceEditScroll: { offset: number; source: string; cancelled: boolean } | null = null
  private readonly printFreezeListeners = new PrintFreezeListeners(
    () => this.unfreezeForPrint(),
    () => this.active,
    () => this.frozenForPrint
  )

  connect() {
    this.element.previewController = this
    this.frozenForPrint = false
    this.pendingRefreshWhileFrozen = false
    this.requestFields = [
      this.element.querySelector<HTMLElement & { name: string; disabled: boolean; value: string }>(".editor-input-proxy"),
      this.element.querySelector<HTMLElement & { name: string; disabled: boolean; value: string }>(".editor-title-input"),
      this.element.querySelector<HTMLElement & { name: string; disabled: boolean; value: string }>("[data-appearance-target='theme']"),
      this.element.querySelector<HTMLElement & { name: string; disabled: boolean; value: string }>("[data-appearance-target='typography']")
    ]
    this.timer = null
    this.requestId = 0
    this.queuedRequestId = null
    this.active = true
    this.pendingProjection = null
    this.projectionFresh = true
    this.serverWarnings = [...this.warningsTarget.querySelectorAll("li")].map((item: any) => item.textContent)
    this.localWarnings = []
    this.artWarnings = new Map()
    this.artWarningObserver = typeof MutationObserver === "function"
      ? new MutationObserver(() => this.syncArtWarnings())
      : null
    this.artWarningObserver?.observe(this.containerTarget, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-art-diagnostic"]
    })
    this.focusoutHandler = (event: any) => {
      // A block's blur handler may mark it read-only before this bubbling
      // listener runs, so identify the editor block independently of its
      // current contenteditable value.
      if (!event.target.closest?.("[data-editor-block-id]") || !this.containerTarget.contains(event.target)) return

      queueMicrotask(() => {
        if (!this.active || this.isEditingProjection()) return

        if (this.pendingProjection) this.applyPendingProjection()
        else if (!this.projectionFresh) this.markProjectionStale(false)
      })
    }
    this.localPreviewError = (event: any) => this.handleLocalPreviewError(event)
    this.localPreviewRecovered = () => this.handleLocalPreviewRecovered()
    this.artDiagnostic = (event: any) => this.handleArtDiagnostic(event)
    this.sourceEditHandler = (event: any) => {
      if (this.element.dataset.editorMode !== "source") return
      const offset = event.detail?.offset
      if (typeof offset !== "number" || !Number.isFinite(offset)) return
      this.pendingSourceEditScroll = { offset, source: this.currentSource(), cancelled: false }
    }
    this.modeChangeScrollHandler = (event: any) => {
      if (event.detail?.mode !== "source") this.pendingSourceEditScroll = null
      if (this.element.dataset?.editorCanvas === "true" && event.detail?.mode === "source") this.refreshNow()
    }
    this.previewUserScrollHandler = () => {
      if (this.pendingSourceEditScroll) this.pendingSourceEditScroll.cancelled = true
    }
    // The boot projection is installed by the editor view before this
    // controller connects, and no fetch has run yet to re-sync: scale the
    // installed frames now so full-size slides never render unscaled
    // (clipped by the projection container) until the first edit.
    if (this.hasContainerTarget) {
      this.syncSlideScaling()
      this.containerTarget.addEventListener("wheel", this.previewUserScrollHandler, { passive: true })
      this.containerTarget.addEventListener("touchstart", this.previewUserScrollHandler, { passive: true })
      this.containerTarget.addEventListener("pointerdown", this.previewUserScrollHandler, { passive: true })
      this.containerTarget.addEventListener("keydown", this.previewUserScrollHandler)
    }
    this.element.addEventListener("focusout", this.focusoutHandler)
    this.element.addEventListener("elef:live-preview-error", this.localPreviewError)
    this.element.addEventListener("elef:live-preview-recovered", this.localPreviewRecovered)
    this.element.addEventListener("elef:art-diagnostic", this.artDiagnostic)
    this.element.addEventListener("elef:source-edit", this.sourceEditHandler)
    this.element.addEventListener("elef:editor-mode-change", this.modeChangeScrollHandler)
  }

  // Slide frames carry no Stimulus hooks since the presentation canvas
  // controller retired; the shared client scaling helper keeps
  // --slide-scale in sync per rendered frame instead.
  syncSlideScaling() {
    this.canvasDetachers = [...this.containerTarget.querySelectorAll(".slide-frame")]
      .map((frame: any) => attachCanvasScaling(frame))
  }

  clearSlideScaling() {
    this.canvasDetachers?.splice(0).forEach((detach: any) => detach())
  }

  disconnect() {
    this.active = false
    this.unfreezeForPrint()
    this.cancelPendingPreviewScroll?.()
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.abortActiveRequest()
    this.clearSlideScaling()
    this.queuedRequestId = null
    this.pendingProjection = null
    this.pendingSourceEditScroll = null
    this.element.removeEventListener("focusout", this.focusoutHandler)
    this.element.removeEventListener("elef:live-preview-error", this.localPreviewError)
    this.element.removeEventListener("elef:live-preview-recovered", this.localPreviewRecovered)
    this.element.removeEventListener("elef:art-diagnostic", this.artDiagnostic)
    this.element.removeEventListener("elef:source-edit", this.sourceEditHandler)
    this.element.removeEventListener("elef:editor-mode-change", this.modeChangeScrollHandler)
    if (this.hasContainerTarget && this.previewUserScrollHandler) {
      this.containerTarget.removeEventListener("wheel", this.previewUserScrollHandler)
      this.containerTarget.removeEventListener("touchstart", this.previewUserScrollHandler)
      this.containerTarget.removeEventListener("pointerdown", this.previewUserScrollHandler)
      this.containerTarget.removeEventListener("keydown", this.previewUserScrollHandler)
    }
    this.artWarningObserver?.disconnect()
    if (this.element.previewController === this) delete this.element.previewController
  }

  freezeForPrint(options: PrintFreezeOptions = {}): void {
    this.unfreezeForPrint()
    if (!this.active) return
    this.frozenForPrint = true
    this.pendingRefreshWhileFrozen = false
    this.printFreezeListeners.arm(options)
  }

  armPrintInteractionRecovery(): void {
    this.printFreezeListeners.armInteractionRecovery()
  }

  unfreezeForPrint(options: { replayPending?: boolean } = {}): void {
    const wasFrozen = this.frozenForPrint
    const needsRefresh = this.pendingRefreshWhileFrozen
    this.frozenForPrint = false
    this.pendingRefreshWhileFrozen = false
    this.printFreezeListeners.dispose()
    if (!wasFrozen || !this.active || options.replayPending === false) return
    if (needsRefresh) {
      this.schedule()
    } else if (this.pendingProjection && !this.isEditingProjection()) {
      this.applyPendingProjection()
    }
  }

  schedule() {
    if (this.element.dataset?.editorCanvas === "true" && this.element.dataset.editorMode === "visual") {
      this.requestId++
      this.pendingProjection = null
      if (this.timer !== null) clearTimeout(this.timer)
      this.timer = null
      return
    }
    if (this.frozenForPrint) {
      this.pendingRefreshWhileFrozen = true
      this.projectionFresh = false
      return
    }
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.pendingProjection = null
    const revision = ++this.requestId
    this.markProjectionStale(this.isEditingProjection())
    this.hideRetry()
    this.setStatus("Updating preview…")
    this.timer = setTimeout(() => {
      this.timer = null
      this.refresh(revision)
    }, this.delayValue)
  }

  retry(event: any) {
    event?.preventDefault()
    this.refreshNow()
  }

  // Structural commits (Enter splits, block deletes) need their reinstall
  // without waiting out the typing debounce: every keystroke resets the
  // 300ms schedule, so an Enter followed by typing keeps pushing its own
  // consequence back. Same immediate path as a manual retry.
  refreshNow(): void {
    if (this.frozenForPrint) {
      this.pendingRefreshWhileFrozen = true
      this.projectionFresh = false
      return
    }
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.pendingProjection = null
    const revision = ++this.requestId
    this.markProjectionStale(this.isEditingProjection())
    this.hideRetry()
    this.setStatus("Updating preview…")
    this.refresh(revision)
  }

  async refresh(requestId = this.requestId) {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.frozenForPrint) {
      this.pendingRefreshWhileFrozen = true
      return false
    }
    if (this.requestController) {
      if (this.active && requestId === this.requestId) this.queuedRequestId = requestId
      return false
    }
    this.queuedRequestId = null
    const requestController = new AbortController()
    this.requestController = requestController
    let timedOut = false
    let timeout: ReturnType<typeof setTimeout> | undefined
    const body = buildPreviewRequestBody(this.requestFields)
    body.set("revision", String(requestId))
    body.set("projection", "editor")
    const sourceFieldName = [...body.keys()].find((name) => name.endsWith("[source]"))
    const requestedSource = sourceFieldName ? body.get(sourceFieldName)?.toString() ?? "" : ""

    try {
      markStage("preview-fetch-start")
      const request = runtimeFetch(this.application, this.urlValue, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "X-CSRF-Token": document.querySelector<HTMLMetaElement>('meta[name="csrf-token"]')?.content || ""
        },
        signal: requestController.signal,
        body
      }).then(async (response) => ({ response, payload: await response.json() as PreviewPayload }))
      const timeoutFailure = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          timedOut = true
          requestController.abort()
          const error = new Error("Preview timed out")
          error.name = "PreviewTimeout"
          reject(error)
        }, this.timeoutValue)
      })
      const { response, payload } = await Promise.race([request, timeoutFailure])
      markStage("preview-fetch-end")
      if (!this.active || requestId !== this.requestId) return false

      this.renderWarnings(payload.warnings || [])
      if (!response.ok || typeof payload.html !== "string") {
        // A source map only describes a projection when that projection was
        // installed. Keep the previous map paired with the last-good HTML.
        const unavailablePayload = { ...payload, editor_map: null }
        this.containerTarget.setAttribute("aria-busy", "false")
        markStage("preview-updated-start")
        this.element.dispatchEvent(new CustomEvent("elef:preview-updated", { bubbles: true, detail: { payload: unavailablePayload, response } }))
        markStage("preview-updated-end")
        this.showRetry()
        this.setStatus("Preview unavailable")
        return false
      }

      if (!this.sameSource(this.currentSource(), requestedSource)) {
        this.schedule()
        return
      }

      const readyPayload: ReadyPreviewPayload = { ...payload, html: payload.html }

      if (this.isEditingProjection()) {
        this.pendingProjection = { payload: readyPayload, response, source: requestedSource }
        this.hideRetry()
        this.setStatus("Preview ready — finish editing to update the visual structure.")
        return
      }

      this.installProjection(readyPayload, response, requestedSource)
      return true
    } catch (error) {
      const failureName = error instanceof Error ? error.name : ""
      if (failureName === "AbortError" && !timedOut) return
      if (!this.active || requestId !== this.requestId) return
      const warning = timedOut
        ? "Preview timed out. Your source is still safe; try again when the server responds."
        : "Preview could not be reached. Your source is still safe; try again shortly."
      this.renderWarnings([warning])
      this.containerTarget.setAttribute("aria-busy", "false")
      markStage("preview-updated-start")
      this.element.dispatchEvent(new CustomEvent("elef:preview-updated", { bubbles: true, detail: { payload: null, response: null, error } }))
      markStage("preview-updated-end")
      this.showRetry()
      this.setStatus("Preview unavailable")
      return false
    } finally {
      clearTimeout(timeout)
      if (this.requestController === requestController) this.requestController = null
      if (this.queuedRequestId !== this.requestId) this.queuedRequestId = null
      if (
        this.active &&
        !this.requestController &&
        !this.timer &&
        this.queuedRequestId === this.requestId
      ) {
        const queuedRequestId = this.queuedRequestId
        this.queuedRequestId = null
        queueMicrotask(() => {
          if (this.active && !this.requestController && !this.timer && queuedRequestId === this.requestId) {
            void this.refresh(queuedRequestId)
          }
        })
      } else if (
        this.active &&
        !this.frozenForPrint &&
        !this.pendingRefreshWhileFrozen &&
        !this.requestController &&
        !this.projectionFresh &&
        !this.pendingProjection &&
        !this.timer &&
        this.hasRetryTarget &&
        this.retryTarget.hidden &&
        this.hasStatusTarget &&
        this.statusTarget.textContent === "Updating preview…"
      ) {
        // If the latest request stopped before its handler settled, keep a retry
        // path instead of leaving the stale preview in an updating state.
        this.renderWarnings(["The preview request stopped before it finished. Your source is still safe; retry the preview."])
        this.containerTarget.setAttribute("aria-busy", "false")
        this.showRetry()
        this.setStatus("Preview unavailable")
      }
    }
  }

  abortActiveRequest() {
    this.requestController?.abort()
    this.requestController = null
  }

  isEditingProjection() {
    const active = typeof document === "undefined" ? null : document.activeElement
    const activeEditable = active?.closest?.("[contenteditable='true']")
    return Boolean(activeEditable && this.containerTarget.contains(activeEditable))
  }

  finishEditing() {
    const active = typeof document === "undefined" ? null : document.activeElement
    const activeEditable = active?.closest?.("[contenteditable='true']")
    if (!activeEditable || !this.containerTarget.contains(activeEditable)) return false

    const selection = typeof window === "undefined" ? null : window.getSelection?.()
    if (selection?.focusNode && activeEditable.contains(selection.focusNode)) {
      selection.removeAllRanges()
    }
    ;(activeEditable as HTMLElement).blur()
    return true
  }

  applyPendingProjection() {
    if (this.frozenForPrint || !this.pendingProjection || this.isEditingProjection()) return

    const projection = this.pendingProjection
    this.pendingProjection = null
    this.installProjection(projection.payload, projection.response, projection.source)
  }

  async flushForPrint(): Promise<boolean> {
    if (!this.active) return false
    if (this.frozenForPrint) this.unfreezeForPrint({ replayPending: false })

    if (this.finishEditing()) {
      await Promise.resolve()
      if (!this.active) return false
    }
    if (this.pendingProjection) {
      this.applyPendingProjection()
      await Promise.resolve()
      if (!this.active) return false
    }

    const hadPendingTimer = Boolean(this.timer)
    if (this.timer) {
      if (this.timer !== null) clearTimeout(this.timer)
      this.timer = null
    }

    const hadInFlightRequest = Boolean(this.requestController)
    if (this.requestController) {
      this.abortActiveRequest()
    }

    if (hadPendingTimer || hadInFlightRequest || !this.projectionFresh || !this.containerTarget.childElementCount) {
      const result = await this.refresh(++this.requestId)
      if (!this.active || result !== true) return false
      if (this.pendingProjection) {
        this.applyPendingProjection()
      }
      await Promise.resolve()
      if (!this.active) return false
    }

    if (this.pendingProjection || !this.projectionFresh || this.timer || this.requestController) {
      return false
    }

    // Clear any source-mode scroll snapshot (which hides the live surface behind an
    // absolute overlay with opacity: 0 and inert) before paginating/printing.
    this.cancelPendingPreviewScroll?.()

    return Boolean(this.containerTarget.childElementCount)
  }

  installProjection(payload: ReadyPreviewPayload, response: Response, source: string) {
    if (this.frozenForPrint) {
      if (!this.sameSource(this.currentSource(), source)) {
        this.pendingRefreshWhileFrozen = true
      } else {
        this.pendingProjection = { payload, response, source }
      }
      return
    }
    if (!this.sameSource(this.currentSource(), source)) {
      this.schedule()
      return
    }

    // A prior install may still be waiting for its first pagination. Its
    // intended offset can exceed the temporary unpaginated scroll range.
    const pending = this.pendingPreviewScroll
    const scrollLeft = pending?.restore ? pending.left : this.containerTarget.scrollLeft
    const scrollTop = pending?.restore ? pending.top : this.containerTarget.scrollTop
    const sourceEditScroll = this.element.dataset?.editorMode === "source" ? this.pendingSourceEditScroll : null
    this.pendingSourceEditScroll = null
    const autoscrollOffset = sourceEditScroll &&
      !sourceEditScroll.cancelled &&
      this.sameSource(sourceEditScroll.source, source) &&
      payload?.editor_map
      ? sourceEditScroll.offset
      : (pending?.autoscrollOffset ?? null)
    const oldRoot = this.containerTarget.querySelector(".document-editor-projection") as HTMLElement | null
    const visibleRoot = oldRoot?.querySelector(":scope > [data-preview-scroll-snapshot]") ?? oldRoot
    const oldView = visibleRoot?.cloneNode(true) as HTMLElement | undefined
    const oldHeight = oldRoot?.getBoundingClientRect().height ?? 0
    this.cancelPendingPreviewScroll?.()
    recordPreviewTrace("preview-install-start")
    this.clearSlideScaling()
    installPreviewHtml(this.containerTarget, payload.html)
    this.syncSlideScaling()
    recordPreviewTrace("preview-install-ready")
    const surface = this.containerTarget.querySelector(".document-editor-projection [data-document-pages-target='surface']")
    if (surface && this.element.dataset.editorMode === "source") {
      const root = surface.closest(".document-editor-projection") as HTMLElement | null
      if (root && oldView) {
        oldView.removeAttribute("data-controller")
        oldView.querySelectorAll("[data-controller]").forEach(node => node.removeAttribute("data-controller"))
        oldView.querySelectorAll("a, button, input, select, textarea, [tabindex], [contenteditable]").forEach(node => {
          node.setAttribute("tabindex", "-1")
          node.removeAttribute("contenteditable")
          node.removeAttribute("href")
          node.removeAttribute("role")
          if (node.matches("button, input, select, textarea")) node.setAttribute("disabled", "")
        })
        oldView.setAttribute("data-preview-scroll-snapshot", "")
        Object.assign(oldView.style, { position: "absolute", top: "0", left: "0", width: "100%", pointerEvents: "none" })
        Object.assign(root.style, { minHeight: `${oldHeight}px`, position: "relative" })
        ;(surface as HTMLElement).style.opacity = "0"
        surface.setAttribute("inert", "")
        surface.setAttribute("aria-hidden", "true")
        root.append(oldView)
      }
      const pending = { left: scrollLeft, top: scrollTop, restore: true, autoscrollOffset }
      this.pendingPreviewScroll = pending
      const cancel = () => {
        this.containerTarget.removeEventListener("elef:document-pages-settled", settled)
        this.containerTarget.removeEventListener("wheel", userMoved)
        this.containerTarget.removeEventListener("touchstart", userMoved)
        this.containerTarget.removeEventListener("pointerdown", userMoved)
        this.containerTarget.removeEventListener("keydown", userMoved)
        this.element.removeEventListener("elef:editor-mode-change", cancel)
        oldView?.remove()
        ;(surface as HTMLElement).style.opacity = ""
        surface.removeAttribute("inert")
        surface.removeAttribute("aria-hidden")
        if (root) {
          root.style.minHeight = ""
          root.style.position = ""
        }
        if (this.pendingPreviewScroll === pending) this.pendingPreviewScroll = null
        if (this.cancelPendingPreviewScroll === cancel) this.cancelPendingPreviewScroll = null
      }
      const userMoved = () => {
        pending.restore = false
        pending.autoscrollOffset = null
      }
      const settled = (event: Event) => {
        if (event.target !== surface) return
        cancel()
        const autoscrolled = pending.autoscrollOffset !== null && payload?.editor_map
          ? scrollPreviewToSourceOffset(this.containerTarget, payload.editor_map, pending.autoscrollOffset)
          : false
        if (!autoscrolled && pending.restore) {
          this.containerTarget.scrollLeft = pending.left
          this.containerTarget.scrollTop = pending.top
        }
      }
      this.cancelPendingPreviewScroll = cancel
      this.containerTarget.addEventListener("elef:document-pages-settled", settled)
      this.containerTarget.addEventListener("wheel", userMoved, { passive: true })
      this.containerTarget.addEventListener("touchstart", userMoved, { passive: true })
      this.containerTarget.addEventListener("pointerdown", userMoved, { passive: true })
      this.containerTarget.addEventListener("keydown", userMoved)
      this.element.addEventListener("elef:editor-mode-change", cancel)
    }
    this.containerTarget.scrollLeft = scrollLeft
    const autoscrolled = !surface && autoscrollOffset !== null && this.element.dataset?.editorMode === "source" && payload?.editor_map
      ? scrollPreviewToSourceOffset(this.containerTarget, payload.editor_map, autoscrollOffset)
      : false
    if (!autoscrolled) {
      this.containerTarget.scrollTop = scrollTop
    }
    this.projectionFresh = true
    delete this.element.dataset.previewProjectionStale
    this.containerTarget.removeAttribute("aria-busy")
    markStage("preview-updated-start")
    this.element.dispatchEvent(new CustomEvent("elef:preview-updated", { bubbles: true, detail: { payload, response, source } }))
    markStage("preview-updated-end")
    recordPreviewTrace("preview-events-ready")
    this.containerTarget.dispatchEvent(new CustomEvent("preview:updated", { bubbles: true }))
    this.hideRetry()
    this.setStatus("")
  }

  markProjectionStale(preserveActive: unknown) {
    this.projectionFresh = false
    this.element.dataset.previewProjectionStale = "true"
    this.containerTarget.setAttribute("aria-busy", "true")
    markStage("preview-stale-start")
    this.element.dispatchEvent(new CustomEvent("elef:preview-stale", {
      bubbles: true,
      detail: { preserveActive: Boolean(preserveActive) }
    }))
    markStage("preview-stale-end")
  }

  currentSource() {
    const field = this.element.querySelector(".source-field")
    return field?.editorController?.sourceValue ?? field?.querySelector<HTMLTextAreaElement>("textarea")?.value ?? ""
  }

  sameSource(left: unknown, right: unknown): boolean {
    const normalize = (source: unknown): string => String(source ?? "").replace(/\r\n?/g, "\n")
    return normalize(left) === normalize(right)
  }

  renderWarnings(warnings: unknown) {
    this.serverWarnings = Array.isArray(warnings) ? warnings : []
    const visibleWarnings = [...this.localWarnings, ...this.artWarnings.values(), ...this.serverWarnings]
    const list = this.warningsTarget.querySelector("ul")
    if (!list) return
    list.replaceChildren()
    visibleWarnings.forEach((warning: unknown) => {
      const item = document.createElement("li")
      item.textContent = String(warning)
      list.append(item)
    })
    this.warningsTarget.hidden = visibleWarnings.length === 0
  }

  handleLocalPreviewError(event: any) {
    this.localWarnings = [event.detail?.message || "Live Markdown projection is unavailable. Your source remains editable."]
    this.renderWarnings(this.serverWarnings)
    this.setStatus("Visual preview degraded")
  }

  handleLocalPreviewRecovered() {
    this.localWarnings = []
    this.renderWarnings(this.serverWarnings)
  }

  handleArtDiagnostic(event: any) {
    const root = event.target?.closest?.("[data-elef-art-root]")
    if (!root) return
    this.syncArtWarnings()
  }

  syncArtWarnings() {
    const current = new Map()
    this.containerTarget.querySelectorAll("[data-elef-art-root][data-art-diagnostic]").forEach((root: any) => {
      const message = ART_WARNING_MESSAGES[root.dataset.artDiagnostic]
      if (message) current.set(root, message)
    })
    this.artWarnings = current
    this.renderWarnings(this.serverWarnings)
  }

  setStatus(text: string) {
    if (this.hasStatusTarget) this.statusTarget.textContent = text
  }

  showRetry() {
    if (this.hasRetryTarget) this.retryTarget.hidden = false
  }

  hideRetry() {
    if (this.hasRetryTarget) this.retryTarget.hidden = true
  }
}

function recordPreviewTrace(stage: string) {
  const trace = globalThis.__elefPreviewTrace
  if (!Array.isArray(trace)) return
  trace.push({ time: performance.now(), stage })
  if (trace.length > 512) trace.shift()
}
