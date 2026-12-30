// Fleet-level data the shared store does not keep: per-agent timers (loop
// schedules), unread inbox counts, persisted token usage, and the daemon's
// runtime overview. One poller per store, shared by the sidebar and the
// dashboard (ref-counted), results kept in viewState so they survive view
// switches. Refreshes on a timer and on the events that change them. Usage is
// read only while the dashboard shows it: the daemon reads every main-loop row
// to add it up.

import { useEffect } from 'react'
import { useStore, useTuiSelector } from '../../state/store'
import { eventsAfter } from '../../state/hooks'
import type { Refreshed } from '../../state/agent-reads'
import type { TuiStore } from '../../state/store'
import type { DaemonClient } from '../../api/client'
import type { RuntimeOverview, Timer } from '../../api/types'
import * as localModelsNs from '../../../../shared/types/local-models.types'
import { cjs } from '../../interop'

const { LOCAL_MODELS_SETTINGS_KEY } = cjs(localModelsNs)

export const FLEET_DATA_KEY = 'fleet.data'

export interface AgentExtras {
  timers?: Timer[]
  unread?: number
  usageTotal?: number
  at: number
}

export interface FleetData {
  agents: Record<string, AgentExtras>
  runtime?: RuntimeOverview
  /** The local models setting: the built-in provider counts only when it can run an agent. */
  localModels?: unknown
  runtimeError?: string
  runtimeAt?: number
}

const EMPTY: FleetData = { agents: {} }
const AGENT_POLL_MS = 30_000
const RUNTIME_POLL_MS = 15_000
const EVENT_DEBOUNCE_MS = 300

const AGENT_EVENTS = /^(timer\.|message\.|inbox\.|turn\.completed|config\.changed)/
const RUNTIME_EVENTS = /^(agent\.loaded|agent\.unloaded|mesh\.|ws\.)/

interface Poller {
  refs: number
  /** Mounted surfaces that show token usage. */
  usageRefs: number
  refresh(agentId?: string): Promise<void>
  refreshRuntime(): Promise<void>
  refreshUsage(): Promise<void>
  stop(): void
}

const pollers = new WeakMap<TuiStore, Poller>()

export function readFleetData(store: TuiStore): FleetData {
  return (store.getState().viewState[FLEET_DATA_KEY] as FleetData | undefined) ?? EMPTY
}

function write(store: TuiStore, patch: (data: FleetData) => FleetData) {
  store.actions.setViewState(FLEET_DATA_KEY, patch(readFleetData(store)))
}

/** One agent's new values, applied to whatever the other reads of the same frame left. */
function extrasPatch(agentId: string, patch: Partial<AgentExtras>): Refreshed {
  return state => {
    const data = (state.viewState[FLEET_DATA_KEY] as FleetData | undefined) ?? EMPTY
    const agents = { ...data.agents, [agentId]: { ...data.agents[agentId], ...patch, at: Date.now() } }
    return { type: 'viewState/set', view: FLEET_DATA_KEY, value: { ...data, agents } }
  }
}

