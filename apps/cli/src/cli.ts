import { THEME_VALUES, TYPOGRAPHY_VALUES } from "@elef/work-model";
import { EXIT_ERROR, EXIT_OK, EXIT_USAGE } from "./constants.js";
import { writeJson } from "./format.js";
import { runAddAssetCommand } from "./commands/add_asset.js";
import { runCheckCommand } from "./commands/check.js";
import { runInitCommand } from "./commands/init.js";
import { runRenderCommand } from "./commands/render.js";
import { runSyntaxCommand } from "./commands/syntax.js";
import { CliRuntimeError, CliUsageError, type WorkKind } from "./types.js";

declare const __ELEF_CLI_VERSION__: string | undefined;

const CLI_VERSION = typeof __ELEF_CLI_VERSION__ === "string" ? __ELEF_CLI_VERSION__ : "0.1.0";

export interface CliExecutionResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const MAIN_HELP = `Elef CLI (${CLI_VERSION})

Usage:
  elef check [path] [options]               Validate a Work folder, .md file, or stdin (-)
  elef render [path] [options]              Render standalone HTML or raw preview fragment
  elef init <dir> [options]                 Scaffold a desktop-compatible Work folder
  elef add-asset <work-dir> <file> [opts]   Store content-addressed media and print snippet
  elef syntax [--json]                      Show authoring & directive reference (alias: schema)

Global options:
  -h, --help      Show help
  -v, --version   Show CLI version
  --json          Output structured JSON

Exit codes:
  0  Success
  1  Check errors (or warnings with --strict) or runtime validation failure
  2  CLI usage / invocation error
`;

const COMMAND_HELP: Readonly<Record<string, string>> = {
  check: `Usage: elef check [path] [options]

Validate a Work folder, Markdown file, or stdin (-). Defaults to ".".

Options:
  --kind presentation|document   Override inferred work kind
  --strict                       Treat warnings as errors (exit 1)
  --library <dir>                Resolve [[document links]] against a library folder
  --json                         Emit structured JSON output
  -h, --help                     Show help
`,
  render: `Usage: elef render [path] [options]

Render a Work folder, Markdown file, or stdin (-) to HTML. Defaults to ".".

Options:
  --fragment                     Output raw renderPreviewCore HTML fragment
  -o, --output <file>            Write HTML to <file> instead of stdout
  --kind presentation|document   Override inferred work kind
  --theme ${THEME_VALUES.join("|")}     Override theme
  --typography ${TYPOGRAPHY_VALUES.join("|")}  Override typography
  --library <dir>                Resolve [[document links]] against a library folder
  --json                         Emit structured JSON output
  -h, --help                     Show help
`,
  init: `Usage: elef init <dir> [options]

Scaffold a desktop-openable Elef Work folder.

Options:
  --kind presentation|document   Work kind (default: presentation)
  --title <title>                Initial H1 heading (default: folder name)
  --theme ${THEME_VALUES.join("|")}     Front-matter theme (default: match)
  --typography ${TYPOGRAPHY_VALUES.join("|")}  Optional front-matter typography
  --force                        Overwrite existing Elef files in <dir>
  --json                         Emit structured JSON output
  -h, --help                     Show help
`,
  "add-asset": `Usage: elef add-asset <work-dir> <file> [options]

Validate media via magic bytes and limits, store under <work-dir>/images/<sha256>.<ext>,
and print the canonical Markdown embed snippet.

Options:
  --fit contain|cover            Image fit mode (default: contain)
  --alt <text>                   Alt text override (default: sanitized filename stem)
  --json                         Emit structured JSON output
  -h, --help                     Show help
`,
  syntax: `Usage: elef syntax [--json]
Alias: elef schema [--json]

Display Elef's authoring and directive reference derived from @elef/work-model.

Options:
  --json       Emit machine-readable schema JSON
  -h, --help   Show help
`,
};

function takeFlagValue(argv: readonly string[], index: number, flag: string, inlineValue?: string): { value: string; nextIndex: number } {
  if (inlineValue !== undefined) {
    if (inlineValue === "" && flag !== "--alt") {
      throw new CliUsageError(`Option ${flag} requires a non-empty value.`);
    }
    return { value: inlineValue, nextIndex: index };
  }
  const next = argv[index + 1];
  if (next === undefined) {
    throw new CliUsageError(`Option ${flag} requires a value.`);
  }
  return { value: next, nextIndex: index + 1 };
}

function parseKind(value: string): WorkKind {
  if (value === "presentation" || value === "document") return value;
  throw new CliUsageError(`Invalid --kind "${value}": expected presentation or document.`);
}

