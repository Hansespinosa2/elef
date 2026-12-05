import type { PythonWorkerRunRequest, WorkerExecutionResult } from "./python_types.js"

interface SandboxRunRequest extends PythonWorkerRunRequest {}

interface SandboxHostMessage {
  type: "run"
  id: number
  code: string
  theme: PythonWorkerRunRequest["theme"]
  runtimeBaseUrl: string
}

interface SandboxWorkerMessage {
  type?: string
  origin?: string
  error?: string
  id?: number
  result?: WorkerExecutionResult
}

const moduleUrl = new URL(import.meta.url)
const parameters = moduleUrl.searchParams
const workerUrl = allowedWorkerUrl(parameters.get("worker") || "")
const runtimeBaseUrl = allowedRuntimeBaseUrl(parameters.get("runtime") || "")
const MAX_WORKER_BUNDLE_BYTES = 2 * 1024 * 1024
const bootstrapAbortController = new AbortController()
let pythonWorker: Worker | null = null

function allowedWorkerUrl(value: string): URL {
  const candidate = new URL(value, moduleUrl)
  if (
    candidate.origin !== moduleUrl.origin ||
    candidate.username || candidate.password || candidate.search || candidate.hash ||
    !/(?:^|\/)python-worker(?:-[A-Za-z0-9_-]+)?\.js$/.test(candidate.pathname)
  ) {
    throw new Error("Python worker URL is not allowed.")
  }
  return candidate
}

function allowedRuntimeBaseUrl(value: string): URL {
  const candidate = new URL(value, moduleUrl)
  if (
    candidate.origin !== moduleUrl.origin ||
    candidate.username || candidate.password || candidate.search || candidate.hash ||
    candidate.pathname !== "/python-runtime/"
  ) {
    throw new Error("Python runtime URL is not allowed.")
  }
  return candidate
}

function postToHost(message: Record<string, unknown>): void {
  window.parent.postMessage(message, "*")
}

async function workerBundleSource(): Promise<string> {
  const response = await fetch(workerUrl.href, {
    mode: "cors",
    credentials: "omit",
    cache: "force-cache",
    signal: bootstrapAbortController.signal
  })
  if (!response.ok || !response.body) throw new Error("Python worker bundle could not be loaded.")

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value) continue
      totalBytes += value.byteLength
      if (totalBytes > MAX_WORKER_BUNDLE_BYTES) {
        await reader.cancel()
        throw new Error("Python worker bundle exceeds the 2 MB limit.")
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  const sourceBytes = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    sourceBytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(sourceBytes)
}

async function startPythonWorker(): Promise<void> {
  if (typeof Worker !== "function") throw new Error("Python worker isolation is unavailable.")
  if (window.location.origin !== "null") throw new Error("Python sandbox does not have an opaque origin.")

  window.addEventListener("securitypolicyviolation", (event: SecurityPolicyViolationEvent) => {
    postToHost({
      type: "error",
      error: `Python sandbox CSP blocked ${event.violatedDirective}: ${event.blockedURI || "unknown source"}`
    })
  })

  const source = await workerBundleSource()
  const entrypoint = `globalThis.__ELEF_PYTHON_WORKER_RUNTIME_ORIGIN__ = ${JSON.stringify(moduleUrl.origin)}; self.addEventListener("error", (event) => { self.postMessage({ type: "bootstrap-error", error: event.message || String(event.error) }); event.preventDefault(); });\n${source}`
  const workerScriptUrl = `data:text/javascript;charset=utf-8,${encodeURIComponent(entrypoint)}`
  let worker: Worker
  try {
    worker = new Worker(workerScriptUrl, { type: "module", name: "elef-python-worker" })
  } catch (error) {
    throw error
  }
  pythonWorker = worker

  worker.addEventListener("message", (event: MessageEvent<SandboxWorkerMessage>) => {
    const data = event.data
    if (data?.type === "bootstrap-error") {
      postToHost({ type: "error", error: `Python worker failed to load: ${data.error || "module import failed."}` })
      worker.terminate()
      pythonWorker = null
      return
    }
    if (data?.type === "ready") {
      if (data.origin !== "null") {
        worker.terminate()
        pythonWorker = null
        postToHost({ type: "error", error: "Python worker did not inherit the opaque sandbox origin." })
        return
      }
      postToHost({ type: "ready" })
      return
    }
    if (!data || typeof data.id !== "number" || !data.result || typeof data.result !== "object") return
    postToHost({ type: "result", id: data.id, result: data.result })
  })
  worker.addEventListener("error", (event: ErrorEvent) => {
    const location = event.filename ? ` (${event.filename}:${event.lineno}:${event.colno})` : ""
    const errorDetail = event.message || (event.error instanceof Error ? `${event.error.name}: ${event.error.message}` : "")
    postToHost({
      type: "error",
      error: `${errorDetail || "Python worker crashed."}${location}`
    })
    worker.terminate()
    pythonWorker = null
  })

  window.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (event.source !== window.parent || event.origin !== moduleUrl.origin || !validRunRequest(event.data)) return
    const request = event.data satisfies SandboxRunRequest
    const outgoing: PythonWorkerRunRequest = {
      id: request.id,
      type: "run",
      code: request.code,
      theme: request.theme,
      runtimeBaseUrl: runtimeBaseUrl.href
    }
    worker.postMessage(outgoing)
  })
}

function validRunRequest(value: unknown): value is SandboxHostMessage {
  if (!value || typeof value !== "object") return false
  const message = value as Partial<SandboxHostMessage>
  return message.type === "run" && typeof message.id === "number" && typeof message.code === "string" &&
    typeof message.runtimeBaseUrl === "string" && message.runtimeBaseUrl === runtimeBaseUrl.href &&
    Boolean(message.theme && typeof message.theme === "object")
}

void startPythonWorker().catch((error: unknown) => {
  postToHost({
    type: "error",
    error: error instanceof Error ? error.message : "Python worker isolation is unavailable."
  })
})

window.addEventListener("pagehide", () => {
  bootstrapAbortController.abort()
  pythonWorker?.terminate()
  pythonWorker = null
})
