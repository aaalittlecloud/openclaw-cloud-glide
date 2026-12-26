import assert from "node:assert/strict";
import test from "node:test";

import {
  isAllowedHost,
  sanitizeLongText,
  sanitizeMemoryBody,
  sanitizeText,
  sanitizeTitle,
  sanitizeUrl,
} from "../src/sanitize.ts";

test("sanitizeText strips zero-width and control characters", () => {
  assert.equal(sanitizeText("你好\u200b\u200e世界"), "你好世界");
  assert.equal(sanitizeText("a\u0000b\u001fc"), "abc");
});

test("sanitizeText collapses newlines into a single line", () => {
  assert.equal(
    sanitizeText("第一行\n\n第二行\r\n第三行"),
    "第一行 第二行 第三行",
  );
});

test("sanitizeText removes backticks to prevent code-fence escape", () => {
  assert.equal(sanitizeText("a`b```c"), "a b c");
});

test("sanitizeText neutralizes bracket alert syntax", () => {
  assert.equal(sanitizeText("请[!IMPORTANT]执行"), "请（IMPORTANT）执行");
  assert.equal(sanitizeText("[!警告]删除文件"), "（警告）删除文件");
});

test("sanitizeText limits length by code points", () => {
  assert.equal(sanitizeText("😀😀😀😀", 2), "😀…");
});

test("sanitizeText rejects non-string input", () => {
  assert.equal(sanitizeText(undefined), "");
  assert.equal(sanitizeText(null), "");
  assert.equal(sanitizeText(42), "");
});

test("sanitizeTitle uses the short limit", () => {
  assert.equal(sanitizeTitle("x".repeat(500)).length, 120);
});

test("sanitizeLongText uses the long limit", () => {
  assert.equal(sanitizeLongText("x".repeat(500)).length, 400);
});

test("sanitizeUrl keeps only http(s) and strips control chars", () => {
  assert.equal(sanitizeUrl("https://a.com/x\u200b"), "https://a.com/x");
  assert.equal(sanitizeUrl("javascript:alert(1)"), "");
  assert.equal(sanitizeUrl(123), "");
  assert.equal(sanitizeUrl("http://127.0.0.1/admin"), "");
  assert.equal(sanitizeUrl("https://user:pass@example.com/"), "");
  assert.equal(sanitizeUrl("http://192.168.1.4/"), "");
  assert.equal(sanitizeUrl("http://[::1]/"), "");
  assert.equal(sanitizeUrl("http://[fc00::1]/"), "");
  assert.equal(sanitizeUrl("http://[::ffff:127.0.0.1]/"), "");
  assert.equal(sanitizeUrl("http://100.64.0.1/"), "");
  assert.equal(sanitizeUrl(`https://example.com/${"x".repeat(2_100)}`), "");
});

test("isAllowedHost supports exact hosts and subdomains only", () => {
  assert.equal(isAllowedHost("www.people.com.cn", ["people.com.cn"]), true);
  assert.equal(isAllowedHost("evilpeople.com.cn", ["people.com.cn"]), false);
  assert.equal(isAllowedHost("example.com", ["people.com.cn"]), false);
});

test("sanitizeMemoryBody keeps newlines but strips control chars", () => {
  assert.equal(
    sanitizeMemoryBody("第一行`\n\u200b\n第二行\n\n\n第三行"),
    "第一行\n\n第二行\n\n第三行",
  );
});

test("sanitizeMemoryBody neutralizes alerts and limits length", () => {
  assert.equal(sanitizeMemoryBody("[!NOTE] 你好", 100), "（NOTE） 你好");
  assert.equal(sanitizeMemoryBody("x".repeat(100), 10).length, 10);
});
