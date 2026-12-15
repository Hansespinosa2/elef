import assert from "node:assert/strict"
import test from "node:test"
import { createTauriCommandClient } from "../src/tauri-command-client.js"

test("Tauri command client forwards command arguments and options", async () => {
  const args = { id: "work-id" }
  const options = { headers: { "x-test": "value" } }
  let received
  const command = createTauriCommandClient(async (...values) => {
    received = values
    return { ok: true }
  })

  assert.deepEqual(await command("read_work_folder", args, options), { ok: true })
  assert.deepEqual(received, ["read_work_folder", args, options])
})

test("Tauri command client restores WebDriver error envelopes as rejections", async () => {
  const error = { code: "conflict", message: "The source changed.", retryable: false }
  const command = createTauriCommandClient(async () => ({ __elefInvokeError: error }))

  await assert.rejects(command("save_source"), caught => caught === error)
})
