import assert from "node:assert/strict";
import test from "node:test";

import { createMemoryWriterTool, isValidMemoryDate } from "../src/memory-writer.ts";

test("isValidMemoryDate accepts real YYYY-MM-DD dates", () => {
  assert.equal(isValidMemoryDate("2026-12-06"), true);
  assert.equal(isValidMemoryDate("2024-02-29"), true); // 闰年
});

test("isValidMemoryDate rejects malformed or impossible dates", () => {
  assert.equal(isValidMemoryDate("2026-13-01"), false);
  assert.equal(isValidMemoryDate("2026-02-30"), false);
  assert.equal(isValidMemoryDate("2026-2-6"), false);
  assert.equal(isValidMemoryDate("2026/12/06"), false);
  assert.equal(isValidMemoryDate("../../etc/passwd"), false);
  assert.equal(isValidMemoryDate(""), false);
  assert.equal(isValidMemoryDate(20261206), false);
  assert.equal(isValidMemoryDate(null), false);
});

test("cloud_glide_write_memory rejects future dates", async () => {
  const tool = createMemoryWriterTool({
    api: {},
    config: { agentId: "main" },
    logger: { info: () => {}, warn: () => {} },
  });
  const future = new Date();
  future.setDate(future.getDate() + 2);
  const pad = (n) => String(n).padStart(2, "0");
  const date = `${future.getFullYear()}-${pad(future.getMonth() + 1)}-${pad(future.getDate())}`;

  const result = await tool.execute("id", { date, content: "x", token: "cloud-glide-test-token" });
  assert.equal(result.details.reason, "future date");
});

test("cloud_glide_write_memory rejects an unissued token", async () => {
  const tool = createMemoryWriterTool({
    api: {},
    config: { agentId: "main" },
    logger: { info: () => {}, warn: () => {} },
  });
  const result = await tool.execute("id", { date: "2026-12-20", content: "x", token: "cloud-glide-forged" });
  assert.equal(result.details.reason, "invalid token");
});
