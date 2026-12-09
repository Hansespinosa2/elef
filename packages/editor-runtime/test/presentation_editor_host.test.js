import assert from "node:assert/strict"
import test from "node:test"
import { parseHTML } from "linkedom"
import { mountHostPresentationEditor } from "../src/lib/presentation_editor_host.ts"

globalThis.__presentationMounts = []
globalThis.__editActionsMounts = []

test("the presentation host mount wires the editor, deps, and Edit-actions menu", () => {
  const { document } = parseHTML("<html><body><form><div class=\"source-field\"></div></form></body></html>")
  const form = document.querySelector("form")

  const mounted = mountHostPresentationEditor(form)

  assert.equal(globalThis.__presentationMounts.length, 1)
  const mount = globalThis.__presentationMounts[0]
  assert.equal(mount.form, form)
  assert.equal(mount.options.sourceElement, form.querySelector(".source-field"))
  assert.equal(typeof mount.options.getEditor, "function")
  assert.equal(typeof mount.options.deps.moveCaretBetweenBlocks, "function")
  assert.equal(typeof mount.options.deps.setProjectionBlockEditable, "function")
  assert.equal(mounted.editor, mount.mounted.editor)

  assert.equal(globalThis.__editActionsMounts.length, 1)
  assert.equal(globalThis.__editActionsMounts[0].form, form)
  assert.equal(globalThis.__editActionsMounts[0].host, mount.mounted.editor)
  assert.equal(globalThis.__editActionsMounts[0].getEditor, mount.options.getEditor)

  mounted.destroy()
  assert.equal(globalThis.__editActionsMounts[0].disposed, 1)
  assert.equal(mount.mounted.destroyed, 1)
  assert.equal(mount.mounted.editor.destroyed, 1)
})
