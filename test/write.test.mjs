import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";

import { itemsHash, selectNews, selectPick, writeMemory } from "../src/write.ts";
import { recordSuccessfulMemoryWrite } from "../src/memory-writer.ts";
import { resolveConfig } from "../src/config.ts";

const config = resolveConfig({ agentId: "main" });
const logger = { info: () => {}, warn: () => {} };
const items = [{ kind: "video", at: Date.now(), item: { id: "BV1GJ411x7h7", title: "甲" } }];

function mockApi({ run, wait }) {
  return { runtime: { llm: { complete: async () => ({ text: '{"pick":2}' }) }, subagent: { run, waitForRun: wait } } };
}

test("writeMemory clears only when the run is confirmed ok", async () => {
  const api = mockApi({
    run: async (params) => {
      assert.equal(params.deliver, false);
      assert.equal(params.promptMode, "minimal");
      assert.equal(params.disableTools, undefined);
      assert.deepEqual(params.toolsAlsoAllow, ["cloud_glide_write_memory"]);
      assert.match(params.extraSystemPrompt, /CloudGlide/);
      assert.ok(params.idempotencyKey.startsWith("cloud-glide-memory-"));
      recordSuccessfulMemoryWrite(params.idempotencyKey);
      return { runId: "r1" };
    },
    wait: async ({ runId }) => {
      assert.equal(runId, "r1");
      return { status: "ok" };
    },
  });
  const outcome = await writeMemory({ api, config, items, when: "2026-12-03 19:00", logger });
  assert.equal(outcome.status, "ok");
  assert.equal(outcome.runId, "r1");
});

