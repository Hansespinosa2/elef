import katex from "katex";
import {
  createDocumentLinkResolver,
  extractDocumentLinkTokens,
  initialFrontMatter,
  isLinkableDocumentTitle,
  MARGIN_SETTING_KEYS,
  METADATA_BOOLEAN_VALUES,
  NON_TRAILING_BOTTOM_WARNING,
  POSITION_VOCABULARY,
  presentationTheme,
  projectMarkdownComments,
  scanMathSource,
  slidePositionLayout,
  THEME_VALUES,
  TYPOGRAPHY_VALUES,
  type LinkableDocument,
  type MapBlock,
  type MapDirective,
  type MapSlide,
  type ParsedSlide,
} from "@elef/work-model";
import { buildEditorStructure, collectMediaReferences, renderPreviewCore } from "@elef/renderer";
import { MANIFEST_FILE, PORTABLE_DOCUMENT_LINK_KEYS } from "./constants.js";
import {
  CliRuntimeError,
  type CheckResult,
  type CheckSummary,
  type Diagnostic,
  type ResolvedInput,
} from "./types.js";
import {
  discoverLibraryDocuments,
  readAndValidateManifest,
  resolveElefAsset,
  resolveLocalImagePath,
  workFolderNameWarnings,
} from "./work_folder.js";

const ART_MESSAGES: Readonly<Record<string, string>> = {
  ART_NO_LIST_TARGET: "Art needs a root Markdown list immediately after its directive.",
  ART_INVALID_SYNTAX: "Art directive syntax is invalid. Use :::art or :::art horizontal.",
  ART_UNSUPPORTED_CONTENT: "Art contains unsupported content; the complete Markdown list is shown.",
  ART_REVEAL_BOUNDARY: "SmartArt list crosses a reveal boundary; split the Art list or remove the step marker inside it.",
  ART_NO_FIT: "Art does not fit the fixed slide; all authored content remains available.",
  ART_ITEM_TOO_TALL: "An Art item is taller than a document page and remains intact.",
  ART_INTERNAL_ERROR: "Art could not be laid out; the complete Markdown list remains available.",
};

interface LinePosition {
  readonly line: number;
  readonly column: number;
}

class LineIndex {
  private readonly lineStarts: number[];

  constructor(source: string) {
    const starts = [0];
    for (let index = 0; index < source.length; index += 1) {
      if (source[index] === "\r" && source[index + 1] === "\n") {
        index += 1;
        starts.push(index + 1);
      } else if (source[index] === "\n" || source[index] === "\r") {
        starts.push(index + 1);
      }
    }
    this.lineStarts = starts;
  }

  positionAt(offset: number): LinePosition {
    const clamped = Math.max(0, offset);
    let left = 0;
    let right = this.lineStarts.length;
    while (left < right) {
      const mid = (left + right) >>> 1;
      if ((this.lineStarts[mid] ?? 0) <= clamped) left = mid + 1;
      else right = mid;
    }
    const lineIndex = Math.max(0, left - 1);
    const lineStart = this.lineStarts[lineIndex] ?? 0;
    return {
      line: lineIndex + 1,
      column: clamped - lineStart + 1,
    };
  }
}

function normalizeMarginSubkey(name: string): string {
  return name
    .replace(/-([a-z])/g, (_, letter: string) => `_${letter}`)
    .replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
    .replace(/^_/, "");
}

const VALID_MARGIN_SUBKEYS = new Set(MARGIN_SETTING_KEYS.map(normalizeMarginSubkey));

