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

test("port sessions expose a settled editor adapter barrier", async () => {
  const session = await createPortSession(memoryPorts(), ws("work-1"));
  assert.equal(session.hasPendingEditorEdits, false);
  await session.waitForPendingEdits();
  session.dispose();
});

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
  await session.applyLocalChange({ from: session.getText().length, to: session.getText().length, insert: "More.\n" });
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
  await session.replaceText("stale attempt\n");
  ports.text.current = "# work\n\nOutside.\n";
  ports.revision.current = "rev-outside";
  const flushed = await session.flush();
  assert.equal(flushed.kind, "conflict");
  assert.equal(events.length, 1);
  assert.equal(events[0]?.text, "# work\n\nOutside.\n");
  session.dispose();
});

test("a same-generation flush from a conflict subscriber starts a fresh host check", async () => {
  const ports = memoryPorts();
  const originalText = ports.text.current;
  const originalRevision = ports.revision.current;
  const originalGet = ports.getWork.bind(ports);
  let readCount = 0;
  ports.getWork = async (...args) => {
    readCount += 1;
    return originalGet(...args);
  };
  const session = await createPortSession(ports, ws("reentrant-conflict-retry"));
  await session.replaceText("local edit\n");
  ports.text.current = "external edit\n";
  ports.revision.current = "rev-external";

  const retries: Promise<FlushResult>[] = [];
  session.onStatus((status) => {
    if (status.kind !== "error" || retries.length > 0) return;
    ports.text.current = originalText;
    ports.revision.current = originalRevision;
    retries.push(session.flush());
  });

  const conflicted = await session.flush();
  assert.equal(conflicted.kind, "conflict");
  const retry = retries[0];
  assert.ok(retry, "the error subscriber requested a retry");
  assert.equal((await retry).kind, "saved");
  assert.equal(readCount, 3, "the reentrant retry reads the host again");
  assert.equal(ports.text.current, "local edit\n");
  session.dispose();
});

test("a same-generation flush from a failure subscriber starts a fresh host check", async () => {
  const ports = memoryPorts();
  const originalGet = ports.getWork.bind(ports);
  const session = await createPortSession(ports, ws("reentrant-failure-retry"));
  let readCount = 0;
  ports.getWork = async (...args) => {
    readCount += 1;
    if (readCount === 1) throw { category: "storage_unavailable", message: "temporary read failure", retryable: true };
    return originalGet(...args);
  };
  await session.replaceText("local edit\n");

  const retries: Promise<FlushResult>[] = [];
  session.onStatus((status) => {
    if (status.kind === "error" && retries.length === 0) retries.push(session.flush());
  });

  const failed = await session.flush();
  assert.equal(failed.kind, "failed");
  const retry = retries[0];
  assert.ok(retry, "the error subscriber requested a retry");
  assert.equal((await retry).kind, "saved");
  assert.equal(readCount, 2, "the reentrant retry reads the host again");
  assert.equal(ports.text.current, "local edit\n");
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
  await session.replaceText("one edit\n");

  const first = session.flush();
  const second = session.flush();
  assert.equal(first, second);
  releaseSave();
  assert.equal((await first).kind, "saved");
  assert.equal(saveCount, 1);
  session.dispose();
});

test("a same-generation flush from a clean subscriber joins the completed result", async () => {
  const ports = memoryPorts();
  const originalGet = ports.getWork.bind(ports);
  let readCount = 0;
  ports.getWork = async (...args) => {
    readCount += 1;
    return originalGet(...args);
  };
  const session = await createPortSession(ports, ws("work-1"));
  readCount = 0;
  let armed = false;
  let subscriberFlush: Promise<FlushResult> | undefined;
  session.onStatus((status) => {
    if (armed && status.kind === "clean" && !subscriberFlush) subscriberFlush = session.flush();
  });
  armed = true;

  const first = session.flush();
  const firstResult = await first;
  const subscriberResult = await subscriberFlush;

  assert.equal(subscriberFlush, first);
  assert.equal(firstResult.kind, "clean");
  assert.equal(subscriberResult?.kind, "clean");
  assert.equal(readCount, 1);
  session.dispose();
});

