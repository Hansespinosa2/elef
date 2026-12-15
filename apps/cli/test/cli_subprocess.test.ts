import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { THEME_VALUES, TYPOGRAPHY_VALUES } from "@elef/work-model";
import {
  binElefPath,
  findRepoRoot,
  makeTempDir,
  runCliSubprocess,
  sha256Hex,
  tinyPngBytes,
} from "./helpers.js";

test("CLI subprocess runs from arbitrary external cwd and symlinked PATH", (t) => {
  const scratch = makeTempDir("elef-subproc-");
  const outsideCwd = path.join(scratch, "outside-cwd");
  const fakeBinDir = path.join(scratch, "bin");
  fs.mkdirSync(outsideCwd, { recursive: true });
  fs.mkdirSync(fakeBinDir, { recursive: true });
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

  const symlinkedElef = path.join(fakeBinDir, "elef");
  fs.symlinkSync(binElefPath(), symlinkedElef);

  const deckDir = path.join(scratch, "demo-deck");
  const pngFile = path.join(scratch, "diagram.png");
  const pngBytes = tinyPngBytes(42);
  fs.writeFileSync(pngFile, pngBytes);

  // Run via bare command name `elef` on PATH from outsideCwd.
  const initRes = spawnSync("elef", ["init", deckDir, "--title", "Subprocess Deck"], {
    cwd: outsideCwd,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
    },
  });
  assert.equal(initRes.status, 0, initRes.stderr);
  assert.doesNotMatch(initRes.stdout, /\u001b\[/);

  const addRes = runCliSubprocess(["add-asset", deckDir, pngFile, "--fit", "cover", "--alt", "Arch [v0]"], {
    cwd: outsideCwd,
  });
  assert.equal(addRes.status, 0, addRes.stderr);
  const digest = sha256Hex(pngBytes);
  assert.equal(addRes.stdout.trim(), `![Arch \\[v0\\]](elef-asset:${digest} "fit:cover")`);

  const sourcePath = path.join(deckDir, "presentation.md");
  fs.appendFileSync(sourcePath, `\n---\n\n${addRes.stdout.trim()}\n\n$E = mc^2$\n`);

  // Running `check` with no target inside the work folder defaults to `.`.
  const checkText = runCliSubprocess(["check", "--strict"], { cwd: deckDir });
  assert.equal(checkText.status, 0, checkText.stdout + checkText.stderr);
  assert.match(checkText.stdout, /presentation\.md \(presentation, 2 slides/);
  assert.match(checkText.stdout, /OK: 0 errors, 0 warnings/);
  assert.doesNotMatch(checkText.stdout, /\u001b\[/);

  const checkJson = runCliSubprocess(["check", deckDir, "--strict", "--json"], { cwd: outsideCwd });
  assert.equal(checkJson.status, 0, checkJson.stderr);
  const parsed = JSON.parse(checkJson.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.summary.kind, "presentation");
  assert.equal(parsed.summary.slideCount, 2);
  assert.equal(parsed.summary.errorCount, 0);
  assert.equal(parsed.summary.warningCount, 0);

  const outHtml = path.join(outsideCwd, "deck.html");
  const renderRes = runCliSubprocess(["render", deckDir, "-o", outHtml, "--json"], { cwd: outsideCwd });
  assert.equal(renderRes.status, 0, renderRes.stderr);
  const renderMeta = JSON.parse(renderRes.stdout);
  assert.equal(renderMeta.ok, true);
  const html = fs.readFileSync(outHtml, "utf8");
  assert.match(html, /^<!doctype html>/i);
  assert.doesNotMatch(html, /<script\b/i);
  assert.ok(html.includes(`data:image/png;base64,${pngBytes.toString("base64")}`));
});

test("CLI init elef.json satisfies spec/work-manifest.schema.json", (t) => {
  const scratch = makeTempDir("elef-schema-");
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const workDir = path.join(scratch, "schema-work");
  const initRes = runCliSubprocess(["init", workDir, "--kind", "document", "--json"]);
  assert.equal(initRes.status, 0, initRes.stderr);

  const manifestRaw = fs.readFileSync(path.join(workDir, "elef.json"), "utf8");
  const manifest = JSON.parse(manifestRaw) as Record<string, unknown>;
  const schemaPath = path.join(findRepoRoot(), "spec", "work-manifest.schema.json");
  const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8")) as {
    required: string[];
    additionalProperties: boolean;
    properties: {
      id: { type: string; pattern: string };
      schema_version: { type: string; minimum: number };
    };
  };

  assert.equal(schema.additionalProperties, true);
  assert.deepEqual(Object.keys(manifest).sort(), [...schema.required].sort());
  assert.equal(typeof manifest.id, "string");
  assert.match(String(manifest.id), new RegExp(schema.properties.id.pattern));
  assert.equal(typeof manifest.schema_version, "number");
  assert.ok(Number.isInteger(manifest.schema_version));
  assert.ok((manifest.schema_version as number) >= schema.properties.schema_version.minimum);
});

test("CLI subprocess supports stdin (-), strict warnings exit 1, and usage errors exit 2", () => {
  const cleanCheck = runCliSubprocess(["check", "-", "--kind", "document"], {
    input: "# Stdin doc\n\nBody paragraph.\n",
  });
  assert.equal(cleanCheck.status, 0, cleanCheck.stderr);
  assert.match(cleanCheck.stdout, /^<stdin> \(document, 2 blocks,.*\)\nOK: 0 errors, 0 warnings\n$/);

  const warnSource = "---\nfoo: bar\n---\n\n# Deck\n";
  const warnNonStrict = runCliSubprocess(["check", "-", "--json"], { input: warnSource });
  assert.equal(warnNonStrict.status, 0);
  const warnPayload = JSON.parse(warnNonStrict.stdout);
  assert.equal(warnPayload.ok, true);
  assert.equal(warnPayload.warnings.length, 1);

  const warnStrict = runCliSubprocess(["check", "-", "--strict", "--json"], { input: warnSource });
  assert.equal(warnStrict.status, 1);
  assert.equal(JSON.parse(warnStrict.stdout).ok, false);

  const renderStdin = runCliSubprocess(["render", "-", "--fragment", "--theme", "dark"], {
    input: "# Slide\n\n$a^2 + b^2 = c^2$",
  });
  assert.equal(renderStdin.status, 0, renderStdin.stderr);
  assert.match(renderStdin.stdout, /class="presentation"/);
  assert.match(renderStdin.stdout, /class="katex"/);

  const badFlag = runCliSubprocess(["check", "--bogus-flag"]);
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /Unknown option/);

  const badSyntax = runCliSubprocess(["schema", "--json"]);
  assert.equal(badSyntax.status, 0, badSyntax.stderr);
  const schema = JSON.parse(badSyntax.stdout);
  assert.deepEqual(schema.frontMatter.themes, THEME_VALUES);
  assert.deepEqual(schema.frontMatter.typographies, TYPOGRAPHY_VALUES);
});

