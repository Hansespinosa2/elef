import assert from "node:assert/strict"
import test from "node:test"

import { createTauriHost } from "../src/tauri-host.js"

const MANIFESTLESS_ID = "path:abc123"

function workFolderSummary(overrides = {}) {
  return {
    id: MANIFESTLESS_ID,
    name: "Manifestless",
    kind: "presentation",
    modified_ms: 1_700_000_000_000,
    warnings: [],
    notices: [],
    ...overrides,
  }
}

function hostWith(calls, { snapshotSource = "# Work\n", list = [workFolderSummary()] } = {}) {
  return createTauriHost({
    initialStatus: { root: "/lib", library_generation: 3 },
    invoke: async (command, payload) => {
      calls.push([command, payload])
      if (command === "list_work_folders") return list
      if (command === "read_source_snapshot") return { source: snapshotSource, content_hash: "h1" }
      if (command === "open_work_folder") throw new Error("getWork must not open (and repair) work folders")
      throw new Error(`unexpected command ${command}`)
    },
  })
}

test("getWork joins fresh text onto the listed summary without opening the work folder", async () => {
  const calls = []
  const host = hostWith(calls)
  const [listed] = await host.library.listWorks()
  assert.equal(listed.id, MANIFESTLESS_ID)

  const snapshot = await host.works.getWork(MANIFESTLESS_ID)
  assert.equal(snapshot.id, MANIFESTLESS_ID)
  assert.equal(snapshot.title, "Manifestless")
  assert.equal(snapshot.text, "# Work\n")
  assert.deepEqual(snapshot.baseline, { revision: "h1" })
  assert.deepEqual(calls.map(([command]) => command), ["list_work_folders", "read_source_snapshot"])
})

test("getWork for an unlisted id falls back to one list instead of opening", async () => {
  const calls = []
  const host = hostWith(calls)
  const snapshot = await host.works.getWork(MANIFESTLESS_ID)
  assert.equal(snapshot.id, MANIFESTLESS_ID)
  assert.equal(snapshot.text, "# Work\n")
  assert.deepEqual(calls.map(([command]) => command), ["read_source_snapshot", "list_work_folders"])
})

test("rename refreshes the cached summary snapshots join onto", async () => {
  const calls = []
  const host = createTauriHost({
    initialStatus: { root: "/lib", library_generation: 3, work_folders: [workFolderSummary()] },
    invoke: async (command) => {
      calls.push(command)
      if (command === "list_work_folders") return [workFolderSummary()]
      if (command === "read_source_snapshot") return { source: "# Work\n", content_hash: "h1" }
      if (command === "rename_work_folder") return workFolderSummary({ name: "Renamed" })
      throw new Error(`unexpected command ${command}`)
    },
  })
  await host.library.listWorks()
  const renamed = await host.library.renameWork(MANIFESTLESS_ID, "Renamed")
  assert.equal(renamed.title, "Renamed")
  const snapshot = await host.works.getWork(MANIFESTLESS_ID)
  assert.equal(snapshot.title, "Renamed")
  assert.ok(!calls.includes("open_work_folder"))
  assert.ok(!calls.includes("list_work_folders", 1))
})

test("first list serves the boot status without listing IPCs", async () => {
  const calls = []
  const host = createTauriHost({
    invoke: async (command) => {
      calls.push(command)
      throw new Error(`unexpected command ${command}`)
    },
    initialStatus: { root: "/lib", library_generation: 3, work_folders: [workFolderSummary()] },
  })
  assert.deepEqual(await host.library.listWorkspaces(), [{ id: "local", name: "/lib" }])
  const works = await host.library.listWorks()
  assert.equal(works.length, 1)
  assert.equal(works[0].id, MANIFESTLESS_ID)
  assert.deepEqual(calls, [])
  await assert.rejects(() => host.library.listWorks(), /unexpected command list_work_folders/)
  assert.deepEqual(await host.library.listWorkspaces(), [{ id: "local", name: "/lib" }])
})

