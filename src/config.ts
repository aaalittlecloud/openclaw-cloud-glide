/**
 * Config defaults and validation. The manifest schema tells the settings UI what
 * to show; this module decides what the code actually uses at runtime.
 */

import { AGENT_ID_RE, isValidAgentId } from "./agents.ts";

export type Schedule = { enabled: boolean; times: string[] };

export type Config = {
  agentId: string;
  accountId: string;
  runMaxMs: number;
  limits: { pageGapMs: number; pagesPerDay: number };
  video: Schedule & { chainLength: number; candidates: number };
  news: Schedule & { perSite: number; keep: number; sites: Record<string, boolean> };
  tags: string[];
};

export const DEFAULTS: Config = {
  agentId: "main",
  accountId: "",
  runMaxMs: 480_000,
  limits: { pageGapMs: 3_000, pagesPerDay: 30 },
  video: { enabled: true, times: ["03:00", "15:00"], chainLength: 5, candidates: 40 },
  news: { enabled: true, times: ["08:00"], perSite: 40, keep: 10, sites: {} },
  tags: [],
};

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function asString(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function asInteger(value: unknown, fallback: number, min: number, max: number): number {
  // Only real numbers and non-empty numeric strings are usable; an empty
  // string, null, boolean, array or object is "missing", not zero.
  let n: number;
  if (typeof value === "number") {
    n = value;
  } else if (typeof value === "string" && value.trim() !== "") {
    n = Number(value);
  } else {
    n = NaN;
  }
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/** Keep only valid HH:MM values, sorted, de-duplicated; fall back when empty. */
export function normalizeTimes(value: unknown, fallback: readonly string[]): string[] {
  const list = Array.isArray(value) ? value : [];
  const valid = list
    .filter((t): t is string => typeof t === "string" && TIME_RE.test(t.trim()))
    .map((t) => t.trim());
  const unique = [...new Set(valid)].sort();
  return unique.length ? unique : [...fallback];
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((v): v is string => typeof v === "string").map((v) => v.trim().slice(0, 120)).filter(Boolean))].slice(0, 100);
}

/** Per-site news toggles: keep only boolean values; a missing key means enabled. */
function asBoolMap(value: unknown): Record<string, boolean> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, boolean> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "boolean") out[key] = v;
  }
  return out;
}

/** Merge raw plugin config over defaults, dropping anything unusable. */
export function resolveConfig(raw: unknown): Config {
  const input = (raw ?? {}) as Record<string, unknown>;
  const video = (input.video ?? {}) as Record<string, unknown>;
  const news = (input.news ?? {}) as Record<string, unknown>;
  const limits = (input.limits ?? {}) as Record<string, unknown>;

  const agentId = asString(input.agentId, DEFAULTS.agentId).trim().toLowerCase();

  return {
    // Never let an unusable id through: an invalid agentId would make every
    // write tick throw in sessionKeyFor(), silently losing all memory writes.
    agentId: isValidAgentId(agentId) ? agentId : DEFAULTS.agentId,
    accountId: typeof input.accountId === "string" ? input.accountId.trim() : DEFAULTS.accountId,
    runMaxMs: asInteger(input.runMaxMs, DEFAULTS.runMaxMs, 30_000, 600_000),
    limits: {
      pageGapMs: asInteger(limits.pageGapMs, DEFAULTS.limits.pageGapMs, 1_000, 30_000),
      pagesPerDay: asInteger(limits.pagesPerDay, DEFAULTS.limits.pagesPerDay, 5, 100),
    },
    video: {
      enabled: asBoolean(video.enabled, DEFAULTS.video.enabled),
      times: normalizeTimes(video.times, DEFAULTS.video.times),
      chainLength: asInteger(video.chainLength, DEFAULTS.video.chainLength, 1, 10),
      candidates: asInteger(video.candidates, DEFAULTS.video.candidates, 5, 100),
    },
    news: {
      enabled: asBoolean(news.enabled, DEFAULTS.news.enabled),
      times: normalizeTimes(news.times, DEFAULTS.news.times),
      perSite: asInteger(news.perSite, DEFAULTS.news.perSite, 5, 100),
      keep: asInteger(news.keep, DEFAULTS.news.keep, 1, 40),
      sites: asBoolMap(news.sites),
    },
    tags: asStringList(input.tags),
  };
}

/**
 * The agent binding is expressed through the session key that subagent runs use:
 * `agent:<agentId>:subagent:<name>`. An empty agentId means the default agent;
 * anything else must be a valid agent id (the same shape the host roster uses).
 */
export function sessionKeyFor(config: Pick<Config, "agentId">): string {
  const agentId = (config.agentId ?? "").trim();
  if (!agentId) return `agent:${DEFAULTS.agentId}:subagent:cloud-glide`;
  if (!isValidAgentId(agentId)) {
    throw new Error(`cloud-glide: invalid agentId ${JSON.stringify(config.agentId)} (expected ${String(AGENT_ID_RE)})`);
  }
  return `agent:${agentId}:subagent:cloud-glide`;
}
