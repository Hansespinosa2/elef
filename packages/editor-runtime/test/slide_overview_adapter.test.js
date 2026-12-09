import assert from "node:assert/strict"
import test from "node:test"
import { SlideOverview } from "@elef/client"
import SlideOverviewController from "../src/controllers/slide_overview_controller.ts"

test("the slide-overview adapter exposes the shared source math before and after connect", () => {
  const controller = new SlideOverviewController()
  assert.deepEqual(controller.sourceRanges("One\n---\nTwo"), [])

  controller.overview = new SlideOverview({})
  const ranges = controller.sourceRanges("One\n---\nTwo")
  assert.equal(ranges.length, 2)
  assert.deepEqual(ranges[0], { start: 0, end: 4 })
})

test("the slide-overview adapter binds the neutral card contract", () => {
  globalThis.__overviewBinds = []
  const warnings = { hidden: true, querySelector: () => ({ replaceChildren() {}, append() {} }) }
  const controller = new SlideOverviewController()
  Object.assign(controller, {
    element: { dataset: {}, querySelector: () => null },
    hasGridTarget: false,
    gridTarget: null,
    hasCountTarget: false,
    countTarget: null,
    hasWarningsTarget: true,
    warningsTarget: warnings
  })
  controller.connect()

  assert.equal(globalThis.__overviewBinds.length, 1)
  const [root, action, handler] = globalThis.__overviewBinds[0]
  assert.equal(action, "overview-select")
  handler({ currentTarget: {}, target: { closest: () => ({ dataset: { slideIndex: "2" } }) } })
  assert.equal(controller.overview.selectedIndex, 2)
  assert.equal(root, controller.element)
  delete globalThis.__overviewBinds
})
