import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useDocumentStore } from '../../../src/renderer/stores/document.store'
import { useInboxStore } from '../../../src/renderer/stores/inbox.store'
import { clearDockState } from '../../../src/renderer/stores/dock-panel-state'
import type { InboxMessage, InboxQuery } from '../../../src/shared/types/adf.types'
import { mount, type HostNode, type Mounted } from './support/host-render'

/**
 * The inbox panel reads its own page of messages (newest first, without
 * original_message), rereads it on the inbox data-change push, pages older
 * messages on demand, and reads the whole message when one is opened.
 */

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
  dataChanged = []
  backend.api = {
    getInbox: async (query: InboxQuery = {}) => {
      queries.push(query)
      const matching = newestFirst.filter((m) => !query.status || m.status === query.status)
      return { inbox: { version: 1, messages: matching.slice(0, query.limit ?? 0), counts: { unread: 75, read: 75, archived: 0 } } }
    },
    getInboxMessage: async (id: string) => ({ message: { ...stored.find((m) => m.id === id)!, original_message: '{"raw":true}' } }),
    onWorkspaceDataChanged: (cb: (data: { scope: string }) => void) => {
      dataChanged.push(cb)
      return () => { dataChanged = dataChanged.filter((c) => c !== cb) }
    },
  }
  useDocumentStore.getState().setFilePath('/agents/agent-1.adf', 'local')
  useInboxStore.getState().setCounts({ unread: 75, read: 75, archived: 0 })
})
afterEach(() => {
  expect(ui?.errors ?? []).toEqual([])
  ui?.unmount()
  ui = null
})

describe('InboxPanel', () => {
  it('shows the newest page, pages older messages, and rereads on the inbox push', async () => {
    ui = mount(<InboxPanel />)
    await settle()
    expect(queries).toEqual([{ status: undefined, limit: 100 }])
    expect(buttons('All (150)')).toHaveLength(1)
    expect(ui.text()).toContain('body 149')
    expect(ui.text()).not.toContain('body 49 ')

    click(buttons('Show older')[0])
    await settle()
    expect(queries.at(-1)).toEqual({ status: undefined, limit: 200 })
    expect(ui.text()).toContain('body 0')
    expect(buttons('Show older')).toEqual([])

    dataChanged.forEach((cb) => cb({ scope: 'outbox' }))
    dataChanged.forEach((cb) => cb({ scope: 'inbox' }))
    await settle()
    expect(queries).toHaveLength(3)
  })

  it('a status tab asks for that status, starting again at one page', async () => {
    ui = mount(<InboxPanel />)
    await settle()
    click(buttons('Show older')[0])
    await settle()
    click(buttons('Unread')[0])
    await settle()
    expect(queries.at(-1)).toEqual({ status: 'unread', limit: 100 })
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
