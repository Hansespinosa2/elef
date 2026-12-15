import fs from "node:fs";
import path from "node:path";
import { EXIT_OK } from "../constants.js";
import { writeJson } from "../format.js";
import { resolveInput } from "../input.js";
import { renderWork } from "../render.js";
import { CliRuntimeError, type WorkKind } from "../types.js";
import { stripTrailingSeparators, writeFileAtomic } from "../work_folder.js";

export interface RenderCommandOptions {
  readonly target?: string;
  readonly fragment: boolean;
  readonly outputFile?: string;
  readonly kind?: WorkKind;
  readonly theme?: string;
  readonly typography?: string;
  readonly libraryDir?: string;
  readonly json: boolean;
}

export function runRenderCommand(options: RenderCommandOptions): {
  exitCode: number;
  stdout: string;
  stderr: string;
} {
  const input = resolveInput(options.target, options.kind);
  const rendered = renderWork(input, {
    fragment: options.fragment,
    ...(options.theme !== undefined ? { theme: options.theme } : {}),
    ...(options.typography !== undefined ? { typography: options.typography } : {}),
    ...(options.libraryDir !== undefined ? { libraryDir: options.libraryDir } : {}),
  });

  const byteLength = Buffer.byteLength(rendered.html, "utf8");

  if (options.outputFile !== undefined) {
    const cleanOut = options.outputFile ? stripTrailingSeparators(options.outputFile) : "";
    if (!cleanOut) {
      throw new CliRuntimeError("INVALID_OUTPUT", "Output file path cannot be empty.");
    }
    const parent = path.dirname(cleanOut);
    let parentStat: fs.Stats;
    try {
      parentStat = fs.statSync(parent);
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      throw new CliRuntimeError("OUTPUT_DIR_MISSING", `Output directory does not exist (${parent}): ${err.message}`);
    }
    if (!parentStat.isDirectory()) {
      throw new CliRuntimeError("OUTPUT_DIR_MISSING", `Output parent is not a directory: ${parent}`);
    }

    writeFileAtomic(cleanOut, Buffer.from(rendered.html, "utf8"), ".elef-render-");

    const stdout = options.json
      ? writeJson({
          schemaVersion: 1,
          command: "render",
          ok: true,
          kind: input.kind,
          fragment: options.fragment,
          outputPath: cleanOut,
          bytes: byteLength,
          style: rendered.style,
          warnings: rendered.warnings,
        })
      : `Rendered ${input.kind}${options.fragment ? " fragment" : ""} to ${cleanOut} (${byteLength} bytes)\n`;

    return { exitCode: EXIT_OK, stdout, stderr: "" };
  }

  const stdout = options.json
    ? writeJson({
        schemaVersion: 1,
        command: "render",
        ok: true,
        kind: input.kind,
        fragment: options.fragment,
        bytes: byteLength,
        style: rendered.style,
        warnings: rendered.warnings,
        html: rendered.html,
      })
    : rendered.html;

  return { exitCode: EXIT_OK, stdout, stderr: "" };
}
