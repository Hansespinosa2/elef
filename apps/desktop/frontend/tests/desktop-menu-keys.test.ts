import assert from "node:assert/strict"
import test from "node:test"
import { canOpenPalette, desktopMenuKeyAction } from "../src/file-library/desktop_menu_keys.js"

test("desktop webview dispatch keeps Cmd+K and adds Cmd+Enter for present", () => {
  const key = (keyName, flags = {}) => ({
    key: keyName, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false, ...flags,
  })
  assert.equal(desktopMenuKeyAction(key("k", { metaKey: true })), "focus-search")
  assert.equal(desktopMenuKeyAction(key("k", { ctrlKey: true })), "focus-search")
  assert.equal(desktopMenuKeyAction(key("K", { metaKey: true, shiftKey: true })), "focus-search")
  assert.equal(desktopMenuKeyAction(key("Enter", { metaKey: true })), "start-presentation")
  assert.equal(desktopMenuKeyAction(key("Enter", { ctrlKey: true })), "start-presentation")
  assert.equal(desktopMenuKeyAction(key("Enter", { metaKey: true, shiftKey: true })), null)
  assert.equal(desktopMenuKeyAction(key("Enter", { metaKey: true, altKey: true })), null)
  assert.equal(desktopMenuKeyAction(key("Enter", { metaKey: true, isComposing: true })), null)
  assert.equal(desktopMenuKeyAction(key("Enter")), null)
  assert.equal(desktopMenuKeyAction(key("k")), null)
  assert.equal(desktopMenuKeyAction(key("s", { metaKey: true })), null)
})

test("desktop palette surface stays available while editing, never over present or modal", () => {
  assert.equal(canOpenPalette({ presenting: false, modalOpen: false }), true)
  assert.equal(canOpenPalette({ presenting: true, modalOpen: false }), false)
  assert.equal(canOpenPalette({ presenting: false, modalOpen: true }), false)
  assert.equal(canOpenPalette({ presenting: true, modalOpen: true }), false)
})
