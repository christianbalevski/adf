/** The agent's Config shows the values the runtime uses, and a save keeps the fields it does not show. */
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentConfig } from '../../../src/renderer/components/agent/AgentConfig'
import { useAgentStore } from '../../../src/renderer/stores/agent.store'
import { useDocumentStore } from '../../../src/renderer/stores/document.store'
import { DEFAULT_AGENT_CONFIG } from '../../../src/shared/constants/adf-defaults'
import type { AgentConfig as Config } from '../../../src/shared/types/adf-v02.types'
import type { McpServerRegistration } from '../../../src/shared/types/ipc.types'
import { mount, type HostNode, type Mounted } from './support/host-render'
import { stubPanelWindow } from './support/panel-window'

// Vitest compiles JSX with the classic runtime (the renderer build uses the automatic one).
;(globalThis as { React?: typeof React }).React = React

vi.mock('../../../src/renderer/components/common/ContextMenu', () => ({
  ContextMenu: ({ items }: { items: Array<{ label: string; onSelect: () => void }> }) =>
    <>{items.map((i) => <button key={i.label} onClick={i.onSelect}>{i.label}</button>)}</>,
}))
let attach: ((reg: McpServerRegistration) => void) | undefined
vi.mock('../../../src/renderer/components/mcp/AgentMcpAddDialog', () => ({
  AgentMcpAddDialog: ({ onAttach }: { onAttach: typeof attach }) => { attach = onAttach; return null },
}))

let form: Mounted
beforeEach(() => stubPanelWindow({ setAgentConfig: async () => ({ success: true }), getDid: async () => ({ did: null }) }))
afterEach(() => {
  form?.unmount()
  useAgentStore.getState().reset()
  useDocumentStore.getState().reset()
  vi.unstubAllGlobals()
})

const text = (n: HostNode): string => n.text ?? n.children.map(text).join('')
const buttons = (label: string) => form.find((n) => n.type === 'button' && (n.props['aria-label'] === label || text(n) === label))
const press = (n: HostNode) => (n.props.onClick as () => void)()
const saved = () => useAgentStore.getState().config!
const header = (title: string) => form.find((n) => n.type === 'button' && n.props['aria-expanded'] !== undefined && n.children.some((c) => c.text === title))[0]

