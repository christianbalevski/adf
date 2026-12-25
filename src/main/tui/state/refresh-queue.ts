// The capped queue for background reads (roster refresh, fleet poll). Eight
// reads per agent on hundreds of agents would otherwise open a socket each and
// flood the daemon's one event loop. What the owner does never comes through
// here: those calls go straight to the client.

export const MAX_BACKGROUND_READS = 8

interface Job {
  key: string
  agentId: string
  read(): Promise<void>
  done(): void
}

export interface RefreshQueue {
  /**
   * Run `read` when a slot is free; `urgent` ones before the rest. The same
   * read still waiting is shared: it will run later than now, so its answer
   * is at least as fresh. Resolves when the read settles, or was dropped by `clear`.
   */
  add(agentId: string, what: string, read: () => Promise<void>, urgent?: boolean): Promise<void>
  /** Put an agent's waiting reads ahead of all others. */
  promote(agentId: string): void
  /** Stop counting the running reads: after a reconnect they may hang on dead sockets until they time out. */
  releaseSlots(): void
  /** Drop every waiting read. */
  clear(): void
}

export function createRefreshQueue(limit = MAX_BACKGROUND_READS): RefreshQueue {
  let urgentJobs: Job[] = []
  let jobs: Job[] = []
  const waiting = new Map<string, Promise<void>>()
  let active = 0
  let generation = 0

  const pump = () => {
    while (active < limit) {
      const job = urgentJobs.shift() ?? jobs.shift()
      if (!job) return
      waiting.delete(job.key)
      const startedIn = generation
      active++
      const settled = () => {
        job.done()
        if (startedIn !== generation) return
        active--
        pump()
      }
      void job.read().then(settled, settled)
    }
  }

  return {
    add(agentId, what, read, urgent = false) {
      const key = `${agentId} ${what}`
      const same = waiting.get(key)
      if (same) return same
      const promise = new Promise<void>(done => { (urgent ? urgentJobs : jobs).push({ key, agentId, read, done }) })
      waiting.set(key, promise)
      pump()
      return promise
    },
    promote(agentId) {
      const own = [...urgentJobs, ...jobs].filter(job => job.agentId === agentId)
      if (own.length === 0) return
      urgentJobs = [...own, ...urgentJobs.filter(job => job.agentId !== agentId)]
      jobs = jobs.filter(job => job.agentId !== agentId)
    },
    releaseSlots() {
      generation++
      active = 0
      pump()
    },
    clear() {
      const dropped = [...urgentJobs, ...jobs]
      urgentJobs = []
      jobs = []
      waiting.clear()
      for (const job of dropped) job.done()
    },
  }
}
