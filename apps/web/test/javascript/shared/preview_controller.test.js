import assert from "node:assert/strict"
import test from "node:test"
import { loadPackageSource } from "./package_source.mjs"

// editor_view's transitive imports are import-free sources, so the suite
// inlines the real modules. The cross-package sanitize seam stays stubbed;
// attachCanvasScaling keeps resolving the real client bundle, so this file
// stays in the dist smoke lane for that entry (see docs/development.md).
const projectionEditabilitySource = await loadPackageSource("packages/editor-runtime/src/lib/projection_editability.ts")
const stageMarksSource = await loadPackageSource("packages/editor-runtime/src/lib/stage_marks.ts")
const editorViewSource = (await loadPackageSource("packages/editor-runtime/src/lib/editor_view.ts"))
  .replace('import { sanitizePreview as installSanitizedPreview } from "@elef/client/sanitize"', "const installSanitizedPreview = (html) => html")
  .replace('import { markProjectionBlocksReadOnly } from "./projection_editability.js"', () => projectionEditabilitySource)
  .replace('import { markStage } from "./stage_marks.js"', () => stageMarksSource)
const previewRequestBodySource = await loadPackageSource("packages/editor-runtime/src/lib/preview_request_body.ts")
const previewAutoscrollSource = await loadPackageSource("packages/editor-runtime/src/lib/preview_autoscroll.ts")
const printFreezeSource = await loadPackageSource("packages/editor-runtime/src/lib/print_freeze.ts")
const printFreeze = await import(`data:text/javascript;base64,${Buffer.from(printFreezeSource).toString("base64")}`)
const source = (await loadPackageSource("packages/editor-runtime/src/controllers/preview_controller.ts"))
  .replace('import { Controller } from "@hotwired/stimulus"', "class Controller {}")
  .replace('import { runtimeFetch } from "../lib/runtime_fetch.js"', "const runtimeFetch = (_application, ...args) => globalThis.fetch(...args)")
  .replace('import { installPreviewHtml } from "../lib/editor_view.js"', () => editorViewSource)
  .replace('import { buildPreviewRequestBody } from "../lib/preview_request_body.js"', () => previewRequestBodySource)
  .replace('import { scrollPreviewToSourceOffset } from "../lib/preview_autoscroll.js"', () => previewAutoscrollSource)
  .replace('import { PrintFreezeListeners } from "../lib/print_freeze.js";', () => printFreezeSource)
  .replace(
    'import { attachCanvasScaling } from "@elef/client"',
    `import { attachCanvasScaling } from "${import.meta.resolve("@elef/client")}"`
  )
  // stage_marks arrives for real via the editor_view inline above, so the
  // local import is dropped instead of stubbed: a second declaration would
  // collide in the flattened module scope.
  .replace('import { markStage } from "../lib/stage_marks.js"', "")