test("a clean read keeps newer edits dirty while their flush is queued", async () => {
  const ports = memoryPorts();
  const originalGet = ports.getWork.bind(ports);
  let releaseFirstRead!: () => void;
  let releaseSecondRead!: () => void;
  let firstReadStarted!: () => void;
  let secondReadStarted!: () => void;
  const firstReadGate = new Promise<void>((resolve) => { releaseFirstRead = resolve; });
  const secondReadGate = new Promise<void>((resolve) => { releaseSecondRead = resolve; });
  const firstStarted = new Promise<void>((resolve) => { firstReadStarted = resolve; });
  const secondStarted = new Promise<void>((resolve) => { secondReadStarted = resolve; });
  let readCount = 0;
  const session = await createPortSession(ports, ws("work-1"));
  ports.getWork = async (...args) => {
    readCount += 1;
    if (readCount === 1) {
      firstReadStarted();
      await firstReadGate;
    } else if (readCount === 2) {
      secondReadStarted();
      await secondReadGate;
    }
    return originalGet(...args);
  };
  const statuses: string[] = [];
  session.onStatus((status) => statuses.push(status.kind));
  statuses.length = 0;

  const first = session.flush();
  await firstStarted;
  await session.replaceText("newer local edit\n");
  const second = session.flush();
  assert.notEqual(first, second);
  releaseFirstRead();

  assert.equal((await first).kind, "clean");
  await secondStarted;
  assert.equal(statuses.at(-1), "dirty");
  assert.equal(statuses.includes("clean"), false);

  releaseSecondRead();
  assert.equal((await second).kind, "saved");
  assert.equal(statuses.at(-1), "clean");
  assert.equal(ports.text.current, "newer local edit\n");
  session.dispose();
});

test("flush requests made during a write serialize later text generations", async () => {
  const ports = memoryPorts();
  const originalSave = ports.saveWork.bind(ports);
  let saveCount = 0;
  let releaseFirstSave!: () => void;
  let releaseSecondSave!: () => void;
  let firstSaveStarted!: () => void;
  let secondSaveStarted!: () => void;
  const firstSaveGate = new Promise<void>((resolve) => { releaseFirstSave = resolve; });
  const secondSaveGate = new Promise<void>((resolve) => { releaseSecondSave = resolve; });
  const firstStarted = new Promise<void>((resolve) => { firstSaveStarted = resolve; });
  const secondStarted = new Promise<void>((resolve) => { secondSaveStarted = resolve; });
  ports.saveWork = async (...args) => {
    saveCount += 1;
    if (saveCount === 1) {
      firstSaveStarted();
      await firstSaveGate;
    } else if (saveCount === 2) {
      secondSaveStarted();
      await secondSaveGate;
    }
    return originalSave(...args);
  };
  const session = await createPortSession(ports, ws("work-1"));
  await session.replaceText("first generation\n");

  const first = session.flush();
  await firstStarted;
  await session.replaceText("second generation\n");
  const second = session.flush();
  await session.replaceText("latest generation\n");
  const third = session.flush();
  assert.notEqual(first, second);
  assert.notEqual(second, third);
  releaseFirstSave();

  await secondStarted;
  let secondSaveReleased = false;
  const safetyRelease = setTimeout(() => {
    secondSaveReleased = true;
    releaseSecondSave();
  }, 100);
  const firstResult = await first;
  clearTimeout(safetyRelease);
  assert.equal(secondSaveReleased, false, "the first flush must settle before a later generation's write");
  assert.equal(firstResult.kind, "saved");
  assert.equal(ports.text.current, "first generation\n");
  releaseSecondSave();

  const [secondResult, thirdResult] = await Promise.all([second, third]);
  assert.equal(secondResult.kind, "saved");
  assert.equal(thirdResult.kind, "saved");
  assert.equal(saveCount, 2);
  assert.equal(ports.text.current, "latest generation\n");
  session.dispose();
});

test("queued generations re-read after conflict without writing to a stale baseline", async () => {
  const ports = memoryPorts();
  const originalGet = ports.getWork.bind(ports);
  let readCount = 0;
  ports.getWork = async (...args) => {
    readCount += 1;
    return originalGet(...args);
  };
  const originalSave = ports.saveWork.bind(ports);
  let saveCount = 0;
  let releaseSave!: () => void;
  let saveStarted!: () => void;
  const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
  const started = new Promise<void>((resolve) => { saveStarted = resolve; });
  ports.saveWork = async (...args) => {
    saveCount += 1;
    saveStarted();
    await saveGate;
    return originalSave(...args);
  };
  const session = await createPortSession(ports, ws("work-1"));
  readCount = 0;
  await session.replaceText("stale local edit\n");
  const first = session.flush();
  await started;
  await session.replaceText("newer local edit\n");
  const queued = session.flush();
  ports.text.current = "external edit\n";
  ports.revision.current = "rev-external";
  releaseSave();

  const [firstResult, queuedResult] = await Promise.all([first, queued]);

  assert.equal(firstResult.kind, "conflict");
  assert.equal(queuedResult.kind, "conflict");
  assert.equal(saveCount, 1);
  assert.equal(readCount, 2, "the queued generation rechecks the current host snapshot");
  assert.equal((await session.flush()).kind, "conflict");
  assert.equal(saveCount, 1);
  assert.equal(readCount, 3, "a later explicit flush rechecks the host snapshot");
  session.dispose();
});

