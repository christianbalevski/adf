/**
 * Small concurrency helpers shared by startup (bounded-parallel agent
 * start) and shutdown (budgeted teardown). No external deps.
 */

/**
 * Map items with at most `limit` in flight. Preserves input order in
 * the result. Rejections are captured per item (never throws), so one
 * failing item cannot abort the batch.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<PromiseSettledResult<R>[]> {
  const results = new Array<PromiseSettledResult<R>>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++
      try {
        results[i] = { status: 'fulfilled', value: await fn(items[i], i) }
      } catch (err) {
        results[i] = { status: 'rejected', reason: err }
      }
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * Race a promise against a deadline. On timeout, resolves with
 * `fallback` (default undefined) rather than rejecting — shutdown and
 * degraded-start paths want "carry on", not an exception. The
 * underlying work is NOT cancelled; callers that need cancellation
 * should pass an AbortSignal to the work itself.
 */
export async function withDeadline<T>(
  promise: Promise<T>,
  ms: number,
  onTimeout?: () => void
): Promise<{ timedOut: boolean; value: T | undefined }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<{ timedOut: true; value: undefined }>((resolve) => {
    timer = setTimeout(() => {
      try { onTimeout?.() } catch { /* ignore */ }
      resolve({ timedOut: true, value: undefined })
    }, ms)
    timer.unref?.()
  })
  try {
    const value = await Promise.race([promise.then((value) => ({ timedOut: false as const, value })), timeout])
    return value
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Limit initial connections across overlapping builds. Removing a queued
 * agent releases its captures even if an earlier handshake is stuck. */
export class StartupQueue {
  private active = 0
  private readonly waiting = new Set<() => void>()

  constructor(private readonly limit: number) {}

  async run(start: () => Promise<void>, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return
    if (this.active >= this.limit) {
      const granted = await new Promise<boolean>(resolve => {
        const cancel = () => {
          this.waiting.delete(grant)
          resolve(false)
        }
        const grant = () => {
          this.waiting.delete(grant)
          signal.removeEventListener('abort', cancel)
          resolve(true)
        }
        this.waiting.add(grant)
        signal.addEventListener('abort', cancel, { once: true })
      })
      if (!granted) return
    } else {
      this.active++
    }
    try {
      if (!signal.aborted) await start()
    } finally {
      const next = this.waiting.values().next().value
      if (next) next()
      else this.active--
    }
  }
}

/**
 * Runs steps one at a time, each after the previous one settled; a failed
 * step does not stop the next. `idle()` resolves when every queued step has.
 */
export function serialQueue(): { run<T>(step: () => Promise<T>): Promise<T>; idle(): Promise<void> } {
  let tail: Promise<unknown> = Promise.resolve()
  return {
    run<T>(step: () => Promise<T>): Promise<T> {
      const next = tail.then(step)
      tail = next.catch(() => {})
      return next
    },
    idle: () => tail.then(() => {}),
  }
}
