/** Allowing an agent to use an MCP server of the settings, in Studio. */
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentMcpAccess, McpAccessWaiting } from '../../../src/renderer/components/mcp/McpAccess'
import { McpAccessPrompt } from '../../../src/renderer/components/mcp/McpAccessPrompt'
import { McpAccessSettings } from '../../../src/renderer/components/mcp/McpAccessSettings'
import { accessStatus, accessUses, agentName, agentPlaces, sortAccess } from '../../../src/renderer/components/mcp/mcp-access-model'
import { mcpStatusView } from '../../../src/renderer/components/agent/config-panel-model'
import { describeAccess } from '../../../src/main/services/mcp-access'
import { useAppStore } from '../../../src/renderer/stores/app.store'
import { useFailureNoticesStore } from '../../../src/renderer/stores/failure-notices.store'
import { ACCESS_CHANGED, REVOKED_BY_OWNER } from '../../../src/shared/utils/approval-text'
import type { McpServerConfig } from '../../../src/shared/types/adf-v02.types'
import type { McpServerRegistration } from '../../../src/shared/types/ipc.types'
import type { McpAccessRow } from '../../../src/shared/types/mcp-access.types'
import { ELEMENT_METHODS, mount, type HostNode, type Mounted } from './support/host-render'

;(globalThis as { React?: typeof React }).React = React

/** Several turns: the clock is simulated, and a timer React has not started yet would miss the time a test lets pass. */
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 2)) }
const row: McpAccessRow = {
  agentId: 'id-1', agentName: 'agent', filePath: '/a/agent.adf', serverName: 'tracker', state: 'off', hasVariables: true,
  details: [{ label: 'Server', value: 'tracker' }, { label: 'The agent sets', value: 'TRACKER_API_URL=https://a.example' }], revision: 'rev-1',
}
let mounted: Mounted | undefined
/** Another runtime per test: a refused question stays refused in its own. */
let runtimeId = ''
let runs = 0
const later = async (ms: number) => { vi.advanceTimersByTime(ms); await settle() }
/** Past the pause a new question, or a list that moved, makes before it takes an answer. */
const pause = () => later(900)
const poll = () => later(5_000)
const element = ELEMENT_METHODS as unknown as Record<string, unknown>
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] })
  runtimeId = `runtime-${runs++}`
  vi.stubGlobal('document', { hidden: false, activeElement: null, body: {}, addEventListener: () => {}, removeEventListener: () => {} })
  vi.stubGlobal('window', { innerHeight: 800, innerWidth: 1200, addEventListener() {}, removeEventListener() {} })
  for (const name of ['Element', 'HTMLElement', 'Node']) vi.stubGlobal(name, class {})
  Object.assign(element, { clientHeight: 500, scrollTop: 0, scrollHeight: 400 })
})
afterEach(() => { mounted?.unmount(); mounted = undefined; for (const k of ['clientHeight', 'scrollTop', 'scrollHeight']) delete element[k]; vi.unstubAllGlobals(); vi.useRealTimers() })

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
  list.listMcpAccess.mockRejectedValueOnce(new Error('not reachable'))
  await later(60_000)
  expect(mounted.text()).toBe('')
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

describe('the question', () => {
  const ask = async (runtime: unknown) => {
    openRuntimeApi.api = runtime
    mounted = mount(<McpAccessPrompt runtime={runtimeId} filePath="/a/agent.adf" waiting={['tracker']} />)
    await settle()
  }
  const asked = () => mounted!.text().includes('Allow this agent')

  it('goes away while the answer is saved, and the list is read again after it', async () => {
    const runtime = api(row)
    let saved = () => {}
    runtime.setMcpAccess.mockImplementationOnce(() => new Promise(resolve => { saved = () => resolve({ success: true }) }))
    await ask(runtime)
    await pause()
    await press('Reject')
    expect(asked()).toBe(false)
    expect(runtime.listMcpAccess).toHaveBeenCalledTimes(1)
    saved()
    await settle()
    expect(runtime.listMcpAccess).toHaveBeenCalledTimes(2)
  })

  it.each([['Allow', 'allowed'], ['Reject', 'rejected']])('a failed %s says that the server was not %s', async (answer, word) => {
    useFailureNoticesStore.setState({ notices: [] } as never)
    await ask(api(row, 'The disk is full.'))
    await pause()
    await press(answer)
    expect(JSON.stringify(useFailureNoticesStore.getState())).toContain(`tracker was not ${word}`)
    expect(asked()).toBe(false)
  })

  it('is not there without a revision, nor after a failed read', async () => {
    await ask(api({ ...row, revision: null }))
    expect(asked()).toBe(false)
    mounted!.unmount()
    const runtime = api(row)
    await ask(runtime)
    expect(asked()).toBe(true)
    runtime.listMcpAccess.mockRejectedValueOnce(new Error('not reachable'))
    await poll()
    expect(asked()).toBe(false)
  })

  it('comes again when the agent goes back to what was allowed before', async () => {
    let now: McpAccessRow = row
    const runtime = { listMcpAccess: vi.fn(async () => ({ servers: [now], unchecked: [] })), setMcpAccess: vi.fn(async () => { now = { ...now, state: 'allowed' }; return { success: true } }) }
    await ask(runtime)
    for (const revision of ['rev-2', 'rev-1']) {
      await pause()
      await press('Allow')
      expect(asked()).toBe(false)
      now = { ...row, state: 'changed', revision }
      await poll()
      expect(asked()).toBe(true)
    }
  })
})

