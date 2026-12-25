// Snapshot reads of one daemon's agents, kept in order with its live events:
// an older answer never replaces an event or a later read. The store replaces
// this object when it switches daemons, so nothing of the old one is left.

import type { DaemonClient } from '../api/client'
import { MAIN_LOOP, type AgentConfig, type AskEntry, type TaskEntry, type UmbilicalEvent } from '../api/types'
import type { TuiAction } from './reducer'
import { createRefreshQueue } from './refresh-queue'
import type { TuiState } from './types'

/** What a background read changes: an action, one made from the state it applies to, or nothing. */
export type Refreshed = TuiAction | ((state: TuiState) => TuiAction) | null

export interface AgentReadsHost {
  client(): DaemonClient
  getState(): TuiState
  /** Apply an answer with the next frame, before that frame's events. */
  applySoon(change: Refreshed): void
  /** Resolves once every answer given to `applySoon` has applied, or was dropped. */
  applied(): Promise<void>
  /** Read this again shortly: an event changed it while the read ran. */
  readAgain(what: 'loops' | 'config', agentId: string): void
}

/** How a read runs: at once (someone asked for it), or through the capped queue. */
type Via = (agentId: string, what: string, read: () => Promise<void>, urgent?: boolean) => Promise<void>

export type AgentReads = ReturnType<typeof createAgentReads>

