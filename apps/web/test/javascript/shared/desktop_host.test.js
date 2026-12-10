import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { parseHTML } from "linkedom"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..")
const read = relative => readFile(path.join(root, relative), "utf8")
const [hostTemplate, shellStyles, applicationStylesheetIndex, application, bootstrap, editorRuntime, build, editorView, clientLibrary, fileLibraryTransport, authoringRegistryLoader, tauriAdapters] = await Promise.all([
  read("apps/web/app/views/desktop_host.html"),
  read("apps/web/app/assets/stylesheets/file_library_host.css"),
  read("apps/web/app/assets/stylesheets/application.css"),
  read("apps/desktop/frontend/src/file-library/application.ts"),
  read("apps/desktop/frontend/src/main.js"),
  read("packages/editor-runtime/src/lib/editor_runtime.ts"),
  read("apps/desktop/frontend/build.mjs"),
  read("packages/editor-runtime/src/lib/editor_view.ts"),
  read("packages/client/src/features/library/LibraryApp.tsx"),
  read("apps/desktop/frontend/src/file-library-transport.js"),
  read("apps/desktop/frontend/src/authoring-registry-loader.js"),
  read("apps/desktop/frontend/src/tauri-adapters.js")
])
const fileLibraryTransportBase = await read("apps/desktop/frontend/src/file-library-transport-base.js")
const stableFileLibraryTransport = await read("apps/desktop/frontend/src/file-library-transport-stable.js")
const devGraphRuntime = await read("apps/desktop/frontend/src/document-graph-runtime-dev.js")
const desktopProfile = await read("apps/desktop/frontend/src/desktop-profile.js")
const applicationPartialPaths = [...applicationStylesheetIndex.matchAll(/@import url\("\.\/([^\"]+)"\) layer\([^\)]+\);/g)]
const applicationStyles = (await Promise.all(applicationPartialPaths.map(([, path]) => read(`apps/web/app/assets/stylesheets/${path}`)))).join("\n")
const clientAuthoringDialog = await read("packages/client/src/features/settings/AuthoringDialog.tsx")
const page = hostTemplate
const importmap = await read("apps/web/config/importmap.rb")
const rootPackage = JSON.parse(await read("package.json"))
const appearanceController = await read("packages/editor-runtime/src/controllers/appearance_controller.ts")
const autosaveController = await read("apps/web/app/javascript/controllers/autosave_controller.js")
const workSession = await read("packages/client/src/session/work_session.ts")
const quietSavePolicy = await read("apps/desktop/frontend/src/quiet-save-policy.js")
const { document } = parseHTML(page)
// The empty-library call to action is client-owned now; the host template
// carries no empty-action slot. Assert the shared button classes in the
// client source that renders them.
const emptyAction = clientLibrary.match(/id="empty-library"([\s\S]*?)<\/div>\s*<p id="library-no-results"/)?.[0] || ""

