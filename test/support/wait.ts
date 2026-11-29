/**
 * Deterministic wait helpers for tests. All of them wait on observable state, not elapsed time.
 * `yieldTask` only yields a full event-loop turn (macrotask) so setTimeout(0) callbacks can run;
 * it is not a time-based sleep.
 */

/** Yield one macrotask so timer-scheduled work (setTimeout 0) can execute. */
export function yieldTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/** Poll `check` until it returns true, yielding a macrotask between attempts. */
export async function waitUntil(check: () => boolean | Promise<boolean>, message: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await yieldTask()
  }
  throw new Error(message)
}