export function createAgentReads(host: AgentReadsHost) {
  const queue = createRefreshQueue()
  let closed = false
  /** Orders reads and events. */
  let clock = 0
  /** When an event last changed an agent's status / loops / config. */
  const changedAt = new Map<string, number>()
  /** Approvals and asks that events opened or closed, per agent, until a read that started later has applied. */
  const hilChanges = new Map<string, Array<{ at: number; item: string; open: boolean }>>()
  /** When the read last applied to them had started. */
  const readAt = new Map<string, number>()
  /** Reads whose last answer was not an error. */
  const answered = new Set<string>()
  /** Agents loaded / unloaded since the last roster read. */
  const rosterChanges = new Set<string>()

  const direct: Via = (_agentId, _what, read) => read()
  const queued: Via = (agentId, what, read, urgent) => queue.add(agentId, what, read, urgent)
  const describe = (err: unknown) => err instanceof Error ? err.message : String(err)

  /**
   * One snapshot read of an agent. Its result joins the next frame, unless
   * the daemon was switched or a read started later has already answered.
   * `make` learns when the read started, and whether an event changed the
   * same data since: the answer may predate it.
   */
  const readAgent = async <T,>(via: Via, agentId: string, what: string, read: (c: DaemonClient) => Promise<T>, make: (result: T, outdated: boolean, startedAt: number) => Refreshed, failed: (err: unknown) => Refreshed, urgent = false): Promise<void> => {
    const c = host.client()
    const key = `${what} ${agentId}`
    await via(agentId, what, async () => {
      if (closed) return
      const startedAt = ++clock
      const superseded = () => closed || (readAt.get(key) ?? 0) > startedAt
      try {
        const result = await read(c)
        if (superseded()) return
        readAt.set(key, startedAt)
        answered.add(key)
        host.applySoon(make(result, (changedAt.get(key) ?? 0) > startedAt, startedAt))
      } catch (err) {
        if (superseded()) return
        answered.delete(key)
        host.applySoon(failed(err))
      }
    }, urgent)
    await host.applied()
  }

  const readStatus = (via: Via, agentId: string, quiet = false) => readAgent(via, agentId, 'status', c => c.status(agentId),
    (status, outdated) => ({ type: 'agent/status', agentId, status, ...(outdated ? { keepState: true } : {}) }),
    err => (quiet ? null : { type: 'agent/error', agentId, error: describe(err) }))

  const readLoops = (via: Via, agentId: string) => readAgent(via, agentId, 'loops', c => c.loops(agentId),
    (result, outdated) => {
      if (outdated) {
        host.readAgain('loops', agentId)
        if (host.getState().agents[agentId]?.loops) return null
      }
      return { type: 'loops/loaded', agentId, loops: result.loops }
    },
    err => ({ type: 'loops/error', agentId, error: describe(err) }))

  const taskItem = (id: unknown) => `task ${id}`
  const askItem = (loop: string | undefined, id: unknown) => `ask ${loop ?? MAIN_LOOP} ${id}`
  // What events opened or closed since the read started stands over its answer.
  // A failure shows nothing: the counts are advisory, and the agent entry has its own error state.
  const readHil = (via: Via, agentId: string) => readAgent(via, agentId, 'hil', async c => {
    const tasks = c.tasks(agentId, { status: 'pending_approval' })
    // One request at a time in a queue slot.
    if (via === queued) await tasks
    return Promise.all([tasks, c.asks(agentId)])
  },
    ([tasks, asks], _outdated, startedAt) => {
      const later = (hilChanges.get(agentId) ?? []).filter(change => change.at > startedAt)
      hilChanges.set(agentId, later)
      const open = new Map(later.map(change => [change.item, change.open]))
      const merge = <I,>(answer: I[], shown: I[], key: (item: I) => string) => {
        const answered = new Set(answer.map(key))
        return [...answer.filter(item => open.get(key(item)) !== false), ...shown.filter(item => open.get(key(item)) && !answered.has(key(item)))]
      }
      return current => ({
        type: 'hil/loaded',
        agentId,
        tasks: merge<TaskEntry>(tasks.tasks, current.agents[agentId]?.pendingTasks ?? [], task => taskItem(task.id)),
        asks: merge<AskEntry>(asks.asks, current.agents[agentId]?.pendingAsks ?? [], ask => askItem(ask.loop, ask.requestId)),
      })
    },
    () => null, true)

  // A failure shows nothing unless the caller does: status carries the agent's error state.
  const readConfig = async (via: Via, agentId: string, failed: (err: unknown) => void = () => {}): Promise<AgentConfig | undefined> => {
    let config: AgentConfig | undefined
    await readAgent(via, agentId, 'config', async c => {
      const result = await c.config(agentId)
      config = result.config
      return result
    },
      (result, outdated) => {
        if (outdated) host.readAgain('config', agentId)
        return { type: 'agent/config', ...result, agentId }
      },
      err => { failed(err); return null })
    return closed ? undefined : config
  }

  return {
    // At once.
    status: (agentId: string, quiet?: boolean) => readStatus(direct, agentId, quiet),
    loops: (agentId: string) => readLoops(direct, agentId),
    hil: (agentId: string) => readHil(direct, agentId),
    /** The config read, or undefined when the read failed (`failed` was told) or the daemon was switched. */
    config: (agentId: string, failed?: (err: unknown) => void) => readConfig(direct, agentId, failed),

    /** Everything about these agents, through the queue: the selected agent first, then approvals and asks of all, then the rest. */
    async many(agentIds: string[]): Promise<void> {
      const reads = [readHil, readStatus, readLoops, readConfig]
      const { selectedAgentId } = host.getState()
      const selected = agentIds.filter(id => id === selectedAgentId)
      const others = agentIds.filter(id => id !== selectedAgentId)
      const pending: Array<Promise<unknown>> = selected.flatMap(id => reads.map(read => read(queued, id)))
      if (selected[0]) queue.promote(selected[0])
      pending.push(...reads.flatMap(read => others.map(id => read(queued, id))))
      await Promise.all(pending)
    },
    /** Another read nobody is waiting on, through the queue. */
    async background(agentId: string, what: string, read: (client: DaemonClient) => Promise<Refreshed>): Promise<void> {
      const c = host.client()
      await queue.add(agentId, what, async () => {
        if (closed) return
        const change = await read(c)
        if (!closed) host.applySoon(change)
      })
      await host.applied()
    },
    /** Something about this agent was never read, or its last read failed. */
    unread: (agentId: string) => ['status', 'loops', 'hil', 'config'].some(what => !answered.has(`${what} ${agentId}`)),
    /** Put an agent's waiting reads ahead of all others. */
    promote: queue.promote,
    releaseSlots: queue.releaseSlots,

    /** An event changed this: an answer asked for before it is older. */
    changed(what: 'status' | 'loops' | 'config', agentId: string) { changedAt.set(`${what} ${agentId}`, ++clock) },
    /** An approval or a question was opened or closed (`hil.*`, `ask.*`). */
    hilChanged(agentId: string, loop: string, event: UmbilicalEvent) {
      const p = event.payload ?? {}
      const item = event.event_type.startsWith('hil.') ? taskItem(p.task_id ?? p.request_id) : askItem(loop, p.request_id)
      hilChanges.set(agentId, [...(hilChanges.get(agentId) ?? []), { at: ++clock, item, open: event.event_type.endsWith('.requested') }])
    },
    /** An agent was loaded or unloaded. */
    rosterChanged(agentId: string) { rosterChanges.add(agentId) },
    /** The agents loaded or unloaded since the last call. */
    takeRosterChanges(): string[] {
      const changed = [...rosterChanges]
      rosterChanges.clear()
      return changed
    },

    /** Drop the waiting reads, and the answers still under way. */
    close() {
      closed = true
      queue.clear()
    },
  }
}
