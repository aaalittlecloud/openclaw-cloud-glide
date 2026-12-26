/**
 * Plugin state: a single JSON record in the host's keyed store.
 * Falls back to memory-only when the store is unavailable so the plugin still
 * behaves predictably instead of throwing on startup.
 */

import { logError, type Logger } from "./types.ts";

export type VideoBufferItem = {
  kind: "video";
  at: number;
  picked?: boolean;
  item: Record<string, unknown>;
};

export type NewsBufferItem = {
  kind: "news";
  at: number;
  site: string;
  title: string;
  url: string;
  summary?: string;
};

export type BufferItem = (VideoBufferItem | NewsBufferItem) & {
  /** Set when a write run was admitted but not yet confirmed finished. */
  claimed?: { runId: string; at: number; token?: string };
};

export type PersistedState = {
  schemaVersion: number;
  date: string;
  counters: { browse: number; write: number; pages: number; dropped: number };
  buffer: BufferItem[];
  /** Recently written content keys, used to avoid repeating material across days. */
  recent: { key: string; at: number }[];
  next:
    | { kind: "browse"; flow: "video" | "news"; atMs: number; label: string }
    | { kind: "write"; atMs: number; label: string }
    | null;
  /** In-flight tick marker: written when a tick starts, cleared when it ends. */
  lease: { instanceId: string; atMs: number; startedAt: number } | null;
  /** Writer identity and timestamp, used for cross-instance merge on flush. */
  instanceId: string;
  wroteAt: number;
};

export function localDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function emptyState(nowMs: number): PersistedState {
  return {
    schemaVersion: 2,
    date: localDate(nowMs),
    counters: { browse: 0, write: 0, pages: 0, dropped: 0 },
    buffer: [],
    recent: [],
    next: null,
    lease: null,
    instanceId: "",
    wroteAt: 0,
  };
}

/** Reset the daily counters when the local date changes. The buffer survives
 *  so a missed write can still catch up, same day or the next morning. */
export function rollOver(state: PersistedState, nowMs: number): PersistedState {
  const today = localDate(nowMs);
  if (state.date === today) return state;
  return { ...state, date: today, counters: { browse: 0, write: 0, pages: 0, dropped: 0 } };
}

export type KeyedStore = {
  lookup(key: string): Promise<unknown>;
  register(key: string, value: unknown, options?: { ttlMs?: number }): Promise<unknown>;
  observe?: (key: string) => Promise<{ value: unknown; comparison: string }>;
  compareAndApply?: (
    key: string,
    comparison: string,
    intent: { operation: "update"; action: "set"; value: unknown },
  ) => Promise<{ status: "applied" | "unchanged" } | { status: "conflict"; current: { value: unknown; comparison: string } }>;
};

const KEY = "state";

/** Hard buffer caps: oldest items are dropped first, and the loss is counted. */
export const MAX_BUFFER_ITEMS = 200;
export const MAX_BUFFER_BYTES = 512 * 1024;
export const MAX_RECENT_KEYS = 500;
export const RECENT_RETENTION_MS = 14 * 24 * 3600_000;
export const STATE_SCHEMA_VERSION = 2;
const MAX_ATOMIC_FLUSH_ATTEMPTS = 4;

export function trimBuffer(buffer: BufferItem[]): { buffer: BufferItem[]; dropped: number } {
  let items = buffer;
  let dropped = 0;
  if (items.length > MAX_BUFFER_ITEMS) {
    dropped += items.length - MAX_BUFFER_ITEMS;
    items = items.slice(items.length - MAX_BUFFER_ITEMS);
  }
  let bytes = 0;
  const kept: BufferItem[] = [];
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const size = Buffer.byteLength(JSON.stringify(items[i]));
    if (bytes + size > MAX_BUFFER_BYTES) {
      dropped += 1;
      continue;
    }
    bytes += size;
    kept.unshift(items[i]);
  }
  return { buffer: kept, dropped };
}

