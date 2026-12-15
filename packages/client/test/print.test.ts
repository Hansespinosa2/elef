import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ALL_PRINT_MARKERS,
  DOCUMENT_PRINT_GEOMETRY,
  PRESENTATION_PRINT_GEOMETRY,
  PRINT_PAGE_SIZE_STYLE_ID,
  clearPrintPageSizeStyle,
  pausePrintVideos,
  printMarkerClasses,
  printPageSizeCss,
  printWorkKindForSourceFile,
  suggestedPdfFilename,
  syncPrintPageSizeStyle,
} from "../src/features/export/print.js";

test("print kinds resolve from the work source file like the desktop preview context", () => {
  assert.equal(printWorkKindForSourceFile("document.md"), "document");
  assert.equal(printWorkKindForSourceFile("presentation.md"), "presentation");
  assert.equal(printWorkKindForSourceFile(null), "presentation");
  assert.equal(printWorkKindForSourceFile(undefined), "presentation");
});

test("print markers isolate the work payload from the app shell per kind", () => {
  assert.deepEqual(printMarkerClasses("document"), ["printing-work", "printing-document"]);
  assert.deepEqual(printMarkerClasses("presentation"), ["printing-work", "printing-presentation"]);
});

test("re-preparing for another kind leaves exactly the new kind markers", () => {
  // The desktop flow clears every marker before adding the current kind
  // pair (the markers persist across the native dialog lifetime, which
  // outlives the command resolve), so a document printed after a
  // presentation must not keep the presentation marker, and vice versa.
  assert.deepEqual([...ALL_PRINT_MARKERS].sort(), ["printing-document", "printing-presentation", "printing-work"]);
  for (const kind of ["document", "presentation"] as const) {
    const cleared = new Set<string>();
    for (const marker of ALL_PRINT_MARKERS) cleared.add(marker);
    for (const marker of printMarkerClasses(kind)) cleared.delete(marker);
    assert.deepEqual([...cleared].sort(), kind === "document" ? ["printing-presentation"] : ["printing-document"]);
    assert.ok(printMarkerClasses(kind).every((marker) => ALL_PRINT_MARKERS.includes(marker)));
  }
});

test("pre-print pauses videos and rewinds to the poster frame", () => {
  const paused: Array<string> = [];
  const videos = [
    {
      id: "playing",
      paused: false,
      currentTime: 12.5,
      pause() {
        this.paused = true;
        paused.push(this.id);
      },
    },
    {
      id: "refuses-rewind",
      paused: false,
      pause() {
        this.paused = true;
        paused.push(this.id);
      },
      set currentTime(_value: number) {
        throw new Error("read-only");
      },
    },
  ];
  const root = {
    querySelectorAll(selector: string) {
      assert.equal(selector, "video");
      return videos;
    },
  };
  pausePrintVideos(root as never);
  assert.deepEqual(paused, ["playing", "refuses-rewind"]);
  const rewound = videos[0];
  assert.ok(rewound);
  assert.equal(rewound.currentTime, 0);
});

test("pre-print tolerates a missing root and an unpausable video", () => {
  pausePrintVideos(null);
  pausePrintVideos(undefined);
  pausePrintVideos({
    querySelectorAll() {
      return [
        {
          pause() {
            throw new Error("nope");
          },
          set currentTime(_value: number) {
            throw new Error("nope");
          },
        },
      ];
    },
  } as never);
});

test("shared print geometry pins the web print views", () => {
  assert.deepEqual(
    { ...PRESENTATION_PRINT_GEOMETRY },
    { widthIn: 13.333, heightIn: 7.5, paddingRem: 5 },
  );
  assert.deepEqual(
    { ...DOCUMENT_PRINT_GEOMETRY },
    { widthMm: 210, heightMm: 297, paddingMm: 16 },
  );
});

test("printPageSizeCss and syncPrintPageSizeStyle pin the unnamed @page rule per kind", () => {
  assert.equal(printPageSizeCss("document"), "@media print { @page { size: A4 portrait; margin: 0; } }");
  assert.equal(printPageSizeCss("presentation"), "@media print { @page { size: 13.333in 7.5in; margin: 0; } }");

  const nodes = new Map<string, { id: string; textContent: string }>();
  const mockDoc = {
    head: {
      appendChild(node: { id: string; textContent: string }) {
        nodes.set(node.id, node);
        return node;
      },
    },
    getElementById(id: string) {
      return nodes.get(id) ?? null;
    },
    createElement() {
      const node = {
        id: "",
        textContent: "",
        remove() {
          nodes.delete(this.id);
        },
      };
      return node;
    },
  };

  syncPrintPageSizeStyle("presentation", mockDoc as never);
  assert.equal(nodes.get(PRINT_PAGE_SIZE_STYLE_ID)?.textContent, printPageSizeCss("presentation"));

  syncPrintPageSizeStyle("document", mockDoc as never);
  assert.equal(nodes.size, 1);
  assert.equal(nodes.get(PRINT_PAGE_SIZE_STYLE_ID)?.textContent, printPageSizeCss("document"));

  clearPrintPageSizeStyle(mockDoc as never);
  assert.equal(nodes.size, 0);

  clearPrintPageSizeStyle(undefined);
  syncPrintPageSizeStyle("document", undefined);
});

test("suggestedPdfFilename sanitizes names and defaults by kind", () => {
  assert.equal(suggestedPdfFilename("Manuscript", "document"), "Manuscript.pdf");
  assert.equal(suggestedPdfFilename("Manuscript.pdf", "document"), "Manuscript.pdf");
  assert.equal(suggestedPdfFilename("a/b:c", "presentation"), "a b c.pdf");
  assert.equal(suggestedPdfFilename("   ", "document"), "document.pdf");
  assert.equal(suggestedPdfFilename(null, "presentation"), "presentation.pdf");
});
