import { expect, it, vi } from 'vitest'
import { createAgentEventHandler } from '../../../src/renderer/hooks/useAgent'
import { useAgentStore, type AgentLogEntry } from '../../../src/renderer/stores/agent.store'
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

it('keeps the time of a watched turn whose history was compacted', () => {
  vi.stubGlobal('window', { adfApi: new Proxy({}, { get: () => async () => ({}) }) })
  try {
    const store = useAgentStore.getState()
    store.reset()
    const handle = createAgentEventHandler()
    const state = (value: string, at: number) => handle({ type: 'state_changed', payload: { state: value }, timestamp: at })
    state('thinking', 1_000)
    state('tool_use', 50_000)
    useAgentStore.getState().setLog([row('s', 'compaction', 0), row('a', 'text', 1)])
    state('idle', 198_000)
    expect([...longTurns(useAgentStore.getState().log, false)]).toEqual([['a', 197_000]])
    expect(useAgentStore.getState().workingSince).toBeNull()
  } finally {
    vi.unstubAllGlobals()
  }
})

it.each([[61_000, '1 m 1 s'], [197_000, '3 m 17 s'], [3_720_000, '1 h 2 m']])('writes %i ms as %s', (ms, text) => {
  expect(formatWorked(ms)).toBe(text)
})
