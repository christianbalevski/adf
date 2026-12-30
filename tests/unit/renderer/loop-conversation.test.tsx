import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../../src/shared/constants/adf-defaults'
import { useAgentStore, type AgentLogEntry } from '../../../src/renderer/stores/agent.store'
import { useDocumentStore } from '../../../src/renderer/stores/document.store'
import { useMessageQueueStore, MAX_AUTOMATIC_SENDS } from '../../../src/renderer/stores/message-queue.store'
import { useCompactNavigationStore } from '../../../src/renderer/stores/compact-navigation.store'
import { AgentLoop, LogEntryRow } from '../../../src/renderer/components/agent/AgentLoop'
import { ELEMENT_METHODS, mount, settle } from './support/host-render'
import { stubPanelWindow } from './support/panel-window'

// Render the surrounding turn, without the DOM markdown highlighter.
vi.mock('../../../src/renderer/components/agent/MarkdownEntry', () => ({ MarkdownEntry: ({ content }: { content: string }) => content }))
;(globalThis as { React?: typeof React }).React = React

afterEach(() => {
  useAgentStore.getState().reset()
  useDocumentStore.getState().reset()
  useMessageQueueStore.setState({ queues: {} })
  Reflect.deleteProperty(ELEMENT_METHODS, 'style')
  vi.unstubAllGlobals()
})

function stubComposer(api: Record<string, unknown>) {
  stubPanelWindow(api)
  vi.stubGlobal('getComputedStyle', () => ({ lineHeight: '24px' }))
  Object.assign(ELEMENT_METHODS, { style: {} })
}

it('the phone offers Add in Agent actions only while there are no files or loops to switch', async () => {
  const config = structuredClone(DEFAULT_AGENT_CONFIG)
  const save = vi.fn(async () => ({ success: true }))
  stubComposer({ platform: 'web', getAgentConfigWithRevision: async () => ({ config, revision: 2 }), setAgentConfig: save })
  window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} } as unknown as MediaQueryList)
  useDocumentStore.getState().setFilePath('/agents/Atlas.adf', 'local')
  useAgentStore.getState().setConfig(config)
  const chat = mount(<AgentLoop />)
  const add = () => useCompactNavigationStore.getState().addInnerLoop
  const toolbar = () => chat.find(node => node.props.className === 'phone-workspace')
  try {
    await settle()
    expect(chat.errors).toEqual([])
    expect(toolbar()).toHaveLength(0)
    expect(add()).toBeTypeOf('function')
    chat.rerender(<AgentLoop files={<button>Files</button>} />)
    expect(toolbar()).toHaveLength(1)
    expect(chat.text()).toContain('Files')
    expect(add()).toBeUndefined()

    chat.rerender(<AgentLoop />)
    const createLoop = add()
    expect(createLoop).toBeTypeOf('function')
    await createLoop?.()
    await settle()
    expect(chat.errors).toEqual([])
    expect(save).toHaveBeenCalledWith(expect.objectContaining({
      loops: [expect.objectContaining({ name: 'loop-1' })],
    }), { baseRevision: 2 })
    expect(toolbar()).toHaveLength(1)
    expect(add()).toBeUndefined()
    expect(useAgentStore.getState().viewedLoop).toBe('loop-1')
    useAgentStore.getState().setConfig(config)
    await settle()
    expect(add()).toBeTypeOf('function')
  } finally {
    chat.unmount()
  }
  expect(add()).toBeUndefined()
})

const path = '/drafts/notes.md'
const call: AgentLogEntry = {
  id: 'read', type: 'tool_call', content: '', timestamp: 1,
  metadata: { name: 'fs_read', input: { path }, tool_id: 't1' },
}
const rowProps = {
  entry: call, toolResultIsError: false, onToolClick: vi.fn(),
  expandedThinking: new Set<string>(), onToggleThinking: vi.fn(),
  expandedContexts: new Set<string>(), onToggleContext: vi.fn(),
  expandedTriggers: new Set<string>(), onToggleTrigger: vi.fn(),
}

it('a finished step says what was done to what, and opens the inspector', () => {
  const row = mount(<LogEntryRow {...rowProps} />)
  try {
    expect(row.errors).toEqual([])
    expect(row.text()).toBe('Read /drafts/notes.md')
    const [inspect] = row.find(n => n.props.role === 'button')
    ;(inspect.props.onClick as () => void)()
    expect(rowProps.onToolClick).toHaveBeenCalledWith(call)
  } finally {
    row.unmount()
  }
})

