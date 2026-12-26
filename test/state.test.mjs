import assert from "node:assert/strict";
import test from "node:test";

import { createState, emptyState, localDate, mergeBufferItems, mergeStates, pruneRecent, rollOver, trimBuffer, MAX_BUFFER_ITEMS, RECENT_RETENTION_MS } from "../src/state.ts";

const NOW = new Date(2026, 11, 1, 9, 0, 0).getTime();

test("emptyState starts with an empty buffer and zero counters", () => {
  const state = emptyState(NOW);
  assert.equal(state.schemaVersion, 2);
  assert.equal(state.date, localDate(NOW));
  assert.deepEqual(state.buffer, []);
  assert.deepEqual(state.recent, []);
  assert.deepEqual(state.counters, { browse: 0, write: 0, pages: 0, dropped: 0 });
});

test("rollOver resets counters but keeps the buffer", () => {
  const state = {
    ...emptyState(NOW),
    counters: { browse: 2, write: 1, pages: 7, dropped: 3 },
    buffer: [{ kind: "video", at: NOW, item: {} }],
  };
  const nextDay = NOW + 24 * 3600_000;
  const rolled = rollOver(state, nextDay);
  assert.equal(rolled.date, localDate(nextDay));
  assert.deepEqual(rolled.counters, { browse: 0, write: 0, pages: 0, dropped: 0 });
  assert.equal(rolled.buffer.length, 1);
});

test("handle.hydrate migrates legacy numeric pending into an empty buffer", async () => {
  const memory = new Map();
  const store = {
    lookup: async (key) => memory.get(key),
    register: async (key, value) => memory.set(key, value),
  };
  await store.register("state", {
    date: localDate(Date.now()),
    counters: { browse: 1, write: 0 },
    pending: 3,
    next: null,
  });

  const handle = createState(NOW, () => store);
  await handle.hydrate();
  const state = handle.get();
  assert.deepEqual(state.buffer, []);
  assert.deepEqual(state.counters, { browse: 1, write: 0, pages: 0, dropped: 0 });
  assert.equal(state.schemaVersion, 2, "legacy records are upgraded to the current schema");
});

test("handle.hydrate drops a corrupted next record", async () => {
  const memory = new Map();
  const store = {
    lookup: async (key) => memory.get(key),
    register: async (key, value) => memory.set(key, value),
  };
  await store.register("state", { date: localDate(NOW), counters: {}, buffer: [], next: { kind: "evil", atMs: 1, label: "x" } });

  const handle = createState(NOW, () => store);
  await handle.hydrate();
  assert.equal(handle.get().next, null);
});

test("handle.hydrate drops malformed buffer items", async () => {
  const memory = new Map();
  const store = {
    lookup: async (key) => memory.get(key),
    register: async (key, value) => memory.set(key, value),
  };
  await store.register("state", {
    date: localDate(NOW),
    counters: {},
    buffer: [
      { kind: "video", at: NOW, item: { id: "BV1GJ411x7h7" } },         // valid
      { kind: "video", at: NOW },                                         // missing item
      { kind: "news", at: NOW, title: "t", url: "https://example.com" },  // valid
      { kind: "news", at: NOW, title: "t" },                              // missing url
      { kind: "bogus", at: NOW },                                         // unknown kind
      "not-an-object",
    ],
  });

  const handle = createState(NOW, () => store);
  await handle.hydrate();
  assert.equal(handle.get().buffer.length, 2, "only structurally valid items survive");
});

test("handle.hydrate tolerates a missing store value", async () => {
  const handle = createState(NOW, () => ({ lookup: async () => undefined, register: async () => {} }));
  await handle.hydrate();
  assert.deepEqual(handle.get().buffer, []);
});

test("createState reports persistence from the opener", () => {
  assert.equal(createState(NOW, () => ({ lookup: async () => undefined, register: async () => {} })).persistent, true);
  assert.equal(createState(NOW, () => undefined).persistent, false);
  assert.equal(createState(NOW).persistent, false);
});

test("trimBuffer caps the item count, dropping the oldest", () => {
  const items = Array.from({ length: MAX_BUFFER_ITEMS + 10 }, (_, i) => ({
    kind: "video",
    at: NOW + i,
    item: { id: `BV${String(i).padStart(10, "0")}` },
  }));
  const { buffer, dropped } = trimBuffer(items);
  assert.equal(buffer.length, MAX_BUFFER_ITEMS);
  assert.equal(dropped, 10);
  assert.equal(buffer[0].at, NOW + 10, "oldest items are dropped first");
});

test("trimBuffer caps total bytes", () => {
  const big = Array.from({ length: 5 }, (_, i) => ({
    kind: "video",
    at: NOW + i,
    item: { id: `BV${i}`, desc: "长".repeat(200_000) },
  }));
  const { buffer, dropped } = trimBuffer(big);
  assert.ok(buffer.length < 5, "oversized items are dropped");
  assert.ok(dropped > 0);
});

test("trimBuffer keeps small buffers intact", () => {
  const items = [{ kind: "video", at: NOW, item: { id: "BV1GJ411x7h7" } }];
  const { buffer, dropped } = trimBuffer(items);
  assert.deepEqual(buffer, items);
  assert.equal(dropped, 0);
});