const preview = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`)

test("preview timeout also bounds reading the JSON response body", async () => {
  const originalFetch = globalThis.fetch
  const originalDocument = globalThis.document
  const originalCustomEvent = globalThis.CustomEvent
  let requestSignal
  let status = ""
  let retryShown = false
  let installed = false
  const warnings = []
  const sourceField = { name: "document[source]", value: "# Notes" }
  const controller = new preview.default()
  Object.assign(controller, {
    element: {
      dataset: {},
      dispatchEvent() {},
      querySelector: selector => selector === ".source-field" ? { editorController: { sourceValue: "# Notes" } } : null
    },
    containerTarget: { setAttribute() {} },
    requestFields: [sourceField],
    requestId: 1,
    active: true,
    timeoutValue: 10,
    urlValue: "/documents/1/preview",
    renderWarnings: values => warnings.push(...values),
    showRetry: () => { retryShown = true },
    setStatus: value => { status = value },
    installProjection: () => { installed = true }
  })

  globalThis.fetch = async (_url, options) => {
    requestSignal = options.signal
    return { ok: true, json: () => new Promise(() => {}) }
  }
  globalThis.document = { querySelector: () => null, activeElement: { closest: () => null } }
  globalThis.CustomEvent = class { constructor(type, options) { this.type = type; this.options = options } }

  try {
    const stillPending = Symbol("still pending")
    const result = await Promise.race([
      controller.refresh(1),
      new Promise(resolve => setTimeout(() => resolve(stillPending), 200))
    ])

    assert.notEqual(result, stillPending, "refresh stayed pending after its timeout")
    assert.equal(result, false)
    assert.equal(requestSignal.aborted, true)
    assert.equal(status, "Preview unavailable")
    assert.equal(retryShown, true)
    assert.equal(installed, false)
    assert.match(warnings.join(" "), /Preview timed out/)
    assert.equal(controller.requestController, null)
  } finally {
    globalThis.fetch = originalFetch
    globalThis.document = originalDocument
    globalThis.CustomEvent = originalCustomEvent
  }
})

test("shared print-freeze listeners release on recovery and remove all registrations", () => {
  const registrations = []
  const listeners = new Map()
  const target = {
    addEventListener(type, handler, options) {
      registrations.push(["add", type, options])
      const current = listeners.get(type) ?? []
      current.push({ handler, options })
      listeners.set(type, current)
    },
    removeEventListener(type, handler, options) {
      registrations.push(["remove", type, options])
      listeners.set(type, (listeners.get(type) ?? []).filter(entry => entry.handler !== handler))
    },
    emit(type) {
      for (const entry of [...(listeners.get(type) ?? [])]) {
        if (entry.options?.once) listeners.set(type, (listeners.get(type) ?? []).filter(candidate => candidate !== entry))
        entry.handler()
      }
    }
  }
  let active = true
  let frozen = true
  let unfreezeCount = 0
  let freezeListeners
  freezeListeners = new printFreeze.PrintFreezeListeners(
    () => { unfreezeCount += 1; frozen = false; freezeListeners.dispose() },
    () => active,
    () => frozen,
    () => target
  )

  freezeListeners.arm()
  assert.deepEqual(registrations.filter(entry => entry[0] === "add").map(entry => entry[1]), [
    "afterprint", "pointerdown", "keydown", "input", "focusin"
  ])
  assert.equal(registrations.find(entry => entry[1] === "pointerdown")[2].capture, true)
  target.emit("keydown")

  assert.equal(unfreezeCount, 1)
  assert.equal(frozen, false)
  assert.deepEqual([...listeners.values()].flat(), [])
  assert.equal(registrations.filter(entry => entry[0] === "remove").length, 5)
  active = false
  freezeListeners.arm()
  assert.equal(registrations.filter(entry => entry[0] === "add").length, 5)
})

test("finishEditing blurs a focused visual projection block", () => {
  const originalDocument = globalThis.document
  const controller = new preview.default()
  let blurred = false
  const activeEditable = {
    blur: () => { blurred = true },
    closest: selector => selector === "[contenteditable='true']" ? activeEditable : null
  }
  const container = { contains: element => element === activeEditable }
  controller.containerTarget = container
  globalThis.document = { activeElement: activeEditable }

  try {
    assert.equal(controller.finishEditing(), true)
    assert.equal(blurred, true)
  } finally {
    globalThis.document = originalDocument
  }
})

test("finishEditing leaves focus outside the visual projection alone", () => {
  const originalDocument = globalThis.document
  const controller = new preview.default()
  let blurred = false
  const activeEditable = {
    blur: () => { blurred = true },
    closest: selector => selector === "[contenteditable='true']" ? activeEditable : null
  }
  controller.containerTarget = { contains: () => false }
  globalThis.document = { activeElement: activeEditable }

  try {
    assert.equal(controller.finishEditing(), false)
    assert.equal(blurred, false)
  } finally {
    globalThis.document = originalDocument
  }
})

test("a stranded stale preview offers retry when no replacement request remains", async () => {
  const originalFetch = globalThis.fetch
  const originalDocument = globalThis.document
  const originalCustomEvent = globalThis.CustomEvent
  let resolveResponse
  const statusTarget = { textContent: "Updating preview…" }
  const retryTarget = { hidden: true }
  const warnings = []
  const controller = new preview.default()
  Object.assign(controller, {
    element: { dispatchEvent() {}, querySelector: () => ({ editorController: { sourceValue: "# Notes" } }) },
    containerTarget: { setAttribute() {} },
    statusTarget,
    retryTarget,
    hasStatusTarget: true,
    hasRetryTarget: true,
    requestFields: [{ name: "document[source]", value: "# Notes" }],
    requestId: 1,
    active: true,
    projectionFresh: false,
    pendingProjection: null,
    timer: null,
    urlValue: "/documents/1/preview",
    renderWarnings: values => warnings.push(...values)
  })

  globalThis.fetch = () => new Promise(resolve => { resolveResponse = resolve })
  globalThis.document = { querySelector: () => null, activeElement: { closest: () => null } }
  globalThis.CustomEvent = class { constructor(type, options) { this.type = type; this.options = options } }

  try {
    const request = controller.refresh(1)
    await Promise.resolve()
    controller.requestId = 2
    resolveResponse({ ok: true, json: async () => ({ html: "<p>Old preview</p>", warnings: [] }) })

    assert.equal(await request, false)
    assert.equal(retryTarget.hidden, false)
    assert.equal(statusTarget.textContent, "Preview unavailable")
    assert.match(warnings.join(" "), /request stopped before it finished/i)
    assert.equal(controller.requestController, null)
  } finally {
    globalThis.fetch = originalFetch
    globalThis.document = originalDocument
    globalThis.CustomEvent = originalCustomEvent
  }
})

test("an aborted latest preview offers retry after its request handle is cleared", async () => {
  const originalFetch = globalThis.fetch
  const originalDocument = globalThis.document
  const originalCustomEvent = globalThis.CustomEvent
  let rejectResponse
  const statusTarget = { textContent: "Updating preview…" }
  const retryTarget = { hidden: true }
  const warnings = []
  const controller = new preview.default()
  Object.assign(controller, {
    element: { dispatchEvent() {}, querySelector: () => ({ editorController: { sourceValue: "# Notes" } }) },
    containerTarget: { setAttribute() {} },
    statusTarget,
    retryTarget,
    hasStatusTarget: true,
    hasRetryTarget: true,
    requestFields: [{ name: "document[source]", value: "# Notes" }],
    requestId: 1,
    active: true,
    projectionFresh: false,
    pendingProjection: null,
    timer: null,
    urlValue: "/documents/1/preview",
    renderWarnings: values => warnings.push(...values)
  })

  globalThis.fetch = () => new Promise((_resolve, reject) => { rejectResponse = reject })
  globalThis.document = { querySelector: () => null, activeElement: { closest: () => null } }
  globalThis.CustomEvent = class { constructor(type, options) { this.type = type; this.options = options } }

  try {
    const request = controller.refresh(1)
    await Promise.resolve()
    controller.abortActiveRequest()
    rejectResponse(Object.assign(new Error("Request aborted"), { name: "AbortError" }))

    assert.equal(await request, undefined)
    assert.equal(retryTarget.hidden, false)
    assert.equal(statusTarget.textContent, "Preview unavailable")
    assert.match(warnings.join(" "), /request stopped before it finished/i)
  } finally {
    globalThis.fetch = originalFetch
    globalThis.document = originalDocument
    globalThis.CustomEvent = originalCustomEvent
  }
})

test("coalesces preview revisions behind the active render", async () => {
  const originalFetch = globalThis.fetch
  const originalDocument = globalThis.document
  const originalCustomEvent = globalThis.CustomEvent
  let source = "# First"
  const sourceField = { name: "document[source]", value: source }
  const requestBodies = []
  const requestSignals = []
  const resolveResponses = []
  const installedSources = []
  const statusTarget = { textContent: "Updating preview…" }
  const retryTarget = { hidden: true }
  const controller = new preview.default()
  Object.assign(controller, {
    element: {
      dataset: {},
      dispatchEvent() {},
      querySelector: selector => selector === ".source-field"
        ? { editorController: { get sourceValue() { return source } } }
        : null
    },
    containerTarget: { setAttribute() {} },
    statusTarget,
    retryTarget,
    hasStatusTarget: true,
    hasRetryTarget: true,
    requestFields: [sourceField],
    requestId: 1,
    active: true,
    projectionFresh: false,
    pendingProjection: null,
    timer: null,
    delayValue: 1,
    timeoutValue: 1000,
    urlValue: "/documents/1/preview",
    renderWarnings() {},
    installProjection: (_payload, _response, requestedSource) => {
      installedSources.push(requestedSource)
      controller.projectionFresh = true
    }
  })

  globalThis.fetch = (_url, options) => {
    requestBodies.push(options.body)
    requestSignals.push(options.signal)
    return new Promise(resolve => {
      resolveResponses.push(payload => resolve({ ok: true, json: async () => payload }))
    })
  }
  globalThis.document = { querySelector: () => null, activeElement: { closest: () => null } }
  globalThis.CustomEvent = class { constructor(type, options) { this.type = type; this.options = options } }

  try {
    const firstRequest = controller.refresh(1)

    source = "# Second"
    sourceField.value = source
    controller.schedule()
    source = "# Latest"
    sourceField.value = source
    controller.schedule()
    await new Promise(resolve => setTimeout(resolve, 10))

    assert.equal(requestBodies.length, 1, "source changes started overlapping render requests")
    assert.equal(requestSignals[0].aborted, false, "typing aborted work the backend may still be rendering")
    assert.equal(controller.queuedRequestId, 3)

    resolveResponses[0]({ html: "<p>First</p>", warnings: [] })
    assert.equal(await firstRequest, false)
    await new Promise(resolve => setTimeout(resolve, 0))

    assert.equal(requestBodies.length, 2, "the newest source was not rendered after the active request settled")
    assert.equal(requestBodies[1].get("document[source]"), "# Latest")
    resolveResponses[1]({ html: "<p>Latest</p>", warnings: [] })
    await new Promise(resolve => setTimeout(resolve, 0))

    assert.deepEqual(installedSources, ["# Latest"])
    assert.equal(controller.requestController, null)
  } finally {
    clearTimeout(controller.timer)
    controller.abortActiveRequest()
    globalThis.fetch = originalFetch
    globalThis.document = originalDocument
    globalThis.CustomEvent = originalCustomEvent
  }
})

test("source edit autoscrolls preview on installProjection and preserves scroll without edit", async () => {
  const { parseHTML } = await import("linkedom")
  const { document } = parseHTML(`
    <form data-editor-mode="source">
      <div class="preview-pane">
        <div class="slide-frame"><section class="slide" data-slide-index="0"><div data-editor-block-id="b1">Top</div></section></div>
        <div class="slide-frame"><section class="slide" data-slide-index="1"><div data-editor-block-id="b2">Mid</div></section></div>
      </div>
    </form>
  `)
  const form = document.querySelector("form")
  const container = document.querySelector(".preview-pane")
  Object.defineProperty(container, "scrollHeight", { value: 2000, configurable: true })
  Object.defineProperty(container, "clientHeight", { value: 500, configurable: true })
  container.scrollTop = 0
  container.getBoundingClientRect = () => ({ top: 0, bottom: 500, height: 500, toJSON: () => ({}) })

  const controller = new preview.default()
  const originalDocument = globalThis.document
  const originalCustomEvent = globalThis.CustomEvent
  globalThis.document = document
  globalThis.CustomEvent = document.defaultView.CustomEvent

  try {
    Object.assign(controller, {
      element: form,
      containerTarget: container,
      hasContainerTarget: true,
      warningsTarget: document.createElement("div"),
      currentSource: () => "# Slide 1\n\n---\n\n# Slide 2",
      syncSlideScaling() {},
      clearSlideScaling() {},
      hideRetry() {},
      setStatus() {}
    })
    controller.warningsTarget.innerHTML = "<ul></ul>"
    controller.connect()

    const payload = {
      html: `
        <div class="slide-frame"><section class="slide" data-slide-index="0"><div data-editor-block-id="b1">Top</div></section></div>
        <div class="slide-frame"><section class="slide" data-slide-index="1"><div data-editor-block-id="b2">Mid</div></section></div>
      `,
      editor_map: {
        mode: "presentation",
        slides: [
          { id: "slide-1", index: 0, range: { start: 0, end: 10 }, blocks: [{ id: "b1", index: 0, kind: "heading", range: { start: 0, end: 10 }, source_range: { start: 0, end: 10 }, content_range: { start: 2, end: 10 } }] },
          { id: "slide-2", index: 1, range: { start: 15, end: 30 }, blocks: [{ id: "b2", index: 0, kind: "heading", range: { start: 15, end: 30 }, source_range: { start: 15, end: 30 }, content_range: { start: 17, end: 30 } }] }
        ]
      }
    }

    const WinEvent = document.defaultView.Event
    form.dispatchEvent(Object.assign(new WinEvent("elef:source-edit", { bubbles: true }), { detail: { offset: 15 } }))

    // Simulate layout after installProjection replaces HTML by patching getBoundingClientRect on newly installed b2
    controller.syncSlideScaling = () => {
      const b1 = container.querySelector("[data-editor-block-id='b1']")
      const b2 = container.querySelector("[data-editor-block-id='b2']")
      if (b1) b1.getBoundingClientRect = () => ({ top: 20 - container.scrollTop, bottom: 100 - container.scrollTop, height: 80, toJSON: () => ({}) })
      if (b2) b2.getBoundingClientRect = () => ({ top: 900 - container.scrollTop, bottom: 1000 - container.scrollTop, height: 100, toJSON: () => ({}) })
    }

    controller.installProjection(payload, { ok: true }, "# Slide 1\n\n---\n\n# Slide 2")
    assert.equal(container.scrollTop, 735)

    // Without a new elef:source-edit, manual scrollTop is preserved across installProjection
    container.scrollTop = 120
    controller.installProjection(payload, { ok: true }, "# Slide 1\n\n---\n\n# Slide 2")
    assert.equal(container.scrollTop, 120)

    // User scrolling preview cancels pending source-edit autoscroll
    form.dispatchEvent(Object.assign(new WinEvent("elef:source-edit", { bubbles: true }), { detail: { offset: 15 } }))
    container.dispatchEvent(new WinEvent("wheel"))
    controller.installProjection(payload, { ok: true }, "# Slide 1\n\n---\n\n# Slide 2")
    assert.equal(container.scrollTop, 120)

    // A stale source-edit from a different source string is discarded
    form.dispatchEvent(Object.assign(new WinEvent("elef:source-edit", { bubbles: true }), { detail: { offset: 15 } }))
    controller.installProjection(payload, { ok: true }, "# Different source")
    assert.equal(container.scrollTop, 120)

    controller.disconnect()
  } finally {
    globalThis.document = originalDocument
    globalThis.CustomEvent = originalCustomEvent
  }
})
