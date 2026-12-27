/**
 * What is typed in a dock panel belongs to the opened document. The real dock
 * with its panels, and the open agent switched as openFile does it.
 */
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RightDock } from '../../../src/renderer/components/layout/RightDock'
import { unsavedDrafts } from '../../../src/renderer/hooks/useDraft'
import { useAgentStore } from '../../../src/renderer/stores/agent.store'
import { useAppStore } from '../../../src/renderer/stores/app.store'
import { useDocumentStore } from '../../../src/renderer/stores/document.store'
import { beginAgentSwitch, endAgentSwitch } from '../../../src/renderer/stores/editor-tabs.store'
import { useFailureNoticesStore } from '../../../src/renderer/stores/failure-notices.store'
import { agentFileMoved } from '../../../src/renderer/utils/agent-file-moved'
import { changeAgentConfig } from '../../../src/renderer/utils/edit-conflict'
import { DEFAULT_AGENT_CONFIG } from '../../../src/shared/constants/adf-defaults'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'
import { mount, type HostNode, type Mounted } from './support/host-render'
import { stubPanelWindow } from './support/panel-window'

// Vitest compiles JSX with the classic runtime (the renderer build uses the automatic one).
;(globalThis as { React?: typeof React }).React = React

const SECRET = 'sk-secret-of-a'
let calls: unknown[][]
let dock: Mounted

const settle = () => new Promise((r) => setTimeout(r, 20))
const notices = () => useFailureNoticesStore.getState().notices.map((n) => n.text)
const config = { ...(JSON.parse(JSON.stringify(DEFAULT_AGENT_CONFIG)) as AgentConfig), id: 'same-id' }
const field = (placeholder: string): HostNode | undefined => dock.find((n) => n.type === 'input' && String(n.props.placeholder).includes(placeholder))[0]
const button = (label: string): HostNode | undefined => dock.find((n) => n.type === 'button' && (n.props.title === label || n.children.some((c) => c.text === label || c.text === `+ ${label}`)))[0]
const press = async (label: string) => { (button(label)!.props.onClick as () => void)(); await settle() }
const type = async (n: HostNode, value: string) => { (n.props.onChange as (e: unknown) => void)({ target: { value } }); await settle() }

async function open(file: string) {
  beginAgentSwitch()
  useAgentStore.getState().reset()
  useDocumentStore.getState().setFilePath(file, 'local')
  useAgentStore.getState().setConfig(config)
  endAgentSwitch()
  await settle()
}
async function show(tab: () => void, label: string) {
  tab()
  dock = mount(<RightDock />)
  // The panels are loaded on demand.
  await vi.waitFor(() => { if (!button(label)) throw new Error(`no ${label} in ${dock.text()} ${String(dock.errors)}`) }, 3000)
}

beforeEach(async () => {
  calls = []
  const record = (name: string, answer: unknown) => async (...args: unknown[]) => { calls.push([name, useDocumentStore.getState().filePath, ...args]); return answer }
  stubPanelWindow({
    getInternalFiles: async () => ({ files: [] }), listLocalTables: async () => ({ tables: [] }), getTimers: async () => ({ timers: [] }),
    getDid: async () => ({ did: null }), listIdentityEntries: async () => ({ entries: [] }), checkPassword: async () => ({ needsPassword: false }),
    getAgentAttestations: async () => ({ attestations: [] }), getAgentConfig: async () => config, getEnvelopeStatus: async () => ({ success: false }),
    uploadFile: record('uploadFile', { success: true }), setIdentity: record('setIdentity', { success: true }), addTimer: record('addTimer', { success: true }),
  })
  useFailureNoticesStore.setState({ notices: [] })
  await open('/agents/a.adf')
})
afterEach(() => {
  dock?.unmount()
  useAgentStore.getState().reset()
  useDocumentStore.getState().reset()
  vi.unstubAllGlobals()
})

const identity = () => { useAppStore.getState().setRightPanel('agent'); useAppStore.getState().setAgentSubTab('identity') }
async function typeKey() {
  await press('Add Key')
  await type(field('e.g. provider')!, 'openai')
  await type(field('Secret value')!, SECRET)
  expect(dock.find((n) => n.props.value === SECRET)).toHaveLength(1)
}

describe('another agent is opened, a copy with the same agent id', () => {
  it('a typed key is dropped, is in no notice, and cannot be stored in the new agent', async () => {
    await show(identity, 'Add Key')
    await typeKey()
    await open('/agents/b.adf')
    expect(dock.find((n) => n.props.value === SECRET || n.props.value === 'openai')).toEqual([])
    expect(button('Add Key')).toBeDefined()
    expect(calls).toEqual([])
    expect(notices()).toEqual(['a: new key not saved'])
  })

  it('a new file name is not created in the new agent', async () => {
    await show(() => useAppStore.getState().setRightPanel('files'), 'New file')
    await press('New file')
    await type(field('path/to/file.txt')!, 'notes/a.md')
    await open('/agents/b.adf')
    expect(field('path/to/file.txt')).toBeUndefined()
    expect(calls).toEqual([])
    expect(notices()).toEqual(['a: new file "notes/a.md" not saved'])
  })

  it('a timer form is not in the new agent', async () => {
    await show(() => { useAppStore.getState().setRightPanel('agent'); useAppStore.getState().setAgentSubTab('timers') }, '+ Add Timer')
    await press('+ Add Timer')
    const delay = (value: string) => dock.find((n) => n.type === 'input' && n.props.type === 'number' && n.props.value === value)
    await type(delay('5')[0], '77')
    expect(delay('77')).toHaveLength(1)
    await open('/agents/b.adf')
    expect(delay('77')).toEqual([])
    expect(notices()).toEqual(['a: timer not saved'])
  })
})

