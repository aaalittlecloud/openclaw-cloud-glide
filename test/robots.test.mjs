import assert from "node:assert/strict";
import test from "node:test";

import { fetchRobots, parseRobots } from "../src/robots.ts";

test("parseRobots applies longest allow/disallow match and crawl delay", () => {
  const policy = parseRobots(`
User-agent: *
Disallow: /private
Allow: /private/public
Crawl-delay: 2
`);
  assert.equal(policy.allowed("/private"), false);
  assert.equal(policy.allowed("/private/public/item"), true);
  assert.equal(policy.allowed("/news"), true);
  assert.equal(policy.crawlDelayMs, 2000);
});

test("parseRobots ignores rules for unrelated user agents", () => {
  const policy = parseRobots(`
User-agent: OtherBot
Disallow: /

User-agent: *
Allow: /
`);
  assert.equal(policy.allowed("/"), true);
});

test("parseRobots prefers a dedicated CloudGlide group over the wildcard group", () => {
  const policy = parseRobots(`
User-agent: *
Disallow: /

User-agent: CloudGlide
Allow: /
`);
  assert.equal(policy.allowed("/private"), true);
});

test("parseRobots treats blank lines as group boundaries", () => {
  const policy = parseRobots(`
User-agent: *
Disallow: /private

User-agent: OtherBot
Disallow: /
`);
  assert.equal(policy.allowed("/public"), true);
  assert.equal(policy.allowed("/private"), false);
});

test("parseRobots supports wildcard and end-anchored paths", () => {
  const policy = parseRobots(`
User-agent: *
Disallow: /tmp/*.json$
`);
  assert.equal(policy.allowed("/tmp/a.json"), false);
  assert.equal(policy.allowed("/tmp/a.json/child"), true);
  assert.equal(policy.allowed("/tmp/a.txt"), true);
});

test("fetchRobots fails closed for an oversized robots file", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("x".repeat(1_000_001), { status: 200 });
  try {
    const policy = await fetchRobots("https://oversized-robots-fixture.example");
    assert.equal(policy.source, "unavailable");
    assert.equal(policy.allowed("/"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fetchRobots propagates caller cancellation instead of caching an aborted lookup", async () => {
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  const key = "https://aborted-robots-fixture.example";
  globalThis.fetch = async (_url, options) => {
    await new Promise((resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
    });
    throw new Error("unreachable");
  };
  try {
    const pending = fetchRobots(key, controller.signal);
    controller.abort(new Error("cancelled"));
    await assert.rejects(pending, /cancelled/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
