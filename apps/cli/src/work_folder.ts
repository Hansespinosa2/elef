import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { extractFirstMarkdownHeading, type LinkableDocument } from "@elef/work-model";
import {
  ASSET_TYPES,
  MANIFEST_FILE,
  MANIFEST_SCHEMA_VERSION,
  MAX_ASSET_BYTES,
  MAX_ASSET_ENTRIES,
  MAX_MANIFEST_BYTES,
  MAX_SOURCE_BYTES,
  MAX_WORK_FOLDER_MEDIA_BYTES,
  SHA256_PATTERN,
  UUID_PATTERN,
} from "./constants.js";
import { CliRuntimeError, type WorkKind } from "./types.js";

export interface DetectedAssetType {
  readonly extension: string;
  readonly contentType: string;
}

export interface ManifestReadResult {
  readonly present: boolean;
  readonly id: string | null;
  readonly schemaVersion: number | null;
  readonly valid: boolean;
  readonly error: string | null;
  readonly newerVersionWarning: string | null;
}

export interface SourceSelectionResult {
  readonly sourceFile: string | null;
  readonly symlinkedMarkdownFiles: readonly string[];
}

export interface ResolvedAssetBytes {
  readonly bytes: Buffer;
  readonly extension: string;
  readonly contentType: string;
  readonly digest: string;
  readonly storedPath: string;
}

export function stripTrailingSeparators(rawPath: string): string {
  let clean = rawPath.replace(/\/+$/, "");
  while (clean.endsWith("/.") && clean.length >= 2) {
    clean = clean.slice(0, -2).replace(/\/+$/, "");
  }
  if (rawPath.startsWith("/") && !clean) return "/";
  return clean || rawPath;
}

export function writeAllSync(fd: number, content: Uint8Array): void {
  let offset = 0;
  while (offset < content.byteLength) {
    const written = fs.writeSync(fd, content, offset, content.byteLength - offset);
    if (written <= 0) {
      throw new CliRuntimeError("WRITE_FAILED", "Short write while writing file.");
    }
    offset += written;
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function openNoFollowFlags(): number {
  let flags = fs.constants.O_RDONLY;
  if (typeof fs.constants.O_NOFOLLOW === "number") flags |= fs.constants.O_NOFOLLOW;
  if (typeof fs.constants.O_NONBLOCK === "number") flags |= fs.constants.O_NONBLOCK;
  return flags;
}

export function readRegularFileLimited(filePath: string, maxBytes: number, label = filePath): Buffer {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      throw new CliRuntimeError("FILE_NOT_FOUND", `Input file not found: ${label}`);
    }
    throw new CliRuntimeError("UNREADABLE_INPUT", `Cannot access ${label}: ${err.message}`);
  }

  if (stat.isSymbolicLink()) {
    throw new CliRuntimeError("SYMLINK_REJECTED", `Symlinked input is not allowed: ${label}`);
  }
  if (!stat.isFile()) {
    throw new CliRuntimeError("UNREADABLE_INPUT", `Input must be a regular file: ${label}`);
  }
  if (stat.size > maxBytes) {
    throw new CliRuntimeError(
      "INPUT_TOO_LARGE",
      `Input exceeds ${Math.floor(maxBytes / (1024 * 1024))} MiB limit (${stat.size} bytes): ${label}`
    );
  }

  let fd: number;
  try {
    fd = fs.openSync(filePath, openNoFollowFlags());
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ELOOP") {
      throw new CliRuntimeError("SYMLINK_REJECTED", `Symlinked input is not allowed: ${label}`);
    }
    throw new CliRuntimeError("UNREADABLE_INPUT", `Cannot open ${label}: ${err.message}`);
  }

  try {
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new CliRuntimeError("UNREADABLE_INPUT", `Input must be a regular file: ${label}`);
    }
    const chunks: Buffer[] = [];
    const chunkSize = 64 * 1024;
    let total = 0;
    while (true) {
      const buf = Buffer.allocUnsafe(chunkSize);
      const bytesRead = fs.readSync(fd, buf, 0, chunkSize, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new CliRuntimeError(
          "INPUT_TOO_LARGE",
          `Input exceeds ${Math.floor(maxBytes / (1024 * 1024))} MiB limit: ${label}`
        );
      }
      chunks.push(bytesRead === chunkSize ? buf : buf.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total);
  } finally {
    fs.closeSync(fd);
  }
}

export function decodeUtf8Strict(bytes: Uint8Array, label: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new CliRuntimeError("INVALID_UTF8", `Input is not valid UTF-8 text: ${label}`);
  }
}