test("noted work folders serve the next list once", async () => {
  const calls = []
  const host = hostWith(calls)
  host.noteListedWorkFolders([workFolderSummary({ name: "Noted" })])
  const works = await host.library.listWorks()
  assert.equal(works[0].title, "Noted")
  assert.deepEqual(calls.map(([command]) => command), [])
  const again = await host.library.listWorks()
  assert.equal(again[0].title, "Manifestless")
  assert.deepEqual(calls.map(([command]) => command), ["list_work_folders"])
})

test("mutations drop the noted work folders", async () => {
  const calls = []
  const host = createTauriHost({
    initialStatus: { root: "/lib", library_generation: 3 },
    invoke: async (command) => {
      calls.push(command)
      if (command === "list_work_folders") return [workFolderSummary()]
      if (command === "rename_work_folder") return workFolderSummary({ name: "Renamed" })
      throw new Error(`unexpected command ${command}`)
    },
  })
  host.noteListedWorkFolders([workFolderSummary({ name: "Stale" })])
  await host.library.renameWork(MANIFESTLESS_ID, "Renamed")
  const works = await host.library.listWorks()
  assert.equal(works[0].title, "Manifestless")
  assert.deepEqual(calls, ["rename_work_folder", "list_work_folders"])
})

test("save drops the noted work folders so the next list sees the new mtime", async () => {
  const calls = []
  const host = createTauriHost({
    initialStatus: { root: "/lib", library_generation: 3 },
    invoke: async (command) => {
      calls.push(command)
      if (command === "list_work_folders") return [workFolderSummary({ modified_ms: 2_000 })]
      if (command === "save_source") return { content_hash: "h2" }
      throw new Error(`unexpected command ${command}`)
    },
  })
  host.noteListedWorkFolders([workFolderSummary({ modified_ms: 1_000 })])
  // Plain body text on purpose: a changed h1 now renames the folder (see
  // tauri-host-title-sync.test.js), and this test is about mtime refresh.
  await host.works.saveWork(MANIFESTLESS_ID, "body without a heading", { revision: "h1" })
  const [work] = await host.library.listWorks()
  assert.equal(work.updatedAt, new Date(2_000).toISOString())
  assert.deepEqual(calls, ["save_source", "list_work_folders"])
})

test("save preserves an oversized external conflict without reading its source", async () => {
  const calls = []
  const diskHash = "b".repeat(64)
  const host = createTauriHost({
    initialStatus: { root: "/lib", library_generation: 3 },
    invoke: async (command) => {
      calls.push(command)
      if (command === "list_work_folders") return [workFolderSummary()]
      if (command === "save_source") {
        throw {
          code: "conflict",
          details: {
            disk_hash: diskHash,
            current: { source: null, source_file: "document.md" },
          },
        }
      }
      throw new Error(`unexpected command ${command}`)
    },
  })
  await host.library.listWorks()

  const result = await host.works.saveWork(MANIFESTLESS_ID, "local draft", { revision: "h1" })

  assert.equal(result.kind, "conflict")
  assert.equal(result.current.text, "")
  assert.equal(result.current.textAvailable, false)
  assert.equal(result.current.source_file, "document.md")
  assert.deepEqual(result.current.baseline, { revision: diskHash })
  assert.deepEqual(calls, ["list_work_folders", "save_source"])
})

test("root change invalidates the cached workspace", async () => {
  const calls = []
  let root = "/one"
  const host = createTauriHost({
    invoke: async (command) => {
      calls.push(command)
      if (command === "get_library_status") return { root, library_generation: root === "/one" ? 1 : 2, work_folders: [] }
      throw new Error(`unexpected command ${command}`)
    },
  })
  assert.deepEqual(await host.library.listWorkspaces(), [{ id: "local", name: "/one" }])
  assert.deepEqual(await host.library.listWorkspaces(), [{ id: "local", name: "/one" }])
  root = "/two"
  host.noteRootChanged(2)
  assert.deepEqual(await host.library.listWorkspaces(), [{ id: "local", name: "/two" }])
  assert.deepEqual(calls, ["get_library_status", "get_library_status"])
})

