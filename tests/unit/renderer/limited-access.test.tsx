/**
 * Limited access in Studio: the choice in an agent's review reaches the
 * accept, through the claim step too, and Config > Security limits an agent
 * that is accepted already.
 */
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentLimitedAccess, AuthorizedCode } from '../../../src/renderer/components/common/LimitedAccess'
import { AgentReviewDialog, ReviewContent } from '../../../src/renderer/components/common/AgentReviewDialog'
import { useAgentStore } from '../../../src/renderer/stores/agent.store'
import { useAppStore } from '../../../src/renderer/stores/app.store'
import { useDocumentStore } from '../../../src/renderer/stores/document.store'
import { mount, type HostNode, type Mounted } from './support/host-render'
import { stubPanelWindow } from './support/panel-window'

;(globalThis as { React?: typeof React }).React = React

let ui: Mounted
afterEach(() => {
  ui?.unmount()
  useAgentStore.getState().reset()
  useDocumentStore.getState().reset()
  useAppStore.getState().setAgentReviewDialog(false)
  vi.unstubAllGlobals()
})

const FILE = '/agents/agent-1.adf'
const settle = () => new Promise(resolve => setTimeout(resolve, 20))
const textOf = (node: HostNode): string => (node.text ?? '') + node.children.map(textOf).join('')
const buttons = (label: string) => ui.find(n => n.type === 'button' && textOf(n) === label)
const click = async (label: string) => {
  expect(buttons(label), label).toHaveLength(1)
  ;(buttons(label)[0].props.onClick as (e: unknown) => void)({ preventDefault() {}, stopPropagation() {} })
  await settle()
}
const toggle = () => ui.find(n => n.props.role === 'switch' && n.props['aria-label'] === 'Limited access')[0]
const flip = async () => { (toggle().props.onClick as (e: unknown) => void)({ preventDefault() {}, stopPropagation() {} }); await settle() }

const summary = (needsClaim: boolean, more: Record<string, unknown> = {}) => ({
  digest: 'd1', name: 'agent-1', description: '', computeTier: 'shared', autostart: false,
  identity: { agentDid: null, fileOwnerDid: null, ownerIsYou: !needsClaim, scenario: needsClaim ? 'foreign' : 'mine', needsClaim, sharePasswordSet: false, credentialsLocked: false, filePasswordProtected: false, seedUnavailable: false },
  tools: [], mcpServers: [], triggers: [], codeExecution: false, messaging: { mode: 'proactive' },
  network: { wsConnections: [], serving: null, adapters: [] }, security: { tableProtections: [] },
  authorizedFiles: ['lib/job.ts'], limitedAccess: { changes: ['No access to this computer'], remaining: ['Still connects at each start: MCP server web'] }, ...more,
}) as never

function review(shown: ReturnType<typeof summary>, answers: Record<string, unknown> = {}) {
  const accept = vi.fn<(args: { digest?: string; claim?: boolean; limitAccess?: boolean }) => Promise<{ success: boolean; error: string }>>(async () => ({ success: false, error: 'It was refused.' }))
  stubPanelWindow({ acceptAgentReview: accept, checkAgentReview: async () => ({ needsReview: true, configSummary: shown }), ...answers })
  useDocumentStore.getState().setFilePath(FILE, 'local')
  useAppStore.getState().setAgentReviewDialog(true, shown)
  ui = mount(<AgentReviewDialog reviewedPathRef={{ current: FILE }} />)
  return accept
}

