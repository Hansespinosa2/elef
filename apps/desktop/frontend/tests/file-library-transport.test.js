import assert from "node:assert/strict"
import test from "node:test"

import { createFileLibraryTransport } from "../src/file-library-transport.js"
import { createFileLibraryTransport as createStableFileLibraryTransport } from "../src/file-library-transport-stable.js"

test("the file library transport keeps native command names and payloads at the desktop boundary", async () => {
  const calls = []
  const transport = createFileLibraryTransport({
    invoke: async (command, payload) => {
      calls.push([command, payload])
      if (command === "export_elef") return true
      return command === "pending_open_elef_count" ? 2 : { ok: true }
    }
  })

  await transport.getLibraryStatus()
  await transport.listWorkFolders()
  await transport.chooseLibraryRoot()
  await transport.createWorkFolder("Notes", "document", 4)
  await transport.renameWorkFolder("work-id", "Renamed", 4)
  await transport.deleteWorkFolder("work-id")
  await transport.readSourcePreview("work-id", 4)
  await transport.readDocumentGraph()
  await transport.readAuthoringRegistries()
  await transport.writeAuthoringRegistry({ registry: "snippets", entries: [], libraryGeneration: 4 })
  await transport.readLibraryConfig(4)
  await transport.writeLibraryConfig({ theme: "light" }, 4)
  await transport.exportElef("work-id")
  await transport.importElef()
  await transport.importOpenedElef()
  await transport.resolveImportConflict("keep_both")
  await transport.pendingOpenedElefCount()
  await transport.confirmAppReady()
  await transport.exportDiagnostics()
  await transport.printWork()
  await transport.printWork({ kind: "document", mode: "pdf", filename: "Notes.pdf" })

  assert.deepEqual(calls, [
    ["get_library_status", undefined],
    ["list_work_folders", undefined],
    ["choose_library_root", undefined],
    ["create_work_folder", { name: "Notes", kind: "document", libraryGeneration: 4 }],
    ["rename_work_folder", { id: "work-id", name: "Renamed", libraryGeneration: 4 }],
    ["delete_work_folder", { id: "work-id" }],
    ["read_work_folder_preview", { id: "work-id", libraryGeneration: 4 }],
    ["document_graph", undefined],
    ["read_authoring_registries", undefined],
    ["write_authoring_registry", { registry: "snippets", entries: [], libraryGeneration: 4 }],
    ["read_library_config", { libraryGeneration: 4 }],
    ["write_library_config", { config: { theme: "light" }, libraryGeneration: 4 }],
    ["export_elef", { id: "work-id" }],
    ["import_elef", undefined],
    ["import_opened_elef", undefined],
    ["resolve_import_conflict", { resolution: "keep_both" }],
    ["pending_open_elef_count", undefined],
    ["confirm_app_ready", undefined],
    ["export_diagnostics", undefined],
    ["print_work", undefined],
    ["print_work", { kind: "document", mode: "pdf", filename: "Notes.pdf" }]
  ])
})

test("the stable file library transport keeps the base commands and omits the document graph", async () => {
  const calls = []
  const transport = createStableFileLibraryTransport({
    invoke: async (command, payload) => {
      calls.push([command, payload])
      return { ok: true }
    }
  })

  assert.equal(typeof transport.readDocumentGraph, "undefined")
  await transport.listWorkFolders()
  await transport.readSourcePreview("work-id", 4)
  await transport.exportDiagnostics()
  await transport.printWork()

  assert.deepEqual(calls, [
    ["list_work_folders", undefined],
    ["read_work_folder_preview", { id: "work-id", libraryGeneration: 4 }],
    ["export_diagnostics", undefined],
    ["print_work", undefined]
  ])
})
