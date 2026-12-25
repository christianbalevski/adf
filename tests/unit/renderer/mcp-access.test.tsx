/** Allowing an agent to use an MCP server of the settings, in Studio. */
import React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AgentMcpAccess, McpAccessPrompt, McpAccessSettings, McpAccessWaiting } from '../../../src/renderer/components/mcp/McpAccess'
import { mcpStatusView } from '../../../src/renderer/components/agent/config-panel-model'
import { REVOKED_BY_OWNER } from '../../../src/shared/utils/approval-text'
import type { McpAccessRow } from '../../../src/shared/types/mcp-access.types'
import { ELEMENT_METHODS, mount, type HostNode, type Mounted } from './support/host-render'

;(globalThis as { React?: typeof React }).React = React

const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 0)) }
const row: McpAccessRow = {
  agentId: 'id-1', agentName: 'agent', filePath: '/a/agent.adf', serverName: 'tracker', state: 'off', hasVariables: true,
  details: [{ label: 'Server', value: 'tracker' }, { label: 'The agent sets', value: 'TRACKER_API_URL=https://a.example' }], revision: 'rev-1',
}
let mounted: Mounted | undefined
/** Another runtime per test: a refused question stays refused in its own. */
let runtimeId = ''
let runs = 0
/** Past the pause a new question makes before its button works. */
const pause = async () => { await new Promise(resolve => setTimeout(resolve, 900)); await settle() }
const element = ELEMENT_METHODS as unknown as Record<string, unknown>
beforeEach(() => {
  runtimeId = `runtime-${runs++}`
  vi.stubGlobal('document', { hidden: false, activeElement: null, body: {}, addEventListener: () => {}, removeEventListener: () => {} })
  vi.stubGlobal('window', { innerHeight: 800, innerWidth: 1200, addEventListener() {}, removeEventListener() {} })
  for (const name of ['Element', 'HTMLElement', 'Node']) vi.stubGlobal(name, class {})
  Object.assign(element, { clientHeight: 500, scrollTop: 0, scrollHeight: 400 })
})
afterEach(() => { mounted?.unmount(); mounted = undefined; for (const k of ['clientHeight', 'scrollTop', 'scrollHeight']) delete element[k]; vi.unstubAllGlobals() })

const textOf = (n: HostNode): string => (n.type === '#text' ? n.text ?? '' : n.children.map(textOf).join(''))
const button = (label: string) => mounted!.find(n => n.type === 'button' && textOf(n) === label)[0]
const press = async (label: string) => { (button(label).props.onClick as () => void)(); await settle() }
const api = (first: McpAccessRow, error?: string) => {
  let now = first
  return {
    listMcpAccess: vi.fn(async () => ({ servers: [now], unchecked: [] })),
    setMcpAccess: vi.fn(async (change: { allowed: boolean }) => {
      if (error) return { success: false, error }
      now = { ...now, state: change.allowed ? 'allowed' : 'revoked' }
      return { success: true }
    }),
  }
}
const openRuntimeApi = vi.hoisted(() => ({ api: undefined as unknown }))
vi.mock('../../../src/renderer/utils/runtime-api', async (original) => ({ ...await original<object>(), openApi: () => openRuntimeApi.api }))
const show = async (runtime: ReturnType<typeof api>) => {
  mounted = mount(<AgentMcpAccess server="tracker" filePath="/a/agent.adf" api={runtime as never} />)
  await settle()
}

it('shows the variables, asks, allows the revision shown, and revokes', async () => {
  const runtime = api(row)
  await show(runtime)
  expect(mounted!.text()).toContain('TRACKER_API_URL=https://a.example')
  expect(mounted!.text()).toContain('Off until you allow it.')
  await press('Allow…')
  expect(runtime.setMcpAccess).not.toHaveBeenCalled()
  expect(mounted!.text()).toContain('Allow this agent to use your MCP server')
  await press('Allow')
  expect(runtime.setMcpAccess).toHaveBeenCalledWith({ agentId: 'id-1', filePath: '/a/agent.adf', serverName: 'tracker', allowed: true, revision: 'rev-1' })
  await press('Revoke')
  expect(runtime.setMcpAccess).toHaveBeenLastCalledWith({ agentId: 'id-1', filePath: '/a/agent.adf', serverName: 'tracker', allowed: false })
  expect(mounted!.errors).toEqual([])
})