function unquoteYamlScalar(rawValue: string): string {
  const cleaned = rawValue.trim().replace(/\s+#.*$/, "").trim();
  const match = /^(['"])(.*)\1$/.exec(cleaned);
  return match ? (match[2] ?? "") : cleaned;
}

function checkFrontMatter(source: string, file: string, lineIndex: LineIndex, diagnostics: Diagnostic[]): void {
  const front = initialFrontMatter(source);
  if (!front) return;

  let inMarginSettings = false;
  let inOtherBlock = false;

  for (let index = 1; index < front.closingLine; index += 1) {
    const line = front.lines[index];
    if (!line) continue;
    const text = line.text;
    const lineNum = index + 1;

    if (!text.trim() || /^\s*#/.test(text)) continue;

    if (/^\s+/.test(text)) {
      if (inMarginSettings) {
        const subMatch = /^\s+([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(text);
        if (!subMatch) {
          const pos = lineIndex.positionAt(line.start + text.search(/\S/));
          diagnostics.push({
            severity: "error",
            code: "INVALID_FRONT_MATTER_VALUE",
            message: "Malformed entry inside front-matter show-in-margin block.",
            file,
            line: pos.line,
            column: pos.column,
          });
          continue;
        }
        const rawSubKey = subMatch[1] ?? "";
        const rawSubVal = (subMatch[2] ?? "").trim();
        const normalizedKey = normalizeMarginSubkey(rawSubKey);
        if (!VALID_MARGIN_SUBKEYS.has(normalizedKey)) {
          const pos = lineIndex.positionAt(line.start + text.indexOf(rawSubKey));
          diagnostics.push({
            severity: "error",
            code: "INVALID_FRONT_MATTER_VALUE",
            message: `Unknown show-in-margin key "${rawSubKey}".`,
            file,
            line: pos.line,
            column: pos.column,
          });
          continue;
        }
        if (!METADATA_BOOLEAN_VALUES.includes(rawSubVal)) {
          diagnostics.push({
            severity: "error",
            code: "INVALID_FRONT_MATTER_VALUE",
            message: `Invalid value "${rawSubVal}" for show-in-margin.${rawSubKey}; expected true or false.`,
            file,
            line: lineNum,
            column: text.indexOf(":") + 2,
          });
        }
        continue;
      }
      if (inOtherBlock) continue;
      const pos = lineIndex.positionAt(line.start + text.search(/\S/));
      diagnostics.push({
        severity: "error",
        code: "INVALID_FRONT_MATTER_VALUE",
        message: "Unexpected indented line in YAML front matter.",
        file,
        line: pos.line,
        column: pos.column,
      });
      continue;
    }

    inMarginSettings = false;
    inOtherBlock = false;

    const topMatch = /^([A-Za-z_][\w-]*)\s*:(.*)$/.exec(text);
    if (!topMatch) {
      diagnostics.push({
        severity: "error",
        code: "INVALID_FRONT_MATTER_VALUE",
        message: "Malformed YAML front-matter entry.",
        file,
        line: lineNum,
        column: 1,
      });
      continue;
    }

    const key = topMatch[1] ?? "";
    const rawValue = topMatch[2] ?? "";

    if (key === "theme") {
      const value = unquoteYamlScalar(rawValue);
      if (!THEME_VALUES.includes(value)) {
        diagnostics.push({
          severity: "error",
          code: "INVALID_FRONT_MATTER_VALUE",
          message: `Invalid front-matter theme "${value || "(empty)"}"; expected one of: ${THEME_VALUES.join(", ")}.`,
          file,
          line: lineNum,
          column: text.indexOf(":") + 1,
        });
      }
    } else if (key === "typography") {
      const value = unquoteYamlScalar(rawValue);
      if (!TYPOGRAPHY_VALUES.includes(value)) {
        diagnostics.push({
          severity: "error",
          code: "INVALID_FRONT_MATTER_VALUE",
          message: `Invalid front-matter typography "${value || "(empty)"}"; expected one of: ${TYPOGRAPHY_VALUES.join(", ")}.`,
          file,
          line: lineNum,
          column: text.indexOf(":") + 1,
        });
      }
    } else if (key === "show-in-margin") {
      if (rawValue.trim() !== "") {
        diagnostics.push({
          severity: "error",
          code: "INVALID_FRONT_MATTER_VALUE",
          message: 'Front-matter key "show-in-margin" must be a nested mapping (leave line blank after ":").',
          file,
          line: lineNum,
          column: text.indexOf(":") + 1,
        });
      } else {
        inMarginSettings = true;
      }
    } else if (PORTABLE_DOCUMENT_LINK_KEYS.includes(key)) {
      const trimmed = rawValue.trim();
      inOtherBlock = trimmed === "" || /^[|>][+-]?\d*$/.test(trimmed);
    } else {
      diagnostics.push({
        severity: "warning",
        code: "UNKNOWN_FRONT_MATTER_KEY",
        message: `Unknown front-matter key "${key}".`,
        file,
        line: lineNum,
        column: 1,
      });
      const trimmed = rawValue.trim();
      inOtherBlock = trimmed === "" || /^[|>][+-]?\d*$/.test(trimmed);
    }
  }
}

function isMalformedMarginDirectiveText(text: string): boolean {
  const match = /^\s*:::(?:section|subsection|footnote)\{/.exec(text);
  if (!match) return true;
  const chars = [...text.slice(match[0].length)];
  let depth = 1;
  for (let index = 0; index < chars.length; index += 1) {
    const ch = chars[index];
    const next = chars[index + 1];
    if (ch === "\\" && (next === "{" || next === "}" || next === "\\")) {
      index += 1;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return chars.slice(index + 1).join("").trim().length > 0;
      }
    }
  }
  return true;
}

function demotedBottomOffsets(slide: ParsedSlide): number[] {
  const nonEmptyMapBlocks: MapBlock[] = slide.map.blocks.filter((block) => !block.empty_placeholder);
  const offsets: number[] = [];

  if (["two-column", "three-column"].includes(slide.layout)) {
    for (const region of slide.regions) {
      const layout = slidePositionLayout(region);
      region.forEach((block, regionIndex) => {
        if (block.position?.vertical === "bottom" && layout.verticals[regionIndex] === "top") {
          const globalIndex = slide.blocks.indexOf(block);
          const mapped = nonEmptyMapBlocks[globalIndex];
          if (mapped) offsets.push(mapped.range.start);
        }
      });
    }
  } else {
    const contentBlocks = slide.title ? slide.blocks.slice(1) : slide.blocks;
    const contentOffset = slide.title ? 1 : 0;
    const layout = slidePositionLayout(contentBlocks);
    contentBlocks.forEach((block, localIndex) => {
      if (block.position?.vertical === "bottom" && layout.verticals[localIndex] === "top") {
        const mapped = nonEmptyMapBlocks[localIndex + contentOffset];
        if (mapped) offsets.push(mapped.range.start);
      }
    });
  }

  return offsets;
}

interface SourceSegment {
  readonly start: number;
  readonly end: number;
  readonly isFootnote: boolean;
}

function collectInspectableSegments(
  source: string,
  slides: readonly ParsedSlide[],
  minOffset = 0
): SourceSegment[] {
  const segments: SourceSegment[] = [];
  for (const slide of slides) {
    for (const block of slide.map.blocks) {
      if (block.empty_placeholder || block.kind === "code") continue;
      const start = Math.max(minOffset, block.range.start);
      if (start < block.range.end && source.slice(start, block.range.end).length > 0) {
        segments.push({ start, end: block.range.end, isFootnote: false });
      }
    }
    for (const directive of slide.map.directives) {
      if (directive.type !== "footnote") continue;
      const start = Math.max(minOffset, directive.range.start);
      if (start < directive.range.end) {
        segments.push({ start, end: directive.range.end, isFootnote: true });
      }
    }
  }
  return segments;
}

function findMediaReferenceOffsets(
  source: string,
  slides: readonly ParsedSlide[],
  refs: readonly string[]
): Map<string, number[]> {
  const result = new Map<string, number[]>();
  const remaining = new Set(refs);
  if (remaining.size === 0) return result;

  const pattern = /!\[((?:\\.|[^\]\n])*)\]\(\s*(?:<([^>\n]+)>|([^\s)]+))(?:\s+[^)]*)?\)/g;
  for (const segment of collectInspectableSegments(source, slides)) {
    const projection = projectMarkdownComments(source.slice(segment.start, segment.end));
    const text = projection.text;
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const rawDest = match[2] ?? match[3] ?? "";
      const candidates = [rawDest, rawDest.replaceAll("\\", "%5C"), rawDest.replaceAll(" ", "%20")];
      for (const ref of candidates) {
        if (!remaining.has(ref)) continue;
        const offset = segment.start + projection.originalOffset(match.index, "after");
        const existing = result.get(ref) ?? [];
        existing.push(offset);
        result.set(ref, existing);
      }
    }
  }
  return result;
}

function stepCanonicalIdentity(directive: MapDirective): string {
  const raw = directive.value?.trim() ?? "";
  if (!raw) return "plain";
  const normalized = raw.replace(/^0+/, "") || "0";
  return `label:${normalized}`;
}

function isCompatibleStepGap(gap: string): boolean {
  if (/^[ \t]*\r?\n/.test(gap) || /\r?\n[ \t]*\r?\n/.test(gap)) return false;
  return gap.split(/\r?\n/).every((line) => line.trim() === "");
}

function resolveStepStackDiagnostics(
  sourceProjection: ReturnType<typeof projectMarkdownComments>,
  slideRangeEnd: number,
  blocks: readonly MapBlock[],
  directives: readonly MapDirective[],
  nonStepPositionIds: ReadonlySet<string>
): { conflicting: MapDirective[]; dangling: MapDirective[] } {
  const compatibleTypes = new Set([
    "position",
    "malformed_step",
    "art",
    "art_invalid",
    "section",
    "subsection",
    "footnote",
  ]);
  const items: Array<
    | { kind: "step"; start: number; end: number; directive: MapDirective }
    | { kind: "compatible"; start: number; end: number }
    | { kind: "barrier"; start: number; end: number }
    | { kind: "block"; start: number; end: number }
  > = [];

  for (const d of directives) {
    if (d.type === "step") {
      items.push({ kind: "step", start: d.range.start, end: d.range.end, directive: d });
    } else if (compatibleTypes.has(d.type) && !nonStepPositionIds.has(d.id)) {
      items.push({ kind: "compatible", start: d.range.start, end: d.range.end });
    } else {
      items.push({ kind: "barrier", start: d.range.start, end: d.range.end });
    }
  }
  for (const b of blocks) {
    if (b.empty_placeholder) continue;
    items.push({ kind: "block", start: b.range.start, end: b.range.end });
  }
  items.sort((a, b) => a.start - b.start || a.end - b.end);

  const conflicting: MapDirective[] = [];
  const dangling: MapDirective[] = [];
  let pending: MapDirective[] = [];
  let lastEnd = 0;

  const finalizeConflict = (stack: readonly MapDirective[]) => {
    const identities = new Set(stack.map(stepCanonicalIdentity));
    if (identities.size > 1 && stack[0]) conflicting.push(stack[0]);
  };
  const orphanStack = () => {
    if (pending.length === 0) return;
    finalizeConflict(pending);
    if (pending[0]) dangling.push(pending[0]);
    pending = [];
  };

  for (const item of items) {
    if (pending.length > 0) {
      const gap = sourceProjection.text.slice(
        sourceProjection.projectedOffset(lastEnd),
        sourceProjection.projectedOffset(item.start)
      );
      if (!isCompatibleStepGap(gap)) {
        orphanStack();
      }
    }
    if (item.kind === "step") {
      pending.push(item.directive);
      lastEnd = item.end;
    } else if (item.kind === "compatible") {
      if (pending.length > 0) lastEnd = item.end;
    } else if (item.kind === "block") {
      if (pending.length > 0) {
        finalizeConflict(pending);
        pending = [];
      }
      lastEnd = item.end;
    } else {
      orphanStack();
      lastEnd = item.end;
    }
  }
  if (pending.length > 0 && lastEnd <= slideRangeEnd) {
    orphanStack();
  }

  return { conflicting, dangling };
}

function collectSlideDiagnostics(
  slide: ParsedSlide,
  sourceProjection: ReturnType<typeof projectMarkdownComments>,
  file: string,
  lineIndex: LineIndex,
  diagnostics: Diagnostic[]
): void {
  const mapSlide: MapSlide = slide.map;
  const directives: readonly MapDirective[] = mapSlide.directives;

  for (const artDiag of mapSlide.art_diagnostics ?? []) {
    const pos = lineIndex.positionAt(artDiag.source_range.start);
    const endPos = lineIndex.positionAt(artDiag.source_range.end);
    diagnostics.push({
      severity: "error",
      code: artDiag.code,
      message: ART_MESSAGES[artDiag.code] ?? `Art diagnostic: ${artDiag.code}`,
      file,
      line: pos.line,
      column: pos.column,
      endLine: endPos.line,
      endColumn: endPos.column,
    });
  }

  const horizontalPositions = new Set(POSITION_VOCABULARY.horizontal);
  const verticalPositions = new Set(POSITION_VOCABULARY.vertical);
  const nonStepPositionIds = new Set<string>();
  let handledInvalidPositionWarnings = 0;

  for (const directive of directives) {
    if (directive.type !== "position") continue;
    const tokens = (directive.value ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
    const hCount = tokens.filter((token) => horizontalPositions.has(token)).length;
    const vCount = tokens.filter((token) => verticalPositions.has(token)).length;
    const invalidTokens = tokens.filter(
      (token) => !horizontalPositions.has(token) && !verticalPositions.has(token)
    );

    if (tokens.length === 0) {
      nonStepPositionIds.add(directive.id);
      handledInvalidPositionWarnings += 1;
      const pos = lineIndex.positionAt(directive.range.start);
      diagnostics.push({
        severity: "error",
        code: "INVALID_ALIGN_TOKEN",
        message: `Empty :::align directive; valid horizontal: ${POSITION_VOCABULARY.horizontal.join(", ")}, vertical: ${POSITION_VOCABULARY.vertical.join(", ")}.`,
        file,
        line: pos.line,
        column: pos.column,
      });
      continue;
    }
    if (invalidTokens.length > 0) {
      if (hCount === 0 && vCount === 0) {
        nonStepPositionIds.add(directive.id);
        handledInvalidPositionWarnings += 1;
      }
      const pos = lineIndex.positionAt(directive.range.start);
      diagnostics.push({
        severity: "error",
        code: "INVALID_ALIGN_TOKEN",
        message: `Unknown alignment token "${invalidTokens.join(", ")}" in :::align directive; valid horizontal: ${POSITION_VOCABULARY.horizontal.join(", ")}, vertical: ${POSITION_VOCABULARY.vertical.join(", ")}.`,
        file,
        line: pos.line,
        column: pos.column,
      });
      continue;
    }
    if (hCount > 1 || vCount > 1) {
      const pos = lineIndex.positionAt(directive.range.start);
      diagnostics.push({
        severity: "error",
        code: "INVALID_ALIGN_TOKEN",
        message: `Conflicting axis tokens in :::align{${tokens.join(" ")}}; specify at most one horizontal and one vertical token.`,
        file,
        line: pos.line,
        column: pos.column,
      });
    }
  }

  const unknownDirectives = [...directives.filter((d) => d.type === "unknown")];
  const malformedSteps = [...directives.filter((d) => d.type === "malformed_step")];
  const stepDirectives = [...directives.filter((d) => d.type === "step")];
  const { conflicting: conflictingStepDirectives, dangling: danglingStepDirectives } =
    resolveStepStackDiagnostics(sourceProjection, mapSlide.source_range.end, mapSlide.blocks, directives, nonStepPositionIds);

  const boundPositionIds = new Set(
    mapSlide.blocks.map((block) => block.position_directive_id).filter((id): id is string => Boolean(id))
  );
  const unboundPositions = [...directives.filter((d) => d.type === "position" && !boundPositionIds.has(d.id))];
  const demotedOffsets = demotedBottomOffsets(slide);

  const nonEmptyBlockStarts = mapSlide.blocks.filter((b) => !b.empty_placeholder).map((b) => b.range.start);
  const firstContentStart = nonEmptyBlockStarts[0] ?? Number.POSITIVE_INFINITY;
  const lastContentEnd = mapSlide.blocks.filter((b) => !b.empty_placeholder).at(-1)?.range.end ?? -1;

  const malformedMarginsByKind: Record<string, MapDirective[]> = {
    section: directives.filter((d) => d.type === "section" && isMalformedMarginDirectiveText(d.text)),
    subsection: directives.filter((d) => d.type === "subsection" && isMalformedMarginDirectiveText(d.text)),
    footnote: directives.filter((d) => d.type === "footnote" && isMalformedMarginDirectiveText(d.text)),
  };
  const misplacedMarginsByKind: Record<string, MapDirective[]> = {
    section: directives.filter((d) => d.type === "section" && !isMalformedMarginDirectiveText(d.text) && d.range.start > firstContentStart),
    subsection: directives.filter((d) => d.type === "subsection" && !isMalformedMarginDirectiveText(d.text) && d.range.start > firstContentStart),
    footnote: directives.filter((d) => d.type === "footnote" && !isMalformedMarginDirectiveText(d.text) && d.range.end < lastContentEnd),
  };

  for (const warning of slide.warnings) {
    if (warning === "Unknown or malformed presentation directive was removed.") {
      const d = unknownDirectives.shift();
      if (!d && handledInvalidPositionWarnings > 0) {
        handledInvalidPositionWarnings -= 1;
        continue;
      }
      const pos = lineIndex.positionAt(d?.range.start ?? mapSlide.source_range.start);
      diagnostics.push({
        severity: "error",
        code: "UNKNOWN_OR_MALFORMED_DIRECTIVE",
        message: warning,
        file,
        line: pos.line,
        column: pos.column,
      });
      continue;
    }

    if (warning === "Malformed step directive was removed; use :::step or :::step{N} on its own line.") {
      const d = malformedSteps.shift();
      const pos = lineIndex.positionAt(d?.range.start ?? mapSlide.source_range.start);
      diagnostics.push({
        severity: "error",
        code: "MALFORMED_STEP_DIRECTIVE",
        message: warning,
        file,
        line: pos.line,
        column: pos.column,
      });
      continue;
    }

    const malformedMarginMatch = /^Malformed (section|subsection|footnote) margin directive was removed\.$/.exec(warning);
    if (malformedMarginMatch) {
      const kind = malformedMarginMatch[1]!;
      const d = malformedMarginsByKind[kind]?.shift();
      const pos = lineIndex.positionAt(d?.range.start ?? mapSlide.source_range.start);
      diagnostics.push({
        severity: "error",
        code: "MALFORMED_MARGIN_DIRECTIVE",
        message: warning,
        file,
        line: pos.line,
        column: pos.column,
      });
      continue;
    }

    const misplacedMarginMatch = /^(Section|Subsection|Footnote) margin directive must appear/.exec(warning);
    if (misplacedMarginMatch) {
      const kind = misplacedMarginMatch[1]!.toLowerCase();
      const d = misplacedMarginsByKind[kind]?.shift() ?? directives.find((item) => item.type === kind);
      const pos = lineIndex.positionAt(d?.range.start ?? mapSlide.source_range.start);
      diagnostics.push({
        severity: "error",
        code: "MISPLACED_MARGIN_DIRECTIVE",
        message: warning,
        file,
        line: pos.line,
        column: pos.column,
      });
      continue;
    }

    if (warning === "Dangling directive: alignment has no following Markdown block.") {
      const d = unboundPositions.pop();
      const pos = lineIndex.positionAt(d?.range.start ?? mapSlide.source_range.start);
      diagnostics.push({
        severity: "warning",
        code: "DANGLING_ALIGN_DIRECTIVE",
        message: warning,
        file,
        line: pos.line,
        column: pos.column,
      });
      continue;
    }

    if (warning === "Step directive has no following contiguous Markdown group; place content immediately below it without a blank line.") {
      const d = danglingStepDirectives.shift() ?? stepDirectives.shift();
      const pos = lineIndex.positionAt(d?.range.start ?? mapSlide.source_range.start);
      diagnostics.push({
        severity: "warning",
        code: "DANGLING_STEP_DIRECTIVE",
        message: warning,
        file,
        line: pos.line,
        column: pos.column,
      });
      continue;
    }

    if (warning === "Conflicting step directives in one stack; the last valid step directive takes effect.") {
      const d = conflictingStepDirectives.shift() ?? stepDirectives.shift();
      const pos = lineIndex.positionAt(d?.range.start ?? mapSlide.source_range.start);
      diagnostics.push({
        severity: "warning",
        code: "CONFLICTING_STEP_STACK",
        message: warning,
        file,
        line: pos.line,
        column: pos.column,
      });
      continue;
    }

    if (warning === NON_TRAILING_BOTTOM_WARNING) {
      const offset = demotedOffsets.shift() ?? mapSlide.source_range.start;
      const pos = lineIndex.positionAt(offset);
      diagnostics.push({
        severity: "warning",
        code: "NON_TRAILING_BOTTOM_PLACEMENT",
        message: warning,
        file,
        line: pos.line,
        column: pos.column,
      });
      continue;
    }

    const pos = lineIndex.positionAt(mapSlide.source_range.start);
    diagnostics.push({
      severity: "warning",
      code: "WORK_MODEL_WARNING",
      message: warning,
      file,
      line: pos.line,
      column: pos.column,
    });
  }
}

function normalizeMathKey(expr: string): string {
  return expr.replace(/\s+/g, " ").trim();
}

function checkMathErrors(
  source: string,
  file: string,
  lineIndex: LineIndex,
  slides: readonly ParsedSlide[],
  renderedHtml: string,
  diagnostics: Diagnostic[]
): void {
  const frontMatter = initialFrontMatter(source);
  const bodyStart = frontMatter ? frontMatter.bodyStart : 0;

  // Section and subsection margins render via escapeHtml, not KaTeX.
  const excludedRanges = slides.flatMap((slide) =>
    slide.map.directives
      .filter((d) => d.type === "section" || d.type === "subsection")
      .map((d) => d.range)
  );

  const flaggedExpressions = new Set<string>();
  const segments = collectInspectableSegments(source, slides, bodyStart);

  for (const segment of segments) {
    const rawSegment = source.slice(segment.start, segment.end);
    const segProjection = projectMarkdownComments(rawSegment);
    const spans = scanMathSource(segProjection.text);

    for (const math of spans) {
      // Inline math cannot cross a blank line (paragraph separator).
      if (!math.display && /\r?\n[ \t]*\r?\n/.test(math.interior)) continue;

      const origStart = segment.start + segProjection.originalOffset(math.start, "after");
      if (excludedRanges.some((r) => origStart >= r.start && origStart < r.end)) continue;

      const lineStart = Math.max(
        segProjection.text.lastIndexOf("\n", math.start - 1),
        segProjection.text.lastIndexOf("\r", math.start - 1)
      ) + 1;
      const openingPrefix = segProjection.text.slice(lineStart, math.start);
      const insideBlockquote =
        !segment.isFootnote &&
        /^(?:[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+|[ \t]*>[ \t]*)*[ \t]*>[ \t]*$/.test(openingPrefix);

      let interior = math.interior;
      if (insideBlockquote) {
        interior = interior.replace(/^(?:[ \t]*>[ \t]?)+/gm, "");
      }
      const expr = interior.trim();

      try {
        katex.renderToString(expr, {
          displayMode: math.display,
          throwOnError: true,
          trust: false,
          strict: "ignore",
          output: "mathml",
        });
      } catch (error) {
        flaggedExpressions.add(normalizeMathKey(expr));
        const pos = lineIndex.positionAt(origStart);
        const message = error instanceof Error ? error.message.replace(/^KaTeX parse error:\s*/, "") : String(error);
        diagnostics.push({
          severity: "error",
          code: "MATH_ERROR",
          message: `KaTeX math error: ${message}`,
          file,
          line: pos.line,
          column: pos.column,
        });
      }
    }
  }

  // Belt-and-suspenders check against renderer output in case markdown-it block
  // rules surface a math-error not seen by scanMathSource.
  const mathErrorPattern = /<span class="math-error"[^>]*>([^<]*)<\/span>/g;
  let match: RegExpExecArray | null;
  while ((match = mathErrorPattern.exec(renderedHtml)) !== null) {
    const raw = (match[1] ?? "")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&amp;", "&")
      .trim();
    if (!flaggedExpressions.has(normalizeMathKey(raw))) {
      diagnostics.push({
        severity: "error",
        code: "MATH_ERROR",
        message: `KaTeX math error in formula: ${raw || "(invalid TeX)"}`,
        file,
        line: null,
        column: null,
      });
    }
  }
}

function checkMedia(
  input: ResolvedInput,
  slides: readonly ParsedSlide[],
  lineIndex: LineIndex,
  diagnostics: Diagnostic[]
): void {
  const refs = collectMediaReferences(input.source);
  const offsets = findMediaReferenceOffsets(input.source, slides, refs);
  const seenUnsafeOffsets = new Set<number>();

  for (const ref of refs) {
    const offset = offsets.get(ref)?.[0];
    if (offset !== undefined && /^(?:javascript|data|vbscript|file):/i.test(ref)) {
      seenUnsafeOffsets.add(offset);
    }
    const pos = offset !== undefined ? lineIndex.positionAt(offset) : null;

    if (/^https?:\/\//i.test(ref)) {
      diagnostics.push({
        severity: "warning",
        code: "REMOTE_IMAGE",
        message: `Remote image URL "${ref}" is blocked by Desktop CSP.`,
        file: input.displayFile,
        line: pos?.line ?? null,
        column: pos?.column ?? null,
      });
      continue;
    }

    if (/^(?:javascript|data|vbscript|file):/i.test(ref)) {
      diagnostics.push({
        severity: "error",
        code: "UNSAFE_MEDIA_URI",
        message: `Unsupported or stripped media URI "${ref}".`,
        file: input.displayFile,
        line: pos?.line ?? null,
        column: pos?.column ?? null,
      });
      continue;
    }

    if (/^elef-asset:/i.test(ref)) {
      const digestMatch = /^elef-asset:([a-f0-9]{64})$/i.exec(ref);
      if (!digestMatch) {
        diagnostics.push({
          severity: "error",
          code: "INVALID_ASSET_REF",
          message: `Invalid elef-asset reference "${ref}": expected elef-asset:<64-hex sha256>.`,
          file: input.displayFile,
          line: pos?.line ?? null,
          column: pos?.column ?? null,
        });
        continue;
      }
      if (!input.workDir) {
        diagnostics.push({
          severity: "error",
          code: "MISSING_ASSET",
          message: `Cannot resolve "${ref}" without a work folder on disk.`,
          file: input.displayFile,
          line: pos?.line ?? null,
          column: pos?.column ?? null,
        });
        continue;
      }
      try {
        const asset = resolveElefAsset(input.workDir, digestMatch[1]!);
        if (input.kind === "document" && asset.contentType === "video/mp4") {
          diagnostics.push({
            severity: "error",
            code: "MP4_IN_DOCUMENT",
            message: `MP4 video "${ref}" is not supported in document works (presentation.md only).`,
            file: input.displayFile,
            line: pos?.line ?? null,
            column: pos?.column ?? null,
          });
        }
      } catch (error) {
        const code = error instanceof CliRuntimeError ? error.code : "MISSING_ASSET";
        const message = error instanceof Error ? error.message : String(error);
        diagnostics.push({
          severity: "error",
          code,
          message,
          file: input.displayFile,
          line: pos?.line ?? null,
          column: pos?.column ?? null,
        });
      }
      continue;
    }

    if (!input.workDir) {
      const escaping = ref.startsWith("/") || ref.includes("..") || ref.includes("\\");
      diagnostics.push({
        severity: "error",
        code: escaping ? "ESCAPING_MEDIA_PATH" : "MISSING_MEDIA",
        message: escaping
          ? `Escaping local media path "${ref}" is not allowed.`
          : `Cannot resolve local media path "${ref}" without a work folder on disk.`,
        file: input.displayFile,
        line: pos?.line ?? null,
        column: pos?.column ?? null,
      });
      continue;
    }

    try {
      const asset = resolveLocalImagePath(input.workDir, ref);
      if (input.kind === "document" && (asset.contentType === "video/mp4" || /\.mp4$/i.test(ref))) {
        diagnostics.push({
          severity: "error",
          code: "MP4_IN_DOCUMENT",
          message: `MP4 video "${ref}" is not supported in document works (presentation.md only).`,
          file: input.displayFile,
          line: pos?.line ?? null,
          column: pos?.column ?? null,
        });
      }
    } catch (error) {
      const code = error instanceof CliRuntimeError ? error.code : "MISSING_MEDIA";
      const message = error instanceof Error ? error.message : String(error);
      diagnostics.push({
        severity: "error",
        code,
        message,
        file: input.displayFile,
        line: pos?.line ?? null,
        column: pos?.column ?? null,
      });
    }
  }

  // Flag raw markdown image syntax using stripped/blocked URI schemes
  // (javascript:, vbscript:, file:, data:) in non-code blocks and footnotes
  // when markdown-it dropped the token instead of emitting an image node.
  const unsafeImagePattern =
    /!\[((?:\\.|[^\]\n])*)\]\(\s*(?:<((?:javascript|vbscript|file|data):[^>\n]+)>|((?:javascript|vbscript|file|data):))/gi;
  for (const segment of collectInspectableSegments(input.source, slides)) {
    const rawSegment = input.source.slice(segment.start, segment.end);
    const projection = projectMarkdownComments(rawSegment);
    const sanitizedText = projection.text.replace(/`+[^`]*`+/g, (span) => " ".repeat(span.length));
    unsafeImagePattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = unsafeImagePattern.exec(sanitizedText)) !== null) {
      let backslashes = 0;
      for (let idx = match.index - 1; idx >= 0 && sanitizedText[idx] === "\\"; idx -= 1) {
        backslashes += 1;
      }
      if (backslashes % 2 === 1) continue;
      let uri = match[2] ?? "";
      if (!uri && match[3]) {
        const destStart = match.index + match[0].length - match[3].length;
        let depth = 0;
        let end = destStart;
        for (; end < sanitizedText.length; end += 1) {
          const ch = sanitizedText[end]!;
          if (/\s/.test(ch)) break;
          if (ch === "(") {
            depth += 1;
          } else if (ch === ")") {
            if (depth === 0) break;
            depth -= 1;
          }
        }
        uri = sanitizedText.slice(destStart, end);
      }
      const origOffset = segment.start + projection.originalOffset(match.index, "after");
      if (seenUnsafeOffsets.has(origOffset)) continue;
      seenUnsafeOffsets.add(origOffset);
      const pos = lineIndex.positionAt(origOffset);
      diagnostics.push({
        severity: "error",
        code: "UNSAFE_MEDIA_URI",
        message: `Unsupported or stripped media URI "${uri}".`,
        file: input.displayFile,
        line: pos.line,
        column: pos.column,
      });
    }
  }
}

function checkDocumentLinks(
  input: ResolvedInput,
  libraryDocuments: readonly LinkableDocument[],
  lineIndex: LineIndex,
  diagnostics: Diagnostic[]
): void {
  const resolver = createDocumentLinkResolver(libraryDocuments);
  const tokens = extractDocumentLinkTokens(input.source);
  for (const token of tokens) {
    const [targetRaw] = token.title.trim().split("|", 2);
    const target = (targetRaw ?? "").trim();
    if (!target || target.length > 200 || /[\u0000-\u001f]/.test(target) || !isLinkableDocumentTitle(target)) {
      continue;
    }
    if (!resolver(target)) {
      const pos = lineIndex.positionAt(token.start);
      diagnostics.push({
        severity: "warning",
        code: "UNRESOLVED_DOCUMENT_LINK",
        message: `Unresolved document link [[${target}]].`,
        file: input.displayFile,
        line: pos.line,
        column: pos.column,
      });
    }
  }
}

function sortDiagnostics(diagnostics: Diagnostic[]): Diagnostic[] {
  return [...diagnostics].sort((left, right) => {
    const fileCmp = left.file.localeCompare(right.file);
    if (fileCmp !== 0) return fileCmp;
    const leftLine = left.line ?? Number.MAX_SAFE_INTEGER;
    const rightLine = right.line ?? Number.MAX_SAFE_INTEGER;
    if (leftLine !== rightLine) return leftLine - rightLine;
    const leftCol = left.column ?? Number.MAX_SAFE_INTEGER;
    const rightCol = right.column ?? Number.MAX_SAFE_INTEGER;
    if (leftCol !== rightCol) return leftCol - rightCol;
    if (left.severity !== right.severity) return left.severity === "error" ? -1 : 1;
    const codeCmp = left.code.localeCompare(right.code);
    if (codeCmp !== 0) return codeCmp;
    return left.message.localeCompare(right.message);
  });
}

export function runCheckAnalysis(
  input: ResolvedInput,
  options: { strict: boolean; libraryDir?: string }
): CheckResult {
  const diagnostics: Diagnostic[] = [];
  const lineIndex = new LineIndex(input.source);

  if (input.sourceType === "work-folder" && input.workDir) {
    for (const symlinkedFile of input.symlinkedMarkdownFiles) {
      diagnostics.push({
        severity: "error",
        code: "SYMLINK_REJECTED",
        message: `Symlinked Markdown file "${symlinkedFile}" is not allowed in work folder.`,
        file: symlinkedFile,
        line: 1,
        column: 1,
      });
    }

    if (input.folderName) {
      for (const warning of workFolderNameWarnings(input.folderName)) {
        diagnostics.push({
          severity: "warning",
          code: "UNSAFE_FOLDER_NAME",
          message: warning,
          file: input.folderName,
          line: null,
          column: null,
        });
      }
    }

    const manifest = readAndValidateManifest(input.workDir);
    if (!manifest.valid && manifest.error) {
      diagnostics.push({
        severity: "error",
        code: "INVALID_MANIFEST",
        message: manifest.error,
        file: MANIFEST_FILE,
        line: 1,
        column: 1,
      });
    } else if (manifest.newerVersionWarning) {
      diagnostics.push({
        severity: "warning",
        code: "MANIFEST_NEWER_VERSION",
        message: manifest.newerVersionWarning,
        file: MANIFEST_FILE,
        line: 1,
        column: 1,
      });
    }
  }

  let libraryDocuments: LinkableDocument[] | null = null;
  if (options.libraryDir !== undefined) {
    libraryDocuments = discoverLibraryDocuments(options.libraryDir);
  }

  checkFrontMatter(input.source, input.displayFile, lineIndex, diagnostics);

  const structure = buildEditorStructure(input.source, {
    sourceName: input.title,
    mode: input.kind,
  });

  const sourceProjection = projectMarkdownComments(input.source);
  for (const slide of structure.slides) {
    collectSlideDiagnostics(slide, sourceProjection, input.displayFile, lineIndex, diagnostics);
  }

  const preview = renderPreviewCore({
    source: input.source,
    kind: input.kind,
    title: input.title,
    allowRemoteMedia: true,
    ...(libraryDocuments ? { documentNodes: libraryDocuments } : {}),
  });

  checkMathErrors(input.source, input.displayFile, lineIndex, structure.slides, preview.html, diagnostics);
  checkMedia(input, structure.slides, lineIndex, diagnostics);

  if (libraryDocuments) {
    checkDocumentLinks(input, libraryDocuments, lineIndex, diagnostics);
  }

  const sorted = sortDiagnostics(diagnostics);
  const errors = sorted.filter((d) => d.severity === "error");
  const warnings = sorted.filter((d) => d.severity === "warning");

  const blockCount = structure.slides.reduce((total, slide) => total + slide.blocks.length, 0);
  const summary: CheckSummary = {
    kind: input.kind,
    slideCount: structure.editorMap.slides.length,
    blockCount,
    style: {
      theme: structure.style.theme,
      typography: structure.style.typography,
      presentationTheme: presentationTheme(structure.style.theme, structure.style.typography),
    },
    errorCount: errors.length,
    warningCount: warnings.length,
  };

  const ok = errors.length === 0 && (!options.strict || warnings.length === 0);

  return {
    schemaVersion: 1,
    command: "check",
    ok,
    strict: options.strict,
    input: {
      target: input.target,
      sourceType: input.sourceType,
      sourceFile: input.sourceFile,
      workDir: input.workDir,
    },
    summary,
    errors,
    warnings,
    diagnostics: sorted,
  };
}
