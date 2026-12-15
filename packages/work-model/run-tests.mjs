// Bundle work-model tests with the pinned esbuild and run them under node:test.
// The temporary bundles are always removed, including when a build or test fails.
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const esbuild = require("esbuild");

const files = readdirSync(join(here, "test")).filter((name) => /\.test\.tsx?$/.test(name));
if (files.length === 0) {
  console.log("packages/work-model: no tests");
} else {
  const outdir = mkdtempSync(join(tmpdir(), "elef-work-model-tests-"));
  try {
    esbuild.buildSync({
      entryPoints: files.map((name) => join(here, "test", name)),
      outdir,
      bundle: true,
      format: "esm",
      platform: "node",
      target: "es2022",
      logLevel: "warning",
    });
    const bundled = files.map((name) => join(outdir, name.replace(/\.tsx?$/, ".js")));
    const run = spawnSync(process.execPath, ["--test", ...bundled], { stdio: "inherit" });
    process.exitCode = run.status ?? 1;
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
}
