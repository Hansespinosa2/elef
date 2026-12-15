import type { CheckResult, Diagnostic } from "./types.js";

function formatLocation(diag: Diagnostic): string {
  if (diag.line === null) return diag.file;
  if (diag.column === null) return `${diag.file}:${diag.line}`;
  return `${diag.file}:${diag.line}:${diag.column}`;
}

export function formatCheckText(result: CheckResult): string {
  const lines: string[] = [];

  if (result.summary) {
    const { kind, slideCount, blockCount, style } = result.summary;
    const structureSummary =
      kind === "document"
        ? `document, ${blockCount} ${blockCount === 1 ? "block" : "blocks"}`
        : `presentation, ${slideCount} ${slideCount === 1 ? "slide" : "slides"}, ${blockCount} ${blockCount === 1 ? "block" : "blocks"}`;
    const targetLabel =
      result.input.sourceType === "stdin"
        ? "<stdin>"
        : result.input.sourceType === "file"
          ? result.input.target
          : `${result.input.target.replace(/\/+$/, "") || "."}/${result.input.sourceFile}`;
    lines.push(
      `${targetLabel} (${structureSummary}, theme: ${style.theme}, typography: ${style.typography}, surface: ${style.presentationTheme})`
    );
  } else {
    lines.push(`${result.input.target} (error)`);
  }

  for (const diag of result.diagnostics) {
    const sev = diag.severity.padEnd(7);
    lines.push(`  ${sev} [${diag.code}] ${formatLocation(diag)}  ${diag.message}`);
  }

  const errorCount = result.errors.length;
  const warningCount = result.warnings.length;
  const status = result.ok ? "OK" : "FAILED";
  const strictSuffix = result.strict ? " (strict)" : "";
  lines.push(
    `${status}: ${errorCount} ${errorCount === 1 ? "error" : "errors"}, ${warningCount} ${warningCount === 1 ? "warning" : "warnings"}${strictSuffix}`
  );
  return `${lines.join("\n")}\n`;
}

export function writeJson(payload: unknown): string {
  return `${JSON.stringify(payload, null, 2)}\n`;
}
