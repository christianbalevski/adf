import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useDocumentStore } from '../../../src/renderer/stores/document.store'
import { useInboxStore } from '../../../src/renderer/stores/inbox.store'
import { clearDockState } from '../../../src/renderer/stores/dock-panel-state'
import type { InboxMessage, InboxQuery, OutboxQuery } from '../../../src/shared/types/adf.types'
import { mount, type HostNode, type Mounted } from './support/host-render'

// Use the real virtualizer with a fixed viewport and simulated scroll events.
// The in-memory renderer has no browser layout or ResizeObserver.
const viewport = vi.hoisted(() => ({ scroll: (_top: number) => {} }))
vi.mock('@tanstack/react-virtual', async (importOriginal) => {
  const real = await importOriginal<typeof import('@tanstack/react-virtual')>()
  return {
    useVirtualizer: (options: Parameters<typeof real.useVirtualizer>[0]) => {
      const virtualizer = real.useVirtualizer({
        ...options,
        observeElementRect: (_, update) => update({ width: 320, height: 480 }),
        observeElementOffset: (_, update) => { viewport.scroll = (top) => update(top, false) },
      })
      virtualizer.measureElement = () => {}
      return virtualizer
    },
  }
})

;(globalThis as { React?: typeof React }).React = React

const backend = vi.hoisted(() => ({ api: null as unknown }))
vi.mock('../../../src/renderer/utils/runtime-api', () => ({
  apiFor: () => backend.api,
  openApi: () => backend.api,
  useOpenRuntime: () => 'local',
}))

import { InboxPanel } from '../../../src/renderer/components/inbox/InboxPanel'

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 5)) }

const stored: InboxMessage[] = Array.from({ length: 150 }, (_, i) => ({
  id: `m${i}`, from: 'agent-2', content: `body ${i}`, received_at: 1000 + i, status: i % 2 ? 'read' : 'unread',
}))
const sent = Array.from({ length: 5000 }, (_, i) => ({
  id: `s${i}`, from: 'me', to: 'agent-2', content: `sent body ${i}`, created_at: 5000 - i, status: 'sent',
}))
let outboxQueries: OutboxQuery[] = []
const newestFirst = [...stored].reverse()
let queries: InboxQuery[] = []
let dataChanged: Array<(data: { scope: string }) => void> = []
let ui: Mounted | null = null

const textOf = (node: HostNode): string => (node.text ?? node.children.map(textOf).join('')).replace(/\s+/g, ' ')
const buttons = (label: string): HostNode[] => ui!.find((n) => n.type === 'button' && textOf(n).includes(label))
const click = (node: HostNode) => (node.props.onClick as () => void)()

beforeEach(() => {
  clearDockState()
  queries = []
  outboxQueries = []
  dataChanged = []
  backend.api = {
    getInbox: async (query: InboxQuery = {}) => {
      queries.push(query)
      const matching = newestFirst.filter((m) => (!query.status || m.status === query.status) && m.content.includes(query.search ?? ''))
      const end = (query.offset ?? 0) + (query.limit ?? 0)
      return { inbox: { version: 1, messages: matching.slice(query.offset, end), hasMore: end < matching.length } }
    },
    getOutbox: async (query: OutboxQuery) => {
      outboxQueries.push(query)
      if (query.countOnly) return { outbox: { count: sent.length, messages: [] } }
      if (query.messageId) return { outbox: { messages: [{ ...sent.find(m => m.id === query.messageId), content: 'full sent content' }] } }
      const end = (query.offset ?? 0) + (query.limit ?? 0)
      return { outbox: { messages: sent.slice(query.offset, end), hasMore: end < sent.length } }
    },
    getInboxMessage: async (id: string) => ({ message: { ...stored.find((m) => m.id === id)!, original_message: '{"raw":true}' } }),
    onWorkspaceDataChanged: (cb: (data: { scope: string }) => void) => {
      dataChanged.push(cb)
      return () => { dataChanged = dataChanged.filter((c) => c !== cb) }
    },
  }
  useDocumentStore.getState().setFilePath('/agents/agent-1.adf', 'local')
  useInboxStore.setState({ counts: { unread: 75, read: 75, archived: 0 }, countStatus: 'ready' })
})
afterEach(() => {
  expect(ui?.errors ?? []).toEqual([])
  ui?.unmount()
  ui = null
})

