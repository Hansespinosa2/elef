import { test } from "node:test";
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";

import {
  blockMarkup,
  colorHex,
  createPresentation,
  createRenderStage,
  cssCharSpacing,
  cssFontSize,
  dataUriToBlob,
  downloadBlob,
  escapeHtml,
  exportPptxModel,
  gradientBackground,
  pixelRectToInches,
  primaryFont,
  rootThemeColor,
  safeHyperlink,
  slideMarkup,
} from "../src/features/export/pptx.js";
import {
  EXPORT_FORMATS,
  exportFormatById,
  exportFormatsFor,
} from "../src/features/export/registry.js";
import {
  buildPptxModel,
  normalizeExportFilename,
} from "../src/features/export/pptx_model.js";

void downloadBlob;

function testModel() {
  return {
    filename: "work.pptx",
    version: "draft",
    presentation: {
      title: "Work",
      theme: "dark",
      typography: "technical",
      width: 1280,
      height: 720,
      fonts: { technical: "Courier, monospace", modern: "Arial, sans-serif", body: "Georgia, serif" },
    },
    margin_settings: { section: "S", subsection: "Sub", footnote: true, slide_count: true },
    slides: [
      {
        index: 0,
        layout: "statement",
        section: "S",
        subsection: "Sub",
        title_html: "<h1>Title</h1>",
        title_position: null,
        regions: [],
        blocks: [],
        footnote_html: "",
      },
    ],
  };
}

test("export registry is the only format-rule source", () => {
  assert.equal(EXPORT_FORMATS.length, 3);
  assert.equal(exportFormatById("pptx")?.engine, "pptx");
  assert.equal(exportFormatById("pdf")?.engine, "print");
  assert.equal(exportFormatById("print"), null);
  assert.equal(exportFormatById("unknown"), null);

  const webPresentation = exportFormatsFor({ kind: "presentation", host: "web" }).map((format) => format.id);
  assert.ok(webPresentation.includes("pptx"));
  assert.ok(webPresentation.includes("pdf"));

  const desktopPresentation = exportFormatsFor({ kind: "presentation", host: "desktop" }).map((format) => format.id);
  assert.ok(desktopPresentation.includes("pptx"));
  assert.ok(desktopPresentation.includes("pdf"));
  assert.ok(desktopPresentation.includes("elef"));

  assert.equal(exportFormatById("elef")?.via, "TransferPort");
  assert.equal(exportFormatsFor({ kind: "document", host: "web" }).some((format) => format.id === "pptx"), false);
});

test("pptx engine maps fonts, colors, and geometry without a browser", () => {
  assert.equal(primaryFont("Georgia, serif"), "Georgia");
  assert.equal(primaryFont("'Fancy Font', serif"), "Fancy Font");
  assert.equal(primaryFont(""), "Arial");
  assert.equal(colorHex("rgb(32, 44, 50)"), "202C32");
  assert.equal(colorHex("transparent"), "252A27");
  assert.equal(cssFontSize({ fontSize: "16px" }), 12);
  assert.equal(cssCharSpacing({ letterSpacing: "2px" }), 1.5);
  assert.deepEqual(pixelRectToInches({ left: 96, top: 48, width: 192, height: 96 }), {
    x: 1,
    y: 0.5,
    w: 2,
    h: 1,
  });
  assert.equal(safeHyperlink("https://example.com"), true);
  assert.equal(safeHyperlink("javascript:alert(1)"), false);
  assert.equal(escapeHtml("<a>&\"'"), "&lt;a&gt;&amp;&quot;&#39;");
});

test("pptx engine renders slide markup and transfer blobs", async () => {
  const model = testModel();
  const html = slideMarkup(model.slides[0], model);
  assert.ok(html.includes('class="slide-frame"'));
  assert.ok(html.includes("<h1>Title</h1>"));
  assert.ok(html.includes("1 / 1"));
  assert.equal(blockMarkup({ position: { horizontal: "center", vertical: "top" }, html: "<p>Hi</p>" }),
    '<div class="slide-block position-center position-top"><p>Hi</p></div>');
  assert.equal(blockMarkup({ position: null, html: "<p>Hi</p>" }),
    '<div class="slide-block position-left position-top"><p>Hi</p></div>');

  const firstSlide = model.slides[0];
  assert.ok(firstSlide);
  const titled = slideMarkup(
    { ...firstSlide, title_position: { horizontal: "start", vertical: "end" } },
    model,
  );
  assert.match(titled, /<div class="slide-title slide-block position-start position-top"><h1>Title<\/h1><\/div>/);

  const blob = dataUriToBlob("data:text/plain;base64,aGk=");
  assert.equal(blob.type, "text/plain");
  assert.equal(await blob.text(), "hi");

  const svg = gradientBackground("modern-dark");
  assert.ok(svg.startsWith("data:image/svg+xml;base64,"));
  const decoded = (uri: string): string => Buffer.from(uri.split(",", 2)[1] ?? "", "base64").toString("utf8");
  assert.ok(decoded(gradientBackground("book-light")).includes("#fcfaf5"));
  assert.ok(decoded(gradientBackground("technical-light")).includes("#a7b0b6"));
  assert.ok(decoded(gradientBackground("modern-dark")).includes("#202c32"));
});

