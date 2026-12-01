// Bundle desktop frontend tests against the current TypeScript source before
// running node:test. This keeps desktop-owned modules out of editor-runtime
// and avoids importing their last built bundles in unit tests.
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const esbuild = require("esbuild");
const tests = join(here, "tests");
const files = readdirSync(tests).filter((name) => /\.test\.(?:[cm]?js|tsx?)$/.test(name));
const nativeTests = files
  .filter((name) => /\.test\.(?:[cm]?js)$/.test(name))
  .map((name) => join(tests, name));
const sourceTests = files.filter((name) => /\.test\.tsx?$/.test(name));

if (files.length === 0) {
  console.log("apps/desktop/frontend: no tests");
  process.exit(0);
}

const bundledTests = [];
if (sourceTests.length > 0) {
  const outdir = mkdtempSync(join(tmpdir(), "elef-desktop-frontend-tests-"));
  esbuild.buildSync({
    entryPoints: sourceTests.map((name) => join(tests, name)),
    outdir,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "es2022",
    nodePaths: [join(here, "node_modules"), join(here, "../../..", "node_modules")],
    logLevel: "warning",
  });
  bundledTests.push(...sourceTests.map((name) => join(outdir, name.replace(/\.tsx?$/, ".js"))));
}

const run = spawnSync(process.execPath, ["--test", ...nativeTests, ...bundledTests], { stdio: "inherit" });
process.exit(run.status ?? 1);
