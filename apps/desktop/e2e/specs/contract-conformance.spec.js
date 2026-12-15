import { browser } from "@wdio/globals"
import { readFile } from "node:fs/promises"
import { extractMarkdownSearchProjection, parsePortableDocumentLinks } from "@elef/work-model"
import { runSuite } from "../../../../tests/host-conformance/suite.js"
import { createTauriHost, tauriPolicy } from "../../frontend/src/tauri-host.js"
import { createTauriCommandClient } from "../../frontend/src/tauri-command-client.js"

// Contract conformance against the real desktop backend: every suite case
// drives Tauri invoke inside the app webview. Dialog-mediated delete stays
// declared (tauriPolicy) and is covered by the library-create-delete UI flow;
// export bytes come from the harness ELEF_E2E_EXPORT_PATH file.

async function invoke(command, args, options) {
  const rawBodyCommands = new Set(["upload_asset", "import_elef_bytes", "save_pptx_bytes"])
  const payload = rawBodyCommands.has(command) && args instanceof Uint8Array ? Array.from(args) : args
  const result = await browser.execute(
    (cmd, payload, invokeOptions) => {
      let body = payload
      if (["upload_asset", "import_elef_bytes", "save_pptx_bytes"].includes(cmd) && Array.isArray(payload)) {
        body = new Uint8Array(payload)
      }
      return window.__TAURI__.core
        .invoke(cmd, body, invokeOptions ?? undefined)
        .catch(error => ({ __elefInvokeError: error ?? { code: "internal" } }))
    },
    command,
    payload,
    options ?? null,
  )
  return result
}

async function readExportFile() {
  const path = process.env.ELEF_E2E_EXPORT_PATH
  if (!path) throw new Error("ELEF_E2E_EXPORT_PATH is not set for the transfer case")
  return new Uint8Array(await readFile(path))
}

const shim = {
  equal: (actual, expected, message) => {
    if (actual !== expected) throw new Error(`${message}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`)
  },
  ok: (value, message) => {
    if (!value) throw new Error(message ?? "expected truthy value")
  },
}

function searchMetadata(source, kind) {
  const projection = extractMarkdownSearchProjection(source, kind)
  return {
    ...projection,
    aliases: projection.commentProjectionComplete && kind === "document"
      ? parsePortableDocumentLinks(source).aliases
      : [],
  }
}

// This adapter is constructed in the WebDriver Node process, which has no
// browser Worker global. The real worker has its own frontend tests; keep this
// integration test focused on the Tauri search IPC and shared projection.
const searchHeadingWorker = {
  async extract(works) {
    return works.map(({ source, mode }) => searchMetadata(String(source ?? ""), mode))
  },
  async extractStreaming(works, streamSource) {
    const metadata = []
    for (const work of works) {
      let source = ""
      let shouldFinish = true
      if (work.sourceStreamRequired === true) {
        shouldFinish = await streamSource(work, chunk => { source += String(chunk ?? "") })
      } else {
        source = String(work.source ?? "")
      }
      metadata.push(shouldFinish === false
        ? {
          headingText: "",
          headingCheckpoints: [],
          aliases: [],
          sourceRemovedRanges: [],
          commentProjectionComplete: false,
        }
        : searchMetadata(source, work.kind))
    }
    return metadata
  },
  terminate() {},
}

describe("host contract conformance (desktop invoke)", () => {
  it("passes the shared suite against the Tauri adapter", async () => {
    const host = createTauriHost({
      invoke: createTauriCommandClient(invoke),
      readExportFile,
      searchHeadingWorker,
    })
    const prefix = `wdio-tauri-${Date.now().toString(36)}`
    const results = await runSuite(host, tauriPolicy, prefix, shim)
    const failed = results.filter(result => result.outcome === "fail")
    const skipped = results.filter(result => result.outcome === "skip")
    if (failed.length > 0) {
      throw new Error(`conformance failures: ${failed.map(item => `${item.id}: ${item.reason}`).join("; ")}`)
    }
    if (skipped.length > 0) {
      console.log(`conformance skips: ${skipped.map(item => `${item.id} (${item.reason})`).join("; ")}`)
    }
  })
})
