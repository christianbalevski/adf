/** What the Identity tab says about sealed envelopes: only controls and effects that exist. */
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IdentityPanel } from '../../../src/renderer/components/agent/IdentityPanel'
import { useAgentStore } from '../../../src/renderer/stores/agent.store'
import { useAppStore } from '../../../src/renderer/stores/app.store'
import { useDocumentStore } from '../../../src/renderer/stores/document.store'
import type { AgentConfigSummary } from '../../../src/shared/types/ipc.types'
import { mount, type HostNode, type Mounted } from './support/host-render'
import { stubPanelWindow } from './support/panel-window'

// Vitest compiles JSX with the classic runtime (the renderer build uses the automatic one).
;(globalThis as { React?: typeof React }).React = React

let panel: Mounted
afterEach(() => {
  panel?.unmount()
  useAppStore.setState({ agentNeedsReview: false, agentReviewSummary: null })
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

it('names entry actions and fetches a value only on an explicit reveal', async () => {
  const revealIdentity = vi.fn(async () => ({ value: 'example-only' }))
  await show({ identity: 'unlocked', credentials: 'unlocked', sharePasswordSet: false }, 'work', false, {
    listIdentityEntries: async () => ({ entries: [{ purpose: 'work', code_access: false }] }), revealIdentity,
  })
  const action = (name: string) => panel.find((n) => n.type === 'button' && n.props['aria-label'] === name)[0]
  expect(action('Delete work')).toBeDefined()
  expect(revealIdentity).not.toHaveBeenCalled()
  expect(panel.text()).not.toContain('example-only')
  await (action('Reveal work').props.onClick as () => Promise<void>)()
  await vi.waitFor(() => expect(panel.text()).toContain('example-only'))
  await (action('Hide work').props.onClick as () => Promise<void>)()
  await vi.waitFor(() => expect(panel.text()).not.toContain('example-only'))
  expect(revealIdentity.mock.calls).toHaveLength(1)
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
  const click = async (label: string, expected: string) => {
    ;(button(label).props.onClick as (e: unknown) => void)({ detail: 1, preventDefault() {}, stopPropagation() {} })
    await vi.waitFor(() => expect(panel.text()).toContain(expected))
  }
  const offer = (changes: string[], error?: string) => async () => ({ reviewed: true, changes, ...(error ? { error } : {}) })

  it('shows what it changes, then claims, and shows what the runtime changed', async () => {
    let claimed = false
    const claim = vi.fn(async () => { claimed = true; return { success: true, changes: ['Code no longer authorized: lib/job.ts, lib/new.ts'] } })
    const getDid = vi.fn(async () => ({ did: 'did:key:z1' }))
    useDocumentStore.getState().setFilePath(FILE, 'local')
    await show(FOREIGN, 'Claim agent', false, { getDid, claimAgent: claim, checkAgentClaim: async () => ({ reviewed: true, changes: claimed ? [] : ['Code no longer authorized: lib/job.ts'] }) })
    expect(panel.text()).toContain('To use the agent as yours, claim it.')
    await click('Show changes…', 'Code no longer authorized: lib/job.ts')
    expect(claim).not.toHaveBeenCalled()
    const reads = getDid.mock.calls.length
    await click('Claim', 'Done. The agent has a new identity under your ownership now.')
    expect(claim.mock.calls).toEqual([[{ expectedPath: FILE }]])
    expect(panel.text()).toContain('lib/job.ts, lib/new.ts')
    expect(getDid.mock.calls.length).toBe(reads + 1)
    ;(button('Close').props.onClick as () => void)()
    await click('Show changes…', 'Nothing to claim: this agent has no keys of a recorded previous owner.')
  })

  it('keeps the changes and says why when the claim fails', async () => {
    useDocumentStore.getState().setFilePath(FILE, 'local')
    await show(FOREIGN, 'Claim agent', false, { checkAgentClaim: offer(['The file password is removed.']), claimAgent: async () => ({ success: false, error: 'Another program writes the file.' }) })
    await click('Show changes…', 'The file password is removed.')
    await click('Claim', 'Another program writes the file.')
    expect(panel.text()).toContain('The file password is removed.')
    expect(panel.text()).not.toContain('Done.')
    expect(button('Claim').props.disabled).toBe(false)
  })

  it('shows a refusal known in advance with the changes, and no button to claim', async () => {
    useDocumentStore.getState().setFilePath(FILE, 'local')
    await show(FOREIGN, 'Claim agent', false, { checkAgentClaim: offer(['The file password is removed.'], 'Enter its password.') })
    await click('Show changes…', 'Enter its password.')
    expect(panel.text()).toContain('The file password is removed.')
    expect(button('Claim')).toBeUndefined()
  })

  it('asks to stop a running agent first', async () => {
    useDocumentStore.getState().setFilePath(FILE, 'local')
    useAgentStore.setState({ state: 'idle' } as never)
    await show(FOREIGN, 'Claim agent', false, { checkAgentClaim: offer(['a']) })
    await click('Show changes…', 'Stop the agent first: a claim gives it a new identity.')
    expect(button('Claim').props.disabled).toBe(true)
  })

  it.each([
    ['without keys of a recorded previous owner', { reviewed: true, changes: [] }, false],
    ['that waits for its review', { reviewed: false, changes: [], error: 'not reviewed' }, true],
  ])('is not offered for an agent %s', async (_what, answer, needsReview) => {
    const check = vi.fn(async () => answer)
    await show(FOREIGN, 'sealed to another owner', needsReview, { checkAgentClaim: check })
    if (!needsReview) await vi.waitFor(() => expect(check).toHaveBeenCalled())
    // The answer has been handled: every promise that waited for it ran.
    await new Promise(resolve => setImmediate(resolve))
    expect(panel.text()).not.toContain('Claim agent')
    expect(panel.text()).not.toContain('claim it.')
    expect(panel.text().includes('A claim gives it new keys')).toBe(needsReview)
  })

  it.each([
    ['the owner', false, 'Unlock to convert this to a share password.'],
    ['a previous owner', false, 'If you claim the agent, its file password is removed.', ['a']],
    ['the owner, in review', true, 'Unlock to convert this to a share password.', [], false],
    ['a previous owner, in review', true, 'If you claim the agent, its file password is removed.', [], true],
  ] as const)('says what happens to the file password of an agent of %s', async (_whose, needsReview, text, changes = [], needsClaim = false) => {
    useAppStore.setState({ agentReviewSummary: { identity: { needsClaim } } as AgentConfigSummary })
    await show({ identity: 'absent', credentials: 'absent', sharePasswordSet: false }, text, needsReview, { checkPassword: async () => ({ needsPassword: true }), checkAgentClaim: offer([...changes]) })
  })
})
