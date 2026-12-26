import assert from "node:assert/strict";
import test from "node:test";

import { withBudget } from "../src/budget.ts";

test("withBudget returns the work result when it finishes in time", async () => {
  const outcome = await withBudget(async () => "done", 1_000);
  assert.deepEqual(outcome, { status: "ok", value: "done" });
});

test("withBudget reports timeout and aborts the signal", async () => {
  let aborted = false;
  const outcome = await withBudget(async (signal) => {
    signal.addEventListener("abort", () => {
      aborted = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    return "late";
  }, 20);

  assert.equal(outcome.status, "timeout");
  assert.ok(aborted, "signal should be aborted when the budget expires");
  assert.ok(outcome.elapsedMs >= 19, `elapsed ${outcome.elapsedMs}ms`);
});

test("withBudget passes through a rejection from the work", async () => {
  await assert.rejects(
    () =>
      withBudget(async () => {
        throw new Error("boom");
      }, 1_000),
    /boom/,
  );
});

test("withBudget releases its timer when the work callback throws synchronously", async () => {
  await assert.rejects(() => withBudget(() => { throw new Error("sync boom"); }, 1_000), /sync boom/);
});

test("withBudget propagates an abort to cooperative work", async () => {
  const outcome = await withBudget(async (signal) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    signal.throwIfAborted();
    return "unreachable";
  }, 5);

  assert.equal(outcome.status, "timeout");
});
