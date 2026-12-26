export type RobotsPolicy = {
  allowed: (pathname: string) => boolean;
  crawlDelayMs: number;
  source: "fetched" | "unavailable";
};

type Rule = { path: string; allow: boolean; matcher?: RegExp };

const CACHE_TTL_MS = 6 * 60 * 60_000;
const MAX_ROBOTS_BYTES = 1_000_000;
const MAX_ROBOTS_RULES = 10_000;
const cache = new Map<string, { at: number; policy: RobotsPolicy }>();

export function parseRobots(text: string): RobotsPolicy {
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > MAX_ROBOTS_BYTES) return unavailableRobots();
  const lines = text.split(/\r?\n/).map((line) => line.replace(/#.*/, "").trim());
  const groups: { agents: string[]; rules: Rule[]; crawlDelayMs: number }[] = [];
  let current: { agents: string[]; rules: Rule[]; crawlDelayMs: number } | null = null;
  let sawRule = false;

  const flush = () => {
    if (current && current.agents.length) groups.push(current);
    current = null;
    sawRule = false;
  };

  for (const line of lines) {
    if (!line) {
      if (current) flush();
      continue;
    }
    const match = line.match(/^([^:]+):\s*(.*)$/);
    if (!match) continue;
    const key = match[1].trim().toLowerCase();
    const value = match[2].trim();
    if (key === "user-agent") {
      if (sawRule) flush();
      current ??= { agents: [], rules: [], crawlDelayMs: 0 };
      current.agents.push(value.toLowerCase());
    } else if (current && key === "disallow") {
      sawRule = true;
      if (value) current.rules.push({ path: value, allow: false });
    } else if (current && key === "allow") {
      sawRule = true;
      if (value) current.rules.push({ path: value, allow: true });
    } else if (current && key === "crawl-delay") {
      sawRule = true;
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds >= 0) current.crawlDelayMs = Math.min(seconds * 1000, 24 * 3600_000);
    }
  }
  flush();

  // A specific user-agent group overrides the wildcard group. Combining both
  // groups would incorrectly apply broad restrictions to CloudGlide when the
  // site has published a dedicated policy for it.
  const specific = groups.filter((group) => group.agents.includes("cloudglide"));
  const selected = specific.length ? specific : groups.filter((group) => group.agents.includes("*"));
  const rawRules = selected.flatMap((group) => group.rules);
  if (rawRules.length > MAX_ROBOTS_RULES) return unavailableRobots();
  const rules = rawRules.map((rule) => ({ ...rule, matcher: compileRobotsPath(rule.path) }));
  const crawlDelayMs = selected.reduce((max, group) => Math.max(max, group.crawlDelayMs), 0);
  return {
    source: "fetched",
    crawlDelayMs,
    allowed(pathname) {
      let best: Rule | undefined;
      for (const rule of rules) {
        if (!(rule.matcher?.test(pathname) ?? false) || (best && rule.path.length < best.path.length)) continue;
        best = rule;
      }
      return best?.allow !== false;
    },
  };
}

function compileRobotsPath(rulePath: string): RegExp | undefined {
  const endAnchored = rulePath.endsWith("$");
  const pattern = endAnchored ? rulePath.slice(0, -1) : rulePath;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  try {
    return new RegExp(`^${escaped}${endAnchored ? "$" : ""}`);
  } catch {
    return undefined;
  }
}

export async function fetchRobots(origin: string, signal?: AbortSignal): Promise<RobotsPolicy> {
  if (signal?.aborted) throw signal.reason ?? new Error("aborted");
  const base = new URL(origin);
  const key = `${base.protocol}//${base.host}`;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.policy;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  timer.unref?.();
  try {
    const response = await fetch(`${key}/robots.txt`, {
      signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
      headers: { "user-agent": "CloudGlide/0.1" },
    });
    // A missing robots file means no published restrictions. Other failures
    // fail closed so a transient policy lookup cannot cause blind crawling.
    let policy: RobotsPolicy;
    if (response.status === 404) {
      policy = parseRobots("");
    } else if (response.ok) {
      const text = await readResponseText(response);
      policy = text === null ? unavailableRobots() : parseRobots(text);
    } else {
      policy = unavailableRobots();
    }
    cache.set(key, { at: Date.now(), policy });
    return policy;
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    const policy = unavailableRobots();
    cache.set(key, { at: Date.now(), policy });
    return policy;
  } finally {
    clearTimeout(timer);
  }
}

async function readResponseText(response: Response): Promise<string | null> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_ROBOTS_BYTES) {
    return null;
  }
  if (!response.body) {
    const text = await response.text();
    return text.length > MAX_ROBOTS_BYTES ? null : text;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let total = 0;
  try {
    while (total < MAX_ROBOTS_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = MAX_ROBOTS_BYTES - total;
      const chunk = value.byteLength > remaining ? value.slice(0, remaining) : value;
      total += chunk.byteLength;
      chunks.push(decoder.decode(chunk, { stream: true }));
      if (chunk.byteLength < value.byteLength || total >= MAX_ROBOTS_BYTES) return null;
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function unavailableRobots(): RobotsPolicy {
  return { source: "unavailable", crawlDelayMs: 0, allowed: () => false };
}
