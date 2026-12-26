/**
 * 受限写记忆工具：cloud_glide_write_memory。
 *
 * 这是 CloudGlide 交给 subagent 的唯一工具。它只能做一件事：把清洗后的
 * 记忆 markdown 追加到 agent 工作区的 memory/YYYY-MM-DD.md。路径由
 * runtime.agent.resolveAgentWorkspaceDir 解析，date 严格校验为 YYYY-MM-DD，最终路径强制落在
 * memory/ 目录内（防路径穿越）。它没有任何 shell、网络或任意文件读写能力，
 * 所以即使 subagent 被提示注入，攻击者最多也只能让它往这个固定文件写文本。
 */

import { appendFile, lstat, mkdir, readFile, rmdir } from "node:fs/promises";
import path from "node:path";
import { resolveAgentWorkspace } from "./agent-context.ts";
import type { Config } from "./config.ts";
import { sanitizeMemoryBody } from "./sanitize.ts";
import { localDate, openKeyedStoreNamespace, type KeyedStore } from "./state.ts";
import { logError, type Logger } from "./types.ts";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TOKEN_RE = /^[a-z0-9._:-]{8,200}$/i;
const successfulTokens = new Map<string, number>();
const TOKEN_TTL_MS = 24 * 3600_000;
const MAX_MEMORY_INPUT_LENGTH = 64_000;
const MEMORY_LOCK_WAIT_MS = 1_000;
const MEMORY_LOCK_RETRY_MS = 25;
const MEMORY_LOCK_STALE_MS = 60_000;
const MEMORY_LOCK_NAME = ".cloud-glide-write.lock";
const TOKEN_STORE_TIMEOUT_MS = 2_000;
type MemoryWriteTokenScope = { date: string; agentId: string };
const issuedTokens = new Map<string, MemoryWriteTokenScope & { issuedAt: number }>();
const memoryWriteLocks = new Map<string, Promise<void>>();
const TOKEN_ISSUED_PREFIX = "issued:";
const TOKEN_SUCCESS_PREFIX = "success:";
type SharedTokenRecord = MemoryWriteTokenScope & { issuedAt: number; completedAt?: number };

async function withMemoryWriteLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = memoryWriteLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  memoryWriteLocks.set(key, current);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (memoryWriteLocks.get(key) === current) memoryWriteLocks.delete(key);
  }
}

async function waitForMemoryLock(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Serialize writes across plugin processes. mkdir is atomic on the local
 * filesystem, and an empty directory can be removed safely when a crashed
 * process left it behind. The bounded wait keeps a wedged writer from
 * consuming a tool call forever.
 */
async function withCrossProcessMemoryLock<T>(memoryDir: string, task: () => Promise<T>): Promise<T> {
  const lockDir = path.join(memoryDir, MEMORY_LOCK_NAME);
  const deadline = Date.now() + MEMORY_LOCK_WAIT_MS;
  for (;;) {
    try {
      await mkdir(lockDir);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      try {
        const stat = await lstat(lockDir);
        if (stat.isDirectory() && Date.now() - stat.mtimeMs > MEMORY_LOCK_STALE_MS) {
          // rmdir only removes an empty lock directory, avoiding recursive
          // deletion if a future implementation stores owner metadata there.
          await rmdir(lockDir).catch((removeError) => {
            const removeCode = (removeError as NodeJS.ErrnoException).code;
            if (removeCode !== "ENOENT" && removeCode !== "ENOTEMPTY") throw removeError;
          });
          continue;
        }
      } catch (statError) {
        const statCode = (statError as NodeJS.ErrnoException).code;
        if (statCode !== "ENOENT") throw statError;
        continue;
      }
      if (Date.now() >= deadline) throw new Error("memory write lock busy");
      await waitForMemoryLock(MEMORY_LOCK_RETRY_MS);
    }
  }
  try {
    return await task();
  } finally {
    await rmdir(lockDir).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  }
}

function tokenStoreKey(prefix: string, token: string): string {
  return `${prefix}${token}`;
}

function openMemoryTokenStore(api: unknown, agentId: string): KeyedStore | undefined {
  const scope = typeof agentId === "string" && agentId.trim() ? agentId.trim().toLowerCase() : "main";
  return openKeyedStoreNamespace(api, `cloud-glide-memory-tokens:${scope}`, 2_048);
}

async function registerTokenRecord(store: KeyedStore, key: string, value: unknown): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      store.register(key, value, { ttlMs: TOKEN_TTL_MS }),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, TOKEN_STORE_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function lookupTokenRecord(store: KeyedStore, key: string): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      store.lookup(key),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), TOKEN_STORE_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function issueMemoryWriteToken(token: string, scope: MemoryWriteTokenScope, api?: unknown): Promise<void> {
  if (!TOKEN_RE.test(token)) return;
  const issuedAt = Date.now();
  issuedTokens.set(token, { ...scope, issuedAt });
  if (issuedTokens.size > 1000) {
    const oldest = [...issuedTokens.entries()].sort((a, b) => a[1].issuedAt - b[1].issuedAt)[0];
    if (oldest) issuedTokens.delete(oldest[0]);
  }
  const store = api ? openMemoryTokenStore(api, scope.agentId) : undefined;
  if (!store) return;
  try {
    await registerTokenRecord(store, tokenStoreKey(TOKEN_ISSUED_PREFIX, token), { ...scope, issuedAt });
  } catch {
    // The in-process record remains valid when the host state service is down.
  }
}