export function sourceFileKey(name: string): readonly [number, number, string, string] {
  const lower = name.toLowerCase();
  const preferred = lower === "presentation.md" ? 0 : lower === "document.md" ? 1 : 2;
  const charCount = [...name].length;
  return [preferred, charCount, lower, name];
}

function compareSourceFileKeys(left: string, right: string): number {
  const a = sourceFileKey(left);
  const b = sourceFileKey(right);
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  if (a[2] !== b[2]) return a[2] < b[2] ? -1 : 1;
  if (a[3] !== b[3]) return a[3] < b[3] ? -1 : 1;
  return 0;
}

function isTopLevelMarkdownName(name: string): boolean {
  if (name.startsWith(".")) return false;
  const dot = name.lastIndexOf(".");
  return dot > 0 && name.slice(dot + 1).toLowerCase() === "md";
}

export function chooseSourceFile(workFolderPath: string): SourceSelectionResult {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(workFolderPath, { withFileTypes: true });
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    throw new CliRuntimeError("UNREADABLE_INPUT", `Cannot read folder ${workFolderPath}: ${err.message}`);
  }

  const candidates: string[] = [];
  const symlinkedMarkdownFiles: string[] = [];

  for (const entry of entries) {
    if (!isTopLevelMarkdownName(entry.name)) continue;
    if (entry.isSymbolicLink()) {
      symlinkedMarkdownFiles.push(entry.name);
      continue;
    }
    if (entry.isFile()) {
      candidates.push(entry.name);
    }
  }

  candidates.sort(compareSourceFileKeys);
  symlinkedMarkdownFiles.sort(compareSourceFileKeys);
  return {
    sourceFile: candidates[0] ?? null,
    symlinkedMarkdownFiles,
  };
}

export function inferKindFromSourceFile(sourceFile: string): WorkKind {
  return sourceFile === "document.md" ? "document" : "presentation";
}

export function validateWorkFolderName(name: string): boolean {
  const trimmed = name.trim();
  return (
    trimmed.length > 0 &&
    trimmed === name &&
    name !== "." &&
    name !== ".." &&
    !name.startsWith(".") &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("\0")
  );
}

function isReservedDeviceName(name: string): boolean {
  const stem = (name.split(".")[0] ?? "").toUpperCase();
  if (stem === "CON" || stem === "PRN" || stem === "AUX" || stem === "NUL") return true;
  if (stem.length === 4 && (stem.startsWith("COM") || stem.startsWith("LPT"))) {
    const digit = stem[3];
    return digit !== undefined && digit >= "1" && digit <= "9";
  }
  return false;
}

export function workFolderNameWarnings(name: string): string[] {
  if (
    /[/\\:*?"<>|]/.test(name) ||
    name.endsWith(".") ||
    name.endsWith(" ") ||
    isReservedDeviceName(name)
  ) {
    return ["This folder name may not work on every supported filesystem."];
  }
  return [];
}

export function readAndValidateManifest(workFolderPath: string): ManifestReadResult {
  const manifestPath = path.join(workFolderPath, MANIFEST_FILE);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(manifestPath);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      return {
        present: false,
        id: null,
        schemaVersion: null,
        valid: true,
        error: null,
        newerVersionWarning: null,
      };
    }
    return {
      present: true,
      id: null,
      schemaVersion: null,
      valid: false,
      error: `Cannot inspect ${MANIFEST_FILE}: ${err.message}`,
      newerVersionWarning: null,
    };
  }

  if (stat.isSymbolicLink() || !stat.isFile()) {
    return {
      present: true,
      id: null,
      schemaVersion: null,
      valid: false,
      error: `${MANIFEST_FILE} must be a regular non-symlink file.`,
      newerVersionWarning: null,
    };
  }

  let rawBytes: Buffer;
  try {
    rawBytes = readRegularFileLimited(manifestPath, MAX_MANIFEST_BYTES, MANIFEST_FILE);
  } catch (error) {
    return {
      present: true,
      id: null,
      schemaVersion: null,
      valid: false,
      error: error instanceof Error ? error.message : String(error),
      newerVersionWarning: null,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeUtf8Strict(rawBytes, MANIFEST_FILE));
  } catch (error) {
    return {
      present: true,
      id: null,
      schemaVersion: null,
      valid: false,
      error: `Invalid JSON in ${MANIFEST_FILE}: ${error instanceof Error ? error.message : String(error)}`,
      newerVersionWarning: null,
    };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      present: true,
      id: null,
      schemaVersion: null,
      valid: false,
      error: `${MANIFEST_FILE} must be a JSON object.`,
      newerVersionWarning: null,
    };
  }

  const record = parsed as Record<string, unknown>;
  const id = record.id;
  const schemaVersion = record.schema_version;

  if (typeof id !== "string" || !UUID_PATTERN.test(id)) {
    return {
      present: true,
      id: null,
      schemaVersion: typeof schemaVersion === "number" ? schemaVersion : null,
      valid: false,
      error: `${MANIFEST_FILE} requires a valid UUID "id" string.`,
      newerVersionWarning: null,
    };
  }

  if (
    typeof schemaVersion !== "number" ||
    !Number.isInteger(schemaVersion) ||
    schemaVersion < 1 ||
    schemaVersion > 0xffffffff
  ) {
    return {
      present: true,
      id,
      schemaVersion: null,
      valid: false,
      error: `${MANIFEST_FILE} requires an integer "schema_version" >= 1.`,
      newerVersionWarning: null,
    };
  }

  const newerVersionWarning =
    schemaVersion > MANIFEST_SCHEMA_VERSION
      ? `This Work uses a newer Elef folder format (schema_version ${schemaVersion}); known fields were read.`
      : null;

  return {
    present: true,
    id,
    schemaVersion,
    valid: true,
    error: null,
    newerVersionWarning,
  };
}

