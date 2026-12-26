/** Allowing an agent to use an MCP server of the settings, in Studio. */
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentMcpAccess, McpAccessWaiting } from '../../../src/renderer/components/mcp/McpAccess'
import { McpAccessPrompt } from '../../../src/renderer/components/mcp/McpAccessPrompt'
import { McpAccessSettings } from '../../../src/renderer/components/mcp/McpAccessSettings'
import { accessUses, agentPlace, sortAccess } from '../../../src/renderer/components/mcp/mcp-access-model'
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
const openFile = vi.hoisted(() => vi.fn())
vi.mock('../../../src/renderer/hooks/useAdfFile', () => ({ useAdfFile: () => ({ openFile }) }))
const show = async (runtime: ReturnType<typeof api>) => {
  mounted = mount(<AgentMcpAccess server="tracker" filePath="/a/agent.adf" api={runtime as never} />)
  await settle()
}

it('shows the variables, asks, allows the revision shown, and revokes', async () => {
  const runtime = api(row)
  await show(runtime)
  expect(mounted!.text()).toContain('Waiting: off until you allow it. The agent supplies values of its own.')
  expect(mounted!.text()).not.toContain('TRACKER_API_URL')
  await press('Details')
  expect(mounted!.text()).toContain('TRACKER_API_URL=https://a.example')
  await press('Hide details')
  expect(mounted!.text()).not.toContain('TRACKER_API_URL')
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
  await press('Not now')
  // Not an answer yet.
  expect(mounted!.text()).toContain('Allow this agent')
  await pause()
  await press('Not now')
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

it('a server that needs approval again can also be rejected; its details name the server', async () => {
  const runtime = api({ ...row, state: 'changed' })
  await show(runtime)
  expect(mounted!.text()).toContain('Waiting again:')
  await press('Details')
  expect(mounted!.text()).toContain('Server tracker')
  expect(button('Allow…')).toBeDefined()
  await press('Reject')
  expect(runtime.setMcpAccess).toHaveBeenCalledWith({ agentId: 'id-1', filePath: '/a/agent.adf', serverName: 'tracker', allowed: false })
})

it('the status of a revoked server is not that it waits', () => {
  expect(mcpStatusView('needs_approval', 'x')!.label).toBe('Waiting for approval')
  expect(mcpStatusView('needs_approval', `"x" is off for this agent: ${REVOKED_BY_OWNER}.`)!.label).toBe('Rejected')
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
  await press('All')
  const text = mounted.text()
  expect(text.indexOf('waits')).toBeLessThan(text.indexOf('has'))
  expect(text).toContain('Rejected')
  expect(text).toContain('unreadable')
  expect(text).not.toContain('free')
  mounted.unmount()
  mounted = mount(<McpAccessWaiting onOpen={() => {}} />)
  await settle()
  expect(mounted.text()).toBe('1 MCP server waiting for approval')
})

it('a server that runs although it needs approval now says so, and can be rejected', async () => {
  const runtime = api(row)
  mounted = mount(<AgentMcpAccess server="tracker" filePath="/a/agent.adf" api={runtime as never} status="connected" />)
  await settle()
  expect(mounted.text()).toContain('It still runs')
  await press('Reject')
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

it('Reject in the question is saved without reading to the end, after the pause, and not asked again', async () => {
  const runtime = api(row)
  openRuntimeApi.api = runtime
  // The end of the text is not on screen.
  Object.assign(element, { scrollHeight: 5000 })
  const ask = async () => {
    mounted?.unmount()
    mounted = mount(<McpAccessPrompt runtime={runtimeId} filePath="/a/agent.adf" waiting={['tracker']} />)
    await settle()
  }
  await ask()
  expect(button('Reject').props.disabled).toBe(true)
  await press('Reject')
  expect(runtime.setMcpAccess).not.toHaveBeenCalled()
  await pause()
  expect(button('Allow').props.disabled).toBe(true)
  expect(button('Reject').props.disabled).toBe(false)
  // Enter goes to the button with the focus: never this one by itself.
  expect(button('Reject').props.autoFocus).toBeUndefined()
  await press('Reject')
  expect(runtime.setMcpAccess).toHaveBeenCalledTimes(1)
  expect(runtime.setMcpAccess).toHaveBeenCalledWith({ agentId: 'id-1', filePath: '/a/agent.adf', serverName: 'tracker', allowed: false })
  expect(mounted!.text()).not.toContain('Allow this agent')
  runtimeId = `${runtimeId}-restarted`
  await ask()
  expect(mounted!.text()).not.toContain('Allow this agent')
})

it('closing the question is Not now', async () => {
  const runtime = api(row)
  openRuntimeApi.api = runtime
  mounted = mount(<McpAccessPrompt runtime={runtimeId} filePath="/a/agent.adf" waiting={['tracker']} />)
  await settle()
  await pause()
  ;(mounted.find(n => n.type === 'dialog')[0].props.onClose as () => void)()
  await settle()
  expect(mounted.text()).not.toContain('Allow this agent')
  expect(runtime.setMcpAccess).not.toHaveBeenCalled()
})

describe('the table in Settings', () => {
  const entry = (agentName: string, state: McpAccessRow['state'], more: Partial<McpAccessRow> = {}): McpAccessRow =>
    ({ ...row, agentName, agentId: agentName, filePath: `/a/${agentName}.adf`, revision: `rev-${agentName}`, hasVariables: false, state, ...more })
  const table = async (first: McpAccessRow[]) => {
    let servers = first
    const list = {
      listMcpAccess: vi.fn(async () => ({ servers, unchecked: [] })),
      setMcpAccess: vi.fn(async (change: { filePath: string; allowed: boolean }) => {
        servers = servers.map(r => (r.filePath === change.filePath ? { ...r, state: change.allowed ? 'allowed' as const : 'revoked' as const } : r))
        return { success: true }
      }),
    }
    Object.assign(window, { adfApi: list })
    mounted = mount(<McpAccessSettings />)
    await settle()
    return { ...list, set: (next: McpAccessRow[]) => { servers = next } }
  }
  const toggles = () => mounted!.find(n => n.type === 'button' && 'aria-expanded' in n.props)
  const agents = () => toggles().map(n => textOf(n.children[1]))
  const filters = () => mounted!.find(n => n.props.role === 'radio').map(textOf)
  const chosen = () => mounted!.find(n => n.props.role === 'radio' && n.props['aria-checked'] === true).map(textOf)
  const labelled = (label: string) => mounted!.find(n => n.props['aria-label'] === label)[0]
  const click = async (node: HostNode) => { (node.props.onClick as () => void)(); await settle() }

  it('those that wait come first, then by agent and server', async () => {
    const rows = [entry('b', 'allowed', { serverName: 'z' }), entry('z', 'off'), entry('b', 'allowed', { serverName: 'a' }), entry('a', 'revoked'), entry('c', 'changed')]
    expect(sortAccess(rows).map(r => `${r.agentName} ${r.serverName}`)).toEqual(['c tracker', 'z tracker', 'a tracker', 'b a', 'b z'])
    await table(rows)
    await press('All')
    expect(agents()).toEqual(['c', 'z', 'a', 'b', 'b'])
  })

  it('shows those that wait, and stays there after an answer', async () => {
    const list = await table([entry('one', 'off'), entry('two', 'changed'), entry('has', 'allowed'), entry('no', 'revoked')])
    expect(filters()).toEqual(['All', 'Waiting (2)', 'Allowed (1)', 'Rejected (1)'])
    expect(chosen()).toEqual(['Waiting (2)'])
    expect(agents()).toEqual(['one', 'two'])
    expect(mounted!.text()).toContain('Waiting again')
    await click(labelled('Reject tracker for one'))
    expect(list.setMcpAccess).toHaveBeenLastCalledWith({ agentId: 'one', filePath: '/a/one.adf', serverName: 'tracker', allowed: false })
    expect(agents()).toEqual(['two'])
    await click(labelled('Reject tracker for two'))
    expect(list.setMcpAccess).toHaveBeenLastCalledWith({ agentId: 'two', filePath: '/a/two.adf', serverName: 'tracker', allowed: false })
    expect(chosen()).toEqual(['Waiting (0)'])
    expect(mounted!.text()).toContain('None waiting.')
    await press('Rejected (3)')
    expect(agents()).toEqual(['no', 'one', 'two'])
    expect(button('Revoke')).toBeUndefined()
    expect(mounted!.errors).toEqual([])
  })

  it('shows all when nothing waits, also when something waits later or a read fails', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const poll = async () => { vi.advanceTimersByTime(5_000); await settle() }
    try {
      const list = await table([entry('has', 'allowed')])
      expect(chosen()).toEqual(['All'])
      list.set([entry('has', 'allowed'), entry('new', 'off')])
      await poll()
      expect(chosen()).toEqual(['All'])
      expect(agents()).toEqual(['new', 'has'])
      list.listMcpAccess.mockRejectedValueOnce(new Error('not reachable'))
      await poll()
      expect(mounted!.text()).toContain('not reachable')
      expect(chosen()).toEqual(['All'])
      expect(agents()).toEqual(['new', 'has'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('Allow… asks first; Revoke acts at once', async () => {
    const list = await table([entry('one', 'revoked')])
    await click(labelled('Allow… tracker for one'))
    expect(mounted!.text()).toContain('Allow this agent to use your MCP server')
    expect(list.setMcpAccess).not.toHaveBeenCalled()
    await press('Allow')
    expect(list.setMcpAccess).toHaveBeenLastCalledWith({ agentId: 'one', filePath: '/a/one.adf', serverName: 'tracker', allowed: true, revision: 'rev-one' })
    await click(labelled('Revoke tracker for one'))
    expect(list.setMcpAccess).toHaveBeenLastCalledWith({ agentId: 'one', filePath: '/a/one.adf', serverName: 'tracker', allowed: false })
  })

  it('details are closed until the row is pressed; a row with values of the agent says so', async () => {
    await table([entry('one', 'off', { hasVariables: true }), entry('two', 'off')])
    expect(toggles().map(n => n.props['aria-expanded'])).toEqual([false, false])
    expect(mounted!.text().match(/agent values/g)).toHaveLength(1)
    expect(mounted!.text()).not.toContain('TRACKER_API_URL')
    await click(toggles()[0])
    expect(toggles().map(n => n.props['aria-expanded'])).toEqual([true, false])
    expect(mounted!.text()).toContain('TRACKER_API_URL=https://a.example')
    expect(mounted!.text()).toContain('/a/one.adf')
    expect(mounted!.text()).toContain('Waiting: off until you allow it.')
    await click(toggles()[0])
    expect(mounted!.text()).not.toContain('TRACKER_API_URL')
  })

  it('an agent that cannot be read now has Open agent in place of Allow…, and Reject', async () => {
    const reason = 'cannot be read while the agent is closed. Open or start the agent to check it.'
    const list = await table([entry('one', 'off', { reason, revision: null })])
    expect(button('Allow…')).toBeUndefined()
    openFile.mockResolvedValueOnce({ success: false, error: 'The file is gone.' })
    await click(labelled('Open agent one'))
    expect(openFile).toHaveBeenCalledWith('/a/one.adf', undefined)
    expect(mounted!.text()).toContain('The file is gone.')
    await click(toggles()[0])
    expect(mounted!.text()).toContain(reason)
    await click(labelled('Reject tracker for one'))
    expect(list.setMcpAccess).toHaveBeenCalledWith({ agentId: 'one', filePath: '/a/one.adf', serverName: 'tracker', allowed: false })
  })

  it('only agents with the same name show what tells their files apart', () => {
    const at = (filePath: string, agentName = 'agent') => entry(agentName, 'off', { filePath })
    const rows = [at('/x/agent.adf'), at('/y/agent.adf'), at('/y/other.adf'), at('/y/single.adf', 'single'), at('C:\\x\\n.adf', 'n'), at('C:\\y\\n.adf', 'n')]
    expect(rows.map(r => agentPlace(r, rows))).toEqual(['x', '/y/agent.adf', 'other.adf', undefined, 'x', 'y'])
    // Two servers of one agent are one name.
    expect(agentPlace(rows[3], [rows[3], { ...rows[3], serverName: 'second' }])).toBeUndefined()
  })

  it('says in a few words what the agent gets of the owner', () => {
    const uses = (...values: string[]) => values.map(value => ({ label: 'Uses', value }))
    expect(accessUses({ details: [{ label: 'Server', value: 'x' }, { label: 'Runs', value: 'on this computer' }, ...uses('your values for A, B', 'your sign-in, if you have signed in')] })).toBe('this computer, your values, your sign-in')
    expect(accessUses({ details: uses('your address, which can contain a key', 'your headers X-A, X-B', 'your credential files') })).toBe('your address, your headers, your credential files')
    expect(accessUses({ details: row.details })).toBe('')
  })
})
