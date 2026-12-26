import type { Config } from "./config.ts";
import { createBrowserRunner } from "./browser.ts";
import { collectNews, collectVideos } from "./collect.ts";
import { withBudget } from "./budget.ts";
import { browseSlots, formatClock, formatWhen, minutesOf, planNext, type Planned } from "./schedule.ts";
import { bufferItemKey, mergeBufferItems, pruneRecent, rollOver, type BufferItem, type StateHandle } from "./state.ts";
import { selectNews, selectPick, writeMemory } from "./write.ts";
import { wasMemoryWriteSuccessful } from "./memory-writer.ts";

import { logDebug, logError, type Logger } from "./types.ts";

type HostScheduler = {
  schedule(params: { id: string; atMs: number; run: () => void | Promise<unknown> }): { cancel: () => void };
  readonly signal?: AbortSignal;
};

const GRACE_MS = 2 * 60 * 60_000; // a missed tick is still honoured for two hours
const RESCHEDULE_RETRY_MS = 60_000;
const STOP_DRAIN_MS = 15_000; // how long stop() waits for an aborted tick to settle
const TIMEOUT_CONVERGENCE_MS = 5_000; // let a timed-out tick finish its merges before flushing
const MAX_RECONCILE_CHECKS = 10; // per-tick cap on waitForRun lookups
const MAX_PENDING_QUEUE = 4; // bound duplicate host callbacks during a long tick

type Api = {
  runtime?: { subagent?: { waitForRun?: (params: { runId: string; timeoutMs?: number }) => Promise<{ status: "ok" | "timeout" | "error" | "pending" }> } };
};

