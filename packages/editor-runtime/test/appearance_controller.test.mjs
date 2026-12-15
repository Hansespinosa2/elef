import assert from "node:assert/strict"
import test from "node:test"
import * as appearance from "../src/controllers/appearance_controller.ts"

test("the shared appearance controller commits selected styles to Markdown", () => {
  const body = "# Shared work\n\nKeep this body.\n"
  const sourceField = { value: body }
  const applied = []
  const editor = {
    setExternalValue(value) {
      applied.push(value)
      sourceField.value = value
    }
  }
  const sourceWrapper = { editorController: editor }
  const listeners = {}
  const form = {
    dataset: { editorMode: "visual" },
    addEventListener(type, listener) { listeners[type] = listener },
    removeEventListener() {},
    querySelector(selector) {
      if (selector === '[name$="[source]"]') return sourceField
      if (selector === ".source-field") return sourceWrapper
      return null
    }
  }
  const themeTarget = { value: "", disabled: false }
  const typographyTarget = { value: "", disabled: false }
  const controller = Object.create(appearance.default.prototype)
  Object.assign(controller, {
    element: { closest: () => form },
    hasPanelContainerTarget: false,
    hasThemeFieldTarget: false,
    hasTypographyFieldTarget: false,
    hasHintTarget: false,
    themeTarget,
    typographyTarget
  })

  controller.connect()
  themeTarget.value = "dark"
  listeners.change({ target: themeTarget })

  assert.equal(applied.length, 1)
  assert.equal(applied[0], `---\ntheme: dark\n---\n${body}`)
  assert.equal(sourceField.value, applied[0])

  typographyTarget.value = "technical"
  listeners.change({ target: typographyTarget })
  assert.equal(sourceField.value, `---\ntheme: dark\ntypography: technical\n---\n${body}`)
})
