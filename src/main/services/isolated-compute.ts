import { activePolicy } from './compute-policy'
import { ComputePool, type Spare } from './compute-pool'
import { StartupQueue } from '../utils/concurrency'

/** Runtime-wide admission for agent containers. Shared MCP never waits for
 * an isolated slot. A full resident budget must not deadlock MCP discovery:
 * a connected server can legitimately use its slot for the entire session. */
export class IsolatedCompute {
  private readonly starts: StartupQueue
  private readonly maxRunning: number
  private readonly idleMs: number
  private readonly queued = new Map<string, AbortController>()
  private readonly running = new Set<string>()
  private readonly users = new Map<string, number>()
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private readonly stopping = new Map<string, Promise<void>>()
  private closed = false
  readonly pool: ComputePool
  private filling = false

  /** Fill one slot at a time through the ordinary start queue. Reserve
   * capacity before creation. A demand can take over an in-flight boot. */
  async prewarm(recipe: string, create: (name: string) => Promise<void>): Promise<void> {
    if (this.closed || this.filling || !this.pool.limit) return
    this.filling = true
    try {
      while (!this.closed && this.pool.size < this.pool.limit) {
        if (this.maxRunning && this.running.size + this.pool.size >= this.maxRunning) return
        await this.starts.run(async () => {
          if (this.closed || (this.maxRunning && this.running.size + this.pool.size >= this.maxRunning)) return
          await this.pool.fill(recipe, create)
        }, new AbortController().signal)
      }
    } finally {
      this.filling = false
    }
  }

  constructor(
    private readonly idle: (name: string) => Promise<boolean>,
    private readonly stop: (name: string) => Promise<boolean>,
    private readonly stillRunning: (name: string) => Promise<boolean>,
    env = process.env,
  ) {
    const policy = activePolicy(env)
    this.pool = new ComputePool(policy.warm)
    this.starts = new StartupQueue(policy.maxStarts)
    this.maxRunning = policy.maxRunning
    this.idleMs = policy.idleMinutes * 60_000
  }

  /** Caller coalesces concurrent requests for one name. */
  async start(name: string, start: (takeSpare: (assignable: boolean) => Spare | undefined) => Promise<void>): Promise<void> {
    if (this.closed) throw new Error('Compute environment is shutting down')
    const controller = new AbortController()
    this.queued.set(name, controller)
    try {
      await this.starts.run(async () => {
        this.queued.delete(name)
        const existing = this.running.has(name)
        if (!existing && this.maxRunning && this.running.size >= this.maxRunning) {
          throw new Error('Isolated compute is at capacity. Stop an unused container in Settings → Compute or retry later.')
        }
        this.running.add(name)
        // Transfer a reservation, including its place under the running cap.
        // An agent that keeps its own disk leaves the pool alone, unless a
        // spare must make room for it.
        const takeSpare = (assignable: boolean) => {
          const full = this.maxRunning > 0 && this.running.size + this.pool.size > this.maxRunning
          return !existing && (assignable || full) ? this.pool.take() : undefined
        }
        try {
          await this.use(name, () => start(takeSpare))
        } catch (err) {
          // A failed pip install or compatibility step may have left a
          // running container. Keep it counted and eligible for idle stop.
          if (!existing && !await this.stillRunning(name)) this.forget(name)
          throw err
        }
      }, controller.signal)
      if (controller.signal.aborted) throw new Error('Isolated compute start cancelled')
    } finally {
      this.queued.delete(name)
    }
  }

  cancel(name: string): void {
    this.queued.get(name)?.abort()
  }

  /** New work invalidates an in-flight idle check. Once stop has actually
   * started, wait for it before checking readiness and restarting. */
  async use<T>(name: string, work: () => Promise<T>): Promise<T> {
    this.disarm(name)
    this.users.set(name, (this.users.get(name) ?? 0) + 1)
    try {
      const stopping = this.stopping.get(name)
      if (stopping) await stopping
      return await work()
    } finally {
      const left = this.users.get(name)! - 1
      if (left) this.users.set(name, left)
      else {
        this.users.delete(name)
        this.arm(name)
      }
    }
  }

  private disarm(name: string): void {
    clearTimeout(this.timers.get(name))
    this.timers.delete(name)
  }

  private arm(name: string): void {
    if (!this.idleMs || this.closed || !this.running.has(name) || this.users.has(name)) return
    const timer = setTimeout(async () => {
      try {
        if (await this.idle(name) && this.timers.get(name) === timer) {
          const stopping = this.stop(name).then(stopped => {
            if (stopped) this.forget(name)
          })
          this.stopping.set(name, stopping)
          await stopping
        }
      } catch (error) {
        console.warn('[Compute] Could not stop idle container', name, error)
      } finally {
        this.stopping.delete(name)
        if (this.timers.get(name) === timer) this.arm(name)
      }
    }, this.idleMs)
    timer.unref()
    this.timers.set(name, timer)
  }

  forget(name: string): void {
    this.disarm(name)
    this.running.delete(name)
  }

  shutdown(): void {
    this.closed = true
    for (const controller of this.queued.values()) controller.abort()
    for (const name of this.timers.keys()) this.disarm(name)
  }
}

/** "podman top NAME pid comm args" on the Linux container, including on
 * macOS and Windows. Only an init process and our exact keepalive are idle.
 * MCP, desktops, detached jobs and unknown output all veto eviction. */
export function onlyKeepalive(stdout: string, relayPid?: number): boolean {
  const rows = stdout.trim().split(/\r?\n/).map(line => line.trim())
  if (relayPid) {
    const relay = rows.findIndex(row => row.split(/\s+/).join(' ') === relayPid + ' adf-https adf-https')
    if (relay < 0) return false
    rows.splice(relay, 1)
  }
  return rows.length === 3 && /^PID\s+COMMAND\s+COMMAND$/i.test(rows[0])
    && /^1\s+(podman-init|catatonit|tini)\s/.test(rows[1])
    && /^\d+\s+sleep\s+sleep infinity$/.test(rows[2])
}
