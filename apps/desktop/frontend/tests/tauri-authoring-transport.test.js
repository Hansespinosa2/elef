import assert from "node:assert/strict"
import test from "node:test"

import { createTauriAuthoringTransport } from "../src/tauri-authoring-transport.js"

const HASH = "a".repeat(64)

function recordingTransport(handlers, builtInEntries = []) {
  const calls = []
  const transport = createTauriAuthoringTransport({
    invoke: async (command, payload) => {
      calls.push([command, payload])
      return handlers[command](payload)
    },
    builtInEntries,
    mergeEntries: (builtIns, snippets, mathShortcuts) => [
      ...builtIns.map(entry => ({ ...entry, built_in: true })),
      ...snippets,
      ...mathShortcuts
    ]
  })
  return { calls, transport }
}

test("the Tauri authoring transport maps the registry read onto the shared seam shape", async () => {
  const { calls, transport } = recordingTransport(
    {
      read_authoring_registries: () => ({
        snippets: [{ id: "s1", body: "x", trigger: "x" }],
        math_shortcuts: [{ id: "m1", expansion: "x", aliases: ["x"] }],
        hashes: { snippets: HASH, math_shortcuts: HASH },
        library_generation: 4
      })
    },
    [{ id: "builtin", body: "b", trigger: "b", built_in: true }]
  )
  const result = await transport.readRegistries()
  assert.deepEqual(calls, [["read_authoring_registries", undefined]])
  assert.deepEqual(result, {
    snippets: [
      { id: "builtin", body: "b", trigger: "b", built_in: true },
      { id: "s1", body: "x", trigger: "x" }
    ],
    math_shortcuts: [{ id: "m1", expansion: "x", aliases: ["x"] }],
    hashes: { snippets: HASH, math_shortcuts: HASH },
    libraryGeneration: 4
  })
})

test("the Tauri authoring transport sends camelCase writes and returns the content hash", async () => {
  const entries = [{ id: "s1", name: "Note" }]
  const { calls, transport } = recordingTransport({
    read_authoring_registries: () => ({ library_generation: 4 }),
    write_authoring_registry: () => ({ content_hash: "b".repeat(64) })
  })
  const loaded = await transport.readRegistries()
  const result = await transport.writeRegistry({
    registry: "snippets",
    entries,
    baseHash: HASH,
    libraryGeneration: loaded.libraryGeneration
  })
  // Tauri maps camelCase argument keys onto the Rust snake_case params, so
  // the transport must send baseHash (a base_hash key arrives unmapped and
  // the backend rejects the write as missing its baseline).
  assert.deepEqual(calls, [[
    "read_authoring_registries",
    undefined
  ], [
    "write_authoring_registry",
    { registry: "snippets", entries, baseHash: HASH, libraryGeneration: 4 }
  ]])
  assert.deepEqual(result, { contentHash: "b".repeat(64) })
})

test("the Tauri authoring transport refuses writes without a loaded baseline", async () => {
  const { calls, transport } = recordingTransport({})
  await assert.rejects(
    transport.writeRegistry({ registry: "snippets", entries: [], baseHash: null }),
    error => error.code === "conflict" && /reopen settings/.test(error.message)
  )
  await assert.rejects(
    transport.writeRegistry({ registry: "nope", entries: [], baseHash: HASH }),
    error => error.code === "invalid_input"
  )
  assert.deepEqual(calls, [])
})

test("the Tauri authoring transport refuses a write without the registry read generation", async () => {
  const { calls, transport } = recordingTransport({})
  await assert.rejects(
    transport.writeRegistry({ registry: "snippets", entries: [], baseHash: HASH }),
    error => error.code === "library_changed"
  )
  assert.deepEqual(calls, [])
})

test("the Tauri authoring transport passes backend failure codes through to the dialog", async () => {
  const { transport } = recordingTransport({
    read_authoring_registries: () => ({ library_generation: 8 }),
    write_authoring_registry: () => {
      throw Object.assign(new Error("Authoring settings changed outside Elef."), { code: "conflict" })
    }
  })
  const loaded = await transport.readRegistries()
  await assert.rejects(
    transport.writeRegistry({
      registry: "snippets",
      entries: [],
      baseHash: HASH,
      libraryGeneration: loaded.libraryGeneration
    }),
    error => error.code === "conflict"
  )
})