function createPoller(store: TuiStore): Poller {
  let lastClient = store.client
  let stopped = false
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const clearPending = () => {
    for (const t of timers.values()) clearTimeout(t)
    timers.clear()
  }

  const read = (agentId: string, what: string, get: (client: DaemonClient) => Promise<Partial<AgentExtras> | null>) =>
    store.background(agentId, what, async client => {
      const patch = await get(client)
      return patch && !stopped ? extrasPatch(agentId, patch) : null
    })
  const readTimers = (id: string) => read(id, 'timers', c => c.timers(id).then(r => ({ timers: r.timers }), () => ({ timers: undefined })))
  const readUnread = (id: string) => read(id, 'unread', c => c.inboxCount(id, 'unread').then(unread => ({ unread }), () => ({ unread: undefined })))
  // The last known total stays when a read fails.
  const readUsage = (id: string) => read(id, 'usage', c => c.agentUsage(id).then(r => (r.totals ? { usageTotal: r.totals.total } : null), () => null))

  const refresh = async (agentId?: string) => {
    const ids = agentId ? [agentId] : store.getState().agentOrder
    const reads = [readTimers, readUnread, ...(poller.usageRefs > 0 ? [readUsage] : [])]
    await Promise.all(reads.flatMap(readOne => ids.map(readOne)))
  }

  const refreshUsage = async () => {
    await Promise.all(store.getState().agentOrder.map(readUsage))
  }

  const refreshRuntime = async () => {
    const client = store.client
    try {
      const [runtime, localModels] = await Promise.all([
        client.runtime(),
        client.setting(LOCAL_MODELS_SETTINGS_KEY).then(r => r.value, () => undefined),
      ])
      if (!stopped && store.isCurrentClient(client)) write(store, data => ({ ...data, runtime, localModels, runtimeError: undefined, runtimeAt: Date.now() }))
    } catch (err) {
      if (!stopped && store.isCurrentClient(client)) write(store, data => ({ ...data, runtimeError: err instanceof Error ? err.message : String(err), runtimeAt: Date.now() }))
    }
  }

  const later = (key: string, fn: () => void, ms = EVENT_DEBOUNCE_MS) => {
    const existing = timers.get(key)
    if (existing) clearTimeout(existing)
    timers.set(key, setTimeout(() => { timers.delete(key); if (!stopped) fn() }, ms))
  }

  let lastOrder = store.getState().agentOrder
  let lastEvent = store.getState().lastEvents.at(-1)
  const unsubscribe = store.subscribe(() => {
    const state = store.getState()
    if (!store.isCurrentClient(lastClient)) {
      lastClient = store.client
      lastOrder = state.agentOrder
      lastEvent = state.lastEvents.at(-1)
      clearPending()
      write(store, () => EMPTY)
      void refreshRuntime()
      return
    }
    if (state.agentOrder !== lastOrder) {
      const known = new Set(lastOrder)
      lastOrder = state.agentOrder
      for (const id of state.agentOrder) if (!known.has(id)) later(`agent:${id}`, () => { void refresh(id) })
    }
    const fresh = eventsAfter(state.lastEvents, lastEvent)
    lastEvent = state.lastEvents.at(-1)
    for (const event of fresh) {
      if (event.agent_id && AGENT_EVENTS.test(event.event_type)) {
        const id = event.agent_id
        later(`agent:${id}`, () => { void refresh(id) })
      }
      if (RUNTIME_EVENTS.test(event.event_type)) later('runtime', () => { void refreshRuntime() })
    }
  })

  const poller: Poller = {
    refs: 0,
    usageRefs: 0,
    refresh,
    refreshRuntime,
    refreshUsage,
    stop() {
      stopped = true
      unsubscribe()
      clearInterval(agentTick)
      clearInterval(runtimeTick)
      clearPending()
    },
  }
  const agentTick = setInterval(() => { void refresh() }, AGENT_POLL_MS)
  const runtimeTick = setInterval(() => { void refreshRuntime() }, RUNTIME_POLL_MS)
  void refresh()
  void refreshRuntime()
  return poller
}

/** Keep the fleet poller running while a fleet surface is mounted; `usage`: the surface shows token totals. */
export function useFleetPoller({ usage = false }: { usage?: boolean } = {}): void {
  const store = useStore()
  useEffect(() => {
    let poller = pollers.get(store)
    if (!poller) {
      poller = createPoller(store)
      pollers.set(store, poller)
    }
    poller.refs++
    if (usage && poller.usageRefs++ === 0) void poller.refreshUsage()
    const held = poller
    return () => {
      held.refs--
      if (usage) held.usageRefs--
      if (held.refs <= 0) {
        held.stop()
        if (pollers.get(store) === held) pollers.delete(store)
      }
    }
  }, [store, usage])
}

/** Re-read timers/inbox/usage (one agent or all) and the runtime overview. */
export async function refreshFleetData(store: TuiStore, agentId?: string): Promise<void> {
  const poller = pollers.get(store)
  if (!poller) return
  await Promise.all([poller.refresh(agentId), agentId ? Promise.resolve() : poller.refreshRuntime()])
}

export function useFleetData(): FleetData {
  return useTuiSelector(s => (s.viewState[FLEET_DATA_KEY] as FleetData | undefined) ?? EMPTY)
}

/** Last activity timestamp per agent, from the store's event log. */
export function useLastActivity(): Record<string, number> {
  return useTuiSelector(s => {
    const out: Record<string, number> = {}
    for (const entry of s.activity) if (entry.agentId) out[entry.agentId] = Math.max(out[entry.agentId] ?? 0, entry.at)
    return out
  }, (a, b) => {
    const ak = Object.keys(a)
    if (ak.length !== Object.keys(b).length) return false
    return ak.every(k => a[k] === b[k])
  })
}
