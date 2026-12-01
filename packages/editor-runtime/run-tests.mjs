// Bundle editor-runtime tests with the repository-pinned esbuild and run
// them under plain node:test. Bundling resolves package TypeScript imports
// directly, so tests exercise current sources without data-URL rewriting.
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const esbuild = require("esbuild");
const tests = join(here, "test");
const files = readdirSync(tests).filter((name) => /\.test\.(?:[cm]?js|tsx?)$/.test(name));

if (files.length === 0) {
  console.log("packages/editor-runtime: no tests");
  process.exit(0);
}

const outdir = mkdtempSync(join(tmpdir(), "elef-editor-runtime-tests-"));
await esbuild.build({
  entryPoints: files.map((name) => join(tests, name)),
  outdir,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "es2022",
  plugins: [{
    name: "editor-runtime-test-dependencies",
    setup(build) {
      build.onResolve({ filter: /^@elef\/work-model\/math-source$/ }, () => ({
        path: join(here, "../work-model/src/math_source.ts"),
      }))
      build.onResolve({ filter: /^@elef\/work-model\/style-vocab$/ }, () => ({
        path: join(here, "../work-model/src/style_vocab.ts"),
      }))
      build.onResolve({ filter: /^@hotwired\/stimulus$/ }, () => ({
        path: join(tests, "fixtures/stimulus.ts"),
      }))
      build.onResolve({ filter: /^\.\.\/lib\/katex_loader\.js$/ }, () => ({
        path: join(tests, "fixtures/katex_loader.ts"),
      }))
    },
  }],
  logLevel: "warning",
});

const bundled = files.map((name) => join(outdir, name.replace(/\.(?:[cm]?js|tsx?)$/, ".js")));
const run = spawnSync(process.execPath, ["--test", ...bundled], { stdio: "inherit" });
process.exit(run.status ?? 1);
