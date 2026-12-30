import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAgentEventHandler } from '../../../src/renderer/hooks/useAgent'
import { useAgentStore, type AgentLogEntry } from '../../../src/renderer/stores/agent.store'
import { compactsBetweenTurns } from '../../../src/renderer/utils/loop-activity'
import { formatWorked, longTurns } from '../../../src/renderer/utils/turn-times'

const row = (id: string, type: AgentLogEntry['type'], seconds: number, metadata?: Record<string, unknown>): AgentLogEntry =>
  ({ id, type, content: '', timestamp: 1_000_000 + seconds * 1000, metadata })
const call = (id: string, seconds: number, name = 'fs_read') => row(id, 'tool_call', seconds, { name })
const seconds = (log: AgentLogEntry[], running = false) =>
  Object.fromEntries([...longTurns(log, running)].map(([id, ms]) => [id, ms / 1000]))

it('times a turn from its message to its last row, only over a minute', () => {
  const log = [row('u1', 'user', 0), call('c', 5), row('r', 'tool_result', 100), row('a1', 'text', 197), row('u2', 'user', 900), row('a2', 'text', 960)]
  expect(seconds(log)).toEqual({ a1: 197 })
})

it('says nothing while the turn runs', () => {
  const log = [row('u', 'user', 0), row('a', 'text', 120)]
  expect(seconds(log, true)).toEqual({})
  expect(seconds(log)).toEqual({ a: 120 })
})

it('goes on over a message read within the turn, not over one sent after it ended', () => {
  const during = [row('u1', 'user', 0), call('c', 50), row('r', 'tool_result', 70), row('u2', 'user', 70.5), row('a', 'text', 100)]
  expect(seconds(during)).toEqual({ a: 100 })
  const after = [row('u1', 'user', 0), call('c', 50, 'sys_set_state'), row('r', 'tool_result', 70), row('u2', 'user', 70.5), row('a', 'text', 100)]
  expect(seconds(after)).toEqual({ c: 70 })
})

it('leaves out the time the agent waited for an answer', () => {
  const log = [row('u', 'user', 0), call('q', 10, 'ask'), row('r', 'tool_result', 3610), row('a', 'text', 3620)]
  expect(seconds(log)).toEqual({})
})

it('gives no time when the start of the turn is not in the log', () => {
  expect(seconds([row('s', 'compaction', 0), row('a', 'text', 500)])).toEqual({})
  expect(seconds([row('a', 'text', 500)])).toEqual({})
})

it('leaves rows that came after the turn out of it', () => {
  const turn = [row('u', 'user', 0), row('a', 'text', 5)]
  for (const later of [row('x', 'system', 18_000), row('x', 'error', 18_000), row('x', 'context', 18_000, { category: 'owner_command' })]) {
    expect(seconds([...turn, later])).toEqual({})
  }
  expect(seconds([row('u', 'user', 0), row('a', 'text', 100), row('x', 'system', 18_000)])).toEqual({ a: 100 })
})

it('ends a turn with its own error', () => {
  const log = [row('u', 'user', 0), call('c', 5), row('x', 'error', 100, { seq: 4 }), row('a', 'text', 18_000)]
  expect(seconds(log)).toEqual({ x: 100 })
})

describe('a watched turn', () => {
  const handle = createAgentEventHandler()
  const state = (value: string, at: number) => handle({ type: 'state_changed', payload: { state: value }, timestamp: at })
  beforeEach(() => {
    vi.stubGlobal('window', { adfApi: new Proxy({}, { get: () => async () => ({}) }) })
    useAgentStore.getState().reset()
  })
  afterEach(() => { vi.unstubAllGlobals() })
  const times = () => [...longTurns(useAgentStore.getState().log, false)]

  it('keeps its time when its history was compacted', () => {
    state('thinking', 1_000)
    state('tool_use', 50_000)
    useAgentStore.getState().setLog([row('s', 'compaction', 0), row('a', 'text', 1)])
    state('idle', 198_000)
    expect(times()).toEqual([['a', 197_000]])
    expect(useAgentStore.getState().workingSince).toBeNull()
  })

  it('counts from the message when the view opened in the middle of the turn', () => {
    const open = (log: AgentLogEntry[]) => {
      useAgentStore.getState().setLog(log)
      useAgentStore.getState().setState('thinking')
      useAgentStore.getState().setWorkingSince(0)
      state('tool_use', 1_290_000)
      state('idle', 1_301_000)
    }
    open([row('u', 'user', 0), row('a', 'text', 300)])
    expect(times()).toEqual([['a', 301_000]])
    open([row('a', 'text', 300)])
    expect(times()).toEqual([])
  })

  it('goes by the clock of the runtime, not of this device', () => {
    useAgentStore.getState().setLog([row('u', 'user', -180)])
    state('thinking', 1_000_000)
    useAgentStore.getState().addLogEntry(row('a', 'text', 5))
    state('idle', 1_005_000)
    expect(times()).toEqual([])
  })

  it('is one turn over a message sent while it works', () => {
    const { addLogEntry } = useAgentStore.getState()
    addLogEntry(row('u1', 'user', 0))
    state('thinking', 1_000_000)
    addLogEntry(call('c', 20))
    addLogEntry(row('u2', 'user', 80))
    expect([...longTurns(useAgentStore.getState().log, true)]).toEqual([])
    addLogEntry(row('r', 'tool_result', 100))
    addLogEntry(row('a', 'text', 200))
    state('idle', 1_200_000)
    expect(times()).toEqual([['a', 200_000]])
    addLogEntry(row('u3', 'user', 300))
    expect(useAgentStore.getState().log.at(-1)?.metadata?.duringTurn).toBeUndefined()
  })

  it('leaves no compaction behind when the agent is turned off during it', () => {
    const store = useAgentStore.getState()
    store.setState('idle')
    store.addLogEntry(row('n', 'context', 0, { category: 'status' }))
    store.updateEntryAt(0, (entry) => { entry.content = 'Compacting conversation history...' })
    expect(compactsBetweenTurns(useAgentStore.getState())).toBe(true)
    store.setState('off')
    store.setState('idle')
    expect(compactsBetweenTurns(useAgentStore.getState())).toBe(false)
  })

  it('leaves nothing for the next turn when a stop ends its events', () => {
    state('thinking', 1_000)
    handle({ type: 'state_changed', payload: { state: 'thinking' }, timestamp: 1_000, loop: 'side' })
    useAgentStore.getState().setState('off')
    expect(useAgentStore.getState().sideLoops.side.workingSince).toBeNull()
    useAgentStore.getState().setLog([row('u', 'user', 40_000), row('a', 'text', 40_005)])
    state('thinking', 41_000_000)
    state('idle', 41_005_000)
    expect(times()).toEqual([])
  })

  it('keeps its time when the agent turned itself off', () => {
    state('thinking', 1_000)
    useAgentStore.getState().setLog([row('s', 'compaction', 0), row('a', 'text', 1)])
    handle({ type: 'turn_complete', payload: { content: [{ type: 'text', text: 'done' }], targetState: 'off' }, timestamp: 198_000 })
    state('off', 198_100)
    expect(times()).toEqual([['a', 197_000]])
  })
})

it.each([[61_000, '1 m 1 s'], [197_000, '3 m 17 s'], [3_720_000, '1 h 2 m']])('writes %i ms as %s', (ms, text) => {
  expect(formatWorked(ms)).toBe(text)
})
