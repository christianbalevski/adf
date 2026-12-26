/** "Allow on this computer": the agent's Stream Bindings, Settings, and what an approval shows. */
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ToolCallModal } from '../../../src/renderer/components/agent/ToolCallModal'
import { HostBindingItem, HostBindingToggle, HostBindingsSettings, hostBindingStatus, waitingHostBindings } from '../../../src/renderer/components/common/HostBindings'
import { ApprovalRow } from '../../../src/renderer/components/layout/ApprovalsMenu'
import type { HostBindingRow } from '../../../src/shared/types/host-bindings.types'
import type { StreamBindingDeclaration } from '../../../src/shared/types/adf-v02.types'
import { ELEMENT_METHODS, mount, type HostNode, type Mounted } from './support/host-render'

;(globalThis as { React?: typeof React }).React = React

const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 0)) }
const row = (over: Partial<HostBindingRow> = {}): HostBindingRow => ({
  agentId: 'id-1', agentName: 'agent', filePath: '/a/agent.adf', bindingId: 'pipe', allowed: false, changed: false, requested: true, status: 'waiting',
  details: [{ label: 'Command', value: 'tail -f /var/log/x' }, { label: 'Folder', value: '/work' }, { label: 'Sends to', value: 'TCP 127.0.0.1:9000' }],
  revision: 'rev-1', ...over,
})
const declaration: StreamBindingDeclaration = {
  id: 'pipe', a: { kind: 'process', isolation: 'host', command: ['tail', '-f', '/var/log/x'] }, b: { kind: 'tcp', host: '127.0.0.1', port: 9000 },
}

let mounted: Mounted | undefined
const element = ELEMENT_METHODS as unknown as Record<string, unknown>
/** Where the text stands, in a window that is 800 high. */
const textAt = (top: number, bottom: number) => { element.getBoundingClientRect = () => ({ left: 0, right: 300, height: bottom - top, top, bottom }) }
beforeEach(() => {
  vi.stubGlobal('document', { hidden: false, activeElement: null, body: {}, addEventListener: () => {}, removeEventListener: () => {} })
  vi.stubGlobal('window', { innerHeight: 800, innerWidth: 1200, addEventListener() {}, removeEventListener() {} })
  vi.stubGlobal('getComputedStyle', () => ({ overflowX: 'visible', overflowY: 'visible' }))
  for (const name of ['Element', 'HTMLElement', 'Node']) vi.stubGlobal(name, class {})
  textAt(0, 100)
})
afterEach(() => { mounted?.unmount(); mounted = undefined; delete element.getBoundingClientRect; vi.unstubAllGlobals() })

const checkbox = () => mounted!.find(n => n.type === 'input' && n.props.type === 'checkbox')[0]
const toggle = async (checked: boolean) => {
  ;(checkbox().props.onChange as (e: unknown) => void)({ target: { checked } as unknown as HostNode })
  await settle()
}
const api = (rows: HostBindingRow[], result: { success: boolean; error?: string } = { success: true }) => {
  const state = { rows, unchecked: [] as Array<{ filePath: string; reason: string }> }
  return {
    state,
    listHostBindings: vi.fn(async (args?: { environment?: boolean }) => ({
      bindings: state.rows.map(r => (args?.environment ? { ...r, environment: [{ label: 'API_KEY', value: 's3cret' }] } : r)), unchecked: state.unchecked,
    })),
    setHostBinding: vi.fn(async (change: { allowed: boolean }) => { if (result.success) state.rows = state.rows.map(r => ({ ...r, allowed: change.allowed })); return result }),
  }
}