test("root changes evict summaries before reusing a work id", async () => {
  const calls = []
  let listName = "First library work"
  const host = createTauriHost({
    initialStatus: { root: "/one", library_generation: 1 },
    invoke: async (command) => {
      calls.push(command)
      if (command === "list_work_folders") return [workFolderSummary({ name: listName })]
      if (command === "read_source_snapshot") return { source: "# Current\n", content_hash: "h1" }
      throw new Error(`unexpected command ${command}`)
    },
  })
  assert.equal((await host.library.listWorks())[0].title, "First library work")

  host.noteRootChanging()
  listName = "Second library work"
  host.noteRootChanged(2)

  assert.equal((await host.library.listWorks())[0].title, "Second library work")
  assert.equal((await host.works.getWork(MANIFESTLESS_ID)).title, "Second library work")
  assert.deepEqual(calls, ["list_work_folders", "list_work_folders", "read_source_snapshot"])
})

test("a save finishing during root selection does not rename a work in the new library", async () => {
  const calls = []
  let host
  host = createTauriHost({
    initialStatus: { root: "/one", library_generation: 1 },
    invoke: async (command) => {
      calls.push(command)
      if (command === "list_work_folders") return [workFolderSummary({ name: "Before" })]
      if (command === "save_source") {
        host.noteRootChanging()
        return { content_hash: "h2" }
      }
      if (command === "rename_work_folder") return workFolderSummary({ name: "After" })
      throw new Error(`unexpected command ${command}`)
    },
  })
  await host.library.listWorks()
  const pendingSave = host.works.saveWork(MANIFESTLESS_ID, "# After\n", { revision: "h1" })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ["list_work_folders", "save_source"])

  host.noteRootChanged(2)
  assert.deepEqual(await pendingSave, { kind: "saved", baseline: { revision: "h2" } })
  assert.deepEqual(calls, ["list_work_folders", "save_source"])
})

test("delete evicts the cached summary", async () => {
  let deleted = false
  const host = createTauriHost({
    invoke: async (command) => {
      if (command === "list_work_folders") return deleted ? [] : [workFolderSummary()]
      if (command === "read_source_snapshot") {
        if (deleted) throw new Error("missing")
        return { source: "# Work\n", content_hash: "h1" }
      }
      if (command === "delete_work_folder") {
        deleted = true
        return { deleted: true }
      }
      throw new Error(`unexpected command ${command}`)
    },
  })
  await host.library.listWorks()
  await host.library.deleteWork(MANIFESTLESS_ID)
  await assert.rejects(() => host.works.getWork(MANIFESTLESS_ID), /missing/)
})

test("addMedia sends Uint8Array with percent-encoded filename, importElef skips conflict resolution on name_collision, and summary derives kind from source_file", async () => {
  const calls = []
  const host = createTauriHost({
    initialStatus: { root: "/lib", library_generation: 3 },
    invoke: async (command, args, options) => {
      calls.push([command, args, options])
      if (command === "upload_asset") {
        return { digest: "a".repeat(64), content_type: "image/png" }
      }
      if (command === "import_elef_bytes") {
        return {
          name_collision: true,
          work_folder: { id: "w2", name: "Talk (2)", source_file: "talk.md", modified_ms: 1000 },
        }
      }
      if (command === "open_work_folder") {
        return { id: "w3", name: "Notes", source_file: "document.md", modified_ms: 1000 }
      }
      throw new Error(`unexpected command ${command}`)
    },
  })

  await host.media.addMedia("w1", {
    name: "café.png",
    mimeType: "image/png",
    bytes: new Uint8Array([1, 2, 3]),
  })
  assert.equal(calls[0][0], "upload_asset")
  assert.ok(calls[0][1] instanceof Uint8Array)
  assert.equal(calls[0][2].headers["x-elef-filename"], encodeURIComponent("café.png"))
  assert.equal(calls[0][2].headers["x-elef-library-generation"], "3")

  const imported = await host.transfer.importElef(new Uint8Array([1, 2]))
  assert.equal(calls.filter(([cmd]) => cmd === "resolve_import_conflict").length, 0)
  assert.equal(imported[0].kind, "presentation")
})