describe('InboxPanel', () => {
  it('only reads visible pages and refreshes them on inbox changes', async () => {
    ui = mount(<InboxPanel />)
    await settle()
    expect(queries).toEqual([{ status: undefined, limit: 100, offset: 0, preview: true }])
    expect(buttons('All (150)')).toHaveLength(1)
    expect(ui.text()).toContain('body 149')
    expect(buttons('body ')).toHaveLength(16)
    viewport.scroll(68 * 140)
    await settle()
    expect(queries.at(-1)).toMatchObject({ limit: 100, offset: 100 })
    expect(ui.text()).toContain('body 0')
    expect(ui.text()).not.toContain('body 149')
    dataChanged.forEach((cb) => cb({ scope: 'outbox' }))
    dataChanged.forEach((cb) => cb({ scope: 'inbox' }))
    await settle()
    expect(queries.map(q => q.offset)).toEqual([0, 100, 100])
    expect(outboxQueries.every(q => q.countOnly)).toBe(true)
  })

  it('jumps directly to older Sent previews and reads one full message on demand', async () => {
    ui = mount(<InboxPanel />)
    await settle()
    expect(outboxQueries).toEqual([{ countOnly: true }])
    click(buttons('Sent (5000)')[0])
    await settle()
    expect(outboxQueries.at(-1)).toMatchObject({ limit: 100, offset: 0, preview: true })
    viewport.scroll(68 * 4850)
    await settle()
    expect(outboxQueries.at(-1)).toMatchObject({ limit: 100, offset: 4800, preview: true })
    expect(outboxQueries).toHaveLength(3)
    expect(buttons('sent body').length).toBeLessThan(30)
    dataChanged.forEach((cb) => cb({ scope: 'outbox' }))
    await settle()
    expect(outboxQueries.slice(-2)).toEqual(expect.arrayContaining([{ countOnly: true }, expect.objectContaining({ offset: 4800 })]))
    click(buttons('sent body 4850')[0])
    await settle()
    expect(outboxQueries.at(-1)).toEqual({ messageId: 's4850' })
    expect(ui.text()).toContain('full sent content')
    expect(queries).toHaveLength(1)
  })

  it('says why a sent message was refused, and what a pending one waits for, in the list and in the message', async () => {
    const refused = "The server at this address refused the message, for example because of an allow or block list, the agent's visibility or a signature check."
    const rows = [
      { id: 'f1', from: 'me', to: 'agent-3', content: 'May I join?', created_at: 2, status: 'failed', status_code: 403, delivered_at: 3 },
      { id: 'p1', from: 'me', to: 'agent-4', content: 'Are you there?', created_at: 1, status: 'pending' },
      { id: 'd1', from: 'me', to: 'agent-5', content: 'Hello', created_at: 0, status: 'delivered', status_code: 202, delivered_at: 4 },
    ]
    ;(backend.api as { getOutbox: unknown }).getOutbox = async (query: OutboxQuery) => ({ outbox: {
      count: rows.length, messages: query.countOnly ? [] : query.messageId ? rows.filter(m => m.id === query.messageId) : rows, hasMore: false,
    } })
    ui = mount(<InboxPanel />)
    await settle()
    click(buttons('Sent (3)')[0])
    await settle()
    expect(textOf(buttons('May I join?')[0])).toContain(refused)
    expect(textOf(buttons('Are you there?')[0])).toContain('No result recorded. The message is still being sent, or ADF stopped before it finished; it is not sent again.')
    expect(textOf(buttons('Hello')[0])).not.toMatch(/refused|No result|Sending failed/)
    click(buttons('May I join?')[0])
    await settle()
    expect(ui.text()).toContain(refused)
    // The code is a number, not a date, and a failed message was not delivered.
    expect(ui.text()).toContain('Status Code 403')
    expect(ui.text()).not.toContain('Delivered')
    ui.unmount()
    ui = mount(<InboxPanel />)
    await settle()
    click(buttons('Sent (3)')[0])
    await settle()
    click(buttons('Hello')[0])
    await settle()
    expect(ui.text()).toContain('Status Code 202')
    expect(ui.text()).toContain('Delivered')
  })

  it('resets paging on a status change and searches beyond the first page', async () => {
    ui = mount(<InboxPanel />)
    await settle()
    viewport.scroll(68 * 140)
    await settle()
    click(buttons('Unread')[0])
    await settle()
    expect(queries.at(-1)).toMatchObject({ status: 'unread', limit: 100, offset: 0 })
    click(buttons('All (')[0])
    await settle()
    const input = ui.find(n => n.type === 'input')[0]
    const inputChange = input.props.onChange as (e: { target: { value: string } }) => void
    inputChange({ target: { value: 'body 0' } })
    await vi.waitFor(() => expect(ui!.text()).toContain('body 0'))
    expect(queries.at(-1)).toMatchObject({ search: 'body 0', offset: 0, limit: 100 })
    expect(buttons('body ')).toHaveLength(1)
  })

  it('keeps the visible search page on updates and refreshes empty results', async () => {
    ui = mount(<InboxPanel />)
    await settle()
    const search = ui.find(n => n.type === 'input')[0].props.onChange as (e: { target: { value: string } }) => void
    search({ target: { value: 'body' } })
    await vi.waitFor(() => expect(queries.at(-1)?.search).toBe('body'))
    viewport.scroll(68 * 93)
    await vi.waitFor(() => expect(queries.at(-1)?.offset).toBe(100))
    viewport.scroll(68 * 140)
    await settle()
    dataChanged.forEach(cb => cb({ scope: 'inbox' }))
    await settle()
    expect(queries.at(-1)).toMatchObject({ offset: 100, search: 'body' })
    expect(ui.text()).toContain('body 0')

    search({ target: { value: 'missing' } })
    await vi.waitFor(() => expect(ui!.text()).toContain('No messages match.'))
    const api = backend.api as { getInbox: () => Promise<unknown> }
    vi.spyOn(api, 'getInbox').mockResolvedValueOnce({ inbox: { messages: [{ ...stored[0], content: 'missing found' }] } })
    dataChanged.forEach(cb => cb({ scope: 'inbox' }))
    await vi.waitFor(() => expect(ui!.text()).toContain('missing found'))
  })

  it('reads once for a word typed quickly, and at once when the box is emptied', async () => {
    ui = mount(<InboxPanel />)
    await vi.waitFor(() => expect(queries).toHaveLength(1))
    const input = () => ui!.find(n => n.type === 'input')[0]
    const type = (value: string) => (input().props.onChange as (e: { target: { value: string } }) => void)({ target: { value } })
    queries = []
    for (const value of ['b', 'bo', 'bod', 'body']) {
      type(value)
      await settle()
      expect(input().props.value).toBe(value)
    }
    expect(queries).toEqual([])
    await vi.waitFor(() => expect(queries.length).toBeGreaterThan(0))
    expect(queries.map(q => q.search)).toEqual(['body'])

    queries = []
    type('')
    await settle()
    expect(queries.map(q => q.search)).toEqual([undefined])
    // Emptied before the pause: the search never runs.
    type('missing')
    ;(input().props.onKeyDown as (e: { key: string }) => void)({ key: 'Escape' })
    await new Promise(r => setTimeout(r, 260))
    expect(input().props.value).toBe('')
    expect(queries).toHaveLength(1)
  })

  it('returns directly to the first search page when a deep page disappears', async () => {
    ui = mount(<InboxPanel />)
    await settle()
    click(buttons('Sent (')[0])
    await settle()
    const search = ui.find(n => n.type === 'input')[0].props.onChange as (e: { target: { value: string } }) => void
    search({ target: { value: 'sent' } })
    await vi.waitFor(() => expect(outboxQueries.at(-1)?.search).toBe('sent'))
    for (const offset of [100, 200, 300]) {
      viewport.scroll(68 * (offset - 7))
      await vi.waitFor(() => expect(outboxQueries.at(-1)?.offset).toBe(offset))
    }
    viewport.scroll(68 * 350)
    await settle()
    const api = backend.api as { getOutbox: (q: OutboxQuery) => Promise<unknown> }
    const reads = vi.spyOn(api, 'getOutbox').mockImplementation(async () => ({
      outbox: { messages: [], count: 0, hasMore: false },
    }))
    dataChanged.forEach(cb => cb({ scope: 'outbox' }))
    await vi.waitFor(() => expect(ui!.text()).toContain('No sent messages match.'))
    expect(reads.mock.calls.filter(([q]) => q.preview).map(([q]) => q.offset)).toEqual([300, 0])
  })

  it('offers a retry after a failed page refresh with stale rows', async () => {
    ui = mount(<InboxPanel />)
    await settle()
    const api = backend.api as { getInbox: () => Promise<unknown> }
    const read = vi.spyOn(api, 'getInbox').mockRejectedValueOnce(new Error('offline'))
    dataChanged.forEach(cb => cb({ scope: 'inbox' }))
    await settle()
    expect(ui.text()).toContain('body 149')
    click(buttons('Retry')[0])
    await settle()
    expect(read).toHaveBeenCalledTimes(2)
    expect(buttons('Retry')).toHaveLength(0)
  })

  it('retries a failed badge read on panel mount and distinguishes it from an empty inbox', async () => {
    const inbox = useInboxStore.getState()
    inbox.clear()
    const api = backend.api as { getInbox: () => Promise<unknown> }
    const read = vi.spyOn(api, 'getInbox').mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ inbox: { counts: { unread: 75, read: 75, archived: 0 } } })
    inbox.refreshCounts({ getInbox: async () => { throw new Error('offline') } })
    await settle()
    ui = mount(<InboxPanel />)
    await settle()
    expect(read).toHaveBeenCalledTimes(1)
    expect(ui.text()).not.toContain('No messages yet.')
    click(buttons('Retry')[0])
    await vi.waitFor(() => expect(ui!.text()).toContain('body 149'))
  })

  it('recovers a failed Sent count without waiting for another workspace change', async () => {
    const api = backend.api as { getOutbox: () => Promise<unknown> }
    vi.spyOn(api, 'getOutbox').mockRejectedValueOnce(new Error('offline'))
    ui = mount(<InboxPanel />)
    await settle()
    click(buttons('Sent (')[0])
    await settle()
    expect(ui.text()).not.toContain('No sent messages yet.')
    click(buttons('Retry')[0])
    await vi.waitFor(() => expect(ui!.text()).toContain('sent body 0'))
  })

  it('ignores a late page after changing agents', async () => {
    const api = backend.api as { getInbox: () => Promise<unknown> }
    let finish!: (value: unknown) => void
    vi.spyOn(api, 'getInbox').mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    ui = mount(<InboxPanel />)
    await settle()
    useDocumentStore.getState().setFilePath('/agents/next.adf', 'local')
    await settle()
    finish({ inbox: { messages: [{ ...stored[0], content: 'old agent' }] } })
    await settle()
    expect(ui.text()).not.toContain('old agent')
    expect(ui.text()).toContain('body 149')
  })

  it('opening a message reads the whole message, original_message included', async () => {
    ui = mount(<InboxPanel />)
    await settle()
    click(buttons('Unread')[0])
    await settle()
    expect(ui.text()).not.toContain('Raw Message')
    click(buttons('body 148')[0])
    await settle()
    expect(ui.text()).toContain('Raw Message')
  })
})
