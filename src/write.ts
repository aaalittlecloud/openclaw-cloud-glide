/**
 * The two model steps: selection (tool-free completion) and memory writing
 * (a subagent run under the bound agent). Both degrade safely — a missing or
 * failing model service never crashes a tick, it only falls back or skips.
 */

import type { Config } from "./config.ts";
import { createHash } from "node:crypto";
import { sessionKeyFor } from "./config.ts";
import { loadAgentContext, withAgentContext } from "./agent-context.ts";
import { issueMemoryWriteToken, wasMemoryWriteSuccessful } from "./memory-writer.ts";
import { buildNewsSelectPrompt, buildSelectPrompt, buildWritePrompt, NEWS_SELECT_SYSTEM_PROMPT, parsePick, parsePicks, SELECT_SYSTEM_PROMPT } from "./prompts.ts";
import type { BufferItem } from "./state.ts";
import { logDebug, logError, type Logger } from "./types.ts";

export type SelectResult = { index: number; fallback: boolean; reason: string };

type LlmComplete = (params: {
  purpose?: string;
  systemPrompt?: string;
  messages: { role: "user"; content: string }[];
  maxTokens?: number;
  signal?: AbortSignal;
}) => Promise<{ text: string }>;

type SubagentRun = (params: {
  sessionKey: string;
  message: string;
  promptMode?: "minimal";
  deliver?: boolean;
  idempotencyKey?: string;
  /** Add exact tools registered by this plugin to the worker's tool surface. */
  toolsAlsoAllow?: string[];
  extraSystemPrompt?: string;
}) => Promise<{ runId: string }>;

type WaitForRun = (params: { runId: string; timeoutMs?: number }) => Promise<{
  status: "ok" | "timeout" | "error" | "pending";
  error?: string;
  stopReason?: string;
}>;

type SubagentComplete = (params: {
  agentId: string;
  message: string;
  extraSystemPrompt?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}) => Promise<{ text: string }>;

type Api = {
  runtime?: {
    llm?: { complete?: LlmComplete };
    subagent?: { run?: SubagentRun; waitForRun?: WaitForRun; complete?: SubagentComplete };
  };
};

/**
 * Ask the model to pick one candidate. Never throws for model failures:
 * unavailability, timeout, or an unparsable answer all fall back to the first
 * candidate so the round still runs with exactly one selection call.
 *
 * Prefers `subagent.complete` — the sanctioned background inference API that
 * is scoped to the bound agent (`llm.complete` rejects plugin background calls
 * with "Async work scope is closed").
 */
export async function selectPick(
  api: unknown,
  config: Config,
  candidates: { id: string; title: string; play?: number }[],
  signal?: AbortSignal,
): Promise<SelectResult> {
  if (!candidates.length) return { index: 0, fallback: true, reason: "no candidates" };
  if (candidates.length === 1) return { index: 0, fallback: true, reason: "single candidate" };
  const runtime = (api as Api).runtime;
  const prompt = buildSelectPrompt(candidates);
  const subagentComplete = runtime?.subagent?.complete;
  const llmComplete = runtime?.llm?.complete;
  if (typeof subagentComplete !== "function" && typeof llmComplete !== "function") {
    return { index: 0, fallback: true, reason: "no completion API available" };
  }
  const agentContext = await loadAgentContext(api as Parameters<typeof loadAgentContext>[0], config);
  signal?.throwIfAborted();
  const selectSystemPrompt = withAgentContext(SELECT_SYSTEM_PROMPT, agentContext);

  const attempts: (() => Promise<{ text: string }>)[] = [];
  if (typeof subagentComplete === "function") {
    attempts.push(() =>
      subagentComplete({
        agentId: config.agentId,
        message: prompt,
        extraSystemPrompt: selectSystemPrompt,
        timeoutMs: 60_000,
        signal,
      }),
    );
  }
  if (typeof llmComplete === "function") {
    attempts.push(() =>
      llmComplete({
        purpose: "cloud-glide.select",
        systemPrompt: selectSystemPrompt,
        messages: [{ role: "user", content: prompt }],
        maxTokens: 200,
        signal,
      }),
    );
  }
  let lastFailure = "unparsable pick response";
  for (const attempt of attempts) {
    try {
      signal?.throwIfAborted();
      const result = await attempt();
      const parsed = parsePick(result.text, candidates.length);
      if (parsed === null) {
        lastFailure = "unparsable pick response";
        continue;
      }
      return { index: parsed - 1, fallback: false, reason: "selected by model" };
    } catch (error) {
      if (signal?.aborted) throw error;
      // try the next completion path; the last failure becomes the reason
      lastFailure = error instanceof Error ? error.message : String(error);
    }
  }
  return { index: 0, fallback: true, reason: lastFailure };
}

export type NewsSelectResult = { picks: number[]; fallback: boolean; reason: string };