it.each([['new', undefined], ['stored', { mode: 'interval', every_ms: 90_000, max_runs: 3 }]])('a %s timer whose dialog was only opened is no unsaved change', async (_, schedule) => {
  const timer = { id: 1, next_wake_at: 1, scope: ['agent'], payload: 'p', run_count: 0, created_at: 1, schedule }
  Object.assign(window.adfApi, { getTimers: async () => ({ timers: schedule ? [timer] : [] }) })
  vi.stubGlobal('IntersectionObserver', class { constructor(private seen: (entries: unknown[]) => void) {} observe() { this.seen([{ isIntersecting: true }]) } disconnect() {} })
  await show(() => { useAppStore.getState().setRightPanel('agent'); useAppStore.getState().setAgentSubTab('timers') }, '+ Add Timer')
  if (schedule) {
    const row = () => dock.find((n) => n.props['aria-label'] === 'Timer 1')[0]
    await vi.waitFor(() => { if (!row()) throw new Error('no timer') }, 3000)
    ;(row().props.onClick as () => void)()
    await settle()
    expect(dock.text()).toContain('Edit Timer')
  } else await press('+ Add Timer')
  // The dialog takes the timer's values just after it opens.
  await vi.waitFor(() => expect(unsavedDrafts().names).toEqual([]), 3000)
  await type(dock.find((n) => n.props.id === 'timer-payload')[0], 'typed')
  expect(unsavedDrafts().names).toEqual(['timer'])
})

it('a key is not stored while another agent is being opened', async () => {
  await show(identity, 'Add Key')
  await typeKey()
  // Main has the other agent already; the panel still shows this one.
  beginAgentSwitch()
  await press('Save')
  endAgentSwitch()
  expect(calls).toEqual([])
  expect(notices()).toEqual(['New key not saved: Another agent was opened.'])
})

it('files still being read when another agent is opened are not added to it', async () => {
  await show(() => useAppStore.getState().setRightPanel('files'), 'New file')
  let read!: () => void
  const file = (name: string, content: Promise<ArrayBuffer>) => ({ name, type: 'text/plain', arrayBuffer: () => content })
  const drop = dock.find((n) => typeof n.props.onDrop === 'function')[0]
  ;(drop.props.onDrop as (e: unknown) => void)({
    preventDefault() {},
    dataTransfer: { items: [], files: [file('one.txt', Promise.resolve(new ArrayBuffer(1))), file('two.txt', new Promise((r) => { read = () => r(new ArrayBuffer(1)) }))] },
  })
  await settle()
  await open('/agents/b.adf')
  read()
  await settle()
  expect(calls.map((c) => c.slice(0, 3))).toEqual([['uploadFile', '/agents/a.adf', 'one.txt']])
  expect(notices()).toEqual(['Files from "two.txt" on not saved: Another agent was opened.'])
})

it('a rename keeps what is typed, in the panel and in the composers of the agent', async () => {
  await show(identity, 'Add Key')
  await typeKey()
  const store = useDocumentStore.getState()
  store.setDraftInput('/agents/a.adf', 'main')
  store.setDraftInput('/agents/a.adf#loop:side', 'side')
  store.setDraftInput('/agents/a.adfx', 'other')
  agentFileMoved('/agents/a.adf', '/agents/c.adf', 'local')
  await settle()
  expect(dock.find((n) => n.props.value === SECRET)).toHaveLength(1)
  expect(useDocumentStore.getState()).toMatchObject({
    filePath: '/agents/c.adf', draftInputs: { '/agents/c.adf': 'main', '/agents/c.adf#loop:side': 'side', '/agents/a.adfx': 'other' },
  })
  expect(Object.keys(useDocumentStore.getState().draftInputs)).toHaveLength(3)
})

it('a one-shot config change that read one agent is not written to the next', async () => {
  let answer!: (value: unknown) => void
  stubPanelWindow({
    getAgentConfigWithRevision: () => new Promise((r) => { answer = r }),
    setAgentConfig: async (next: AgentConfig) => { calls.push(['setAgentConfig', next]); return { success: true } },
  })
  const change = changeAgentConfig<AgentConfig>((c) => ({ ...c, description: 'for a' }))
  await open('/agents/b.adf')
  answer({ config, revision: 5 })
  expect(await change).toBeNull()
  expect(calls).toEqual([])
  expect(notices()).toEqual(['Settings not saved: Another agent was opened.'])
})
