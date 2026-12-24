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
