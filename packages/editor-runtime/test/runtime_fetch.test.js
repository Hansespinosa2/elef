import assert from "node:assert/strict"
import test from "node:test"
import { configureRuntimeFetch, runtimeFetch } from "../src/lib/runtime_fetch.ts"

test("runtime fetch uses the host callback configured for its Stimulus application", async () => {
  const application = {}
  const response = new Response("host transport")
  let received
  configureRuntimeFetch(application, async (...args) => {
    received = args
    return response
  })

  const request = new Request("https://example.test/preview")
  const init = { method: "POST" }
  assert.strictEqual(await runtimeFetch(application, request, init), response)
  assert.deepEqual(received, [request, init])
})
