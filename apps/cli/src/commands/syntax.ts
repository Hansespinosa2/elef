import {
  ART_DIAGNOSTICS,
  MARGIN_SETTING_KEYS,
  METADATA_BOOLEAN_VALUES,
  METADATA_TOP_LEVEL_KEYS,
  metadataValueChoices,
  NON_TRAILING_BOTTOM_WARNING,
  POSITION_VOCABULARY,
  PRESENTATION_THEMES,
  presentationTheme,
  THEME_VALUES,
  TYPOGRAPHY_VALUES,
} from "@elef/work-model";
import {
  ASSET_TYPES,
  EXIT_OK,
  MANIFEST_FILE,
  MANIFEST_SCHEMA_VERSION,
  MAX_ASSET_BYTES,
  MAX_SOURCE_BYTES,
  MAX_WORK_FOLDER_MEDIA_BYTES,
  PORTABLE_DOCUMENT_LINK_KEYS,
} from "../constants.js";
import { writeJson } from "../format.js";

export interface SyntaxCommandOptions {
  readonly json: boolean;
}

function buildSyntaxSchema() {
  const frontMatterKeys = METADATA_TOP_LEVEL_KEYS.map((key) => {
    if (key === "show-in-margin") {
      return {
        key,
        type: "mapping",
        subkeys: [...MARGIN_SETTING_KEYS],
        values: [...METADATA_BOOLEAN_VALUES],
      };
    }
    return {
      key,
      type: "scalar",
      values: [...(metadataValueChoices(key) ?? [])],
    };
  });

  const presentationThemeMatrix: Array<{
    theme: string;
    typography: string;
    presentationTheme: string;
  }> = [];
  for (const theme of THEME_VALUES) {
    for (const typography of TYPOGRAPHY_VALUES) {
      presentationThemeMatrix.push({
        theme,
        typography,
        presentationTheme: presentationTheme(theme, typography),
      });
    }
  }

  return {
    schemaVersion: 1,
    command: "syntax",
    workKinds: [
      { kind: "presentation", preferredFile: "presentation.md", slideDelimiter: "---" },
      { kind: "document", preferredFile: "document.md", slideDelimiter: null },
    ],
    frontMatter: {
      topLevelKeys: METADATA_TOP_LEVEL_KEYS,
      portableKeys: PORTABLE_DOCUMENT_LINK_KEYS,
      themes: [...THEME_VALUES],
      typosOrLegacyValuesIgnored: "Unknown top-level keys emit warnings; invalid theme/typography/show-in-margin values fail validation.",
      typographies: [...TYPOGRAPHY_VALUES],
      presentationThemes: [...PRESENTATION_THEMES],
      presentationThemeMatrix,
      marginSettingKeys: [...MARGIN_SETTING_KEYS],
      booleanValues: [...METADATA_BOOLEAN_VALUES],
      keys: frontMatterKeys,
    },
    directives: {
      align: {
        names: ["align", "position"],
        syntax: ":::align{<horizontal> <vertical>}",
        scope: ["presentation", "document"],
        horizontal: [...POSITION_VOCABULARY.horizontal],
        vertical: [...POSITION_VOCABULARY.vertical],
        nonTrailingBottomRule: NON_TRAILING_BOTTOM_WARNING,
      },
      art: {
        name: "art",
        syntax: ":::art or :::art horizontal",
        scope: ["presentation", "document"],
        target: "Following root Markdown list, vertical by default. Use Label - description for supporting text.",
        diagnostics: Object.values(ART_DIAGNOSTICS),
      },
      step: {
        name: "step",
        syntax: ":::step or :::step{N}",
        scope: ["presentation"],
        target: "Immediately following contiguous Markdown group without blank lines",
      },
      margins: {
        names: ["section", "subsection", "footnote"],
        syntax: [":::section{Text}", ":::subsection{Text}", ":::footnote{Markdown}"],
        scope: ["presentation"],
        placement: {
          section: "beginning of slide",
          subsection: "beginning of slide",
          footnote: "end of slide",
        },
      },
    },
    codeFences: {
      pythonExecutable: ["python run", "python run show-code", "py run", "py run show-code"],
      diagrams: ["mermaid"],
    },
    math: {
      inlineDelimiters: [["$", "$"], ["\\(", "\\)"]],
      displayDelimiters: [["$$", "$$"], ["\\[", "\\]"]],
      renderer: "KaTeX (MathML)",
    },
    links: {
      syntax: ["[[Title]]", "[[Title|Display]]", "[[document:<key>]]", "[[id:<id>]]"],
      portableFrontMatterKeys: [...PORTABLE_DOCUMENT_LINK_KEYS],
    },
    media: {
      references: [
        '![alt](elef-asset:<sha256> "fit:contain|cover")',
        "![alt](images/<relative-path>)",
      ],
      fitValues: ["contain", "cover"],
      supportedAssets: ASSET_TYPES.map(([extension, contentType]) => ({ extension, contentType })),
      presentationOnlyTypes: ["video/mp4"],
    },
    comments: {
      syntax: "<!-- comment -->",
      note: "Preserved in Markdown source; omitted from rendered HTML and diagnostics; literal in code blocks and YAML front-matter values.",
    },
    workFolder: {
      manifestFile: MANIFEST_FILE,
      manifestSchemaVersion: MANIFEST_SCHEMA_VERSION,
      limits: {
        maxSourceBytes: MAX_SOURCE_BYTES,
        maxAssetBytes: MAX_ASSET_BYTES,
        maxWorkFolderMediaBytes: MAX_WORK_FOLDER_MEDIA_BYTES,
      },
    },
  };
}

