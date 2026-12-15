import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";

export function findRepoRoot(): string {
  if (process.env.ELEF_REPO_ROOT) {
    return process.env.ELEF_REPO_ROOT;
  }
  return path.resolve(process.cwd());
}

export function binElefPath(): string {
  return path.join(findRepoRoot(), "bin", "elef");
}

// Valid minimal binary magic headers constructed in memory so zero raster
// fixtures need to be committed to the repository.
export function tinyPngBytes(label = 0): Buffer {
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, label & 0xff,
  ]);
}

export function tinyJpegBytes(label = 0): Buffer {
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, label & 0xff]);
}

export function tinyWebpBytes(label = 0): Buffer {
  return Buffer.from([
    0x52, 0x49, 0x46, 0x46,
    0x10, 0x00, 0x00, 0x00,
    0x57, 0x45, 0x42, 0x50,
    0x56, 0x50, 0x38, label & 0xff,
  ]);
}

export function tinyGifBytes(label = 0): Buffer {
  return Buffer.concat([Buffer.from("GIF89a", "ascii"), Buffer.from([1, 0, 1, 0, 0, label & 0xff])]);
}

export function tinyMp4Bytes(label = 0): Buffer {
  return Buffer.from([
    0x00, 0x00, 0x00, 0x18,
    0x66, 0x74, 0x79, 0x70, // ftyp
    0x69, 0x73, 0x6f, 0x6d, // isom
    0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d,
    0x6d, 0x70, 0x34, label & 0xff,
  ]);
}

export function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

export function makeTempDir(prefix = "elef-cli-test-"): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function runCliSubprocess(
  args: readonly string[],
  options: {
    executable?: string;
    cwd?: string;
    input?: string | Buffer;
    env?: NodeJS.ProcessEnv;
  } = {}
): SpawnSyncReturns<string> {
  return spawnSync(options.executable ?? binElefPath(), [...args], {
    cwd: options.cwd ?? findRepoRoot(),
    input: options.input,
    encoding: "utf8",
    env: {
      ...process.env,
      ...options.env,
    },
  });
}
