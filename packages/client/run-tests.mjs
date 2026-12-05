// Bundle client tests with the pinned esbuild and run them under node:test.
// React leaves a MessageChannel handle open, so --test-force-exit is applied
// only to the child test process after the tests have completed.
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const esbuild = require("esbuild");
const files = readdirSync(join(here, "test")).filter((name) => /\.test\.(?:mjs|tsx?)$/.test(name));

if (files.length === 0) {
  console.log("packages/client: no tests");
} else {
  const outdir = mkdtempSync(join(tmpdir(), "elef-client-tests-"));
  try {
    esbuild.buildSync({
      entryPoints: files.map((name) => join(here, "test", name)),
      outdir,
      bundle: true,
      format: "esm",
      platform: "node",
      target: "es2022",
      jsx: "automatic",
      define: { "process.env.NODE_ENV": '"test"' },
      logLevel: "warning",
    });
    const bundled = files.map((name) => join(outdir, name.replace(/\.(?:mjs|tsx?)$/, ".js")));
    const run = spawnSync(process.execPath, ["--test-force-exit", "--test", ...bundled], {
      stdio: "inherit",
      env: { ...process.env, IS_REACT_ACT_ENVIRONMENT: "true" },
    });
    process.exitCode = run.status ?? 1;
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
}
