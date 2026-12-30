/**
 * The phone's details drawer stays mounted when closed, to keep unsaved forms.
 * Closed, its panels read nothing; opened, they read once.
 */
import React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../../src/shared/constants/adf-defaults'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'
import { useAgentStore } from '../../../src/renderer/stores/agent.store'
import { useCompactNavigationStore } from '../../../src/renderer/stores/compact-navigation.store'
import { useDocumentStore } from '../../../src/renderer/stores/document.store'
import { useAppStore } from '../../../src/renderer/stores/app.store'
import { useInboxStore } from '../../../src/renderer/stores/inbox.store'
// The dock loads them on demand: loaded here, outside a test's time.
import '../../../src/renderer/components/agent/overview/AgentOverview'
import '../../../src/renderer/components/inbox/InboxPanel'
import { RightDock } from '../../../src/renderer/components/layout/RightDock'
import { mount, type Mounted } from './support/host-render'
import { stubPanelWindow } from './support/panel-window'

vi.mock('../../../src/renderer/components/layout/StatusBar', () => ({ StatusBar: () => null }))
vi.mock('../../../src/renderer/components/agent/overview/OverviewOrbital', () => ({ OverviewOrbital: () => null }))
// The in-memory renderer has no layout: a fixed viewport for the message list.
vi.mock('@tanstack/react-virtual', async (importOriginal) => {
  const real = await importOriginal<typeof import('@tanstack/react-virtual')>()
  return { useVirtualizer: (options: Parameters<typeof real.useVirtualizer>[0]) => real.useVirtualizer({
    ...options, observeElementRect: (_, update) => update({ width: 320, height: 480 }), observeElementOffset: () => {},
  }) }
})
;(globalThis as { React?: typeof React }).React = React

const config = { ...(JSON.parse(JSON.stringify(DEFAULT_AGENT_CONFIG)) as AgentConfig), id: 'agent-1', name: 'agent-1' }
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms))
let calls: string[]
let polls: Array<() => void>
let changed: Array<(event: { scope: string }) => void>
let dock: Mounted

/** What is read since the last look. */
const reads = () => calls.splice(0).sort()
const drawer = async (open: boolean) => { useCompactNavigationStore.setState({ panel: open ? 'details' : null }); await settle() }
const turn = async () => {
  for (const state of ['active', 'idle'] as const) { useAgentStore.getState().setState(state); await settle() }
}

beforeEach(() => {
  calls = []
  polls = []
  changed = []
  const read = (name: string, answer: unknown) => async (_: unknown, opts?: { force?: boolean }) => { calls.push(opts?.force ? `${name} fresh` : name); return answer }
  stubPanelWindow({
    getAgentVitals: read('vitals', null), getAgentActivity: read('activity', null), getTasks: read('tasks', { tasks: [] }),
    getInbox: read('inbox', { inbox: { messages: [], hasMore: false } }), getOutbox: async () => ({ outbox: { count: 0, messages: [] } }),
    getTimers: async () => ({ timers: [] }), computeStatus: async () => ({}),
    onWorkspaceDataChanged: (cb: (event: { scope: string }) => void) => { changed.push(cb); return () => { changed = changed.filter((c) => c !== cb) } },
  })
  vi.stubGlobal('setInterval', (tick: () => void, ms: number) => { if (ms === 10_000) polls.push(tick); return tick })
  vi.stubGlobal('clearInterval', (tick: () => void) => { polls = polls.filter((p) => p !== tick) })
  vi.stubGlobal('getComputedStyle', () => ({ paddingTop: '0', paddingBottom: '0' }))
  useDocumentStore.getState().setFilePath('/agents/agent-1.adf', 'local')
  useAgentStore.getState().setConfig(config)
  useAgentStore.getState().setState('idle')
})
afterEach(() => {
  expect(dock.errors).toEqual([])
  dock.unmount()
  useAgentStore.getState().reset()
  useDocumentStore.getState().reset()
  useCompactNavigationStore.setState({ panel: null, rightPanel: 'overview' })
  vi.unstubAllGlobals()
})

it('the overview: no read while closed, one of each when opened, fresh after a turn', async () => {
  useCompactNavigationStore.setState({ panel: 'details', rightPanel: 'overview' })
  dock = mount(<RightDock compact />)
  await vi.waitFor(() => expect(calls).not.toEqual([]))
  await settle()
  expect(reads()).toEqual(['activity', 'tasks', 'vitals'])
  expect(polls).toHaveLength(3)
  polls.forEach((tick) => tick())
  expect(reads()).toEqual(['activity', 'vitals'])
  await turn()
  expect(reads()).toEqual(['activity fresh', 'vitals fresh'])

  await drawer(false)
  expect(polls).toEqual([])
  await turn()
  changed.forEach((cb) => cb({ scope: 'tasks' }))
  await settle(300)
  expect(reads()).toEqual([])

  await drawer(true)
  expect(reads()).toEqual(['activity fresh', 'tasks', 'vitals fresh'])
  expect(polls).toHaveLength(3)

  // The config alone changed while it was closed.
  await drawer(false)
  useAgentStore.getState().setConfig({ ...config, description: 'new' })
  await settle(300)
  expect(reads()).toEqual([])
  await drawer(true)
  expect(reads()).toEqual(['activity fresh', 'tasks', 'vitals fresh'])
  expect(dock.text()).toContain('new')

  // Nothing happened while it was closed: the cached read.
  await drawer(false)
  await drawer(true)
  expect(reads()).toEqual(['activity', 'tasks', 'vitals'])
})

it('the overview does not render for each log entry while closed', async () => {
  useCompactNavigationStore.setState({ panel: 'details', rightPanel: 'overview' })
  dock = mount(<RightDock compact />)
  await vi.waitFor(() => expect(calls).not.toEqual([]))
  await settle()
  await drawer(false)
  const call = () => useAgentStore.getState().addLogEntry({ id: 't1', type: 'tool_call', content: '', timestamp: 1, metadata: { name: 'fs_read' } } as never)
  useAgentStore.getState().setState('active')
  await settle()
  const shown = dock.text()
  call()
  await settle()
  expect(dock.text()).toBe(shown)
  await drawer(true)
  expect(dock.text()).toContain('Reading a file')
})

it('the desktop dock reads whatever the phone navigation says', async () => {
  useAppStore.setState({ rightPanel: 'overview', showMeshGraph: false })
  dock = mount(<RightDock />)
  await vi.waitFor(() => expect(calls).not.toEqual([]))
  await settle()
  expect(reads()).toEqual(['activity', 'tasks', 'vitals'])
  await turn()
  expect(reads()).toEqual(['activity fresh', 'vitals fresh'])
  expect(polls).toHaveLength(3)
})

it('the inbox: messages that arrive while closed are read once, when opened', async () => {
  useInboxStore.setState({ counts: { unread: 1, read: 0, archived: 0 }, countStatus: 'ready' })
  useCompactNavigationStore.setState({ panel: 'details', rightPanel: 'inbox' })
  dock = mount(<RightDock compact />)
  await vi.waitFor(() => expect(calls).not.toEqual([]))
  await settle()
  reads()
  await drawer(false)
  for (let i = 0; i < 3; i++) { changed.forEach((cb) => cb({ scope: 'inbox' })); await settle() }
  expect(reads()).toEqual([])
  await drawer(true)
  expect(reads()).toEqual(['inbox'])
})