function splitTokens(argv: readonly string[]): { positionals: string[]; flags: Array<{ name: string; inlineValue?: string }> } {
  const positionals: string[] = [];
  const flags: Array<{ name: string; inlineValue?: string }> = [];
  let endOfOptions = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!endOfOptions && arg === "--") {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && arg.startsWith("-") && arg !== "-") {
      if (arg.startsWith("--")) {
        const eq = arg.indexOf("=");
        if (eq >= 0) {
          flags.push({ name: arg.slice(0, eq), inlineValue: arg.slice(eq + 1) });
        } else {
          flags.push({ name: arg });
        }
      } else {
        flags.push({ name: arg });
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function parseCheck(args: readonly string[]): CliExecutionResult {
  let kind: WorkKind | undefined;
  let strict = false;
  let libraryDir: string | undefined;
  let json = false;
  const positionals: string[] = [];
  let endOfOptions = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!endOfOptions && arg === "--") {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && arg.startsWith("-") && arg !== "-") {
      const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
      const flag = eq >= 0 ? arg.slice(0, eq) : arg;
      const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
      if (flag === "-h" || flag === "--help") {
        return { exitCode: EXIT_OK, stdout: COMMAND_HELP.check!, stderr: "" };
      }
      if (flag === "--strict") {
        if (inline !== undefined) throw new CliUsageError("Option --strict takes no value.");
        strict = true;
      } else if (flag === "--json") {
        if (inline !== undefined) throw new CliUsageError("Option --json takes no value.");
        json = true;
      } else if (flag === "--kind") {
        const res = takeFlagValue(args, i, flag, inline);
        kind = parseKind(res.value);
        i = res.nextIndex;
      } else if (flag === "--library") {
        const res = takeFlagValue(args, i, flag, inline);
        if (!res.value) throw new CliUsageError("Option --library requires a directory path.");
        libraryDir = res.value;
        i = res.nextIndex;
      } else {
        throw new CliUsageError(`Unknown option for check: ${flag}`);
      }
    } else {
      positionals.push(arg);
    }
  }

  if (positionals.length > 1) {
    throw new CliUsageError(`Expected at most one path argument for check, got ${positionals.length}.`);
  }

  return runCheckCommand({
    ...(positionals[0] !== undefined ? { target: positionals[0] } : {}),
    ...(kind !== undefined ? { kind } : {}),
    strict,
    ...(libraryDir !== undefined ? { libraryDir } : {}),
    json,
  });
}

function parseRender(args: readonly string[]): CliExecutionResult {
  let fragment = false;
  let outputFile: string | undefined;
  let kind: WorkKind | undefined;
  let theme: string | undefined;
  let typography: string | undefined;
  let libraryDir: string | undefined;
  let json = false;
  const positionals: string[] = [];
  let endOfOptions = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!endOfOptions && arg === "--") {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && arg.startsWith("-") && arg !== "-") {
      const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
      const flag = eq >= 0 ? arg.slice(0, eq) : arg;
      const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
      if (flag === "-h" || flag === "--help") {
        return { exitCode: EXIT_OK, stdout: COMMAND_HELP.render!, stderr: "" };
      }
      if (flag === "--fragment") {
        if (inline !== undefined) throw new CliUsageError("Option --fragment takes no value.");
        fragment = true;
      } else if (flag === "--json") {
        if (inline !== undefined) throw new CliUsageError("Option --json takes no value.");
        json = true;
      } else if (flag === "-o" || flag === "--output") {
        const res = takeFlagValue(args, i, flag, inline);
        if (!res.value) throw new CliUsageError(`Option ${flag} requires a file path.`);
        outputFile = res.value;
        i = res.nextIndex;
      } else if (flag === "--kind") {
        const res = takeFlagValue(args, i, flag, inline);
        kind = parseKind(res.value);
        i = res.nextIndex;
      } else if (flag === "--theme") {
        const res = takeFlagValue(args, i, flag, inline);
        if (!THEME_VALUES.includes(res.value)) {
          throw new CliUsageError(`Invalid --theme "${res.value}": expected ${THEME_VALUES.join(", ")}.`);
        }
        theme = res.value;
        i = res.nextIndex;
      } else if (flag === "--typography") {
        const res = takeFlagValue(args, i, flag, inline);
        if (!TYPOGRAPHY_VALUES.includes(res.value)) {
          throw new CliUsageError(`Invalid --typography "${res.value}": expected ${TYPOGRAPHY_VALUES.join(", ")}.`);
        }
        typography = res.value;
        i = res.nextIndex;
      } else if (flag === "--library") {
        const res = takeFlagValue(args, i, flag, inline);
        if (!res.value) throw new CliUsageError("Option --library requires a directory path.");
        libraryDir = res.value;
        i = res.nextIndex;
      } else {
        throw new CliUsageError(`Unknown option for render: ${flag}`);
      }
    } else {
      positionals.push(arg);
    }
  }

  if (positionals.length > 1) {
    throw new CliUsageError(`Expected at most one path argument for render, got ${positionals.length}.`);
  }

  return runRenderCommand({
    ...(positionals[0] !== undefined ? { target: positionals[0] } : {}),
    fragment,
    ...(outputFile !== undefined ? { outputFile } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(theme !== undefined ? { theme } : {}),
    ...(typography !== undefined ? { typography } : {}),
    ...(libraryDir !== undefined ? { libraryDir } : {}),
    json,
  });
}

