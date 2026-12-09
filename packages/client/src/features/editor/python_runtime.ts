import type {
  WorkerExecutionResult,
  WorkerRenderFrame,
  WorkerSliderSpec,
  WorkerThemeConfig
} from "./python_types.js"

export const PYTHON_CONTAINER_SELECTOR = ".elef-python-block"
export const PYTHON_ERROR_CLASS = "elef-python-error"
export const PYTHON_EXECUTION_TIMEOUT_MS = 10_000

export type PythonThemeConfig = WorkerThemeConfig
export type PythonSliderSpec = WorkerSliderSpec
export type PythonRenderFrame = WorkerRenderFrame
export type PythonExecutionResult = WorkerExecutionResult

export type PythonExecutor = (
  code: string,
  theme: PythonThemeConfig,
  options?: { signal?: AbortSignal; runtimeBaseUrl?: string }
) => Promise<PythonExecutionResult>

const TRANSPARENT_BACKGROUNDS = ["transparent", "rgba(0, 0, 0, 0)"]
const DARK_LUMINANCE_THRESHOLD = 0.5

const ALLOWED_TABLE_TAGS = new Set([
  "TABLE",
  "THEAD",
  "TBODY",
  "TFOOT",
  "TR",
  "TH",
  "TD",
  "CAPTION",
  "SPAN",
  "CODE",
  "STRONG",
  "EM",
  "B",
  "I",
  "BR"
])

const MAX_EXECUTION_CACHE_ENTRIES = 128
const MAX_EXECUTION_CACHE_BYTES = 32 * 1024 * 1024
const MAX_EXECUTION_CACHE_ENTRY_BYTES = 4 * 1024 * 1024
type ExecutionCacheEntry = { promise: Promise<PythonExecutionResult>; bytes: number; keyBytes: number }
let executionCache = new Map<string, ExecutionCacheEntry>()
let executionCacheBytes = 0
let customExecutor: PythonExecutor | null = null
let executionTimeoutMs = PYTHON_EXECUTION_TIMEOUT_MS
let workerInstance: Worker | null = null
let workerRequestId = 0
let workerPending = new Map<
  number,
  {
    resolve: (result: PythonExecutionResult) => void
    timer: ReturnType<typeof setTimeout>
  }
>()
let workerMessageCount = 0
let pythonSandboxFrame: HTMLIFrameElement | null = null
let pythonSandboxReadyPromise: Promise<boolean> | null = null
let pythonSandboxReady = false
let pythonSandboxReadyResolver: ((ready: boolean) => void) | null = null
let pythonSandboxFailureReason: string | null = null
let pythonSandboxLifecycleController: AbortController | null = null
let pythonSandboxMessageHandler: ((event: MessageEvent<unknown>) => void) | null = null
let pythonSandboxInitTimer: ReturnType<typeof setTimeout> | null = null
let pythonSandboxPending = new Map<
  number,
  {
    resolve: (result: PythonExecutionResult) => void
    timer: ReturnType<typeof setTimeout>
  }
>()

export function getPythonWorkerMessageCount(): number {
  return workerMessageCount
}

export function resetPythonWorkerMessageCount(): void {
  workerMessageCount = 0
}

export function clearPythonExecutionCache(): void {
  executionCache.clear()
  executionCacheBytes = 0
}

export function getPythonExecutionCacheStatsForTests(): { entries: number; keyBytes: number; resultBytes: number; totalBytes: number } {
  let keyBytes = 0
  let resultBytes = 0
  for (const entry of executionCache.values()) {
    keyBytes += entry.keyBytes
    resultBytes += entry.bytes
  }
  return { entries: executionCache.size, keyBytes, resultBytes, totalBytes: executionCacheBytes }
}

export function setPythonExecutorForTests(executor: PythonExecutor | null): void {
  customExecutor = executor
  clearPythonExecutionCache()
}

export function setPythonExecutionTimeoutForTests(timeoutMs: number): void {
  executionTimeoutMs = timeoutMs > 0 ? timeoutMs : PYTHON_EXECUTION_TIMEOUT_MS
}

function timeoutErrorMessage(ms = executionTimeoutMs): string {
  const seconds = ms / 1000
  if (Number.isInteger(seconds)) {
    return `Execution timed out after ${seconds} second${seconds === 1 ? "" : "s"}.`
  }
  return `Execution timed out after ${ms}ms.`
}

export function terminatePythonWorker(reason = timeoutErrorMessage()): void {
  if (workerInstance) {
    try {
      workerInstance.terminate()
    } catch {
      // Ignore termination errors.
    }
    workerInstance = null
  }
  for (const [, pending] of workerPending) {
    clearTimeout(pending.timer)
    pending.resolve({
      ok: false,
      frames: [],
      slider: null,
      error: reason
    })
  }
  workerPending.clear()
  destroyPythonSandbox(reason)
}