test("a port-session flush reports its captured generation when newer edits remain dirty", async () => {
  const ports = memoryPorts();
  const originalSave = ports.saveWork.bind(ports);
  let saveCount = 0;
  let session!: Awaited<ReturnType<typeof createPortSession>>;
  ports.saveWork = async (...args) => {
    saveCount += 1;
    const result = await originalSave(...args);
    if (saveCount <= 3) await session.replaceText(`edit ${saveCount}\n`);
    return result;
  };
  session = await createPortSession(ports, ws("work-1"));
  await session.replaceText("initial edit\n");
  const statuses: string[] = [];
  session.onStatus((status) => statuses.push(status.kind));

  const result = await session.flush();

  assert.equal(result.kind, "saved");
  assert.equal(saveCount, 1);
  assert.equal(ports.text.current, "initial edit\n");
  assert.equal(session.getText(), "edit 1\n");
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
  await session.replaceText("edited\n");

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
  await dirtySession.replaceText("edited\n");
  const dirtyStatuses: string[] = [];
  dirtySession.onStatus((status) => dirtyStatuses.push(status.kind));
  assert.deepEqual(dirtyStatuses, ["dirty"]);
  dirtySession.dispose();

  const errorPorts = memoryPorts();
  errorPorts.saveWork = async () => {
    throw { category: "storage_unavailable", message: "disk unavailable", retryable: true };
  };
  const errorSession = await createPortSession(errorPorts, ws("error-work"));
  await errorSession.replaceText("edited\n");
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
  await session.replaceText("edited\n");
  const pending = session.flush();
  await started;
  session.dispose();
  const countAtDispose = callbackCount;
  continueRead();

  assert.equal((await pending).kind, "failed");
  assert.equal(callbackCount, countAtDispose);
});

test("disposing during a host save preserves its result and cancels queued generations", async () => {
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
  await session.replaceText("committed edit\n");
  const pending = session.flush();
  await started;
  await session.replaceText("queued edit\n");
  const queued = session.flush();
  session.dispose();
  const statusCountAtDispose = statuses.length;
  assert.deepEqual(await queued, {
    kind: "failed",
    error: { category: "cancelled", message: "Session disposed.", retryable: false }
  });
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
      void session.replaceText("later edit\n");
      void session.flush();
      session.dispose();
      statusCountAtDispose = statuses.length;
    }
  });
  await session.replaceText("committed edit\n");
  armed = true;

  const result = await session.flush();

  assert.equal(result.kind, "saved");
  assert.equal(ports.text.current, "committed edit\n");
  assert.equal(statuses.length, statusCountAtDispose);
});

test("a clean-status subscriber starts a new flush for its edit", async () => {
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
  let subscriberFlush: Promise<FlushResult> | undefined;
  session.onStatus((status) => {
    if (armed && status.kind === "clean" && !editedFromCleanStatus) {
      editedFromCleanStatus = true;
      void session.replaceText("second edit\n");
      subscriberFlush = session.flush();
    }
  });
  await session.replaceText("first edit\n");
  armed = true;

  const firstResult = await session.flush();
  const secondResult = await subscriberFlush;

  assert.equal(firstResult.kind, "saved");
  assert.equal(secondResult?.kind, "saved");
  assert.equal(saveCount, 2);
  assert.equal(ports.text.current, "second edit\n");
  session.dispose();
});

test("a clean read subscriber can start a flush for its newer edit", async () => {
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
  let subscriberFlush: Promise<FlushResult> | undefined;
  session.onStatus((status) => {
    if (armed && status.kind === "clean") {
      armed = false;
      void session.replaceText("second edit\n");
      subscriberFlush = session.flush();
    }
  });
  await session.replaceText("first edit\n");
  armed = true;

  const firstResult = await session.flush();
  const secondResult = await subscriberFlush;

  assert.equal(firstResult.kind, "clean");
  assert.equal(secondResult?.kind, "saved");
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
        void session.replaceText("second edit\n");
        deferredFlush = session.flush();
      });
    }
  });
  await session.replaceText("first edit\n");
  armed = true;

  const firstResult = await session.flush();
  const secondResult = await deferredFlush;

  assert.equal(firstResult.kind, "saved");
  assert.equal(secondResult?.kind, "saved");
  assert.equal(saveCount, 2);
  assert.equal(ports.text.current, "second edit\n");
  session.dispose();
});