function parseInit(args: readonly string[]): CliExecutionResult {
  let kind: WorkKind = "presentation";
  let title: string | undefined;
  let theme: string | undefined;
  let typography: string | undefined;
  let force = false;
  let json = false;
  const positionals: string[] = [];
  let endOfOptions = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!endOfOptions && arg === "--") {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && arg.startsWith("-") && arg !== "-") {
      const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
      const flag = eq >= 0 ? arg.slice(0, eq) : arg;
      const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
      if (flag === "-h" || flag === "--help") {
        return { exitCode: EXIT_OK, stdout: COMMAND_HELP.init!, stderr: "" };
      }
      if (flag === "--force") {
        if (inline !== undefined) throw new CliUsageError("Option --force takes no value.");
        force = true;
      } else if (flag === "--json") {
        if (inline !== undefined) throw new CliUsageError("Option --json takes no value.");
        json = true;
      } else if (flag === "--kind") {
        const res = takeFlagValue(args, i, flag, inline);
        kind = parseKind(res.value);
        i = res.nextIndex;
      } else if (flag === "--title") {
        const res = takeFlagValue(args, i, flag, inline);
        if (!res.value.trim()) throw new CliUsageError("Option --title requires a non-empty title.");
        title = res.value;
        i = res.nextIndex;
      } else if (flag === "--theme") {
        const res = takeFlagValue(args, i, flag, inline);
        if (!THEME_VALUES.includes(res.value)) {
          throw new CliUsageError(`Invalid --theme "${res.value}": expected ${THEME_VALUES.join(", ")}.`);
        }
        theme = res.value;
        i = res.nextIndex;
      } else if (flag === "--typography") {
        const res = takeFlagValue(args, i, flag, inline);
        if (!TYPOGRAPHY_VALUES.includes(res.value)) {
          throw new CliUsageError(`Invalid --typography "${res.value}": expected ${TYPOGRAPHY_VALUES.join(", ")}.`);
        }
        typography = res.value;
        i = res.nextIndex;
      } else {
        throw new CliUsageError(`Unknown option for init: ${flag}`);
      }
    } else {
      positionals.push(arg);
    }
  }

  if (positionals.length !== 1 || !positionals[0]) {
    throw new CliUsageError("Expected exactly one <dir> argument for init.");
  }

  return runInitCommand({
    dir: positionals[0],
    kind,
    ...(title !== undefined ? { title } : {}),
    ...(theme !== undefined ? { theme } : {}),
    ...(typography !== undefined ? { typography } : {}),
    force,
    json,
  });
}

function parseAddAsset(args: readonly string[]): CliExecutionResult {
  let fit: "contain" | "cover" = "contain";
  let alt: string | undefined;
  let json = false;
  const positionals: string[] = [];
  let endOfOptions = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!endOfOptions && arg === "--") {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && arg.startsWith("-") && arg !== "-") {
      const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
      const flag = eq >= 0 ? arg.slice(0, eq) : arg;
      const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
      if (flag === "-h" || flag === "--help") {
        return { exitCode: EXIT_OK, stdout: COMMAND_HELP["add-asset"]!, stderr: "" };
      }
      if (flag === "--json") {
        if (inline !== undefined) throw new CliUsageError("Option --json takes no value.");
        json = true;
      } else if (flag === "--fit") {
        const res = takeFlagValue(args, i, flag, inline);
        if (res.value !== "contain" && res.value !== "cover") {
          throw new CliUsageError(`Invalid --fit "${res.value}": expected contain or cover.`);
        }
        fit = res.value;
        i = res.nextIndex;
      } else if (flag === "--alt") {
        const res = takeFlagValue(args, i, flag, inline);
        alt = res.value;
        i = res.nextIndex;
      } else {
        throw new CliUsageError(`Unknown option for add-asset: ${flag}`);
      }
    } else {
      positionals.push(arg);
    }
  }

  if (positionals.length !== 2 || !positionals[0] || !positionals[1]) {
    throw new CliUsageError("Expected exactly two arguments for add-asset: <work-dir> <file>.");
  }

  return runAddAssetCommand({
    workDir: positionals[0],
    file: positionals[1],
    fit,
    ...(alt !== undefined ? { alt } : {}),
    json,
  });
}

