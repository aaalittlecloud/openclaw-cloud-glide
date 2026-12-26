import assert from "node:assert/strict";
import test from "node:test";

import {
  atLocal,
  browseSlots,
  formatClock,
  minutesOf,
  nextBrowseAt,
  nextWriteAt,
  planNext,
  startOfLocalDay,
  WRITE_WINDOWS,
} from "../src/schedule.ts";

const CONFIG = {
  video: { enabled: true, times: ["03:00", "15:00"] },
  news: { enabled: true, times: ["08:00"] },
};

// 2026-11-19 02:00 local
const AT = (h, m = 0) => new Date(2026, 10, 19, h, m, 0, 0).getTime();

test("minutesOf and atLocal round-trip", () => {
  assert.equal(minutesOf("03:00"), 180);
  assert.equal(minutesOf("23:59"), 1439);
  assert.equal(atLocal(AT(0), 180), AT(3));
});

test("browseSlots merges enabled flows, sorted and de-duplicated", () => {
  assert.deepEqual(browseSlots(CONFIG), [
    { flow: "video", minutes: 180 },
    { flow: "news", minutes: 480 },
    { flow: "video", minutes: 900 },
  ]);
  assert.deepEqual(browseSlots({ video: { enabled: false, times: ["03:00"] }, news: { enabled: true, times: ["08:00"] } }), [
    { flow: "news", minutes: 480 },
  ]);
  assert.deepEqual(browseSlots({ video: { enabled: false, times: ["03:00"] }, news: { enabled: false, times: ["08:00"] } }), []);
});

test("nextBrowseAt picks the next slot today", () => {
  assert.deepEqual(nextBrowseAt(CONFIG, AT(2)), { atMs: AT(3), flow: "video" });
  assert.deepEqual(nextBrowseAt(CONFIG, AT(4)), { atMs: AT(8), flow: "news" });
  assert.deepEqual(nextBrowseAt(CONFIG, AT(9)), { atMs: AT(15), flow: "video" });
});

test("nextBrowseAt rolls to tomorrow after the last slot", () => {
  const tomorrow3 = new Date(2026, 10, 20, 3, 0, 0, 0).getTime();
  assert.equal(nextBrowseAt(CONFIG, AT(20))?.atMs, tomorrow3);
  assert.equal(nextBrowseAt(CONFIG, AT(20))?.flow, "video");
});

test("nextBrowseAt returns null when every flow is disabled", () => {
  assert.equal(nextBrowseAt({ video: { enabled: false, times: [] }, news: { enabled: false, times: [] } }, AT(2)), null);
});

test("nextWriteAt stays inside the next window", () => {
  const early = nextWriteAt(AT(2), () => 0);
  assert.equal(early, AT(9)); // window start

  const midday = nextWriteAt(AT(10), () => 0.5);
  assert.ok(midday >= AT(9) && midday <= AT(13), `${formatClock(midday)} not in 09:00-13:00`);
});

test("nextWriteAt never schedules in the past", () => {
  const now = AT(11, 30); // already inside the 09:00-13:00 window
  const next = nextWriteAt(now, () => 0);
  assert.ok(next > now, "must be in the future");
  assert.ok(next <= AT(13), "must stay inside the same window");
});

test("nextWriteAt rolls to the next day after the last window", () => {
  const tomorrow9 = new Date(2026, 10, 20, 9, 0, 0, 0).getTime();
  assert.equal(nextWriteAt(AT(23), () => 0), tomorrow9);
});

test("write windows are the two announced ranges", () => {
  assert.deepEqual(WRITE_WINDOWS.map((w) => `${w.start}-${w.end}`), ["09:00-13:00", "16:00-22:00"]);
});

test("planNext returns the earliest of browse and write", () => {
  const browseEarly = planNext(CONFIG, AT(1), () => 0.5);
  assert.equal(browseEarly.kind, "browse"); // 03:00 beats the next write window
  assert.equal(browseEarly.atMs, AT(3));
  assert.equal(browseEarly.flow, "video");
  assert.equal(browseEarly.label, "video");

  const writeFirst = planNext(CONFIG, AT(8, 10), () => 0); // 09:00 write beats the 15:00 video
  assert.equal(writeFirst.kind, "write");
  assert.equal(writeFirst.atMs, AT(9));
});

test("a write landing exactly on a browse slot yields to the browse", () => {
  const tieConfig = {
    video: { enabled: false, times: [] },
    news: { enabled: true, times: ["09:00"] },
  };
  // Window start 09:00 and the news read both land on 09:00.
  const plan = planNext(tieConfig, AT(8, 30), () => 0);
  assert.equal(plan.atMs, AT(9));
  assert.equal(plan.kind, "browse", "collect before writing on a tie");
  assert.equal(plan.flow, "news");
});

test("planNext skips the write candidate when skipWrite is set", () => {
  const onlyVideo = { video: { enabled: true, times: ["15:00"] }, news: { enabled: false, times: [] } };
  const withWrite = planNext(onlyVideo, AT(8, 30), () => 0);
  assert.equal(withWrite.kind, "write");
  const skipped = planNext(onlyVideo, AT(8, 30), () => 0, { skipWrite: true });
  assert.equal(skipped.kind, "browse");
  assert.equal(skipped.atMs, AT(15));
});

test("nextWriteAt never lands on the window's end minute", () => {
  const end13 = new Date(2026, 10, 19, 13, 0, 0, 0).getTime();
  for (const r of [0, 0.5, 0.9999, 0.999999]) {
    const at = nextWriteAt(AT(1), () => r);
    assert.ok(at < end13, `random=${r} → ${formatClock(at)} must stay before 13:00`);
  }
});

test("nextWriteAt clamps an invalid random sample into the window", () => {
  const now = new Date(2026, 11, 1, 8, 0).getTime();
  const first = nextWriteAt(now, () => Number.NaN);
  const last = nextWriteAt(now, () => 2);
  assert.equal(first >= new Date(2026, 11, 1, 9, 0).getTime(), true);
  assert.equal(last < new Date(2026, 11, 1, 13, 0).getTime(), true);
});

test("formatClock pads to HH:MM", () => {
  assert.equal(formatClock(AT(3, 5)), "03:05");
  assert.equal(formatClock(AT(15, 0)), "15:00");
});

test("startOfLocalDay is midnight local", () => {
  assert.equal(formatClock(startOfLocalDay(AT(17, 42))), "00:00");
});
