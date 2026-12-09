import assert from "node:assert/strict";
import test from "node:test";

import { deleteActiveWorkSafely } from "../src/file-library/delete_active_work.js";

test("active work deletion flushes, trashes, and closes while editor input is blocked", async () => {
  const events: string[] = [];
  const result = await deleteActiveWorkSafely({
    blockInput() {
      events.push("blocked");
      return () => events.push("unblocked");
    },
    async flush() { events.push("flushed"); return true; },
    async deleteWork() { events.push("trashed"); return "deleted"; },
    afterDelete() { events.push("closed"); }
  });

  assert.equal(result, "deleted");
  assert.deepEqual(events, ["blocked", "flushed", "trashed", "closed", "unblocked"]);
});

test("active work deletion stops when its final flush fails", async () => {
  const events: string[] = [];
  await assert.rejects(deleteActiveWorkSafely({
    blockInput() {
      events.push("blocked");
      return () => events.push("unblocked");
    },
    async flush() { events.push("flushed"); return false; },
    async deleteWork() { events.push("trashed"); },
    afterDelete() { events.push("closed"); }
  }), /Save or resolve changes/);

  assert.deepEqual(events, ["blocked", "flushed", "unblocked"]);
});

test("cancelled active work deletion leaves the session open and unblocks input", async () => {
  const events: string[] = [];
  await assert.rejects(deleteActiveWorkSafely({
    blockInput() {
      events.push("blocked");
      return () => events.push("unblocked");
    },
    async flush() { events.push("flushed"); return true; },
    async deleteWork() { events.push("cancelled"); throw new Error("cancelled"); },
    afterDelete() { events.push("closed"); }
  }), /cancelled/);

  assert.deepEqual(events, ["blocked", "flushed", "cancelled", "unblocked"]);
});
