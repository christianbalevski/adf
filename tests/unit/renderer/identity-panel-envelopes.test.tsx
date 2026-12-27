/** What the Identity tab says about sealed envelopes: only controls and effects that exist. */
import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { IdentityPanel } from '../../../src/renderer/components/agent/IdentityPanel'
import { useAppStore } from '../../../src/renderer/stores/app.store'
import { mount, type Mounted } from './support/host-render'
import { stubPanelWindow } from './support/panel-window'

// Vitest compiles JSX with the classic runtime (the renderer build uses the automatic one).
;(globalThis as { React?: typeof React }).React = React

let panel: Mounted
afterEach(() => {
  panel?.unmount()
  useAppStore.setState({ agentNeedsReview: false })
  vi.unstubAllGlobals()
})

/** The panel's text once it contains `expected`. */
async function show(envelope: { identity: string; credentials: string; sharePasswordSet: boolean }, expected: string, needsReview = false) {
  stubPanelWindow({
    getDid: async () => ({ did: 'did:key:z1' }), listIdentityEntries: async () => ({ entries: [] }),
    checkPassword: async () => ({ needsPassword: false }), getAgentAttestations: async () => ({ attestations: [] }),
    getAgentConfig: async () => ({}), getEnvelopeStatus: async () => ({ success: true, ...envelope }),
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
