// Pin the document visual-editor markup contract at its current ownership
// boundary: editor-runtime emits the interactive projection, the shared
// client selects its attributes and implements its actions, and Rails' source
// renderer remains read-only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SERVER = "apps/web/app/lib/source/block_renderer.rb";
const RUNTIME = "packages/editor-runtime/src/preview_chrome.ts";
const CLIENT = "packages/client/src/features/document/document_editor.ts";

const server = readFileSync(path.join(ROOT, SERVER), "utf8");
const runtime = readFileSync(path.join(ROOT, RUNTIME), "utf8");
const client = readFileSync(path.join(ROOT, CLIENT), "utf8");

// Every visual-editor# action the interactive projection can emit.
const PINNED_ACTIONS = [
  "alignmentChanged",
  "blockBlur",
  "blockFocus",
  "positionControlKeydown",
  "positionControlOpened",
  "projectionInput",
];

// Attribute names written by the runtime projection and selected by the client.
const PINNED_ATTRIBUTES = ["data-editor-block-id", "data-visual-editor-block-id"];

function projectionActions(source) {
  const found = new Set();
  for (const match of source.matchAll(/visual-editor#([A-Za-z]+)/g)) {
    found.add(match[1]);
  }
  return [...found].sort();
}

function clientDefinesMethod(action) {
  return new RegExp(`^\\s*${action}\\s*\\(`, "m").test(client);
}

test("Rails source renderer remains read-only", () => {
  assert.deepEqual(projectionActions(server), []);
  for (const attribute of PINNED_ATTRIBUTES) {
    assert.equal(server.includes(attribute), false, `${SERVER} must not emit ${attribute}`);
  }
});

test("editor runtime emits exactly the pinned visual-editor actions", () => {
  assert.deepEqual(projectionActions(runtime), PINNED_ACTIONS);
});

test("client implements every pinned visual-editor action", () => {
  for (const action of PINNED_ACTIONS) {
    assert.equal(
      clientDefinesMethod(action),
      true,
      `${CLIENT} must define ${action}() for ${SERVER}`,
    );
  }
});

test("editor runtime writes the pinned attributes selected by the client", () => {
  for (const attribute of PINNED_ATTRIBUTES) {
    assert.ok(
      runtime.includes(attribute),
      `${RUNTIME} must write ${attribute}`,
    );
    assert.ok(
      client.includes(`[${attribute}]`),
      `${CLIENT} must select [${attribute}]`,
    );
  }
});