function parseSyntax(args: readonly string[]): CliExecutionResult {
  let json = false;
  const { positionals, flags } = splitTokens(args);
  for (const { name, inlineValue } of flags) {
    if (name === "-h" || name === "--help") {
      return { exitCode: EXIT_OK, stdout: COMMAND_HELP.syntax!, stderr: "" };
    }
    if (name === "--json") {
      if (inlineValue !== undefined) throw new CliUsageError("Option --json takes no value.");
      json = true;
    } else {
      throw new CliUsageError(`Unknown option for syntax: ${name}`);
    }
  }
  if (positionals.length > 0) {
    throw new CliUsageError("Command syntax accepts no positional arguments.");
  }
  return runSyntaxCommand({ json });
}

export function executeCli(argv: readonly string[]): CliExecutionResult {
  const terminatorIndex = argv.indexOf("--");
  const flagScanSlice = terminatorIndex === -1 ? argv : argv.slice(0, terminatorIndex);
  const wantJson = flagScanSlice.includes("--json");

  let normalizedArgv = argv;
  if (argv[0] === "--json") {
    normalizedArgv = argv.slice(1);
    if (normalizedArgv[0] && !normalizedArgv[0].startsWith("-")) {
      normalizedArgv = [normalizedArgv[0], "--json", ...normalizedArgv.slice(1)];
    }
  }
  const command = normalizedArgv[0];

  try {
    if (normalizedArgv.length === 0 || command === "-h" || command === "--help") {
      return { exitCode: EXIT_OK, stdout: MAIN_HELP, stderr: "" };
    }
    if (command === "-v" || command === "-V" || command === "--version") {
      return {
        exitCode: EXIT_OK,
        stdout: wantJson
          ? writeJson({ schemaVersion: 1, command: "version", ok: true, version: CLI_VERSION })
          : `elef ${CLI_VERSION}\n`,
        stderr: "",
      };
    }

    if (!command || command.startsWith("-")) {
      throw new CliUsageError(`Missing or unexpected command "${command ?? ""}". Run "elef --help" for usage.`);
    }

    const rest = normalizedArgv.slice(1);
    switch (command) {
      case "check":
        return parseCheck(rest);
      case "render":
        return parseRender(rest);
      case "init":
        return parseInit(rest);
      case "add-asset":
        return parseAddAsset(rest);
      case "syntax":
      case "schema":
        return parseSyntax(rest);
      default:
        throw new CliUsageError(`Unknown command "${command}". Run "elef --help" for available commands.`);
    }
  } catch (error) {
    if (error instanceof CliUsageError) {
      if (wantJson) {
        return {
          exitCode: EXIT_USAGE,
          stdout: writeJson({
            schemaVersion: 1,
            command: command && !command.startsWith("-") ? command : null,
            ok: false,
            error: { code: "USAGE_ERROR", message: error.message },
          }),
          stderr: "",
        };
      }
      return { exitCode: EXIT_USAGE, stdout: "", stderr: `Error: ${error.message}\n` };
    }

    if (error instanceof CliRuntimeError) {
      if (wantJson) {
        return {
          exitCode: EXIT_ERROR,
          stdout: writeJson({
            schemaVersion: 1,
            command: command && !command.startsWith("-") ? command : null,
            ok: false,
            error: { code: error.code, message: error.message },
          }),
          stderr: "",
        };
      }
      return { exitCode: EXIT_ERROR, stdout: "", stderr: `Error [${error.code}]: ${error.message}\n` };
    }

    const message = error instanceof Error ? error.message : String(error);
    if (wantJson) {
      return {
        exitCode: EXIT_ERROR,
        stdout: writeJson({
          schemaVersion: 1,
          command: command && !command.startsWith("-") ? command : null,
          ok: false,
          error: { code: "INTERNAL_ERROR", message },
        }),
        stderr: "",
      };
    }
    return { exitCode: EXIT_ERROR, stdout: "", stderr: `Error: ${message}\n` };
  }
}