function isElementNode(node: unknown): node is HTMLElement {
  return Boolean(node && typeof node === "object" && (node as { nodeType?: number }).nodeType === 1)
}

export function pythonContainers(root: Document | Element): HTMLElement[] {
  const candidates: HTMLElement[] = []
  if (isElementNode(root) && typeof root.matches === "function" && root.matches(PYTHON_CONTAINER_SELECTOR) && !root.dataset?.processed) {
    candidates.push(root)
  }
  if (root && typeof root.querySelectorAll === "function") {
    candidates.push(
      ...[...root.querySelectorAll<HTMLElement>(PYTHON_CONTAINER_SELECTOR)].filter(
        (container) => !container.dataset?.processed
      )
    )
  }
  return candidates
}

function importmapUrl(specifier: string): string | null {
  if (typeof document === "undefined") return null
  const importmap = document.querySelector('script[type="importmap"]')
  if (importmap) {
    try {
      const parsed = JSON.parse(importmap.textContent || "{}") as { imports?: Record<string, string> }
      return parsed.imports?.[specifier] || null
    } catch {
      // Static desktop host supplies its packaged worker through a meta tag.
    }
  }
  return null
}

function trustedLocalModuleUrl(value: string | null, filename: "python-worker" | "python-sandbox"): string | null {
  if (!value || typeof document === "undefined") return null
  try {
    const url = new URL(value, document.baseURI)
    const pageOrigin = new URL(document.baseURI).origin
    if (
      url.origin !== pageOrigin || url.username || url.password || url.search || url.hash ||
      !new RegExp(`(?:^|/)${filename}(?:-[A-Za-z0-9_-]+)?\\.js$`).test(url.pathname)
    ) return null
    return url.href
  } catch {
    return null
  }
}

export function pythonWorkerUrl(): string | null {
  if (typeof document === "undefined") return null
  const mappedUrl = importmapUrl("@elef/client/python-worker")
  const fallbackUrl = document.querySelector<HTMLMetaElement>('meta[name="elef-python-worker-url"]')?.content || null
  return trustedLocalModuleUrl(mappedUrl || fallbackUrl, "python-worker")
}

function pythonSandboxModuleUrl(): string | null {
  return trustedLocalModuleUrl(importmapUrl("@elef/client/python-sandbox"), "python-sandbox")
}

export function requiresOpaqueOriginPythonSandbox(): boolean {
  return typeof document !== "undefined" && Boolean(document.querySelector('meta[name="elef-python-sandbox"][content="required"]'))
}

export function pythonRuntimeBaseUrl(): string {
  const globalBase = (globalThis as { __ELEF_PYTHON_RUNTIME_BASE__?: string }).__ELEF_PYTHON_RUNTIME_BASE__
  if (typeof globalBase === "string" && globalBase.trim()) return globalBase.trim()
  if (typeof document === "undefined") return "/python-runtime/"
  return (
    document.querySelector<HTMLMetaElement>('meta[name="elef-python-runtime-base"]')?.content ||
    "/python-runtime/"
  )
}

function trustedRuntimeBaseUrl(raw: string, requiresSandbox: boolean): string | null {
  if (typeof document === "undefined") return null
  try {
    const pageUrl = new URL(document.baseURI)
    const runtimeUrl = new URL(raw, pageUrl)
    if (runtimeUrl.username || runtimeUrl.password || runtimeUrl.search || runtimeUrl.hash) return null
    if (
      runtimeUrl.origin === pageUrl.origin &&
      runtimeUrl.pathname === "/python-runtime/" &&
      ["http:", "https:"].includes(runtimeUrl.protocol)
    ) return runtimeUrl.href
    if (!requiresSandbox && runtimeUrl.href === "elefpython://localhost/") return runtimeUrl.href
    return null
  } catch {
    return null
  }
}

