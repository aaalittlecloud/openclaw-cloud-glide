/**
 * Browser layer: drives OpenClaw's managed browser through the official CLI
 * (`openclaw browser navigate/evaluate`), spawned with the host's command
 * runner. The official CLI is a paired local device, so its `browser.request`
 * gateway calls are authorized — third-party plugins cannot call that gateway
 * method directly.
 *
 * The CLI entry is resolved from the installed openclaw package (peer-linked
 * into the plugin), never guessed from process.argv.
 */

import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";

export type SpawnResultLike = {
  stdout?: string;
  stderr?: string;
  code?: number | null;
  killed?: boolean;
  killIssuedByAbort?: boolean;
  termination?: string;
};
export type RunCommand = (
  argv: string[],
  options?: { timeoutMs?: number; signal?: AbortSignal },
) => Promise<SpawnResultLike>;

export type PageOutcome<T = unknown> =
  | { status: "ok"; value: T }
  | { status: "skipped"; reason: string }
  | { status: "failed"; reason: string };

import { logDebug, type Logger } from "./types.ts";

/** Resolve the openclaw CLI entry from the peer-linked package. */
export function resolveCliEntry(resolver: (spec: string) => string = (spec: string) => createRequire(import.meta.url).resolve(spec)): string | null {
  try {
    // The package.json subpath is not exported, so resolve a known exported
    // module and climb to the package root from there.
    const anchor = resolver("openclaw/plugin-sdk/plugin-entry");
    let dir = path.dirname(anchor);
    while (dir !== path.dirname(dir)) {
      try {
        const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as {
          name?: string;
          bin?: string | Record<string, string>;
        };
        if (pkg.name === "openclaw") {
          const bin = typeof pkg.bin === "string" ? pkg.bin : (pkg.bin?.openclaw ?? pkg.bin?.OpenClaw);
          return bin ? path.resolve(dir, bin) : null;
        }
      } catch {
        // keep climbing
      }
      dir = path.dirname(dir);
    }
    return null;
  } catch {
    return null;
  }
}

export function buildNavigateArgs(url: string): string[] {
  return ["browser", "navigate", url, "--json"];
}

export function buildEvaluateArgs(extractSource: string): string[] {
  return ["browser", "evaluate", "--fn", extractSource, "--json"];
}

/** Parse a single CLI JSON response; tolerate whitespace around it. */
export function parseCliJson<T>(stdout: string): { ok: true; payload: T } | { ok: false; reason: string } {
  if (typeof stdout !== "string") return { ok: false, reason: "invalid CLI output" };
  if (stdout.length > 2_000_000) return { ok: false, reason: "CLI output too large" };
  const trimmed = stdout.trim();
  if (!trimmed) return { ok: false, reason: "empty CLI output" };
  try {
    return { ok: true, payload: JSON.parse(trimmed) as T };
  } catch {
    return { ok: false, reason: `unparsable CLI output: ${trimmed.slice(0, 120)}` };
  }
}

/** Pull the evaluate value out of `{ result: ... }` (verified response shape). */
export function evaluateValue(payload: unknown): unknown {
  if (payload === null || typeof payload !== "object") return payload;
  const record = payload as Record<string, unknown>;
  if ("result" in record) return record.result;
  if ("value" in record) return record.value;
  return record;
}

export type BrowserRunner = {
  runPage<T>(url: string, extractSource: string, signal?: AbortSignal): Promise<PageOutcome<T>>;
  available(): boolean;
};

/**
 * Runner backed by the host's `runCommandWithTimeout(argv, options)`, using the
 * resolved openclaw CLI. Reports "unavailable" instead of throwing when either
 * the runner or the CLI is missing.
 */
export function createBrowserRunner(api: unknown, logger: Logger): BrowserRunner {
  const runtime = (api as { runtime?: { system?: { runCommandWithTimeout?: RunCommand } } }).runtime;
  const run = runtime?.system?.runCommandWithTimeout;
  const cliEntry = resolveCliEntry();

  async function call(args: string[], signal?: AbortSignal): Promise<PageOutcome> {
    if (signal?.aborted) return { status: "skipped", reason: "aborted by run budget" };
    if (typeof run !== "function") return { status: "skipped", reason: "host does not expose runCommandWithTimeout" };
    if (!cliEntry) return { status: "skipped", reason: "openclaw CLI entry could not be resolved" };

    let result: SpawnResultLike;
    try {
      result = await run([process.execPath, cliEntry, ...args], { timeoutMs: 45_000, signal });
    } catch (error) {
      if (signal?.aborted) return { status: "skipped", reason: "aborted by run budget" };
      return { status: "failed", reason: error instanceof Error ? error.message : String(error) };
    }

    if (signal?.aborted || result?.killIssuedByAbort === true) {
      return { status: "skipped", reason: "aborted by run budget" };
    }
    if (result?.termination === "timeout") {
      return { status: "failed", reason: "CLI call timed out" };
    }
    if (result?.code !== 0) {
      const detail = String(result?.stderr ?? "").trim().slice(0, 300);
      return { status: "failed", reason: detail || `exit code ${String(result?.code)}` };
    }

    const parsed = parseCliJson<{ ok?: boolean }>(result?.stdout ?? "");
    if (!parsed.ok) return { status: "failed", reason: parsed.reason };
    if (!parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
      return { status: "failed", reason: "CLI returned an invalid JSON envelope" };
    }
    if (parsed.payload.ok === false) {
      return { status: "failed", reason: JSON.stringify(parsed.payload).slice(0, 200) };
    }
    return { status: "ok", value: parsed.payload };
  }

  return {
    available: () => typeof run === "function" && Boolean(cliEntry),

    async runPage<T>(url: string, extractSource: string, signal?: AbortSignal): Promise<PageOutcome<T>> {
      const nav = await call(buildNavigateArgs(url), signal);
      if (nav.status !== "ok") {
        logger.warn(`cloud-glide: navigate failed for ${url} — ${nav.reason}`);
        return nav;
      }
      const ev = await call(buildEvaluateArgs(extractSource), signal);
      if (ev.status !== "ok") return ev;
      const value = evaluateValue((ev as { value: unknown }).value);
      // Extraction must yield a plain object. Null, arrays or primitives mean
      // the injected function threw, was replaced by the page, or the CLI
      // returned a non-`{result}` shape — treat all of those as failures.
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return { status: "failed", reason: "page extraction returned no object" };
      }
      logDebug(logger, `cloud-glide: extracted page ${url}`);
      return { status: "ok", value: value as T };
    },
  };
}