test("the desktop packages Rails-owned host markup and styles", () => {
  assert.deepEqual(
    Array.from(document.querySelectorAll("link[rel=stylesheet]"), link => link.getAttribute("href")),
    ["./assets/file_library_host.css", "./assets/tailwind.css", "./assets/katex.min.css", "./assets/app.css"]
  )
  assert.match(document.querySelector(".desktop-app-header").className, /border-b/)
  assert.match(document.querySelector(".brand").className, /no-underline/)
  assert.match(shellStyles, /\.desktop-app-header \.app-header-inner\s*\{/)
  assert.match(shellStyles, /\.file-library-editor-form\s*\{/)
  assert.match(shellStyles, /\.desktop-app-shell\s*\{[^}]*max-width: 1440px/)
  const resetLayer = shellStyles.match(/@layer\s+elef-desktop-reset\s*\{([\s\S]*?)\n\}/)?.[1] || ""
  assert.match(
    resetLayer,
    /\.desktop-app-shell\s*\{[^}]*max-width:\s*1440px/,
    "desktop shell max-width must stay inside @layer elef-desktop-reset so shared full-bleed rules in @layer elef-components override it when zoomed out"
  )
  assert.doesNotMatch(shellStyles, /^h1\s*\{/m)
  assert.match(bootstrap, /app\/assets\/stylesheets\/application\.css/)
  assert.doesNotMatch(editorRuntime, /vim_settings_controller/)
  assert.match(page, /id="settings-page-mount"/)
  assert.match(build, /app\/views\/desktop_host\.html/)
  assert.match(build, /authoring-settings-mount/)
  assert.doesNotMatch(build, /elef:shared-authoring-settings/)
  assert.doesNotMatch(build, /_authoring_settings_dialog\.html\.erb/)
  assert.match(clientAuthoringDialog, /id="authoring-settings-dialog"/)
  assert.match(page, /id="authoring-dialog"/)
  assert.match(page, /id="authoring-settings-mount"/)
  assert.match(page, /id="settings-page-mount"/)
  assert.doesNotMatch(page, /id="vim-settings-mount"/)
  assert.doesNotMatch(page, /id="library-theme"/)
  assert.doesNotMatch(page, /id="settings-form"/)
  assert.doesNotMatch(page, /data-controller="vim-settings"/)
  assert.match(applicationStyles, /\.authoring-settings-dialog\s*\{/)
  assert.doesNotMatch(shellStyles, /\.authoring-settings-dialog\s*\{/)
  assert.match(build, /app\/assets\/stylesheets\/file_library_host\.css/)
  assert.equal(document.querySelector("#library-view-mount").classList.contains("elef-app"), false)
  const sharedRules = new Map([
    [".library-card", ".library-shared-view .library-card"],
    [".library-list", ".library-list"],
    [".library-tab", ".library-tab"],
    [".search-box", ".library-shared-view .search-box"],
    [".library-card-preview", ".library-shared-view .library-card-preview"],
    [".work-action", ".library-shared-view .work-action"],
    [".work-warning", ".library-shared-view .work-warning"],
    [".notice", ".library-shared-view .notice"],
    [".library-no-results", ".library-no-results"]
  ])
  for (const [hostSelector, sharedSelector] of sharedRules) {
    assert.ok(applicationStyles.includes(sharedSelector), `${hostSelector} styles must be shared by Rails and desktop`)
    assert.equal(shellStyles.includes(hostSelector), false, `${hostSelector} styles must not live in the desktop host stylesheet`)
  }
  assert.match(applicationStyles, /\.library-shared-view \.search-box\s*\{[^}]*var\(--panel, var\(--oradia-slate-900\)\)/)
  assert.match(applicationStyles, /\.library-shared-view \.library-card\s*\{[^}]*background: var\(--panel,/)
  assert.match(applicationStyles, /\.library-shared-view \.library-card:hover\s*\{[^}]*border-color: color-mix/)
  assert.doesNotMatch(applicationStyles, /\.library-shared-view \.library-card:hover\s*\{[^}]*!important/)
  assert.match(applicationStyles, /\.library-shared-view h1,\s*\.library-shared-view h2,\s*\.library-shared-view h3\s*\{[^}]*font-family: var\(--oradia-serif\)/)
  assert.match(applicationStyles, /\.library-shared-view \.button:not\(\.primary\)\s*\{[^}]*var\(--sidebar, var\(--oradia-slate-800\)\)/)
  assert.match(emptyAction, /class(Name)?="button primary inline-flex[^\"]+"/)
  assert.match(applicationStyles, /\.library-shared-view \.button\.primary\s*\{/)
})

test("desktop uses the Rails app shell and shared editor width instead of a second visual layout", () => {
  assert.equal(document.body.classList.contains("elef-app"), true)
  assert.ok(document.querySelector("header.app-header.desktop-app-header"))
  assert.ok(document.querySelector("main.app-shell.desktop-app-shell"))
  assert.equal(document.querySelector(".sidebar, .topbar, .work-detail-card"), null)
  assert.ok(document.querySelector("#work-view form.file-library-editor-form"))
  assert.match(shellStyles, /--canvas: var\(--oradia-slate-950\)/)
  assert.match(shellStyles, /:root\[data-theme="light"\][^{]*\{[^}]*--oradia-slate-950: #f5f4f0/)
  assert.match(shellStyles, /@media \(prefers-color-scheme: light\)[\s\S]*:root\[data-theme="system"\]/)
  assert.match(shellStyles, /body\[data-desktop-view="editor"\] \.desktop-library-location,[\s\S]*?\.desktop-header-actions \{ display: none; \}/)
  assert.doesNotMatch(shellStyles, /\.library-shared-view|\.library-card\s*\{/)
})

test("the native entry point only wires Tauri APIs into the shared application", () => {
  assert.match(bootstrap, /startFileLibraryApplication\(/)
  assert.match(tauriAdapters, /createTauriCommandClient\(invoke\)/)
  assert.match(tauriAdapters, /createFileLibraryTransport\(\{ invoke: command \}\)/)
  assert.doesNotMatch(bootstrap, /document\.querySelector|innerHTML|\.textContent|\.classList/)
  assert.doesNotMatch(bootstrap, /desktop-shell\.css|desktop-rendered-content\.css/)
  assert.match(bootstrap, /createDesktopTauriAdapters\(invoke\)/)
  assert.match(application, /fileLibrary\.listWorkFolders\(\)/)
  assert.doesNotMatch(application, /\binvoke\s*\(/)
  assert.doesNotMatch(application, /["'](?:get_library_status|list_work_folders|create_work_folder|save_source|install_update)["']/)
  assert.match(fileLibraryTransportBase, /listWorkFolders: \(\) => invoke\("list_work_folders"\)/)
  assert.match(fileLibraryTransport, /\.\.\.createBaseFileLibraryTransport\(\{ invoke \}\)/)
  assert.match(fileLibraryTransport, /readDocumentGraph: \(\) => invoke\("document_graph"\)/)
  assert.match(stableFileLibraryTransport, /createBaseFileLibraryTransport\(\{ invoke \}\)/)
  assert.doesNotMatch(stableFileLibraryTransport, /document_graph/)
  assert.doesNotMatch(authoringRegistryLoader, /^await\b/m)
  assert.doesNotMatch(authoringRegistryLoader, /get_library_status/)
  assert.match(application, /if \(status\) await loadDesktopAuthoringRegistry\(\)/)
})

test("desktop media URLs and fetch injection stay in native transport", async () => {
  const mediaTransport = await read("apps/desktop/frontend/src/media-transport.js")
  assert.doesNotMatch(application, /elef(?:-preview|-upload|asset):\/\//)
  assert.doesNotMatch(application, /globalThis\.fetch\s*=/)
  assert.doesNotMatch(application, /__elefPreviewTrace/)
  assert.equal(document.querySelector("#desktop-editor-form").dataset.previewUrlValue, "")
  assert.match(mediaTransport, /export function mediaUrlsForWorkFolder\(/)
  assert.match(bootstrap, /const fetchImpl = createPreviewFetch/)
  assert.match(bootstrap, /return \{ fetchImpl, readTrace: \(\) => previewTrace\.slice\(\) \}/)
  assert.doesNotMatch(bootstrap, /globalThis\.fetch\s*=/)
  assert.match(bootstrap, /mediaUrlsForWorkFolder,/)
})

test("Rails and desktop consume the same client-owned save state machine", () => {
  assert.match(autosaveController, /import \{ createWorkSession \} from "@elef\/client"/)
  assert.match(autosaveController, /createSession\(\)/)
  assert.doesNotMatch(autosaveController, /createSaveFlow/)
  assert.match(application, /import \{[^}]*createWorkSession[^}]*createTitleSaveFlow[^}]*\} from "@elef\/client"/)
  assert.match(workSession, /import \{[^}]*createSaveFlow[^}]*\} from "\.\/save_flow\.js"/)
  assert.match(autosaveController, /import \{ presentConflictDialog \} from "@elef\/editor-runtime"/)
  assert.match(application, /import \{[^}]*presentConflictDialog[^}]*\} from "@elef\/editor-runtime"/)
  assert.doesNotMatch(bootstrap, /createSaveFlow|conflict-dialog|autosave#schedule/)
  assert.match(bootstrap, /quietSavePolicy: createQuietSavePolicy\(\)/)
  assert.match(application, /quietSavePolicy\.saveDelay/)
  assert.match(application, /quietSavePolicy\.externalPollMs/)
  assert.match(application, /quietSavePolicy\.snapshotIntervalMs/)
  assert.match(quietSavePolicy, /saveDelay: 2000/)
  assert.match(quietSavePolicy, /QUIET_SAVE_SNAPSHOT_INTERVAL_MS = 5 \* 60 \* 1000/)
})

test("Rails and desktop share one sanitized preview insertion path", () => {
  assert.match(editorView, /import \{ sanitizePreview as installSanitizedPreview \} from "@elef\/client\/sanitize"/)
  assert.match(importmap, /pin "@elef\/client\/sanitize", to: "sanitize\.js"/)
  assert.doesNotMatch(importmap, /preview-sanitizer/)
  assert.equal((rootPackage.imports || {})["#elef/preview-sanitizer"], undefined)
  assert.doesNotMatch(build, /preview-sanitizer/)
  assert.match(build, /@elef\//)
  assert.match(editorView, /installSanitizedPreview\(container, html, \{ mediaBaseUrl \}\)/)
  const previewInstaller = editorView.match(/export function installPreviewHtml\([\s\S]*?\n\}/)?.[0] || ""
  assert.doesNotMatch(previewInstaller, /elefInstallDesktopPreview|innerHTML/)
  assert.doesNotMatch(editorView, /elefInstallDesktopPreview/)
  assert.doesNotMatch(application, /elefInstallDesktopPreview/)
})

test("the shared application references elements present in its host template", () => {
  const ids = new Set([...application.matchAll(/document\.querySelector\(["']#([\w-]+)/g)].map(match => match[1]))
  const dynamicallyRendered = new Set([
    "desktop-editor-field", "desktop-editor-title", "work-source", "visual-mode", "desktop-preview", "library-count",
    "save-state", "retry-save",
    "library-description", "library-search", "show-work-list", "show-documents", "show-presentations",
    "notice", "document-graph-view", "work-list", "library-load-more", "empty-library", "library-no-results"
  ])
  const missing = [...ids].filter(id => !document.getElementById(id) && !dynamicallyRendered.has(id))
  assert.deepEqual(missing, [])
})

test("the desktop host defaults to Rails' Source mode and gates Visual mode until preview renders", async () => {
  const sourceForm = document.querySelector("#desktop-editor-form")
  assert.equal(sourceForm.dataset.editorMode, "source")
  assert.equal(sourceForm.dataset.controller, undefined)
  assert.ok(document.querySelector("#desktop-editor-mount"))
  assert.match(application, /renderEditorView\(document\.querySelector\("#desktop-editor-mount"\)/)
  assert.match(application, /mode: "source",/)
  assert.match(desktopProfile, /visualEditing: devEnabled/)
  assert.match(desktopProfile, /desktopProfile !== "stable"/)
  assert.match(application, /sourceName: "presentation\[source\]"/)
  assert.match(application, /document\.body\.dataset\.desktopView = "editor"/)
  assert.match(application, /document\.body\.dataset\.desktopView = "library"/)
  assert.match(application, /editor\.loadDocument\(work\.source\)[\s\S]*?editor\.setEditingMode\("source", \{ restoreCaret: false \}\)/)
  const editorController = await read("packages/client/src/features/editor/engine.ts")
  assert.match(editorController, /this\.form\?\.dispatchEvent\(new CustomEvent\("elef:editor-mode-change"/)
  assert.match(application, /theme: "dark"/)
  assert.match(application, /void openWork\(target\.workId\)/)
  assert.match(application, /presentWork: work => \{[\s\S]*?startPresentation\(\)/)
  assert.match(application, /configureEditorKind\(elements\.editorField\.closest\("\.editor-shell"\), isDocument \? "document" : "presentation"/)
  assert.doesNotMatch(application, /elements\.editorInput\.name = isDocument/)
  assert.match(editorView, /export function configureEditorKind\(root:/)
  assert.match(editorView, /visualButton\.disabled = Boolean\(config\.visualDisabled\)/)
})

test("the editor discloses the remaining external-write race", () => {
  assert.match(document.querySelector(".desktop-save-note").textContent, /simultaneous write in the final atomic replacement window can still be overwritten/i)
  assert.match(document.querySelector(".desktop-save-note").textContent, /sync tool/i)
})

test("the host uses no inline event handlers under the strict script policy", () => {
  assert.equal(document.querySelector("[onclick], [onerror], [onload]"), null)
})

test("the editor host uses the shared editor markup rather than a second copy", () => {
  assert.equal(document.querySelector("#desktop-editor-form .editor-toolbar"), null)
  assert.equal(document.querySelector("#desktop-editor-form .slide-overview"), null)
  assert.equal(document.querySelector("#conflict-dialog"), null)
  assert.match(editorView, /<dialog id="conflict-dialog" class="conflict-dialog"/)
  assert.match(applicationStyles, /\.conflict-dialog\s*\{/)
  assert.doesNotMatch(shellStyles, /\.conflict-dialog\s*\{/)
  assert.match(editorView, /appearance-settings/)
  assert.match(editorView, /slide-overview/)
  assert.match(editorView, /input->snippet-palette#input/)
  assert.match(editorView, /input->document-link-palette#input/)
})

test("the file-backed host mounts the shared library view and graph", () => {
  assert.ok(document.querySelector("#library-view-mount"))
  assert.match(application, /libraryHost = createLibraryHost\(status\)/)
  assert.match(application, /shell = await mountElef\(mount, libraryHost, \{/)
  assert.match(application, /onLibraryEvent: handleLibraryEvent/)
  assert.doesNotMatch(application, /renderLibraryView|setLibraryViewTab|renderWorks/)
  assert.match(clientLibrary, /show-work-list/)
  assert.match(clientLibrary, /show-documents/)
  assert.match(clientLibrary, /show-presentations/)
  assert.match(clientLibrary, /data-library-tab=\{name\}/)
  assert.match(clientLibrary, /id="document-graph-view"/)
  assert.match(application, /mount\.querySelector\("#document-graph-view"\)/)
})

test("the file-backed host mounts the shared settings page, never a parallel popup", () => {
  assert.ok(document.querySelector("#settings-dialog #settings-page-mount"))
  assert.match(application, /initialUrl: "\/settings"/)
  assert.match(application, /vimEditorBridge: vimEditorBridge\(\)/)
  assert.match(application, /onSettingsSaved:/)
  assert.match(application, /updater: platform\.updaterSeam/)
  assert.doesNotMatch(application, /mountVimSettings/)
  assert.doesNotMatch(application, /#library-theme/)
  assert.doesNotMatch(application, /#settings-form/)
  assert.doesNotMatch(application, /#vim-settings-mount/)
})

test("both hosts render the graph through the shared client module, never Stimulus", async () => {
  const clientShell = await read("apps/web/app/javascript/controllers/client_shell_controller.js")
  const graphPartial = await read("apps/web/app/views/presentations/_document_graph.html.erb")
  assert.match(application, /documentGraphRuntime\.renderGraphView\(slot, graph\)/)
  assert.match(application, /new documentGraphRuntime\.GraphController\(slot, graph, \{ onOpenWork/)
  assert.match(devGraphRuntime, /import \{ buildDocumentGraph \} from "@elef\/work-model"/)
  assert.match(devGraphRuntime, /import \{ createDocumentGraphCache \} from "@elef\/editor-runtime"/)
  assert.match(devGraphRuntime, /import \{ GraphController, renderGraphView \} from "@elef\/client"/)
  assert.match(application, /createRequestGuard/)
  assert.match(application, /graphRequests\.isCurrent\(request\)/)
  assert.match(application, /graphController\?\.destroy\(\)/)
  assert.doesNotMatch(application, /document-graph-data-value/)
  assert.doesNotMatch(application, /document_graph_controller/)
  assert.match(clientShell, /renderGraphView\(slot, graph\)/)
  assert.match(clientShell, /new GraphController\(slot, graph\)/)
  assert.match(clientShell, /data-graph-data/)
  assert.match(graphPartial, /data-graph-data/)
  assert.doesNotMatch(graphPartial, /data-controller/)
})

test("the shared application registers shared editor controllers synchronously from the bundle; the graph lives in the client", () => {
  assert.match(application, /registerEditorRuntime\(fetchTransport\.fetchImpl\)/)
  assert.doesNotMatch(application, /loadLibraryRuntime\(\)/)
  assert.match(bootstrap, /from "#desktop\/editor-runtime"/)
  assert.match(editorRuntime, /^import editorController from "\.\.\/controllers\/editor_controller\.js"$/m)
  assert.match(editorRuntime, /register\("editor", editorController\)/)
  assert.match(editorRuntime, /export function registerEditorRuntime\(/)
  assert.match(editorRuntime, /configureRuntimeFetch\(application, options\.fetchImpl\)/)
  assert.doesNotMatch(editorRuntime, /export async function registerEditorRuntime/)
  assert.doesNotMatch(editorRuntime, /import\("\.\.\/controllers\//)
  assert.doesNotMatch(editorRuntime, /document_graph_controller/)
  assert.doesNotMatch(editorRuntime, /loadLibraryRuntime/)
  assert.match(build, /splitting:\s*true/)
})

test("Markdown appearance persistence is shared and absent from desktop orchestration", () => {
  assert.match(appearanceController, /withAppearanceValue/)
  assert.doesNotMatch(application, /withAppearanceValue/)
  assert.doesNotMatch(application, /editorForm\.addEventListener\("change"/)
})

test("structural source operations commit through the bound session", async () => {
  const editorController = await read("packages/client/src/features/editor/engine.ts")
  const clientEditor = await read("packages/client/src/features/presentation/editor.ts")
  const visualEditor = await read("packages/editor-runtime/src/controllers/visual_editor_controller.ts")
  const documentEditor = await read("packages/client/src/features/document/document_editor.ts")
  const overview = await read("packages/editor-runtime/src/controllers/slide_overview_controller.ts")
  const overviewFeature = await read("packages/client/src/features/overview/overview.ts")
  // The adapter exposes one session commit entry point with a direct fallback.
  assert.match(editorController, /commitSource\(source:/)
  assert.match(editorController, /this\.session && !this\.session\.disposed/)
  // Whole-buffer structural replacements funnel through it (direct replace
  // survives only as the no-session fallback inside those two call sites,
  // plus the suppress+render typing branch and the display-math positional
  // patch)…
  assert.equal((clientEditor.match(/\.commitSource\(/g) || []).length, 2)
  // A native cross-block selection is one precise ranged edit, rather
  // than a whole-buffer structural replacement. Admit that exact route
  // separately and retain the existing guard on every other direct call.
  const crossBlockPatch = /const safeEdit = preserveProjectionComments\(editor\.value, ranged\)\n      setPendingProjectionCaretRestore\(this, \{ sourceOffset: safeEdit\.from \+ \(safeEdit\.insertedLength \?\? ranged\.insert\.length\), preferredBlockId: null \}\)\n      editor\.replaceRange\(safeEdit\.insert, safeEdit\.from, safeEdit\.to\)/
  assert.equal(clientEditor.match(crossBlockPatch)?.length || 0, 1)
  assert.equal((clientEditor.replace(crossBlockPatch, "").match(/\.replaceRange\(/g) || []).length, 4)
  assert.match(visualEditor, /new DocumentEditor\(/)
  assert.equal((documentEditor.match(/\.commitSource\(/g) || []).length, 3)
  assert.match(overview, /new SlideOverview\(/)
  assert.match(overviewFeature, /editor\.commitSource\(fullSource/)
  // …while keystroke-equivalent ranged inserts stay on the adapter primitives.
  assert.match(documentEditor, /\.replaceRanges\(changes\)/)
  // Hosts bind exactly one live session per open work and detach on close.
  assert.match(application, /attachSession\?\. *\(session\)/)
  assert.match(application, /detachSession\?\. *\(saveFlow\)/)
  assert.match(autosaveController, /attachSessionToEditor\(\)/)
  assert.match(autosaveController, /if \(session\?\.hasPendingEditorEdits\)/)
  assert.match(autosaveController, /session\.waitForPendingEdits\(\)\.then\(disposeSession, disposeSession\)/)
  assert.match(autosaveController, /detachSession\?\. *\(session\)/)
  // The session carries identity so commits can refuse stale sessions.
  assert.match(workSession, /get epoch\(\)/)
  assert.match(workSession, /get disposed\(\)/)
})

test("document reload reapplies editor preferences and readiness follows connection", async () => {
  const controller = await read("packages/client/src/features/editor/engine.ts")
  const load = controller.slice(controller.indexOf("  loadDocument(source:"), controller.indexOf("  setExternalValue(value:"))
  for (const method of ["vimCompartment.reconfigure", "applyLineNumbers", "applyCursorStyle", "refreshFrontmatterRange", "setEditingMode", "syncMetadataToggle"]) {
    assert.ok(load.includes(method), `New documents must reapply ${method}`)
  }
  const ready = controller.indexOf("this.editorReady = true")
  assert.ok(ready > controller.indexOf("this.collapseFrontmatter()"))
  assert.ok(ready < controller.indexOf('new CustomEvent("elef:editor-ready"'))
})

test("Rails and desktop resolve the same Art source semantics", async () => {
  const [documentMap, importmap, workModelManifest] = await Promise.all([
    read("packages/work-model/src/document_map.ts"),
    read("apps/web/config/importmap.rb"),
    read("packages/work-model/package.json")
  ])
  assert.match(documentMap, /from "\.\/art_source\.js"/)
  assert.match(importmap, /pin "@elef\/work-model\/art-source", to: "art-source\.js"/)
  assert.equal(JSON.parse(workModelManifest).exports["./art-source"].default, "./dist/art-source.js")
  assert.ok(build.includes("workspaceMatch"), "desktop build resolves workspace @elef subpaths")
  assert.ok(build.includes("manifest.exports?.[subpath]"), "desktop build follows package export maps")
})

test("openWorkNow restores library visibility if opening a work fails", async () => {
  const openStart = application.indexOf("async function openWorkNow(")
  const openEnd = application.indexOf("async function renameWork(", openStart)
  const openBody = application.slice(openStart, openEnd)
  const catchIndex = openBody.indexOf("} catch (error) {")
  assert.ok(catchIndex > 0)
  const catchBody = openBody.slice(catchIndex)
  assert.match(catchBody, /restoreLibrary\(\)/)
})

test("desktop image paste and file drop reach the shared media controller", async () => {
  const workForm = await read("apps/web/app/views/works/_form.html.erb")
  assert.match(workForm, /paste->media#paste:capture/)
  const desktopForm = document.querySelector("#desktop-editor-form")
  assert.match(desktopForm.getAttribute("data-action"), /paste->media#paste:capture/)
  // Tauri's native drag-drop handler consumes OS file drops into
  // tauri://drag-drop window events, so the DOM drop handlers in the shared
  // editor never see them. The window opts out, restoring the DOM path both
  // hosts share.
  const tauriConfig = JSON.parse(await read("apps/desktop/src-tauri/tauri.conf.json"))
  const mainWindow = tauriConfig.app.windows.find(candidate => candidate.label === "main")
  assert.equal(mainWindow.dragDropEnabled, false)
  // With HTML5 drops enabled, an unhandled file drop would navigate the
  // chromeless webview to a file:// URL; the host guard swallows drops
  // outside the shared editor surfaces instead.
  assert.match(bootstrap, /installDesktopDropGuard\(\)/)
  const dropGuard = await read("apps/desktop/frontend/src/desktop-drop-guard.js")
  assert.match(dropGuard, /\.editor-surface, \.editor-projection/)
})

test("the desktop editor offers a shared present-mode entry for presentation works", () => {
  const start = document.querySelector(".app-toolbar-work-actions #start-presentation")
  assert.ok(start)
  assert.equal(start.hidden, true)
  assert.match(start.className, /button secondary/)
  assert.match(application, /presentationStart: document\.querySelector\("#start-presentation"\)/)
  assert.match(application, /elements\.presentationStart\.addEventListener\("click", \(\) => void startPresentation\(\)\)/)
  assert.match(application, /elements\.presentationStart\.hidden = isDocument/)
  assert.match(application, /elements\.presentationStart\.hidden = !activeWorkFolder/)
})

test("opening a work restores the visual toggle after the awaited refresh", () => {
  assert.match(application, /import \{[^}]*enableVisualModeFromInstalledPreview[^}]*\} from "@elef\/editor-runtime"/)
  const refresh = application.indexOf('measureOpenStage("previewRefresh"')
  const restore = application.indexOf("enableVisualModeFromInstalledPreview(elements.editorForm)")
  assert.ok(refresh > 0 && restore > refresh, "the restore runs after the awaited preview refresh")
  assert.ok(restore < application.indexOf("return true", refresh), "the restore runs before the open resolves")
  assert.match(editorView, /projectionFresh !== true \|\| !projection\?\.childElementCount/, "the restore keeps the fresh-projection guard")
})

test("desktop present mode pins slides to a fixed 16:9 aspect with letterboxing", () => {
  // Fullscreen on a different-sized monitor must not stretch slides: the
  // active frame takes the largest centered 16:9 box and the slide keeps its
  // 1280x720 design canvas under the shared --slide-scale transform.
  const activeFrame = shellStyles.match(/\.presenting-work \.slide-frame\.is-active-presentation-slide\s*\{([^}]*)\}/)?.[1] || ""
  assert.match(activeFrame, /aspect-ratio:\s*16\s*\/\s*9/)
  assert.match(activeFrame, /width:\s*min\(100vw, calc\(100vh \* 16 \/ 9\)\)/)
  assert.match(activeFrame, /height:\s*min\(100vh, calc\(100vw \* 9 \/ 16\)\)/)
  assert.match(activeFrame, /margin:\s*auto/)
  assert.doesNotMatch(activeFrame, /aspect-ratio:\s*auto/)
  const activeSlide = shellStyles.match(/\.presenting-work \.slide-frame\.is-active-presentation-slide > \.slide\s*\{([^}]*)\}/)?.[1] || ""
  assert.doesNotMatch(activeSlide, /transform:\s*none/)
  assert.doesNotMatch(activeSlide, /100v[wh]/)
})