function rgbLuminance(rgbString: string): number | null {
  const channels = (rgbString.match(/[\d.]+/g) || []).slice(0, 3).map(Number)
  if (channels.length !== 3 || channels.some((channel) => Number.isNaN(channel))) return null
  const [red = 0, green = 0, blue = 0] = channels.map((channel) => channel / 255)
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

function opaqueBackground(element: Element | Document | null | undefined): string {
  if (typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
    return "rgb(252, 250, 245)"
  }
  let node: Element | null = isElementNode(element) && element.isConnected ? element : null
  while (node && node.nodeType === 1) {
    const { backgroundColor } = window.getComputedStyle(node)
    if (
      backgroundColor &&
      !TRANSPARENT_BACKGROUNDS.includes(backgroundColor) &&
      !backgroundColor.endsWith(", 0)")
    ) {
      return backgroundColor
    }
    node = node.parentElement
  }
  if (typeof document !== "undefined" && document.body) {
    return window.getComputedStyle(document.body).backgroundColor || "rgb(252, 250, 245)"
  }
  return "rgb(252, 250, 245)"
}

function surfaceIsDark(element: Element | Document | null | undefined): boolean {
  if (isElementNode(element) && typeof element.closest === "function") {
    const explicitTheme = element.closest(
      ".work-theme-dark, .document-theme-dark, .slides-theme-dark, .work-theme-light, .document-theme-light, .slides-theme-light"
    )
    if (explicitTheme) {
      return (
        explicitTheme.classList.contains("work-theme-dark") ||
        explicitTheme.classList.contains("document-theme-dark") ||
        explicitTheme.classList.contains("slides-theme-dark")
      )
    }
  }
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    let node: Element | null = isElementNode(element) && element.isConnected ? element : null
    while (node && node.nodeType === 1 && node !== document.body) {
      const style = window.getComputedStyle(node)
      if (
        style.backgroundColor &&
        !TRANSPARENT_BACKGROUNDS.includes(style.backgroundColor) &&
        !style.backgroundColor.endsWith(", 0)")
      ) {
        const lum = rgbLuminance(style.backgroundColor)
        if (lum !== null) return lum < DARK_LUMINANCE_THRESHOLD
      }
      if (style.backgroundImage && style.backgroundImage !== "none") {
        const textLum = rgbLuminance(style.color || "")
        if (textLum !== null) return textLum > DARK_LUMINANCE_THRESHOLD
      }
      node = node.parentElement
    }
  }
  const lum = rgbLuminance(opaqueBackground(element))
  return lum !== null ? lum < DARK_LUMINANCE_THRESHOLD : false
}

export function pythonThemeConfig(element: Element | Document | null | undefined): PythonThemeConfig {
  const hasComputed =
    typeof window !== "undefined" &&
    typeof window.getComputedStyle === "function" &&
    typeof document !== "undefined" &&
    Boolean(document.body)
  const target = isElementNode(element) && element.isConnected ? element : hasComputed ? document.body : null
  const style = target && hasComputed ? window.getComputedStyle(target) : null
  const token = (name: string, fallback: string): string => style?.getPropertyValue(name).trim() || fallback
  const darkMode = surfaceIsDark(element)
  const fontFamily = token("--oradia-sans", "sans-serif")
  const background = token("--oradia-slate-950", "#11161a")

  if (darkMode) {
    return {
      darkMode: true,
      fontFamily,
      background,
      surface: token("--oradia-slate-800", "#202c32"),
      surfaceAlt: token("--oradia-slate-900", "#182126"),
      ink: token("--oradia-ink", "#e9eee9"),
      muted: token("--oradia-muted", "#aab7b1"),
      accent: token("--oradia-green", "#9fc5a9"),
      line: token("--oradia-slate-700", "#304047")
    }
  }

  return {
    darkMode: false,
    fontFamily,
    background,
    surface: token("--oradia-paper-bright", "#fcfaf5"),
    surfaceAlt: token("--oradia-paper", "#f5f0e7"),
    ink: token("--oradia-paper-ink", "#252a27"),
    muted: token("--oradia-paper-muted", "#68716b"),
    accent: token("--oradia-green-deep", "#4f8b68"),
    line: token("--oradia-paper-line", "#d8d0c2")
  }
}

export function normalizePythonCode(code: string): string {
  return code.replace(/\r\n/g, "\n").trimEnd()
}

async function cacheKeyFor(normalizedCode: string, theme: PythonThemeConfig): Promise<string | null> {
  const cryptoApi = globalThis.crypto
  if (!cryptoApi?.subtle || typeof TextEncoder === "undefined") return null
  let rawDigest: ArrayBuffer
  try {
    rawDigest = await cryptoApi.subtle.digest("SHA-256", new TextEncoder().encode(normalizedCode))
  } catch {
    return null
  }
  const hash = [...new Uint8Array(rawDigest)].map(byte => byte.toString(16).padStart(2, "0")).join("")
  return `${hash}\0${theme.darkMode ? "dark" : "light"}\0${theme.surface}\0${theme.accent}`
}

const MAX_PYTHON_RESULT_CHARS = 600_000
const MAX_PYTHON_RESULT_FRAMES = 25
const MAX_PYTHON_CODE_CHARS = 1_000_000

function failedPythonResult(error: string): PythonExecutionResult {
  return { ok: false, frames: [], slider: null, error }
}

