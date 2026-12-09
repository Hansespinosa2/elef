import { presentationTheme, type LinkableDocument } from "@elef/work-model";
import { bareChrome, collectMediaReferences, renderPreviewCore, type MediaMap, type RendererChrome } from "@elef/renderer";
import { ELEF_STYLES } from "#elef-cli/styles";
import { CliRuntimeError, type ResolvedInput } from "./types.js";
import { discoverLibraryDocuments, resolveElefAsset, resolveLocalImagePath } from "./work_folder.js";

export interface RenderOptions {
  readonly fragment: boolean;
  readonly theme?: string;
  readonly typography?: string;
  readonly libraryDir?: string;
}

export interface RenderedOutput {
  readonly html: string;
  readonly style: {
    readonly theme: string;
    readonly typography: string;
    readonly presentationTheme: string;
  };
  readonly warnings: readonly string[];
}

function escapeHtmlText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

// Standalone unscripted presentation/document host framing rules: ensures
// documents render on their themed paper surface without client pagination JS
// and slides stay centered without clipping on narrower viewports.
const STANDALONE_SHELL_CSS = `
.presentation-print .presentation-print-slides {
  justify-items: center;
  padding: 1.5rem;
}
.presentation-print .presentation-print-slides > .slide-frame {
  width: 1280px;
  max-width: none;
}
.document-print .document-print-pages {
  padding: 1.5rem;
}
.document-print .document-surface:not(.is-paginated) {
  background: var(--document-page-background);
  border: 1px solid var(--document-page-border);
  border-radius: 0.75rem;
  box-shadow: 0 24px 60px rgba(35, 29, 20, 0.08);
  box-sizing: border-box;
  color: var(--document-page-ink);
  margin: 0 auto;
  max-width: 210mm;
  min-height: 297mm;
  padding: 16mm;
}
@media print {
  .presentation-print .presentation-print-slides {
    padding: 0;
  }
  .presentation-print .presentation-print-slides > .slide-frame {
    width: 13.333in;
  }
  .document-print .document-print-pages {
    padding: 0;
  }
  .document-print .document-surface:not(.is-paginated) {
    border: 0;
    border-radius: 0;
    box-shadow: none;
    margin: 0;
    max-width: none;
    min-height: 0;
    padding: 16mm;
  }
}
`.trim();

// Extend bareChrome with print.html.erb's slide-frame wrapper while keeping
// output completely free of editor controls, scripts, or Stimulus hooks.
const standalonePrintChrome: RendererChrome = {
  ...bareChrome,
  emptySlide: () => `<div class="empty-slide"><p>Empty slide</p></div>`,
  slideFrame: (input) => `<div class="slide-frame">${bareChrome.slideFrame(input)}</div>`,
  presentationRoot: ({ inner }) => `<div class="slides presentation-print-slides">${inner}</div>`,
};

function buildInlineMediaMap(input: ResolvedInput): MediaMap {
  const refs = collectMediaReferences(input.source);
  const mediaMap: Record<string, { src: string; contentType: string }> = {};

  for (const ref of refs) {
    if (/^https?:\/\//i.test(ref)) continue;
    if (/^(?:javascript|data|vbscript|file):/i.test(ref)) {
      throw new CliRuntimeError("UNSAFE_MEDIA_URI", `Unsupported or unsafe media URI "${ref}".`);
    }

    if (/^elef-asset:/i.test(ref)) {
      const digestMatch = /^elef-asset:([a-f0-9]{64})$/i.exec(ref);
      if (!digestMatch) {
        throw new CliRuntimeError("INVALID_ASSET_REF", `Invalid elef-asset reference: ${ref}`);
      }
      if (!input.workDir) {
        throw new CliRuntimeError("MISSING_ASSET", `Cannot resolve "${ref}" without a work folder directory.`);
      }
      const asset = resolveElefAsset(input.workDir, digestMatch[1]!);
      if (input.kind === "document" && asset.contentType === "video/mp4") {
        throw new CliRuntimeError("MP4_IN_DOCUMENT", `MP4 video "${ref}" is not supported in document works.`);
      }
      mediaMap[ref] = {
        src: `data:${asset.contentType};base64,${asset.bytes.toString("base64")}`,
        contentType: asset.contentType,
      };
      continue;
    }

    if (!input.workDir) {
      throw new CliRuntimeError("MISSING_MEDIA", `Cannot resolve local media "${ref}" without a work folder directory.`);
    }
    const asset = resolveLocalImagePath(input.workDir, ref);
    if (input.kind === "document" && (asset.contentType === "video/mp4" || /\.mp4$/i.test(ref))) {
      throw new CliRuntimeError("MP4_IN_DOCUMENT", `MP4 video "${ref}" is not supported in document works.`);
    }
    mediaMap[ref] = {
      src: `data:${asset.contentType};base64,${asset.bytes.toString("base64")}`,
      contentType: asset.contentType,
    };
  }

  return mediaMap;
}

export function renderWork(input: ResolvedInput, options: RenderOptions): RenderedOutput {
  const mediaMap = buildInlineMediaMap(input);
  let libraryDocuments: LinkableDocument[] = [];
  if (options.libraryDir !== undefined) {
    libraryDocuments = discoverLibraryDocuments(options.libraryDir);
  }

  const styleOverrides = {
    ...(options.theme !== undefined ? { theme: options.theme } : {}),
    ...(options.typography !== undefined ? { typography: options.typography } : {}),
  };

  const preview = renderPreviewCore(
    {
      source: input.source,
      kind: input.kind,
      title: input.title,
      documentNodes: libraryDocuments,
      mediaMap,
      allowRemoteMedia: true,
      style: styleOverrides,
    },
    options.fragment ? {} : { chrome: standalonePrintChrome }
  );

  const presTheme = presentationTheme(preview.style.theme, preview.style.typography);
  const styleSummary = {
    theme: preview.style.theme,
    typography: preview.style.typography,
    presentationTheme: presTheme,
  };

  if (options.fragment) {
    return {
      html: preview.html,
      style: styleSummary,
      warnings: preview.warnings,
    };
  }

  const { theme, typography } = preview.style;
  const mainBody =
    input.kind === "document"
      ? `<main class="document-print work-theme-${theme} work-typography-${typography} document-theme-${theme} document-typography-${typography}"><div class="document-print-pages"><div class="document-reader document-theme-${theme} document-typography-${typography} work-theme-${theme} work-typography-${typography}"><div class="document-surface">${preview.html}</div></div></div></main>`
      : `<main class="presentation-print presentation-surface work-theme-${theme} work-typography-${typography} slides-theme-${theme} slides-typography-${typography} slides-presentation-${presTheme}">${preview.html}</main>`;

  const html = [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>${escapeHtmlText(input.title)}</title>`,
    `<style data-elef-layer="tailwind">${ELEF_STYLES.tailwindCss}</style>`,
    `<style data-elef-layer="katex">${ELEF_STYLES.katexCss}</style>`,
    `<style data-elef-layer="application">${ELEF_STYLES.applicationCss}</style>`,
    `<style data-elef-layer="standalone-shell">${STANDALONE_SHELL_CSS}</style>`,
    "</head>",
    `<body class="presentation-body">${mainBody}</body>`,
    "</html>",
    "",
  ].join("\n");

  return {
    html,
    style: styleSummary,
    warnings: preview.warnings,
  };
}