it('closing the question is Not now', async () => {
  const runtime = api(row)
  openRuntimeApi.api = runtime
  mounted = mount(<McpAccessPrompt runtime={runtimeId} filePath="/a/agent.adf" waiting={['tracker']} />)
  await settle()
  // Too early: the dialog opens again.
  const close = async () => { (mounted!.find(n => n.type === 'dialog')[0].props.onClose as () => void)(); await settle() }
  const cancel = { preventDefault: vi.fn() }
  ;(mounted.find(n => n.type === 'dialog')[0].props.onCancel as (e: unknown) => void)(cancel)
  expect(cancel.preventDefault).toHaveBeenCalled()
  await close()
  expect(mounted.text()).toContain('Allow this agent')
  await pause()
  await close()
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
  /** Its first text is the name, then the place. */
  const agents = () => toggles().map(n => textOf(n.children[1].children[0]))
  const dimmed = () => mounted!.find(n => n.props['aria-disabled'] === true).map(n => n.props['aria-label'])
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
    await pause()
    await click(labelled('Reject tracker for two'))
    expect(list.setMcpAccess).toHaveBeenLastCalledWith({ agentId: 'two', filePath: '/a/two.adf', serverName: 'tracker', allowed: false })
    expect(chosen()).toEqual(['Waiting (0)'])
    expect(mounted!.text()).toContain('None waiting.')
    await press('Rejected (3)')
    expect(agents()).toEqual(['no', 'one', 'two'])
    expect(button('Revoke')).toBeUndefined()
    expect(button('Reject')).toBeUndefined()
    expect(mounted!.errors).toEqual([])
  })

  it('shows all when nothing waits, also when something waits later or a read fails', async () => {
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
    // Nor when the list is empty for a while.
    list.set([])
    await poll()
    expect(mounted!.text()).toBe('')
    list.set([entry('new', 'off')])
    await poll()
    expect(chosen()).toEqual(['All'])
  })

  it('a second press does not answer for the agent that moved under the pointer, and the buttons show it', async () => {
    const list = await table([entry('one', 'off'), entry('three', 'off'), entry('two', 'off')])
    expect(dimmed()).toEqual([])
    await click(labelled('Reject tracker for one'))
    expect(dimmed()).toHaveLength(4)
    await later(200)
    for (const label of ['Reject tracker for two', 'Allow… tracker for two']) await click(labelled(label))
    expect(list.setMcpAccess).toHaveBeenCalledTimes(1)
    expect(mounted!.text()).not.toContain('Allow this agent')
    await later(600)
    expect(dimmed()).toEqual([])
    await click(labelled('Reject tracker for two'))
    expect(list.setMcpAccess).toHaveBeenCalledTimes(2)
  })

  it('only a row that changed or moved pauses', async () => {
    const list = await table([entry('one', 'off'), entry('two', 'off'), entry('three', 'off')])
    // In the order of the table: one, three, two.
    list.set([entry('one', 'off'), entry('two', 'changed'), entry('three', 'off')])
    await poll()
    expect(dimmed()).toEqual(['Allow… tracker for two', 'Reject tracker for two'])
    await click(labelled('Reject tracker for two'))
    expect(list.setMcpAccess).not.toHaveBeenCalled()
    await click(labelled('Reject tracker for one'))
    expect(list.setMcpAccess).toHaveBeenCalledTimes(1)
  })

  it.each(['Allow', 'Cancel'])('after %s in the question no row takes a press for a moment, also before the rows move', async (answer) => {
    const list = await table([entry('one', 'off'), entry('two', 'off')])
    let saved = () => {}
    list.setMcpAccess.mockImplementationOnce(() => new Promise(resolve => { saved = () => resolve({ success: true }) }))
    await click(labelled('Allow… tracker for one'))
    await press(answer)
    list.setMcpAccess.mockClear()
    expect(dimmed()).toHaveLength(4)
    await click(labelled('Reject tracker for two'))
    expect(list.setMcpAccess).not.toHaveBeenCalled()
    await pause()
    await click(labelled('Reject tracker for two'))
    expect(list.setMcpAccess).toHaveBeenCalledTimes(1)
    saved()
    await settle()
  })

  it('nor when the question goes away with its row', async () => {
    const list = await table([entry('one', 'off'), entry('two', 'off')])
    await click(labelled('Allow… tracker for two'))
    list.set([entry('one', 'off')])
    await poll()
    expect(mounted!.text()).not.toContain('Allow this agent')
    expect(dimmed()).toHaveLength(2)
    await pause()
    expect(dimmed()).toEqual([])
  })

  it('Enter held on an answer does not open the row that gets the focus', async () => {
    await table([entry('one', 'off')])
    const held = (key: string, repeat: boolean) => {
      const preventDefault = vi.fn()
      ;(toggles()[0].props.onKeyDown as (e: unknown) => void)({ key, repeat, preventDefault })
      return preventDefault.mock.calls.length === 1
    }
    expect([held('Enter', true), held('Enter', false), held('Tab', true)]).toEqual([true, false, false])
  })

  it('agent and server names are never cut', async () => {
    const name = 'Quarterly revenue reconciliation assistant for the finance team'
    await table([entry(`${name} (copy)`, 'off', { serverName: 'snowflake-warehouse-readonly-production' }), entry(name, 'off')])
    const cut: string[] = []
    const walk = (n: HostNode, above: string) => {
      const classes = `${above} ${String(n.props.className ?? '')}`
      if (n.type === '#text' && /^(Quarterly|snowflake)/.test(n.text ?? '') && /truncate|line-clamp|text-ellipsis|overflow-hidden/.test(classes)) cut.push(n.text!)
      n.children.forEach(c => walk(c, classes))
    }
    walk(mounted!.find(n => n.props.role === 'table')[0], '')
    expect(cut).toEqual([])
    expect(agents()).toEqual([name, `${name} (copy)`])
  })

  it('a second press on the same button is not a second answer', async () => {
    const list = await table([entry('one', 'off')])
    let saved = () => {}
    list.setMcpAccess.mockImplementationOnce(() => new Promise(resolve => { saved = () => resolve({ success: true }) }))
    await click(labelled('Reject tracker for one'))
    // It keeps the focus, and takes the press: `disabled` does neither.
    expect(labelled('Reject tracker for one').props).toMatchObject({ 'aria-disabled': true })
    expect(labelled('Reject tracker for one').props.disabled).toBeFalsy()
    await click(labelled('Reject tracker for one'))
    saved()
    await settle()
    expect(list.setMcpAccess).toHaveBeenCalledTimes(1)
  })

  it('after an answer the focus goes to the next line, not to a button that answers', async () => {
    const focused: unknown[] = []
    vi.spyOn(ELEMENT_METHODS, 'focus').mockImplementation(function (this: HostNode) { focused.push(this.props['aria-label']) } as never)
    try {
      await table([entry('one', 'off'), entry('two', 'off')])
      focused.length = 0
      await click(labelled('Reject tracker for one'))
      expect(focused).toEqual(['Details of two, tracker'])
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('Allow… asks first; Revoke acts at once', async () => {
    const list = await table([entry('one', 'revoked')])
    await click(labelled('Allow… tracker for one'))
    expect(mounted!.text()).toContain('Allow this agent to use your MCP server')
    expect(list.setMcpAccess).not.toHaveBeenCalled()
    await press('Allow')
    expect(list.setMcpAccess).toHaveBeenLastCalledWith({ agentId: 'one', filePath: '/a/one.adf', serverName: 'tracker', allowed: true, revision: 'rev-one' })
    await pause()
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

  it('Open agent leads to the approval; an open that another one replaced is no error, a thrown one is', async () => {
    const closed = { reason: 'cannot be read while the agent is closed.', revision: null }
    await table([entry('one', 'off', closed)])
    useAppStore.setState({ showSettings: true, rightPanel: null, agentSubTab: 'loop', pendingConfigSection: null } as never)
    openFile.mockResolvedValueOnce({ success: false, overtaken: true, error: 'A later open replaced this one.' })
    await click(labelled('Open agent one'))
    expect(mounted!.text()).not.toContain('A later open')
    expect(useAppStore.getState()).toMatchObject({ showSettings: true, pendingConfigSection: null })
    openFile.mockRejectedValueOnce(new Error('not reachable'))
    await click(labelled('Open agent one'))
    expect(mounted!.text()).toContain('not reachable')
    openFile.mockResolvedValueOnce({ success: true, filePath: '/a/one.adf' })
    await click(labelled('Open agent one'))
    expect(useAppStore.getState()).toMatchObject({ showSettings: false, rightPanel: 'agent', agentSubTab: 'config', pendingConfigSection: 'MCP Servers' })
  })

  it('shows what the agent gets, and the place of a name that a hidden line has too, also to a screen reader', async () => {
    const details = [{ label: 'Runs', value: 'on this computer, with your permissions' }, { label: 'Uses', value: 'your sign-in' }]
    await table([entry('same', 'off', { filePath: '/x/one.adf', details }), entry('same', 'allowed', { filePath: '/x/two.adf' }), entry('shut', 'off', { filePath: '/x/a.adf', revision: null }), entry('shut', 'revoked', { filePath: '/x/b.adf' })])
    expect(agents()).toEqual(['same', 'shut'])
    expect(mounted!.text()).toContain('the host, your sign-in')
    expect(mounted!.text()).toContain('same one.adf')
    for (const label of ['Allow… tracker for same (one.adf)', 'Reject tracker for same (one.adf)', 'Details of same (one.adf), tracker', 'Open agent shut (a.adf)']) expect(labelled(label), label).toBeDefined()
    await press('Allowed (1)')
    expect(labelled('Revoke tracker for same (two.adf)')).toBeDefined()
  })

  it('names that look the same count as the same, and a blank one is its file name', () => {
    const at = (agentName: string, file: string) => entry(agentName, 'off', { filePath: `/a/${file}.adf` })
    const rows = [at('invoice bot', '1'), at('invoice  bot ', '2'), at('Zo\u00eb', '3'), at('Zoe\u0308', '4'), at('  ', '5'), at('other', '6')]
    expect(rows.map(r => agentPlaces(rows).get(r.filePath))).toEqual(['1.adf', '2.adf', '3.adf', '4.adf', undefined, undefined])
    expect(agentName(rows[4])).toBe('5.adf')
  })

  it('a reason keeps the status in front of it', () => {
    const reason = 'The credentials are locked.'
    expect(accessStatus({ ...row, state: 'revoked', reason })).toBe(`Rejected. ${reason}`)
    expect(accessStatus({ ...row, state: 'changed', reason })).toBe(`Waiting again. ${reason}`)
    expect(accessStatus({ ...row, state: 'changed' })).toBe(`Waiting again: ${ACCESS_CHANGED}.`)
  })

  it('only agents with the same name show what tells their files apart', () => {
    const at = (filePath: string, agentName = 'agent') => entry(agentName, 'off', { filePath })
    const rows = [at('/x/agent.adf'), at('/y/agent.adf'), at('/y/other.adf'), at('/y/single.adf', 'single'), at('C:\\x\\n.adf', 'n'), at('C:\\y\\n.adf', 'n')]
    expect(rows.map(r => agentPlaces(rows).get(r.filePath))).toEqual(['x', '/y/agent.adf', 'other.adf', undefined, 'x', 'y'])
    // Two servers of one agent are one name.
    expect(agentPlaces([rows[3], { ...rows[3], serverName: 'second' }]).size).toBe(0)
  })

  it('says in a few words what the agent gets of the owner', () => {
    const uses = (registration: Partial<McpServerRegistration>, onHost: boolean) =>
      accessUses({ details: describeAccess({ name: 'x' } as McpServerConfig, { id: 'x', name: 'x', ...registration } as McpServerRegistration, onHost, [{ name: 'A', value: 'b' }]) })
    expect(uses({ command: 'x', args: ['--key=abc'], env: [{ key: 'A', value: '1' }, { key: 'B', value: '2' }], auth: { args: ['login'] }, credentialFiles: [{ path: 'c.json' }] } as never, true)).toBe('the host, your values, your arguments, your credential files, your sign-in')
    expect(uses({ type: 'http', url: 'https://x.example/mcp?key=abc', bearerTokenEnvVar: 'T', env: [{ key: 'T', value: '1' }], headers: [{ key: 'X-A', value: '1' }, { key: 'X-B', value: '2' }] } as never, false)).toBe('your address, your token, your headers')
    expect(uses({ command: 'x' }, false)).toBe('')
  })
})