function normalizePythonResult(value: unknown): PythonExecutionResult {
  if (!value || typeof value !== "object") return failedPythonResult("Python worker returned an invalid result.")
  const result = value as Partial<PythonExecutionResult>
  if (result.ok === false) {
    return failedPythonResult(typeof result.error === "string" ? result.error.slice(0, 100_000) : "Python execution failed.")
  }
  if (result.ok !== true || !Array.isArray(result.frames) || result.frames.length > MAX_PYTHON_RESULT_FRAMES) {
    return failedPythonResult("Python worker returned an invalid result.")
  }

  let totalCharacters = 0
  const frames: PythonRenderFrame[] = []
  for (const candidate of result.frames) {
    if (!candidate || typeof candidate !== "object") return failedPythonResult("Python worker returned an invalid result.")
    const frame = candidate as Partial<PythonRenderFrame>
    if (
      !(frame.value === null || (typeof frame.value === "number" && Number.isFinite(frame.value))) ||
      typeof frame.stdout !== "string" || !Array.isArray(frame.figuresSvg) ||
      !frame.figuresSvg.every((svg) => typeof svg === "string") ||
      !(frame.dataframeHtml === null || typeof frame.dataframeHtml === "string")
    ) return failedPythonResult("Python worker returned an invalid result.")
    totalCharacters += frame.stdout.length + (frame.dataframeHtml?.length ?? 0) + frame.figuresSvg.reduce((sum, svg) => sum + svg.length, 0)
    if (totalCharacters > MAX_PYTHON_RESULT_CHARS) return failedPythonResult("Python output exceeded the worker display limit.")
    frames.push({
      value: frame.value,
      stdout: frame.stdout,
      figuresSvg: frame.figuresSvg,
      dataframeHtml: frame.dataframeHtml
    })
  }

  const slider = result.slider
  if (slider !== null && slider !== undefined) {
    if (
      !slider || typeof slider !== "object" || typeof slider.label !== "string" ||
      slider.label.length > 256 || ![slider.min, slider.max, slider.step, slider.defaultValue].every(Number.isFinite) ||
      !Array.isArray(slider.values) || slider.values.length > MAX_PYTHON_RESULT_FRAMES ||
      !slider.values.every((item) => typeof item === "number" && Number.isFinite(item))
    ) return failedPythonResult("Python worker returned an invalid result.")
  }

  return {
    ok: true,
    frames,
    slider: slider ?? null,
    error: null
  }
}

function ensureWorker(workerUrl: string): Worker {
  if (workerInstance) return workerInstance
  const worker = new Worker(workerUrl, { type: "module" })
  worker.addEventListener("message", (event: MessageEvent<{ id?: number; result?: PythonExecutionResult }>) => {
    const id = event.data?.id
    if (typeof id !== "number") return
    const pending = workerPending.get(id)
    if (!pending) return
    workerPending.delete(id)
    clearTimeout(pending.timer)
    pending.resolve(normalizePythonResult(event.data?.result))
  })
  worker.addEventListener("error", (event: ErrorEvent) => {
    const message = event.message || "Python worker crashed."
    for (const [, pending] of workerPending) {
      clearTimeout(pending.timer)
      pending.resolve({
        ok: false,
        frames: [],
        slider: null,
        error: message
      })
    }
    workerPending.clear()
    try {
      worker.terminate()
    } catch {
      // Ignore cleanup errors.
    }
    if (workerInstance === worker) workerInstance = null
  })
  workerInstance = worker
  return worker
}

function htmlAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}

function pythonSandboxSrcdoc(sandboxUrl: string, workerUrl: string, runtimeBaseUrl: string): string | null {
  if (typeof document === "undefined") return null
  const nonce = document.querySelector<HTMLMetaElement>('meta[name="csp-nonce"]')?.content
  if (!nonce) return null
  try {
    const appOrigin = new URL(document.baseURI).origin
    if (!["http:", "https:"].includes(new URL(appOrigin).protocol)) return null
    const moduleUrl = new URL(sandboxUrl)
    const workerPath = new URL(workerUrl).pathname
    moduleUrl.searchParams.set("worker", workerUrl)
    moduleUrl.searchParams.set("runtime", runtimeBaseUrl)
    const policy = [
      "default-src 'none'",
      `script-src 'nonce-${nonce}' 'wasm-unsafe-eval' ${appOrigin}${moduleUrl.pathname} ${appOrigin}/python-runtime/`,
      "worker-src data:",
      `connect-src ${appOrigin}${workerPath} ${appOrigin}/python-runtime/`,
      "img-src blob:",
      "style-src 'none'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'"
    ].join("; ")
    return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${htmlAttribute(policy)}"></head><body><script type="module" nonce="${htmlAttribute(nonce)}" src="${htmlAttribute(moduleUrl.href)}"></script></body></html>`
  } catch {
    return null
  }
}

