/** What the Identity tab says about sealed envelopes: only controls and effects that exist. */
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IdentityPanel } from '../../../src/renderer/components/agent/IdentityPanel'
import { useAgentStore } from '../../../src/renderer/stores/agent.store'
import { useAppStore } from '../../../src/renderer/stores/app.store'
import { useDocumentStore } from '../../../src/renderer/stores/document.store'
import { mount, type HostNode, type Mounted } from './support/host-render'
import { stubPanelWindow } from './support/panel-window'

// Vitest compiles JSX with the classic runtime (the renderer build uses the automatic one).
;(globalThis as { React?: typeof React }).React = React

let panel: Mounted
afterEach(() => {
  panel?.unmount()
  useAppStore.setState({ agentNeedsReview: false })
  useAgentStore.getState().reset()
  useDocumentStore.getState().reset()
  vi.unstubAllGlobals()
})

/** The panel's text once it contains `expected`. */
async function show(envelope: { identity: string; credentials: string; sharePasswordSet: boolean }, expected: string, needsReview = false, api: Record<string, unknown> = {}) {
  stubPanelWindow({
    getDid: async () => ({ did: 'did:key:z1' }), listIdentityEntries: async () => ({ entries: [] }),
    checkPassword: async () => ({ needsPassword: false }), getAgentAttestations: async () => ({ attestations: [] }),
    getAgentConfig: async () => ({}), getEnvelopeStatus: async () => ({ success: true, ...envelope }), ...api,
  })
  useAppStore.setState({ agentNeedsReview: needsReview })
  panel = mount(<IdentityPanel />)
  await vi.waitFor(() => expect(panel.text()).toContain(expected))
  return panel.text()
}

it('keys of another owner: names the review while the agent waits for one, and the seed phrase otherwise', async () => {
  const foreign = { identity: 'foreign', credentials: 'unlocked', sharePasswordSet: false }
  const waiting = await show(foreign, 'choose Review in the bar', true)
  expect(waiting).not.toContain('Config → Security')
  panel.unmount()
  const reviewed = await show(foreign, 'only with that owner’s seed phrase')
  expect(reviewed).not.toContain('choose Review')
})

it('unlocking with a share password keeps the password', async () => {
  const text = await show({ identity: 'unlocked', credentials: 'locked', sharePasswordSet: true }, 'The share password stays set')
  expect(text).not.toContain('removes the password')
})

describe('the claim of an accepted agent', () => {
  const FILE = '/agents/agent-1.adf'
  const FOREIGN = { identity: 'foreign', credentials: 'foreign', sharePasswordSet: false }
  const textOf = (node: HostNode): string => (node.text ?? '') + node.children.map(textOf).join('')
  const button = (label: string) => panel.find(n => n.type === 'button' && textOf(n) === label)[0]
  const click = async (label: string) => {
    ;(button(label).props.onClick as (e: unknown) => void)({ detail: 1, preventDefault() {}, stopPropagation() {} })
    await new Promise(resolve => setTimeout(resolve, 20))
  }

  it('shows what it changes, then claims, and says so', async () => {
    let claimed = false
    const claim = vi.fn(async () => { claimed = true; return { success: true } })
    const getDid = vi.fn(async () => ({ did: 'did:key:z1' }))
    useDocumentStore.getState().setFilePath(FILE, 'local')
    await show(FOREIGN, 'Claim agent', false, { getDid, claimAcceptedAgent: claim, checkAcceptedClaim: async () => ({ reviewed: true, changes: claimed ? [] : ['Code no longer authorized: lib/job.ts'] }) })
    await click('Show changes…')
    expect(panel.text()).toContain('Code no longer authorized: lib/job.ts')
    expect(claim).not.toHaveBeenCalled()
    const reads = getDid.mock.calls.length
    await click('Claim')
    expect(claim.mock.calls).toEqual([[{ expectedPath: FILE }]])
    expect(panel.text()).toContain('Done. The agent has a new identity under your ownership now.')
    expect(getDid.mock.calls.length).toBe(reads + 1)
    await click('Close')
    await click('Show changes…')
    expect(panel.text()).toContain('Nothing to claim: this agent is yours.')
  })

  it('asks to stop a running agent first', async () => {
    useDocumentStore.getState().setFilePath(FILE, 'local')
    useAgentStore.setState({ state: 'idle' } as never)
    await show(FOREIGN, 'Claim agent', false, { checkAcceptedClaim: async () => ({ reviewed: true, changes: ['a'] }) })
    await click('Show changes…')
    expect(panel.text()).toContain('Stop the agent first: a claim gives it a new identity.')
    expect(button('Claim').props.disabled).toBe(true)
  })

  it.each([
    ['of the owner', { reviewed: true, changes: [] }, false],
    ['that waits for its review', { reviewed: false, changes: [], error: 'not reviewed' }, true],
  ])('is not offered for an agent %s', async (_what, check, needsReview) => {
    const text = await show({ identity: 'unlocked', credentials: 'unlocked', sharePasswordSet: false }, 'Protected', needsReview, { checkAcceptedClaim: async () => check })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(text).not.toContain('Claim agent')
    expect(panel.text()).not.toContain('Claim agent')
  })
})