export function detectAssetType(bytes: Uint8Array): DetectedAssetType | null {
  if (
    bytes.length >= 8 &&
    Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return { extension: "png", contentType: "image/png" };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { extension: "jpg", contentType: "image/jpeg" };
  }
  if (
    bytes.length >= 6 &&
    (Buffer.from(bytes.subarray(0, 6)).toString("ascii") === "GIF87a" ||
      Buffer.from(bytes.subarray(0, 6)).toString("ascii") === "GIF89a")
  ) {
    return { extension: "gif", contentType: "image/gif" };
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return { extension: "bmp", contentType: "image/bmp" };
  }
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))
  ) {
    return { extension: "tif", contentType: "image/tiff" };
  }
  if (
    bytes.length >= 12 &&
    Buffer.from(bytes.subarray(0, 4)).toString("ascii") === "RIFF" &&
    Buffer.from(bytes.subarray(8, 12)).toString("ascii") === "WEBP"
  ) {
    return { extension: "webp", contentType: "image/webp" };
  }
  if (bytes.length >= 12 && Buffer.from(bytes.subarray(4, 8)).toString("ascii") === "ftyp") {
    const brand = Buffer.from(bytes.subarray(8, Math.min(bytes.length, 32))).toString("latin1").toLowerCase();
    if (brand.includes("avif") || brand.includes("avis")) {
      return { extension: "avif", contentType: "image/avif" };
    }
    if (["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"].some((tag) => brand.includes(tag))) {
      return { extension: "heic", contentType: "image/heic" };
    }
    if (brand.includes("isom") || brand.includes("mp41") || brand.includes("mp42")) {
      return { extension: "mp4", contentType: "video/mp4" };
    }
  }
  return null;
}

export function escapeMarkdownAltText(raw: string): string {
  const cleaned = [...raw]
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code >= 0x20 && code !== 0x7f;
    })
    .slice(0, 255)
    .join("")
    .trim();
  return cleaned
    .replaceAll("\\", "\\\\")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]");
}

export function markdownAltText(filename: string): string {
  const leaf = filename.split(/[/\\]/).pop() || "image";
  const lastDot = leaf.lastIndexOf(".");
  const stem = lastDot > 0 && lastDot < leaf.length - 1 ? leaf.slice(0, lastDot) : leaf;
  const escaped = escapeMarkdownAltText(stem);
  return escaped || "image";
}

export function checkAssetQuota(imagesDir: string, additionalBytes: number): void {
  const pending = [imagesDir];
  let totalBytes = additionalBytes;
  let entries = 0;

  while (pending.length > 0) {
    const dir = pending.pop();
    if (!dir) continue;
    for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, dirent.name);
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        throw new CliRuntimeError("PATH_REJECTED", `Symlinked entry inside images directory is not allowed: ${fullPath}`);
      }
      if (stat.isDirectory()) {
        entries += 1;
        if (entries >= MAX_ASSET_ENTRIES) {
          throw new CliRuntimeError("QUOTA_EXCEEDED", `Work folder exceeds maximum asset entry limit (${MAX_ASSET_ENTRIES}).`);
        }
        pending.push(fullPath);
        continue;
      }
      if (!stat.isFile()) {
        throw new CliRuntimeError("PATH_REJECTED", `Non-regular file inside images directory is not allowed: ${fullPath}`);
      }
      entries += 1;
      if (entries >= MAX_ASSET_ENTRIES) {
        throw new CliRuntimeError("QUOTA_EXCEEDED", `Work folder exceeds maximum asset entry limit (${MAX_ASSET_ENTRIES}).`);
      }
      totalBytes += stat.size;
      if (totalBytes > MAX_WORK_FOLDER_MEDIA_BYTES) {
        throw new CliRuntimeError(
          "QUOTA_EXCEEDED",
          `Work folder media exceeds ${Math.floor(MAX_WORK_FOLDER_MEDIA_BYTES / (1024 * 1024))} MiB limit.`
        );
      }
    }
  }
}

