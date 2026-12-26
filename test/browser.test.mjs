import assert from "node:assert/strict";
import test from "node:test";

import { buildEvaluateArgs, buildNavigateArgs, createBrowserRunner, evaluateValue, parseCliJson, resolveCliEntry } from "../src/browser.ts";
import { NEWS_EXTRACT_FN, VIDEO_EXTRACT_FN } from "../src/extract.ts";

const silentLogger = { info: () => {}, warn: () => {} };

test("buildNavigateArgs and buildEvaluateArgs produce CLI argv", () => {
  assert.deepEqual(buildNavigateArgs("https://a/b"), ["browser", "navigate", "https://a/b", "--json"]);
  const ev = buildEvaluateArgs("async () => 1");
  assert.deepEqual(ev, ["browser", "evaluate", "--fn", "async () => 1", "--json"]);
});

test("resolveCliEntry finds the peer-linked openclaw CLI", () => {
  const entry = resolveCliEntry();
  assert.ok(entry, "must resolve inside this repo's node_modules");
  assert.match(entry, /openclaw\.mjs$/);
});

test("parseCliJson tolerates whitespace and rejects garbage", () => {
  assert.deepEqual(parseCliJson("  {\"a\":1}  "), { ok: true, payload: { a: 1 } });
  assert.equal(parseCliJson("").ok, false);
  assert.equal(parseCliJson("oops").ok, false);
  assert.equal(parseCliJson("x".repeat(2_000_001)).ok, false);
});

test("evaluateValue unwraps the verified result envelope", () => {
  assert.equal(evaluateValue({ ok: true, result: { title: "x" } }).title, "x");
  assert.equal(evaluateValue(42), 42);
  assert.equal(evaluateValue({ value: "v" }), "v");
});

test("extraction sources are async, self-contained page functions", () => {
  for (const source of [VIDEO_EXTRACT_FN, NEWS_EXTRACT_FN]) {
    assert.ok(source.startsWith("async () =>"), "must be an async arrow function body");
    assert.ok(source.includes("return"), "must return data");
    assert.ok(source.length < 5000, "keep the payload small");
  }
  assert.ok(VIDEO_EXTRACT_FN.includes("__INITIAL_STATE__"), "uses the embedded initial state");
  assert.ok(VIDEO_EXTRACT_FN.includes("setTimeout"), "settles inside the page");
  assert.ok(VIDEO_EXTRACT_FN.includes("related"), "collects related videos");
  assert.ok(NEWS_EXTRACT_FN.includes('a[href]'), "collects headline anchors");
  assert.ok(VIDEO_EXTRACT_FN.indexOf("pause()") < VIDEO_EXTRACT_FN.indexOf("setTimeout"), "video is paused before waiting");
  assert.ok(NEWS_EXTRACT_FN.indexOf("pause()") < NEWS_EXTRACT_FN.indexOf("setTimeout"), "news media is paused before waiting");
});

test("runPage sequences navigate → evaluate and unwraps the result", async () => {
  const calls = [];
  const logs = { debug: [], info: [], warn: [] };
  const api = {
    runtime: {
      system: {
        runCommandWithTimeout: async (argv) => {
          calls.push(argv);
          if (argv.includes("navigate")) return { stdout: '{"ok":true,"url":"https://x"}', stderr: "", code: 0 };
          return { stdout: '{"ok":true,"result":{"title":"甲"}}', stderr: "", code: 0 };
        },
      },
    },
  };
  const runner = createBrowserRunner(api, {
    debug: (message) => logs.debug.push(message),
    info: (message) => logs.info.push(message),
    warn: (message) => logs.warn.push(message),
  });
  const outcome = await runner.runPage("https://x/video/BV1GJ411x7h7", "async () => 1");
  assert.equal(outcome.status, "ok");
  assert.equal(outcome.value.title, "甲");
  assert.equal(calls.length, 2, "one CLI call per step");
  assert.ok(calls[0].includes("navigate"));
  assert.ok(calls[1].includes("evaluate"));
  assert.equal(logs.debug.length, 1, "successful page extraction is verbose diagnostics");
  assert.equal(logs.info.length, 0, "successful page extraction should not be an info-level event");
});

test("runPage reports non-zero exits and treats aborts as skipped", async () => {
  const failing = createBrowserRunner(
    {
      runtime: {
        system: {
          runCommandWithTimeout: async () => ({ stdout: "", stderr: "boom", code: 1 }),
        },
      },
    },
    silentLogger,
  );
  const outcome = await failing.runPage("https://x", "async () => 1");
  assert.equal(outcome.status, "failed");
  assert.match(outcome.reason, /boom/);

  const controller = new AbortController();
  const aborted = createBrowserRunner(
    {
      runtime: {
        system: {
          runCommandWithTimeout: async () => ({ stdout: "", stderr: "", code: null, killIssuedByAbort: true }),
        },
      },
    },
    silentLogger,
  );
  const outcome2 = await aborted.runPage("https://x", "async () => 1", controller.signal);
  assert.equal(outcome2.status, "skipped");
  assert.match(outcome2.reason, /aborted/);
});

test("runPage reports unavailable when the runner or CLI is missing", async () => {
  const bare = createBrowserRunner({ runtime: {} }, silentLogger);
  assert.equal(bare.available(), false);
  const outcome = await bare.runPage("https://x", "async () => 1");
  assert.equal(outcome.status, "skipped");
});

test("runPage rejects a primitive CLI JSON envelope without throwing", async () => {
  // The runner's command surface is enough to exercise the response parser.
  const runner = createBrowserRunner({ runtime: { system: { runCommandWithTimeout: async () => ({ code: 0, stdout: "null" }) } } }, silentLogger);
  const outcome = await runner.runPage("https://example.com", "() => ({ ok: true })");
  assert.equal(outcome.status, "failed");
  assert.match(outcome.reason, /invalid JSON envelope/);
});
