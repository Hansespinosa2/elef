import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  findRepoRoot,
  makeTempDir,
  runCliSubprocess,
  sha256Hex,
  tinyJpegBytes,
  tinyMp4Bytes,
  tinyPngBytes,
} from "./helpers.js";

function runLocalStoreProbe(args: readonly string[]): unknown {
  const repoRoot = findRepoRoot();
  const res = spawnSync(
    "cargo",
    [
      "run",
      "--quiet",
      "--manifest-path",
      path.join(repoRoot, "Cargo.toml"),
      "-p",
      "local-store",
      "--locked",
      "--example",
      "cli_roundtrip_probe",
      "--",
      ...args,
    ],
    {
      cwd: repoRoot,
      encoding: "utf8",
    }
  );
  assert.equal(res.status, 0, `cli_roundtrip_probe failed:\n${res.stderr}\n${res.stdout}`);
  return JSON.parse(res.stdout);
}

test("CLI-created work folders and assets round-trip through Desktop local-store", (t) => {
  const libraryDir = makeTempDir("elef-interop-cli-to-rust-");
  const rawAssetsDir = makeTempDir("elef-interop-assets-");
  t.after(() => {
    fs.rmSync(libraryDir, { recursive: true, force: true });
    fs.rmSync(rawAssetsDir, { recursive: true, force: true });
  });

  // 1. Presentation with PNG + MP4 assets
  const presDir = path.join(libraryDir, "Launch Deck");
  const initPres = runCliSubprocess([
    "init",
    presDir,
    "--kind",
    "presentation",
    "--title",
    "Launch Deck",
    "--theme",
    "dark",
    "--typography",
    "modern",
  ]);
  assert.equal(initPres.status, 0, initPres.stderr);

  const pngBytes = tinyPngBytes(7);
  const pngPath = path.join(rawAssetsDir, "hero.png");
  fs.writeFileSync(pngPath, pngBytes);
  const mp4Bytes = tinyMp4Bytes(9);
  const mp4Path = path.join(rawAssetsDir, "clip.mp4");
  fs.writeFileSync(mp4Path, mp4Bytes);

  const addPng = runCliSubprocess(["add-asset", presDir, pngPath, "--fit", "cover", "--json"]);
  assert.equal(addPng.status, 0, addPng.stderr);
  const pngMeta = JSON.parse(addPng.stdout) as { digest: string; snippet: string };
  assert.ok(pngMeta.snippet.includes(`elef-asset:${pngMeta.digest}`));

  const addMp4 = runCliSubprocess(["add-asset", presDir, mp4Path, "--json"]);
  assert.equal(addMp4.status, 0, addMp4.stderr);
  const mp4Meta = JSON.parse(addMp4.stdout) as { digest: string; snippet: string };
  assert.ok(mp4Meta.snippet.includes(`elef-asset:${mp4Meta.digest}`));

  fs.appendFileSync(
    path.join(presDir, "presentation.md"),
    `\n---\n\n${pngMeta.snippet}\n\n${mp4Meta.snippet}\n`
  );

  // 2. Document with JPEG asset
  const docDir = path.join(libraryDir, "Design Note");
  const initDoc = runCliSubprocess(["init", docDir, "--kind", "document", "--title", "Design Note"]);
  assert.equal(initDoc.status, 0, initDoc.stderr);

  const jpgBytes = tinyJpegBytes(3);
  const jpgPath = path.join(rawAssetsDir, "photo.jpg");
  fs.writeFileSync(jpgPath, jpgBytes);
  const addJpg = runCliSubprocess(["add-asset", docDir, jpgPath, "--json"]);
  assert.equal(addJpg.status, 0, addJpg.stderr);
  const jpgMeta = JSON.parse(addJpg.stdout) as { digest: string; snippet: string };
  assert.ok(jpgMeta.snippet.includes(`elef-asset:${jpgMeta.digest}`));
  fs.appendFileSync(path.join(docDir, "document.md"), `\n${jpgMeta.snippet}\n`);

  // Verify CLI strict check passes on both before inspecting in Rust.
  assert.equal(runCliSubprocess(["check", presDir, "--strict"]).status, 0);
  assert.equal(runCliSubprocess(["check", docDir, "--strict"]).status, 0);

  const inspected = runLocalStoreProbe(["inspect", libraryDir]) as {
    works: Array<{
      id: string;
      name: string;
      kind: string;
      source_file: string;
      warnings: string[];
      notices: string[];
      manifest_id: string | null;
      manifest_schema_version: number | null;
      assets: Array<{
        digest: string;
        content_type: string;
        size: number;
        read_content_type: string;
        read_bytes: number;
      }>;
    }>;
  };

  assert.equal(inspected.works.length, 2);
  const byName = new Map(inspected.works.map((w) => [w.name, w]));

  const pres = byName.get("Launch Deck");
  assert.ok(pres);
  assert.equal(pres.kind, "presentation");
  assert.equal(pres.source_file, "presentation.md");
  assert.deepEqual(pres.warnings, []);
  assert.deepEqual(pres.notices, []);
  assert.equal(pres.manifest_schema_version, 1);
  assert.equal(pres.id, pres.manifest_id);
  assert.equal(pres.assets.length, 2);
  const presAssets = new Map(pres.assets.map((a) => [a.digest, a]));
  assert.deepEqual(presAssets.get(sha256Hex(pngBytes)), {
    digest: pngMeta.digest,
    content_type: "image/png",
    size: pngBytes.length,
    read_content_type: "image/png",
    read_bytes: pngBytes.length,
  });
  assert.deepEqual(presAssets.get(sha256Hex(mp4Bytes)), {
    digest: mp4Meta.digest,
    content_type: "video/mp4",
    size: mp4Bytes.length,
    read_content_type: "video/mp4",
    read_bytes: mp4Bytes.length,
  });

  const doc = byName.get("Design Note");
  assert.ok(doc);
  assert.equal(doc.kind, "document");
  assert.equal(doc.source_file, "document.md");
  assert.deepEqual(doc.warnings, []);
  assert.deepEqual(doc.notices, []);
  assert.equal(doc.assets.length, 1);
  assert.equal(doc.assets[0]?.digest, jpgMeta.digest);
  assert.equal(doc.assets[0]?.read_content_type, "image/jpeg");
  assert.equal(doc.assets[0]?.read_bytes, jpgBytes.length);
});

