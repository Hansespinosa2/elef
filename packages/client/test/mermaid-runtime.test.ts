import assert from "node:assert/strict"
import test from "node:test"
import { parseHTML } from "linkedom"
import { renderMermaidDiagrams } from "../src/features/editor/mermaid_runtime.js"
import { setPythonExecutorForTests } from "../src/features/editor/python_runtime.js"

test("Mermaid rendering does not start Python blocks in the same projection", async () => {
  const { document } = parseHTML(`
    <html><body><div id="root">
      <div class="elef-python-block"><pre class="elef-python-source">print(1)</pre></div>
    </div></body></html>
  `)
  const scope = globalThis as Record<string, unknown>
  const previousWindow = scope["window"]
  const previousDocument = scope["document"]
  scope["document"] = document
  scope["window"] = (document as unknown as { defaultView?: unknown }).defaultView ?? { document }
  let executions = 0
  setPythonExecutorForTests(async () => {
    executions += 1
    return { ok: true, frames: [], slider: null, error: "" }
  })

  try {
    const root = document.querySelector("#root")
    assert.ok(root)
    assert.equal(await renderMermaidDiagrams(root), false)
    assert.equal(executions, 0)
  } finally {
    setPythonExecutorForTests(null)
    if (previousWindow === undefined) delete scope["window"]
    else scope["window"] = previousWindow
    if (previousDocument === undefined) delete scope["document"]
    else scope["document"] = previousDocument
  }
})
