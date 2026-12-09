import { test } from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { click, mountInto, typedHost, ws } from "./helpers.js";

test("fake host mounts the client shell with no Rails/Tauri process", async () => {
  const host = typedHost();
  await host.library.createWork({
    workspaceId: ws("ws-1"),
    title: "Shell work",
    kind: "document",
    text: "# Shell work\n",
  });
  const { element, shell } = await mountInto(host);
  try {
    const items = element.querySelectorAll("article.library-card");
    assert.equal(items.length, 1, "shell lists the fake work");
    const first = items[0];
    assert.ok(first, "first item exists");
    assert.match(first.textContent ?? "", /Shell work/, "shell shows the work title");
    assert.match(
      element.querySelector("#library-count")?.textContent ?? "",
      /1 work/,
      "shell shows the work count",
    );
  } finally {
    shell.unmount();
  }
  assert.equal(element.querySelector("[data-elef-shell]"), null, "unmount removes the shell");
});

test("initialUrl selects the library filter", async () => {
  const host = typedHost();
  await host.library.createWork({ workspaceId: ws("ws-1"), title: "Doc", kind: "document" });
  await host.library.createWork({ workspaceId: ws("ws-1"), title: "Work", kind: "presentation" });
  const { element, shell } = await mountInto(host, { initialUrl: "/documents" });
  try {
    const items = element.querySelectorAll("article.library-card");
    assert.equal(items.length, 1, "only documents shown");
    const only = items[0];
    assert.ok(only, "only item exists");
    assert.match(only.textContent ?? "", /Doc/, "the document is shown");
  } finally {
    shell.unmount();
  }
});

test("opening a work calls the host navigate seam with the work id", async () => {
  const host = typedHost();
  const created = await host.library.createWork({
    workspaceId: ws("ws-1"),
    title: "Open me",
    kind: "document",
  });
  const seen: unknown[] = [];
  const { element, shell } = await mountInto(host, { navigate: (target: unknown) => seen.push(target) });
  try {
    const link = element.querySelector(".library-card-title a");
    await click(link);
    assert.deepEqual(seen, [{ workId: created.id, kind: "document" }]);
  } finally {
    shell.unmount();
  }
});

test("library rail shortcut delegates to the host while its editor sidebar is visible", async () => {
  let editorSidebarVisible = false;
  const { document, element, shell } = await mountInto(typedHost(), {
    isEditorSidebarVisible: () => editorSidebarVisible,
  });
  const rail = element.querySelector(".library-arc-shell");
  assert.ok(rail);
  async function pressCtrlB(): Promise<void> {
    await act(async () => {
      const event = document.createEvent("Event");
      event.initEvent("keydown", true, true);
      Object.assign(event, { key: "b", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false });
      document.dispatchEvent(event);
    });
  }
  try {
    await pressCtrlB();
    assert.ok(rail.classList.contains("is-rail-collapsed"), "the library owns the chord in its main view");

    editorSidebarVisible = true;
    await pressCtrlB();
    assert.ok(rail.classList.contains("is-rail-collapsed"), "the host keeps the chord for its editor sidebar");

    editorSidebarVisible = false;
    await pressCtrlB();
    assert.ok(!rail.classList.contains("is-rail-collapsed"), "the library resumes ownership after the sidebar closes");
  } finally {
    shell.unmount();
  }
});

test("shell adopts host slot templates and gates the graph panel on the documents filter", async () => {
  const host = typedHost();
  const slots =
    '<template data-client-slot="actions"><button id="host-action">Load samples</button></template>' +
    '<template data-client-slot="graph"><div id="host-graph">Graph</div></template>';
  const { element, shell } = await mountInto(host, { initialUrl: "/documents" }, slots);
  try {
    assert.ok(
      element.querySelector('[data-client-slot-target="actions"] #host-action'),
      "actions slot content is adopted",
    );
    const graph = element.querySelector("#document-graph-view") as unknown as {
      hidden: boolean;
    };
    assert.ok(element.querySelector("#document-graph-view #host-graph"), "graph content is adopted");
    assert.equal(graph.hidden, false, "graph panel shows on the documents filter");
    assert.equal(
      element.querySelector("template[data-client-slot]"),
      null,
      "adopted templates are removed",
    );
  } finally {
    shell.unmount();
  }
});

test("graphEnabled false omits the graph panel element while the default keeps it", async () => {
  const host = typedHost();
  const without = await mountInto(host, { initialUrl: "/documents", graphEnabled: false });
  try {
    assert.equal(
      without.element.querySelector("#document-graph-view"),
      null,
      "hosts without graph support get no graph panel element",
    );
    assert.ok(
      without.element.querySelector("#work-list"),
      "the work list still renders without the graph panel",
    );
  } finally {
    without.shell.unmount();
  }
  const implicit = await mountInto(host, { initialUrl: "/documents" });
  try {
    assert.ok(
      implicit.element.querySelector("#document-graph-view"),
      "existing hosts keep the graph panel by default",
    );
  } finally {
    implicit.shell.unmount();
  }
});
