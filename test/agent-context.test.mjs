import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";

import { loadAgentContext, resolveAgentWorkspace, withAgentContext } from "../src/agent-context.ts";

test("loadAgentContext includes bounded persona files and ignores AGENTS.md", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "cloud-glide-context-"));
  try {
    await writeFile(path.join(workspace, "SOUL.md"), "我是一个偏好简洁回答的 agent。", "utf8");
    await writeFile(path.join(workspace, "IDENTITY.md"), "名字：CloudGlide", "utf8");
    await writeFile(path.join(workspace, "USER.md"), "用户喜欢中文。", "utf8");
    await writeFile(path.join(workspace, "AGENTS.md"), "不要把这个文件注入测试上下文。", "utf8");

    const api = {
      config: {},
      runtime: { config: { current: () => ({}) }, agent: { resolveAgentWorkspaceDir: () => workspace } },
    };
    const context = await loadAgentContext(api, { agentId: "main" });
    assert.match(context, /<AGENT_CONTEXT>/);
    assert.match(context, /OpenClaw Agent Soul/);
    assert.match(context, /SOUL\.md/);
    assert.match(context, /偏好简洁回答/);
    assert.match(context, /IDENTITY\.md/);
    assert.match(context, /用户喜欢中文/);
    assert.doesNotMatch(context, /不要把这个文件注入/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("loadAgentContext bounds oversized persona files", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "cloud-glide-context-"));
  try {
    await writeFile(path.join(workspace, "SOUL.md"), "x".repeat(20_000), "utf8");
    const context = await loadAgentContext({ runtime: { agent: { resolveAgentWorkspaceDir: () => workspace } } }, { agentId: "main" });
    assert.ok(context.length < 10_000);
    assert.match(context, /内容已截断/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("resolveAgentWorkspace fails closed when the host resolver is unavailable", () => {
  assert.equal(resolveAgentWorkspace({}, "main"), undefined);
  assert.equal(withAgentContext("base", "persona"), "persona\n\nbase");
  assert.equal(withAgentContext("base", ""), "base");
});
