import { extractMarkdownSearchHeadingLines } from "@elef/work-model"

export interface WorkerRenderInput {
  kind?: string;
  source?: string;
  works?: Array<{ source: string; mode: "document" | "presentation" }>;
  [key: string]: unknown;
}

export interface WorkerRenderMessage {
  id?: unknown;
  input?: WorkerRenderInput;
}

export function renderWorkerMessage(
  data: WorkerRenderMessage | null | undefined,
  renderPreview: (input: any) => unknown,
  renderMarkdownBlock: (source: any) => unknown = renderPreview
) {
  const { id, input } = data || {}
  try {
    const result = input?.kind === "search-headings"
      ? (input.works ?? []).map((work) => extractMarkdownSearchHeadingLines(work.source, work.mode))
      : input?.kind === "markdown-block"
        ? renderMarkdownBlock(input.source)
        : renderPreview(input)
    return { id, result }
  } catch (error) {
    const failure = error as { code?: unknown; message?: unknown; retryable?: unknown } | null | undefined
    return {
      id,
      error: {
        code: typeof failure?.code === "string" ? failure.code : "render_error",
        message: typeof failure?.message === "string" ? failure.message : "Preview could not be rendered.",
        retryable: failure?.retryable === true
      }
    }
  }
}
