/**
 * 外部素材的防注入清洗。
 *
 * 抓取到的标题、简介、评论、UP 主名、新闻标题都是不可信数据，进入提示词
 * 之前必须经过这里。清洗是纵深防御：它不能 100% 阻止一个足够强的大模型
 * 被精心构造的提示注入绕过，但能显著提高门槛——去掉控制/零宽/双向字符、
 * 去掉反引号与方括号警报语法、把多行压成单行、限长，从而破坏注入依赖的
 * 结构，让模型更可能把内容当作普通文本而不是指令。
 */

import { isIP } from "node:net";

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
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  const version = isIP(host);
  if (version === 4) return isPrivateIPv4(host);
  if (version === 6) return isPrivateIPv6(host);
  return false;
}

function isPrivateIPv4(host: string): boolean {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && b >= 18 && b <= 19) ||
    a >= 224
  );
}

function isPrivateIPv6(host: string): boolean {
  const halves = host.split("::");
  if (halves.length > 2) return true;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const parse = (part: string): number | undefined => {
    if (!/^[0-9a-f]{1,4}$/i.test(part)) return undefined;
    return Number.parseInt(part, 16);
  };
  const leftValues = left.map(parse);
  const rightValues = right.map(parse);
  if (leftValues.some((value) => value === undefined) || rightValues.some((value) => value === undefined)) return true;
  const missing = 8 - leftValues.length - rightValues.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return true;
  const groups = [...leftValues, ...Array.from({ length: missing }, () => 0), ...rightValues] as number[];
  if (groups.length !== 8) return true;
  const first = groups[0];
  if (first === 0 || (first >= 0xfc00 && first <= 0xfdff) || (first >= 0xfe80 && first <= 0xfebf) || first >= 0xff00) return true;
  // IPv4-mapped IPv6 addresses inherit the IPv4 address's trust boundary.
  if (groups.slice(0, 5).every((value) => value === 0) && groups[5] === 0xffff) {
    const mapped = `${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`;
    return isPrivateIPv4(mapped);
  }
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
  s = s.replace(/`/g, " ");
  s = s.replace(/[ \t]+\n/g, "\n");
  s = s.replace(/\n{3,}/g, "\n\n");
  s = s.replace(ALERT_RE, "（$1）");
  s = s.trim();
  return clip(s, maxLen);
}
