// Reads for a large fleet: capped, the selected agent and approvals first,
// one state change per frame, and never older than an event or a later read.

import { afterEach, describe, expect, it } from 'vitest'
import type { DaemonClient } from '../../src/main/tui/api/client'
import type { DaemonEventFrame } from '../../src/main/tui/api/types'
import { createRefreshQueue, MAX_BACKGROUND_READS } from '../../src/main/tui/state/refresh-queue'
import { createTuiStore, type TuiStore } from '../../src/main/tui/state/store'
import { transcriptKey } from '../../src/main/tui/state/types'

const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms))

async function until(ok: () => boolean) {
  for (let i = 0; i < 400 && !ok(); i++) await tick(5)
  expect(ok()).toBe(true)
}

function fakeDaemon(count: number) {
  const roster = Array.from({ length: count }, (_, i) => ({ id: `id-${i + 1}`, filePath: null, name: `agent-${i + 1}`, handle: `agent-${i + 1}`, autostart: false }))
  /** `what id` in the order asked. */
  const calls: string[] = []
  const open = new Set<string>()
  let peak = 0
  /** Requests for which this returns true wait for `release`. */
  let hold: (call: string) => boolean = () => false
  /** Requests for which this returns true fail. */
  let fail: (call: string) => boolean = () => false
  const held = new Map<string, () => void>()
  let onEvent: (frame: DaemonEventFrame) => void = () => {}
  let cursor = 0
  const states: Record<string, string> = {}
  const tasks: Record<string, Array<{ id: string; tool: string; args: string; status: string; created_at: number }>> = {}
  const answer = async <T,>(what: string, id: string, value: () => T): Promise<T> => {
    const call = `${what} ${id}`
    calls.push(call)
    // The daemon answers from what it knew when asked.
    const result = value()
    open.add(call)
    peak = Math.max(peak, open.size)
    await (hold(call) ? new Promise<void>(resolve => held.set(call, resolve)) : tick(1))
    open.delete(call)
    if (fail(call)) throw new Error('timed out')
    return result
  }
  const client = {
    baseUrl: 'http://127.0.0.1:47390',
    async health() {},
    async identity() { return null },
    async authStatus() { return null },
    async meshStatus() { return { meshServer: { running: false, port: 1, host: '127.0.0.1' }, agents: [] } },
    async trackedAgents() { return { maxDepth: 5, folders: [] } },
    events(callbacks: { onEvent: typeof onEvent; onState(info: { state: string; attempt: number }): void }) {
      onEvent = callbacks.onEvent
      return { start() { callbacks.onState({ state: 'open', attempt: 0 }); return this }, close() {} }
    },
    async agents() { calls.push('roster'); return roster },
    status: (id: string) => answer('status', id, () => ({ id, runtimeState: states[id] ?? 'idle' })),
    loops: (id: string) => answer('loops', id, () => ({ loops: [{ name: 'main', goal: '', status: 'idle', enabled: true, isMain: true }, { name: 'critic', goal: '', status: 'idle', enabled: true, isMain: false }] })),
    tasks: (id: string) => answer('tasks', id, () => ({ tasks: [...(tasks[id] ?? [])] })),
    asks: (id: string) => answer('asks', id, () => ({ asks: [] })),
    config: (id: string) => answer('config', id, () => ({ config: { name: id } })),
    loopHistory: (id: string) => answer('history', id, () => ({ entries: [], total: 0, offset: 0 })),
    async resolveTask(id: string, taskId: string) { calls.push(`resolve ${id}`); tasks[id] = (tasks[id] ?? []).filter(t => t.id !== taskId); return {} },
    async chat(id: string) { calls.push(`chat ${id}`); return { turnId: 't' } },
  } as unknown as DaemonClient
  return {
    client, calls, states, tasks,
    get peak() { return peak },
    set hold(value: typeof hold) { hold = value },
    set fail(value: typeof fail) { fail = value },
    release(call: string) { const resolve = held.get(call); held.delete(call); resolve?.() },
    releaseAll() { hold = () => false; for (const resolve of held.values()) resolve(); held.clear() },
    emit(event_type: string, agent_id: string, payload: Record<string, unknown> = {}, loop?: string) {
      onEvent({ cursor: ++cursor, event: { seq: cursor, event_type, agent_id, timestamp: Date.now(), source: 'test', payload, ...(loop ? { loop } : {}) } })
    },
  }
}

const task = (id: string) => ({ id, tool: 'msg_send', args: '{}', status: 'pending_approval', created_at: 1 })

let store: TuiStore
let daemon: ReturnType<typeof fakeDaemon>
afterEach(() => { daemon.releaseAll(); store.stop() })

function setup(count: number, options: Partial<Parameters<typeof createTuiStore>[0]> = {}) {
  daemon = fakeDaemon(count)
  store = createTuiStore({ client: daemon.client, clientSessions: false, ...options })
}

