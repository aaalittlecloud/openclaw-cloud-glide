import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { access, mkdir, mkdtemp, readFile, rm, utimes } from "node:fs/promises";

import { createMemoryWriterTool, isValidMemoryDate, issueMemoryWriteToken } from "../src/memory-writer.ts";
import { localDate } from "../src/state.ts";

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

test("cloud_glide_write_memory binds a token to its date and agent", async () => {
  const tool = createMemoryWriterTool({
    api: {},
    config: { agentId: "main" },
    logger: { info: () => {}, warn: () => {} },
  });
  const token = "cloud-glide-bound-token";
  issueMemoryWriteToken(token, { date: localDate(Date.now()), agentId: "main" });

  const wrongDate = await tool.execute("id", { date: "2000-01-01", content: "x", token });
  assert.equal(wrongDate.details.reason, "invalid token");

  const wrongAgentTool = createMemoryWriterTool({
    api: {},
    config: { agentId: "other" },
    logger: { info: () => {}, warn: () => {} },
  });
  const wrongAgent = await wrongAgentTool.execute("id", { date: localDate(Date.now()), content: "x", token });
  assert.equal(wrongAgent.details.reason, "invalid token");
});

test("cloud_glide_write_memory rejects oversized input before touching the workspace", async () => {
  const tool = createMemoryWriterTool({
    api: {},
    config: { agentId: "main" },
    logger: { info: () => {}, warn: () => {} },
  });
  const date = localDate(Date.now());
  const token = "cloud-glide-size-token";
  issueMemoryWriteToken(token, { date, agentId: "main" });
  const result = await tool.execute("id", { date, content: "x".repeat(64_001), token });
  assert.equal(result.details.reason, "content too large");
});

test("cloud_glide_write_memory writes inside the resolved agent workspace", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "cloud-glide-memory-"));
  try {
    const date = localDate(Date.now());
    const token = "cloud-glide-workspace-token";
    issueMemoryWriteToken(token, { date, agentId: "main" });
    const tool = createMemoryWriterTool({
      api: { runtime: { agent: { resolveAgentWorkspaceDir: () => workspace } } },
      config: { agentId: "main" },
      logger: { info: () => {}, warn: () => {} },
    });
    const result = await tool.execute("id", { date, content: "## 一条安全记忆", token });
    assert.equal(result.details.ok, true);
    const written = await readFile(path.join(workspace, "memory", `${date}.md`), "utf8");
    assert.match(written, /一条安全记忆/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("cloud_glide_write_memory serializes concurrent retries for one target file", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "cloud-glide-memory-lock-"));
  try {
    const date = localDate(Date.now());
    const token = "cloud-glide-concurrent-token";
    issueMemoryWriteToken(token, { date, agentId: "main" });
    const tool = createMemoryWriterTool({
      api: { runtime: { agent: { resolveAgentWorkspaceDir: () => workspace } } },
      config: { agentId: "main" },
      logger: { info: () => {}, warn: () => {} },
    });
    const [first, second] = await Promise.all([
      tool.execute("first", { date, content: "## 并发记忆", token }),
      tool.execute("second", { date, content: "## 并发记忆", token }),
    ]);
    const written = await readFile(path.join(workspace, "memory", `${date}.md`), "utf8");
    assert.equal((written.match(/cloud-glide-write:/g) ?? []).length, 1, "the idempotency marker is appended once");
    assert.equal(first.details.ok, true);
    assert.equal(second.details.ok, true);
    assert.equal([first.details.duplicate, second.details.duplicate].filter(Boolean).length, 1);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("cloud_glide_write_memory recovers an abandoned cross-process lock", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "cloud-glide-memory-stale-lock-"));
  try {
    const date = localDate(Date.now());
    const token = "cloud-glide-stale-lock-token";
    issueMemoryWriteToken(token, { date, agentId: "main" });
    const memoryDir = path.join(workspace, "memory");
    const lockDir = path.join(memoryDir, ".cloud-glide-write.lock");
    await mkdir(lockDir, { recursive: true });
    const old = new Date(Date.now() - 120_000);
    await utimes(lockDir, old, old);
    const tool = createMemoryWriterTool({
      api: { runtime: { agent: { resolveAgentWorkspaceDir: () => workspace } } },
      config: { agentId: "main" },
      logger: { info: () => {}, warn: () => {} },
    });
    const result = await tool.execute("id", { date, content: "## stale lock recovery", token });
    assert.equal(result.details.ok, true);
    await assert.rejects(access(lockDir), /ENOENT/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("cloud_glide_write_memory fails fast when another process holds a live lock", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "cloud-glide-memory-live-lock-"));
  try {
    const date = localDate(Date.now());
    const token = "cloud-glide-live-lock-token";
    issueMemoryWriteToken(token, { date, agentId: "main" });
    const memoryDir = path.join(workspace, "memory");
    const lockDir = path.join(memoryDir, ".cloud-glide-write.lock");
    await mkdir(lockDir, { recursive: true });
    const tool = createMemoryWriterTool({
      api: { runtime: { agent: { resolveAgentWorkspaceDir: () => workspace } } },
      config: { agentId: "main" },
      logger: { info: () => {}, warn: () => {} },
    });
    const result = await tool.execute("id", { date, content: "## live lock", token });
    assert.equal(result.details.reason, "memory write busy");
    await rm(lockDir, { recursive: true, force: true });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("cloud_glide_write_memory accepts a token issued by another process through keyed state", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "cloud-glide-memory-shared-token-"));
  try {
    const date = localDate(Date.now());
    const token = "cloud-glide-shared-token";
    const shared = new Map([
      [`issued:${token}`, { date, agentId: "main", issuedAt: Date.now() }],
    ]);
    const api = {
      runtime: {
        state: {
          openKeyedStoreV2: () => ({
            lookup: async (key) => shared.get(key),
            register: async (key, value) => { shared.set(key, value); },
          }),
        },
        agent: { resolveAgentWorkspaceDir: () => workspace },
      },
    };
    const tool = createMemoryWriterTool({ api, config: { agentId: "main" }, logger: { info: () => {}, warn: () => {} } });
    const result = await tool.execute("id", { date, content: "## shared token", token });
    assert.equal(result.details.ok, true);
    assert.ok(shared.has(`success:${token}`), "success is persisted for another process to observe");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
