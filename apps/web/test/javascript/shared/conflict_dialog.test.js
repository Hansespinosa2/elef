import assert from "node:assert/strict"
import test from "node:test"
import { parseHTML } from "linkedom"
import { presentConflictDialog } from "@elef/editor-runtime/test-internals"

test("shared conflict presentation fills host markup with text and preserves its native dialog state", () => {
  const { document } = parseHTML(`
    <dialog id="conflict-dialog">
      <p id="conflict-message"></p>
      <pre id="conflict-local"></pre>
      <pre id="conflict-disk"></pre>
      <span id="conflict-source-name"></span>
      <textarea id="conflict-merge"></textarea>
      <label class="merge-label" for="conflict-merge"></label>
      <button data-conflict-resolution="disk"></button>
      <button data-conflict-resolution="merge"></button>
      <button data-conflict-resolution="local"></button>
    </dialog>
  `)
  const dialog = document.querySelector("dialog")
  dialog.open = false
  dialog.showModal = () => { dialog.open = true }

  assert.equal(presentConflictDialog(dialog, {
    message: "Current <version>",
    localSource: "<script>local()</script>",
    diskSource: "disk & source",
    diskSourceFile: "presentation.md",
    mergeSource: "local draft"
  }), true)

  assert.equal(dialog.open, true)
  assert.equal(dialog.querySelector("#conflict-message").textContent, "Current <version>")
  assert.equal(dialog.querySelector("#conflict-local").textContent, "<script>local()</script>")
  assert.equal(dialog.querySelector("#conflict-local").querySelector("script"), null)
  assert.equal(dialog.querySelector("#conflict-disk").textContent, "disk & source")
  assert.equal(dialog.querySelector("#conflict-source-name").textContent, "presentation.md")
  assert.equal(dialog.querySelector("#conflict-merge").value, "local draft")
  assert.equal(dialog.querySelector('[data-conflict-resolution="disk"]').hidden, false)
  assert.equal(dialog.querySelector('[data-conflict-resolution="merge"]').hidden, false)

  presentConflictDialog(dialog, {
    message: "The external source is too large to load.",
    localSource: "preserved draft",
    diskSourceAvailable: false,
    diskSourceFile: "document.md"
  })
  assert.match(dialog.querySelector("#conflict-disk").textContent, /256 MiB read limit/)
  assert.equal(dialog.querySelector('[data-conflict-resolution="disk"]').hidden, true)
  assert.equal(dialog.querySelector('[data-conflict-resolution="merge"]').hidden, true)
  assert.equal(dialog.querySelector('[data-conflict-resolution="local"]').hidden, false)
  assert.equal(dialog.querySelector("#conflict-merge").hidden, true)

  assert.equal(presentConflictDialog(null), false)
})