async function waitForSettled(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type Scheduler = {
  start: (ctx: { scheduler: HostScheduler }) => Promise<void>;
  stop: () => Promise<void>;
};

/**
 * Fires browse/write ticks through the host scheduler.
 *
 * Guarantees, independent of how slow the collectors are:
 *   - a tick never runs twice at once; same-minute sibling slots are queued;
 *   - a tick is always bounded by `config.runMaxMs`, aborted through its signal;
 *   - collected material is merged before any abort propagation, so a budget
 *     timeout never throws away pages that were already read;
 *   - state is flushed before rescheduling, and rescheduling failures retry;
 *   - buffered material is only cleared after the write run is confirmed done.
 */
export function createScheduler(config: Config, logger: Logger, state: StateHandle, api: unknown): Scheduler {
  let scheduler: HostScheduler | undefined;
  let handle: { cancel: () => void } | undefined;
  let stopped = false;
  let started = false;
  let running = false;
  let inFlight: Promise<void> | null = null;
  let tickController: AbortController | null = null;
  let scheduleGen = 0;
  let lifecycleGeneration = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let schedulerAbortListener: (() => void) | undefined;
  const pendingQueue: Planned[] = [];

  const runner = createBrowserRunner(api, logger);
  const seconds = Math.round(config.runMaxMs / 1000);

  /** Append collected items into the buffer, applying the hard caps. */
  function mergeIntoBuffer(items: BufferItem[]): void {
    if (!items.length) return;
    const current = state.get();
    const trimmed = mergeBufferItems(current.buffer, items, current.recent);
    state.update((current) => ({
      ...current,
      buffer: trimmed.buffer,
      counters: { ...current.counters, dropped: current.counters.dropped + trimmed.dropped },
    }));
  }

  function rememberWritten(items: BufferItem[], at = Date.now()): void {
    const entries = items.map((item) => ({ key: bufferItemKey(item), at }));
    state.update((current) => ({ ...current, recent: pruneRecent([...current.recent, ...entries], at) }));
  }

  async function scheduleNext(): Promise<void> {
    if (stopped || !scheduler) return;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    scheduleGen += 1; // every attempt invalidates older retry timers
    const now = Date.now();
    state.set(rollOver(state.get(), now));

    // "每窗一次"语义：今天已经成功写入且没有新素材时，跳过今天剩余的写入窗口。
    const wroteToday = state.get().counters.write > 0 && state.get().buffer.length === 0;
    const plan = planNext(config, now, Math.random, { skipWrite: wroteToday });
    if (!plan) {
      state.update((current) => ({ ...current, next: null }));
      await state.flush();
      logger.warn("cloud-glide: no browse or write slot enabled; scheduler idle");
      return;
    }

    state.update((current) => ({
      ...current,
      next:
        plan.kind === "browse"
          ? { kind: "browse", flow: plan.flow as "video" | "news", atMs: plan.atMs, label: plan.label }
          : { kind: "write", atMs: plan.atMs, label: plan.label },
    }));
    await state.flush();

    // Same-minute sibling slots (e.g. news and video both at 08:00) are queued
    // so one long tick never permanently hides the other.
    if (plan.kind === "browse") {
      const minute = minutesOf(formatClock(plan.atMs));
      for (const slot of browseSlots(config)) {
        if (slot.flow !== plan.flow && slot.minutes === minute) {
          const alreadyQueued = pendingQueue.some(
            (q) => q.kind === "browse" && q.flow === slot.flow && q.atMs === plan.atMs,
          );
          if (!alreadyQueued) {
            if (pendingQueue.length < MAX_PENDING_QUEUE) {
              pendingQueue.push({ kind: "browse", flow: slot.flow, atMs: plan.atMs, label: slot.flow });
            } else {
              logger.warn(`cloud-glide: pending tick queue full; dropped ${slot.flow} sibling at ${formatClock(plan.atMs)}`);
            }
          }
        }
      }
    }

    handle?.cancel();
    const lifecycle = lifecycleGeneration;
    handle = scheduler.schedule({
      id: "cloud-glide.tick",
      atMs: plan.atMs,
      // The host keeps an async work scope open for the returned promise.
      // Returning the tick is required so model calls and writes stay inside
      // that scope instead of running after the scheduler marks the callback
      // complete.
      run: () => runPlannedTick(plan, lifecycle),
    });
    logDebug(logger, `cloud-glide: next ${plan.kind === "write" ? "write" : plan.flow} at ${formatClock(plan.atMs)}`);
  }

  function retryScheduleLater(): void {
    if (stopped) return;
    const gen = scheduleGen;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (stopped || gen !== scheduleGen) return; // a newer schedule attempt superseded this one
      scheduleNext().catch((error) => {
        logError(logger, `cloud-glide: reschedule retry failed — ${error instanceof Error ? error.message : String(error)}`);
      });
    }, RESCHEDULE_RETRY_MS);
    retryTimer.unref?.();
  }

  /**
   * Re-check previously claimed write runs: confirmed → drop material;
   * failed or expired → unclaim so it can be retried; still pending → keep.
   * The per-tick lookup count is capped so a backlog of pending runs can
   * never turn a tick into a marathon, and the abort signal is honoured.
   */
  async function reconcileClaims(
    buffer: BufferItem[],
    signal?: AbortSignal,
  ): Promise<{ buffer: BufferItem[]; confirmed: number; unclaimed: number; confirmedItems: BufferItem[] }> {
    const claimed = buffer.filter((b) => b.claimed);
    if (!claimed.length) return { buffer, confirmed: 0, unclaimed: 0, confirmedItems: [] };

    const wait = (api as Api).runtime?.subagent?.waitForRun;
    const runIds = [...new Set(claimed.map((b) => b.claimed!.runId))];
    const verdict = new Map<string, "ok" | "failed">();
    let checks = 0;
    const now = Date.now();
    const claimExpiryMs = Math.max(6 * 3600_000, 2 * config.runMaxMs);

    const oldestClaimAt = new Map<string, number>();
    for (const item of claimed) {
      const runId = item.claimed!.runId;
      oldestClaimAt.set(runId, Math.min(oldestClaimAt.get(runId) ?? Infinity, item.claimed!.at));
    }

    if (typeof wait === "function") {
      for (const runId of runIds) {
        signal?.throwIfAborted();
        if (now - (oldestClaimAt.get(runId) ?? now) > claimExpiryMs) {
          verdict.set(runId, "failed"); // stale claims are always released
          continue;
        }
        if (checks >= MAX_RECONCILE_CHECKS) break;
        checks += 1;
        try {
          let timer: ReturnType<typeof setTimeout> | undefined;
          let onAbort: (() => void) | undefined;
          let outcome: { status: "ok" | "timeout" | "error" | "pending" };
          try {
            outcome = await Promise.race([
              wait({ runId, timeoutMs: 10_000 }),
              // Own hard timeout: even if the host ignores `timeoutMs`, this
              // phase can never hang a tick (the claim is simply kept).
              new Promise<never>((_, reject) => {
                onAbort = () => reject(signal?.reason ?? new Error("aborted"));
                timer = setTimeout(() => reject(new Error("reconcile wait timed out")), 15_000);
                timer.unref?.();
                if (signal?.aborted) onAbort();
                else signal?.addEventListener("abort", onAbort, { once: true });
              }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
            if (onAbort) signal?.removeEventListener("abort", onAbort);
          }
          if (outcome.status === "ok") {
            const token = claimed.find((item) => item.claimed?.runId === runId)?.claimed?.token;
            if (!token || await wasMemoryWriteSuccessful(token, api, config.agentId)) verdict.set(runId, "ok");
            else verdict.set(runId, "failed");
          }
          else if (outcome.status === "error") verdict.set(runId, "failed");
        } catch (error) {
          if (signal?.aborted) throw error;
          // keep claimed; checked again next window
        }
      }
    } else {
      for (const runId of runIds) {
        if (now - (oldestClaimAt.get(runId) ?? now) > 6 * 3600_000) verdict.set(runId, "failed");
      }
    }

    let confirmed = 0;
    let unclaimed = 0;
    const confirmedItems: BufferItem[] = [];
    const kept: BufferItem[] = [];
    for (const item of buffer) {
      if (!item.claimed) {
        kept.push(item);
        continue;
      }
      const verdictFor = verdict.get(item.claimed.runId);
      if (verdictFor === "ok") {
        confirmed += 1;
        confirmedItems.push(item);
        continue; // drop: the memory was written
      }
      if (verdictFor === "failed") {
        unclaimed += 1;
        const { claimed: _claimed, ...rest } = item;
        kept.push(rest);
        continue;
      }
      kept.push(item);
    }
    return { buffer: kept, confirmed, unclaimed, confirmedItems };
  }

  async function runBrowseTick(plan: Extract<Planned, { kind: "browse" }>, signal: AbortSignal): Promise<void> {
    state.update((current) => ({
      ...current,
      counters: { ...current.counters, browse: current.counters.browse + 1 },
    }));

    const pagesBudget = Math.max(0, config.limits.pagesPerDay - state.get().counters.pages);
    if (plan.flow === "video") {
      const outcome = await collectVideos({
        config,
        runner,
        select: (candidates) => selectPick(api, config, candidates, signal),
        logger,
        pageGapMs: config.limits.pageGapMs,
        pagesBudget,
        signal,
      });
      state.update((current) => ({
        ...current,
        counters: { ...current.counters, pages: current.counters.pages + outcome.pagesUsed },
      }));
      if (outcome.status === "ok") {
        // No abort check before merging: collected material is always kept.
        mergeIntoBuffer(outcome.items);
        logger.info(
          `cloud-glide: video round ${outcome.items.length} item(s), picked ${outcome.pickedId}` +
            ` (fallback=${outcome.pickFallback}: ${outcome.pickReason})`,
        );
      } else {
        if (outcome.items?.length) {
          mergeIntoBuffer(outcome.items);
          logger.warn(`cloud-glide: video round aborted; kept ${outcome.items.length} collected item(s)`);
        }
        logger.warn(`cloud-glide: video round ${outcome.status} — ${outcome.reason}`);
      }
      return;
    }

    const outcome = await collectNews({
      config,
      runner,
      select: (candidates, keep) => selectNews(api, config, candidates, keep, signal),
      logger,
      pageGapMs: config.limits.pageGapMs,
      pagesBudget,
      signal,
    });
    state.update((current) => ({
      ...current,
      counters: { ...current.counters, pages: current.counters.pages + outcome.pagesUsed },
    }));
    if (outcome.status === "ok") {
      // No abort check before merging: collected material is always kept.
      mergeIntoBuffer(outcome.items);
      logger.info(`cloud-glide: news round ${outcome.items.length} item(s) — ${JSON.stringify(outcome.perSite)}`);
    } else {
      if (outcome.items?.length) {
        mergeIntoBuffer(outcome.items);
        logger.warn(`cloud-glide: news round aborted; kept ${outcome.items.length} news item(s)`);
      }
      logger.warn(`cloud-glide: news round failed — ${outcome.reason}`);
    }
  }

  async function runWriteTick(now: number, signal: AbortSignal): Promise<void> {
    // Write tick: reconcile old claims first, then submit the unclaimed rest.
    const reconciled = await reconcileClaims(state.get().buffer, signal);
    if (reconciled.confirmed > 0 || reconciled.unclaimed > 0) {
      state.update((current) => ({
        ...current,
        buffer: reconciled.buffer,
        counters: {
          ...current.counters,
          // one successful write run counts as one write, no matter how many items it covered
          ...(reconciled.confirmed > 0 ? { write: current.counters.write + 1 } : {}),
        },
      }));
      if (reconciled.confirmedItems.length) rememberWritten(reconciled.confirmedItems);
      if (reconciled.confirmed > 0) logger.info(`cloud-glide: ${reconciled.confirmed} item(s) confirmed by earlier write run`);
      if (reconciled.unclaimed > 0) logger.warn(`cloud-glide: ${reconciled.unclaimed} item(s) released from a failed run; retrying now`);
    }

    const buffer = state.get().buffer;
    if (!buffer.length) {
      logDebug(logger, `cloud-glide: write tick at ${formatClock(now)} skipped — nothing pending`);
      return;
    }

    const unclaimed = buffer.filter((item) => !item.claimed);
    const stillPending = buffer.length - unclaimed.length;
    if (!unclaimed.length) {
      logDebug(logger, `cloud-glide: write tick at ${formatClock(now)} — ${stillPending} item(s) waiting on earlier run`);
      return;
    }

    // News and videos are written as separate runs so the daily memory stays
    // split by topic instead of one mixed entry.
    const groups: BufferItem[][] = [
      unclaimed.filter((item) => item.kind === "video"),
      unclaimed.filter((item) => item.kind === "news"),
    ].filter((group) => group.length > 0);

    for (const group of groups) {
      signal.throwIfAborted();
      const kind = group[0].kind;
      const outcome = await writeMemory({ api, config, items: group, when: formatWhen(now), logger, signal });
      if (outcome.status === "ok") {
        state.update((current) => ({
          ...current,
          buffer: current.buffer.filter((item) => !group.includes(item)),
          counters: { ...current.counters, write: current.counters.write + 1 },
        }));
        rememberWritten(group);
        logger.info(`cloud-glide: memory write confirmed, ${group.length} ${kind} item(s) cleared`);
      } else if (outcome.status === "failed") {
        // Keep the material unclaimed so the next window retries it.
        logger.warn(`cloud-glide: memory write failed for ${kind}, keeping material — ${outcome.reason}`);
      } else {
        // Admitted but not finished: mark claimed so the next window re-checks.
        const at = Date.now();
        state.update((current) => ({
          ...current,
          buffer: current.buffer.map((item) =>
            group.includes(item) ? { ...item, claimed: { runId: outcome.runId, at, token: outcome.token } } : item,
          ),
        }));
        logger.info(`cloud-glide: memory write admitted but unconfirmed (runId=${outcome.runId}); ${group.length} ${kind} item(s) kept`);
      }
    }
  }

  /** One tick's work. Every stage must check `signal` before spending time. */
  async function runTick(plan: Planned, signal: AbortSignal): Promise<void> {
    const now = Date.now();
    state.set(rollOver(state.get(), now));
    if (plan.kind === "browse") await runBrowseTick(plan, signal);
    else await runWriteTick(now, signal);

    // Persistence is owned by runPlannedTick's finally (one flush per tick,
    // after the lease is cleared); the throw here surfaces a late stop/budget.
    signal.throwIfAborted();
  }

  function runPlannedTick(plan: Planned, generation = lifecycleGeneration): Promise<void> {
    if (stopped || generation !== lifecycleGeneration) return Promise.resolve();
    if (running) {
      const description = plan.kind === "browse" ? plan.flow : "write";
      const duplicate = pendingQueue.some(
        (queued) =>
          queued.kind === plan.kind &&
          queued.atMs === plan.atMs &&
          (queued.kind === "write" || (plan.kind === "browse" && queued.flow === plan.flow)),
      );
      if (duplicate) {
        logDebug(logger, `cloud-glide: duplicate ${plan.kind}/${description} callback ignored while a tick is running`);
      } else if (pendingQueue.length < MAX_PENDING_QUEUE) {
        pendingQueue.push(plan);
        logger.info(`cloud-glide: previous tick still running; queued ${plan.kind}/${description} (${pendingQueue.length} in queue)`);
      } else {
        logger.warn(`cloud-glide: pending tick queue full; dropped ${plan.kind}/${description}`);
      }
      return Promise.resolve();
    }

    running = true;
    const startedAt = Date.now();
    const controller = new AbortController();
    tickController = controller;
    // Claim the in-flight lease so a replacement instance (config reload)
    // can see the tick in progress and does not catch it up twice.
    state.update((current) => ({
      ...current,
      lease: { instanceId: state.instanceId, atMs: plan.atMs, startedAt },
    }));

    const workRef: { current: Promise<void> | null } = { current: null };
    const work = (async () => {
      try {
        const outcome = await withBudget(async (signal) => {
          // Merge the budget signal with the service's own stop signal.
          const merged = new AbortController();
          const forward = () => merged.abort(signal.reason ?? controller.signal.reason ?? new Error("aborted"));
          signal.addEventListener("abort", forward, { once: true });
          controller.signal.addEventListener("abort", forward, { once: true });
          try {
            return await runTick(plan, merged.signal);
          } finally {
            signal.removeEventListener("abort", forward);
            controller.signal.removeEventListener("abort", forward);
          }
        }, config.runMaxMs);
        if (outcome.status === "timeout") {
          // Give the aborted tick a short window to finish merging its partial
          // collection before we flush, so nothing it gathered is lost.
          await waitForSettled(outcome.pending, TIMEOUT_CONVERGENCE_MS);
          logger.warn(`cloud-glide: tick exceeded its ${seconds}s budget and was aborted`);
        }
      } catch (error) {
        logError(logger, `cloud-glide: tick failed — ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        const currentLifecycle = generation === lifecycleGeneration;
        const ownsLease = state.get().lease?.instanceId === state.instanceId && state.get().lease?.startedAt === startedAt;
        if (currentLifecycle || ownsLease) {
          state.update((current) => ({ ...current, lease: null }));
        }
        if (currentLifecycle) {
          tickController = null;
          running = false;
        } else if (tickController === controller) {
          tickController = null;
        }
        logDebug(logger, `cloud-glide: tick took ${Date.now() - startedAt}ms`);
        // Persist whatever the tick merged BEFORE rescheduling, so a restart
        // never loses collected material or the next-tick record.
        try {
          await state.flush();
        } catch (error) {
          // best-effort; the next flush will retry
          logError(logger, `cloud-glide: final state flush failed — ${error instanceof Error ? error.message : String(error)}`);
        }
        if (inFlight === workRef.current) inFlight = null;
        const nextQueued = currentLifecycle && !stopped ? pendingQueue.shift() : undefined;
        if (nextQueued) {
          void runPlannedTick(nextQueued, generation);
          return;
        }
        if (!currentLifecycle) return;
        try {
          await scheduleNext();
        } catch (error) {
          logError(
            logger,
            `cloud-glide: reschedule failed — ${error instanceof Error ? error.message : String(error)}; retrying in ${RESCHEDULE_RETRY_MS / 1000}s`,
          );
          retryScheduleLater();
        }
      }
    })();
    workRef.current = work;
    inFlight = work;
    return work;
  }

  return {
    async start(ctx) {
      if (started) return;
      started = true;
      const generation = ++lifecycleGeneration;
      const previousScheduler = scheduler;
      if (schedulerAbortListener && previousScheduler?.signal) {
        previousScheduler.signal.removeEventListener("abort", schedulerAbortListener);
      }
      scheduler = ctx.scheduler;
      stopped = false;
      running = false;
      pendingQueue.length = 0;
      // If the host scheduler is already aborted the listener below never
      // fires; mark stopped so no tick is scheduled for a dead scheduler.
      schedulerAbortListener = () => {
        stopped = true;
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = undefined;
        }
        tickController?.abort(scheduler?.signal?.reason ?? new Error("host scheduler stopped"));
      };
      if (scheduler.signal?.aborted) schedulerAbortListener();
      else scheduler.signal?.addEventListener?.("abort", schedulerAbortListener);

      // Restore the durable record before scheduling anything: without this, a
      // restart would lose the buffered material and the next-tick record.
      await state.hydrate();
      if (generation !== lifecycleGeneration || stopped) return;

      const saved = state.get().next;
      const now = Date.now();

      if (!runner.available()) {
        logger.warn("cloud-glide: browser CLI surface unavailable; browse rounds will be skipped");
      }

      // Honour a tick the host missed while the Gateway was down, but not forever.
      // Legacy records without `flow` fall back to the label. An active lease
      // from another (still-running) instance means the tick is already being
      // executed — scheduling normally instead of catching it up twice.
      const lease = state.get().lease;
      const leaseActive = lease !== null && Date.now() - lease.startedAt < config.runMaxMs + 60_000;
      if (saved && !leaseActive && saved.atMs <= now && now - saved.atMs <= GRACE_MS) {
        const plan: Planned =
          saved.kind === "browse"
            ? {
                kind: "browse",
                flow: saved.flow ?? (saved.label === "news" ? "news" : "video"),
                atMs: saved.atMs,
                label: saved.label,
              }
            : { kind: "write", atMs: saved.atMs, label: saved.label };
        logger.info(`cloud-glide: catching up missed ${saved.kind} tick from ${formatClock(saved.atMs)}`);
        void runPlannedTick(plan, generation);
        return;
      }

      try {
        await scheduleNext();
      } catch (error) {
        logError(
          logger,
          `cloud-glide: initial scheduling failed — ${error instanceof Error ? error.message : String(error)}; retrying in ${RESCHEDULE_RETRY_MS / 1000}s`,
        );
        retryScheduleLater();
      }
    },

    async stop() {
      if (!started && !inFlight && !schedulerAbortListener) return;
      stopped = true;
      lifecycleGeneration += 1;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      if (scheduler?.signal && schedulerAbortListener) {
        scheduler.signal.removeEventListener("abort", schedulerAbortListener);
        schedulerAbortListener = undefined;
      }
      // Stop any in-flight tick immediately; it converges within seconds.
      tickController?.abort(new Error("cloud-glide service stopped"));
      try {
        handle?.cancel();
      } catch {
        // cancel may throw if the host job is already gone; not fatal
      }
      handle = undefined;
      pendingQueue.length = 0;
      if (inFlight) {
        await waitForSettled(inFlight.catch(() => undefined), STOP_DRAIN_MS);
      }
      try {
        await state.flush();
      } catch {
        // best-effort
      }
      started = false;
    },
  };
}
