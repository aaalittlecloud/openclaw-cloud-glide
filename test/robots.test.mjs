import assert from "node:assert/strict";
import test from "node:test";

import { parseRobots } from "../src/robots.ts";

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
