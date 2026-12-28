// The agent's Config: an MCP server that needs approval as a whole is shown on the server and switched there.
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentConfig } from '../../../src/renderer/components/agent/AgentConfig'
import { useAgentStore } from '../../../src/renderer/stores/agent.store'
import { useDocumentStore } from '../../../src/renderer/stores/document.store'
import { DEFAULT_AGENT_CONFIG } from '../../../src/shared/constants/adf-defaults'
import type { AgentConfig as Config } from '../../../src/shared/types/adf-v02.types'
import { mount, type HostNode, type Mounted } from './support/host-render'
import { stubPanelWindow } from './support/panel-window'

// Vitest compiles JSX with the classic runtime (the renderer build uses the automatic one).
;(globalThis as { React?: typeof React }).React = React

// The items of the server's menu, without the menu's own positioning.
vi.mock('../../../src/renderer/components/common/ContextMenu', () => ({
  ContextMenu: ({ items }: { items: Array<{ label: string; onSelect: () => void }> }) =>
    <>{items.map((i) => <button key={i.label} onClick={i.onSelect}>{i.label}</button>)}</>,
}))

let form: Mounted
beforeEach(() => stubPanelWindow({ setAgentConfig: async () => ({ success: true }) }))
afterEach(() => {
  form?.unmount()
  useAgentStore.getState().reset()
  useDocumentStore.getState().reset()
  vi.unstubAllGlobals()
})

const settle = () => new Promise((r) => setTimeout(r, 20))
const text = (n: HostNode): string => n.text ?? n.children.map(text).join('')
const buttons = (label: string) => form.find((n) => n.type === 'button' && (n.props['aria-label'] === label || text(n) === label))
const press = async (n: HostNode) => { (n.props.onClick as () => void)(); await settle() }
const saved = () => {
  const c = useAgentStore.getState().config!
  return [c.mcp!.servers[0].restricted, c.tools.find((t) => t.name === 'mcp_box_run')!.restricted]
}
const GROUP = 'Needs approval for all tools from this server'
const LINE = 'The whole server needs approval'

async function start(restricted: { server?: boolean; tool?: boolean; locked?: boolean }, more: { servers: unknown[]; tools: unknown[] } = { servers: [], tools: [] }) {
  const config = {
    ...JSON.parse(JSON.stringify(DEFAULT_AGENT_CONFIG)), id: 'agent-1', name: 'agent-1', handle: 'agent-1', metadata: { created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
    tools: [{ name: 'mcp_box_run', enabled: true, visible: true, restricted: restricted.tool, locked: restricted.locked }, ...more.tools],
    mcp: { servers: [{ name: 'box', transport: 'stdio', command: 'x', restricted: restricted.server, available_tools: [{ name: 'run' }] }, ...more.servers] },
  } as Config
  useDocumentStore.getState().setFilePath('/agents/agent-1.adf', 'local')
  useAgentStore.getState().setConfig(config)
  form = mount(<AgentConfig />)
  await settle()
  const header = form.find((n) => n.type === 'button' && n.props['aria-expanded'] !== undefined && n.children.some((c) => c.text === 'MCP Servers'))[0]
  if (!header.props['aria-expanded']) await press(header)
  await press(form.find((n) => n.type === 'button' && text(n).includes('tools enabled'))[0])
  expect(form.errors).toEqual([])
}

describe('an MCP server that needs approval as a whole', () => {
  it('says so, shows its tool as needing approval, and leaves the tool to the server', async () => {
    await start({ server: true })
    expect(form.text()).toContain(LINE)
    const tool = () => buttons('Needs approval').at(-1)!.props // the section of the servers comes after the built-in tools
    expect(tool()).toMatchObject({ disabled: true, 'aria-pressed': true, title: expect.stringContaining('because the server box does') })
    await press(buttons('Turn off')[0])
    expect(saved()).toEqual([undefined, undefined])
    expect(form.text()).not.toContain(LINE)
    expect(tool()).toMatchObject({ disabled: false, 'aria-pressed': false })
  })

  it('Turn off leaves what the tool asks for itself', async () => {
    await start({ server: true, tool: true })
    await press(buttons('Turn off')[0])
    expect(saved()).toEqual([undefined, true])
  })

  it('the toggle for all its tools lifts it too, and Undo brings it back', async () => {
    await start({ server: true })
    await press(buttons(GROUP)[0])
    expect(saved()).toEqual([undefined, undefined])
    expect(form.text()).toContain('Approval removed from 1 tool')
    await press(buttons('Undo')[0])
    expect(saved()).toEqual([true, undefined])
  })

  it('the toggle works when each tool is locked, and then changes the server alone', async () => {
    await start({ server: true, tool: true, locked: true })
    expect(buttons(GROUP)[0].props.disabled).toBe(false)
    await press(buttons(GROUP)[0])
    expect(saved()).toEqual([undefined, true])
  })

  it('is turned on in the menu of the server', async () => {
    await start({})
    await press(buttons('Need approval for the whole server')[0])
    expect(saved()).toEqual([true, undefined])
    expect(buttons('Need approval for the whole server')).toEqual([])
  })

  it('Remove takes the tools of that server only, also when names begin alike', async () => {
    await start({}, { servers: [{ name: 'box_a', transport: 'stdio', command: 'y' }], tools: [{ name: 'mcp_box_a_run', enabled: true, visible: true }] })
    ;(window as { confirm?: () => boolean }).confirm = () => true
    await press(buttons('Remove')[0])
    const { mcp, tools } = useAgentStore.getState().config!
    expect(mcp!.servers.map((s) => s.name)).toEqual(['box_a'])
    expect(tools.map((t) => t.name).filter((n) => n.startsWith('mcp_box'))).toEqual(['mcp_box_a_run'])
  })

  it('another server whose name begins its own covers it: the card says so, and its toggle cannot lift that', async () => {
    await start({}, { servers: [{ name: 'bo', transport: 'stdio', command: 'y' }, { name: 'box_a', transport: 'stdio', command: 'y', available_tools: [{ name: 'run' }] }], tools: [{ name: 'mcp_box_a_run', enabled: true, visible: true }] })
    expect(form.text()).not.toContain('because the server')
    await press(buttons('Need approval for the whole server')[0])
    expect(form.text().match(/because the server box needs approval: that covers every tool named mcp_box_/g)).toHaveLength(1)
    expect(buttons(GROUP).map((b) => [b.props.disabled, String(b.props.className).includes('cursor-not-allowed')])).toEqual([[false, false], [true, true], [true, true]])
  })

  it('without it the toggle sets the tools only', async () => {
    await start({})
    expect(form.text()).not.toContain(LINE)
    await press(buttons(GROUP)[0])
    expect(saved()).toEqual([undefined, true])
  })
})
