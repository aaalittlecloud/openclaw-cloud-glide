/**
 * Hard time budget for one tick. Work receives an AbortSignal so later stages
 * (browser calls, model requests) can stop early instead of dragging on.
 */

export type BudgetOutcome<T> =
  | { status: "ok"; value: T }
  | { status: "timeout"; elapsedMs: number; pending: Promise<void> };

const TIMEOUT = Symbol("timeout");

export async function withBudget<T>(
  work: (signal: AbortSignal) => Promise<T>,
  budgetMs: number,
): Promise<BudgetOutcome<T>> {
  const startedAt = Date.now();
  const controller = new AbortController();

  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<typeof TIMEOUT>((resolve) => {
    timer = setTimeout(() => {
      controller.abort(new Error(`budget of ${budgetMs}ms elapsed`));
      resolve(TIMEOUT);
    }, Math.max(1, budgetMs));
    // Do not keep the process alive just for the budget timer.
    (timer as { unref?: () => void })?.unref?.();
  });

  let workPromise: Promise<T>;
  try {
    // Normalize a host callback that throws before returning its promise so
    // the budget timer is still released by the `finally` below.
    workPromise = Promise.resolve().then(() => work(controller.signal));
    const raced = await Promise.race([workPromise, expired]);

    if (raced === TIMEOUT) {
      // The aborted work settles later; swallow its rejection so it cannot
      // surface as an unhandledRejection after this tick already reported.
      // The caller can await `pending` for a short convergence window so the
      // tick's late merges land before the state is flushed.
      const pending = workPromise.then(
        () => undefined,
        () => undefined,
      );
      return { status: "timeout", elapsedMs: Date.now() - startedAt, pending };
    }
    return { status: "ok", value: raced as T };
  } finally {
    // Always release the timer, including when `work` rejects before the
    // budget elapses, so no dangling abort can fire after this call returns.
    if (timer) clearTimeout(timer);
  }
}
