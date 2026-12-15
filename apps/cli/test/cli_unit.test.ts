import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { performance } from "node:perf_hooks";
import {
  ART_DIAGNOSTICS,
  MARGIN_SETTING_KEYS,
  METADATA_BOOLEAN_VALUES,
  METADATA_TOP_LEVEL_KEYS,
  POSITION_VOCABULARY,
  PRESENTATION_THEMES,
  THEME_VALUES,
  TYPOGRAPHY_VALUES,
} from "@elef/work-model";
import { executeCli } from "../src/cli.js";
import { MAX_SOURCE_BYTES } from "../src/constants.js";
import {
  makeTempDir,
  sha256Hex,
  tinyGifBytes,
  tinyJpegBytes,
  tinyMp4Bytes,
  tinyPngBytes,
  tinyWebpBytes,
} from "./helpers.js";

function runJson(args: readonly string[]): { exitCode: number; payload: Record<string, any> } {
  const result = executeCli(args);
  assert.equal(result.stderr, "", `Unexpected stderr for [${args.join(" ")}]: ${result.stderr}`);
  return {
    exitCode: result.exitCode,
    payload: JSON.parse(result.stdout) as Record<string, any>,
  };
}

test("check command reports all error diagnostics and exit code 1", (t) => {
  const dir = makeTempDir("elef-unit-errors-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Missing input, empty path, non-UTF8, oversized (>50 MiB), missing .md
  assert.equal(executeCli(["check", path.join(dir, "nope.md")]).exitCode, 1);
  assert.equal(executeCli(["check", ""]).exitCode, 1);

  const emptyWork = path.join(dir, "empty-folder");
  fs.mkdirSync(emptyWork);
  assert.equal(executeCli(["check", emptyWork]).exitCode, 1);

  const badUtf8 = path.join(dir, "bad-utf8.md");
  fs.writeFileSync(badUtf8, Buffer.from([0xff, 0xfe, 0x23, 0x20]));
  assert.equal(executeCli(["check", badUtf8]).exitCode, 1);

  const hugeFile = path.join(dir, "huge.md");
  fs.writeFileSync(hugeFile, "# big\n");
  fs.truncateSync(hugeFile, MAX_SOURCE_BYTES + 1);
  const hugeRes = executeCli(["check", hugeFile]);
  assert.equal(hugeRes.exitCode, 1);
  assert.match(hugeRes.stderr, /50 MiB/i);

  // 2. Symlinked inputs (including trailing-slash symlink bypass attempt)
  const realWork = path.join(dir, "real-work");
  fs.mkdirSync(realWork);
  fs.writeFileSync(path.join(realWork, "presentation.md"), "# Hi\n");
  const symlinkWork = path.join(dir, "symlink-work");
  fs.symlinkSync(realWork, symlinkWork);
  assert.equal(executeCli(["check", symlinkWork]).exitCode, 1);
  assert.equal(executeCli(["check", `${symlinkWork}/`]).exitCode, 1);
  assert.equal(executeCli(["check", `${symlinkWork}/.`]).exitCode, 1);

  // 3. Symlinked markdown inside work folder
  const symlinkMdWork = path.join(dir, "symlink-md-work");
  fs.mkdirSync(symlinkMdWork);
  fs.symlinkSync(path.join(realWork, "presentation.md"), path.join(symlinkMdWork, "presentation.md"));
  assert.equal(executeCli(["check", symlinkMdWork]).exitCode, 1);

  // 4. Invalid front matter, art, align/step/margin directives, KaTeX math
  const brokenWork = path.join(dir, "broken-work");
  fs.mkdirSync(path.join(brokenWork, "images"), { recursive: true });
  fs.writeFileSync(path.join(brokenWork, "elef.json"), "{not-valid-json");

  const validPng = tinyPngBytes(1);
  const validPngDigest = sha256Hex(validPng);
  const corruptPngDigest = "a".repeat(64);
  fs.writeFileSync(path.join(brokenWork, "images", `${corruptPngDigest}.png`), Buffer.from("tampered"));
  fs.writeFileSync(path.join(brokenWork, "images", `${validPngDigest}.png`), validPng);
  const secretOutside = path.join(dir, "secret.png");
  fs.writeFileSync(secretOutside, validPng);
  fs.symlinkSync(secretOutside, path.join(brokenWork, "images", "sym.png"));

  const missingAssetDigest = "b".repeat(64);
  const brokenMd = [
    "---",
    "theme: invalid-theme",
    "typography: comic-sans",
    "show-in-margin:",
    "  unknown-key: true",
    "  section: maybe",
    "---",
    "",
    "# Broken Slide",
    "",
    ":::section{100% progress}",
    "",
    "Body before section error.",
    "",
    ":::section{Late section}",
    ":::footnote{Unclosed",
    "",
    ":::unknown-directive",
    ":::step{abc}",
    ":::align{diagonal}",
    "",
    ":::art",
    "Not a list.",
    "",
    ":::art{extra}",
    "- One",
    "- Two",
    "",
    "---",
    "",
    "# Art Boundary Slide",
    "",
    ":::step{1}",
    ":::art",
    "- first",
    "",
    ":::step{2}",
    "- second",
    "",
    "---",
    "",
    "# Art Unsupported Slide",
    "",
    ":::art",
    "- Bad item",
    "",
    "  ```",
    "  code inside art",
    "  ```",
    "",
    "Inline bad math: $\\nonexistentMacro{$ and block:",
    "",
    "$$",
    "\\left(",
    "$$",
    "",
    "![bad asset](elef-asset:not-a-digest)",
    `![missing asset](elef-asset:${missingAssetDigest})`,
    `![corrupt asset](elef-asset:${corruptPngDigest})`,
    "![missing local](images/missing.png)",
    "![escaping](../secret.png)",
    "![sym](images/sym.png)",
    "![unsafe-js](javascript:alert(1))",
    "![unsafe-data](data:image/png;base64,AAAA)",
  ].join("\n");

  fs.writeFileSync(path.join(brokenWork, "presentation.md"), brokenMd);

  const res = runJson(["check", brokenWork, "--json"]);
  assert.equal(res.exitCode, 1);
  assert.equal(res.payload.ok, false);
  assert.equal(res.payload.summary.kind, "presentation");

  const errorCodes = new Set(res.payload.errors.map((d: { code: string }) => d.code));
  for (const expected of [
    "INVALID_MANIFEST",
    "INVALID_FRONT_MATTER_VALUE",
    "MISPLACED_MARGIN_DIRECTIVE",
    "MALFORMED_MARGIN_DIRECTIVE",
    "UNKNOWN_OR_MALFORMED_DIRECTIVE",
    "MALFORMED_STEP_DIRECTIVE",
    "INVALID_ALIGN_TOKEN",
    "ART_NO_LIST_TARGET",
    "ART_INVALID_SYNTAX",
    "ART_REVEAL_BOUNDARY",
    "ART_UNSUPPORTED_CONTENT",
    "MATH_ERROR",
    "INVALID_ASSET_REF",
    "MISSING_ASSET",
    "CORRUPT_ASSET",
    "MISSING_MEDIA",
    "ESCAPING_MEDIA_PATH",
    "UNSAFE_MEDIA_URI",
  ]) {
    assert.ok(errorCodes.has(expected), `Missing error code ${expected}; got ${[...errorCodes].join(", ")}`);
  }

  // Check file/line locations are populated
  for (const diag of res.payload.errors as Array<{ file: string; line: number | null }>) {
    assert.ok(diag.file.length > 0);
    if (diag.file === "presentation.md") {
      assert.equal(typeof diag.line, "number");
      assert.ok((diag.line ?? 0) >= 1);
    }
  }
});

test("check command flags mp4 in document.md but permits mp4 in presentation.md", (t) => {
  const dir = makeTempDir("elef-unit-mp4-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const mp4Bytes = tinyMp4Bytes(5);
  const mp4Digest = sha256Hex(mp4Bytes);

  const docWork = path.join(dir, "doc-mp4");
  fs.mkdirSync(path.join(docWork, "images"), { recursive: true });
  fs.writeFileSync(path.join(docWork, "images", `${mp4Digest}.mp4`), mp4Bytes);
  fs.writeFileSync(path.join(docWork, "images", "clip.mp4"), mp4Bytes);
  fs.writeFileSync(
    path.join(docWork, "document.md"),
    `# Doc\n\n![vid1](elef-asset:${mp4Digest})\n\n![vid2](images/clip.mp4)\n`
  );

  const docRes = runJson(["check", docWork, "--json"]);
  assert.equal(docRes.exitCode, 1);
  const mp4Errors = docRes.payload.errors.filter((d: { code: string }) => d.code === "MP4_IN_DOCUMENT");
  assert.equal(mp4Errors.length, 2);

  // Switch same content to presentation.md -> passes strictly!
  fs.renameSync(path.join(docWork, "document.md"), path.join(docWork, "presentation.md"));
  const presRes = runJson(["check", docWork, "--strict", "--json"]);
  assert.equal(presRes.exitCode, 0, JSON.stringify(presRes.payload));
  assert.equal(presRes.payload.ok, true);
});

test("check command honors Markdown comments and emits accurate warning tier + strict mode", (t) => {
  const dir = makeTempDir("elef-unit-warn-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const libDir = path.join(dir, "library");
  fs.mkdirSync(libDir);

  // Target document for [[Known Note]]
  const targetDir = path.join(libDir, "Known Note");
  fs.mkdirSync(targetDir);
  fs.writeFileSync(path.join(targetDir, "document.md"), "# Known Note\n\nTarget content.\n");

  // Main work folder with unsafe name "CON" on Windows, newer manifest, warnings, and commented traps
  const workDir = path.join(libDir, "CON");
  fs.mkdirSync(workDir);
  fs.writeFileSync(
    path.join(workDir, "elef.json"),
    JSON.stringify({ id: "11111111-1111-4111-8111-111111111111", schema_version: 2 })
  );

  const md = [
    "---",
    "theme: dark",
    "typography: technical",
    "elef_document_key: abcdef12",
    "elef_aliases:",
    "  - old-alias",
    "custom_extra_key: hello",
    "---",
    "",
    "# Valid Heading",
    "",
    "<!--",
    ":::unknown-inside-comment",
    "$\\brokenMathInsideComment$",
    "![broken-comment](images/does-not-exist.png)",
    "-->",
    "",
    "Comment-spliced valid math: $x <!-- mid --> + y^2$.",
    "",
    "$$",
    "<!-- splice inside display -->",
    "a^2 + b^2 = c^2",
    "$$",
    "",
    ":::align{bottom}",
    "Trailing block before normal block triggers demoted bottom.",
    "",
    "Normal block.",
    "",
    ":::step{1}",
    ":::step{2}",
    "Conflicting stack.",
    "",
    ":::step",
    "",
    "![esc \\[alt\\] text](https://example.com/hero.png)",
    "",
    "Link to [[Known Note|Alias]] and [[Missing Target]].",
    "",
    ":::align{center}",
  ].join("\n");

  fs.writeFileSync(path.join(workDir, "presentation.md"), md);

  const relaxed = runJson(["check", workDir, "--library", libDir, "--json"]);
  assert.equal(relaxed.exitCode, 0, JSON.stringify(relaxed.payload.errors));
  assert.equal(relaxed.payload.ok, true);
  assert.equal(relaxed.payload.errors.length, 0);

  const warningCodes = new Set(relaxed.payload.warnings.map((d: { code: string }) => d.code));
  for (const expected of [
    "UNKNOWN_FRONT_MATTER_KEY",
    "MANIFEST_NEWER_VERSION",
    "UNSAFE_FOLDER_NAME",
    "NON_TRAILING_BOTTOM_PLACEMENT",
    "CONFLICTING_STEP_STACK",
    "DANGLING_STEP_DIRECTIVE",
    "DANGLING_ALIGN_DIRECTIVE",
    "REMOTE_IMAGE",
    "UNRESOLVED_DOCUMENT_LINK",
  ]) {
    assert.ok(warningCodes.has(expected), `Missing warning code ${expected}; got ${[...warningCodes].join(", ")}`);
  }

  // Verify REMOTE_IMAGE line points to actual line with escaped brackets
  const remoteWarn = relaxed.payload.warnings.find((d: { code: string }) => d.code === "REMOTE_IMAGE");
  const expectedLine = md.split("\n").findIndex((line) => line.includes("https://example.com/hero.png")) + 1;
  assert.equal(remoteWarn.line, expectedLine);

  // Strict fails with exit code 1 when warnings exist
  const strict = runJson(["check", workDir, "--library", libDir, "--strict", "--json"]);
  assert.equal(strict.exitCode, 1);
  assert.equal(strict.payload.ok, false);
  assert.equal(strict.payload.summary.style.theme, "dark");
  assert.equal(strict.payload.summary.style.typography, "technical");
  assert.equal(strict.payload.summary.style.presentationTheme, "modern-dark");
});

test("elef check runs in under 100ms in-process on typical deck", (t) => {
  const dir = makeTempDir("elef-unit-perf-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "deck.md");
  fs.writeFileSync(file, "---\ntheme: light\ntypography: modern\n---\n\n# Slide 1\n\n$E=mc^2$\n\n---\n\n# Slide 2\n\n:::art\n- One\n- Two\n- Three\n");

  // Warm call
  assert.equal(executeCli(["check", file, "--strict"]).exitCode, 0);
  const start = performance.now();
  const res = executeCli(["check", file, "--strict", "--json"]);
  const elapsedMs = performance.now() - start;
  assert.equal(res.exitCode, 0);
  assert.ok(elapsedMs < 100, `Expected check < 100ms, took ${elapsedMs.toFixed(2)}ms`);
});

test("render produces standalone HTML with CSS/fonts/media and no script/chrome, plus --fragment", (t) => {
  const dir = makeTempDir("elef-unit-render-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const workDir = path.join(dir, "render-work");
  assert.equal(executeCli(["init", workDir, "--title", "Render Test"]).exitCode, 0);

  const pngBytes = tinyPngBytes(12);
  const pngPath = path.join(dir, "art.png");
  fs.writeFileSync(pngPath, pngBytes);
  const addRes = runJson(["add-asset", workDir, pngPath, "--json"]);
  assert.equal(addRes.exitCode, 0);

  fs.writeFileSync(
    path.join(workDir, "presentation.md"),
    [
      "# Render Test",
      "",
      ":::art",
      "- Alpha",
      "- Beta",
      "",
      "Math: $x^2 + y^2 = z^2$",
      "",
      String(addRes.payload.snippet),
    ].join("\n")
  );

  const full = executeCli(["render", workDir, "--theme", "dark", "--typography", "modern"]);
  assert.equal(full.exitCode, 0, full.stderr);
  const html = full.stdout;
  assert.match(html, /^<!doctype html>/i);
  assert.doesNotMatch(html, /<script\b/i);
  assert.doesNotMatch(html, /data-controller=/);
  assert.ok(html.includes('data-elef-layer="tailwind"'));
  assert.ok(html.includes('data-elef-layer="katex"'));
  assert.ok(html.includes('data-elef-layer="application"'));
  const katexStyle = /<style data-elef-layer="katex">([\s\S]*?)<\/style>/.exec(html)?.[1] ?? "";
  const appStyle = /<style data-elef-layer="application">([\s\S]*?)<\/style>/.exec(html)?.[1] ?? "";
  assert.match(katexStyle, /data:font\/woff2;base64,/);
  assert.doesNotMatch(katexStyle, /url\(\s*['"]?(?!data:|#)/i);
  assert.match(appStyle, /data:font\/woff2;base64,/);
  assert.doesNotMatch(appStyle, /url\(\s*['"]?(?!data:|#)/i);
  assert.ok(html.includes(`data:image/png;base64,${pngBytes.toString("base64")}`));
  assert.ok(html.includes("presentation-print"));
  assert.ok(html.includes("slides-presentation-modern-dark"));
  assert.ok(html.includes("elef-art") || html.includes("art-"));

  const fragment = executeCli(["render", workDir, "--fragment"]);
  assert.equal(fragment.exitCode, 0, fragment.stderr);
  assert.doesNotMatch(fragment.stdout, /^<!doctype html>/i);
  assert.doesNotMatch(fragment.stdout, /<style\b/i);
  assert.match(fragment.stdout, /class="presentation"/);

  // Document print wrapper classes
  const docFile = path.join(dir, "document.md");
  fs.writeFileSync(docFile, "# Doc Render\n\nParagraph text.\n");
  const docRender = executeCli(["render", docFile]);
  assert.equal(docRender.exitCode, 0);
  assert.ok(docRender.stdout.includes("document-print"));
  assert.ok(docRender.stdout.includes("document-surface"));
  assert.doesNotMatch(docRender.stdout, /<script\b/i);
});

test("add-asset validates magic bytes, supports multiple media types, and refuses clobbering mismatch", (t) => {
  const dir = makeTempDir("elef-unit-assets-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const presDir = path.join(dir, "pres");
  assert.equal(executeCli(["init", presDir]).exitCode, 0);

  for (const [ext, bytes] of [
    ["png", tinyPngBytes(1)],
    ["jpg", tinyJpegBytes(2)],
    ["webp", tinyWebpBytes(3)],
    ["gif", tinyGifBytes(4)],
    ["mp4", tinyMp4Bytes(5)],
  ] as const) {
    const src = path.join(dir, `sample.${ext}`);
    fs.writeFileSync(src, bytes);
    const res = runJson(["add-asset", presDir, src, "--json"]);
    assert.equal(res.exitCode, 0);
    assert.equal(res.payload.extension, ext);
    assert.ok(fs.existsSync(res.payload.storedPath));
  }

  // Spoofed extension rejected via magic bytes
  const fakePng = path.join(dir, "fake.png");
  fs.writeFileSync(fakePng, "not a real png image");
  assert.equal(executeCli(["add-asset", presDir, fakePng]).exitCode, 1);

  // Document rejects mp4
  const docDir = path.join(dir, "doc");
  assert.equal(executeCli(["init", docDir, "--kind", "document"]).exitCode, 0);
  const mp4Src = path.join(dir, "docclip.mp4");
  fs.writeFileSync(mp4Src, tinyMp4Bytes(9));
  const mp4DocRes = executeCli(["add-asset", docDir, mp4Src]);
  assert.equal(mp4DocRes.exitCode, 1);
  assert.match(mp4DocRes.stderr, /document\.md/i);
});

test("syntax --json dynamically reflects @elef/work-model exports", () => {
  const res = runJson(["syntax", "--json"]);
  assert.equal(res.exitCode, 0);
  const payload = res.payload;
  assert.deepEqual(payload.frontMatter.topLevelKeys, METADATA_TOP_LEVEL_KEYS);
  assert.deepEqual(payload.frontMatter.themes, THEME_VALUES);
  assert.deepEqual(payload.frontMatter.typographies, TYPOGRAPHY_VALUES);
  assert.deepEqual(payload.frontMatter.presentationThemes, PRESENTATION_THEMES);
  assert.deepEqual(payload.frontMatter.marginSettingKeys, MARGIN_SETTING_KEYS);
  assert.deepEqual(payload.frontMatter.booleanValues, METADATA_BOOLEAN_VALUES);
  assert.deepEqual(payload.directives.align.horizontal, POSITION_VOCABULARY.horizontal);
  assert.deepEqual(payload.directives.align.vertical, POSITION_VOCABULARY.vertical);
  assert.deepEqual(payload.directives.art.diagnostics, Object.values(ART_DIAGNOSTICS));
});

test("regression guards: cross-boundary dollar prose, single invalid align diagnostic, blockquote math, footnote URI, YAML block scalars, and flag parsing", (t) => {
  const dir = makeTempDir("elef-unit-regressions-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Literal $ across slide boundary or blank paragraph separator is prose, not broken math
  const crossSlide = path.join(dir, "cross-slide.md");
  fs.writeFileSync(crossSlide, "# Slide 1\n\nCompare $a\n\n---\n\n# Slide 2\n\nand b$\n");
  const crossSlideRes = runJson(["check", crossSlide, "--strict", "--json"]);
  assert.equal(crossSlideRes.exitCode, 0, JSON.stringify(crossSlideRes.payload));

  const crossParaDoc = path.join(dir, "cross-para-doc.md");
  fs.writeFileSync(crossParaDoc, "# Heading\n\nPrice $10\n\n## Next\n\nTotal $20\n");
  const crossParaRes = runJson(["check", crossParaDoc, "--kind", "document", "--strict", "--json"]);
  assert.equal(crossParaRes.exitCode, 0, JSON.stringify(crossParaRes.payload));

  // 2. Invalid :::align produces ONE INVALID_ALIGN_TOKEN on its exact line (never a duplicate 1:1 error)
  const alignFile = path.join(dir, "bad-align.md");
  fs.writeFileSync(alignFile, "# Title\n\n:::align{diagonal}\n\nBody text.\n\n---\n\n# Empty\n\n:::align{}\n\nBody.\n");
  const alignRes = runJson(["check", alignFile, "--json"]);
  assert.equal(alignRes.exitCode, 1);
  assert.equal(alignRes.payload.errors.length, 2, JSON.stringify(alignRes.payload.errors));
  assert.equal(alignRes.payload.errors[0].code, "INVALID_ALIGN_TOKEN");
  assert.equal(alignRes.payload.errors[0].line, 3);
  assert.equal(alignRes.payload.errors[1].code, "INVALID_ALIGN_TOKEN");
  assert.equal(alignRes.payload.errors[1].line, 11);

  // 3. Blockquoted display math error deduplicates cleanly (single error with line number)
  const bqFile = path.join(dir, "bq-math.md");
  fs.writeFileSync(bqFile, "> $$\n> \\badMacro\n> $$\n");
  const bqRes = runJson(["check", bqFile, "--json"]);
  assert.equal(bqRes.exitCode, 1);
  assert.equal(bqRes.payload.errors.length, 1, JSON.stringify(bqRes.payload.errors));
  assert.equal(bqRes.payload.errors[0].code, "MATH_ERROR");
  assert.equal(typeof bqRes.payload.errors[0].line, "number");

  // 4. Unsafe media URI inside :::footnote{...} is caught
  const fnFile = path.join(dir, "fn-xss.md");
  fs.writeFileSync(fnFile, "# Slide\n\nBody\n\n:::footnote{![pic](javascript:alert(1))}\n");
  const fnRes = runJson(["check", fnFile, "--json"]);
  assert.equal(fnRes.exitCode, 1);
  assert.ok(fnRes.payload.errors.some((d: { code: string; line: number | null }) => d.code === "UNSAFE_MEDIA_URI" && d.line === 5));

  // 5. YAML block scalar lines on unknown keys do not trigger INVALID_FRONT_MATTER_VALUE
  const yamlFile = path.join(dir, "yaml-block.md");
  fs.writeFileSync(yamlFile, "---\nnotes: |\n  line 1\n  line 2\n---\n\n# Slide\n");
  const yamlRes = runJson(["check", yamlFile, "--json"]);
  assert.equal(yamlRes.exitCode, 0);
  assert.equal(yamlRes.payload.errors.length, 0);
  assert.equal(yamlRes.payload.warnings.length, 1);
  assert.equal(yamlRes.payload.warnings[0].code, "UNKNOWN_FRONT_MATTER_KEY");

  // 6. Code fence remote image doesn't steal line number, and dangling step picks the orphan step
  const fenceFile = path.join(dir, "fence-order.md");
  fs.writeFileSync(
    fenceFile,
    [
      "# Slide",
      "",
      ":::step",
      "Visible revealed bullet",
      "",
      "```md",
      "![in-fence](https://example.com/pic.png)",
      "```",
      "",
      "![real](https://example.com/pic.png)",
      "",
      ":::step",
    ].join("\n")
  );
  const fenceRes = runJson(["check", fenceFile, "--json"]);
  assert.equal(fenceRes.exitCode, 0);
  const remoteWarn = fenceRes.payload.warnings.find((d: { code: string }) => d.code === "REMOTE_IMAGE");
  const stepWarn = fenceRes.payload.warnings.find((d: { code: string }) => d.code === "DANGLING_STEP_DIRECTIVE");
  assert.equal(remoteWarn.line, 10);
  assert.equal(stepWarn.line, 12);

  // 7. --version --json / --json --version envelope and `--` flag termination before `--json`
  const versionRes = runJson(["--version", "--json"]);
  assert.equal(versionRes.exitCode, 0);
  assert.equal(versionRes.payload.schemaVersion, 1);
  assert.equal(versionRes.payload.ok, true);
  assert.equal(versionRes.payload.command, "version");
  assert.equal(runJson(["--json", "--version"]).payload.command, "version");

  const dashDashRes = executeCli(["check", "--", "--json"]);
  assert.equal(dashDashRes.exitCode, 1);
  assert.equal(dashDashRes.stdout, "");
  assert.match(dashDashRes.stderr, /INPUT_NOT_FOUND.*--json/);

  // 8. Nested list/paragraph blockquote display math does not false-fail or duplicate errors
  const nestedBqValid = path.join(dir, "nested-bq-valid.md");
  fs.writeFileSync(nestedBqValid, "- item\n  > $$\n  > \\color\n  > {red}{x}\n  > $$\n\nhello\n> $$\n> \\color\n> {blue}{y}\n> $$\n");
  assert.equal(runJson(["check", nestedBqValid, "--strict", "--json"]).exitCode, 0);

  const nestedBqErr = path.join(dir, "nested-bq-err.md");
  fs.writeFileSync(nestedBqErr, "- item\n  > $$\n  > \\badNested\n  > $$\n");
  const nestedErrRes = runJson(["check", nestedBqErr, "--json"]);
  assert.equal(nestedErrRes.exitCode, 1);
  assert.equal(nestedErrRes.payload.errors.length, 1, JSON.stringify(nestedErrRes.payload.errors));
  assert.equal(nestedErrRes.payload.errors[0].line, 2);

  // 9. Stacked vs dangling :::step directives attribute exact lines (including multiple stacks on a slide)
  const stackedSteps = path.join(dir, "stacked-steps.md");
  fs.writeFileSync(
    stackedSteps,
    "# S\n\n:::step{1}\n\n:::step{2}\n:::step{3}\nOne\n\n---\n\n# S2\n\n:::step{1}\nOne\n\n:::step{2}\n:::step{3}\nTwo\n"
  );
  const stackedRes = runJson(["check", stackedSteps, "--json"]);
  assert.equal(stackedRes.exitCode, 0);
  const danglingStep = stackedRes.payload.warnings.find((d: { code: string }) => d.code === "DANGLING_STEP_DIRECTIVE");
  const conflictSteps = stackedRes.payload.warnings.filter((d: { code: string }) => d.code === "CONFLICTING_STEP_STACK");
  assert.equal(danglingStep.line, 3);
  assert.deepEqual(
    conflictSteps.map((d: { line: number }) => d.line),
    [5, 16]
  );

  // 10. Escaped \![...] ignored and full nested-paren URI captured cleanly
  const escUnsafe = path.join(dir, "esc-unsafe.md");
  fs.writeFileSync(escUnsafe, "\\![lit](javascript:alert(1))\n\n![real](javascript:foo(bar(1)))\n");
  const escUnsafeRes = runJson(["check", escUnsafe, "--json"]);
  assert.equal(escUnsafeRes.exitCode, 1);
  assert.equal(escUnsafeRes.payload.errors.length, 1);
  assert.equal(escUnsafeRes.payload.errors[0].line, 3);
  assert.match(escUnsafeRes.payload.errors[0].message, /javascript:foo\(bar\(1\)\)/);

  // 11. Deeply nested & list-embedded blockquote math + complex step-stack combinations
  const deepBqValid = path.join(dir, "deep-bq-valid.md");
  fs.writeFileSync(
    deepBqValid,
    [
      "> - item",
      ">   > $$",
      ">   > \\color",
      ">   > {red}{x}",
      ">   > $$",
      "",
      "- > $$",
      "  > \\color",
      "  > {blue}{y}",
      "  > $$",
      "",
      "1. > $$",
      "   > \\color",
      "   > {green}{z}",
      "   > $$",
    ].join("\n")
  );
  assert.equal(runJson(["check", deepBqValid, "--strict", "--json"]).exitCode, 0);

  const listBqErr = path.join(dir, "list-bq-err.md");
  fs.writeFileSync(listBqErr, "- > $$\n  > \\badDirect\n  > $$\n");
  const listBqErrRes = runJson(["check", listBqErr, "--json"]);
  assert.equal(listBqErrRes.exitCode, 1);
  assert.equal(listBqErrRes.payload.errors.length, 1);
  assert.equal(listBqErrRes.payload.errors[0].line, 1);

  const complexSteps = path.join(dir, "complex-steps.md");
  fs.writeFileSync(
    complexSteps,
    [
      "# S1",
      "",
      ":::step{1}",
      ":::step{1}",
      "Same label",
      "",
      ":::step{2}",
      ":::step{3}",
      "Conflict",
      "",
      "---",
      "",
      "# S2",
      "",
      ":::step{0}",
      "Zero",
      "",
      ":::step{1}",
      ":::step{2}",
      "",
      ":::step{3}",
      ":::",
      "After bare fence",
    ].join("\n")
  );
  const complexStepsRes = runJson(["check", complexSteps, "--json"]);
  assert.equal(complexStepsRes.exitCode, 1);
  assert.equal(complexStepsRes.payload.errors.length, 1);
  assert.equal(complexStepsRes.payload.errors[0].code, "UNKNOWN_OR_MALFORMED_DIRECTIVE");
  assert.equal(complexStepsRes.payload.errors[0].line, 22);
  const complexConflictLines = complexStepsRes.payload.warnings
    .filter((d: { code: string }) => d.code === "CONFLICTING_STEP_STACK")
    .map((d: { line: number }) => d.line);
  const complexDanglingLines = complexStepsRes.payload.warnings
    .filter((d: { code: string }) => d.code === "DANGLING_STEP_DIRECTIVE")
    .map((d: { line: number }) => d.line);
  assert.deepEqual(complexConflictLines, [7, 18]);
  assert.deepEqual(complexDanglingLines, [18, 21]);

  // 12. Transparent directives & HTML comments preserve :::step stack binding parity
  for (const [snippet, expectedDanglingLine] of [
    [":::step{1}\n:::step{bad}\nBlock\n\n:::step{2}\n", 5],
    [":::step{1}\n:::align{center bogus}\nBlock\n\n:::step{2}\n", 5],
    [":::step{1}\n:::align{left right}\nBlock\n\n:::step{2}\n", 5],
    [":::step{1}\n<!-- comment -->\n:::step{2}\nBlock\n\n:::step{3}\n", 6],
    [":::step{1}\n<!-- multi\nline -->\nBlock\n\n:::step{2}\n", 6],
  ] as const) {
    const f = path.join(dir, `transparent-${expectedDanglingLine}-${Math.random().toString(36).slice(2)}.md`);
    fs.writeFileSync(f, snippet);
    const out = runJson(["check", f, "--json"]);
    const dLine = out.payload.warnings.find((d: { code: string }) => d.code === "DANGLING_STEP_DIRECTIVE")?.line;
    assert.equal(dLine, expectedDanglingLine, `Failed for snippet:\n${snippet}\ngot: ${JSON.stringify(out.payload)}`);
  }
});