function destroyPythonSandbox(reason = "Python worker isolation was reset."): void {
  pythonSandboxFailureReason = reason
  if (pythonSandboxInitTimer) clearTimeout(pythonSandboxInitTimer)
  pythonSandboxInitTimer = null
  if (pythonSandboxMessageHandler && typeof window !== "undefined") {
    window.removeEventListener("message", pythonSandboxMessageHandler)
  }
  pythonSandboxMessageHandler = null
  pythonSandboxFrame?.remove()
  pythonSandboxFrame = null
  pythonSandboxReady = false
  pythonSandboxReadyResolver?.(false)
  pythonSandboxReadyResolver = null
  pythonSandboxReadyPromise = null
  pythonSandboxLifecycleController?.abort()
  pythonSandboxLifecycleController = null
  for (const [, pending] of pythonSandboxPending) {
    clearTimeout(pending.timer)
    pending.resolve(failedPythonResult(reason))
  }
  pythonSandboxPending.clear()
}

function ensurePythonSandbox(sandboxUrl: string, workerUrl: string, runtimeBaseUrl: string): Promise<boolean> {
  if (pythonSandboxReady && pythonSandboxFrame) return Promise.resolve(true)
  if (pythonSandboxReadyPromise) return pythonSandboxReadyPromise
  const doc = typeof document === "undefined" ? null : document
  if (!doc?.body) return Promise.resolve(false)
  pythonSandboxFailureReason = null
  const srcdoc = pythonSandboxSrcdoc(sandboxUrl, workerUrl, runtimeBaseUrl)
  if (!srcdoc) return Promise.resolve(false)

  const frame = doc.createElement("iframe")
  frame.setAttribute("sandbox", "allow-scripts")
  frame.setAttribute("aria-hidden", "true")
  frame.setAttribute("title", "Isolated Python runtime")
  frame.tabIndex = -1
  frame.hidden = true
  frame.srcdoc = srcdoc
  pythonSandboxFrame = frame

  let resolveReady: ((ready: boolean) => void) | null = null
  const readyPromise = new Promise<boolean>((resolve) => { resolveReady = resolve })
  pythonSandboxReadyPromise = readyPromise
  pythonSandboxReadyResolver = resolveReady

  const onMessage = (event: MessageEvent<unknown>): void => {
    if (event.source !== frame.contentWindow || event.origin !== "null" || !event.data || typeof event.data !== "object") return
    const message = event.data as { type?: string; id?: number; result?: unknown; error?: string }
    if (message.type === "ready") {
      if (pythonSandboxInitTimer) clearTimeout(pythonSandboxInitTimer)
      pythonSandboxInitTimer = null
      pythonSandboxReady = true
      pythonSandboxReadyResolver?.(true)
      pythonSandboxReadyResolver = null
      return
    }
    if (message.type === "error") {
      destroyPythonSandbox(message.error || "Python worker isolation is unavailable.")
      return
    }
    if (message.type !== "result" || typeof message.id !== "number") return
    const pending = pythonSandboxPending.get(message.id)
    if (!pending) return
    pythonSandboxPending.delete(message.id)
    clearTimeout(pending.timer)
    pending.resolve(normalizePythonResult(message.result))
  }
  pythonSandboxMessageHandler = onMessage
  window.addEventListener("message", onMessage)
  pythonSandboxLifecycleController = new AbortController()
  doc.addEventListener("turbo:before-cache", () => destroyPythonSandbox("Python worker was closed when the page changed."), {
    signal: pythonSandboxLifecycleController.signal
  })
  pythonSandboxInitTimer = setTimeout(() => {
    destroyPythonSandbox("Python worker isolation could not be started.")
  }, 3_000)
  doc.body.appendChild(frame)
  return readyPromise
}

async function executeInPythonSandbox(
  code: string,
  theme: PythonThemeConfig,
  sandboxUrl: string,
  workerUrl: string,
  runtimeBaseUrl: string
): Promise<PythonExecutionResult> {
  const ready = await ensurePythonSandbox(sandboxUrl, workerUrl, runtimeBaseUrl)
  if (!ready || !pythonSandboxFrame?.contentWindow) {
    return failedPythonResult(pythonSandboxFailureReason || "Python worker isolation is unavailable.")
  }

  workerRequestId += 1
  const id = workerRequestId
  workerMessageCount += 1
  return new Promise<PythonExecutionResult>((resolve) => {
    const timeoutMsg = timeoutErrorMessage(executionTimeoutMs)
    const timer = setTimeout(() => {
      pythonSandboxPending.delete(id)
      destroyPythonSandbox(timeoutMsg)
      resolve(failedPythonResult(timeoutMsg))
    }, executionTimeoutMs)
    pythonSandboxPending.set(id, { resolve, timer })
    try {
      pythonSandboxFrame?.contentWindow?.postMessage({
        type: "run",
        id,
        code,
        theme,
        runtimeBaseUrl
      }, "*")
    } catch (error) {
      pythonSandboxPending.delete(id)
      clearTimeout(timer)
      resolve(failedPythonResult(error instanceof Error ? error.message : "Python worker isolation failed."))
    }
  })
}

