import { expect, it } from 'vitest'
import type { ComputeAgent, ExecutionTarget } from '../../../src/shared/types/compute.types'
import { networkChange, settingsChanges } from '../../../src/shared/utils/compute-defaults'

const offline = { mode: 'offline' } as const
const inherit = { networkEdit: { agentId: 'a', rule: { mode: 'inherit' } } } as const
const host = { id: 'host', alias: 'host', host: true }
const isolated = { id: 'isolated', alias: 'isolated', host: false }
const settings = { hostAccessEnabled: true }

function inventory(overrides: Partial<ComputeAgent>) {
  const agent: ComputeAgent = {
    id: 'a', name: 'Alice', workspace: 'private', targets: ['isolated'], desktop: false, locked: true, host: false,
    compute: { enabled: false, host_access: true, allowed_targets: ['host'] },
    ...overrides,
  }
  return { agents: [agent, { ...agent, id: 'b', name: 'Bob' }], containers: [], uncheckedAgents: 3 }
}

it('reviews only the edited agent when a network limit replaces its host default', () => {
  const networkEdit = { agentId: 'a', rule: offline }
  expect(settingsChanges(settings, { networkEdit }, inventory({}))).toEqual({
    changes: [{ name: 'Alice', from: host, to: isolated, pinned: false, gains: [] }],
  })
})

it('reviews removal of a pending limit even before it becomes active', () => {
  const found = inventory({ savedNetwork: { mode: 'allowlist', domains: ['example.org'] } })
  expect(settingsChanges(settings, inherit, found)).toEqual({
    changes: [{ name: 'Alice', from: isolated, to: host, pinned: false, gains: [] }],
  })
})

it('keeps a template limit when clearing an owner limit or removing a target', () => {
  const found = inventory({ templateNetwork: offline, savedNetwork: offline, activeNetwork: offline,
    compute: { enabled: false, host_access: true, allowed_targets: ['box', 'host'] } })
  const box: ExecutionTarget = { id: 'box', name: 'Box', kind: 'local-container', engine: 'docker', containerRef: 'box', workdir: '/app' }
  const stored = { ...settings, executionTargets: [box] }
  expect(settingsChanges(stored, inherit, found)).toEqual({ changes: [] })
  expect(settingsChanges(stored, { executionTargets: [] }, found).changes).toEqual([])
})

it('reviews the host again when the owner lifts the limit in the agent’s file', () => {
  const lift = { networkEdit: { agentId: 'a', rule: { mode: 'unlimited' } } } as const
  const found = inventory({ templateNetwork: offline, activeNetwork: offline })
  expect(settingsChanges(settings, lift, found).changes.map(c => c.to)).toEqual([host])
  expect(networkChange(found.agents[0], lift.networkEdit.rule, settings, name => name)).toEqual({
    after: undefined, lifted: true, gain: expect.stringMatching(/After the runtime restarts, Alice will have no network limit.*including the host/) })
})

it('reviews host access after a pending removal, but ignores a pending restriction', () => {
  const pendingRemoval = inventory({ activeNetwork: offline })
  expect(settingsChanges({}, settings, pendingRemoval).changes.map(c => c.to)).toEqual([host, host])
  expect(settingsChanges({}, settings, inventory({ savedNetwork: offline })).changes).toEqual([])
})