test("writeMemory forwards the bound agent persona context", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "cloud-glide-write-context-"));
  try {
    await writeFile(path.join(workspace, "SOUL.md"), "偏好用简洁中文记录。", "utf8");
    let extraSystemPrompt = "";
    const api = {
      runtime: {
        config: { current: () => ({}) },
        agent: { resolveAgentWorkspaceDir: () => workspace },
        subagent: {
          run: async (params) => {
            extraSystemPrompt = params.extraSystemPrompt;
            recordSuccessfulMemoryWrite(params.idempotencyKey);
            return { runId: "r-context" };
          },
          waitForRun: async () => ({ status: "ok" }),
        },
      },
    };
    const outcome = await writeMemory({ api, config, items, when: "2026-12-04 19:00", logger });
    assert.equal(outcome.status, "ok");
    assert.match(extraSystemPrompt, /SOUL\.md/);
    assert.match(extraSystemPrompt, /偏好用简洁中文/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
test("writeMemory keeps material when the run completes without calling the writer", async () => {
  const api = mockApi({
    run: async () => ({ runId: "r-no-write" }),
    wait: async () => ({ status: "ok" }),
  });
  const outcome = await writeMemory({ api, config, items, when: "2026-12-02 19:00", logger });
  assert.equal(outcome.status, "failed");
  assert.match(outcome.reason, /without confirmed memory write/);
});

test("writeMemory keeps the material when the run reports an error", async () => {
  const api = mockApi({
    run: async () => ({ runId: "r2" }),
    wait: async () => ({ status: "error", stopReason: "model missing" }),
  });
  const outcome = await writeMemory({ api, config, items, when: "2026-12-02 19:00", logger });
  assert.equal(outcome.status, "failed");
  assert.match(outcome.reason, /model missing/);
});

test("writeMemory reports unconfirmed while the run is still pending", async () => {
  const api = mockApi({
    run: async () => ({ runId: "r3" }),
    wait: async () => ({ status: "pending" }),
  });
  const outcome = await writeMemory({ api, config, items, when: "2026-12-02 19:00", logger });
  assert.equal(outcome.status, "unconfirmed");
  assert.equal(outcome.runId, "r3");
});

test("writeMemory reports unconfirmed when waitForRun is unavailable", async () => {
  const api = mockApi({ run: async () => ({ runId: "r4" }), wait: undefined });
  const outcome = await writeMemory({ api, config, items, when: "2026-12-02 19:00", logger });
  assert.equal(outcome.status, "unconfirmed");
});

test("writeMemory fails cleanly when subagent.run throws", async () => {
  const api = mockApi({ run: async () => { throw new Error("session missing"); }, wait: undefined });
  const outcome = await writeMemory({ api, config, items, when: "2026-12-02 19:00", logger });
  assert.equal(outcome.status, "failed");
  assert.match(outcome.reason, /session missing/);
});

test("writeMemory rejects a subagent run without a run id", async () => {
  const api = mockApi({ run: async () => ({}), wait: async () => ({ status: "ok" }) });
  const outcome = await writeMemory({ api, config, items, when: "2026-12-02 19:00", logger });
  assert.equal(outcome.status, "failed");
  assert.match(outcome.reason, /invalid run id/);
});

test("writeMemory reports unavailable subagent API", async () => {
  const outcome = await writeMemory({ api: { runtime: {} }, config, items, when: "2026-12-02 19:00", logger });
  assert.equal(outcome.status, "failed");
  assert.match(outcome.reason, /subagent\.run unavailable/);
});

test("selectPick omits agentId and falls back on model failure", async () => {
  let seen;
  const api = {
    runtime: {
      llm: {
        complete: async (params) => {
          seen = params;
          throw new Error("Plugin LLM completion cannot override the target agent");
        },
      },
    },
  };
  const result = await selectPick(api, config, [{ id: "A", title: "甲" }, { id: "B", title: "乙" }]);
  assert.equal(result.index, 0);
  assert.equal(result.fallback, true);
  assert.equal("agentId" in (seen ?? {}), false, "agentId must not be passed to llm.complete");
});

test("selectPick prefers subagent.complete scoped to the bound agent", async () => {
  let usedSubagent = false;
  let usedLlm = false;
  const api = {
    runtime: {
      subagent: {
        complete: async (params) => {
          usedSubagent = true;
          assert.equal(params.agentId, "main");
          return { text: '{"pick": 2}' };
        },
      },
      llm: {
        complete: async () => {
          usedLlm = true;
          return { text: '{"pick": 1}' };
        },
      },
    },
  };
  const result = await selectPick(api, config, [{ id: "A", title: "甲" }, { id: "B", title: "乙" }]);
  assert.equal(result.index, 1, "picks the second candidate");
  assert.equal(result.fallback, false);
  assert.equal(usedSubagent, true, "subagent.complete wins");
  assert.equal(usedLlm, false, "llm.complete is not called when the preferred path works");
});

test("selectPick falls through to llm.complete when subagent.complete fails", async () => {
  const api = {
    runtime: {
      subagent: { complete: async () => { throw new Error("scope closed"); } },
      llm: { complete: async () => ({ text: '{"pick": 1}' }) },
    },
  };
  const result = await selectPick(api, config, [{ id: "A", title: "甲" }, { id: "B", title: "乙" }]);
  assert.equal(result.index, 0);
  assert.equal(result.fallback, false);
});

test("itemsHash is stable for identical material", () => {
  const a = [{ kind: "video", at: 1, item: { id: "BV1" } }];
  const b = [{ kind: "video", at: 2, item: { id: "BV1" } }];
  assert.equal(itemsHash(a), itemsHash(b), "hash ignores timestamps, so retries share a key");
});

test("selection parsers fail closed on non-string model output", async () => {
  const { parsePick, parsePicks } = await import("../src/prompts.ts");
  assert.equal(parsePick(undefined, 3), null);
  assert.equal(parsePicks(null, 3, 1), null);
});

test("selectNews falls back to the first keep candidates when the model fails", async () => {
  const api = { runtime: { llm: { complete: async () => { throw new Error("no model"); } } } };
  const result = await selectNews(
    api,
    config,
    [{ site: "people", title: "甲" }, { site: "xinhua", title: "乙" }, { site: "cnr", title: "丙" }],
    2,
  );
  assert.deepEqual(result.picks, [0, 1]);
  assert.equal(result.fallback, true);
});

test("selectNews parses the model's multi-select answer", async () => {
  const api = { runtime: { llm: { complete: async () => ({ text: '{"picks": [1, 3]}' }) } } };
  const result = await selectNews(
    api,
    config,
    [{ site: "people", title: "甲" }, { site: "xinhua", title: "乙" }, { site: "cnr", title: "丙" }],
    2,
  );
  assert.deepEqual(result.picks, [0, 2]);
  assert.equal(result.fallback, false);
});
