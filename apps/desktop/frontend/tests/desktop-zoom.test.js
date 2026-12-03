import assert from "node:assert/strict"
import { setImmediate as flushEvents } from "node:timers/promises"
import test from "node:test"
import { installDesktopZoom } from "../src/tauri-host.js"

async function zoomHarness({ isMac, setZoom }) {
  const target = new EventTarget()
  let menuAction
  await installDesktopZoom(target, {
    isMac,
    webview: {
      setZoom,
      listen: async (name, handler) => {
        assert.equal(name, "desktop-zoom")
        menuAction = payload => handler({ payload })
      },
    },
  })
  return {
    menuAction,
    press(key, modifiers = {}) {
      const event = Object.assign(new Event("keydown", { cancelable: true }), { key, ...modifiers })
      target.dispatchEvent(event)
      return event.defaultPrevented
    },
  }
}

for (const isMac of [true, false]) {
  test(`window zoom keys on ${isMac ? "macOS" : "Windows and Linux"}`, async () => {
    const factors = []
    const { press, menuAction } = await zoomHarness({ isMac, setZoom: factor => factors.push(factor) })
    const primary = isMac ? { metaKey: true } : { ctrlKey: true }
    const other = isMac ? { ctrlKey: true } : { metaKey: true }

    assert.equal(press("+"), false)
    assert.equal(press("+", other), false)
    assert.equal(press("+", { ...primary, ...other }), false)
    assert.equal(press("+", { ...primary, altKey: true }), false)
    assert.equal(press("+", { ...primary, isComposing: true }), false)
    assert.equal(press("z", primary), false)
    assert.equal(press("=", primary), true)
    assert.equal(press("+", { ...primary, shiftKey: true }), true)
    assert.equal(press("-", primary), true)
    assert.equal(press("0", primary), true)
    await menuAction("zoom-out")
    assert.deepEqual(factors, [1, 1.1, 1.2, 1.1, 1, 0.9])
  })
}

test("applies queued zoom once at a time and stops at both limits", async () => {
  const factors = []
  let finishFirst
  const first = new Promise(resolve => { finishFirst = resolve })
  const { press, menuAction } = await zoomHarness({
    isMac: false,
    setZoom(factor) {
      factors.push(factor)
      if (factor === 1.1) return first
    },
  })
  for (let i = 0; i < 15; i++) press("=", { ctrlKey: true, repeat: i > 0 })
  await flushEvents()
  assert.deepEqual(factors, [1, 1.1])
  finishFirst()
  await menuAction("unrelated")
  assert.deepEqual(factors, [1, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 2])

  factors.length = 0
  await menuAction("reset-zoom")
  for (let i = 0; i < 7; i++) press("-", { ctrlKey: true })
  await menuAction("reset-zoom")
  assert.deepEqual(factors, [1, 0.9, 0.8, 0.7, 0.6, 0.5, 1])
})
