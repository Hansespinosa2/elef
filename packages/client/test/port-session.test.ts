import { test } from "node:test";
import assert from "node:assert/strict";

import type { FlushResult, WorkId, WorkSnapshot, WorksPort } from "@elef/contracts";
import { createPortSession } from "../src/session/port_session.js";

function ws(id: string): WorkId {
  return id as WorkId;
}

function memoryPorts(): WorksPort & { text: { current: string }; revision: { current: string } } {
  const text = { current: "# work\n" };
  const revision = { current: "rev-1" };
  let counter = 1;
  const snapshot = (): WorkSnapshot => ({
    id: ws("work-1"),
    workspaceId: "ws-1" as WorkSnapshot["workspaceId"],
    title: "work",
    kind: "document",
    text: text.current,
    baseline: { revision: revision.current },
  });
  return {
    text,
    revision,
    async getWork() {
      return snapshot();
    },
    async saveWork(_workId, next, baseline) {
      if (baseline.revision !== revision.current) return { kind: "conflict", current: snapshot() };
      counter += 1;
      text.current = next;
      revision.current = `rev-${counter}`;
      return { kind: "saved", baseline: { revision: revision.current } };
    },
  };
}

test("port session opens on the live snapshot and flushes clean", async () => {
  const ports = memoryPorts();
  const session = await createPortSession(ports, ws("work-1"));
  assert.equal(session.workId, "work-1");
  assert.equal(session.kind, "document");
  assert.equal(session.getText(), "# work\n");
  const flushed = await session.flush();
  assert.equal(flushed.kind, "clean");
});

test("port session reports dirty and persists local changes", async () => {
  const ports = memoryPorts();
  const session = await createPortSession(ports, ws("work-1"));
  const seen: string[] = [];
  const off = session.onStatus((status) => seen.push(status.kind));
  session.applyLocalChange({ from: session.getText().length, to: session.getText().length, insert: "More.\n" });
  assert.ok(seen.includes("dirty"));
  const flushed = await session.flush();
  assert.equal(flushed.kind, "saved");
  assert.equal(ports.text.current, "# work\nMore.\n");
  assert.ok(seen.includes("saving"));
  off();
  session.dispose();
});

test("port session surfaces conflicts to external subscribers", async () => {
  const ports = memoryPorts();
  const session = await createPortSession(ports, ws("work-1"));
  const events: WorkSnapshot[] = [];
  session.onExternalChange((snapshot) => events.push(snapshot));
  session.replaceText("stale attempt\n");
  ports.text.current = "# work\n\nOutside.\n";
  ports.revision.current = "rev-outside";
  const flushed = await session.flush();
  assert.equal(flushed.kind, "conflict");
  assert.equal(events.length, 1);
  assert.equal(events[0]?.text, "# work\n\nOutside.\n");
  session.dispose();
});

test("disposed port session fails its flush", async () => {
  const ports = memoryPorts();
  const session = await createPortSession(ports, ws("work-1"));
  session.dispose();
  const flushed = await session.flush();
  assert.equal(flushed.kind, "failed");
});

test("concurrent port-session flushes share one save", async () => {
  const ports = memoryPorts();
  const originalSave = ports.saveWork.bind(ports);
  let saveCount = 0;
  let releaseSave!: () => void;
  const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
  ports.saveWork = async (...args) => {
    saveCount += 1;
    await saveGate;
    return originalSave(...args);
  };
  const session = await createPortSession(ports, ws("work-1"));
  session.replaceText("one edit\n");

  const first = session.flush();
  const second = session.flush();
  assert.equal(first, second);
  releaseSave();
  assert.equal((await first).kind, "saved");
  assert.equal(saveCount, 1);
  session.dispose();
});

test("a single-flight flush also saves edits made during its in-flight write", async () => {
  const ports = memoryPorts();
  const originalSave = ports.saveWork.bind(ports);
  let saveCount = 0;
  let releaseFirstSave!: () => void;
  let firstSaveStarted!: () => void;
  const firstSaveGate = new Promise<void>((resolve) => { releaseFirstSave = resolve; });
  const firstStarted = new Promise<void>((resolve) => { firstSaveStarted = resolve; });
  ports.saveWork = async (...args) => {
    saveCount += 1;
    if (saveCount === 1) {
      firstSaveStarted();
      await firstSaveGate;
    }
    return originalSave(...args);
  };
  const session = await createPortSession(ports, ws("work-1"));
  session.replaceText("first edit\n");

  const first = session.flush();
  await firstStarted;
  session.replaceText("latest edit\n");
  const second = session.flush();
  assert.equal(first, second);
  releaseFirstSave();

  const result = await first;
  assert.equal(result.kind, "saved");
  assert.equal(saveCount, 2);
  assert.equal(ports.text.current, "latest edit\n");
  session.dispose();
});

