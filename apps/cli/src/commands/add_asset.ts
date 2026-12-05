import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { EXIT_OK, MAX_ASSET_BYTES, MAX_FILENAME_BYTES } from "../constants.js";
import { writeJson } from "../format.js";
import { CliRuntimeError } from "../types.js";
import {
  checkAssetQuota,
  chooseSourceFile,
  detectAssetType,
  escapeMarkdownAltText,
  markdownAltText,
  readRegularFileLimited,
  sha256Hex,
  stripTrailingSeparators,
} from "../work_folder.js";

export interface AddAssetCommandOptions {
  readonly workDir: string;
  readonly file: string;
  readonly fit: "contain" | "cover";
  readonly alt?: string;
  readonly json: boolean;
}

function persistAssetNoClobber(imagesDir: string, storedPath: string, bytes: Buffer, digest: string): void {
  try {
    const existingStat = fs.lstatSync(storedPath);
    if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
      throw new CliRuntimeError("PATH_REJECTED", `Target asset path is a symlink or non-regular file: ${storedPath}`);
    }
    const existingBytes = readRegularFileLimited(storedPath, MAX_ASSET_BYTES, storedPath);
    if (sha256Hex(existingBytes) !== digest) {
      throw new CliRuntimeError("CORRUPT_ASSET", `Existing asset digest mismatch at ${storedPath}.`);
    }
    return;
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== "ENOENT") {
      if (error instanceof CliRuntimeError) throw error;
      throw new CliRuntimeError("UNREADABLE_MEDIA", `Cannot inspect asset destination: ${err.message}`);
    }
  }

  checkAssetQuota(imagesDir, bytes.length);

  const tempPath = path.join(imagesDir, `.elef-asset-${crypto.randomUUID()}.tmp`);
  let fd: number | null = null;
  try {
    fd = fs.openSync(tempPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o644);
    fs.writeSync(fd, bytes, 0, bytes.byteLength);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    try {
      fs.linkSync(tempPath, storedPath);
    } catch (linkError) {
      const err = linkError as NodeJS.ErrnoException;
      if (err.code === "EEXIST") {
        const existingBytes = readRegularFileLimited(storedPath, MAX_ASSET_BYTES, storedPath);
        if (sha256Hex(existingBytes) !== digest) {
          throw new CliRuntimeError("CORRUPT_ASSET", `Concurrent asset digest mismatch at ${storedPath}.`);
        }
      } else if (err.code === "EPERM" || err.code === "ENOTSUP") {
        const outFd = fs.openSync(storedPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o644);
        try {
          fs.writeSync(outFd, bytes, 0, bytes.byteLength);
          fs.fsyncSync(outFd);
        } finally {
          fs.closeSync(outFd);
        }
      } else {
        throw linkError;
      }
    }
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tempPath); } catch {}
  }

  try {
    const dirFd = fs.openSync(imagesDir, fs.constants.O_RDONLY);
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } catch {
    // Directory fsync is best-effort.
  }
}

export function runAddAssetCommand(options: AddAssetCommandOptions): {
  exitCode: number;
  stdout: string;
  stderr: string;
} {
  const cleanWorkDir = options.workDir ? stripTrailingSeparators(options.workDir) : "";
  const cleanFile = options.file ? stripTrailingSeparators(options.file) : "";

  if (!cleanWorkDir || !cleanFile) {
    throw new CliRuntimeError("INVALID_INPUT", "Work folder and asset file paths cannot be empty.");
  }

  let workStat: fs.Stats;
  try {
    workStat = fs.lstatSync(cleanWorkDir);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      throw new CliRuntimeError("INPUT_NOT_FOUND", `Work folder not found: ${cleanWorkDir}`);
    }
    throw new CliRuntimeError("UNREADABLE_INPUT", `Cannot inspect work folder: ${err.message}`);
  }
  if (workStat.isSymbolicLink() || !workStat.isDirectory()) {
    throw new CliRuntimeError("PATH_REJECTED", `Work folder must be a regular non-symlink directory: ${cleanWorkDir}`);
  }

  const canonicalWork = fs.realpathSync(cleanWorkDir);
  const { sourceFile, symlinkedMarkdownFiles } = chooseSourceFile(canonicalWork);
  if (!sourceFile) {
    if (symlinkedMarkdownFiles.length > 0) {
      throw new CliRuntimeError("SYMLINK_REJECTED", `Symlinked source file is not allowed in work folder: ${cleanWorkDir}`);
    }
    throw new CliRuntimeError("MISSING_SOURCE_FILE", `Work folder has no top-level .md file: ${cleanWorkDir}`);
  }

  const leafName = path.basename(cleanFile);
  if (Buffer.byteLength(leafName, "utf8") > MAX_FILENAME_BYTES) {
    throw new CliRuntimeError("INVALID_INPUT", `Asset filename exceeds ${MAX_FILENAME_BYTES} bytes.`);
  }

  const bytes = readRegularFileLimited(cleanFile, MAX_ASSET_BYTES, options.file);
  if (bytes.length === 0) {
    throw new CliRuntimeError("INVALID_ASSET", `Asset file is empty (0 bytes): ${options.file}`);
  }

  const detected = detectAssetType(bytes);
  if (!detected) {
    throw new CliRuntimeError(
      "UNSUPPORTED_MEDIA",
      `Unsupported or unrecognized asset file format (magic bytes rejected): ${options.file}`
    );
  }

  if (detected.contentType === "video/mp4" && sourceFile === "document.md") {
    throw new CliRuntimeError(
      "MP4_IN_DOCUMENT",
      "MP4 video assets cannot be added to document.md (presentations only)."
    );
  }

  const imagesDir = path.join(canonicalWork, "images");
  let imagesExists = false;
  try {
    const imagesStat = fs.lstatSync(imagesDir);
    if (imagesStat.isSymbolicLink() || !imagesStat.isDirectory()) {
      throw new CliRuntimeError("PATH_REJECTED", "Work folder images entry must be a regular directory.");
    }
    imagesExists = true;
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== "ENOENT") {
      if (error instanceof CliRuntimeError) throw error;
      throw new CliRuntimeError("UNREADABLE_MEDIA", `Cannot inspect images directory: ${err.message}`);
    }
  }
  if (!imagesExists) {
    fs.mkdirSync(imagesDir);
  }

  const canonicalImages = fs.realpathSync(imagesDir);
  if (path.dirname(canonicalImages) !== canonicalWork) {
    throw new CliRuntimeError("PATH_REJECTED", "Work folder images directory escapes work folder.");
  }

  const digest = sha256Hex(bytes);
  const assetFileName = `${digest}.${detected.extension}`;
  const storedPath = path.join(canonicalImages, assetFileName);
  persistAssetNoClobber(canonicalImages, storedPath, bytes, digest);

  const alt = options.alt !== undefined ? escapeMarkdownAltText(options.alt) : markdownAltText(leafName);
  const snippet = `![${alt}](elef-asset:${digest} "fit:${options.fit}")`;

  const payload = {
    schemaVersion: 1,
    command: "add-asset",
    ok: true,
    digest,
    contentType: detected.contentType,
    extension: detected.extension,
    bytes: bytes.length,
    fit: options.fit,
    alt,
    assetPath: `images/${assetFileName}`,
    storedPath,
    snippet,
  };

  const stdout = options.json ? writeJson(payload) : `${snippet}\n`;
  return { exitCode: EXIT_OK, stdout, stderr: "" };
}