it('Cancel allows nothing, and a refusal is shown', async () => {
  const runtime = api(row, 'This changed since it was shown.')
  await show(runtime)
  await press('Allow…')
  await press('Cancel')
  expect(runtime.setMcpAccess).not.toHaveBeenCalled()
  await press('Allow…')
  await press('Allow')
  expect(mounted!.text()).toContain('This changed since it was shown.')
})

it('shows nothing for a server that needs no approval', async () => {
  await show(api({ ...row, state: 'not_needed' }))
  expect(mounted!.text()).toBe('')
})

it('an agent file that cannot be read says why', async () => {
  await show({ ...api(row), listMcpAccess: vi.fn(async () => ({ servers: [], unchecked: [{ filePath: '/a/agent.adf', reason: 'file is not a database' }] })) } as never)
  expect(mounted!.text()).toContain('file is not a database')
})

it('the question is not asked for a server the owner revoked', async () => {
  openRuntimeApi.api = api({ ...row, state: 'revoked' })
  mounted = mount(<McpAccessPrompt runtime={runtimeId} filePath="/a/agent.adf" waiting={['tracker']} />)
  await settle()
  expect(mounted.text()).not.toContain('Allow this agent')
})

it('the question comes once for a server that waits, also after a switch, and allows what it showed', async () => {
  const runtime = api(row)
  openRuntimeApi.api = runtime
  const ask = async (id: string, waiting = ['tracker']) => {
    mounted?.unmount()
    mounted = mount(<McpAccessPrompt runtime={id} filePath="/a/agent.adf" waiting={waiting} />)
    await settle()
  }
  await ask(runtimeId)
  expect(runtime.listMcpAccess).toHaveBeenCalledWith({ agent: '/a/agent.adf' })
  expect(mounted!.text()).toContain('TRACKER_API_URL=https://a.example')
  await press('Cancel')
  // Not an answer yet.
  expect(mounted!.text()).toContain('Allow this agent')
  await pause()
  await press('Cancel')
  expect(mounted!.text()).not.toContain('Allow this agent')
  expect(runtime.setMcpAccess).not.toHaveBeenCalled()
  await ask(runtimeId)
  expect(mounted!.text()).not.toContain('Allow this agent')
  await ask(`${runtimeId}-other`)
  await pause()
  await press('Allow')
  expect(runtime.setMcpAccess).toHaveBeenCalledWith({ agentId: 'id-1', filePath: '/a/agent.adf', serverName: 'tracker', allowed: true, revision: 'rev-1' })
  expect(mounted!.text()).not.toContain('Allow this agent')
  runtime.listMcpAccess.mockClear()
  await ask(`${runtimeId}-other`, [])
  expect(runtime.listMcpAccess).not.toHaveBeenCalled()
  expect(mounted!.text()).not.toContain('Allow this agent')
})

it('each new question makes a pause before it can be answered with Allow', async () => {
  const rows = ['one', 'two'].map(serverName => ({ ...row, serverName, revision: serverName }))
  openRuntimeApi.api = {
    listMcpAccess: vi.fn(async () => ({ servers: rows, unchecked: [] })),
    setMcpAccess: vi.fn(async ({ serverName }: { serverName: string }) => { rows.find(r => r.serverName === serverName)!.state = 'allowed'; return { success: true } }),
  }
  mounted = mount(<McpAccessPrompt runtime={runtimeId} filePath="/a/agent.adf" waiting={['one', 'two']} />)
  await settle()
  expect(button('Allow').props.disabled).toBe(true)
  await pause()
  expect(button('Allow').props.disabled).toBe(false)
  await press('Allow')
  expect(mounted.text()).toContain('Allow this agent')
  expect(button('Allow').props.disabled).toBe(true)
  await pause()
  expect(button('Allow').props.disabled).toBe(false)
})