test("a port-session flush makes one catch-up write when edits continue", async () => {
  const ports = memoryPorts();
  const originalSave = ports.saveWork.bind(ports);
  let saveCount = 0;
  let session!: Awaited<ReturnType<typeof createPortSession>>;
  ports.saveWork = async (...args) => {
    saveCount += 1;
    const result = await originalSave(...args);
    if (saveCount <= 3) session.replaceText(`edit ${saveCount}\n`);
    return result;
  };
  session = await createPortSession(ports, ws("work-1"));
  session.replaceText("initial edit\n");
  const statuses: string[] = [];
  session.onStatus((status) => statuses.push(status.kind));

  const result = await session.flush();

  assert.equal(result.kind, "saved");
  assert.equal(saveCount, 2);
  assert.equal(ports.text.current, "edit 1\n");
  assert.equal(session.getText(), "edit 2\n");
  assert.equal(statuses.at(-1), "dirty");
  session.dispose();
});

test("port-session persistence failures resolve as typed error results", async () => {
  const ports = memoryPorts();
  ports.saveWork = async () => {
    throw { category: "storage_unavailable", message: "disk unavailable", retryable: true };
  };
  const session = await createPortSession(ports, ws("work-1"));
  const statuses: string[] = [];
  session.onStatus((status) => statuses.push(status.kind));
  session.replaceText("edited\n");

  const result = await session.flush();
  assert.deepEqual(result, {
    kind: "failed",
    error: { category: "storage_unavailable", message: "disk unavailable", retryable: true }
  });
  assert.ok(statuses.includes("error"));
  session.dispose();
});

test("late port-session status subscribers receive the latest dirty and error status", async () => {
  const dirtySession = await createPortSession(memoryPorts(), ws("dirty-work"));
  dirtySession.replaceText("edited\n");
  const dirtyStatuses: string[] = [];
  dirtySession.onStatus((status) => dirtyStatuses.push(status.kind));
  assert.deepEqual(dirtyStatuses, ["dirty"]);
  dirtySession.dispose();

  const errorPorts = memoryPorts();
  errorPorts.saveWork = async () => {
    throw { category: "storage_unavailable", message: "disk unavailable", retryable: true };
  };
  const errorSession = await createPortSession(errorPorts, ws("error-work"));
  errorSession.replaceText("edited\n");
  assert.equal((await errorSession.flush()).kind, "failed");
  const errorStatuses: Array<{ kind: string; error?: { category: string } }> = [];
  errorSession.onStatus((status) => errorStatuses.push(status));
  assert.equal(errorStatuses[0]?.kind, "error");
  assert.equal(errorStatuses[0]?.error?.category, "storage_unavailable");
  errorSession.dispose();
});

test("disposed port sessions suppress callbacks from an in-flight flush", async () => {
  const ports = memoryPorts();
  const originalGet = ports.getWork.bind(ports);
  const session = await createPortSession(ports, ws("work-1"));
  let continueRead!: () => void;
  let readStarted!: () => void;
  const started = new Promise<void>((resolve) => { readStarted = resolve; });
  const gate = new Promise<void>((resolve) => { continueRead = resolve; });
  ports.getWork = async (...args) => {
    readStarted();
    await gate;
    return originalGet(...args);
  };
  let callbackCount = 0;
  session.onStatus(() => { callbackCount += 1; });
  session.replaceText("edited\n");
  const pending = session.flush();
  await started;
  session.dispose();
  const countAtDispose = callbackCount;
  continueRead();

  assert.equal((await pending).kind, "failed");
  assert.equal(callbackCount, countAtDispose);
});

