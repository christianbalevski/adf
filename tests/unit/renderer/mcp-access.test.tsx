/** Allowing an agent to use an MCP server of the settings, in Studio. */
import React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AgentMcpAccess, McpAccessPrompt, McpAccessSettings, McpAccessWaiting } from '../../../src/renderer/components/mcp/McpAccess'
import type { McpAccessRow } from '../../../src/shared/types/mcp-access.types'
import { ELEMENT_METHODS, mount, type HostNode, type Mounted } from './support/host-render'

;(globalThis as { React?: typeof React }).React = React

const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 0)) }
const row: McpAccessRow = {
  agentId: 'id-1', agentName: 'agent', filePath: '/a/agent.adf', serverName: 'tracker', state: 'off', hasVariables: true,
  details: [{ label: 'Server', value: 'tracker' }, { label: 'The agent sets', value: 'TRACKER_API_URL=https://a.example' }], revision: 'rev-1',
}
let mounted: Mounted | undefined
const element = ELEMENT_METHODS as unknown as Record<string, unknown>
beforeEach(() => {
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

it('the question for a server that did not start is asked once; Cancel leaves it off, Allow allows it', async () => {
  for (const [press1, calls] of [['Cancel', 0], ['Allow', 1]] as const) {
    const runtime = api(row)
    openRuntimeApi.api = runtime
    mounted = mount(<McpAccessPrompt filePath="/a/agent.adf" waiting={['tracker']} />)
    await settle()
    expect(mounted.text()).toContain('TRACKER_API_URL=https://a.example')
    await press(press1)
    expect(runtime.setMcpAccess).toHaveBeenCalledTimes(calls)
    expect(mounted.text()).not.toContain('TRACKER_API_URL')
    mounted.unmount()
  }
  const runtime = api(row)
  openRuntimeApi.api = runtime
  mounted = mount(<McpAccessPrompt filePath="/a/agent.adf" waiting={[]} />)
  await settle()
  expect(runtime.listMcpAccess).not.toHaveBeenCalled()
})

it('an agent file that cannot be read says why', async () => {
  await show({ ...api(row), listMcpAccess: vi.fn(async () => ({ servers: [], unchecked: [{ filePath: '/a/agent.adf', reason: 'file is not a database' }] })) } as never)
  expect(mounted!.text()).toContain('file is not a database')
})

it('the question is not asked for a server the owner revoked', async () => {
  openRuntimeApi.api = api({ ...row, state: 'revoked' })
  mounted = mount(<McpAccessPrompt filePath="/a/agent.adf" waiting={['tracker']} />)
  await settle()
  expect(mounted.text()).not.toContain('Allow this agent')
})

it('the question comes once for a server that waits, and allows what it showed', async () => {
  const runtime = api(row)
  openRuntimeApi.api = runtime
  mounted = mount(<McpAccessPrompt filePath="/a/agent.adf" waiting={['tracker']} />)
  await settle()
  expect(runtime.listMcpAccess).toHaveBeenCalledWith({ agent: '/a/agent.adf' })
  expect(mounted.text()).toContain('TRACKER_API_URL=https://a.example')
  await press('Cancel')
  expect(mounted.text()).not.toContain('Allow this agent')
  expect(runtime.setMcpAccess).not.toHaveBeenCalled()
  mounted.unmount()
  mounted = mount(<McpAccessPrompt filePath="/a/agent.adf" waiting={['tracker']} />)
  await settle()
  await press('Allow')
  expect(runtime.setMcpAccess).toHaveBeenCalledWith({ agentId: 'id-1', filePath: '/a/agent.adf', serverName: 'tracker', allowed: true, revision: 'rev-1' })
  mounted.unmount()
  mounted = mount(<McpAccessPrompt filePath="/a/agent.adf" waiting={[]} />)
  await settle()
  expect(mounted.text()).not.toContain('Allow this agent')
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
