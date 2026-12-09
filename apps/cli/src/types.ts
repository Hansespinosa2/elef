export type WorkKind = "presentation" | "document";

export type DiagnosticSeverity = "error" | "warning";

export interface Diagnostic {
  readonly severity: DiagnosticSeverity;
  readonly code: string;
  readonly message: string;
  readonly file: string;
  readonly line: number | null;
  readonly column: number | null;
  readonly endLine?: number | null;
  readonly endColumn?: number | null;
}

export interface CheckSummary {
  readonly kind: WorkKind;
  readonly slideCount: number;
  readonly blockCount: number;
  readonly style: {
    readonly theme: string;
    readonly typography: string;
    readonly presentationTheme: string;
  };
  readonly errorCount: number;
  readonly warningCount: number;
}

export interface CheckResult {
  readonly schemaVersion: 1;
  readonly command: "check";
  readonly ok: boolean;
  readonly strict: boolean;
  readonly input: {
    readonly target: string;
    readonly sourceType: "work-folder" | "file" | "stdin";
    readonly sourceFile: string;
    readonly workDir: string | null;
  };
  readonly summary: CheckSummary | null;
  readonly errors: readonly Diagnostic[];
  readonly warnings: readonly Diagnostic[];
  readonly diagnostics: readonly Diagnostic[];
}

export interface ResolvedInput {
  readonly target: string;
  readonly sourceType: "work-folder" | "file" | "stdin";
  readonly sourceFile: string;
  readonly displayFile: string;
  readonly workDir: string | null;
  readonly folderName: string | null;
  readonly symlinkedMarkdownFiles: readonly string[];
  readonly kind: WorkKind;
  readonly title: string;
  readonly source: string;
}

export class CliUsageError extends Error {
  readonly exitCode = 2;
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

export class CliRuntimeError extends Error {
  readonly exitCode = 1;
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "CliRuntimeError";
  this.code = code;
  }
}