async function isValidMemoryWriteToken(token: string, date: string, agentId: string, store?: KeyedStore): Promise<boolean> {
  if (!TOKEN_RE.test(token)) return false;
  const issued = issuedTokens.get(token);
  if (issued && Date.now() - issued.issuedAt <= TOKEN_TTL_MS && issued.date === date && issued.agentId === agentId) {
    return true;
  }
  if (issued && Date.now() - issued.issuedAt > TOKEN_TTL_MS) {
    issuedTokens.delete(token);
  }
  if (!store) return false;
  try {
    const value = await lookupTokenRecord(store, tokenStoreKey(TOKEN_ISSUED_PREFIX, token));
    if (!value || typeof value !== "object") return false;
    const record = value as Partial<SharedTokenRecord>;
    if (record.date !== date || record.agentId !== agentId || typeof record.issuedAt !== "number") return false;
    if (Date.now() - record.issuedAt > TOKEN_TTL_MS) return false;
    issuedTokens.set(token, { date, agentId, issuedAt: record.issuedAt });
    return true;
  } catch {
    return false;
  }
}

export async function wasMemoryWriteSuccessful(token: string, api?: unknown, agentId?: string): Promise<boolean> {
  const completedAt = successfulTokens.get(token);
  if (completedAt !== undefined && Date.now() - completedAt <= TOKEN_TTL_MS) return true;
  if (completedAt !== undefined && Date.now() - completedAt > TOKEN_TTL_MS) {
    successfulTokens.delete(token);
  }
  const store = api && agentId ? openMemoryTokenStore(api, agentId) : undefined;
  if (!store) return false;
  try {
    const value = await lookupTokenRecord(store, tokenStoreKey(TOKEN_SUCCESS_PREFIX, token));
    if (!value || typeof value !== "object") return false;
    const record = value as Partial<SharedTokenRecord>;
    if (typeof record.completedAt !== "number" || Date.now() - record.completedAt > TOKEN_TTL_MS) return false;
    successfulTokens.set(token, record.completedAt);
    return true;
  } catch {
    return false;
  }
}

export async function recordSuccessfulMemoryWrite(token: string, api?: unknown, agentId?: string): Promise<void> {
  if (!TOKEN_RE.test(token)) return;
  const completedAt = Date.now();
  successfulTokens.set(token, completedAt);
  if (successfulTokens.size > 1000) {
    const oldest = [...successfulTokens.entries()].sort((a, b) => a[1] - b[1])[0];
    if (oldest) successfulTokens.delete(oldest[0]);
  }
  const store = api && agentId ? openMemoryTokenStore(api, agentId) : undefined;
  if (!store) return;
  try {
    await registerTokenRecord(store, tokenStoreKey(TOKEN_SUCCESS_PREFIX, token), { completedAt });
  } catch {
    // The local success marker still lets the current run converge safely.
  }
}