function formatSyntaxText(schema: ReturnType<typeof buildSyntaxSchema>): string {
  const lines: string[] = [
    "Elef Authoring & Directive Reference",
    "",
    "Work Kinds:",
    "  presentation  presentation.md (slides separated by ---)",
    "  document      document.md (continuous prose)",
    "",
    "Front Matter (YAML between leading --- fences):",
    `  theme          ${schema.frontMatter.themes.join(" | ")}`,
    `  typography     ${schema.frontMatter.typographies.join(" | ")}`,
    `  show-in-margin ${schema.frontMatter.marginSettingKeys.join(", ")} (${schema.frontMatter.booleanValues.join(" | ")})`,
    `  portable keys  ${schema.frontMatter.portableKeys.join(", ")}`,
    `  surfaces       ${schema.frontMatter.presentationThemes.join(" | ")}`,
    "",
    "Directives:",
    `  :::align{...} / :::position{...}  horizontal: ${schema.directives.align.horizontal.join(", ")}; vertical: ${schema.directives.align.vertical.join(", ")}`,
    `  :::art [horizontal]               binds immediately following list (ul=peers, ol=sequence); codes: ${schema.directives.art.diagnostics.join(", ")}`,
    "  :::step / :::step{N}              presentation reveal group (no blank line before content)",
    "  :::section{...}                   slide top margin (start of slide)",
    "  :::subsection{...}                slide top margin (start of slide)",
    "  :::footnote{...}                  slide bottom margin (end of slide)",
    "",
    "Math & Code:",
    "  inline math    $...$ or \\(...\\)",
    "  display math   $$...$$ or \\[...\\]",
    `  python fences  ${schema.codeFences.pythonExecutable.join(", ")}`,
    "  diagrams       ```mermaid",
    "",
    "Links, Media & Comments:",
    "  document links [[Title]], [[Title|Label]], [[document:<key>]], [[id:<id>]]",
    '  assets         ![alt](elef-asset:<sha256> "fit:contain|cover") or ![alt](images/<path>)',
    `  media types    ${ASSET_TYPES.map(([ext]) => ext).join(", ")} (mp4 presentation-only)`,
    "  comments       <!-- ... --> (omitted from output; literal in code & YAML values)",
  ];
  return `${lines.join("\n")}\n`;
}

export function runSyntaxCommand(options: SyntaxCommandOptions): {
  exitCode: number;
  stdout: string;
  stderr: string;
} {
  const schema = buildSyntaxSchema();
  const stdout = options.json ? writeJson(schema) : formatSyntaxText(schema);
  return { exitCode: EXIT_OK, stdout, stderr: "" };
}