test("packed self-contained CLI bundle runs cleanly outside repo with zero node_modules", (t) => {
  const scratch = makeTempDir("elef-tarball-");
  const packDir = path.join(scratch, "pack");
  const unpackDir = path.join(scratch, "unpacked");
  const isolatedCwd = path.join(scratch, "isolated-cwd");
  fs.mkdirSync(packDir, { recursive: true });
  fs.mkdirSync(unpackDir, { recursive: true });
  fs.mkdirSync(isolatedCwd, { recursive: true });
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

  const cliDir = path.join(findRepoRoot(), "apps", "cli");
  const packRes = spawnSync("npm", ["pack", "--quiet", "--pack-destination", packDir], {
    cwd: cliDir,
    encoding: "utf8",
  });
  assert.equal(packRes.status, 0, packRes.stderr);
  const tarballName = packRes.stdout.trim().split("\n").pop()!;
  const extractRes = spawnSync("tar", ["-xzf", path.join(packDir, tarballName), "-C", unpackDir], {
    encoding: "utf8",
  });
  assert.equal(extractRes.status, 0, extractRes.stderr);

  const unpackedBin = path.join(unpackDir, "package", "dist", "elef.mjs");
  const checkRes = spawnSync(process.execPath, [unpackedBin, "check", "-", "--strict", "--json"], {
    cwd: isolatedCwd,
    input: "# Packed Check\n\n$x^2$\n",
    encoding: "utf8",
  });
  assert.equal(checkRes.status, 0, checkRes.stderr);
  assert.equal(JSON.parse(checkRes.stdout).ok, true);

  const renderRes = spawnSync(process.execPath, [unpackedBin, "render", "-"], {
    cwd: isolatedCwd,
    input: "# Packed Render\n\n$\\alpha + \\beta$\n",
    encoding: "utf8",
  });
  assert.equal(renderRes.status, 0, renderRes.stderr);
  const katexStyle = /<style data-elef-layer="katex">([\s\S]*?)<\/style>/.exec(renderRes.stdout)?.[1] ?? "";
  assert.match(katexStyle, /data:font\/woff2;base64,/);
  assert.doesNotMatch(katexStyle, /url\(\s*['"]?(?!data:|#)/i);
});
