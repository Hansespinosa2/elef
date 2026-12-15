import assert from "node:assert/strict"
import test from "node:test"
import { importTestModule } from "./shared/test_module_loader.mjs"

const controllerUrl = (name) => new URL(`../../app/javascript/controllers/${name}_controller.js`, import.meta.url)
const controllerAliases = {
  "@hotwired/stimulus": { path: new URL("./shared/fixtures/stimulus.mjs", import.meta.url) },
  "@elef/client": { path: new URL("./shared/fixtures/print_view_client.mjs", import.meta.url) },
}

function installGlobal(name, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  return () => {
    if (previous) Object.defineProperty(globalThis, name, previous)
    else delete globalThis[name]
  }
}

const { default: DirtyController } = await importTestModule(controllerUrl("dirty"), { aliases: controllerAliases })
const { default: PrintViewController } = await importTestModule(controllerUrl("print_view"), { aliases: controllerAliases })
const { default: PrintViewConnectController } = await importTestModule(controllerUrl("print_view"), { aliases: controllerAliases })

test("dirty state keeps newer edits dirty when an older save completes", () => {
  const fields = [{ value: "Work" }, { value: "# Original" }]
  const statusTarget = { textContent: "" }
  const saveButtonTarget = { disabled: true }
  const windowListeners = new Map()
  const documentListeners = new Map()
  const restoreWindow = installGlobal("window", {
    addEventListener(type, listener) { windowListeners.set(type, listener) },
    removeEventListener(type, listener) { windowListeners.delete(type) },
    confirm() { return false }
  })
  const restoreDocument = installGlobal("document", {
    addEventListener(type, listener) { documentListeners.set(type, listener) },
    removeEventListener(type, listener) { documentListeners.delete(type) }
  })

  const controller = new DirtyController()
  Object.assign(controller, {
    fieldTargets: fields,
    hasStatusTarget: true,
    statusTarget,
    hasSaveButtonTarget: true,
    saveButtonTarget,
    unsavedMessageValue: "Discard unsaved changes?"
  })

  try {
    controller.connect()
    assert.equal(statusTarget.textContent, "Saved")
    assert.equal(saveButtonTarget.disabled, false)

    fields[1].value = "# First edit"
    controller.markDirty()
    controller.markSaving()
    fields[1].value = "# Newer edit"
    controller.markDirty()

    controller.markSaved({ detail: { snapshot: "Work\u001f# First edit" } })
    assert.equal(controller.dirty, true)
    assert.equal(statusTarget.textContent, "Unsaved changes")

    controller.markSaved({ detail: { snapshot: controller.snapshot() } })
    assert.equal(controller.dirty, false)
    assert.equal(statusTarget.textContent, "Saved")
    assert.equal(windowListeners.has("beforeunload"), true)
  } finally {
    controller.disconnect()
    restoreDocument()
    restoreWindow()
  }
  assert.equal(windowListeners.size, 0)
  assert.equal(documentListeners.size, 0)
})

test("dirty navigation blocks a cancelled same-tab link but allows new tabs and downloads", () => {
  let confirmations = 0
  const restoreWindow = installGlobal("window", {
    confirm(message) {
      confirmations += 1
      assert.equal(message, "Discard unsaved changes?")
      return false
    }
  })
  const controller = new DirtyController()
  Object.assign(controller, { dirty: true, submitting: false, unsavedMessageValue: "Discard unsaved changes?" })
  const linkEvent = link => ({
    target: { closest: selector => selector === "a[href]" ? link : null },
    prevented: false,
    stopped: false,
    preventDefault() { this.prevented = true },
    stopImmediatePropagation() { this.stopped = true }
  })

  try {
    const sameTab = linkEvent({ target: "_self", hasAttribute: () => false })
    controller.guardNavigation(sameTab)
    assert.equal(sameTab.prevented, true)
    assert.equal(sameTab.stopped, true)

    const newTab = linkEvent({ target: "_blank", hasAttribute: () => false })
    controller.guardNavigation(newTab)
    assert.equal(newTab.prevented, false)

    const download = linkEvent({ target: "_self", hasAttribute: name => name === "download" })
    controller.guardNavigation(download)
    assert.equal(download.prevented, false)
    assert.equal(confirmations, 1)
  } finally {
    restoreWindow()
  }
})

test("print cleanup pauses videos, resets playback, and still calls the browser print action", () => {
  let printed = 0
  const firstVideo = { currentTime: 12, pauseCalls: 0, pause() { this.pauseCalls += 1 } }
  const unsafeVideo = {
    pauseCalls: 0,
    pause() { this.pauseCalls += 1 },
    get currentTime() { return 4 },
    set currentTime(_value) { throw new Error("media source cannot seek") }
  }
  const restoreWindow = installGlobal("window", { print() { printed += 1 } })
  const controller = new PrintViewController()
  controller.element = { querySelectorAll: selector => selector === "video" ? [firstVideo, unsafeVideo] : [] }

  try {
    controller.print()
  } finally {
    restoreWindow()
  }

  assert.equal(firstVideo.pauseCalls, 1)
  assert.equal(firstVideo.currentTime, 0)
  assert.equal(unsafeVideo.pauseCalls, 1)
  assert.equal(printed, 1)
})

test("print view connect syncs unnamed @page geometry for presentation and document print views", () => {
  const kinds = []
  const restoreWindow = installGlobal("window", { location: { search: "" } })
  const restoreKinds = installGlobal("__printPageKinds", kinds)
  try {
    const controller = new PrintViewConnectController()
    controller.element = {
      classList: { contains: name => name === "presentation-print" },
      querySelectorAll: () => [],
    }
    controller.connect()
    controller.disconnect()

    controller.element = {
      classList: { contains: () => false },
      querySelectorAll: () => [],
    }
    controller.connect()
    controller.disconnect()

    assert.deepEqual(kinds, ["presentation", "cleared", "document", "cleared"])
  } finally {
    restoreKinds()
    restoreWindow()
  }
})
