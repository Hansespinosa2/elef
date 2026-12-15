import { test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import type { ElefHost, WorkId, WorkSummary } from "@elef/contracts";
import { CREATE_WORK_EVENT } from "../src/features/library/LibraryApp.js";
import { LibraryCard } from "../src/features/library/LibraryCard.js";
import { sanitizePreview } from "../src/ui/sanitize.js";
import type { ElefMountOptions } from "../src/index.js";
import {
  click,
  mountInto,
  setInputValue,
  setSearchInput,
  settled,
  submitForm,
  typedHost,
  ws,
} from "./helpers.js";

async function seed(host: ReturnType<typeof typedHost>) {
  await host.library.createWork({
    workspaceId: ws("ws-1"),
    title: "Alpha doc",
    kind: "document",
    text: "# Alpha\n\nBody text.\n",
  });
  await host.library.createWork({
    workspaceId: ws("ws-1"),
    title: "Beta work",
    kind: "presentation",
    text: "# Beta\n\nSlide text.\n",
  });
}

function titles(element: Element): string[] {
  return [...element.querySelectorAll(".library-card-title")].map(
    (node) => node.textContent?.trim() ?? "",
  );
}

test("library tabs filter by kind and navigate through the host seam", async () => {
  const host = typedHost();
  await seed(host);
  const seen: unknown[] = [];
  const options: ElefMountOptions = { navigate: (target) => seen.push(target) };
  const { element, shell } = await mountInto(host, options);
  try {
    assert.deepEqual(titles(element), ["Alpha doc", "Beta work"]);
    await click(element.querySelector('[data-library-tab="presentations"]'));
    assert.deepEqual(titles(element), ["Beta work"]);
    assert.deepEqual(seen, [{ url: "#library/presentations" }]);
    await click(element.querySelector('[data-library-tab="documents"]'));
    assert.deepEqual(titles(element), ["Alpha doc"]);
  } finally {
    shell.unmount();
  }
});

test("search box filters cards client-side with a no-results state", async () => {
  const host = typedHost();
  await seed(host);
  await host.library.createWork({
    workspaceId: ws("ws-1"),
    title: "Café Work",
    kind: "presentation",
    text: "# Café Work\n",
  });
  const { element, shell } = await mountInto(host);
  try {
    await setSearchInput(element.querySelector("#library-search"), "BETA");
    assert.deepEqual(titles(element), ["Beta work"]);
    await setSearchInput(element.querySelector("#library-search"), "CAFÉ");
    assert.deepEqual(titles(element), ["Café Work"], "search ignores case and canonical Unicode differences");
    assert.match(
      element.querySelector("#library-count")?.textContent ?? "",
      /3 works · 1 shown/,
      "count names the filter total and the shown subset",
    );
    await setSearchInput(element.querySelector("#library-search"), "zzz-no-match");
    assert.equal(element.querySelectorAll("article.library-card").length, 0);
    assert.equal(
      (element.querySelector("#library-no-results") as unknown as { hidden: boolean }).hidden,
      false,
      "no-results state appears",
    );
  } finally {
    shell.unmount();
  }
});

test("card warnings render hostile text inert with a note role", async () => {
  const host = typedHost();
  const warnings = ['<script>run()</script><img src="x" onerror="run()">'];
  const work: WorkSummary = {
    id: "work-unsafe" as WorkId,
    workspaceId: ws("ws-1"),
    title: "Unsafe work",
    kind: "presentation",
    warnings,
  };
  const { document } = parseHTML('<html><body><div id="card"></div></body></html>');
  const view = (document as unknown as { defaultView?: unknown }).defaultView;
  (globalThis as Record<string, unknown>)["window"] = view ?? { document };
  (globalThis as Record<string, unknown>)["document"] = document;
  const element = document.getElementById("card") as unknown as HTMLElement;
  const root = createRoot(element);
  await act(async () => {
    root.render(
      <LibraryCard host={host} work={work} documentNodes={[]} options={{}} onChanged={() => {}} />,
    );
  });
  await settled();
  try {
    assert.equal(element.querySelector("script, img, [onerror]"), null);
    const note = element.querySelector(".work-warning");
    assert.equal(note?.textContent, warnings[0]);
    assert.equal(note?.getAttribute("role"), "note");
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});

test("create dialog creates through the port and opens the new work", async () => {
  const host = typedHost();
  const seen: unknown[] = [];
  const { element, shell } = await mountInto(host, { navigate: (target) => seen.push(target) });
  try {
    const root = element.querySelector("[data-elef-shell]") as unknown as {
      ownerDocument: Document;
      dispatchEvent: (event: unknown) => void;
    };
    const event = root.ownerDocument.createEvent("CustomEvent");
    (event as unknown as { initCustomEvent: (t: string, b: boolean, c: boolean, d: unknown) => void }).initCustomEvent(
      CREATE_WORK_EVENT,
      true,
      false,
      { kind: "document" },
    );
    root.dispatchEvent(event);
    await settled();
    await setInputValue(element.querySelector("#new-work-name"), "Fresh work");
    await submitForm(element.querySelector("#create-form"));
    assert.deepEqual(titles(element), ["Fresh work"]);
    assert.equal(seen.length, 1, "new work opens after create");
    const target = seen[0] as { workId: string };
    const works = await host.library.listWorks(ws("ws-1"));
    assert.ok(works.some((work) => work.id === target.workId));
    const createdWork = await host.works.getWork(target.workId as WorkId);
    assert.equal(
      (createdWork as unknown as { text: string }).text,
      "---\ntheme: match\n---\n# Fresh work\n\n",
      "dialog create seeds editable front matter through the port",
    );
  } finally {
    shell.unmount();
  }
});

function dispatchCreateWork(element: Element, detail: unknown): void {
  // The listener lives on the library view itself: dispatching on an
  // ancestor would never reach it (bubbles travel up, not down).
  const root = element.querySelector(".library-shared-view") as unknown as {
    ownerDocument: Document;
    dispatchEvent: (event: unknown) => void;
  };
  const event = root.ownerDocument.createEvent("CustomEvent");
  (event as unknown as { initCustomEvent: (t: string, b: boolean, c: boolean, d: unknown) => void }).initCustomEvent(
    CREATE_WORK_EVENT,
    true,
    false,
    detail,
  );
  root.dispatchEvent(event);
}

function dialogOpen(element: Element): boolean {
  return (
    element.querySelector("#create-dialog") as unknown as {
      hasAttribute: (name: string) => boolean;
    }
  ).hasAttribute("open");
}

test("direct create event creates with the default title and skips the dialog", async () => {
  const host = typedHost();
  const seen: unknown[] = [];
  const { element, shell } = await mountInto(host, { navigate: (target) => seen.push(target) });
  try {
    dispatchCreateWork(element, { kind: "presentation", direct: true });
    await settled();
    assert.equal(dialogOpen(element), false, "direct create never opens the name dialog");
    assert.deepEqual(titles(element), ["Untitled presentation"]);
    assert.equal(seen.length, 1, "new work opens after create");
    const target = seen[0] as { workId: string; kind: string };
    assert.equal(target.kind, "presentation");
    const works = await host.library.listWorks(ws("ws-1"));
    assert.ok(works.some((work) => work.id === target.workId && work.title === "Untitled presentation"));
  } finally {
    shell.unmount();
  }
});

test("direct create counts past taken defaults, any case", async () => {
  const host = typedHost();
  await host.library.createWork({ workspaceId: ws("ws-1"), title: "Untitled document", kind: "document" });
  await host.library.createWork({ workspaceId: ws("ws-1"), title: "UNTITLED DOCUMENT 2", kind: "document" });
  await host.library.createWork({ workspaceId: ws("ws-1"), title: "Untitled presentation", kind: "presentation" });
  const seen: unknown[] = [];
  const { element, shell } = await mountInto(host, { navigate: (target) => seen.push(target) });
  try {
    dispatchCreateWork(element, { kind: "document", direct: true });
    await settled();
    assert.equal(dialogOpen(element), false, "direct create never opens the name dialog");
    const target = seen[0] as { workId: string };
    const works = await host.library.listWorks(ws("ws-1"));
    assert.ok(
      works.some((work) => work.id === target.workId && work.title === "Untitled document 3"),
      "counter skips taken defaults without touching the other kind",
    );
  } finally {
    shell.unmount();
  }
});

test("a failed direct create surfaces a notice and stays in the library", async () => {
  const host = typedHost();
  const seen: unknown[] = [];
  const failing = {
    ...host,
    library: {
      ...host.library,
      createWork: async (): Promise<never> => {
        throw new Error("The disk is full.");
      },
    },
  };
  const { element, shell } = await mountInto(failing, { navigate: (target) => seen.push(target) });
  try {
    dispatchCreateWork(element, { kind: "document", direct: true });
    await settled();
    assert.equal(dialogOpen(element), false, "failure never opens the name dialog");
    assert.deepEqual(seen, [], "no navigation follows a failed create");
    const notice = element.querySelector("#notice") as unknown as {
      hidden: boolean;
      textContent: string | null;
    };
    assert.equal(notice.hidden, false);
    assert.match(notice.textContent ?? "", /The disk is full/);
  } finally {
    shell.unmount();
  }
});

test("rename form renames through the port and refreshes the card", async () => {
  const host = typedHost();
  await seed(host);
  const options: ElefMountOptions = {
    operationNotice: (operation, work) =>
      `${work.kind === "document" ? "Document" : "Presentation"} ${operation}.`,
  };
  const { element, shell } = await mountInto(host, options);
  try {
    const cardMenu = element.querySelector("details.library-card-menu");
    const renameMenu = element.querySelector("details.rename-menu");
    cardMenu?.setAttribute("open", "");
    renameMenu?.setAttribute("open", "");
    await setInputValue(element.querySelector(".library-rename input"), "Renamed doc");
    await submitForm(element.querySelector(".library-rename"));
    assert.deepEqual(titles(element), ["Renamed doc", "Beta work"]);
    assert.equal(cardMenu?.hasAttribute("open"), false, "successful rename closes the card action menu");
    assert.equal(renameMenu?.hasAttribute("open"), false, "successful rename closes its submenu");
    const works = await host.library.listWorks(ws("ws-1"));
    assert.ok(works.some((work) => work.title === "Renamed doc"));
    assert.equal(
      element.querySelector("#notice")?.textContent,
      "Document renamed.",
      "host notice renders after rename",
    );
    const card = element.querySelector("article.library-card");
    assert.match(
      card?.getAttribute("id") ?? "",
      /^document_/,
      "card keeps the kind-prefixed DOM id",
    );
  } finally {
    shell.unmount();
  }
});

test("rename form follows a refreshed title when a card keeps its stable identity", async () => {
  const host = typedHost();
  await seed(host);
  const { element, shell } = await mountInto(host);
  try {
    const work = (await host.library.listWorks(ws("ws-1"))).find((candidate) => candidate.title === "Alpha doc");
    assert.ok(work);
    const renameMenu = element.querySelector("article.library-card .rename-menu");
    const summary = renameMenu?.querySelector("summary");
    await click(summary);

    await host.library.renameWork(work.id, "External rename");
    await shell.refresh();
    await click(summary);
    await click(summary);

    const input = renameMenu?.querySelector("input") as unknown as { value: string } | null;
    assert.equal(input?.value, "External rename");
    await submitForm(renameMenu?.querySelector("form"));
    assert.ok((await host.library.listWorks(ws("ws-1"))).some((candidate) => candidate.title === "External rename"));
  } finally {
    shell.unmount();
  }
});

test("delete honors the host confirm seam before calling the port", async () => {
  const host = typedHost();
  await seed(host);
  let confirmations = 0;
  const events: { type: string; title: string }[] = [];
  const options: ElefMountOptions = {
    confirmDelete: () => {
      confirmations += 1;
      return confirmations > 1;
    },
    onLibraryEvent: (event) => events.push({ type: event.type, title: event.work.title }),
  };
  const { element, shell } = await mountInto(host, options);
  try {
    await click(element.querySelector("article.library-card .work-action.danger"));
    assert.deepEqual(titles(element), ["Alpha doc", "Beta work"], "declined delete keeps the work");
    await click(element.querySelector("article.library-card .work-action.danger"));
    assert.deepEqual(titles(element), ["Beta work"], "confirmed delete removes the work");
    const works = await host.library.listWorks(ws("ws-1"));
    assert.equal(works.length, 1);
    assert.deepEqual(events, [{ type: "deleted", title: "Alpha doc" }], "host observes the delete");
  } finally {
    shell.unmount();
  }
});

test("a cancelled delete is silent and keeps the work", async () => {
  const host = typedHost();
  await seed(host);
  const events: string[] = [];
  const rejecting = {
    ...host,
    library: {
      ...host.library,
      deleteWork: async () => {
        throw { code: "cancelled", message: "The deletion was cancelled.", retryable: false };
      },
    },
  };
  const { element, shell } = await mountInto(rejecting, {
    onLibraryEvent: (event) => events.push(event.type),
  });
  try {
    await click(element.querySelector("article.library-card .work-action.danger"));
    assert.deepEqual(titles(element), ["Alpha doc", "Beta work"], "cancelled delete keeps the work");
    assert.deepEqual(events, [], "no library event fires for a cancellation");
    const notice = element.querySelector("#notice") as unknown as { hidden: boolean };
    assert.equal(notice.hidden, true, "no notice is shown for a cancellation");
  } finally {
    shell.unmount();
  }
});

test("shell notify surfaces host notices with tone on #notice", async () => {
  const host = typedHost();
  await seed(host);
  const { element, shell } = await mountInto(host);
  try {
    const notice = () => element.querySelector("#notice") as unknown as {
      hidden: boolean;
      textContent: string | null;
      dataset: { tone?: string };
    };
    assert.equal(notice().hidden, true);
    shell.notify("The operation could not be completed.", "error");
    assert.equal(notice().hidden, false);
    assert.equal(notice().textContent, "The operation could not be completed.");
    assert.equal(notice().dataset.tone, "error");
    shell.notify(null);
    assert.equal(notice().hidden, true);
  } finally {
    shell.unmount();
  }
});

test("shell setFilter switches tabs synchronously", async () => {
  const host = typedHost();
  await seed(host);
  const { element, shell } = await mountInto(host);
  try {
    shell.setFilter("documents");
    assert.deepEqual(titles(element), ["Alpha doc"]);
    const active = element.querySelector("#show-documents") as unknown as {
      classList: { contains(name: string): boolean };
      getAttribute(name: string): string | null;
    };
    assert.equal(active.classList.contains("is-active"), true);
    assert.equal(active.getAttribute("aria-current"), "page");
  } finally {
    shell.unmount();
  }
});

test("shell refresh reloads data while preserving UI state", async () => {
  const host = typedHost();
  await seed(host);
  const { element, shell } = await mountInto(host, { initialUrl: "https://host.test/#library/documents" });
  try {
    await host.library.createWork({ workspaceId: ws("ws-1"), title: "Late doc", kind: "document" });
    await shell.refresh();
    await settled();
    assert.deepEqual(titles(element), ["Alpha doc", "Late doc"], "refresh picks up new works");
  } finally {
    shell.unmount();
  }
});

test("card previews render sanitized renderer output", async () => {
  const host = typedHost();
  await seed(host);
  await host.library.createWork({
    workspaceId: ws("ws-1"),
    title: "Hostile doc",
    kind: "document",
    text: "# Hostile\n\n<script>evil()</script>\n\n[bad](javascript:evil())\n\n![remote](https://example.com/remote.png)\n",
  });
  const { element, shell } = await mountInto(host);
  try {
    await settled();
    const previews = element.querySelectorAll(".library-card-preview");
    assert.equal(previews.length, 3);
    assert.match(previews[0]?.textContent ?? "", /Alpha/, "document preview renders the source");
    assert.match(previews[1]?.textContent ?? "", /Beta/, "presentation preview renders the source");
    const hostile = previews[2]?.innerHTML ?? "";
    assert.equal(previews[2]?.querySelector("script"), null, "scripts never reach the card DOM");
    assert.match(hostile, /Hostile/, "safe content survives");
    assert.doesNotMatch(hostile, /javascript:/, "javascript URLs are stripped");
    assert.doesNotMatch(hostile, /example\.com/, "remote media is stripped without a media base");
    for (const preview of previews) {
      assert.equal(
        (preview as unknown as { dataset: { previewState?: string } }).dataset.previewState,
        "ready",
        "rendered previews report ready on the card preview node",
      );
    }
    const docMount = previews[0]?.querySelector(
      '[data-client-mount="document-pages mermaid"] > [data-document-pages-target="surface"]',
    );
    assert.ok(docMount, "document previews mount the shared pagination pass");
    assert.equal(
      previews[0]?.querySelector("[data-controller]"),
      null,
      "document previews carry no Stimulus mount",
    );
    assert.equal(
      previews[1]?.querySelector("[data-controller]"),
      null,
      "presentation previews carry no Stimulus mount",
    );
  } finally {
    shell.unmount();
  }
});

test("presentation card previews render only the first slide", async () => {
  const host = typedHost();
  await host.library.createWork({
    workspaceId: ws("ws-1"),
    title: "Many slides",
    kind: "presentation",
    text: "# First slide\n\nVisible card preview.\n\n---\n\n# Second slide\n\nThis slide stays out of the card preview.\n",
  });
  const { element, shell } = await mountInto(host);
  try {
    await settled();
    const preview = element.querySelector(".library-card-preview");
    assert.match(preview?.textContent ?? "", /First slide/);
    assert.doesNotMatch(preview?.textContent ?? "", /Second slide/);
    assert.equal(preview?.querySelectorAll(".slide").length, 1);
  } finally {
    shell.unmount();
  }
});

test("body-only refresh preserves document-node identity for unchanged card previews", async () => {
  const host = typedHost();
  const revised = await host.library.createWork({
    workspaceId: ws("ws-1"),
    title: "Revised body",
    kind: "document",
    text: "# Revised body\n\nBefore.\n",
  });
  const stable = await host.library.createWork({
    workspaceId: ws("ws-1"),
    title: "Stable body",
    kind: "document",
    text: "# Stable body\n\nUnchanged.\n",
  });
  const previewReads = new Map<string, number>();
  const works = host.works as unknown as { getWorkPreview: (id: string) => Promise<{ text: string }> };
  const originalGetWorkPreview = works.getWorkPreview.bind(host.works);
  works.getWorkPreview = async (id: string) => {
    previewReads.set(id, (previewReads.get(id) ?? 0) + 1);
    return originalGetWorkPreview(id);
  };
  const { shell } = await mountInto(host);
  try {
    await settled();
    const beforeStableReads = previewReads.get(stable.id) ?? 0;
    const beforeRevisedReads = previewReads.get(revised.id) ?? 0;
    assert.ok(beforeStableReads > 0);
    assert.ok(beforeRevisedReads > 0);

    const snapshot = await host.works.getWork(revised.id);
    await host.works.saveWork(revised.id, "# Revised body\n\nAfter.\n", snapshot.baseline);
    await shell.refresh();
    await settled();

    assert.equal(previewReads.get(stable.id), beforeStableReads);
    assert.equal(previewReads.get(revised.id), beforeRevisedReads + 1);
  } finally {
    shell.unmount();
  }
});

test("preview sanitizer accepts media only with the active library generation", () => {
  const { document } = parseHTML('<html><body><div id="preview"></div></body></html>');
  const preview = document.querySelector("#preview") as Element;
  const base = "elefasset://localhost/work-1?library_generation=7";
  sanitizePreview(preview, [
    '<img src="elefasset://localhost/work-1/asset?library_generation=7">',
    '<img src="elefasset://localhost/work-1/asset?library_generation=6">',
    '<img src="elefasset://localhost/work-1/asset">',
  ].join(""), { mediaBaseUrl: base });

  assert.equal(preview.querySelectorAll("img[src]").length, 1);
  assert.equal(preview.querySelector("img")?.getAttribute("src"), "elefasset://localhost/work-1/asset?library_generation=7");
});

test("card previews refresh wiki links when the library target set changes", async () => {
  const host = typedHost();
  const source = await host.library.createWork({
    workspaceId: ws("ws-1"),
    title: "Link source",
    kind: "document",
    text: "# Link source\n\n[[Later target]]\n",
  });
  const { element, shell } = await mountInto(host);
  try {
    await settled();
    const card = (): Element | null => element.querySelector(`#document_${source.id}`);
    assert.ok(card()?.querySelector(".document-link.unresolved"));

    const target = await host.library.createWork({
      workspaceId: ws("ws-1"),
      title: "Later target",
      kind: "document",
      text: "# Later target\n",
    });
    await shell.refresh();
    await settled();

    assert.ok(
      card()?.querySelector(`a.document-link[href="#work/${target.id}"]`),
      "existing card previews resolve links against the refreshed document set",
    );
  } finally {
    shell.unmount();
  }
});

test("card previews use bounded preview reads and refresh on revision changes within one timestamp", async () => {
  const host = typedHost();
  const largeSource = `# Large preview\n\n${"early text ".repeat(7_000)}\n\nLateMarker`;
  await host.library.createWork({
    workspaceId: ws("ws-1"),
    title: "Large preview",
    kind: "document",
    text: largeSource,
  });
  const initial = (await host.library.listWorks(ws("ws-1"))).find((work) => work.title === "Large preview");
  assert.ok(initial);
  const snapshot = await host.works.getWork(initial.id);
  let fullSnapshotReads = 0;
  const works = host.works as unknown as { getWork: (id: string) => Promise<typeof snapshot> };
  const originalGetWork = works.getWork.bind(works);
  works.getWork = async (id: string) => {
    fullSnapshotReads += 1;
    return originalGetWork(id);
  };

  const { element, shell } = await mountInto(host);
  try {
    await settled();
    const preview = element.querySelector(".library-card-preview");
    assert.match(preview?.textContent ?? "", /Large preview/);
    assert.doesNotMatch(preview?.textContent ?? "", /LateMarker/, "preview source is truncated at the host preview bound");
    assert.equal(fullSnapshotReads, 0, "card rendering never fetches a full work snapshot");

    const timestamp = initial.updatedAt;
    await host.works.saveWork(initial.id, "# Revised preview\n", snapshot.baseline);
    assert.equal((await host.library.listWorks(ws("ws-1"))).find((work) => work.id === initial.id)?.updatedAt, timestamp);
    await shell.refresh();
    await settled();
    assert.match(element.querySelector(".library-card-preview")?.textContent ?? "", /Revised preview/);
    assert.equal(fullSnapshotReads, 0, "same-timestamp revision refresh still uses the bounded preview port");
  } finally {
    shell.unmount();
  }
});

test("list renders in batches of 48 with a load-more control", async () => {
  const host = typedHost();
  for (let i = 0; i < 50; i += 1) {
    await host.library.createWork({
      workspaceId: ws("ws-1"),
      title: `Work ${String(i).padStart(2, "0")}`,
      kind: i % 2 === 0 ? "document" : "presentation",
    });
  }
  const { element, shell } = await mountInto(host);
  try {
    assert.equal(element.querySelectorAll("article.library-card").length, 48);
    const more = element.querySelector("#library-load-more") as unknown as { hidden: boolean };
    assert.equal(more.hidden, false, "load-more appears past the first batch");
    await click(element.querySelector("#library-load-more"));
    assert.equal(element.querySelectorAll("article.library-card").length, 50);
  } finally {
    shell.unmount();
  }
});

test("empty library invites creation for the active filter", async () => {
  const host = typedHost();
  const { element, shell } = await mountInto(host, { initialUrl: "/documents" });
  try {
    const empty = element.querySelector("#empty-library") as unknown as { hidden: boolean };
    assert.equal(empty.hidden, false, "empty state appears with no works");
    assert.match(
      element.querySelector("[data-library-empty-title]")?.textContent ?? "",
      /No documents yet/,
    );
    await click(element.querySelector("#empty-library button"));
    const dialog = element.querySelector("#create-dialog") as unknown as {
      getAttribute: (name: string) => string | null;
      hasAttribute: (name: string) => boolean;
    };
    assert.ok(
      dialog.hasAttribute("open"),
      "empty-state action opens the create dialog",
    );
    assert.equal(
      (element.querySelector("#new-work-kind") as unknown as { value: string }).value,
      "document",
      "dialog inherits the active filter kind",
    );
  } finally {
    shell.unmount();
  }
});

test("present button and host extras appear only when the host provides them", async () => {
  const host = typedHost();
  await seed(host);
  const presented: WorkSummary[] = [];
  const options: ElefMountOptions = {
    presentWork: (work) => presented.push(work),
    cardNote: (work) => (work.kind === "presentation" ? "Forked from Outline" : null),
    extraCardActions: (work) =>
      work.kind === "presentation"
        ? [
            {
              label: "Fork",
              menuClass: "library-card-submenu fork-menu",
              children: [
                { label: "As continuation", run: () => {} },
                { label: "As inspiration", run: () => {} },
              ],
            },
          ]
        : [],
  };
  const { element, shell } = await mountInto(host, options);
  try {
    const cards = element.querySelectorAll("article.library-card");
    assert.equal(cards.length, 2);
    const presentButtons = [...element.querySelectorAll(".library-card-menu-options .work-action")].filter(
      (node) => node.textContent?.trim() === "Present",
    );
    assert.equal(presentButtons.length, 1, "only presentations offer Present");
    await click(presentButtons[0]);
    assert.equal(presented.length, 1);
    assert.match(element.textContent ?? "", /Forked from Outline/, "host card note renders");
    const forkMenu = element.querySelector(".fork-menu");
    assert.ok(forkMenu, "host submenu renders with its menu class");
    assert.match(forkMenu?.textContent ?? "", /As continuation/);
    assert.match(forkMenu?.textContent ?? "", /As inspiration/);
  } finally {
    shell.unmount();
  }
});

test("deleted event forwards host-defined refresh detail opaquely", async () => {
  const host = typedHost();
  await seed(host);
  const notes = { card_notes: { "999": "Parent no longer available · inspiration" } };
  const answering = {
    ...host,
    library: {
      ...host.library,
      deleteWork: async (workId: WorkId) => {
        await host.library.deleteWork(workId);
        return notes;
      },
    },
  };
  const events: unknown[] = [];
  // The Rails adapter is untyped JS and answers refresh info beyond the
  // void contract; reproduce that runtime shape past the static type.
  const { element, shell } = await mountInto(answering as unknown as ElefHost, {
    onLibraryEvent: (event) => events.push(event),
  });
  try {
    await click(element.querySelector("article.library-card .work-action.danger"));
    assert.equal(events.length, 1);
    const event = events[0] as { type: string; work: WorkSummary; detail: unknown };
    assert.equal(event.type, "deleted");
    assert.equal(event.work.title, "Alpha doc");
    assert.deepEqual(event.detail, notes);
  } finally {
    shell.unmount();
  }
});

test("card previews wait for two frames before loading when a scheduler exists", async () => {
  const scope = globalThis as unknown as Record<string, unknown>;
  assert.equal(
    typeof scope["requestAnimationFrame"],
    "undefined",
    "linkedom must not schedule frames or every preview test needs flushing",
  );
  assert.equal(
    typeof scope["requestIdleCallback"],
    "undefined",
    "linkedom must not schedule idle turns either",
  );
  const frames: Array<(time: number) => void> = [];
  scope["requestAnimationFrame"] = (callback: (time: number) => void): number => {
    frames.push(callback);
    return frames.length;
  };
  const host = typedHost();
  await seed(host);
  const seen: string[] = [];
  const works = host.works as unknown as { getWorkPreview: (id: string) => Promise<unknown> };
  const originalGetWorkPreview = works.getWorkPreview.bind(works);
  works.getWorkPreview = async (id: string): Promise<unknown> => {
    seen.push(id);
    return originalGetWorkPreview(id);
  };
  try {
    const { shell } = await mountInto(host);
    try {
      await settled();
      assert.deepEqual(seen, [], "no preview fetch before the paint gate releases");
      await act(async () => {
        frames.splice(0).forEach((run) => run(16));
      });
      assert.deepEqual(seen, [], "one frame is not enough");
      await act(async () => {
        frames.splice(0).forEach((run) => run(32));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await settled();
      assert.equal(seen.length, 2, "both card previews fetch after two frames");
    } finally {
      shell.unmount();
    }
  } finally {
    delete scope["requestAnimationFrame"];
  }
});

test("card previews wait for an idle turn when a scheduler exists", async () => {
  const scope = globalThis as unknown as Record<string, unknown>;
  const idles: Array<() => void> = [];
  const seenOptions: unknown[] = [];
  scope["requestIdleCallback"] = (callback: () => void, options?: unknown): number => {
    idles.push(callback);
    seenOptions.push(options);
    return idles.length;
  };
  const host = typedHost();
  await seed(host);
  const seen: string[] = [];
  const works = host.works as unknown as { getWorkPreview: (id: string) => Promise<unknown> };
  const originalGetWorkPreview = works.getWorkPreview.bind(works);
  works.getWorkPreview = async (id: string): Promise<unknown> => {
    seen.push(id);
    return originalGetWorkPreview(id);
  };
  try {
    const { shell } = await mountInto(host);
    try {
      await settled();
      assert.deepEqual(seen, [], "no preview fetch before the idle turn");
      assert.deepEqual(seenOptions, [{ timeout: 2000 }, { timeout: 1000 }, { timeout: 1000 }]);
      await act(async () => {
        idles.splice(0).forEach((run) => run());
      });
      await settled();
      assert.equal(seen.length, 2, "both card previews fetch after the idle turn");
    } finally {
      shell.unmount();
    }
  } finally {
    delete scope["requestIdleCallback"];
  }
});

test("card previews stand down while hidden and resume on return", async () => {
  const scope = globalThis as unknown as Record<string, unknown>;
  type IOCallback = (entries: ReadonlyArray<{ target: Element; isIntersecting: boolean }>) => void;
  class FakeObserver {
    static instances: FakeObserver[] = [];
    target: Element | null = null;
    disconnected = false;
    private callback: IOCallback;
    constructor(callback: IOCallback) {
      this.callback = callback;
      FakeObserver.instances.push(this);
    }
    observe(target: Element): void {
      this.target = target;
    }
    unobserve(): void {
      this.target = null;
    }
    disconnect(): void {
      this.disconnected = true;
    }
    fire(intersecting: boolean): void {
      if (this.target !== null) this.callback([{ target: this.target, isIntersecting: intersecting }]);
    }
  }
  scope["IntersectionObserver"] = FakeObserver;
  const idles: Array<() => void> = [];
  scope["requestIdleCallback"] = (callback: () => void): number => {
    idles.push(callback);
    return idles.length;
  };
  const host = typedHost();
  await seed(host);
  const seen: string[] = [];
  const works = host.works as unknown as { getWorkPreview: (id: string) => Promise<unknown> };
  const originalGetWorkPreview = works.getWorkPreview.bind(works);
  works.getWorkPreview = async (id: string): Promise<unknown> => {
    seen.push(id);
    return originalGetWorkPreview(id);
  };
  try {
    const { element, shell } = await mountInto(host);
    try {
      assert.equal(FakeObserver.instances.length, 2, "both cards observe visibility");
      await act(async () => {
        FakeObserver.instances.forEach((observer) => observer.fire(true));
      });
      await act(async () => {
        element.setAttribute("hidden", "");
      });
      await act(async () => {
        idles.splice(0).forEach((run) => run());
      });
      await settled();
      assert.deepEqual(seen, [], "hidden cards never fetch");
      assert.equal(FakeObserver.instances.length, 4, "paused cards resubscribe");
      await act(async () => {
        element.removeAttribute("hidden");
        FakeObserver.instances.slice(2).forEach((observer) => observer.fire(true));
      });
      await act(async () => {
        idles.splice(0).forEach((run) => run());
      });
      await settled();
      assert.equal(seen.length, 2, "both card previews fetch after return");
    } finally {
      shell.unmount();
    }
  } finally {
    delete scope["IntersectionObserver"];
    delete scope["requestIdleCallback"];
  }
});

test("shared preview loads still render for a consumer that remains active", async () => {
  const host = typedHost();
  let resolvePreview: ((value: { text: string }) => void) | undefined;
  const works = host.works as unknown as {
    getWorkPreview: (id: string) => Promise<{ text: string }>;
  };
  works.getWorkPreview = () => new Promise((resolve) => { resolvePreview = resolve; });
  const work: WorkSummary = {
    id: "shared-preview" as WorkId,
    workspaceId: ws("ws-1"),
    title: "Shared preview",
    kind: "document",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const nodes: readonly unknown[] = [];
  const { document } = parseHTML('<html><body><main id="root"><section id="first"></section><section id="second"></section></main></body></html>');
  const view = (document as unknown as { defaultView?: unknown }).defaultView;
  (globalThis as Record<string, unknown>)["window"] = view ?? { document };
  (globalThis as Record<string, unknown>)["document"] = document;
  const element = document.getElementById("root") as unknown as HTMLElement;
  const root = createRoot(element);
  const card = () => <LibraryCard host={host} work={work} documentNodes={nodes} options={{}} onChanged={() => {}} />;

  try {
    await act(async () => { root.render(<><section id="first">{card()}</section><section id="second" /></>); });
    await settled();
    assert.ok(resolvePreview, "the first card started its preview request");

    // Move the initiating card into a hidden subtree after the request starts,
    // then mount a second card for the same preview key.
    await act(async () => {
      root.render(<><section id="first" hidden>{card()}</section><section id="second">{card()}</section></>);
    });
    await settled();
    resolvePreview({ text: "# Shared preview\n\nVisible consumer." });
    await settled();

    assert.ok(
      element.querySelector('#second [data-preview-state="ready"]'),
      "the active consumer receives the shared rendered preview",
    );
  } finally {
    await act(async () => { root.unmount(); });
  }
});

test("card preview never falls back to fetching the full work", async () => {
  const host = typedHost();
  await seed(host);
  let fullWorkReads = 0;
  const works = host.works as unknown as {
    getWork: (id: string) => Promise<{ text: string }>;
    getWorkPreview?: (id: string) => Promise<{ text: string }>;
  };
  const originalGetWork = works.getWork.bind(host.works);
  works.getWork = async (id) => {
    fullWorkReads += 1;
    return originalGetWork(id);
  };
  delete works.getWorkPreview;

  const { element, shell } = await mountInto(host);
  try {
    await settled();
    assert.equal(fullWorkReads, 0);
    assert.ok(element.querySelector('[data-preview-state="unavailable"]'));
  } finally {
    shell.unmount();
  }
});

test("the keyboard preview closes on navigation and Cmd+B toggles the rail", async () => {
  const host = typedHost();
  await seed(host);
  const seen: unknown[] = [];
  const { element, shell } = await mountInto(host, {
    navigate: (target) => seen.push(target),
  });
  try {
    assert.equal(element.querySelector(".library-hover-popover"), null);
    assert.ok(element.querySelector(".library-quickstart-canvas"));
    const doc = element.ownerDocument;
    const press = async (key: string, metaKey = false) => {
      const ev = doc.createEvent("Event") as unknown as {
        initEvent: (t: string, b: boolean, c: boolean) => void;
        key: string;
        metaKey: boolean;
        ctrlKey: boolean;
        shiftKey: boolean;
        altKey: boolean;
      };
      ev.initEvent("keydown", true, true);
      ev.key = key;
      ev.metaKey = metaKey;
      ev.ctrlKey = false;
      ev.shiftKey = false;
      ev.altKey = false;
      await act(async () => {
        doc.dispatchEvent(ev as unknown as Event);
      });
      await settled();
    };
    await press("ArrowDown");
    assert.equal(element.querySelector(".library-hover-popover .library-stage-title")?.textContent, "Beta work");
    assert.equal(
      element.querySelector(".library-hover-popover .library-stage-preview-frame")?.getAttribute("data-preview-state"),
      "ready",
      "the popover reads the same resolver-aware cache entry as its card",
    );
    await press("k");
    assert.equal(element.querySelector(".library-hover-popover .library-stage-title")?.textContent, "Alpha doc");
    await press("j");
    assert.equal(element.querySelector(".library-hover-popover .library-stage-title")?.textContent, "Beta work");
    await press("Enter");
    assert.equal(seen.length, 1);
    assert.equal((seen[0] as { kind?: string }).kind, "presentation");
    assert.equal(element.querySelector(".library-hover-popover"), null);
    await press("b", true);
    assert.equal(
      element.querySelector(".library-arc-shell")?.classList.contains("is-rail-collapsed"),
      true,
    );
    await press("b", true);
    assert.equal(
      element.querySelector(".library-arc-shell")?.classList.contains("is-rail-collapsed"),
      false,
    );
    element.setAttribute("hidden", "");
    await press("j");
    assert.equal(element.querySelector(".library-hover-popover"), null, "hidden library ignores keydown");
    await press("b", true);
    assert.equal(
      element.querySelector(".library-arc-shell")?.classList.contains("is-rail-collapsed"),
      false,
      "hidden library ignores Cmd+B",
    );
  } finally {
    shell.unmount();
  }
});

test("switching document previews after pagination keeps the library usable", async () => {
  const host = typedHost();
  for (const title of ["First", "Second"]) {
    await host.library.createWork({ workspaceId: ws("ws-1"), title, kind: "document", text: `# ${title}` });
  }
  const { element, shell } = await mountInto(host);
  const press = async (key: string) => {
    const event = element.ownerDocument.createEvent("Event") as unknown as Event & { key: string };
    event.initEvent("keydown", true, true);
    event.key = key;
    await act(async () => { element.ownerDocument.dispatchEvent(event); });
    await settled();
  };
  try {
    await press("ArrowDown");
    const mount = element.querySelector(".library-hover-popover [data-client-mount='document-pages mermaid']");
    assert.ok(mount);
    const surface = element.querySelector(".library-hover-popover [data-document-pages-target='surface']");
    assert.ok(surface);
    // The pagination controller replaces the surface's children with pages.
    surface.replaceChildren(element.ownerDocument.createElement("div"));
    await press("ArrowDown");
    assert.equal(element.querySelector(".library-hover-popover .library-stage-title")?.textContent, "First");
    assert.notEqual(element.querySelector(".library-hover-popover [data-client-mount='document-pages mermaid']"), mount, "pagination controller gets a fresh mount");
    assert.ok(element.querySelector(".library-quickstart-canvas"), "library remains mounted");
    await click(element.querySelector('[data-library-tab="documents"]'));
    assert.equal(element.querySelectorAll(".library-card").length, 2);
  } finally {
    shell.unmount();
  }
});