export function writeFileAtomic(targetPath: string, content: Uint8Array, prefix = ".elef-write-"): void {
  const parent = path.dirname(targetPath);
  try {
    const existing = fs.lstatSync(targetPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new CliRuntimeError("PATH_REJECTED", `Target path is a symlink or non-regular file: ${targetPath}`);
    }
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== "ENOENT") throw error;
  }

  const tempPath = path.join(parent, `${prefix}${crypto.randomUUID()}.tmp`);
  let fd: number | null = null;
  try {
    fd = fs.openSync(tempPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o644);
    writeAllSync(fd, content);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tempPath, targetPath);
  } catch (error) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tempPath); } catch {}
    throw error;
  }
  try {
    const dirFd = fs.openSync(parent, fs.constants.O_RDONLY);
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } catch {
    // Directory fsync is best-effort on filesystems that disallow O_RDONLY dir fsync.
  }
}

function validateNonSymlinkImagesDir(workDir: string): string | null {
  const imagesDir = path.join(workDir, "images");
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(imagesDir);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") return null;
    throw new CliRuntimeError("UNREADABLE_MEDIA", `Cannot access images directory: ${err.message}`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new CliRuntimeError("PATH_REJECTED", `Work folder images entry must be a regular directory.`);
  }
  const canonicalWork = fs.realpathSync(workDir);
  const canonicalImages = fs.realpathSync(imagesDir);
  if (path.dirname(canonicalImages) !== canonicalWork) {
    throw new CliRuntimeError("PATH_REJECTED", `images directory escapes work folder.`);
  }
  return canonicalImages;
}

export function resolveElefAsset(workDir: string, digestInput: string): ResolvedAssetBytes {
  if (!SHA256_PATTERN.test(digestInput)) {
    throw new CliRuntimeError("INVALID_ASSET_REF", `Invalid elef-asset digest: ${digestInput}`);
  }
  const digest = digestInput.toLowerCase();
  const canonicalImages = validateNonSymlinkImagesDir(workDir);
  if (!canonicalImages) {
    throw new CliRuntimeError("MISSING_ASSET", `Missing asset for elef-asset:${digest} (no images directory)`);
  }

  for (const [ext, expectedMime] of ASSET_TYPES) {
    const candidate = path.join(canonicalImages, `${digest}.${ext}`);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(candidate);
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === "ENOENT") continue;
      throw new CliRuntimeError("UNREADABLE_MEDIA", `Cannot inspect asset ${candidate}: ${err.message}`);
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new CliRuntimeError("PATH_REJECTED", `Symlinked or non-regular asset file: images/${digest}.${ext}`);
    }
    const bytes = readRegularFileLimited(candidate, MAX_ASSET_BYTES, `images/${digest}.${ext}`);
    if (sha256Hex(bytes) !== digest) {
      throw new CliRuntimeError("CORRUPT_ASSET", `Asset digest mismatch for images/${digest}.${ext}`);
    }
    const detected = detectAssetType(bytes);
    if (!detected || detected.contentType !== expectedMime) {
      throw new CliRuntimeError("INVALID_ASSET_BYTES", `Invalid or mismatched media bytes in images/${digest}.${ext}`);
    }
    return {
      bytes,
      extension: detected.extension,
      contentType: detected.contentType,
      digest,
      storedPath: candidate,
    };
  }

  throw new CliRuntimeError("MISSING_ASSET", `Missing asset file for elef-asset:${digest}`);
}