test("PPTX stage groups middle stacks, lanes, docking, and default positions", () => {
  const model = testModel();
  const base = model.slides[0];
  assert.ok(base);
  const markup = slideMarkup(
    {
      ...base,
      title_html: null,
      blocks: [
        { html: "<h1>Title</h1>", position: { horizontal: "center", vertical: "middle" } },
        { html: "<p>Subtitle</p>", position: null },
        { html: "<p>Footer</p>", position: { horizontal: "right", vertical: "bottom" } },
      ],
    },
    model,
  );

  assert.match(markup, /class="slide-middle-group flush-bottom"/);
  assert.match(markup, /class="slide-bottom-lane"/);
  assert.match(markup, /<div class="slide-block position-left position-top"><p>Subtitle<\/p><\/div>/);
});

test("pptx orchestration builds the blob and cleans the stage", async () => {
  const { document } = parseHTML("<html><body></body></html>");
  const model = testModel();
  const seen: string[] = [];
  let written = false;

  class FakePptx {
    slides: unknown[] = [];
    defineLayout() {}
    addSlide() {
      const slide = {};
      this.slides.push(slide);
      return slide;
    }
    async write(options: { outputType: string }) {
      written = true;
      assert.equal(options.outputType, "blob");
      return { kind: "blob", slides: this.slides.length };
    }
  }

  const blob = await exportPptxModel(model, {
    libraryUrl: "https://example.com/pptx.js",
    loadLibrary: async (url: string) => {
      seen.push(url);
    },
    PptxGenJS: FakePptx,
    document: document as unknown as Document,
    prepareMedia: async (stage: unknown) => {
      assert.ok((stage as HTMLElement).innerHTML.includes("Title"));
      return { media: new Map(), objectUrls: [] };
    },
    renderSlides: async (pptx: FakePptx) => {
      pptx.addSlide();
    },
  });

  assert.deepEqual(seen, ["https://example.com/pptx.js"]);
  assert.equal(written, true);
  assert.deepEqual(blob, { kind: "blob", slides: 1 });
  assert.equal(document.body.querySelector(".pptx-render-stage"), null);
});

test("pptx orchestration revokes object urls when rendering fails", async () => {
  const { document } = parseHTML("<html><body></body></html>");
  const revoked: string[] = [];
  const originalRevoke = URL.revokeObjectURL.bind(URL);
  (URL as unknown as Record<string, unknown>).revokeObjectURL = (url: string) => {
    revoked.push(String(url));
  };
  try {
    class FakePptx {
      defineLayout() {}
      async write() {
        return { kind: "blob" };
      }
    }
    await assert.rejects(
      exportPptxModel(testModel(), {
        loadLibrary: async () => {},
        PptxGenJS: FakePptx,
        document: document as unknown as Document,
        prepareMedia: async () => ({ media: new Map(), objectUrls: ["blob:one"] }),
        renderSlides: async () => {
          throw new Error("render boom");
        },
      }),
      /render boom/,
    );
    assert.deepEqual(revoked, ["blob:one"]);
    assert.equal(document.body.querySelector(".pptx-render-stage"), null);
  } finally {
    URL.revokeObjectURL = originalRevoke;
  }
});

test("pptx presentation creation honors model style", () => {
  const defined: Record<string, unknown> = {};
  class FakePptx {
    theme: unknown = null;
    defineLayout(options: { name: string }) {
      defined.layout = options.name;
    }
  }
  const pptx = createPresentation(testModel(), FakePptx) as unknown as FakePptx & {
    layout: string;
    author: string;
    title: string;
  };
  assert.equal(defined.layout, "ELEF_16_9");
  assert.equal(pptx.author, "Elef");
  assert.equal(pptx.title, "Work");
  assert.equal((pptx.theme as Record<string, unknown>).headFontFace, "Arial");

  const lightTechnical = testModel();
  lightTechnical.presentation.theme = "light";
  const lightPptx = createPresentation(lightTechnical, FakePptx) as unknown as FakePptx;
  assert.equal((lightPptx.theme as Record<string, unknown>).headFontFace, "Courier");
});