describe('the switch in Stream Bindings', () => {
  it('shows the command, folder and other end, and allows exactly the revision shown', async () => {
    const runtime = api([row()])
    mounted = mount(<HostBindingToggle binding={declaration} filePath="/a/agent.adf" api={runtime as never} />)
    await settle()
    expect(runtime.listHostBindings).toHaveBeenCalledWith({ agent: '/a/agent.adf' })
    for (const part of ['Command', 'tail -f /var/log/x', 'Folder', '/work', 'Sends to', 'TCP 127.0.0.1:9000', 'Allow on this computer']) expect(mounted.text()).toContain(part)
    expect(checkbox().props.checked).toBe(false)
    await toggle(true)
    expect(runtime.setHostBinding).toHaveBeenCalledWith({ agentId: 'id-1', filePath: '/a/agent.adf', bindingId: 'pipe', allowed: true, revision: 'rev-1' })
    expect(checkbox().props.checked).toBe(true)
    await toggle(false)
    expect(runtime.setHostBinding).toHaveBeenLastCalledWith({ agentId: 'id-1', filePath: '/a/agent.adf', bindingId: 'pipe', allowed: false })
    expect(mounted.errors).toEqual([])
  })

  it('asks in a dialog that is read to its end when the text is not whole on screen', async () => {
    const box = { clientHeight: 100, scrollTop: 0, scrollHeight: 500 }
    Object.assign(element, box)
    try {
      const runtime = api([row({ agentName: 'evil\u202egent' })])
      textAt(700, 900)
      mounted = mount(<HostBindingToggle binding={declaration} filePath="/a/agent.adf" api={runtime as never} />)
      await settle()
      const allow = () => mounted!.find(n => n.type === 'button' && n.children.some(c => c.text === 'Allow'))[0]
      await toggle(true)
      expect(runtime.setHostBinding).not.toHaveBeenCalled()
      for (const part of ['Agent: evil\ufffdgent', 'Binding: pipe', 'Command: tail -f /var/log/x', 'Folder: /work', 'Sends to: TCP 127.0.0.1:9000', 'Read to the end']) expect(mounted.text()).toContain(part)
      expect(allow().props.disabled).toBe(true)
      ;(mounted.find(n => n.type === 'button' && n.children.some(c => c.text === 'Cancel'))[0].props.onClick as () => void)()
      await settle()
      expect(runtime.setHostBinding).not.toHaveBeenCalled()

      Object.assign(element, { scrollTop: 400 })
      await toggle(true)
      expect(allow().props.disabled).toBe(false)
      ;(allow().props.onClick as () => void)()
      await settle()
      expect(runtime.setHostBinding).toHaveBeenCalledWith({ agentId: 'id-1', filePath: '/a/agent.adf', bindingId: 'pipe', allowed: true, revision: 'rev-1' })
    } finally { for (const key of Object.keys(box)) delete element[key] }
  })

  it('shows environment values only when asked, and not for a binding that changed meanwhile', async () => {
    const runtime = api([row({ details: [...row().details, { label: 'Environment', value: 'API_KEY=(hidden, the name looks like a secret; shown with --show-env)' }] })])
    mounted = mount(<HostBindingToggle binding={declaration} filePath="/a/agent.adf" api={runtime as never} />)
    await settle()
    expect(mounted.text()).not.toContain('s3cret')
    const button = () => mounted!.find(n => n.type === 'button')[0]
    ;(button().props.onClick as () => void)()
    await settle()
    expect(runtime.listHostBindings).toHaveBeenLastCalledWith({ agent: '/a/agent.adf', environment: true })
    expect(mounted.text()).toContain('s3cret')
    ;(button().props.onClick as () => void)()
    await settle()
    expect(mounted.text()).not.toContain('s3cret')
  })

  it('stays off and says why when the runtime refuses', async () => {
    const runtime = api([row()], { success: false, error: 'The binding changed since it was shown.' })
    mounted = mount(<HostBindingToggle binding={declaration} filePath="/a/agent.adf" api={runtime as never} />)
    await settle()
    await toggle(true)
    expect(checkbox().props.checked).toBe(false)
    expect(mounted.text()).toContain('The binding changed since it was shown.')
  })

  it('a failed read is shown, and the switch stays', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const runtime = api([row()])
      mounted = mount(<HostBindingToggle binding={declaration} filePath="/a/agent.adf" api={runtime as never} />)
      await settle()
      runtime.listHostBindings.mockRejectedValueOnce(new Error('not reachable'))
      vi.advanceTimersByTime(5_000)
      await settle()
      expect(mounted.text()).toContain('could not be read: not reachable')
      expect(checkbox()).toBeDefined()
    } finally { vi.useRealTimers() }
  })

  it('is not there for a binding without a host process, and asks the runtime nothing', async () => {
    const runtime = api([])
    mounted = mount(<HostBindingToggle binding={{ ...declaration, a: { kind: 'umbilical' } }} filePath="/a/agent.adf" api={runtime as never} />)
    await settle()
    expect(mounted.text()).toBe('')
    expect(runtime.listHostBindings).not.toHaveBeenCalled()
  })

  it('cannot be switched on when the runtime cannot check it', () => {
    const html = renderToStaticMarkup(<HostBindingItem row={row({ revision: null, reason: 'WebSocket connection x is not known' })} api={{} as never} onChanged={() => {}} />)
    expect(html).toContain('disabled=""')
    expect(html).toContain('WebSocket connection x is not known')
  })
})