test("disposing during a host save preserves its committed result without callbacks", async () => {
  const ports = memoryPorts();
  const originalSave = ports.saveWork.bind(ports);
  let releaseSave!: () => void;
  let saveStarted!: () => void;
  const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
  const started = new Promise<void>((resolve) => { saveStarted = resolve; });
  ports.saveWork = async (...args) => {
    saveStarted();
    await saveGate;
    return originalSave(...args);
  };
  const session = await createPortSession(ports, ws("work-1"));
  const statuses: string[] = [];
  session.onStatus((status) => statuses.push(status.kind));
  session.replaceText("committed edit\n");
  const pending = session.flush();
  await started;
  session.dispose();
  const statusCountAtDispose = statuses.length;
  releaseSave();

  const result = await pending;
  assert.equal(result.kind, "saved");
  assert.equal(ports.text.current, "committed edit\n");
  assert.equal(statuses.length, statusCountAtDispose);
});

test("disposing from the clean notification preserves the completed host save result", async () => {
  const ports = memoryPorts();
  const session = await createPortSession(ports, ws("work-1"));
  let armed = false;
  let statusCountAtDispose = -1;
  const statuses: string[] = [];
  session.onStatus((status) => {
    statuses.push(status.kind);
    if (armed && status.kind === "clean") {
      armed = false;
      session.replaceText("later edit\n");
      void session.flush();
      session.dispose();
      statusCountAtDispose = statuses.length;
    }
  });
  session.replaceText("committed edit\n");
  armed = true;

  const result = await session.flush();

  assert.equal(result.kind, "saved");
  assert.equal(ports.text.current, "committed edit\n");
  assert.equal(statuses.length, statusCountAtDispose);
});

test("a clean-status subscriber can edit and flush before the single-flight settles", async () => {
  const ports = memoryPorts();
  const originalSave = ports.saveWork.bind(ports);
  let saveCount = 0;
  ports.saveWork = async (...args) => {
    saveCount += 1;
    return originalSave(...args);
  };
  const session = await createPortSession(ports, ws("work-1"));
  let armed = false;
  let editedFromCleanStatus = false;
  session.onStatus((status) => {
    if (armed && status.kind === "clean" && !editedFromCleanStatus) {
      editedFromCleanStatus = true;
      session.replaceText("second edit\n");
      void session.flush();
    }
  });
  session.replaceText("first edit\n");
  armed = true;

  const result = await session.flush();

  assert.equal(result.kind, "saved");
  assert.equal(saveCount, 2);
  assert.equal(ports.text.current, "second edit\n");
  session.dispose();
});

test("a clean read retries when a clean-status subscriber edits during notification", async () => {
  const ports = memoryPorts();
  const originalGet = ports.getWork.bind(ports);
  ports.getWork = async (...args) => {
    const snapshot = await originalGet(...args);
    return { ...snapshot, text: "first edit\n" };
  };
  let saveCount = 0;
  const originalSave = ports.saveWork.bind(ports);
  ports.saveWork = async (...args) => {
    saveCount += 1;
    return originalSave(...args);
  };
  const session = await createPortSession(ports, ws("work-1"));
  let armed = false;
  session.onStatus((status) => {
    if (armed && status.kind === "clean") {
      armed = false;
      session.replaceText("second edit\n");
      void session.flush();
    }
  });
  session.replaceText("first edit\n");
  armed = true;

  const result = await session.flush();

  assert.equal(result.kind, "saved");
  assert.equal(saveCount, 1);
  assert.equal(ports.text.current, "second edit\n");
  session.dispose();
});

test("a deferred clean-status edit starts a fresh flush after the prior save completes", async () => {
  const ports = memoryPorts();
  const originalSave = ports.saveWork.bind(ports);
  let saveCount = 0;
  ports.saveWork = async (...args) => {
    saveCount += 1;
    return originalSave(...args);
  };
  const session = await createPortSession(ports, ws("work-1"));
  let armed = false;
  let scheduled = false;
  let deferredFlush: Promise<FlushResult> | undefined;
  session.onStatus((status) => {
    if (armed && status.kind === "clean" && !scheduled) {
      scheduled = true;
      void Promise.resolve().then(() => {
        session.replaceText("second edit\n");
        deferredFlush = session.flush();
      });
    }
  });
  session.replaceText("first edit\n");
  armed = true;

  const firstResult = await session.flush();
  const secondResult = await deferredFlush;

  assert.equal(firstResult.kind, "saved");
  assert.equal(secondResult?.kind, "saved");
  assert.equal(saveCount, 2);
  assert.equal(ports.text.current, "second edit\n");
  session.dispose();
});