/** 严格校验 YYYY-MM-DD 且是真实存在的日期。 */
export function isValidMemoryDate(value: unknown): value is string {
  if (typeof value !== "string" || !DATE_RE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === m - 1 &&
    date.getUTCDate() === d
  );
}

type PluginApiLike = {
  config?: unknown;
  runtime?: { config?: { current?: () => unknown }; agent?: { resolveAgentWorkspaceDir?: (config: unknown, agentId: string) => string } };
};

/** 解析 agent 工作区；失败返回 undefined 而不是抛错。 */
function resolveWorkspace(api: PluginApiLike, agentId: string): string | undefined {
  return resolveAgentWorkspace(api, agentId);
}

export type MemoryWriterContext = {
  api: PluginApiLike;
  config: Pick<Config, "agentId">;
  logger: Logger;
};

export function createMemoryWriterTool(context: MemoryWriterContext) {
  const { api, config, logger } = context;
  const tokenStore = openMemoryTokenStore(api, config.agentId);

  return {
    name: "cloud_glide_write_memory",
    label: "写入当日记忆",
    description:
      "把一段 markdown 记忆追加到 agent 工作区的 memory/YYYY-MM-DD.md。对 subagent 只暴露这一项写入能力，不能读、删除或修改任何其它文件，也不能执行命令或访问网络。",
    parameters: {
      type: "object",
      properties: {
        date: { type: "string", description: "记忆日期，格式 YYYY-MM-DD（按当天）" },
        content: { type: "string", description: "要追加的记忆 markdown 内容" },
        token: { type: "string", description: "CloudGlide 内部写入确认令牌" },
      },
      required: ["date", "content", "token"],
      additionalProperties: false,
    },
    async execute(_toolCallId: string, params: unknown) {
      const raw = (params ?? {}) as { date?: unknown; content?: unknown };
      const date = typeof raw.date === "string" ? raw.date : "";
      const content = typeof raw.content === "string" ? raw.content : "";
      const token = typeof (raw as { token?: unknown }).token === "string" ? (raw as { token: string }).token : "";

      if (!isValidMemoryDate(date)) {
        return {
          content: [{ type: "text" as const, text: "拒绝：date 必须是合法的 YYYY-MM-DD。" }],
          details: { ok: false, reason: "invalid date" },
        };
      }
      // Defense in depth: a prompt-injected subagent must not be able to mint
      // future-dated memory files. Past dates stay allowed (catch-up writes).
      if (date > localDate(Date.now())) {
        return {
          content: [{ type: "text" as const, text: "拒绝：date 不能是未来日期。" }],
          details: { ok: false, reason: "future date" },
        };
      }

      if (!(await isValidMemoryWriteToken(token, date, config.agentId, tokenStore))) {
        return {
          content: [{ type: "text" as const, text: "拒绝：缺少合法的内部写入令牌。" }],
          details: { ok: false, reason: "invalid token" },
        };
      }

      if (content.length > MAX_MEMORY_INPUT_LENGTH) {
        return {
          content: [{ type: "text" as const, text: "拒绝：记忆内容过大。" }],
          details: { ok: false, reason: "content too large" },
        };
      }

      const workspace = resolveWorkspace(api, config.agentId);
      if (!workspace) {
        logError(logger, "cloud-glide: memory write skipped — agent workspace unresolved");
        return {
          content: [{ type: "text" as const, text: "无法解析 agent 工作区，未写入。" }],
          details: { ok: false, reason: "workspace unresolved" },
        };
      }

      const memoryDir = path.resolve(workspace, "memory");
      const target = path.resolve(memoryDir, `${date}.md`);
      // 防路径穿越：目标必须精确等于 memory/ 下直接以 date.md 命名的文件。
      if (target !== path.join(memoryDir, `${date}.md`)) {
        return {
          content: [{ type: "text" as const, text: "拒绝：非法路径。" }],
          details: { ok: false, reason: "path traversal" },
        };
      }

      // Reject symlinked directories and files so the fixed logical path cannot
      // be redirected outside the agent workspace.
      try {
        const workspaceStat = await lstat(workspace);
        if (workspaceStat.isSymbolicLink()) {
          return {
            content: [{ type: "text" as const, text: "拒绝：agent 工作区不能是符号链接。" }],
            details: { ok: false, reason: "workspace symlink" },
          };
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          logError(logger, `cloud-glide: workspace check failed — ${error instanceof Error ? error.message : String(error)}`);
          return {
            content: [{ type: "text" as const, text: "无法检查 agent 工作区，未写入。" }],
            details: { ok: false, reason: "workspace check failed" },
          };
        }
      }
      try {
        const dirStat = await lstat(memoryDir);
        if (dirStat.isSymbolicLink()) {
          return {
            content: [{ type: "text" as const, text: "拒绝：memory 目录不能是符号链接。" }],
            details: { ok: false, reason: "memory directory symlink" },
          };
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          const reason = error instanceof Error ? error.message : String(error);
          logError(logger, `cloud-glide: memory directory check failed — ${reason}`);
          return {
            content: [{ type: "text" as const, text: "无法检查 memory 目录，未写入。" }],
            details: { ok: false, reason: "memory directory check failed" },
          };
        }
      }
      try {
        const targetStat = await lstat(target);
        if (targetStat.isSymbolicLink()) {
          return {
            content: [{ type: "text" as const, text: "拒绝：记忆文件不能是符号链接。" }],
            details: { ok: false, reason: "memory file symlink" },
          };
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          const reason = error instanceof Error ? error.message : String(error);
          logError(logger, `cloud-glide: memory file check failed — ${reason}`);
          return {
            content: [{ type: "text" as const, text: "无法检查记忆文件，未写入。" }],
            details: { ok: false, reason: "memory file check failed" },
          };
        }
      }

      const body = sanitizeMemoryBody(content, 8000);
      if (!body) {
        return {
          content: [{ type: "text" as const, text: "拒绝：内容为空。" }],
          details: { ok: false, reason: "empty content" },
        };
      }

      const marker = `<!-- cloud-glide-write:${token} -->`;
      const entry = `\n${marker}\n${body}\n`;
      return withMemoryWriteLock(target, async () => {
        try {
          await mkdir(memoryDir, { recursive: true });
          const createdDirStat = await lstat(memoryDir);
          if (createdDirStat.isSymbolicLink() || !createdDirStat.isDirectory()) {
            throw new Error("memory directory is not a real directory");
          }
          return await withCrossProcessMemoryLock(memoryDir, async () => {
            // Re-check after acquiring the inter-process lock. This closes the
            // common symlink-swap window between the initial validation and
            // the actual read/append.
            const lockedDirStat = await lstat(memoryDir);
            if (lockedDirStat.isSymbolicLink()) throw new Error("memory directory is a symbolic link");
            const lockedTargetStat = await lstat(target).catch((error) => {
              if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
              throw error;
            });
            if (lockedTargetStat?.isSymbolicLink()) throw new Error("memory file is a symbolic link");

            // The marker makes retries safe across process restarts. The read is
            // limited to this one fixed target and never exposes arbitrary files.
            try {
              const existing = await readFile(target, "utf8");
              if (existing.includes(marker)) {
                await recordSuccessfulMemoryWrite(token, api, config.agentId);
                return {
                  content: [{ type: "text" as const, text: `已确认 memory/${date}.md 已写入` }],
                  details: { ok: true, date, duplicate: true },
                };
              }
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
            await appendFile(target, entry, "utf8");
            await recordSuccessfulMemoryWrite(token, api, config.agentId);
            logger.info(`cloud-glide: memory appended to memory/${date}.md`);
            return {
              content: [{ type: "text" as const, text: `已写入 memory/${date}.md` }],
              details: { ok: true, date, bytes: Buffer.byteLength(entry, "utf8") },
            };
          });
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          logError(logger, `cloud-glide: memory write failed — ${reason}`);
          return {
            content: [{ type: "text" as const, text: "写入失败，记忆文件未确认更新。" }],
            details: { ok: false, reason: reason === "memory write lock busy" ? "memory write busy" : "memory write failed" },
          };
        }
      });
    },
  };
}