test("nested status notifications do not deliver a stale clean status", async () => {
  const session = await createPortSession(memoryPorts(), ws("nested-status"));
  const first: string[] = [];
  const second: string[] = [];
  let reenter = false;
  session.onStatus((status) => {
    first.push(status.kind);
    if (reenter && status.kind === "clean") {
      reenter = false;
      void session.replaceText("new local edit\n");
    }
  });
  session.onStatus((status) => second.push(status.kind));
  first.length = 0;
  second.length = 0;
  reenter = true;

  const result = await session.flush();

  assert.equal(result.kind, "clean");
  assert.deepEqual(first, ["clean", "dirty"]);
  assert.deepEqual(second, ["dirty"]);
  const late: string[] = [];
  session.onStatus((status) => late.push(status.kind));
  assert.deepEqual(late, ["dirty"]);
  session.dispose();
});

test("a status subscriber added during notification receives the status once", async () => {
  const session = await createPortSession(memoryPorts(), ws("subscriber-during-status"));
  const addedStatuses: string[] = [];
  let added = false;
  session.onStatus((status) => {
    if (!added && status.kind === "dirty") {
      added = true;
      session.onStatus((next) => addedStatuses.push(next.kind));
    }
  });

  await session.replaceText("edited\n");

  assert.deepEqual(addedStatuses, ["dirty"]);
  session.dispose();
});

test("disposing from a saving subscriber prevents the host write", async () => {
  const ports = memoryPorts();
  const originalSave = ports.saveWork.bind(ports);
  let saveCount = 0;
  ports.saveWork = async (...args) => {
    saveCount += 1;
    return originalSave(...args);
  };
  const session = await createPortSession(ports, ws("dispose-before-save"));
  await session.replaceText("edited\n");
  session.onStatus((status) => {
    if (status.kind === "saving") session.dispose();
  });

  const result = await session.flush();

  assert.equal(result.kind, "failed");
  assert.equal(saveCount, 0);
});

test("a later flush recovers after the host returns to the compatible baseline", async () => {
  const ports = memoryPorts();
  const originalText = ports.text.current;
  const originalRevision = ports.revision.current;
  const originalSave = ports.saveWork.bind(ports);
  let saveCount = 0;
  ports.saveWork = async (...args) => {
    saveCount += 1;
    return originalSave(...args);
  };
  const session = await createPortSession(ports, ws("conflict-recovery"));
  await session.replaceText("local edit\n");
  ports.text.current = "external edit\n";
  ports.revision.current = "rev-external";

  assert.equal((await session.flush()).kind, "conflict");
  assert.equal(saveCount, 0, "stale baselines are rejected before attempting a write");

  ports.text.current = originalText;
  ports.revision.current = originalRevision;
  assert.equal((await session.flush()).kind, "saved");
  assert.equal(saveCount, 1);
  assert.equal(ports.text.current, "local edit\n");
  session.dispose();
});

test("a queued generation saves when the host restores the compatible baseline", async () => {
  const ports = memoryPorts();
  const originalText = ports.text.current;
  const originalRevision = ports.revision.current;
  const originalSave = ports.saveWork.bind(ports);
  let saveCount = 0;
  let releaseFirstSave!: () => void;
  let firstSaveStarted!: () => void;
  const firstSaveGate = new Promise<void>((resolve) => { releaseFirstSave = resolve; });
  const started = new Promise<void>((resolve) => { firstSaveStarted = resolve; });
  ports.saveWork = async (...args) => {
    saveCount += 1;
    if (saveCount === 1) {
      firstSaveStarted();
      await firstSaveGate;
      ports.text.current = "external edit\n";
      ports.revision.current = "rev-external";
      const conflict = await originalSave(...args);
      ports.text.current = originalText;
      ports.revision.current = originalRevision;
      return conflict;
    }
    return originalSave(...args);
  };
  const session = await createPortSession(ports, ws("queued-conflict-recovery"));
  await session.replaceText("first local edit\n");
  const first = session.flush();
  await started;
  await session.replaceText("newer local edit\n");
  const queued = session.flush();
  releaseFirstSave();

  const [firstResult, queuedResult] = await Promise.all([first, queued]);

  assert.equal(firstResult.kind, "conflict");
  assert.equal(queuedResult.kind, "saved");
  assert.equal(saveCount, 2);
  assert.equal(ports.text.current, "newer local edit\n");
  session.dispose();
});