test("pptx render stage escapes slide layouts", () => {
  const { document } = parseHTML("<html><body></body></html>");
  const model = testModel();
  (model.slides[0] as Record<string, unknown>).layout = 'x" onmouseover="alert(1)';
  const stage = createRenderStage(model, document as unknown as Document);
  assert.ok(!stage.innerHTML.includes("onmouseover=\"alert(1)\""));
});

test("table cell fill keys off canonical presentation theme", () => {
  for (const [stageClass, expected] of [
    ["slides-presentation-modern-dark", "202C32"],
    ["slides-presentation-technical-light", "8F989E"],
    ["slides-presentation-book-light", "FCFAF5"],
    ["work-theme-dark", "202C32"],
  ]) {
    const { document } = parseHTML("<html><body></body></html>");
    const stage = document.createElement("div");
    stage.setAttribute("class", `pptx-render-stage ${stageClass}`);
    const table = document.createElement("table");
    stage.appendChild(table);
    assert.equal(rootThemeColor(table as unknown as Element), expected, stageClass);
  }
});

test("pptx model builder ports the server slide payload onto work-model and renderer", () => {
  const model = buildPptxModel({ source: "# Hello\n\nWorld.\n\n---\n\n# Second\n\nMore.", title: "Talk" });

  assert.equal(model.filename, "Talk.pptx");
  assert.equal(model.version, "draft");
  assert.equal(model.presentation.title, "Talk");
  assert.ok(["light", "dark", "match"].includes(model.presentation.theme));
  assert.ok(["book", "modern", "technical"].includes(model.presentation.typography));
  assert.ok(model.presentation.fonts.body.includes("system-ui"));
  assert.equal(model.presentation.width, 1280);
  assert.equal(model.presentation.height, 720);
  assert.equal(model.slides.length, 2);

  const first = model.slides[0];
  const second = model.slides[1];
  assert.ok(first);
  assert.ok(second);
  assert.equal(first.index, 0);
  assert.equal(second.index, 1);
  for (const slide of model.slides) {
    assert.ok(["body", "two-column", "three-column", "image", "table", "code", "statement"].includes(slide.layout));
    assert.ok(slide.blocks.every((block) => typeof block.html === "string"));
    assert.ok(slide.regions.every((region) => region.every((block) => typeof block.html === "string")));
  }
  assert.equal(first.title_html, null);
  assert.equal(first.title_position, null);
  assert.ok(first.blocks.some((block) => block.html.includes("Hello")));
  assert.ok(first.blocks.some((block) => block.html.includes("World.")));
  assert.deepEqual(Object.keys(model.margin_settings).sort(), ["footnote", "section", "slide_count", "subsection"]);
});

