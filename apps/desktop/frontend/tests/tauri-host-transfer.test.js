import assert from "node:assert/strict"
import test from "node:test"

import { createTauriHost } from "../src/tauri-host.js"

test("exportElef accepts one Work per call", async () => {
  const calls = []
  const host = createTauriHost({
    invoke: async (...args) => calls.push(args),
    readExportFile: async () => new Uint8Array(),
  })

  await assert.rejects(host.transfer.exportElef(["one", "two"]), /one Work per call/)
  assert.deepEqual(calls, [])
})
