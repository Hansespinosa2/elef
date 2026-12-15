import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  buildNewWorkSource,
  normalizeTypographyValue,
  presentationTheme,
  readStyle,
  withFrontMatterValue,
} from "@elef/work-model";
import { EXIT_OK, MANIFEST_FILE, MANIFEST_SCHEMA_VERSION } from "../constants.js";
import { writeJson } from "../format.js";
import { CliRuntimeError, type WorkKind } from "../types.js";
import {
  stripTrailingSeparators,
  validateWorkFolderName,
  workFolderNameWarnings,
  writeFileAtomic,
} from "../work_folder.js";

export interface InitCommandOptions {
  readonly dir: string;
  readonly kind: WorkKind;
  readonly title?: string;
  readonly theme?: string;
  readonly typography?: string;
  readonly force: boolean;
  readonly json: boolean;
}

export function runInitCommand(options: InitCommandOptions): {
  exitCode: number;
  stdout: string;
  stderr: string;
} {
  const cleanDir = options.dir ? stripTrailingSeparators(options.dir) : "";
  if (!cleanDir) {
    throw new CliRuntimeError("INVALID_PATH", "Target directory cannot be empty.");
  }

  const resolvedDir = path.resolve(cleanDir);
  const folderName = path.basename(resolvedDir);
  if (!validateWorkFolderName(folderName)) {
    throw new CliRuntimeError(
      "INVALID_WORK_NAME",
      `Invalid Elef work folder name "${folderName}".`
    );
  }

  let dirExists = false;
  try {
    const stat = fs.lstatSync(cleanDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new CliRuntimeError("PATH_REJECTED", `Target path exists and is not a regular directory: ${cleanDir}`);
    }
    dirExists = true;
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== "ENOENT") {
      if (error instanceof CliRuntimeError) throw error;
      throw new CliRuntimeError("UNREADABLE_INPUT", `Cannot inspect ${cleanDir}: ${err.message}`);
    }
  }

  const sourceFile = options.kind === "document" ? "document.md" : "presentation.md";
  const rawTitle = options.title ?? folderName;
  let source: string;
  try {
    source = buildNewWorkSource({
      kind: options.kind,
      title: rawTitle,
      ...(options.theme !== undefined ? { theme: options.theme } : {}),
    });
  } catch (error) {
    throw new CliRuntimeError(
      "INVALID_TITLE",
      error instanceof Error ? error.message : String(error)
    );
  }
  if (options.typography !== undefined) {
    source = withFrontMatterValue(source, "typography", normalizeTypographyValue(options.typography));
  }

  if (dirExists) {
    const entries = fs.readdirSync(resolvedDir, { withFileTypes: true });
    const conflicting = entries.some(
      (entry) =>
        entry.name === MANIFEST_FILE ||
        entry.name === sourceFile ||
        (!entry.name.startsWith(".") && /\.md$/i.test(entry.name))
    );
    if (conflicting && !options.force) {
      throw new CliRuntimeError(
        "WORK_EXISTS",
        `Directory already contains Elef work files (${cleanDir}); pass --force to overwrite.`
      );
    }
  } else {
    fs.mkdirSync(resolvedDir, { recursive: true });
  }

  const imagesDir = path.join(resolvedDir, "images");
  let imagesExists = false;
  try {
    const imagesStat = fs.lstatSync(imagesDir);
    if (imagesStat.isSymbolicLink() || !imagesStat.isDirectory()) {
      throw new CliRuntimeError("PATH_REJECTED", `images entry in ${cleanDir} is a symlink or non-directory.`);
    }
    imagesExists = true;
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== "ENOENT") {
      if (error instanceof CliRuntimeError) throw error;
      throw new CliRuntimeError("UNREADABLE_INPUT", `Cannot inspect images directory: ${err.message}`);
    }
  }
  if (!imagesExists) {
    fs.mkdirSync(imagesDir);
  }

  const manifestId = crypto.randomUUID();
  const manifest = {
    id: manifestId,
    schema_version: MANIFEST_SCHEMA_VERSION,
  };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const sourcePath = path.join(resolvedDir, sourceFile);
  const manifestPath = path.join(resolvedDir, MANIFEST_FILE);

  writeFileAtomic(sourcePath, Buffer.from(source, "utf8"), ".elef-save-");
  writeFileAtomic(manifestPath, manifestBytes, ".elef-manifest-");

  const warnings = workFolderNameWarnings(folderName);
  const style = readStyle(source);
  const presTheme = presentationTheme(style.theme, style.typography);

  const payload = {
    schemaVersion: 1,
    command: "init",
    ok: true,
    dir: resolvedDir,
    name: folderName,
    kind: options.kind,
    sourceFile,
    manifest,
    imagesDir,
    style: {
      ...style,
      presentationTheme: presTheme,
    },
    warnings,
  };

  if (options.json) {
    return { exitCode: EXIT_OK, stdout: writeJson(payload), stderr: "" };
  }

  const lines = [
    `Initialized ${options.kind} in ${resolvedDir}`,
    `  source: ${sourceFile}`,
    `  manifest: ${MANIFEST_FILE} (${manifestId})`,
    `  images: images/`,
  ];
  for (const warning of warnings) {
    lines.push(`  warning: ${warning}`);
  }
  return { exitCode: EXIT_OK, stdout: `${lines.join("\n")}\n`, stderr: "" };
}
