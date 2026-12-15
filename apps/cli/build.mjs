import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { createStylesPlugin } from "./styles.mjs";

const cliRoot = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(cliRoot, "../..");
const distDir = path.join(cliRoot, "dist");
const outFile = path.join(distDir, "elef.mjs");

const require = createRequire(import.meta.url);
const pkg = JSON.parse(readFileSync(path.join(cliRoot, "package.json"), "utf8"));

mkdirSync(distDir, { recursive: true });

// Ensure workspace packages resolve cleanly from repoRoot regardless of cwd.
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

// Verify Highlight.js / markdown-it dependencies resolve from repo root.
const rootNodeModules = path.join(repoRoot, "node_modules");
void require.resolve("katex", { paths: [repoRoot] });

await build({
  entryPoints: [path.join(cliRoot, "src/bin.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  outfile: outFile,
  minify: true,
  legalComments: "none",
  nodePaths: [rootNodeModules],
  banner: {
    js: "#!/usr/bin/env node",
  },
  define: {
    __ELEF_CLI_VERSION__: JSON.stringify(pkg.version),
  },
  plugins: [workspaceAliasPlugin, createStylesPlugin(repoRoot)],
});

chmodSync(outFile, 0o755);
console.log(`apps/cli: built self-contained bundle ${path.relative(repoRoot, outFile)}`);
