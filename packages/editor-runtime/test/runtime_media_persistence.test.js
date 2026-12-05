import assert from "node:assert/strict"
import test from "node:test"
import {
  configureRuntimeMediaPersistence,
  ensureRuntimeMediaPersisted,
  runtimeMediaUploadHeaders
} from "../src/lib/runtime_media_persistence.ts"

test("runtime media persistence uses the host callback for its Stimulus application", async () => {
  const application = {}
  const controller = { id: "media-controller" }
  let received
  configureRuntimeMediaPersistence(application, async value => {
    received = value
    return true
  })

  assert.equal(await ensureRuntimeMediaPersisted(application, controller), true)
  assert.strictEqual(received, controller)
})

test("runtime media upload headers come from the configured host and stay application-scoped", () => {
  const railsApplication = {}
  const desktopApplication = {}
  configureRuntimeMediaPersistence(railsApplication, async () => true, () => ({ "X-CSRF-Token": "rails-token" }))

  assert.deepEqual(runtimeMediaUploadHeaders(railsApplication), { "X-CSRF-Token": "rails-token" })
  assert.deepEqual(runtimeMediaUploadHeaders(desktopApplication), {})
})

test("runtime media persistence fails clearly when a host has no unsaved-work adapter", async () => {
  await assert.rejects(
    ensureRuntimeMediaPersisted({}, {}),
    /Save this Work before uploading media\./
  )
})
