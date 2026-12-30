import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createAgentEventHandler } from '../../../src/renderer/hooks/useAgent'
import { selectLoopSlice, useAgentStore } from '../../../src/renderer/stores/agent.store'
import type { AgentExecutionEvent } from '../../../src/shared/types/ipc.types'

beforeEach(() => {
  vi.stubGlobal('window', { adfApi: new Proxy({}, { get: () => async () => ({}) }) })
  useAgentStore.getState().reset()
})
afterEach(() => vi.unstubAllGlobals())

const event = (type: AgentExecutionEvent['type'], payload: unknown, loop?: string): AgentExecutionEvent => ({ type, payload, timestamp: 5, loop })
const writing = (loop?: string) => selectLoopSlice(useAgentStore.getState(), loop).writingCall

it('holds the call the model writes, per loop, until its row or anything else of the turn comes', () => {
  const handle = createAgentEventHandler()
  handle(event('tool_call_writing', { name: 'fs_write' }))
  handle(event('tool_call_writing', { name: 'fs_read' }, 'critic'))
  expect(writing()).toEqual({ tool: 'fs_write', since: 5 })

  handle({ ...event('tool_call_writing', { name: 'fs_write', input: { path: 'fox.md' } }), timestamp: 9 })
  expect(writing()).toEqual({ tool: 'fs_write', since: 5, input: { path: 'fox.md' } })

  handle(event('context_injected', { category: 'injected', content: 'x' }))
  expect(writing()).not.toBeNull()
  handle(event('tool_call_start', { name: 'fs_write', input: {}, id: 'c' }))
  expect(writing()).toBeNull()
  expect(writing('critic')).toEqual({ tool: 'fs_read', since: 5 })

  handle(event('state_changed', { state: 'idle' }, 'critic'))
  expect(writing('critic')).toBeNull()
})
