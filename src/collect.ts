/**
 * Collection flows: the video chain and the news front pages. The hop selection
 * and ranking rules are pure and unit-tested; the orchestration wires the
 * browser runner and the model pick together.
 *
 * 抓取纪律（写死在代码里）：
 *   - 每次页面访问之间强制间隔 pageGapMs（默认 3 秒），单域名串行；
 *   - 每日页面总数硬上限 pagesPerDay（默认 30），用尽即停；
 *   - 只读文字：抽取函数只取文本节点，绝不读取/播放视频流。
 */

import type { BrowserRunner } from "./browser.ts";
import type { Config } from "./config.ts";
import { ARTICLE_EXTRACT_FN, HOME_EXTRACT_FN, NEWS_EXTRACT_FN, VIDEO_EXTRACT_FN, type ExtractedArticle, type ExtractedHeadlines, type ExtractedHome, type ExtractedVideo } from "./extract.ts";
import { pickHeadlines, rankCandidates } from "./filter.ts";
import { isAllowedHost, sanitizeUrl } from "./sanitize.ts";
import { fetchRobots, type RobotsPolicy } from "./robots.ts";
import type { SelectResult } from "./write.ts";
import type { BufferItem } from "./state.ts";
import { logDebug, type Logger } from "./types.ts";

export const NEWS_SITES = [
  { id: "people", url: "https://www.people.com.cn/", summarize: true, allowedHosts: ["people.com.cn"] },
  { id: "xinhua", url: "https://www.news.cn/", summarize: true, allowedHosts: ["news.cn", "xinhuanet.com"] },
  { id: "cnr", url: "https://www.cnr.cn/", summarize: true, allowedHosts: ["cnr.cn"] },
  { id: "qqnews", url: "https://news.qq.com/", summarize: false, allowedHosts: ["qq.com"] },
  { id: "toutiao", url: "https://www.toutiao.com/", summarize: false, allowedHosts: ["toutiao.com"] },
] as const;

export const HOME_URL = "https://www.bilibili.com/";

const BV_RE = /^BV[0-9A-Za-z]{10}$/;

/** Abort-aware delay between page visits. */
export async function pageGap(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) throw signal.reason ?? new Error("aborted during page gap");
  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted during page gap"));
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

export type RelatedRef = { id: string; title: string; url: string };

export function toRelatedRefs(items: { title?: string; url?: string }[] | undefined): RelatedRef[] {
  const out: RelatedRef[] = [];
  if (!Array.isArray(items)) return out;
  for (const raw of items) {
    if (!raw || typeof raw.url !== "string" || typeof raw.title !== "string") continue;
    if (!raw.title.trim()) continue;
    let parsed: URL;
    try {
      parsed = new URL(raw.url);
    } catch {
      continue;
    }
    const hostname = parsed.hostname.toLowerCase();
    if (parsed.protocol !== "https:" || (hostname !== "bilibili.com" && !hostname.endsWith(".bilibili.com"))) continue;
    const id = (raw.url.match(/BV[0-9A-Za-z]{10}/) || [])[0];
    if (!id || !BV_RE.test(id)) continue;
    // Keep the downstream browser target canonical. Query strings, fragments,
    // credentials and alternate paths are irrelevant to a related video.
    out.push({ id, title: raw.title, url: `https://www.bilibili.com/video/${id}` });
  }
  return out;
}

/** Next hop: first unseen related of the current page, then the homepage pool. */
export function nextHop(related: RelatedRef[], visited: ReadonlySet<string>, pool: RelatedRef[]): RelatedRef | null {
  for (const ref of related) {
    if (visited.has(ref.id)) continue;
    return ref;
  }
  for (const ref of pool) {
    if (visited.has(ref.id)) continue;
    return ref;
  }
  return null;
}