const agent = (n: number) => store.getState().agents[`id-${n}`]

describe('fleet refresh', () => {
  it('reads 60 agents through the cap and applies the answers in few state changes', async () => {
    setup(60)
    let notifications = 0
    store.subscribe(() => { notifications++ })
    await store.actions.refreshAgents()
    for (const what of ['status', 'loops', 'tasks', 'asks', 'config']) expect(daemon.calls.filter(c => c.startsWith(`${what} `))).toHaveLength(60)
    // The selected agent's history is asked for at once, beside the capped reads.
    expect(daemon.peak).toBeLessThanOrEqual(MAX_BACKGROUND_READS + 1)
    expect(notifications).toBeLessThan(60)
    expect(store.getState().agentOrder.every(id => store.getState().agents[id].status && store.getState().agents[id].config && store.getState().agents[id].loops)).toBe(true)
  })

  it('asks for the requested agent first, then approvals of every agent before the rest', async () => {
    setup(30, { initialAgent: { identifier: 'agent-30' } })
    daemon.tasks['id-29'] = [task('t1')]
    await store.actions.refreshAgents()
    expect(daemon.calls.slice(0, 2)).toEqual(['roster', 'history id-30'])
    const firstOther = daemon.calls.findIndex(c => c !== 'roster' && !c.endsWith(' id-30'))
    expect(daemon.calls.slice(0, firstOther)).toEqual(expect.arrayContaining(['tasks id-30', 'status id-30', 'loops id-30', 'config id-30']))
    const lastTasks = daemon.calls.findLastIndex(c => c.startsWith('tasks '))
    expect(daemon.calls.slice(firstOther, lastTasks).every(c => /^(tasks|asks) /.test(c) || c.endsWith(' id-30'))).toBe(true)
    expect(agent(29).pendingTasks.map(t => t.id)).toEqual(['t1'])
  })

  it('opens an agent, approves and sends while every background slot is stuck', async () => {
    setup(30)
    daemon.tasks['id-20'] = [task('t1')]
    daemon.hold = call => !call.startsWith('history ') && !call.endsWith(' id-20')
    const refresh = store.actions.refreshAgents()
    await until(() => daemon.calls.filter(c => c.startsWith('tasks ')).length >= 4)
    store.actions.selectAgent('id-20')
    await until(() => store.getState().transcripts[transcriptKey('id-20', 'main')]?.loaded === true)
    expect(await store.actions.sendChat('hello')).toBe(true)
    await store.actions.resolveTask('id-20', 't1', 'approve')
    expect(daemon.calls).toContain('resolve id-20')
    expect(agent(20).pendingTasks).toEqual([])
    daemon.releaseAll()
    await refresh
  })

  it('keeps an event that arrived while an older read was under way', async () => {
    setup(1)
    daemon.tasks['id-1'] = [task('t1'), task('t3')]
    await store.start()
    daemon.hold = () => true
    const refresh = store.actions.refreshAgents()
    await until(() => daemon.calls.filter(c => c === 'loops id-1').length === 2)
    daemon.emit('agent.state.changed', 'id-1', { state: 'thinking' })
    daemon.emit('agent.state.changed', 'id-1', { state: 'tool_use' }, 'critic')
    daemon.emit('hil.requested', 'id-1', { task_id: 't2', tool: 'msg_send' })
    daemon.emit('hil.resolved', 'id-1', { task_id: 't1' })
    await until(() => agent(1).executorState === 'thinking')
    daemon.tasks['id-1'] = [task('t3'), task('t2')]
    daemon.release('tasks id-1')
    await until(() => daemon.calls.filter(c => c === 'asks id-1').length === 2)
    daemon.releaseAll()
    const wrong: string[] = []
    store.subscribe(() => {
      if (agent(1).executorState !== 'thinking') wrong.push('status')
      if (agent(1).loops?.[1].info.status !== 'running') wrong.push('loops')
      if (agent(1).pendingTasks.map(t => t.id).join() !== 't3,t2') wrong.push('approvals')
    })
    await refresh
    expect(wrong).toEqual([])
    expect(agent(1).status?.runtimeState).toBe('idle')
  })

  it('applies an answer before the events of the same frame', async () => {
    setup(1)
    await store.start()
    daemon.hold = call => call === 'status id-1'
    const refresh = store.actions.refreshAgent('id-1')
    await until(() => daemon.calls.filter(c => c === 'status id-1').length === 2)
    // Applied at once, so the answer and the next event share the following frame.
    daemon.emit('llm.completed', 'id-1')
    await tick(5)
    daemon.releaseAll()
    // The answer is in (microtasks only: no frame in between).
    for (let i = 0; i < 20; i++) await Promise.resolve()
    daemon.emit('agent.state.changed', 'id-1', { state: 'thinking' })
    await refresh
    expect(agent(1).executorState).toBe('thinking')
  })

  it('ignores a read that was overtaken by a later one', async () => {
    setup(1)
    await store.actions.refreshAgents()
    daemon.tasks['id-1'] = [task('t1')]
    daemon.hold = call => call === 'tasks id-1'
    const older = store.actions.refreshHil('id-1')
    daemon.hold = () => false
    await store.actions.resolveTask('id-1', 't1', 'approve')
    daemon.releaseAll()
    await older
    expect(agent(1).pendingTasks).toEqual([])
  })

  it('reads only the agent that was loaded', async () => {
    setup(20)
    await store.start()
    daemon.calls.length = 0
    daemon.emit('agent.loaded', 'id-7')
    await until(() => daemon.calls.includes('config id-7'))
    await tick(50)
    expect([...new Set(daemon.calls.map(c => c.split(' ')[1]).filter(Boolean))]).toEqual(['id-7'])
    daemon.calls.length = 0
    await store.actions.refreshAgents(['id-3'])
    expect([...new Set(daemon.calls.map(c => c.split(' ')[1]).filter(Boolean))]).toEqual(['id-3'])
  })

  it.each(['status', 'loops', 'tasks', 'asks', 'config'])('reads an agent whose %s could not be read again when another agent loads', async what => {
    setup(3)
    daemon.tasks['id-2'] = [task('t1')]
    daemon.fail = call => call === `${what} id-2`
    await store.start()
    const readsOf = (n: number) => daemon.calls.filter(c => c === `${what} id-${n}`).length
    expect([readsOf(1), readsOf(2), readsOf(3)]).toEqual([1, 1, 1])
    // It fails once more, then answers, then is not asked for any more.
    await store.actions.refreshAgents(['id-3'])
    expect([readsOf(1), readsOf(2), readsOf(3)]).toEqual([1, 2, 2])
    daemon.fail = () => false
    await store.actions.refreshAgents(['id-3'])
    expect(agent(2)).toMatchObject({ status: { id: 'id-2' }, config: { name: 'id-2' }, pendingTasks: [{ id: 't1' }] })
    expect(agent(2).loops).toHaveLength(2)
    expect(agent(2).error ?? agent(2).loopsError).toBeFalsy()
    await store.actions.refreshAgents(['id-3'])
    expect([readsOf(1), readsOf(2), readsOf(3)]).toEqual([1, 3, 4])
  })

  it('reads an agent again whose approvals failed after they had been read', async () => {
    setup(2)
    await store.start()
    daemon.tasks['id-1'] = [task('t1')]
    daemon.fail = call => call === 'tasks id-1'
    await store.actions.refreshHil('id-1')
    daemon.fail = () => false
    await store.actions.refreshAgents(['id-2'])
    expect(agent(1).pendingTasks.map(t => t.id)).toEqual(['t1'])
  })

  it('drops what the previous daemon still answers after a switch', async () => {
    setup(1)
    const previous = daemon
    previous.states['id-1'] = 'error'
    previous.tasks['id-1'] = [task('old')]
    previous.hold = () => true
    const reads = [store.actions.refreshAgent('id-1'), store.background('id-1', 'extra', async client => {
      await client.status('extra')
      return { type: 'agent/error', agentId: 'id-1', error: 'from the previous daemon' }
    })]
    await until(() => previous.calls.includes('status extra'))
    const next = fakeDaemon(1)
    Object.assign(previous.client, { withBaseUrl: () => Object.assign(next.client, { baseUrl: 'http://127.0.0.1:47391' }) })
    expect(await store.actions.setDaemonUrl('http://127.0.0.1:47391')).toBe(true)
    previous.releaseAll()
    await Promise.all(reads)
    await tick(50)
    expect(agent(1)).toMatchObject({ status: { runtimeState: 'idle' }, pendingTasks: [] })
    expect(agent(1).error).toBeFalsy()
  })
})

describe('refresh queue', () => {
  it('shares a waiting read, promotes an agent, frees slots after a reconnect and settles on clear', async () => {
    const queue = createRefreshQueue(1)
    const ran: string[] = []
    const job = (name: string) => async () => { ran.push(name) }
    void queue.add('id-1', 'stuck', () => new Promise(() => {}))
    const shared = queue.add('id-2', 'status', job('id-2'))
    expect(queue.add('id-2', 'status', job('again'))).toBe(shared)
    void queue.add('id-3', 'status', job('id-3'))
    void queue.add('id-4', 'hil', job('id-4 urgent'), true)
    queue.promote('id-3')
    expect(ran).toEqual([])
    queue.releaseSlots()
    await shared
    expect(ran).toEqual(['id-3', 'id-4 urgent', 'id-2'])
    void queue.add('id-1', 'stuck', () => new Promise(() => {}))
    const dropped = queue.add('id-2', 'status', job('dropped'))
    queue.clear()
    await dropped
    expect(ran).not.toContain('dropped')
  })
})