describe('the review of an agent', () => {
  it.each([
    ['preselected for an agent to claim', true, false, true],
    ['turned off for an agent to claim', true, true, undefined],
    ['off for an own agent', false, false, undefined],
    ['turned on for an own agent', false, true, true],
  ])('accepts with the choice of the owner: %s', async (_what, needsClaim, flipped, limitAccess) => {
    const accept = review(summary(needsClaim))
    expect(ui.text()).toContain('lib/job.ts')
    expect(ui.text()).toContain('can use tools without asking you')
    expect(toggle().props['aria-checked']).toBe(needsClaim)
    if (flipped) await flip()
    expect(toggle().props['aria-checked']).toBe(limitAccess === true)
    expect(ui.text().includes('No access to this computer')).toBe(limitAccess === true)
    expect(ui.text().includes('Still connects at each start: MCP server web')).toBe(limitAccess === true)
    if (needsClaim) {
      await click('Continue')
      expect(accept).not.toHaveBeenCalled()
      await click('Claim only')
    } else await click('Accept & Open')
    expect(accept.mock.calls).toEqual([[expect.objectContaining({ digest: 'd1', claim: needsClaim || undefined, limitAccess })]])
  })

  it('shows a changed file from the start, with the preselection again, and says so', async () => {
    review(summary(true), { checkAgentReview: async () => ({ needsReview: true, configSummary: summary(true, { digest: 'd2' }) }) })
    await flip()
    await click('Continue')
    await click('Claim only')
    expect(buttons('Continue')).toHaveLength(1)
    expect(toggle().props['aria-checked']).toBe(true)
    expect(ui.text()).toContain('It was refused. Your choice of limited access was for the earlier file and was reset.')
  })

  it('keeps the choice when the same file was refused', async () => {
    review(summary(false))
    await flip()
    await click('Accept & Open')
    expect(toggle().props['aria-checked']).toBe(true)
    expect(ui.text()).toContain('It was refused.')
    expect(ui.text()).not.toContain('was reset')
  })

  it('says what an older runtime neither shows nor offers', async () => {
    const accept = review(summary(true, { authorizedFiles: undefined, limitedAccess: undefined }))
    expect(ui.text()).toContain('This runtime is older: it does not show which code is authorized, and it does not offer limited access.')
    expect(toggle()).toBeUndefined()
    await click('Continue')
    await click('Claim only')
    expect(accept.mock.calls[0][0].limitAccess).toBeUndefined()
  })

  it('shows a tool or server without a name, and a WebSocket without an address', () => {
    stubPanelWindow({})
    ui = mount(<ReviewContent summary={summary(true, { tools: [{ enabled: true, notable: true }], mcpServers: [{ transport: 'stdio' }], network: { wsConnections: [{ enabled: true }], serving: null, adapters: [] } })} />)
    expect(ui.errors).toEqual([])
    expect(ui.text()).toContain('1 enabled — unnamed')
    expect(ui.text()).toContain('no address')
  })

  it('names ten authorized files and shows the rest on request', async () => {
    stubPanelWindow({})
    ui = mount(<AuthorizedCode files={Array.from({ length: 13 }, (_, i) => `lib/job-${i}.ts`)} />)
    expect(ui.find(n => n.type === 'li')).toHaveLength(10)
    await click('Show 3 more')
    expect(ui.find(n => n.type === 'li')).toHaveLength(13)
    expect(ui.text()).not.toContain('more')
  })
})

describe('Config > Security', () => {
  function security(check: Record<string, unknown>, state = 'off') {
    const limit = vi.fn(async () => ({ success: true }))
    const done = vi.fn()
    stubPanelWindow({ checkLimitedAccess: async () => check, limitAgentAccess: limit })
    useDocumentStore.getState().setFilePath(FILE, 'local')
    useAgentStore.setState({ state } as never)
    ui = mount(<AgentLimitedAccess onDone={done} />)
    return { limit, done }
  }

  it('changes the agent after it showed the changes', async () => {
    const { limit, done } = security({ reviewed: true, changes: ['No access to this computer'], remaining: ['Still connects at each start: MCP server web'] })
    await click('Show changes…')
    expect(ui.text()).toContain('No access to this computer')
    expect(ui.text()).toContain('Still connects at each start: MCP server web')
    expect(limit).not.toHaveBeenCalled()
    await click('Limit access')
    expect(limit.mock.calls).toEqual([[{ expectedPath: FILE }]])
    expect(done).toHaveBeenCalledOnce()
    expect(ui.text()).toContain('Done. The agent has limited access now.')
    expect(buttons('Limit access')).toHaveLength(0)
    await click('Close')
    expect(ui.text()).not.toContain('Done.')
  })

  it('asks to stop a running agent first', async () => {
    security({ reviewed: true, changes: ['No access to this computer'], remaining: [] }, 'idle')
    await click('Show changes…')
    expect(ui.text()).toContain('Stop the agent first')
    expect(buttons('Limit access')[0].props.disabled).toBe(true)
  })

  it.each([
    [{ reviewed: true, changes: [], remaining: ['Still connects at each start: MCP server web'] }, 'Nothing to change: the agent already has limited access. Still connects at each start: MCP server web'],
    [{ reviewed: false, changes: ['a'], remaining: [] }, 'This agent is not reviewed yet. Its review offers limited access.'],
    [{ reviewed: true, changes: [], remaining: [], error: 'This runtime is older' }, 'This runtime is older'],
  ])('says why there is nothing to do: %#', async (check, text) => {
    security(check)
    await click('Show changes…')
    expect(ui.text()).toContain(text)
  })
})