/** A usable video page: extraction succeeded and it is not Bilibili's error page. */
export function isUsableVideo(data: ExtractedVideo | undefined): data is ExtractedVideo {
  if (!data || data.ok !== true) return false;
  if (data.url !== undefined && !isTrustedPageUrl(data.url, ["bilibili.com"])) return false;
  if (typeof data.title !== "string" || !data.title) return false;
  if (/出错啦|视频不存在|页面不存在|啊叻|不见了/.test(data.title)) return false;
  return true;
}

function isTrustedPageUrl(value: unknown, allowedHosts: readonly string[]): value is string {
  if (typeof value !== "string") return false;
  const clean = sanitizeUrl(value);
  if (!clean) return false;
  try {
    const parsed = new URL(clean);
    return parsed.protocol === "https:" && isAllowedHost(parsed.hostname, allowedHosts);
  } catch {
    return false;
  }
}

export type VideoCollectOutcome =
  | {
      status: "ok";
      items: BufferItem[];
      pickedId: string;
      pickFallback: boolean;
      pickReason: string;
      pagesUsed: number;
    }
  | { status: "failed" | "skipped"; reason: string; pagesUsed: number; items?: BufferItem[] };

type SelectFn = (candidates: { id: string; title: string; play?: number }[]) => Promise<SelectResult>;

type VideoParams = {
  config: Config;
  runner: BrowserRunner;
  select: SelectFn;
  logger: Logger;
  pageGapMs: number;
  pagesBudget: number;
  signal?: AbortSignal;
};

type CollectionState = { budget: number; items: BufferItem[] };

/** One video round: homepage feed → tag-ranked candidates → model pick → chain. */
export async function collectVideos(params: VideoParams): Promise<VideoCollectOutcome> {
  // Abort-aware wrapper: when the run budget aborts mid-chain, whatever was
  // already collected is returned instead of being thrown away.
  const collection: CollectionState = { budget: params.pagesBudget, items: [] };
  try {
    return await collectVideosInner(params, collection);
  } catch (error) {
    if (params.signal?.aborted) {
      return {
        status: "failed",
        reason: "aborted by run budget",
        pagesUsed: params.pagesBudget - collection.budget,
        items: collection.items.length > 0 ? collection.items : undefined,
      };
    }
    // An unexpected error must never crash the tick or lose the page count.
    return {
      status: "failed",
      reason: error instanceof Error ? error.message : String(error),
      pagesUsed: params.pagesBudget - collection.budget,
      items: collection.items.length > 0 ? collection.items : undefined,
    };
  }
}

