import fs from "node:fs";
import path from "node:path";
import { extractFirstMarkdownHeading } from "@elef/work-model";
import { MAX_SOURCE_BYTES } from "./constants.js";
import { CliRuntimeError, type ResolvedInput, type WorkKind } from "./types.js";
import {
  chooseSourceFile,
  decodeUtf8Strict,
  inferKindFromSourceFile,
  readRegularFileLimited,
  stripTrailingSeparators,
} from "./work_folder.js";

function readStdinLimited(maxBytes: number): Buffer {
  const chunks: Buffer[] = [];
  const chunkSize = 64 * 1024;
  let total = 0;

  while (true) {
    const buf = Buffer.allocUnsafe(chunkSize);
    let bytesRead = 0;
    try {
      bytesRead = fs.readSync(0, buf, 0, chunkSize, null);
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === "EAGAIN") {
        // Brief pause on non-blocking stdin instead of spinning the CPU.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        continue;
      }
      throw new CliRuntimeError("UNREADABLE_INPUT", `Failed reading stdin: ${err.message}`);
    }
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) {
      throw new CliRuntimeError(
        "INPUT_TOO_LARGE",
        `Stdin exceeds ${Math.floor(maxBytes / (1024 * 1024))} MiB limit.`
      );
    }
    chunks.push(bytesRead === chunkSize ? buf : buf.subarray(0, bytesRead));
  }
  return Buffer.concat(chunks, total);
}

export function resolveInput(targetArg: string | undefined, kindOverride?: WorkKind): ResolvedInput {
  const target = targetArg ?? ".";
  if (target === "") {
    throw new CliRuntimeError("UNREADABLE_INPUT", "Input path cannot be empty.");
  }

  if (target === "-") {
    const bytes = readStdinLimited(MAX_SOURCE_BYTES);
    const source = decodeUtf8Strict(bytes, "<stdin>");
    const kind: WorkKind = kindOverride ?? "presentation";
    const defaultTitle = kind === "document" ? "Untitled document" : "Untitled presentation";
    const title = extractFirstMarkdownHeading(source) || defaultTitle;
    return {
      target: "-",
      sourceType: "stdin",
      sourceFile: "<stdin>",
      displayFile: "<stdin>",
      workDir: null,
      folderName: null,
      symlinkedMarkdownFiles: [],
      kind,
      title,
      source,
    };
  }

  const cleanTarget = stripTrailingSeparators(target);

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(cleanTarget);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      throw new CliRuntimeError("INPUT_NOT_FOUND", `Path does not exist: ${target}`);
    }
    throw new CliRuntimeError("UNREADABLE_INPUT", `Cannot inspect ${target}: ${err.message}`);
  }

  if (stat.isSymbolicLink()) {
    throw new CliRuntimeError("SYMLINK_REJECTED", `Symlinked input is not allowed: ${target}`);
  }

  if (stat.isDirectory()) {
    const canonicalDir = fs.realpathSync(cleanTarget);
    const folderName = path.basename(canonicalDir);
    const { sourceFile, symlinkedMarkdownFiles } = chooseSourceFile(canonicalDir);
    if (!sourceFile) {
      if (symlinkedMarkdownFiles.length > 0) {
        throw new CliRuntimeError(
          "SYMLINK_REJECTED",
          `Symlinked Markdown source is not allowed: ${path.join(target, symlinkedMarkdownFiles[0]!)}`
        );
      }
      throw new CliRuntimeError("MISSING_SOURCE_FILE", `No top-level .md file found in work folder: ${target}`);
    }
    const sourcePath = path.join(canonicalDir, sourceFile);
    const bytes = readRegularFileLimited(sourcePath, MAX_SOURCE_BYTES, sourceFile);
    const source = decodeUtf8Strict(bytes, sourceFile);
    const kind: WorkKind = kindOverride ?? inferKindFromSourceFile(sourceFile);
    const title = extractFirstMarkdownHeading(source) || folderName || "Untitled";
    return {
      target,
      sourceType: "work-folder",
      sourceFile,
      displayFile: sourceFile,
      workDir: canonicalDir,
      folderName,
      symlinkedMarkdownFiles,
      kind,
      title,
      source,
    };
  }

  if (!stat.isFile()) {
    throw new CliRuntimeError("UNREADABLE_INPUT", `Input must be a regular file or work folder: ${target}`);
  }

  const canonicalFile = fs.realpathSync(cleanTarget);
  const parentDir = path.dirname(canonicalFile);
  const fileName = path.basename(canonicalFile);
  const bytes = readRegularFileLimited(canonicalFile, MAX_SOURCE_BYTES, target);
  const source = decodeUtf8Strict(bytes, target);
  const kind: WorkKind = kindOverride ?? inferKindFromSourceFile(fileName);
  const stem = fileName.replace(/\.md$/i, "") || "Untitled";
  const title = extractFirstMarkdownHeading(source) || stem;
  return {
    target,
    sourceType: "file",
    sourceFile: fileName,
    displayFile: target,
    workDir: parentDir,
    folderName: null,
    symlinkedMarkdownFiles: [],
    kind,
    title,
    source,
  };
}