export function resolveLocalImagePath(workDir: string, rawRef: string): ResolvedAssetBytes {
  let decoded = rawRef;
  try {
    decoded = decodeURIComponent(rawRef);
  } catch {
    throw new CliRuntimeError("INVALID_MEDIA_PATH", `Malformed media path encoding: ${rawRef}`);
  }

  for (const candidate of [rawRef, decoded]) {
    if (/[\u0000-\u001f\u007f]/.test(candidate) || candidate.includes("\\")) {
      throw new CliRuntimeError("ESCAPING_MEDIA_PATH", `Unsafe local media path: ${rawRef}`);
    }
  }

  const segments = decoded.split("/");
  if (
    segments.length < 2 ||
    segments[0] !== "images" ||
    segments.some((seg) => !seg || seg === "." || seg === "..")
  ) {
    if (
      decoded.startsWith("/") ||
      segments.includes("..") ||
      /^file:/i.test(decoded)
    ) {
      throw new CliRuntimeError("ESCAPING_MEDIA_PATH", `Escaping local media path is not allowed: ${rawRef}`);
    }
    throw new CliRuntimeError(
      "INVALID_MEDIA_PATH",
      `Local media path must reside under images/ or use elef-asset:<sha256>: ${rawRef}`
    );
  }

  const canonicalImages = validateNonSymlinkImagesDir(workDir);
  if (!canonicalImages) {
    throw new CliRuntimeError("MISSING_MEDIA", `Missing local media file: ${rawRef}`);
  }

  let current = canonicalImages;
  const relSegments = segments.slice(1);
  for (let index = 0; index < relSegments.length; index += 1) {
    const seg = relSegments[index]!;
    current = path.join(current, seg);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === "ENOENT") {
        throw new CliRuntimeError("MISSING_MEDIA", `Missing local media file: ${rawRef}`);
      }
      throw new CliRuntimeError("UNREADABLE_MEDIA", `Cannot access local media ${rawRef}: ${err.message}`);
    }
    if (stat.isSymbolicLink()) {
      throw new CliRuntimeError("ESCAPING_MEDIA_PATH", `Symlinked local media path is not allowed: ${rawRef}`);
    }
    const isLeaf = index === relSegments.length - 1;
    if ((isLeaf && !stat.isFile()) || (!isLeaf && !stat.isDirectory())) {
      throw new CliRuntimeError("ESCAPING_MEDIA_PATH", `Invalid local media entry: ${rawRef}`);
    }
  }

  const canonicalTarget = fs.realpathSync(current);
  const rel = path.relative(canonicalImages, canonicalTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new CliRuntimeError("ESCAPING_MEDIA_PATH", `Local media path escapes images directory: ${rawRef}`);
  }

  const bytes = readRegularFileLimited(canonicalTarget, MAX_ASSET_BYTES, rawRef);
  const detected = detectAssetType(bytes);
  if (!detected) {
    throw new CliRuntimeError("UNSUPPORTED_MEDIA", `Unsupported local media format (magic bytes rejected): ${rawRef}`);
  }

  return {
    bytes,
    extension: detected.extension,
    contentType: detected.contentType,
    digest: sha256Hex(bytes),
    storedPath: canonicalTarget,
  };
}

export function discoverLibraryDocuments(libraryDir: string): LinkableDocument[] {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(libraryDir);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    throw new CliRuntimeError("INVALID_LIBRARY", `Cannot open library directory ${libraryDir}: ${err.message}`);
  }
  if (!stat.isDirectory()) {
    throw new CliRuntimeError("INVALID_LIBRARY", `Library path is not a directory: ${libraryDir}`);
  }
  const canonicalRoot = fs.realpathSync(libraryDir);
  const entries = fs.readdirSync(canonicalRoot, { withFileTypes: true });
  const documents: LinkableDocument[] = [];

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;

    const candidateDir = path.join(canonicalRoot, entry.name);
    let canonicalDir: string;
    try {
      canonicalDir = fs.realpathSync(candidateDir);
    } catch {
      continue;
    }
    if (path.dirname(canonicalDir) !== canonicalRoot) continue;

    const { sourceFile } = chooseSourceFile(canonicalDir);
    if (!sourceFile || inferKindFromSourceFile(sourceFile) !== "document") continue;

    try {
      const sourceBytes = readRegularFileLimited(path.join(canonicalDir, sourceFile), MAX_SOURCE_BYTES);
      const source = decodeUtf8Strict(sourceBytes, path.join(entry.name, sourceFile));
      const manifest = readAndValidateManifest(canonicalDir);
      const id = manifest.valid && manifest.id
        ? manifest.id
        : `path:${sha256Hex(Buffer.from(canonicalDir, "utf8"))}`;
      const title = extractFirstMarkdownHeading(source) || entry.name;
      documents.push({ id, name: entry.name, title, source });
    } catch {
      // Unreadable sibling works do not abort resolution of valid documents.
    }
  }

  documents.sort((a, b) => String(a.name ?? "").localeCompare(String(b.name ?? "")));
  return documents;
}