/** Merge newly collected material while suppressing recent or in-flight duplicates. */
export function mergeBufferItems(
  existing: BufferItem[],
  incoming: BufferItem[],
  recent: { key: string; at: number }[] = [],
): { buffer: BufferItem[]; dropped: number } {
  const recentKeys = new Set(recent.map((entry) => entry.key));
  const existingKeys = new Set(existing.map(bufferItemKey));
  const seen = new Set<string>();
  const merged = [...existing, ...incoming].filter((item) => {
    const key = bufferItemKey(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return existingKeys.has(key) || !recentKeys.has(key);
  });
  return trimBuffer(merged);
}

export type StateHandle = {
  get(): PersistedState;
  set(next: PersistedState): PersistedState;
  update(fn: (current: PersistedState) => PersistedState): PersistedState;
  /** Restore the durable record from the keyed store (migrating old shapes). */
  hydrate(): Promise<PersistedState>;
  /** Persist; returns false (with a warning) when the store failed or hung. */
  flush(): Promise<boolean>;
  /** True when a durable host keyed store is attached; false means memory-only. */
  persistent: boolean;
  /** This process instance's writer identity, stamped on every persisted record. */
  readonly instanceId: string;
};

function isValidNext(next: unknown): next is PersistedState["next"] {
  if (next === null) return true;
  if (typeof next !== "object") return false;
  const n = next as Record<string, unknown>;
  if (!Number.isFinite(n.atMs) || typeof n.label !== "string") return false;
  if (n.kind === "write") return true;
  if (n.kind === "browse") return n.flow === "video" || n.flow === "news";
  return false;
}

function isValidLease(lease: unknown): lease is PersistedState["lease"] {
  if (lease === null) return true;
  if (typeof lease !== "object") return false;
  const l = lease as Record<string, unknown>;
  return (
    typeof l.instanceId === "string" &&
    Number.isFinite(l.atMs) &&
    Number.isFinite(l.startedAt)
  );
}

/** Structural validation so a malformed persisted entry can never reach a prompt. */
function isValidBufferItem(b: unknown): b is BufferItem {
  if (!b || typeof b !== "object") return false;
  const rec = b as Record<string, unknown>;
  if (rec.kind === "video") {
    return Number.isFinite(rec.at) && Boolean(rec.item) && typeof rec.item === "object" && !Array.isArray(rec.item);
  }
  if (rec.kind === "news") {
    return Number.isFinite(rec.at) && typeof rec.title === "string" && typeof rec.url === "string";
  }
  return false;
}

function isValidRecent(value: unknown): value is { key: string; at: number } {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return typeof item.key === "string" && item.key.length > 0 && typeof item.at === "number" && Number.isFinite(item.at);
}

/** Identity key for buffer deduplication across instances. */
export function bufferItemKey(item: BufferItem): string {
  if (item.kind === "video") {
    const record = item.item ?? {};
    const id = String((record as Record<string, unknown>).id ?? "").trim();
    const title = String((record as Record<string, unknown>).title ?? "").trim();
    return `v:${id || title || item.at}`;
  }
  return `n:${item.site}:${item.url}`;
}

export function pruneRecent(recent: { key: string; at: number }[], nowMs = Date.now()): { key: string; at: number }[] {
  const cutoff = nowMs - RECENT_RETENTION_MS;
  const byKey = new Map<string, { key: string; at: number }>();
  for (const entry of recent) {
    if (!isValidRecent(entry) || entry.at < cutoff) continue;
    const previous = byKey.get(entry.key);
    if (!previous || entry.at > previous.at) byKey.set(entry.key, entry);
  }
  return [...byKey.values()].sort((a, b) => b.at - a.at).slice(0, MAX_RECENT_KEYS);
}

/**
 * Merge our in-memory snapshot with a record another instance wrote after we
 * last looked. The goal is conservative: never lose collected material, never
 * resurrect material the other instance already cleared beyond its own view,
 * and never let counters regress. Union buffers, keep the larger counters,
 * keep the schedule entry that is further in the future, keep the other
 * instance's in-flight lease when we have none.
 */
export function mergeStates(
  localSnapshot: PersistedState,
  remoteSnapshot: PersistedState,
  options: { preserveUnflushedBuffer?: boolean } = {},
): PersistedState {
  const remoteIsNewer = remoteSnapshot.wroteAt > localSnapshot.wroteAt;

  const seen = new Set<string>();
  const buffer: BufferItem[] = [];
  // A newer persisted snapshot is authoritative for items it has cleared.
  // Preserve only local items collected after that snapshot was written. This
  // prevents a late flush from resurrecting material that was already written.
  const bufferSources = remoteIsNewer
    ? [
        ...remoteSnapshot.buffer,
        ...(options.preserveUnflushedBuffer
          ? localSnapshot.buffer
          : localSnapshot.buffer.filter((item) => Number.isFinite(item.at) && item.at > remoteSnapshot.wroteAt)),
      ]
    : [...remoteSnapshot.buffer, ...localSnapshot.buffer];
  for (const item of bufferSources) {
    const key = bufferItemKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    buffer.push(item);
  }

  // Counters are daily; only max them when both snapshots refer to the same
  // local day. Across a midnight boundary the newer snapshot's day wins, so
  // yesterday's totals can never leak into today.
  const sameDay = localSnapshot.date === remoteSnapshot.date;
  const counter = (pick: (c: PersistedState["counters"]) => number): number =>
    sameDay
      ? Math.max(pick(localSnapshot.counters), pick(remoteSnapshot.counters))
      : pick(remoteIsNewer ? remoteSnapshot.counters : localSnapshot.counters);

  return {
    ...localSnapshot,
    schemaVersion: Math.max(localSnapshot.schemaVersion ?? 1, remoteSnapshot.schemaVersion ?? 1, STATE_SCHEMA_VERSION),
    date: remoteIsNewer ? remoteSnapshot.date : localSnapshot.date,
    counters: {
      browse: counter((c) => c.browse),
      write: counter((c) => c.write),
      pages: counter((c) => c.pages),
      dropped: counter((c) => c.dropped),
    },
    buffer,
    recent: pruneRecent([...(remoteSnapshot.recent ?? []), ...localSnapshot.recent]),
    // A newer snapshot is authoritative for nullable coordination fields.
    // Comparing only timestamps used to resurrect a cleared `next` record,
    // while `mine.lease ?? fresh.lease` could resurrect an expired lease.
    // Older snapshots may still contribute a future schedule or lease when
    // the caller is newer, but a newer explicit null must win.
    next: remoteIsNewer
      ? remoteSnapshot.next
      : (remoteSnapshot.next?.atMs ?? 0) > (localSnapshot.next?.atMs ?? 0) ? remoteSnapshot.next : localSnapshot.next,
    lease: remoteIsNewer ? remoteSnapshot.lease : localSnapshot.lease ?? remoteSnapshot.lease,
    wroteAt: Math.max(localSnapshot.wroteAt, remoteSnapshot.wroteAt),
  };
}

/**
 * Open the durable record. `opener` receives the plugin API so it can use
 * `api.runtime.state`; any failure degrades to an in-memory record.
 * The optional logger reports persistence failures instead of hiding them.
 */
export function createState(
  nowMs: number,
  opener?: () => KeyedStore | undefined,
  logger?: Logger,
): StateHandle {
  let current = emptyState(nowMs);
  let store: KeyedStore | undefined;
  const instanceId = `cg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  let lastKnownWroteAt = 0;
  // Keyed-store operations cannot be cancelled. Serialize them even when a
  // caller gives up after the five-second wait, otherwise a late old write
  // can race a newer snapshot and regress durable state.
  let persistTail: Promise<void> = Promise.resolve();
  try {
    const candidate = opener?.();
    if (
      candidate &&
      typeof candidate.lookup === "function" &&
      typeof candidate.register === "function"
    ) {
      store = candidate;
    } else if (candidate) {
      store = undefined;
      if (logger) logError(logger, "cloud-glide: keyed store has an invalid interface; using memory state");
    }
  } catch (error) {
    store = undefined; // memory-only mode
    const reason = error instanceof Error ? error.message : String(error);
    if (logger) logError(logger, `cloud-glide: keyed store unavailable — ${reason}; using memory state`);
  }

  return {
    get: () => current,
    persistent: Boolean(store),
    instanceId,
    set(next) {
      current = next;
      return current;
    },
    update(fn) {
      current = fn(current);
      return current;
    },

    async hydrate() {
      if (!store) return current;
      try {
        const saved = await store.lookup(KEY);
        if (saved && typeof saved === "object") {
          const value = saved as Partial<PersistedState> & { pending?: number };
          if (typeof value.date === "string") {
            const nowMs = Date.now();
            // Defensive buffer validation: a malformed persisted entry must
            // never survive into write prompts (where it would throw forever).
            const rawBuffer = Array.isArray(value.buffer) ? value.buffer : [];
            const validBuffer = rawBuffer.filter(isValidBufferItem);
            const migratedDropped = rawBuffer.length - validBuffer.length;
            current = rollOver(
              {
                ...emptyState(nowMs),
                ...value,
                schemaVersion: STATE_SCHEMA_VERSION,
                // Migrate pre-buffer records: a numeric pending count becomes an empty buffer.
                buffer: validBuffer,
                recent: Array.isArray(value.recent) ? value.recent.filter(isValidRecent) : [],
                counters: {
                  browse: finiteCounter(value.counters, "browse"),
                  write: finiteCounter(value.counters, "write"),
                  pages: finiteCounter(value.counters, "pages"),
                  dropped: finiteCounter(value.counters, "dropped") + migratedDropped,
                },
                next: isValidNext(value.next) ? value.next : null,
                lease: isValidLease(value.lease) ? value.lease : null,
                instanceId, // this instance becomes the writer from here on
                wroteAt: typeof value.wroteAt === "number" ? value.wroteAt : 0,
              },
              nowMs,
            );
            current = { ...current, recent: pruneRecent(current.recent, nowMs) };
            lastKnownWroteAt = current.wroteAt;
            await this.flush(); // persist the normalized record back
          }
        }
      } catch (error) {
        // Ignore and keep the current (empty or memory) state, but surface the
        // persistence failure so operators know the state was not restored.
        const reason = error instanceof Error ? error.message : String(error);
        if (logger) logError(logger, `cloud-glide: state hydrate failed — ${reason}`);
      }
      return current;
    },

    async flush() {
      if (!store) return false;
      const operation = persistTail.then(async () => {
        const atomicStore = store!;
        if (typeof atomicStore.observe === "function" && typeof atomicStore.compareAndApply === "function") {
          let observation = await atomicStore.observe(KEY);
          for (let attempt = 0; attempt < MAX_ATOMIC_FLUSH_ATTEMPTS; attempt += 1) {
            const fresh = observation.value;
            if (
              fresh &&
              typeof fresh === "object" &&
              (fresh as PersistedState).instanceId &&
              (fresh as PersistedState).instanceId !== instanceId &&
              (fresh as PersistedState).wroteAt > lastKnownWroteAt
            ) {
              current = mergeStates(current, fresh as PersistedState, { preserveUnflushedBuffer: lastKnownWroteAt === 0 });
            }
            const nowMs = Date.now();
            const result = await atomicStore.compareAndApply(KEY, observation.comparison, {
              operation: "update",
              action: "set",
              value: { ...current, instanceId, wroteAt: nowMs },
            });
            if (result.status !== "conflict") {
              lastKnownWroteAt = nowMs;
              return;
            }
            observation = result.current;
          }
          throw new Error(`keyed store flush conflicted after ${MAX_ATOMIC_FLUSH_ATTEMPTS} attempts`);
        }

        // Compatibility path for older hosts that only expose lookup/register.
        // Read-merge-write remains serialized per handle, so a timed-out old
        // write cannot overlap a later write from this same process.
        try {
          const fresh = await atomicStore.lookup(KEY);
          if (
            fresh &&
            typeof fresh === "object" &&
            (fresh as PersistedState).instanceId &&
            (fresh as PersistedState).instanceId !== instanceId &&
            (fresh as PersistedState).wroteAt > lastKnownWroteAt
          ) {
            current = mergeStates(current, fresh as PersistedState, { preserveUnflushedBuffer: lastKnownWroteAt === 0 });
          }
        } catch {
          // lookup failure → fall through and write our own snapshot
        }
        const nowMs = Date.now();
        await atomicStore.register(KEY, { ...current, instanceId, wroteAt: nowMs });
        lastKnownWroteAt = nowMs;
      });
      // Keep the queue usable after a failed store operation. The individual
      // caller still observes the original rejection through `operation`.
      persistTail = operation.then(() => undefined, () => undefined);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // A hung store must never stall the scheduling loop: bound the caller
        // wait while the serialized operation continues in the background.
        await Promise.race([
          operation,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("keyed store flush timed out")), 5_000);
            timer.unref?.();
          }),
        ]);
        return true;
      } catch (error) {
        // Persistence is best-effort; the schedule still runs from memory.
        const reason = error instanceof Error ? error.message : String(error);
        if (logger) logError(logger, `cloud-glide: state flush failed — ${reason}`);
        return false;
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  };
}

function finiteCounter(value: unknown, key: string): number {
  if (!value || typeof value !== "object" || Array.isArray(value)) return 0;
  const n = (value as Record<string, unknown>)[key];
  return typeof n === "number" && Number.isFinite(n) && Number.isInteger(n) && n >= 0 ? n : 0;
}

/** Build the keyed store handle if the host exposes one. */
export function openKeyedStore(api: unknown, agentId = "main"): KeyedStore | undefined {
  const scope = typeof agentId === "string" && agentId.trim() ? agentId.trim().toLowerCase() : "main";
  return openKeyedStoreNamespace(api, `cloud-glide:${scope}`, 10);
}

/** Open a separate host-backed namespace for auxiliary coordination records. */
export function openKeyedStoreNamespace(api: unknown, namespace: string, maxEntries: number): KeyedStore | undefined {
  try {
    const runtime = (api as { runtime?: { state?: { openKeyedStoreV2?: (options: unknown) => KeyedStore } } }).runtime;
    const stateApi = runtime?.state;
    const open = stateApi?.openKeyedStoreV2;
    if (!stateApi || typeof open !== "function" || !namespace.trim() || !Number.isInteger(maxEntries) || maxEntries < 1) return undefined;
    return open.call(stateApi, { namespace, maxEntries });
  } catch {
    return undefined;
  }
}