function executeInPythonWorker(
  code: string,
  theme: PythonThemeConfig,
  workerUrl: string,
  runtimeBaseUrl: string
): Promise<PythonExecutionResult> {
  if (typeof Worker !== "function") return Promise.resolve(failedPythonResult("Python worker isolation is unavailable."))
  let worker: Worker
  try {
    worker = ensureWorker(workerUrl)
  } catch {
    return Promise.resolve(failedPythonResult("Python worker isolation could not be started."))
  }

  workerRequestId += 1
  const id = workerRequestId
  workerMessageCount += 1
  return new Promise<PythonExecutionResult>((resolve) => {
    const timeoutMsg = timeoutErrorMessage(executionTimeoutMs)
    const timer = setTimeout(() => {
      workerPending.delete(id)
      terminatePythonWorker(timeoutMsg)
      resolve(failedPythonResult(timeoutMsg))
    }, executionTimeoutMs)
    workerPending.set(id, { resolve, timer })
    try {
      worker.postMessage({ id, type: "run", code, theme, runtimeBaseUrl })
    } catch (error) {
      workerPending.delete(id)
      clearTimeout(timer)
      resolve(failedPythonResult(error instanceof Error ? error.message : "Python worker isolation failed."))
    }
  })
}

async function executeWithTimeout(code: string, theme: PythonThemeConfig): Promise<PythonExecutionResult> {
  const activeExecutor = customExecutor
  const rawRuntimeBaseUrl = pythonRuntimeBaseUrl()

  if (activeExecutor) {
    workerMessageCount += 1
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | null = null
    const timeoutPromise = new Promise<PythonExecutionResult>((resolve) => {
      const timeoutMsg = timeoutErrorMessage(executionTimeoutMs)
      timer = setTimeout(() => {
        controller.abort()
        resolve(failedPythonResult(timeoutMsg))
      }, executionTimeoutMs)
    })
    try {
      const execPromise = Promise.resolve(
        activeExecutor(code, theme, { signal: controller.signal, runtimeBaseUrl: rawRuntimeBaseUrl })
      ).then(normalizePythonResult).catch((error: unknown) => failedPythonResult(error instanceof Error ? error.message : String(error)))
      return await Promise.race([execPromise, timeoutPromise])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  const requiresSandbox = requiresOpaqueOriginPythonSandbox()
  const runtimeBaseUrl = trustedRuntimeBaseUrl(rawRuntimeBaseUrl, requiresSandbox)
  if (!runtimeBaseUrl) return failedPythonResult("Python runtime URL is not allowed.")
  const workerUrl = pythonWorkerUrl()
  if (!workerUrl) return failedPythonResult("Python worker URL is not allowed.")
  if (requiresSandbox) {
    const sandboxUrl = pythonSandboxModuleUrl()
    if (!sandboxUrl) return failedPythonResult("Python worker isolation is unavailable.")
    return executeInPythonSandbox(code, theme, sandboxUrl, workerUrl, runtimeBaseUrl)
  }
  return executeInPythonWorker(code, theme, workerUrl, runtimeBaseUrl)
}

export async function runPythonCode(
  code: string,
  element: Element | Document | null | undefined,
  options: { force?: boolean } = {}
): Promise<PythonExecutionResult> {
  const normalizedCode = normalizePythonCode(code)
  if (normalizedCode.length > MAX_PYTHON_CODE_CHARS) {
    return failedPythonResult("Python code exceeds the 1 MB execution limit.")
  }
  const theme = pythonThemeConfig(element)
  const key = await cacheKeyFor(normalizedCode, theme)
  if (key === null) return executeWithTimeout(normalizedCode, theme)
  if (options.force) {
    deleteExecutionCacheEntry(key)
  }
  const cached = executionCache.get(key)
  if (cached) {
    executionCache.delete(key)
    executionCache.set(key, cached)
    return cached.promise
  }

  let pending: Promise<PythonExecutionResult>
  pending = executeWithTimeout(normalizedCode, theme).then((result) => {
    const entry = executionCache.get(key)
    if (entry?.promise === pending) {
      const bytes = executionResultCacheSize(result)
      if ((!result.ok && result.error?.includes("timed out")) || bytes > MAX_EXECUTION_CACHE_ENTRY_BYTES) {
        deleteExecutionCacheEntry(key)
      } else {
        entry.bytes = bytes
        executionCacheBytes += bytes
        evictExecutionCache()
      }
    }
    return result
  }, (error: unknown) => {
    if (executionCache.get(key)?.promise === pending) deleteExecutionCacheEntry(key)
    throw error
  })
  const entry: ExecutionCacheEntry = { promise: pending, bytes: 0, keyBytes: key.length * 2 + 96 }
  executionCache.set(key, entry)
  executionCacheBytes += entry.keyBytes
  evictExecutionCache()
  return pending
}

function deleteExecutionCacheEntry(key: string): void {
  const entry = executionCache.get(key)
  if (!entry) return
  executionCacheBytes -= entry.bytes + entry.keyBytes
  executionCache.delete(key)
}

function evictExecutionCache(): void {
  while (executionCache.size > MAX_EXECUTION_CACHE_ENTRIES || executionCacheBytes > MAX_EXECUTION_CACHE_BYTES) {
    const oldest = executionCache.keys().next().value as string | undefined
    if (oldest === undefined) break
    deleteExecutionCacheEntry(oldest)
  }
}

function executionResultCacheSize(result: PythonExecutionResult): number {
  let bytes = 256
  const add = (value: string | null | undefined): void => { bytes += (value?.length ?? 0) * 2 }
  add(result.error)
  for (const frame of result.frames) {
    bytes += 128
    add(frame.stdout)
    add(frame.dataframeHtml)
    for (const svg of frame.figuresSvg) add(svg)
  }
  if (result.slider) {
    bytes += result.slider.values.length * 8
    add(result.slider.label)
  }
  return bytes
}

export function sanitizePythonTable(tableMarkup: string, doc: Document): DocumentFragment {
  const template = doc.createElement("template")
  template.innerHTML = typeof tableMarkup === "string" ? tableMarkup : ""
  const elements: Element[] = [...template.content.querySelectorAll("*")]

  for (const el of elements) {
    const tag = el.tagName.toUpperCase()
    if (!ALLOWED_TABLE_TAGS.has(tag)) {
      el.remove()
      continue
    }
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase()
      const value = attr.value.trim()
      if (name === "class" || name === "colspan" || name === "rowspan" || name === "scope" || name === "aria-label") {
        continue
      }
      if (name === "style" && ["TR", "TH", "TD"].includes(tag) && /^text-align\s*:\s*(?:left|center|right)\s*;?$/i.test(value)) {
        continue
      }
      el.removeAttribute(attr.name)
    }
  }
  return template.content
}

function stopInteractiveEventPropagation(element: HTMLElement): void {
  const events = ["pointerdown", "mousedown", "touchstart", "click", "dblclick", "keydown"]
  for (const eventName of events) {
    element.addEventListener(eventName, (event) => {
      event.stopPropagation()
    })
  }
}

function buildFrameElement(frame: PythonRenderFrame, index: number, active: boolean, doc: Document): HTMLElement {
  const frameEl = doc.createElement("div")
  frameEl.className = "elef-python-frame"
  frameEl.dataset.frameIndex = String(index)
  if (frame.value !== null && frame.value !== undefined) {
    frameEl.dataset.sliderValue = String(frame.value)
  }
  frameEl.hidden = !active

  if (frame.figuresSvg && frame.figuresSvg.length > 0) {
    const figuresWrap = doc.createElement("div")
    figuresWrap.className = "elef-python-figures"
    for (const svgMarkup of frame.figuresSvg) {
      const svgUrl = URL.createObjectURL(new Blob([svgMarkup], { type: "image/svg+xml" }))
      const image = doc.createElement("img")
      image.className = "elef-python-svg"
      image.alt = `Python figure ${index + 1}`
      image.decoding = "async"
      image.referrerPolicy = "no-referrer"
      image.src = svgUrl
      figuresWrap.appendChild(image)
    }
    if (figuresWrap.childNodes.length > 0) {
      frameEl.appendChild(figuresWrap)
    }
  }

  if (frame.dataframeHtml) {
    const tableWrap = doc.createElement("div")
    tableWrap.className = "elef-python-dataframe-wrap"
    tableWrap.appendChild(sanitizePythonTable(frame.dataframeHtml, doc))
    frameEl.appendChild(tableWrap)
  }

  if (frame.stdout && frame.stdout.trim().length > 0) {
    const stdoutEl = doc.createElement("pre")
    stdoutEl.className = "elef-python-stdout"
    stdoutEl.textContent = frame.stdout.replace(/\n$/, "")
    frameEl.appendChild(stdoutEl)
  }

  return frameEl
}

export function mountPythonExecutionResult(container: HTMLElement, result: PythonExecutionResult): void {
  const doc = container.ownerDocument || document
  const outputTarget = container.querySelector<HTMLElement>(".elef-python-output") ?? container
  for (const image of outputTarget.querySelectorAll<HTMLImageElement>('img.elef-python-svg[src^="blob:"]')) {
    URL.revokeObjectURL(image.src)
  }
  outputTarget.replaceChildren()
  container.classList.remove(PYTHON_ERROR_CLASS)
  outputTarget.classList.remove(PYTHON_ERROR_CLASS)

  if (!result.ok) {
    container.classList.add(PYTHON_ERROR_CLASS)
    outputTarget.classList.add(PYTHON_ERROR_CLASS)
    const errorPre = doc.createElement("pre")
    errorPre.className = "elef-python-traceback"
    errorPre.setAttribute("role", "alert")
    errorPre.textContent = result.error || "Python execution failed."
    outputTarget.appendChild(errorPre)
    return
  }

  const slider = result.slider
  const frames = result.frames || []
  let activeIndex = 0
  if (slider && frames.length > 0) {
    const foundIdx = frames.findIndex((f) => f.value === slider.defaultValue)
    if (foundIdx >= 0) activeIndex = foundIdx
  }

  const frameElements = frames.map((frame, idx) =>
    buildFrameElement(frame, idx, idx === activeIndex, doc)
  )

  if (slider && frames.length > 0) {
    const controls = doc.createElement("div")
    controls.className = "elef-python-controls"
    stopInteractiveEventPropagation(controls)

    const label = doc.createElement("label")
    label.className = "elef-python-slider-label"

    const titleSpan = doc.createElement("span")
    titleSpan.className = "elef-python-slider-title"
    titleSpan.textContent = slider.label

    const input = doc.createElement("input")
    input.type = "range"
    input.className = "elef-python-slider"
    input.min = String(slider.min)
    input.max = String(slider.max)
    input.step = String(slider.step)
    input.value = String(slider.defaultValue)
    input.setAttribute("aria-label", slider.label)

    const valueOutput = doc.createElement("output")
    valueOutput.className = "elef-python-slider-value"
    valueOutput.textContent = String(slider.defaultValue)

    const syncFrame = (): void => {
      const numeric = Number(input.value)
      let bestIndex = 0
      let bestDiff = Infinity
      slider.values.forEach((candidate, idx) => {
        const diff = Math.abs(candidate - numeric)
        if (diff < bestDiff) {
          bestDiff = diff
          bestIndex = idx
        }
      })
      const chosenValue = slider.values[bestIndex] ?? numeric
      valueOutput.textContent = String(chosenValue)
      frameElements.forEach((el, idx) => {
        el.hidden = idx !== bestIndex
      })
    }

    input.addEventListener("input", (event) => {
      event.stopPropagation()
      syncFrame()
    })
    input.addEventListener("change", (event) => {
      event.stopPropagation()
      syncFrame()
    })

    label.append(titleSpan, input, valueOutput)
    controls.appendChild(label)
    outputTarget.appendChild(controls)
  }

  const framesContainer = doc.createElement("div")
  framesContainer.className = "elef-python-frames"
  for (const frameEl of frameElements) {
    framesContainer.appendChild(frameEl)
  }
  outputTarget.appendChild(framesContainer)
}

export function mountPythonRunButton(container: HTMLElement, code: string): HTMLButtonElement {
  const doc = container.ownerDocument || document
  const existing = container.querySelector<HTMLButtonElement>("button.elef-python-viewer-run-button")
  if (existing) return existing

  const outputTarget = container.querySelector<HTMLElement>(".elef-python-output")
  const toolbar = doc.createElement("div")
  toolbar.className = "elef-python-editor-toolbar elef-python-viewer-toolbar"
  const button = doc.createElement("button")
  button.type = "button"
  button.className = "elef-python-run-button elef-python-viewer-run-button"
  button.textContent = "Run Python"
  button.setAttribute("aria-label", "Run this Python block")
  button.title = "Run Python code in an isolated worker"
  button.addEventListener("mousedown", (event) => {
    event.preventDefault()
    event.stopPropagation()
  })
  const hint = doc.createElement("span")
  hint.className = "elef-python-run-hint"
  hint.textContent = "Run imported code only if you trust its source."
  stopInteractiveEventPropagation(toolbar)
  button.addEventListener("click", async (event) => {
    event.preventDefault()
    event.stopPropagation()
    button.disabled = true
    button.textContent = "Running…"
    container.dataset.processed = "loading"
    const result = await runPythonCode(code, container, { force: true })
    if (container.isConnected || !container.ownerDocument?.defaultView) {
      mountPythonExecutionResult(container, result)
    }
    container.dataset.processed = "true"
    button.disabled = false
    button.textContent = result.ok ? "Run again" : "Try again"
  })
  toolbar.append(button, hint)
  container.insertBefore(toolbar, outputTarget ?? null)
  return button
}

export async function renderPythonBlock(
  container: HTMLElement,
  options: { force?: boolean; sourceOverride?: string } = {}
): Promise<void> {
  const sourceEl = container.querySelector<HTMLElement>(".elef-python-source")
  const code = options.sourceOverride ?? sourceEl?.textContent ?? ""
  mountPythonRunButton(container, code)
  container.dataset.processed = "true"
}

export async function renderPythonBlocks(root: Document | Element): Promise<boolean> {
  const containers = pythonContainers(root)
  if (!containers.length) return false
  await Promise.all(containers.map((container) => renderPythonBlock(container)))
  return true
}