/**
 * Ask the model to pick up to `keep` interesting headlines from the pool.
 * Falls back to the first `keep` (in site order) when the host has no usable
 * model or the answer is unparsable, so the round always keeps collecting.
 */
export async function selectNews(
  api: unknown,
  config: Config,
  candidates: { site: string; title: string }[],
  keep: number,
  signal?: AbortSignal,
): Promise<NewsSelectResult> {
  const fallback = candidates.slice(0, keep).map((_, i) => i);
  if (!candidates.length) return { picks: [], fallback: true, reason: "no candidates" };
  if (keep <= 0) return { picks: [], fallback: true, reason: "nothing to keep" };
  if (keep >= candidates.length) return { picks: fallback, fallback: true, reason: "all candidates kept" };
  const runtime = (api as Api).runtime;
  const prompt = buildNewsSelectPrompt(candidates, keep);
  const subagentComplete = runtime?.subagent?.complete;
  const llmComplete = runtime?.llm?.complete;
  if (typeof subagentComplete !== "function" && typeof llmComplete !== "function") {
    return { picks: fallback, fallback: true, reason: "no completion API available" };
  }
  const agentContext = await loadAgentContext(api as Parameters<typeof loadAgentContext>[0], config);
  signal?.throwIfAborted();
  const newsSystemPrompt = withAgentContext(NEWS_SELECT_SYSTEM_PROMPT, agentContext);

  const attempts: (() => Promise<{ text: string }>)[] = [];
  if (typeof subagentComplete === "function") {
    attempts.push(() =>
      subagentComplete({
        agentId: config.agentId,
        message: prompt,
        extraSystemPrompt: newsSystemPrompt,
        timeoutMs: 60_000,
        signal,
      }),
    );
  }
  if (typeof llmComplete === "function") {
    attempts.push(() =>
      llmComplete({
        purpose: "cloud-glide.news-select",
        systemPrompt: newsSystemPrompt,
        messages: [{ role: "user", content: prompt }],
        maxTokens: 500,
        signal,
      }),
    );
  }
  let lastFailure = "unparsable pick response";
  for (const attempt of attempts) {
    try {
      signal?.throwIfAborted();
      const result = await attempt();
      const parsed = parsePicks(result.text, candidates.length, keep);
      if (parsed === null) {
        lastFailure = "unparsable pick response";
        continue;
      }
      return { picks: parsed.map((p) => p - 1), fallback: false, reason: "selected by model" };
    } catch (error) {
      if (signal?.aborted) throw error;
      lastFailure = error instanceof Error ? error.message : String(error);
    }
  }
  return { picks: fallback, fallback: true, reason: lastFailure };
}

function videoForPrompt(item: Record<string, unknown>): {
  title: string;
  url?: string;
  up?: string;
  tags?: string[];
  desc?: string;
  comments?: string[];
} {
  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const id = str(item.id);
  return {
    title: str(item.title) || id || "（无标题）",
    url: id ? `https://www.bilibili.com/video/${id}` : undefined,
    up: str(item.up) || undefined,
    tags: list(item.tags),
    desc: str(item.desc) || undefined,
    comments: list(item.comments),
  };
}

export type WriteOutcome =
  | { status: "ok"; runId: string; token: string }
  | { status: "failed"; reason: string }
  | { status: "unconfirmed"; runId: string; reason: string; token: string };

/** Stable collision-resistant content hash so retries share one idempotency key. */
export function itemsHash(items: BufferItem[]): string {
  const summary = items
    .map((i) => (i.kind === "video" ? `v${String(i.item.id ?? i.item.title ?? "")}` : `n${i.site}:${i.title}:${i.url}`))
    .sort()
    .join(",");
  return createHash("sha256").update(summary, "utf8").digest("hex").slice(0, 24);
}

/**
 * Hand the buffered material to the bound agent's subagent run. The subagent
 * runs tool-less and records the memory through this plugin's restricted
 * `cloud_glide_write_memory` tool.
 *
 * "ok" means the run actually finished (confirmed via waitForRun); the caller
 * may clear the buffer only then. "unconfirmed" means admitted but not yet
 * finished — the caller keeps the buffer and marks it claimed.
 *
 * `signal` aborts both the submission and the confirmation waits so a budget
 * timeout can never leave the tick hanging on a stalled subagent queue.
 */
