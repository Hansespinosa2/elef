import { EXIT_ERROR, EXIT_OK } from "../constants.js";
import { runCheckAnalysis } from "../diagnostics.js";
import { formatCheckText, writeJson } from "../format.js";
import { resolveInput } from "../input.js";
import type { WorkKind } from "../types.js";

export interface CheckCommandOptions {
  readonly target?: string;
  readonly kind?: WorkKind;
  readonly strict: boolean;
  readonly libraryDir?: string;
  readonly json: boolean;
}

export function runCheckCommand(options: CheckCommandOptions): {
  exitCode: number;
  stdout: string;
  stderr: string;
} {
  const input = resolveInput(options.target, options.kind);
  const result = runCheckAnalysis(input, {
    strict: options.strict,
    ...(options.libraryDir !== undefined ? { libraryDir: options.libraryDir } : {}),
  });

  const stdout = options.json ? writeJson(result) : formatCheckText(result);
  return {
    exitCode: result.ok ? EXIT_OK : EXIT_ERROR,
    stdout,
    stderr: "",
  };
}
