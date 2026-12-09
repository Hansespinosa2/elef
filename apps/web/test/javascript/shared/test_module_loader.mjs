import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { pathToFileURL, fileURLToPath } from "node:url"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const esbuild = require("esbuild")
const temporaryDirectory = mkdtempSync(join(tmpdir(), "elef-web-test-modules-"))
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../")
let nextModuleId = 0

process.once("exit", () => rmSync(temporaryDirectory, { recursive: true, force: true }))

// Bundle a host module and its explicit test dependencies into a temporary
// file. The source stays untouched; aliases are resolved by esbuild instead
// of rewriting import statements and importing a data URL.
export async function importTestModule(entry, { aliases = {} } = {}) {
  const entryPath = entry instanceof URL ? fileURLToPath(entry) : resolve(entry)
  const outputPath = join(temporaryDirectory, `${nextModuleId++}-${basename(entryPath).replace(/\.[^.]+$/, ".mjs")}`)
  mkdirSync(dirname(outputPath), { recursive: true })

  await esbuild.build({
    entryPoints: [entryPath],
    outfile: outputPath,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "es2022",
    plugins: [{
      name: "web-test-module-aliases",
      setup(build) {
        build.onResolve({ filter: /.*/ }, (args) => {
          if (!Object.hasOwn(aliases, args.path)) return undefined
          const target = aliases[args.path]
          if (typeof target === "string") {
            return { path: args.path, namespace: "web-test-virtual" }
          }
          if (target.path) {
            const targetPath = target.path instanceof URL ? fileURLToPath(target.path) : resolve(target.path)
            return { path: targetPath }
          }
          return { path: args.path, namespace: "web-test-virtual" }
        })
        build.onLoad({ filter: /.*/, namespace: "web-test-virtual" }, (args) => {
          const target = aliases[args.path]
          return {
            contents: typeof target === "string" ? target : target.contents,
            loader: typeof target === "string" ? "js" : (target.loader ?? "js"),
            resolveDir: typeof target === "string" ? repoRoot : (target.resolveDir ?? repoRoot),
          }
        })
      },
    }],
    logLevel: "silent",
  })

  return import(`${pathToFileURL(outputPath).href}?v=${nextModuleId}`)
}