test("Desktop local-store work folders and assets validate and render cleanly in CLI", (t) => {
  const libraryDir = makeTempDir("elef-interop-rust-to-cli-");
  const scratch = makeTempDir("elef-interop-rust-assets-");
  t.after(() => {
    fs.rmSync(libraryDir, { recursive: true, force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  const pngBytes = tinyPngBytes(19);
  const pngPath = path.join(scratch, "desktop.png");
  fs.writeFileSync(pngPath, pngBytes);

  const created = runLocalStoreProbe([
    "create",
    libraryDir,
    "From Desktop",
    "presentation",
    pngPath,
    "contain",
  ]) as {
    id: string;
    name: string;
    source_file: string;
    asset_digest: string;
    source_markdown: string;
    content_type: string;
  };

  assert.equal(created.content_type, "image/png");
  const workDir = path.join(libraryDir, "From Desktop");
  fs.appendFileSync(path.join(workDir, created.source_file), `\n---\n\n${created.source_markdown}\n`);

  const checkRes = runCliSubprocess(["check", workDir, "--strict", "--json"]);
  assert.equal(checkRes.status, 0, checkRes.stdout + checkRes.stderr);
  const checkPayload = JSON.parse(checkRes.stdout);
  assert.equal(checkPayload.ok, true);
  assert.equal(checkPayload.summary.errorCount, 0);
  assert.equal(checkPayload.summary.warningCount, 0);

  const renderRes = runCliSubprocess(["render", workDir]);
  assert.equal(renderRes.status, 0, renderRes.stderr);
  assert.ok(renderRes.stdout.includes(`data:image/png;base64,${pngBytes.toString("base64")}`));
});
