export type RobotsPolicy = {
  allowed: (pathname: string) => boolean;
  crawlDelayMs: number;
  source: "fetched" | "unavailable";
};

type Rule = { path: string; allow: boolean };

const CACHE_TTL_MS = 6 * 60 * 60_000;
const cache = new Map<string, { at: number; policy: RobotsPolicy }>();

export function parseRobots(text: string): RobotsPolicy {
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
      if (sawRule) flush();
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

  const selected = groups.filter((group) => group.agents.includes("*") || group.agents.includes("cloudglide"));
  const rules = selected.flatMap((group) => group.rules);
  const crawlDelayMs = selected.reduce((max, group) => Math.max(max, group.crawlDelayMs), 0);
  return {
    source: "fetched",
    crawlDelayMs,
    allowed(pathname) {
      let best: Rule | undefined;
      for (const rule of rules) {
        if (!pathname.startsWith(rule.path) || (best && rule.path.length < best.path.length)) continue;
        best = rule;
      }
      return best?.allow !== false;
    },
  };
}

export async function fetchRobots(origin: string): Promise<RobotsPolicy> {
  const base = new URL(origin);
  const key = `${base.protocol}//${base.host}`;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.policy;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  timer.unref?.();
  try {
    const response = await fetch(`${key}/robots.txt`, {
      signal: controller.signal,
      headers: { "user-agent": "CloudGlide/0.1" },
    });
    // A missing robots file means no published restrictions. Other failures
    // fail closed so a transient policy lookup cannot cause blind crawling.
    const policy = response.status === 404
      ? parseRobots("")
      : response.ok
        ? parseRobots(await response.text())
        : unavailableRobots();
    cache.set(key, { at: Date.now(), policy });
    return policy;
  } catch {
    const policy = unavailableRobots();
    cache.set(key, { at: Date.now(), policy });
    return policy;
  } finally {
    clearTimeout(timer);
  }
}

function unavailableRobots(): RobotsPolicy {
  return { source: "unavailable", crawlDelayMs: 0, allowed: () => false };
}