export async function writeMemory(params: {
  api: unknown;
  config: Config;
  items: BufferItem[];
  when: string;
  logger: Logger;
  signal?: AbortSignal;
}): Promise<WriteOutcome> {
  const { api, config, items, when, logger, signal } = params;
  const subagent = (api as Api).runtime?.subagent;
  const run = subagent?.run;
  if (typeof run !== "function") return { status: "failed", reason: "subagent.run unavailable" };

  const videos = items
    .filter((i): i is Extract<BufferItem, { kind: "video" }> => i.kind === "video")
    .map((i) => ({ ...videoForPrompt(i.item), picked: i.picked === true, at: i.at }));
  const news = items
    .filter((i): i is Extract<BufferItem, { kind: "news" }> => i.kind === "news")
    .map((i) => ({ site: i.site, title: i.title, url: i.url, summary: i.summary, at: i.at }));

  const idempotencyKey = `cloud-glide-memory-${config.agentId}-${when.slice(0, 10)}-${itemsHash(items)}`;
  await issueMemoryWriteToken(idempotencyKey, { date: when.slice(0, 10), agentId: config.agentId }, api);
  const message = buildWritePrompt({ when, agentId: config.agentId, token: idempotencyKey, videos, news });
  const agentContext = await loadAgentContext(api as Parameters<typeof loadAgentContext>[0], config, logger);
  const writeSystemPrompt = withAgentContext(
    "你是 CloudGlide 的记忆整理 subagent。只整理素材并调用唯一允许的 memory 写入工具。",
    agentContext,
  );
  // The date is part of the key: identical material on a different day must
  // never collide with a previous day's admitted run.
  const race = async <T,>(promise: Promise<T>, ms: number, fallback: () => WriteOutcome): Promise<T | WriteOutcome> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abortListener: (() => void) | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          abortListener = () => reject(signal?.reason ?? new Error("aborted by run budget"));
          if (signal?.aborted) abortListener();
          else signal?.addEventListener("abort", abortListener, { once: true });
          timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
          (timer as { unref?: () => void })?.unref?.();
        }),
      ]);
    } catch (error) {
      if (error instanceof Error && (signal?.aborted || /aborted/.test(error.message))) return fallback();
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      if (abortListener) signal?.removeEventListener("abort", abortListener);
    }
  };

  let runId: string;
  try {
    const result = await race(run({ sessionKey: sessionKeyFor(config), message, promptMode: "minimal", deliver: false, idempotencyKey, toolsAlsoAllow: ["cloud_glide_write_memory"], extraSystemPrompt: writeSystemPrompt }), 30_000, () => ({
      status: "failed" as const,
      reason: "aborted by run budget",
    }));
    if (result && typeof result === "object" && "status" in result) return result as WriteOutcome;
    runId = (result as { runId: string }).runId;
    if (typeof runId !== "string" || !runId.trim()) {
      logError(logger, "cloud-glide: write submission returned no run id");
      return { status: "failed", reason: "subagent.run returned an invalid run id" };
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logError(logger, `cloud-glide: write submission failed — ${reason}`);
    return { status: "failed", reason };
  }

  const wait = subagent?.waitForRun;
  if (typeof wait !== "function") {
    logger.warn(`cloud-glide: waitForRun unavailable; run ${runId} left unconfirmed`);
    return { status: "unconfirmed", runId, reason: "waitForRun unavailable", token: idempotencyKey };
  }

  try {
    const outcome = await race(wait({ runId, timeoutMs: 60_000 }), 65_000, () => ({
      status: "unconfirmed" as const,
      runId,
      reason: "confirmation aborted by run budget",
      token: idempotencyKey,
    }));
    if (outcome && typeof outcome === "object" && "status" in outcome && "runId" in outcome) {
      const claimed = outcome as { status: string; runId: string; reason?: string };
      if (claimed.status === "ok" && !(await wasMemoryWriteSuccessful(idempotencyKey, api, config.agentId))) {
        return { status: "failed", reason: "subagent finished without confirmed memory write" };
      }
      if (claimed.status === "unconfirmed") {
        return { status: "unconfirmed", runId, reason: claimed.reason ?? "run still pending", token: idempotencyKey };
      }
      if (claimed.status === "ok") return { status: "ok", runId, token: idempotencyKey };
      return claimed.status === "failed"
        ? { status: "failed", reason: claimed.reason ?? "run reported failure" }
        : { status: "unconfirmed", runId, reason: claimed.reason ?? `run ${claimed.status}`, token: idempotencyKey };
    }
    const result = outcome as { status: string; stopReason?: string; error?: string };
    if (result.status === "ok") {
      if (!(await wasMemoryWriteSuccessful(idempotencyKey, api, config.agentId))) {
        logError(logger, `cloud-glide: write run ${runId} finished without a successful memory tool call`);
        return { status: "failed", reason: "subagent finished without confirmed memory write" };
      }
      logger.info(`cloud-glide: write run confirmed (runId=${runId})`);
      return { status: "ok", runId, token: idempotencyKey };
    }
    if (result.status === "error") {
      logger.warn(`cloud-glide: write run failed — ${result.stopReason ?? result.error ?? "unknown"}`);
      return { status: "failed", reason: result.stopReason ?? result.error ?? "run reported error" };
    }
    logDebug(logger, `cloud-glide: write run ${runId} still ${result.status}; keeping material claimed`);
    return { status: "unconfirmed", runId, reason: `run ${result.status}`, token: idempotencyKey };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.warn(`cloud-glide: write confirmation failed — ${reason}`);
    return { status: "unconfirmed", runId, reason, token: idempotencyKey };
  }
}
