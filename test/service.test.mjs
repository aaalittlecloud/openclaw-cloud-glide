import assert from "node:assert/strict";
import test from "node:test";

import { createScheduler } from "../src/service.ts";
import { createState } from "../src/state.ts";
import { resolveConfig } from "../src/config.ts";

const logger = { info: () => {}, warn: () => {} };

/** Config with only the write flow enabled so planNext always yields a write tick. */
const config = resolveConfig({
  video: { enabled: false, times: [] },
  news: { enabled: false, times: [] },
});

function makeVideoItem(id) {
  return { kind: "video", at: Date.now(), item: { id, title: `视频${id}` } };
}

async function until(cond, ms = 3_000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Start the scheduler with a fake host timer and capture the pending tick. */
async function startWithBuffer(buffer, api) {
  const state = createState(Date.now(), () => ({ lookup: async () => undefined, register: async () => {} }));
  state.update((s) => ({ ...s, buffer }));
  let scheduled;
  const scheduler = {
    schedule: (params) => {
      scheduled = params;
      return { cancel: () => {} };
    },
  };
  const service = createScheduler(config, logger, state, api);
  await service.start({ scheduler });
  assert.ok(scheduled, "a tick must be scheduled on start");
  assert.equal(scheduled.atMs > Date.now(), true);
  return { state, service, fire: () => scheduled.run() };
}

test("a failed claimed write run is unclaimed and retried on the next tick", async () => {
  let runCalls = 0;
  const api = {
    runtime: {
      subagent: {
        waitForRun: async ({ runId }) => (runId === "r1" ? { status: "error", stopReason: "model missing" } : { status: "pending" }),
        run: async () => {
          runCalls += 1;
          return { runId: `r${runCalls + 1}` };
        },
      },
    },
  };

  const { state, service, fire } = await startWithBuffer(
    [{ ...makeVideoItem("BV1GJ411x7h7"), claimed: { runId: "r1", at: Date.now() - 3600_000 } }],
    api,
  );
  fire();
  await until(() => runCalls >= 1);
  await service.stop();

  // The failed claim was released (otherwise nothing new would be submitted)
  // and the retry run re-claimed it as its own in-flight work.
  assert.equal(runCalls, 1, "the released material was re-submitted");
  assert.equal(state.get().buffer[0].claimed.runId, "r2", "the new run owns the claim");
  assert.equal(state.get().counters.write, 0, "a failed run is not counted as a write");
});

test("a confirmed earlier run clears the material and counts one write", async () => {
  const api = {
    runtime: {
      subagent: {
        waitForRun: async () => ({ status: "ok" }),
        run: async () => ({ runId: "unused" }),
      },
    },
  };

  const { state, service, fire } = await startWithBuffer(
    [{ ...makeVideoItem("BV1GJ411x7h7"), claimed: { runId: "r1", at: Date.now() - 3600_000 } }],
    api,
  );
  fire();
  await until(() => state.get().buffer.length === 0);
  await service.stop();

  assert.equal(state.get().counters.write, 1, "a confirmed write counts once");
});

test("a pending run keeps the claim and submits nothing new", async () => {
  let runCalls = 0;
  const api = {
    runtime: {
      subagent: {
        waitForRun: async () => ({ status: "pending" }),
        run: async () => {
          runCalls += 1;
          return { runId: "never" };
        },
      },
    },
  };

  const { state, service, fire } = await startWithBuffer(
    [{ ...makeVideoItem("BV1GJ411x7h7"), claimed: { runId: "r1", at: Date.now() } }],
    api,
  );
  fire();
  await until(() => state.get().buffer.length > 0); // stays claimed
  await new Promise((resolve) => setTimeout(resolve, 200));
  await service.stop();

  assert.equal(runCalls, 0, "still-pending material must not be re-submitted");
  assert.equal(state.get().buffer[0].claimed.runId, "r1");
});

test("an active lease from another instance suppresses catch-up", async () => {
  const api = { runtime: { subagent: {} } };
  const state = createState(Date.now(), () => ({ lookup: async () => undefined, register: async () => {} }));
  // Pretend another instance is mid-tick: fresh lease + a missed tick in the past.
  state.update((s) => ({
    ...s,
    lease: { instanceId: "other", atMs: Date.now() - 60_000, startedAt: Date.now() - 30_000 },
    next: { kind: "browse", flow: "video", atMs: Date.now() - 60_000, label: "video" },
  }));
  let scheduled;
  const scheduler = {
    schedule: (params) => {
      scheduled = params;
      return { cancel: () => {} };
    },
  };
  const service = createScheduler(config, logger, state, api);
  await service.start({ scheduler });
  assert.ok(scheduled, "schedules normally instead of catching up twice");
  assert.ok(scheduled.atMs > Date.now(), "the scheduled tick is in the future");
  await service.stop();
});

test("service removes the host abort listener when it stops", async () => {
  let added = 0;
  let removed = 0;
  const listeners = new Set();
  const scheduler = {
    signal: {
      aborted: false,
      reason: undefined,
      addEventListener: (_type, listener) => { added += 1; listeners.add(listener); },
      removeEventListener: (_type, listener) => { removed += 1; listeners.delete(listener); },
    },
    schedule: () => ({ cancel: () => {} }),
  };
  const state = createState(Date.now(), () => ({ lookup: async () => undefined, register: async () => {} }));
  const service = createScheduler(config, logger, state, { runtime: { subagent: {} } });
  await service.start({ scheduler });
  assert.equal(added, 1);
  assert.equal(listeners.size, 1);
  await service.stop();
  assert.equal(removed, 1);
  assert.equal(listeners.size, 0);
});

test("service start is idempotent while a lifecycle is already active", async () => {
  let schedules = 0;
  const scheduler = {
    schedule: () => {
      schedules += 1;
      return { cancel: () => {} };
    },
  };
  const state = createState(Date.now(), () => ({ lookup: async () => undefined, register: async () => {} }));
  const service = createScheduler(config, logger, state, { runtime: { subagent: {} } });
  await service.start({ scheduler });
  await service.start({ scheduler });
  assert.equal(schedules, 1, "duplicate starts must not create competing schedules");
  await service.stop();
});

test("host scheduler receives the tick promise for its async work scope", async () => {
  const { service, fire } = await startWithBuffer([], { runtime: { subagent: {} } });
  const returned = fire();
  assert.equal(typeof returned?.then, "function", "the scheduler callback must return the tick promise");
  await returned;
  await service.stop();
});

test("a cancelled callback from an older lifecycle cannot run after restart", async () => {
  const state = createState(Date.now(), () => ({ lookup: async () => undefined, register: async () => {} }));
  let firstParams;
  let secondSchedules = 0;
  const firstScheduler = {
    schedule: (params) => {
      firstParams = params;
      return { cancel: () => {} };
    },
  };
  const secondScheduler = {
    schedule: () => {
      secondSchedules += 1;
      return { cancel: () => {} };
    },
  };
  const service = createScheduler(config, logger, state, { runtime: { subagent: {} } });
  await service.start({ scheduler: firstScheduler });
  await service.stop();
  await service.start({ scheduler: secondScheduler });
  assert.equal(secondSchedules, 1);

  await firstParams.run();
  assert.equal(secondSchedules, 1, "a stale host callback must not reschedule the new lifecycle");
  await service.stop();
});

test("a stale start continuation cannot schedule after a stop and restart", async () => {
  const state = createState(Date.now(), () => ({ lookup: async () => undefined, register: async () => {} }));
  const hydrateWaiters = [];
  state.hydrate = () => new Promise((resolve) => { hydrateWaiters.push(resolve); });
  let firstSchedules = 0;
  let secondSchedules = 0;
  const firstScheduler = { schedule: () => { firstSchedules += 1; return { cancel: () => {} }; } };
  const secondScheduler = { schedule: () => { secondSchedules += 1; return { cancel: () => {} }; } };
  const service = createScheduler(config, logger, state, { runtime: { subagent: {} } });
  const first = service.start({ scheduler: firstScheduler });
  await new Promise((resolve) => setImmediate(resolve));
  await service.stop();
  const second = service.start({ scheduler: secondScheduler });
  for (const resolve of hydrateWaiters) resolve(state.get());
  await Promise.all([first, second]);
  assert.equal(firstSchedules, 0, "the stopped lifecycle must not continue scheduling");
  assert.equal(secondSchedules, 1, "the restarted lifecycle schedules exactly once");
  await service.stop();
});

test("claim reconciliation caps waitForRun checks per tick", async () => {
  let waitCalls = 0;
  const api = {
    runtime: {
      subagent: {
        waitForRun: async () => {
          waitCalls += 1;
          return { status: "pending" };
        },
        run: async () => ({ runId: "unused" }),
      },
    },
  };
  const buffer = Array.from({ length: 12 }, (_, i) => ({
    ...makeVideoItem(`BV-reconcile-${i}`),
    claimed: { runId: `pending-${i}`, at: Date.now() },
  }));
  const { service, fire } = await startWithBuffer(buffer, api);
  fire();
  await until(() => waitCalls >= 10);
  await service.stop();
  assert.equal(waitCalls, 10, "pending claims must respect the per-tick reconciliation cap");
});
