// Bundle editor-runtime tests with the repository-pinned esbuild and run
// them under plain node:test. Bundling resolves package TypeScript imports
// directly, so tests exercise current sources without data-URL rewriting.
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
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
process.on("exit", () => rmSync(outdir, { recursive: true, force: true }));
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
      build.onResolve({ filter: /^@replit\/codemirror-vim$/ }, (args) => {
        if (args.importer.endsWith("/lib/vim_escape.ts")) {
          return { path: join(tests, "fixtures/codemirror_vim.ts") }
        }
      })
      build.onResolve({ filter: /^@codemirror\/language$/ }, (args) => {
        if (args.importer.endsWith("/math_shorthand_controller.ts")) {
          return { path: join(tests, "fixtures/codemirror_language.ts") }
        }
      })
      build.onResolve({ filter: /^\.\/application\.js$/ }, (args) => {
        if (args.importer.endsWith("/math_shortcut_palette_controller.ts")) {
          return { path: join(tests, "fixtures/application.ts") }
        }
      })
      build.onResolve({ filter: /^\.\.\/lib\/katex_loader\.js$/ }, () => ({
        path: join(tests, "fixtures/katex_loader.ts"),
      }))
      build.onResolve({ filter: /.*/ }, (args) => {
        const importer = args.importer.replaceAll("\\", "/")
        const aliases = [
          ["/controllers/visual_editor_controller.ts", "@elef/client", "client_document_editor.ts"],
          ["/lib/presentation_editor_host.ts", "@elef/client", "client_presentation_editor.ts"],
          ["/controllers/visual_editor_controller.ts", "../lib/edit_actions_host.js", "host_edit_actions.ts"],
          ["/lib/presentation_editor_host.ts", "./edit_actions_host.js", "host_edit_actions.ts"],
          ["/controllers/visual_editor_controller.ts", "../lib/editor_view.js", "visual_editor_view.ts"],
          ["/controllers/visual_editor_controller.ts", "../lib/presentation_editor_host.js", "visual_presentation_editor_host.ts"],
          ["/lib/presentation_editor_host.ts", "../controllers/editor_math.js", "presentation_editor_dependencies.ts"],
          ["/lib/presentation_editor_host.ts", "../controllers/editor_markdown.js", "presentation_editor_dependencies.ts"],
          ["/lib/presentation_editor_host.ts", "./editor_controller_lookup.js", "presentation_editor_dependencies.ts"],
          ["/lib/presentation_editor_host.ts", "../controllers/editor_caret.js", "presentation_editor_dependencies.ts"],
          ["/lib/presentation_editor_host.ts", "../controllers/editor_reveal.js", "presentation_editor_dependencies.ts"],
          ["/lib/presentation_editor_host.ts", "./projection_editability.js", "presentation_editor_dependencies.ts"],
          ["/controllers/slide_overview_controller.ts", "../lib/editor_actions.js", "slide_overview_actions.ts"],
        ]
        const alias = aliases.find(([source, specifier]) => importer.endsWith(source) && args.path === specifier)
        return alias ? { path: join(tests, "fixtures", alias[2]) } : undefined
      })
    },
  }],
  logLevel: "warning",
});

const bundled = files.map((name) => join(outdir, name.replace(/\.(?:[cm]?js|tsx?)$/, ".js")));
const run = spawnSync(process.execPath, ["--test", ...bundled], { cwd: here, stdio: "inherit" });
process.exit(run.status ?? 1);