test("mergeBufferItems suppresses recent duplicates but keeps an item already pending", () => {
  const pending = { kind: "video", at: NOW, item: { id: "BV-pending", title: "待写入" } };
  const recent = { kind: "video", at: NOW + 1, item: { id: "BV-recent", title: "已写入" } };
  const merged = mergeBufferItems([pending], [pending, recent], [{ key: "v:BV-recent", at: NOW }]);
  assert.deepEqual(merged.buffer.map((item) => item.item.id), ["BV-pending"]);
  assert.equal(merged.dropped, 0);
});

test("mergeStates unions buffers by identity and keeps the larger counters", () => {
  const videoA = { kind: "video", at: NOW, item: { id: "BV1GJ411x7h7" } };
  const videoB = { kind: "video", at: NOW + 1, item: { id: "BV1GJ411x7h8" } };
  const mine = {
    ...emptyState(NOW),
    instanceId: "a",
    wroteAt: 100,
    counters: { browse: 1, write: 0, pages: 4, dropped: 0 },
    buffer: [videoA],
  };
  const fresh = {
    ...emptyState(NOW),
    instanceId: "b",
    wroteAt: 200,
    counters: { browse: 2, write: 1, pages: 3, dropped: 1 },
    buffer: [videoB, { ...videoA, picked: true }],
  };
  const merged = mergeStates(mine, fresh);
  assert.equal(merged.buffer.length, 2, "union dedupes by video id");
  assert.deepEqual(merged.counters, { browse: 2, write: 1, pages: 4, dropped: 1 });
  assert.equal(merged.instanceId, "a", "the caller keeps its writer identity");
});

test("mergeStates prefers the further-future schedule and preserves an external lease", () => {
  const mine = { ...emptyState(NOW), instanceId: "a", wroteAt: 100, next: { kind: "write", atMs: 1000, label: "write" } };
  const fresh = {
    ...emptyState(NOW),
    instanceId: "b",
    wroteAt: 200,
    next: { kind: "browse", flow: "video", atMs: 5000, label: "video" },
    lease: { instanceId: "b", atMs: 5000, startedAt: 200 },
  };
  const merged = mergeStates(mine, fresh);
  assert.equal(merged.next.atMs, 5000, "further-future schedule wins");
  assert.deepEqual(merged.lease, fresh.lease, "an external in-flight lease is preserved");
});

test("mergeStates respects a newer snapshot clearing the schedule and lease", () => {
  const mine = {
    ...emptyState(NOW),
    instanceId: "a",
    wroteAt: 100,
    next: { kind: "write", atMs: 5000, label: "write" },
    lease: { instanceId: "a", atMs: 5000, startedAt: 100 },
  };
  const fresh = { ...emptyState(NOW), instanceId: "b", wroteAt: 200, next: null, lease: null };
  const merged = mergeStates(mine, fresh);
  assert.equal(merged.next, null, "a cleared schedule must not be resurrected");
  assert.equal(merged.lease, null, "a cleared lease must not be resurrected");
});

test("mergeStates does not resurrect an item cleared by a newer snapshot", () => {
  const oldItem = { kind: "video", at: 100, item: { id: "BV-OLD" } };
  const mine = { ...emptyState(NOW), instanceId: "a", wroteAt: 100, buffer: [oldItem] };
  const fresh = { ...emptyState(NOW), instanceId: "b", wroteAt: 200, buffer: [] };
  const merged = mergeStates(mine, fresh);
  assert.deepEqual(merged.buffer, [], "a newer cleared buffer stays cleared");
});

test("hydrate resets malformed counter fields", async () => {
  const memory = new Map();
  const store = {
    lookup: async () => memory.get("state"),
    register: async (_key, value) => memory.set("state", value),
  };
  memory.set("state", {
    date: localDate(NOW),
    counters: { browse: "bad", write: -1, pages: {}, dropped: 2.5 },
    buffer: [],
    next: null,
  });
  const handle = createState(NOW, () => store);
  await handle.hydrate();
  assert.deepEqual(handle.get().counters, { browse: 0, write: 0, pages: 0, dropped: 0 });
});

test("openKeyedStore namespaces state by agent", async () => {
  const { openKeyedStore } = await import("../src/state.ts");
  let options;
  const api = { runtime: { state: { openKeyedStoreV2: (value) => { options = value; return {}; } } } };
  openKeyedStore(api, "Work");
  assert.equal(options.namespace, "cloud-glide:work");
});

test("pruneRecent deduplicates keys, expires old entries and caps the list", () => {
  const now = NOW + 20 * 24 * 3600_000;
  const recent = [
    { key: "old", at: now - RECENT_RETENTION_MS - 1 },
    { key: "same", at: now - 10 },
    { key: "same", at: now - 1 },
    ...Array.from({ length: 510 }, (_, i) => ({ key: `k${i}`, at: now - i })),
  ];
  const pruned = pruneRecent(recent, now);
  assert.ok(pruned.length <= 500);
  assert.equal(pruned.some((entry) => entry.key === "old"), false);
  assert.equal(pruned.find((entry) => entry.key === "same").at, now - 1);
});