it('a server that needs approval again can also be revoked; the card names the server', async () => {
  const runtime = api({ ...row, state: 'changed' })
  await show(runtime)
  expect(mounted!.text()).toContain('Server: tracker')
  expect(mounted!.text()).toContain('Needs your approval again')
  expect(button('Allow…')).toBeDefined()
  await press('Revoke')
  expect(runtime.setMcpAccess).toHaveBeenCalledWith({ agentId: 'id-1', filePath: '/a/agent.adf', serverName: 'tracker', allowed: false })
})

it('the status of a revoked server is not that it waits', () => {
  expect(mcpStatusView('needs_approval', 'x')!.label).toBe('Waiting for approval')
  expect(mcpStatusView('needs_approval', `"x" is off for this agent: ${REVOKED_BY_OWNER}.`)!.label).toBe('Not allowed')
})

it('Settings lists those that wait first, and the home page counts only them', async () => {
  const servers: McpAccessRow[] = [
    { ...row, agentName: 'has', filePath: '/a/1.adf', state: 'allowed' }, { ...row, agentName: 'revoked', filePath: '/a/2.adf', state: 'revoked' },
    { ...row, agentName: 'waits', filePath: '/a/3.adf' }, { ...row, agentName: 'free', filePath: '/a/4.adf', state: 'not_needed' },
  ]
  const list = { listMcpAccess: vi.fn(async () => ({ servers, unchecked: [{ filePath: '/a/bad.adf', reason: 'unreadable' }] })) }
  Object.assign(window, { adfApi: list })
  mounted = mount(<McpAccessSettings />)
  await settle()
  const text = mounted.text()
  expect(text.indexOf('waits')).toBeLessThan(text.indexOf('has'))
  expect(text).toContain('Off: you revoked it.')
  expect(text).toContain('unreadable')
  expect(text).not.toContain('free')
  mounted.unmount()
  mounted = mount(<McpAccessWaiting onOpen={() => {}} />)
  await settle()
  expect(mounted.text()).toBe('1 MCP server waiting for approval')
})

it('a server that runs although it needs approval now says so, and can be revoked', async () => {
  const runtime = api(row)
  mounted = mount(<AgentMcpAccess server="tracker" filePath="/a/agent.adf" api={runtime as never} status="connected" />)
  await settle()
  expect(mounted.text()).toContain('It still runs')
  await press('Revoke')
  expect(runtime.setMcpAccess).toHaveBeenCalledWith({ agentId: 'id-1', filePath: '/a/agent.adf', serverName: 'tracker', allowed: false })
})

it('the card is read again when the status of the server changes', async () => {
  const runtime = api(row)
  const card = (status: string) => <AgentMcpAccess server="tracker" filePath="/a/agent.adf" api={runtime as never} status={status} />
  mounted = mount(card('needs_approval'))
  await settle()
  runtime.listMcpAccess.mockClear()
  mounted.rerender(card('connected'))
  await settle()
  expect(runtime.listMcpAccess).toHaveBeenCalledTimes(1)
})

it('an Allow that failed is not asked again for the same revision', async () => {
  const runtime = api(row, 'This changed since it was shown.')
  openRuntimeApi.api = runtime
  mounted = mount(<McpAccessPrompt runtime={runtimeId} filePath="/a/agent.adf" waiting={['tracker']} />)
  await settle()
  await pause()
  await press('Allow')
  expect(runtime.setMcpAccess).toHaveBeenCalledTimes(1)
  expect(mounted.text()).not.toContain('Allow this agent')
})