async function collectVideosInner(params: VideoParams, collection: CollectionState): Promise<VideoCollectOutcome> {
  const { config, runner, select, logger, pageGapMs, signal } = params;
  let hasVisitedPage = false;

  const loadPage = async <T,>(url: string, extractSource: string): Promise<{ status: "ok"; value: T } | { status: "skipped" | "failed"; reason: string }> => {
    if (collection.budget <= 0) return { status: "skipped", reason: "daily page budget exhausted" };
    if (hasVisitedPage) await pageGap(pageGapMs, signal);
    signal?.throwIfAborted();
    hasVisitedPage = true;
    collection.budget -= 1;
    return runner.runPage<T>(url, extractSource, signal);
  };

  const homePage = await loadPage<ExtractedHome>(HOME_URL, HOME_EXTRACT_FN);
  if (homePage.status !== "ok") {
    return {
      status: "failed",
      reason: `homepage failed: ${homePage.reason}`,
      pagesUsed: params.pagesBudget - collection.budget,
    };
  }

  const candidates = rankCandidates(
    toRelatedRefs(homePage.value.videos),
    config.tags,
    config.video.candidates,
  );
  if (!candidates.length) {
    return { status: "failed", reason: "homepage had no usable video cards", pagesUsed: params.pagesBudget - collection.budget };
  }

  signal?.throwIfAborted();
  const pick = await select(candidates);
  signal?.throwIfAborted();
  const picked = candidates[pick.index] ?? candidates[0];
  let pickedId = picked.id;

  const chainLength = Math.max(1, Math.min(10, config.video.chainLength));
  const visited = new Set<string>([pickedId]);
  const pool = candidates.filter((r) => r.id !== pickedId);
  let current: RelatedRef | null = { id: pickedId, title: picked.title, url: `https://www.bilibili.com/video/${pickedId}` };

  // The first pick must land: an error page or a failed load retries with the
  // next pool candidate (max 3 attempts) instead of failing the whole round.
  let pickedOk = false;
  for (let attempt = 0; attempt < 3 && !pickedOk; attempt += 1) {
    if (attempt > 0) {
      const retry = nextHop([], visited, pool);
      if (!retry) break;
      visited.add(retry.id);
      current = retry;
      logger.info(`cloud-glide: first pick failed, retrying with ${retry.id}`);
    }
    if (!current) break;
    const target = current;
    signal?.throwIfAborted();
    const page = await loadPage<ExtractedVideo>(target.url, VIDEO_EXTRACT_FN);
    if (page.status !== "ok" || !isUsableVideo(page.value)) {
      logger.warn(`cloud-glide: first pick ${target.id} unusable (${page.status === "ok" ? "error page" : page.reason})`);
      continue;
    }
    collection.items.push({ kind: "video", at: Date.now(), picked: true, item: page.value as unknown as Record<string, unknown> });
    pickedOk = true;
    pickedId = target.id;
    const hop = nextHop(toRelatedRefs(page.value.related), visited, pool);
    if (hop) {
      visited.add(hop.id);
      current = hop;
    } else {
      current = null; // chain has nowhere to go; stop without re-reading this page
    }
  }
  if (!pickedOk) {
    return { status: "failed", reason: "first pick failed after retries", pagesUsed: params.pagesBudget - collection.budget };
  }

  for (let step = 1; step < chainLength && current; step += 1) {
    signal?.throwIfAborted();
    const page = await loadPage<ExtractedVideo>(current.url, VIDEO_EXTRACT_FN);
    if (page.status !== "ok" || !isUsableVideo(page.value)) {
      logger.warn(`cloud-glide: chain hop ${step + 1} ${page.status === "ok" ? "unusable" : page.status} (${page.status === "ok" ? "error page" : page.reason}); stopping chain`);
      break;
    }
    collection.items.push({ kind: "video", at: Date.now(), item: page.value as unknown as Record<string, unknown> });
    const hop = nextHop(toRelatedRefs(page.value.related), visited, pool);
    if (!hop) {
      logDebug(logger, `cloud-glide: chain ended after ${step + 1} video(s)`);
      break;
    }
    visited.add(hop.id);
    current = hop;
  }

  const pagesUsed = params.pagesBudget - collection.budget;
  logger.info(`cloud-glide: collected ${collection.items.length} video(s) starting from ${pickedId} (${pagesUsed} page(s) used)`);
  return {
    status: "ok",
    items: collection.items,
    pickedId,
    pickFallback: pick.fallback,
    pickReason: pick.reason,
    pagesUsed,
  };
}

export type NewsCollectOutcome =
  | { status: "ok"; items: BufferItem[]; perSite: Record<string, number>; pagesUsed: number }
  | { status: "failed"; reason: string; pagesUsed: number; items?: BufferItem[] };

type NewsSelectFn = (
  candidates: { site: string; title: string }[],
  keep: number,
) => Promise<{ picks: number[]; fallback: boolean; reason: string }>;

type NewsParams = {
  config: Config;
  runner: BrowserRunner;
  select: NewsSelectFn;
  logger: Logger;
  pageGapMs: number;
  pagesBudget: number;
  signal?: AbortSignal;
  robots?: (origin: string, signal?: AbortSignal) => Promise<RobotsPolicy>;
};