test("mergeStates does not carry counters across a midnight boundary", () => {
  const yesterday = localDate(NOW - 24 * 3600_000);
  const mine = {
    ...emptyState(NOW),
    instanceId: "a",
    wroteAt: 100,
    date: yesterday,
    counters: { browse: 9, write: 3, pages: 40, dropped: 2 },
  };
  const fresh = {
    ...emptyState(NOW),
    instanceId: "b",
    wroteAt: 200,
    date: localDate(NOW),
    counters: { browse: 1, write: 0, pages: 2, dropped: 0 },
  };
  const merged = mergeStates(mine, fresh);
  assert.equal(merged.date, localDate(NOW), "the newer snapshot's day wins");
  assert.deepEqual(merged.counters, { browse: 1, write: 0, pages: 2, dropped: 0 }, "yesterday's totals do not leak into today");
});

test("flush merges instead of clobbering a fresher record from another instance", async () => {
  const memory = new Map();
  const store = {
    lookup: async (key) => memory.get(key),
    register: async (key, value) => memory.set(key, value),
  };
  const a = createState(NOW, () => store);
  const b = createState(NOW, () => store);

  await b.update((s) => ({
    ...s,
    buffer: [{ kind: "video", at: NOW, item: { id: "BV1GJ411x7h7" } }],
    counters: { browse: 3, write: 0, pages: 9, dropped: 0 },
  }));
  await b.flush();

  await a.update((s) => ({ ...s, counters: { browse: 1, write: 0, pages: 2, dropped: 0 } }));
  await a.flush(); // must merge, not wipe b's buffer

  const stored = memory.get("state");
  assert.equal(stored.buffer.length, 1, "the other instance's collected material survives");
  assert.equal(stored.counters.browse, 3, "counters never regress");
  assert.equal(stored.counters.pages, 9);
  assert.equal(stored.instanceId, a.instanceId, "the flushing instance stamps its identity");
});

test("flush serializes overlapping store writes so a late write cannot overtake a newer one", async () => {
  let active = 0;
  let maxActive = 0;
  let releaseFirst;
  const firstWrite = new Promise((resolve) => { releaseFirst = resolve; });
  const writes = [];
  let registerCalls = 0;
  const store = {
    lookup: async () => undefined,
    register: async (_key, value) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      writes.push(value);
      registerCalls += 1;
      if (registerCalls === 1) await firstWrite;
      active -= 1;
    },
  };
  const state = createState(NOW, () => store);
  const first = state.flush();
  await new Promise((resolve) => setImmediate(resolve));
  state.update((current) => ({ ...current, counters: { ...current.counters, browse: 2 } }));
  const second = state.flush();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(registerCalls, 1, "the second flush waits for the first store operation");
  releaseFirst();
  assert.equal(await first, true);
  assert.equal(await second, true);
  assert.equal(maxActive, 1, "store writes never overlap");
  assert.equal(writes.at(-1).counters.browse, 2, "the queued write persists the newer state");
});

test("flush uses cross-process compare-and-apply to preserve concurrent buffers", async () => {
  let value;
  let version = 0;
  const store = {
    lookup: async () => value,
    register: async (_key, next) => { value = next; version += 1; },
    observe: async () => ({ value, comparison: String(version) }),
    compareAndApply: async (_key, comparison, intent) => {
      if (comparison !== String(version)) return { status: "conflict", current: { value, comparison: String(version) } };
      value = intent.value;
      version += 1;
      return { status: "applied" };
    },
  };
  const a = createState(NOW, () => store);
  const b = createState(NOW, () => store);
  a.update((state) => ({
    ...state,
    buffer: [{ kind: "video", at: NOW, item: { id: "BV-atomic-a" } }],
  }));
  b.update((state) => ({
    ...state,
    buffer: [{ kind: "video", at: NOW + 1, item: { id: "BV-atomic-b" } }],
  }));

  const [first, second] = await Promise.all([a.flush(), b.flush()]);
  assert.equal(first, true);
  assert.equal(second, true);
  assert.deepEqual(value.buffer.map((item) => item.item.id).sort(), ["BV-atomic-a", "BV-atomic-b"]);
});

test("flush stops after a bounded number of compare-and-apply conflicts", async () => {
  let attempts = 0;
  const store = {
    lookup: async () => undefined,
    register: async () => {},
    observe: async () => ({ value: undefined, comparison: "0" }),
    compareAndApply: async () => {
      attempts += 1;
      return { status: "conflict", current: { value: undefined, comparison: String(attempts) } };
    },
  };
  const state = createState(NOW, () => store);
  assert.equal(await state.flush(), false);
  assert.equal(attempts, 4, "atomic persistence must not retry forever");
  // A failed operation must not poison the per-handle queue.
  const fallbackStore = {
    lookup: async () => undefined,
    register: async () => {},
  };
  const recovered = createState(NOW, () => fallbackStore);
  assert.equal(await recovered.flush(), true);
});
