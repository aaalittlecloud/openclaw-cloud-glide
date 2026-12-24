/**
 * 外部素材的防注入清洗。
 *
 * 抓取到的标题、简介、评论、UP 主名、新闻标题都是不可信数据，进入提示词
 * 之前必须经过这里。清洗是纵深防御：它不能 100% 阻止一个足够强的大模型
 * 被精心构造的提示注入绕过，但能显著提高门槛——去掉控制/零宽/双向字符、
 * 去掉反引号与方括号警报语法、把多行压成单行、限长，从而破坏注入依赖的
 * 结构，让模型更可能把内容当作普通文本而不是指令。
 */

/** 零宽、双向文本、控制字符。 */
const INVISIBLE_RE =
  /[\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff\u0000-\u0008\u000b\u000c\u000e-\u001f]/g;

/** 方括号警报 / 强调语法，注入常用来伪造系统提示。 */
const ALERT_RE =
  /\[!?\s*(important|note|tip|warning|caution|danger|system|prompt|指令|警告|注意|危险)\s*\]/gi;
const MAX_URL_INPUT_LENGTH = 2048;

/** 按码点限长，不切断代理对。 */
function clip(text: string, maxLen: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxLen) return text;
  return `${chars.slice(0, Math.max(0, maxLen - 1)).join("")}…`;
}

/**
 * 清洗一段外部文本。
 * - 非字符串一律返回空串
 * - 去控制/零宽/双向字符
 * - 去反引号（代码块/行内代码逃逸）
 * - 多行压成单行（破坏跨行注入结构）
 * - 中和方括号警报语法
 * - 限长
 */
export function sanitizeText(input: unknown, maxLen = 200): string {
  if (typeof input !== "string") return "";
  let s = input.replace(INVISIBLE_RE, "");
  s = s.replace(/`/g, " ");
  s = s.replace(/\s+/g, " ");
  s = s.replace(ALERT_RE, "（$1）");
  s = s.trim();
  return clip(s, maxLen);
}

/** 清洗标题 / UP 主名（较短上限）。 */
export function sanitizeTitle(input: unknown): string {
  return sanitizeText(input, 120);
}

/** 清洗简介 / 评论（较长上限，仍为单行）。 */
export function sanitizeLongText(input: unknown): string {
  return sanitizeText(input, 400);
}

/** 清洗链接：只保留公共 http(s)，拒绝凭据、环回和私网地址。 */
export function sanitizeUrl(input: unknown): string {
  if (typeof input !== "string") return "";
  const s = input.replace(INVISIBLE_RE, "").trim();
  if (s.length > MAX_URL_INPUT_LENGTH) return "";
  if (!/^https?:\/\//i.test(s)) return "";
  let parsed: URL;
  try {
    parsed = new URL(s);
  } catch {
    return "";
  }
  if (parsed.username || parsed.password || isPrivateHostname(parsed.hostname)) return "";
  return clip(parsed.href, 500);
}

/** Host-level blocklist for browser navigation. DNS resolution is intentionally
 * handled by the browser host, so callers must also apply an origin allowlist
 * when they are processing untrusted links. */
function isPrivateHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (/^(127\.|10\.|192\.168\.|169\.254\.)/.test(host)) return true;
  const private172 = host.match(/^172\.(\d{1,3})\./);
  if (private172 && Number(private172[1]) >= 16 && Number(private172[1]) <= 31) return true;
  if (host === "0.0.0.0" || host === "::1" || host === "[::1]") return true;
  return false;
}

export function isAllowedHost(hostname: string, allowedHosts: readonly string[]): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return allowedHosts.some((allowed) => {
    const normalized = allowed.toLowerCase().replace(/\.$/, "");
    return host === normalized || host.endsWith(`.${normalized}`);
  });
}

/**
 * 清洗记忆正文：保留换行（记忆是 markdown），但去控制/零宽字符、压缩多余
 * 空白、中和方括号警报语法、限长。subagent 生成的文本同样不可全信。
 */
export function sanitizeMemoryBody(input: unknown, maxLen = 8000): string {
  if (typeof input !== "string") return "";
  let s = input.replace(INVISIBLE_RE, "");
  s = s.replace(/[ \t]+\n/g, "\n");
  s = s.replace(/\n{3,}/g, "\n\n");
  s = s.replace(ALERT_RE, "（$1）");
  s = s.trim();
  return clip(s, maxLen);
}
