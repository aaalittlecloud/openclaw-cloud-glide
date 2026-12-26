/**
 * Page-context extraction functions, shipped as source strings to
 * `openclaw browser evaluate --fn`. They run inside the page and must be
 * self-contained, defensive, and cheap.
 *
 * 硬约束：只读文字（标题 / 简介 / tag / 评论 / 相关推荐标题），绝不读取或
 * 播放视频流。页面加载后先暂停所有 <video>，防止播放器缓冲任何媒体。
 */

export type ExtractedVideo = {
  ok: boolean;
  url?: string;
  id?: string;
  title?: string;
  up?: string;
  desc?: string;
  tags?: string[];
  play?: number;
  like?: number;
  commentCount?: number;
  comments?: string[];
  related?: { title: string; url: string }[];
};

/**
 * Bilibili video page: title, description, tags, uploader, counters from the
 * embedded initial state, comments already rendered, and the related list.
 * Never touches the video stream itself.
 */
export const VIDEO_EXTRACT_FN = `async () => {
  try { document.querySelectorAll("video").forEach((v) => { v.pause(); }); } catch {}
  try { document.querySelectorAll("video").forEach((v) => { v.autoplay = false; v.preload = "none"; }); } catch {}
  try { await new Promise((r) => setTimeout(r, 2500)); } catch {}

  const text = (el) => (el && el.textContent ? el.textContent.trim() : "");
  const uniq = (arr) => [...new Set(arr.filter(Boolean))];
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : undefined);

  const data = window.__INITIAL_STATE__ && window.__INITIAL_STATE__.videoData;
  const stat = (data && data.stat) || {};
  const bv = (data && data.bvid) || (location.pathname.match(/BV[0-9A-Za-z]{10}/) || [])[0] || "";

  const rawDesc = (data && data.desc) || text(document.querySelector(".basic-desc-info, .desc-info-text"));
  const desc = rawDesc === "-" ? "" : String(rawDesc || "").slice(0, 1000);

  let tags = uniq(((data && data.tagList) || []).map((t) => (t && (t.tag_name || t.name)) || t).filter((t) => typeof t === "string")).slice(0, 20);
  if (!tags.length) {
    tags = uniq([...document.querySelectorAll(".tag-panel .tag, .tag-area .tag, .tag-link")].map((el) => text(el))).slice(0, 20);
  }

  const comments = uniq([...document.querySelectorAll(
    ".reply-item .reply-content, .reply-item .root-reply",
  )].map((el) => text(el).slice(0, 300)).filter((t) => t.length > 0)).slice(0, 20);

  const seen = new Set();
  const related = [];
  for (const a of document.querySelectorAll("a[href*='BV']")) {
    const t = text(a);
    const m = (a.href || "").match(/BV[0-9A-Za-z]{10}/);
    if (!t || !m) continue;
    const url = "https://www.bilibili.com/video/" + m[0];
    if (url.includes(bv) || seen.has(url)) continue;
    seen.add(url);
    related.push({ title: t.slice(0, 120), url });
    if (related.length >= 60) break;
  }

  return {
    ok: true,
    url: location.href,
    id: bv,
    title: (document.title || "").replace(/[_-]哔哩哔哩.*$/, "").trim().slice(0, 120),
    up: ((data && data.owner && data.owner.name) || text(document.querySelector(".up-name, .username"))).trim().slice(0, 120),
    desc,
    tags,
    play: num(stat.view),
    like: num(stat.like),
    commentCount: num(stat.reply),
    comments,
    related,
  };
}`;

export type ExtractedHome = { ok: boolean; url: string; videos: { title: string; url: string }[] };

/**
 * Bilibili homepage: the recommendation feed. Scrolls a few viewports so the
 * infinite feed populates, then harvests video cards by their BV link. Text
 * only — never touches the video stream.
 */
export const HOME_EXTRACT_FN = `async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  try { document.querySelectorAll("video").forEach((v) => { v.pause(); }); } catch {}
  try {
    for (let i = 0; i < 5; i += 1) {
      window.scrollBy(0, window.innerHeight);
      await wait(700);
    }
    window.scrollTo(0, 0);
    await wait(500);
  } catch {}

  const text = (el) => (el && el.textContent ? el.textContent.trim() : "");
  const seen = new Set();
  const videos = [];
  for (const a of document.querySelectorAll("a[href*='BV']")) {
    const m = (a.href || "").match(/BV[0-9A-Za-z]{10}/);
    if (!m) continue;
    const url = "https://www.bilibili.com/video/" + m[0];
    if (seen.has(url)) continue;
    let title = (a.getAttribute("title") || "").trim();
    if (!title) {
      const tit = a.querySelector(".bili-video-card__info--tit, .bili-video-card__info--title");
      title = text(tit);
    }
    if (!title) title = text(a);
    title = title.replace(/[_-]哔哩哔哩.*$/, "").trim().slice(0, 80);
    if (!title) continue;
    seen.add(url);
    videos.push({ title, url });
    if (videos.length >= 60) break;
  }
  return { ok: true, url: location.href, videos };
}`;

export type ExtractedHeadlines = { ok: boolean; url: string; headlines: { title: string; url: string }[] };

/** News homepage: every anchor with visible text, for downstream filtering. */
export const NEWS_EXTRACT_FN = `async () => {
  try { document.querySelectorAll("video").forEach((v) => { v.pause(); }); } catch {}
  try { document.querySelectorAll("video").forEach((v) => { v.autoplay = false; v.preload = "none"; }); } catch {}
  try { await new Promise((r) => setTimeout(r, 1500)); } catch {}
  const anchors = [...document.querySelectorAll("a[href]")];
  const rows = [];
  const seen = new Set();
  for (const a of anchors) {
    const title = (a.textContent || "").trim();
    if (title.length < 4) continue;
    let href = a.href || "";
    if (!/^https?:\\/\\//.test(href)) continue;
    href = href.split("#")[0];
    if (seen.has(href)) continue;
    seen.add(href);
    rows.push({ title: title.slice(0, 120), url: href });
    if (rows.length >= 200) break;
  }
  return { ok: true, url: location.href, headlines: rows };
}`;

export type ExtractedArticle = { ok: boolean; url: string; summary: string };

/**
 * News article page: the first ~300 characters of the main body. Picks the
 * most likely content container, falling back to the whole page text. Text
 * only — never touches any media.
 */
export const ARTICLE_EXTRACT_FN = `async () => {
  try { document.querySelectorAll("video").forEach((v) => { v.pause(); }); } catch {}
  try { document.querySelectorAll("video").forEach((v) => { v.autoplay = false; v.preload = "none"; }); } catch {}
  try { await new Promise((r) => setTimeout(r, 1500)); } catch {}

  const pick = (...selectors) => {
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el && el.textContent && el.textContent.trim().length > 40) return el.textContent;
    }
    return "";
  };

  const body = pick(
    "article",
    ".article-content",
    ".article_body",
    ".article",
    "#article",
    ".content",
    "#content",
    "[class*='article']",
    "[class*='content']",
  ) || (document.body ? document.body.textContent : "");

  const summary = (body || "").slice(0, 100_000).replace(/\\s+/g, " ").trim().slice(0, 300);
  return { ok: true, url: location.href, summary };
}`;