/** News flow: front-page headlines → model pick → article summaries. */
export async function collectNews(params: NewsParams): Promise<NewsCollectOutcome> {
  const collection: CollectionState = { budget: params.pagesBudget, items: [] };
  try {
    return await collectNewsInner(params, collection);
  } catch (error) {
    if (params.signal?.aborted) {
      return {
        status: "failed",
        reason: "aborted by run budget",
        pagesUsed: params.pagesBudget - collection.budget,
        items: collection.items.length > 0 ? collection.items : undefined,
      };
    }
    // An unexpected error must never crash the tick or lose the page count.
    return {
      status: "failed",
      reason: error instanceof Error ? error.message : String(error),
      pagesUsed: params.pagesBudget - collection.budget,
      items: collection.items.length > 0 ? collection.items : undefined,
    };
  }
}

async function collectNewsInner(params: NewsParams, collection: CollectionState): Promise<NewsCollectOutcome> {
  const { config, runner, select, logger, pageGapMs, signal } = params;
  const perSite: Record<string, number> = {};
  let consecutiveFailures = 0;
  const robots = params.robots ?? fetchRobots;
  const lastVisitByHost = new Map<string, number>();

  // 1. Harvest every enabled front page's headlines into one flat pool.
  const sites = NEWS_SITES.filter((s) => config.news.sites[s.id] !== false);
  if (!sites.length) {
    logger.warn("cloud-glide: all news sites are disabled; skipping the news round");
    return { status: "failed", reason: "all news sites disabled", pagesUsed: 0 };
  }
  if (sites.length < NEWS_SITES.length) {
    logger.info(`cloud-glide: ${NEWS_SITES.length - sites.length} news site(s) disabled by config`);
  }
  const pool: { site: string; title: string; url: string }[] = [];
  for (const site of sites) {
    signal?.throwIfAborted();
    if (collection.budget <= 0) {
      logger.info("cloud-glide: news round stopped — daily page budget exhausted");
      break;
    }
    const policy = await robots(site.url, signal);
    signal?.throwIfAborted();
    const origin = new URL(site.url);
    if (!policy.allowed(origin.pathname) || policy.source === "unavailable") {
      logger.info(`cloud-glide: robots policy blocked ${site.id}; skipping site`);
      perSite[site.id] = 0;
      consecutiveFailures += 1;
      if (consecutiveFailures >= 2) break;
      continue;
    }
    const previous = lastVisitByHost.get(origin.host);
    if (previous) {
      const spacingMs = Math.max(pageGapMs, policy.crawlDelayMs);
      await pageGap(Math.max(0, previous + spacingMs - Date.now()), signal);
    }
    lastVisitByHost.set(origin.host, Date.now());
    collection.budget -= 1;
    const page = await runner.runPage<ExtractedHeadlines>(site.url, NEWS_EXTRACT_FN, signal);
    if (page.status !== "ok") {
      consecutiveFailures += 1;
      logger.warn(`cloud-glide: news ${site.id} failed — ${page.reason}`);
      perSite[site.id] = 0;
      if (consecutiveFailures >= 2) {
        logger.warn("cloud-glide: browser looks unavailable; stopping the news round early");
        break;
      }
      continue;
    }
    if (!isTrustedPageUrl(page.value.url, site.allowedHosts)) {
      consecutiveFailures += 1;
      logger.warn(`cloud-glide: news ${site.id} redirected outside its origin; skipping site`);
      perSite[site.id] = 0;
      if (consecutiveFailures >= 2) break;
      continue;
    }
    consecutiveFailures = 0;
    const rawHeadlines = Array.isArray(page.value.headlines) ? page.value.headlines : [];
    const headlines = pickHeadlines(
      rawHeadlines.map((h) => ({ text: h?.title, href: h?.url })),
      { limit: config.news.perSite },
    ).filter((headline) => {
      const clean = sanitizeUrl(headline.url);
      let host = "";
      try {
        host = new URL(clean).hostname;
      } catch {
        return false;
      }
      const allowed = isAllowedHost(host, site.allowedHosts);
      if (!allowed) logger.warn(`cloud-glide: rejected ${site.id} headline outside its origin: ${host}`);
      return allowed;
    });
    perSite[site.id] = headlines.length;
    for (const headline of headlines) pool.push({ site: site.id, title: headline.title, url: headline.url });
  }

  if (!pool.length) {
    return { status: "failed", reason: "all news sites failed", pagesUsed: params.pagesBudget - collection.budget };
  }

  // 2. Let the model pick up to `keep` interesting headlines.
  signal?.throwIfAborted();
  const selection = await select(pool.map((h) => ({ site: h.site, title: h.title })), config.news.keep);
  signal?.throwIfAborted();
  const chosen: { site: string; title: string; url: string }[] = [];
  const chosenUrls = new Set<string>();
  for (const i of selection.picks) {
    const h = pool[i];
    if (!h) continue;
    const clean = sanitizeUrl(h.url);
    if (!clean || chosenUrls.has(clean)) continue;
    chosenUrls.add(clean);
    chosen.push({ ...h, url: clean });
  }

  // 3. Fetch a summary for reliable sources; fall back to title-only otherwise.
  for (const item of chosen) {
    if (collection.budget <= 0) {
      logger.info("cloud-glide: news summary stopped — daily page budget exhausted");
      break;
    }
    // Defense in depth: only ever navigate to (and store) a clean http(s) URL,
    // so a hostile or malformed headline link can never steer the browser.
    const url = sanitizeUrl(item.url);
    if (!url) {
      logger.warn(`cloud-glide: skipped news item with an invalid URL from ${item.site}`);
      continue;
    }
    const site = NEWS_SITES.find((s) => s.id === item.site);
    const summarize = site?.summarize === true;
    if (!summarize || !url) {
      collection.items.push({ kind: "news", at: Date.now(), site: item.site, title: item.title, url });
      continue;
    }
    const articleOrigin = new URL(url);
    const policy = await robots(articleOrigin.origin, signal);
    signal?.throwIfAborted();
    if (!policy.allowed(articleOrigin.pathname) || policy.source === "unavailable") {
      logger.info(`cloud-glide: robots policy blocked ${item.site} article; keeping title only`);
      collection.items.push({ kind: "news", at: Date.now(), site: item.site, title: item.title, url });
      continue;
    }
    const previous = lastVisitByHost.get(articleOrigin.host);
    if (previous) {
      const spacingMs = Math.max(pageGapMs, policy.crawlDelayMs);
      await pageGap(Math.max(0, previous + spacingMs - Date.now()), signal);
    }
    lastVisitByHost.set(articleOrigin.host, Date.now());
    signal?.throwIfAborted();
    collection.budget -= 1;
    const article = await runner.runPage<ExtractedArticle>(url, ARTICLE_EXTRACT_FN, signal);
    const articleTrusted = article.status === "ok" && isTrustedPageUrl(article.value.url, site.allowedHosts);
    if (article.status === "ok" && !articleTrusted) {
      logger.warn(`cloud-glide: news ${item.site} article redirected outside its origin; keeping title only`);
    }
    const summary = articleTrusted && typeof article.value.summary === "string" ? article.value.summary : "";
    collection.items.push(
      summary
        ? { kind: "news", at: Date.now(), site: item.site, title: item.title, url, summary }
        : { kind: "news", at: Date.now(), site: item.site, title: item.title, url },
    );
  }

  const pagesUsed = params.pagesBudget - collection.budget;
  logger.info(
    `cloud-glide: kept ${collection.items.length} news item(s) (fallback=${selection.fallback}: ${selection.reason}) (${pagesUsed} page(s) used)`,
  );
  return {
    status: "ok",
    items: collection.items,
    perSite,
    pagesUsed,
  };
}