test("pptx projection preserves executable Python fences and keeps comment-spliced fences static", () => {
  const executable = buildPptxModel({ source: "```python run\nprint(1 + 1)\n```", title: "Run" });
  const executableHtml = executable.slides[0]?.blocks[0]?.html ?? "";
  assert.match(executableHtml, /elef-python-block/);

  const commentSpliced = buildPptxModel({
    source: "<!-- draft -->```python run\nprint(1 + 1)\n```",
    title: "Static"
  });
  const staticHtml = commentSpliced.slides[0]?.blocks[0]?.html ?? "";
  assert.doesNotMatch(staticHtml, /elef-python-block/);
  assert.match(staticHtml, /<pre><code class=\"highlight python\">/);
});

test("pptx Python fence mapping ignores empty editor placeholders", () => {
  const model = buildPptxModel({
    source: [
      "Intro",
      "",
      "",
      "```python run",
      "print(1 + 1)",
      "```",
      "",
      "<!-- draft -->```python run",
      "print(2 + 2)",
      "```"
    ].join("\n"),
    title: "Mapped fences"
  });
  const html = model.slides[0]?.blocks.map((block) => block.html) ?? [];

  assert.equal(html.filter((block) => block.includes("elef-python-block")).length, 1);
  assert.ok(html.some((block) => block.includes('<pre><code class=\"highlight python\">') && block.includes("hljs-built_in")));
});

test("pptx model builder sanitizes filenames like the server", () => {
  assert.equal(normalizeExportFilename("  Quarterly / Forecast?  "), "Quarterly Forecast");
  assert.equal(normalizeExportFilename(""), "Presentation");
  assert.equal(normalizeExportFilename(".."), "Presentation");
  assert.equal(
    buildPptxModel({ source: "# Forecast", title: "  Quarterly / Forecast?  " }).filename,
    "Quarterly Forecast.pptx",
  );
});

test("pptx model builder preserves positioned titles and resolves Elef assets like the server", () => {
  const positioned = buildPptxModel({
    source: ":::align{top right}\n# Compare\n\n## Left\n\nOne side.\n\n## Right\n\nThe other side.\n",
    title: "Positioned title",
  });
  const slide = positioned.slides[0];
  assert.ok(slide);
  assert.equal(slide.layout, "two-column");
  assert.ok(slide.title_html?.includes("Compare"));
  assert.deepEqual(slide.title_position, { horizontal: "right", vertical: "top", vertical_explicit: true });

  const digest = "0".repeat(64);
  assert.throws(
    () => buildPptxModel({ source: `# Missing\n\n![Missing](elef-asset:${digest})`, title: "Missing asset" }),
    /referenced Elef image or video is unavailable for PPTX export/,
  );
  const mapped = buildPptxModel({
    source: `# Found\n\n![Found](elef-asset:${digest})`,
    title: "Found asset",
    mediaMap: { [`elef-asset:${digest}`]: { src: "elefasset://localhost/work/abc", contentType: "image/png" } },
  });
  const mappedSlide = mapped.slides[0];
  assert.ok(mappedSlide);
  assert.ok(mappedSlide.blocks.some((block) => block.html.includes("elefasset://localhost/work/abc")));
});

test("pptx model builder keeps a single grouped card on body layout with one aligned payload", () => {
  const grouped = buildPptxModel({
    source: "# Authors\n\n:::align{center}\n## Fitzgerald\nAmerican novelist\n- The Great Gatsby\n- Tender Is the Night",
    title: "Grouped",
  });
  const slide = grouped.slides[0];
  assert.ok(slide);
  assert.equal(slide.layout, "body");
  assert.equal(slide.blocks.length, 2);
  assert.deepEqual(slide.blocks[1]?.position, { horizontal: "center", vertical: "top", vertical_explicit: false });
  assert.match(slide.blocks[1]?.html ?? "", /<h2>Fitzgerald<\/h2>\s*<p>American novelist<\/p>\s*<ul>/);
});

test("createRenderStage sanitizes untrusted slide markup while keeping frame geometry and work media", () => {
  const { document } = parseHTML("<!doctype html><html><body></body></html>");
  const model = {
    ...testModel(),
    slides: [
      {
        index: 0,
        layout: "statement",
        section: null,
        subsection: null,
        title_html: '<h1>Safe</h1><script>window.__xss = true</script>',
        title_position: null,
        regions: [
          [
            {
              position: null,
              html: '<img src="elefasset://localhost/work-1/sha" onerror="alert(1)"><a href="javascript:alert(1)">bad</a>',
            },
          ],
        ],
        blocks: [],
        footnote_html: '<span onclick="alert(1)">Note</span>',
      },
    ],
  };
  const stage = createRenderStage(model, document as unknown as Document, "elefasset://localhost/work-1");
  assert.equal(stage.querySelector("script"), null);
  const img = stage.querySelector("img");
  assert.ok(img);
  assert.equal(img.getAttribute("src"), "elefasset://localhost/work-1/sha");
  assert.equal(img.hasAttribute("onerror"), false);
  const link = stage.querySelector("a");
  assert.equal(link?.hasAttribute("href"), false);
  assert.equal(stage.querySelector(".slide-margin-footnote-text span")?.hasAttribute("onclick"), false);
  const frame = stage.querySelector<HTMLElement>(".slide-frame");
  assert.equal(frame?.style.height, "720px");
  assert.equal(frame?.style.width, "1280px");
});

test("PPTX Art blocks and regions retain direction, descriptions and native starts", () => {
  const slide = buildPptxModel({ source: "# Tour\n\n:::art horizontal\n4. Check in - At the desk\n5. Explore" }).slides[0]!;
  const art = slide.blocks[1]!.html;
  assert.match(art, /data-art-direction="horizontal"/);
  assert.match(art, /<ol class="elef-art-list" start="4">/);
  assert.match(art, /class="elef-art-description">At the desk/);
  assert.equal(slide.regions.flat()[1]?.html, art);
});
