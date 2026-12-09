// Bundle CLI tests with esbuild and run them under node:test.
// Temporary test bundles are always removed on exit.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { build } from "esbuild";
import { createStylesPlugin } from "./styles.mjs";

const cliRoot = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(cliRoot, "../..");
const testDir = path.join(cliRoot, "test");
const pkg = JSON.parse(readFileSync(path.join(cliRoot, "package.json"), "utf8"));

const workspaceAliasPlugin = {
  name: "elef-cli-workspace-packages",
  setup(ctx) {
    ctx.onResolve({ filter: /^@elef\/(work-model|renderer)$/ }, (args) => {
      const name = args.path.slice("@elef/".length);
      const pkgDir = path.join(repoRoot, "packages", name);
      const manifest = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8"));
      const entry = manifest.exports?.["."]?.types || manifest.types || "./src/index.ts";
      return { path: path.resolve(pkgDir, entry) };
    });
  },
};

const files = readdirSync(testDir).filter((name) => /\.test\.tsx?$/.test(name)).sort();
if (files.length === 0) {
  console.log("apps/cli: no tests");
} else {
  const outdir = mkdtempSync(path.join(tmpdir(), "elef-cli-tests-"));
  try {
    await build({
      entryPoints: files.map((name) => path.join(testDir, name)),
      outdir,
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node22",
      nodePaths: [path.join(repoRoot, "node_modules")],
      define: {
        __ELEF_CLI_VERSION__: JSON.stringify(pkg.version),
      },
      plugins: [workspaceAliasPlugin, createStylesPlugin(repoRoot)],
      logLevel: "warning",
    });
    const bundled = files.map((name) => path.join(outdir, name.replace(/\.tsx?$/, ".js")));
    const run = spawnSync(process.execPath, ["--test", ...bundled], {
      stdio: "inherit",
      env: {
        ...process.env,
        ELEF_REPO_ROOT: repoRoot,
      },
    });
    process.exitCode = run.status ?? 1;
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
}
