import assert from "node:assert/strict"
import test from "node:test"

import { createTauriHost } from "../src/tauri-host.js"

const HASH = "a".repeat(64)

test("createWork binds creation, save, and open to the library generation it started in", async () => {
  const calls = []
  const host = createTauriHost({
    initialStatus: { root: "/library-a", library_generation: 3 },
    invoke: async (command, payload) => {
      calls.push([command, payload])
      if (command === "create_work_folder") {
        return { id: "work-a", name: payload.name, kind: payload.kind, content_hash: HASH, library_generation: 3 }
      }
      if (command === "save_source") return { content_hash: "b".repeat(64) }
      if (command === "open_work_folder") {
        return { id: payload.id, name: "Notes", source: "Body", content_hash: "b".repeat(64), library_generation: 3 }
      }
      throw new Error(`unexpected command ${command}`)
    }
  })

  const work = await host.library.createWork({ title: "Notes", kind: "document", text: "Body" })

  assert.equal(work.id, "work-a")
  assert.deepEqual(calls.map(([command, payload]) => [command, payload.libraryGeneration]), [
    ["create_work_folder", 3],
    ["save_source", 3],
    ["open_work_folder", 3]
  ])
})

test("createWork stops after its create completes if the selected library changes", async () => {
  let host
  const calls = []
  host = createTauriHost({
    initialStatus: { root: "/library-a", library_generation: 3 },
    invoke: async (command, payload) => {
      calls.push([command, payload])
      if (command === "create_work_folder") {
        host.noteRootChanging()
        return { id: "work-a", name: "Notes", kind: "document", content_hash: HASH, library_generation: 3 }
      }
      throw new Error(`unexpected command ${command}`)
    }
  })

  const pending = host.library.createWork({ title: "Notes", kind: "document", text: "Body" })
  await new Promise(resolve => setImmediate(resolve))
  host.noteRootChanged(4)

  await assert.rejects(pending, error => error.code === "library_changed")
  assert.deepEqual(calls.map(([command]) => command), ["create_work_folder"])
})

test("media owner lookup cannot authorize removal or resolution after a library switch", async () => {
  for (const operation of ["removeMedia", "resolveMedia"]) {
    let host
    const calls = []
    host = createTauriHost({
      initialStatus: { root: "/library-a", library_generation: 3 },
      invoke: async (command, payload) => {
        calls.push([command, payload])
        if (command === "find_asset_owner") {
          host.noteRootChanging()
          return { work_id: "work-a", asset: { content_type: "image/png" } }
        }
        throw new Error(`unexpected command ${command}`)
      }
    })

    const pending = host.media[operation](HASH)
    await new Promise(resolve => setImmediate(resolve))
    host.noteRootChanged(4)

    await assert.rejects(pending, error => error.code === "library_changed")
    assert.deepEqual(calls, [["find_asset_owner", { digest: HASH, libraryGeneration: 3 }]])
  }
})

test("card preview reads stay bound to the library generation in their Work summary", async () => {
  let resolvePreview
  const previewResult = new Promise(resolve => { resolvePreview = resolve })
  const calls = []
  const host = createTauriHost({
    initialStatus: {
      root: "/library-a",
      library_generation: 3,
      work_folders: [{ id: "same-id", name: "Notes", kind: "document", modified_ms: 1 }],
    },
    invoke: async (command, payload) => {
      calls.push([command, payload])
      if (command === "read_work_folder_preview") return previewResult
      throw new Error(`unexpected command ${command}`)
    },
  })
  const [work] = await host.library.listWorks("local")
  assert.equal(work.libraryGeneration, 3)

  const pending = host.works.getWorkPreview(work.id, work.libraryGeneration)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, [[
    "read_work_folder_preview",
    { id: "same-id", libraryGeneration: 3 },
  ]])

  host.noteRootChanging()
  host.noteRootChanged(4)
  resolvePreview({ source: "source from the newly selected library" })
  await assert.rejects(pending, error => error.code === "library_changed")
})

test("resolved media URLs carry their library generation", async () => {
  const host = createTauriHost({
    initialStatus: { root: "/library-a", library_generation: 3 },
    invoke: async command => {
      if (command === "find_asset_owner") return { work_id: "work-a", asset: { content_type: "image/png" } }
      throw new Error(`unexpected command ${command}`)
    }
  })

  const resolved = await host.media.resolveMedia(HASH)

  assert.equal(
    resolved.url,
    `elefasset://localhost/work-a/${HASH}?library_generation=3`
  )
})

test("settings writes remain bound to the generation from their read", async () => {
  const calls = []
  const host = createTauriHost({
    initialStatus: { root: "/library-a", library_generation: 3 },
    invoke: async (command, payload) => {
      calls.push([command, payload])
      if (command === "read_library_config") return { theme: "dark", typography: "book" }
      throw new Error(`unexpected command ${command}`)
    }
  })

  await host.settings.getSettings()
  host.noteRootChanging()
  host.noteRootChanged(4)

  await assert.rejects(
    host.settings.updateSettings({ theme: "light" }),
    error => error.code === "library_changed"
  )
  assert.deepEqual(calls, [["read_library_config", { libraryGeneration: 3 }]])
})

test("settings reads and writes carry the same library generation", async () => {
  const calls = []
  const host = createTauriHost({
    initialStatus: { root: "/library-a", library_generation: 3 },
    invoke: async (command, payload) => {
      calls.push([command, payload])
      if (command === "read_library_config") return { theme: "dark", typography: "book" }
      if (command === "write_library_config") return undefined
      throw new Error(`unexpected command ${command}`)
    }
  })

  await host.settings.getSettings()
  await host.settings.updateSettings({ theme: "light" })

  assert.deepEqual(calls, [
    ["read_library_config", { libraryGeneration: 3 }],
    ["read_library_config", { libraryGeneration: 3 }],
    ["write_library_config", { config: { theme: "light", typography: "book" }, libraryGeneration: 3 }],
    ["read_library_config", { libraryGeneration: 3 }]
  ])
})
