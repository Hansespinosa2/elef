import { copyFile, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"

const frontendRoot = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(frontendRoot, "../../..")
const e2eBuild = process.env.ELEF_E2E_BUILD === "1"
const profileArgument = process.argv.find(argument => argument.startsWith("--profile="))?.slice("--profile=".length)
const profileIndex = process.argv.indexOf("--profile")
const separatedProfileArgument = profileIndex >= 0 ? process.argv[profileIndex + 1] : null
const profile = process.env.ELEF_DESKTOP_PROFILE || profileArgument || separatedProfileArgument || (e2eBuild ? "dev" : "stable")
if (!["stable", "dev"].includes(profile)) throw new Error(`Unknown desktop profile: ${profile}`)
const outputName = e2eBuild
  ? profile === "stable" ? "dist-e2e-stable" : "dist-e2e"
  : profile === "stable" ? "dist" : "dist-dev"
const output = path.join(frontendRoot, outputName)
const assets = path.join(output, "assets")
const isStableProfile = profile === "stable"
// Profile-selected desktop modules. The Stable variants omit the excluded
// slices (graph transport command, source-only controller registration,
// null graph runtime); Dev keeps the full surface. The updater runtime is
// platform-selected on top: only Stable macOS and the loopback-only macOS
// E2E bundle resolve the updater-capable runtime. Linux (either profile)
// and repository Dev resolve the disabled runtime, so those bundles never
// import the updater plugins; the native capability plus cfg gate denies
// the commands as well (enforcement-by-capability plus cfg).
const desktopProfileModules = {
  "#desktop/file-library-transport": isStableProfile
    ? path.join(frontendRoot, "src/file-library-transport-stable.js")
    : path.join(frontendRoot, "src/file-library-transport.js"),
  "#desktop/editor-runtime": path.join(frontendRoot, `src/editor-runtime-${profile}.js`),
  "#desktop/document-graph-runtime": path.join(frontendRoot, `src/document-graph-runtime-${profile}.js`),
  "#desktop/update-runtime": profile === "stable" && process.platform === "darwin"
    ? path.join(frontendRoot, "src/update-runtime-macos.js")
    // The separate loopback-only E2E bundle tests safe restart updates without
    // adding the updater to repository Dev or the production Linux profile.
    : e2eBuild && process.platform === "darwin"
      ? path.join(frontendRoot, "src/update-runtime-macos.js")
      : path.join(frontendRoot, "src/update-runtime-disabled.js")
}
// The Stable profile resolves the bare workspace specifiers below to the
// Stable dist variants those packages build from their stable entries;
// subpath imports keep resolving to the shared dists.
const stableProfileDists = {
  client: path.join(repoRoot, "packages", "client", "dist", "elef-client.stable.js"),
  "editor-runtime": path.join(repoRoot, "packages", "editor-runtime", "dist", "index.stable.js"),
  "work-model": path.join(repoRoot, "packages", "work-model", "dist", "elef-work-model.stable.js")
}
await rm(output, { recursive: true, force: true })
await mkdir(assets, { recursive: true })
const appSourceAlias = {
  name: "app-source-alias",
  setup(context) {
    context.onResolve({ filter: /^#desktop\// }, ({ path: importPath }) => {
      const modulePath = desktopProfileModules[importPath]
      if (!modulePath) throw new Error(`Unknown desktop profile module ${importPath} for ${profile}.`)
      return { path: modulePath }
    })
    context.onResolve({ filter: /^[^./]/ }, async (args) => {
      if (args.pluginData?.desktopSharedDependencyResolution) return
      // Monorepo packages are first-party source, not declared dependencies:
      // resolve the package barrel directly so Rails and desktop share one copy.
      const workspaceMatch = /^@elef\/([^/]+)(\/[^/]+)?$/.exec(args.path)
      if (workspaceMatch) {
        const stableDist = isStableProfile && !workspaceMatch[2] ? stableProfileDists[workspaceMatch[1]] : undefined
        if (stableDist) return { path: stableDist }
        // The client ships a committed self-contained dist (React included)
        // that both hosts consume byte-identically, following the renderer
        // precedent; the desktop never re-bundles client source. The deferred
        // preview renderer ships the same way as its own committed file.
        if (workspaceMatch[1] === "client" && !workspaceMatch[2]) {
          return { path: path.join(repoRoot, "packages", "client", "dist", "elef-client.js") }
        }
        if (workspaceMatch[1] === "client" && workspaceMatch[2] === "/preview-core") {
          return { path: path.join(repoRoot, "packages", "client", "dist", "preview-core.js") }
        }
        const manifest = JSON.parse(await readFile(path.join(repoRoot, "packages", workspaceMatch[1], "package.json"), "utf8"))
        const subpath = workspaceMatch[2] ? `.${workspaceMatch[2]}` : "."
        const exported = manifest.exports?.[subpath]
        const entry = typeof exported === "string" ? exported : exported?.default
        if (!entry) throw new Error(`Workspace package @elef/${workspaceMatch[1]} has no export ${subpath}.`)
        return { path: path.join(repoRoot, "packages", workspaceMatch[1], entry) }
      }
      // Bare third-party imports inside shared packages (Stimulus, CodeMirror,
      // KaTeX…) resolve from the desktop's own node_modules, which declares
      // them.
      const relativePackageImporter = path.relative(path.join(repoRoot, "packages"), args.importer)
      const sharedImporter = !(relativePackageImporter.startsWith("..") || path.isAbsolute(relativePackageImporter))
      if (!sharedImporter) return

      const result = await context.resolve(args.path, {
        resolveDir: frontendRoot,
        kind: args.kind,
        pluginData: { desktopSharedDependencyResolution: true }
      })
      if (result.errors.length) {
        const details = result.errors.map((error) => error.text).join("\n")
        throw new Error(`Shared-package dependency ${args.path} is unavailable to the desktop build:\n${details}`)
      }
      const resolved = result.path
      const relativeDependency = path.relative(path.join(frontendRoot, "node_modules"), resolved)
      if (relativeDependency.startsWith("..") || path.isAbsolute(relativeDependency)) {
        throw new Error(`Shared-package dependency ${args.path} must be declared by apps/desktop/frontend/package.json.`)
      }
      return { path: resolved }
    })
  }
}
const frontendResult = await build({
  entryPoints: [path.join(frontendRoot, "src/main.js")],
  nodePaths: [path.join(frontendRoot, "node_modules")],
  bundle: true,
  splitting: true,
  format: "esm",
  target: "es2022",
  outdir: assets,
  entryNames: "app",
  chunkNames: "chunks/[name]-[hash]",
  minify: true,
  metafile: true,
  // Bundled stylesheets reference webfont files (the display large-operator
  // subset in documents.css): emit them beside the bundle and rebase the
  // CSS urls, the same way the whole-file copies below ship static assets.
  loader: { ".woff2": "file", ".woff": "file", ".ttf": "file" },
  define: {
    __ELEF_E2E__: JSON.stringify(e2eBuild),
    __ELEF_DESKTOP_PROFILE__: JSON.stringify(profile),
    __ELEF_DESKTOP_PLATFORM__: JSON.stringify(process.platform === "darwin" ? "macos" : process.platform)
  },
  plugins: [appSourceAlias]
})
await writeFile(path.join(assets, "app.metafile.json"), `${JSON.stringify(frontendResult.metafile, null, 2)}\n`)

// CodeMirror extensions use instanceof checks across package boundaries. A second
// copy of one of these packages makes extensions created by the shared-runtime
// controllers incompatible with the editor instance created by the desktop.
const runtimeIdentityPackages = new Set([
  ...Object.keys(frontendResult.metafile.inputs)
    .flatMap((input) => [...input.matchAll(/node_modules\/(?:(@[^/]+\/[^/]+)|([^/]+))\//g)])
    .map((match) => match[1] || match[2])
    .filter((name) => name.startsWith("@codemirror/") || name.startsWith("@lezer/")),
  "@hotwired/stimulus",
  "@marijn/find-cluster-break",
  "@replit/codemirror-vim",
  "@replit/codemirror-vim-core",
  "codemirror",
  "crelt",
  "style-mod",
  "w3c-keyname"
])
const packageInstallations = new Map()
for (const input of Object.keys(frontendResult.metafile.inputs)) {
  for (const packageName of runtimeIdentityPackages) {
    const marker = `node_modules/${packageName}/`
    const packageIndex = input.lastIndexOf(marker)
    if (packageIndex < 0) continue
    const installation = input.slice(0, packageIndex + marker.length - 1)
    if (!packageInstallations.has(packageName)) packageInstallations.set(packageName, new Set())
    packageInstallations.get(packageName).add(installation)
  }
}
const duplicates = [...packageInstallations]
  .filter(([, installations]) => installations.size > 1)
  .map(([packageName, installations]) => `${packageName}: ${[...installations].join(", ")}`)
if (duplicates.length) {
  throw new Error(`Desktop bundle contains duplicate runtime identity packages:\n${duplicates.join("\n")}`)
}
// @elef/editor-runtime owns and builds the composed renderer. Desktop packages the exact same artifact.
const rendererBundle = path.join(repoRoot, "packages/editor-runtime/dist/composed_renderer.js")
await copyFile(rendererBundle, path.join(assets, "composed_renderer.js"))
await build({
  entryPoints: [path.join(frontendRoot, "src/renderer-worker.js")],
  nodePaths: [path.join(frontendRoot, "node_modules")],
  bundle: true,
  external: ["./composed_renderer.js"],
  format: "esm",
  target: "es2022",
  outfile: path.join(assets, "renderer-worker.js"),
  minify: true,
  define: {
    __ELEF_E2E__: JSON.stringify(e2eBuild),
    __ELEF_DESKTOP_PROFILE__: JSON.stringify(profile),
    __ELEF_DESKTOP_PLATFORM__: JSON.stringify(process.platform === "darwin" ? "macos" : process.platform)
  },
  plugins: [appSourceAlias]
})
await build({
  entryPoints: [path.join(frontendRoot, "src/search-heading-worker.js")],
  nodePaths: [path.join(frontendRoot, "node_modules")],
  bundle: true,
  format: "esm",
  target: "es2022",
  outfile: path.join(assets, "search-heading-worker.js"),
  minify: true,
  plugins: [appSourceAlias]
})

const desktopHost = await readFile(path.join(repoRoot, "apps/web/app/views/desktop_host.html"), "utf8")
// The authoring dialog renders through the shared client now (same DOM
// contract the web pages use), so the host ships a mount point instead of
// inlining server-rendered dialog markup.
let indexHtml = desktopHost
if (isStableProfile) {
  // Both profiles now default to source mode; verify the pre-JS shell default.
  if (!indexHtml.includes('data-editor-mode="source"')) {
    throw new Error("The desktop host shell default changed; expected data-editor-mode=\"source\".")
  }
}
if (!indexHtml.includes('id="authoring-settings-mount"')) {
  throw new Error("The desktop host must provide the shared authoring dialog mount point.")
}
if (e2eBuild) {
  await build({
    entryPoints: [path.join(frontendRoot, "../e2e/wdio-init.js")],
    nodePaths: [path.join(frontendRoot, "../e2e/node_modules")],
    bundle: true,
    format: "esm",
    target: "es2022",
    outfile: path.join(assets, "wdio-init.js"),
    minify: true
  })
  const appModule = '<script type="module" src="./assets/app.js"></script>'
  if (!indexHtml.includes(appModule)) throw new Error("Could not find the desktop app module tag in index.html.")
  await writeFile(
    path.join(output, "index.html"),
    indexHtml.replace(appModule, '<script type="module" src="./assets/wdio-init.js"></script>\n    ' + appModule)
  )
} else {
  await writeFile(path.join(output, "index.html"), indexHtml)
}
await copyFile(path.join(repoRoot, "apps/web/app/assets/stylesheets/file_library_host.css"), path.join(assets, "file_library_host.css"))
await copyFile(path.join(repoRoot, "apps/web/app/assets/builds/tailwind.css"), path.join(assets, "tailwind.css"))
await copyFile(path.join(frontendRoot, "node_modules/katex/dist/katex.min.css"), path.join(assets, "katex.min.css"))
await cp(path.join(frontendRoot, "node_modules/katex/dist/fonts"), path.join(assets, "fonts"), { recursive: true })
// The display large-operator subset (documents.css `KaTeX_DisplayOps`) rides
// the esbuild font loaders above: its urls rebase to the emitted files, so
// no whole-file copy is needed here.
await copyFile(path.join(repoRoot, "apps/web/vendor/javascript/mermaid.min.js"), path.join(assets, "mermaid.min.js"))
await copyFile(path.join(repoRoot, "packages/client/dist/python-worker.js"), path.join(assets, "python-worker.js"))
// The PowerPoint generator ships with the app like the other vendor bundles:
// PPTX export must work fully offline, so the export transport loads this
// file instead of a CDN copy.
await copyFile(path.join(repoRoot, "apps/web/public/vendor/pptxgen.bundle.js"), path.join(assets, "pptxgen.bundle.js"))