it.each([
  ['running', {}, { toolResultIsError: undefined }, 'Writing /drafts/notes.md'],
  ['done', {}, {}, 'Wrote /drafts/notes.md'],
  ['with a reason', { input: { path, _reason: 'Save the draft' } }, {}, 'Wrote /drafts/notes.md Save the draft'],
  ['failed', {}, { toolResultIsError: true }, 'Writing /drafts/notes.md failed ✘'],
  ['in the background', { input: { path, _async: true } }, {}, 'Writing /drafts/notes.md'],
  ['naming no target', { name: 'db_query', input: { sql: 'SELECT 1' } }, {}, 'Read the database SELECT 1'],
  ['of an MCP server', { name: 'mcp_shop_find', input: { q: 'fox' } }, {}, 'Used shop find {"q":"fox"}'],
] as const)('a step %s', (_, meta, props, text) => {
  const entry = { ...call, metadata: { ...call.metadata, name: 'fs_write', ...meta } }
  const row = mount(<LogEntryRow {...rowProps} entry={entry} {...props} />)
  try {
    expect(row.text().replace(/\s+/g, ' ').trim()).toBe(text)
  } finally {
    row.unmount()
  }
})

it('a pending read with an oversized argument requires full review even if a result arrives', () => {
  const html = renderToStaticMarkup(<LogEntryRow {...rowProps}
    pendingApprovalRequestId="p"
    pendingApprovalMeta={{ requestId: 'p', reason: 'restricted', input: { path: 'a'.repeat(900) } }}
    onApprovalRespond={vi.fn()}
  />)
  expect(html).toContain('data-approval-text="clipped"')
  expect(html).toContain('Awaiting approval')
  expect(html).toContain('>fs_read<')
})

it('puts send failures in the queue itself and names the remove action', () => {
  stubComposer({})
  const file = '/agents/Atlas.adf'
  useDocumentStore.getState().setFilePath(file, 'local')
  useMessageQueueStore.getState().enqueue(file, 'main', {
    text: 'Review the draft', error: 'The agent stopped.', failures: MAX_AUTOMATIC_SENDS,
  })
  const chat = mount(<AgentLoop />)
  try {
    expect(chat.errors).toEqual([])
    expect(chat.text()).toContain('Not sent: The agent stopped. Automatic retries stopped')
    expect(chat.find(n => n.props['aria-label'] === 'Remove queued message 1')).toHaveLength(1)
  } finally {
    chat.unmount()
  }
})

it.each(['active', 'idle'] as const)('only queues while the history is compacted (loop %s)', async (state) => {
  stubComposer({ platform: 'web' })
  vi.stubGlobal('MutationObserver', class { observe() {} disconnect() {} })
  useDocumentStore.getState().setFilePath('/agents/agent-1.adf', 'local')
  useAgentStore.getState().setConfig(structuredClone(DEFAULT_AGENT_CONFIG))
  useAgentStore.getState().setState(state)
  useMessageQueueStore.getState().enqueue('/agents/agent-1.adf', 'main', { text: 'next' })
  const chat = mount(<AgentLoop />)
  const labelled = (label: string) => chat.find(node => node.props['aria-label'] === label && node.type === 'button').length
  try {
    await settle()
    expect(chat.text()).toContain('Send now')
    expect(labelled('Send')).toBe(1)

    useAgentStore.getState().addLogEntry({ id: 'n', type: 'context', content: 'Compacting conversation history...', timestamp: Date.now(), metadata: { category: 'status' } })
    await settle()
    expect(chat.errors).toEqual([])
    expect(chat.find(node => 'data-queued-message' in node.props)).toHaveLength(1)
    expect(chat.text()).not.toContain('Send now')
    expect(labelled('Send')).toBe(0)
    expect(labelled('Queue message')).toBe(1)
  } finally {
    chat.unmount()
  }
})

it('keeps the time visible on both sides of each exchange', () => {
  const timestamp = Date.now()
  const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(timestamp)
  for (const type of ['user', 'text'] as const) {
    const html = renderToStaticMarkup(<LogEntryRow {...rowProps} entry={{ id: type, type, timestamp, content: 'Hello' }} />)
    expect(html).toContain(`>${time}</span>`)
  }
})