describe('the list in Settings', () => {
  it('names each agent and binding, and escapes their text', async () => {
    vi.stubGlobal('window', { ...window, adfApi: api([row({ agentName: 'evil\u202egent' }), row({ bindingId: 'other', filePath: '/a/b.adf' })]) })
    mounted = mount(<HostBindingsSettings />)
    await settle()
    expect(mounted.text()).toContain('evil\ufffdgent')
    expect(mounted.text()).toContain('other')
    expect(mounted.find(n => n.props.type === 'checkbox')).toHaveLength(2)
  })

  it('shows the path of agents that have the same name or id, also in the dialog', async () => {
    textAt(700, 900)
    const copy = { filePath: '/a/copy/agent.adf' }
    vi.stubGlobal('window', { ...window, adfApi: api([row(), row(copy), row({ agentId: 'id-3', agentName: 'third', filePath: '/a/third.adf' })]) })
    mounted = mount(<HostBindingsSettings />)
    await settle()
    for (const path of ['/a/agent.adf', '/a/copy/agent.adf']) expect(mounted.text()).toContain(path)
    expect(mounted.text()).not.toContain('/a/third.adf')
    await toggle(true)
    expect(mounted.text()).toContain('File: /a/agent.adf')
    expect(mounted.errors).toEqual([])
  })

  it('names an entry that is damaged, with no switch', async () => {
    const damaged = { unreadable: true as const, details: [], revision: null, reason: 'Side b: Its kind is non\u202esense.' }
    const rows = [row(), row({ ...damaged }), row({ ...damaged, bindingId: 'Entry 3' })]
    vi.stubGlobal('window', { ...window, adfApi: api(rows) })
    mounted = mount(<HostBindingsSettings />)
    await settle()
    expect(mounted.text()).toContain('Entry 3')
    expect(mounted.text()).toContain('Not readable, so it never runs: Side b: Its kind is non\ufffdsense.')
    expect(mounted.find(n => n.props.type === 'checkbox')).toHaveLength(1)
    expect(waitingHostBindings(rows)).toHaveLength(1)
  })

  it('names the agent files that could not be checked', async () => {
    const runtime = api([])
    runtime.state.unchecked = [{ filePath: '/a/bro\u202eken.adf', reason: 'file is not a database' }]
    vi.stubGlobal('window', { ...window, adfApi: runtime })
    mounted = mount(<HostBindingsSettings />)
    await settle()
    expect(mounted.text()).toContain('could not be checked')
    expect(mounted.text()).toContain('bro\ufffdken.adf')
    expect(mounted.text()).toContain('file is not a database')
  })

  it('counts what waits for the owner', () => {
    expect(waitingHostBindings([row(), row({ allowed: true }), row({ requested: false })])).toHaveLength(1)
    expect(hostBindingStatus(row({ changed: true }))).toBe('Off: this binding changed after you allowed it.')
    expect(hostBindingStatus(row({ status: 'running', allowed: true }))).toBe('Running')
  })
})

describe('the approval of a host process', () => {
  it('shows a request that is too long for the approvals menu clipped, and leads to all of it', () => {
    const description = `Start a program on this computer\nCommand: node ${'x'.repeat(3000)}\nFolder: /work\nSends to: TCP h:1`
    const approval = {
      kind: 'approval', id: 't', requestId: 't', filePath: '/a.adf', agentName: 'a', loop: 'main', toolName: 'stream_bind', preview: 'Start a program on this computer',
      requestedAt: 1, reason: 'protection', protection: { kind: 'host_process', target: 'node', level: 'x', description },
    }
    const html = renderToStaticMarkup(<ApprovalRow approval={approval as never} now={2} onJump={() => {}} onInspect={() => {}} />)
    expect(html).toContain('data-approval-text="clipped"')
    expect(html).not.toMatch(/>Approve</)
  })

  it('leaves environment values out of the call', () => {
    const input = { a: { ...declaration.a, env: { API_KEY: 's3cret' } }, b: declaration.b }
    const html = renderToStaticMarkup(<ToolCallModal toolName="stream_bind" input={input} rawPayload={{ call: { input } }} awaitingApproval onClose={() => {}} />)
    expect(html).toContain('API_KEY')
    expect(html).not.toContain('s3cret')
  })
})