async function start(patch: Partial<Record<keyof Config, unknown>>, section: string) {
  useDocumentStore.getState().setFilePath('/agents/agent-1.adf', 'local')
  useAgentStore.getState().setConfig({
    ...JSON.parse(JSON.stringify(DEFAULT_AGENT_CONFIG)), id: 'agent-1', name: 'agent-1', handle: 'agent-1',
    metadata: { created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' }, ...patch,
  } as Config)
  form = mount(<AgentConfig />)
  const open = () => header(section).props['aria-expanded']
  await vi.waitFor(() => expect(header(section)).toBeDefined())
  if (!open()) press(header(section))
  await vi.waitFor(() => expect(open()).toBe(true))
  expect(form.errors).toEqual([])
}

describe('code_execution.network, which the runtime ignores', () => {
  /** Turns the first method off. */
  const change = () => {
    const box = header('Code Execution').parent!.parent!.parent!
    const input = form.find((n) => n.type === 'input' && n.props.type === 'checkbox' && inside(n, box))[0]
    ;(input.props.onChange as (e: unknown) => void)({ target: { checked: false } })
  }
  const inside = (n: HostNode, box: HostNode): boolean => n === box || (!!n.parent && inside(n.parent, box))

  it('has no switch', async () => {
    await start({}, 'Code Execution')
    expect(form.text()).not.toContain('Sandbox permissions')
    expect(form.text()).not.toContain('Allow fetch/http/https')
  })

  it.each([[true], [false], [undefined]])('%s in the file stays as it is when another setting is saved', async (network) => {
    await start({ code_execution: network === undefined ? { sys_lambda: true } : { sys_lambda: true, network } }, 'Code Execution')
    change()
    await vi.waitFor(() => expect(Object.values(saved().code_execution!)).toContain(false))
    expect('network' in saved().code_execution!).toBe(network !== undefined)
    expect(saved().code_execution!.network).toBe(network)
    press(buttons('Restricted')[0])
    await vi.waitFor(() => expect(saved().code_execution!.restricted_methods).toBeDefined())
    expect(saved().code_execution!.network).toBe(network)
  })
})

describe('mcp.new_tools_restricted', () => {
  const server = { name: 'box', transport: 'stdio', command: 'x', available_tools: [] }

  it('is kept when a server is removed, also the last one', async () => {
    await start({ mcp: { servers: [server], new_tools_restricted: false } }, 'MCP Servers')
    ;(window as { confirm?: () => boolean }).confirm = () => true
    press(buttons('Remove')[0])
    await vi.waitFor(() => expect(saved().mcp).toEqual({ servers: [], new_tools_restricted: false }))
  })

  it('is kept when a server is added', async () => {
    await start({ mcp: { servers: [server], new_tools_restricted: false } }, 'MCP Servers')
    press(form.find((n) => n.type === 'button' && /Add MCP server/.test(`${n.props['aria-label']} ${n.props.title} ${text(n)}`))[0])
    await vi.waitFor(() => expect(attach).toBeDefined())
    attach!({ id: 'r1', name: 'files', type: 'npm', npmPackage: '@x/files' } as McpServerRegistration)
    await vi.waitFor(() => expect(saved().mcp).toMatchObject({ servers: [{ name: 'box' }, { name: 'files' }], new_tools_restricted: false }))
  })
})

it('a channel without a group policy shows what its adapter uses: all', async () => {
  await start({ adapters: { telegram: { enabled: true } } }, 'Messaging Channels')
  const group = form.find((n) => n.type === 'select' && text(n).includes('Mention only'))[0]
  expect(group.props.value).toBe('all')
})

describe('Audit Control', () => {
  const box = (label: string) => form.find((n) => n.type === 'label' && text(n) === label)[0].children.find((c) => c.type === 'input')!
  const boxes = () => ['Loops', 'inbox', 'outbox', 'files'].map((l) => box(l).props.checked)
  const context = { ...DEFAULT_AGENT_CONFIG.context, audit: undefined }

  it('shows the top-level audit when context.audit is absent, and a change keeps its other values', async () => {
    await start({ context, audit: { loop: true, inbox: true, outbox: false, files: true } }, 'Context')
    expect(boxes()).toEqual([true, true, false, true])
    ;(box('files').props.onChange as (e: unknown) => void)({ target: { checked: false } })
    await vi.waitFor(() => expect(boxes()).toEqual([true, true, false, false]))
    expect(saved().context!.audit).toEqual({ loop: true, inbox: true, outbox: false, files: false })
  })

  it('shows context.audit alone when both are there', async () => {
    await start({ context: { ...context, audit: { loop: false, inbox: true, outbox: false, files: false } }, audit: { loop: true, inbox: false, outbox: true, files: true } }, 'Context')
    expect(boxes()).toEqual([false, true, false, false])
  })
})

describe('Security', () => {
  const selected = () => ['Open', 'Signed', 'Encrypted'].filter((l) => buttons(l).some((b) => String(b.props.className).includes('accent-subtle')))

  it('level 3 is shown as Encrypted, which is what it does, and stays in the file', async () => {
    await start({ security: { ...DEFAULT_AGENT_CONFIG.security, level: 3 } }, 'Security')
    expect(selected()).toEqual(['Encrypted'])
    press(header('Security'))
    await vi.waitFor(() => expect(header('Security').props['aria-expanded']).toBe(false))
    expect(text(header('Security').parent!.parent!)).toContain('Encrypted')
    expect(text(header('Security').parent!.parent!)).not.toContain('Advanced')
    expect(saved().security!.level).toBe(3)
  })

  it('names the control that creates missing keys', async () => {
    await start({ security: { ...DEFAULT_AGENT_CONFIG.security, level: 1 } }, 'Security')
    expect(form.text()).toContain('Generate Keys')
  })
})
