import { describe, expect, it } from 'vitest'
import { buildConfigSummary, deriveReviewIdentity } from '../../../src/main/services/agent-review'
import { buildComputeCapabilities } from '../../../src/main/tools/built-in/compute-capabilities'
import { availableTargets } from '../../../src/main/tools/built-in/compute-target'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'

const identity = deriveReviewIdentity({
  agentDid: null, fileOwnerDid: null, fileRuntimeDid: null, localOwnerDid: '', localRuntimeDid: '',
  identityEnvelope: 'absent', credentialsEnvelope: 'absent', sharePasswordSet: false, filePasswordProtected: false, ownerKeyAvailable: false,
})
const executionTargets = [
  { id: 'target-1', name: 'Build', alias: 'docker-build', kind: 'remote-container', engine: 'docker', connection: 'private-context', containerRef: 'private-container', workdir: '/private-work' },
  { id: 'target-2', name: 'Box', alias: 'ssh-box', kind: 'local-server', engine: 'ssh', connection: 'private-profile', workdir: '/private-work' },
]
const HOST_ON = { hostAccessEnabled: true, executionTargets }
const HOST_OFF = { hostAccessEnabled: false, executionTargets }

const agent = (compute?: AgentConfig['compute']): AgentConfig =>
  ({ id: 'agent-1', name: 'agent-1', description: '', tools: [], compute }) as unknown as AgentConfig
const review = (compute: AgentConfig['compute'], settings: unknown = HOST_ON) => buildConfigSummary(agent(compute), identity, settings)
const listed = (compute: AgentConfig['compute'], settings: unknown = HOST_ON) =>
  review(compute, settings).computeTargets!.map((t) => `${t.name} ${t.status}`)

describe('compute access in the review', () => {
  it('lists built-in targets after the allowlist', () => {
    expect(listed(undefined)).toEqual(['shared available'])
    expect(listed({ enabled: true })).toEqual(['isolated available', 'shared available'])
    expect(listed({ enabled: true, allowed_targets: ['isolated'] })).toEqual(['isolated available'])
    expect(listed({ enabled: false, allowed_targets: ['isolated'] })).toEqual([])
  })

  it('shows host access without an own container as host', () => {
    expect(review({ enabled: false, host_access: true }).computeTier).toBe('host')
    expect(listed({ enabled: false, host_access: true })).toEqual(['shared available', 'host available'])
    expect(listed({ enabled: false, host_access: true }, HOST_OFF)).toEqual(['shared available', 'host needs_host_access'])
    expect(listed({ enabled: false, host_access: true }, {})).toEqual(['shared available', 'host needs_host_access'])
  })

  it('host access outside the allowlist is for MCP servers; the allowlist alone grants nothing', () => {
    expect(review({ enabled: false, host_access: true, allowed_targets: ['shared'] }).computeTargets![1].detail).toContain('MCP servers only')
    expect(listed({ enabled: false, allowed_targets: ['shared', 'host'] })).toEqual(['shared available'])
  })

  it('lists external targets that exist, are missing, or lack host access', () => {
    expect(listed({ enabled: false, allowed_targets: ['target-1', 'gone', 'target-2'] }))
      .toEqual(['docker-build available', 'gone missing', 'ssh-box needs_host_access'])
    expect(listed({ enabled: false, host_access: true, allowed_targets: ['target-2'] })).toContain('ssh-box available')
    expect(listed({ enabled: false, target: 'target-1' })).toEqual(['docker-build available'])
    // The name of a registered target is not its ID.
    expect(listed({ enabled: false, allowed_targets: ['docker-build'] })).toEqual(['docker-build missing'])
  })

  it('lists working-directory registrations', () => {
    const targets = review({ enabled: false, allowed_targets: ['target-1', 'target-1#reports:/work/reports'] }).computeTargets!
    expect(targets[1]).toMatchObject({ name: 'reports', status: 'available', detail: 'Folder /work/reports on external target docker-build' })
    expect(listed({ enabled: false, allowed_targets: ['target-1#reports:/work/reports'] })).toEqual(['target-1#reports:/work/reports unassigned'])
    expect(listed({ enabled: false, allowed_targets: ['gone', 'gone#reports:/work'] })).toEqual(['gone missing', 'gone#reports:/work missing'])
  })

  it('a registration cannot take the name of a registered target', () => {
    expect(listed({ enabled: false, allowed_targets: ['target-1', 'target-1#ssh-box:/work'] })).toEqual(['docker-build available', 'ssh-box-2 available'])
  })

  it('shows file text without control or bidi characters, and shortens an unusable ID', () => {
    const targets = review({ enabled: false, allowed_targets: ['a\u001b[2J\nhost\u202e', 'target-1', 'target-1#x:/w\u001b[1A', 'y'.repeat(5000)] }).computeTargets!
    expect(targets[0].name).toBe('a\uFFFD[2J\uFFFDhost\uFFFD')
    expect(targets[2].detail).toContain('/w\uFFFD[1A')
    expect(targets[3].name).toBe(`${'y'.repeat(200)}… (5000 characters)`)
  })

  it('sends no connection details', () => {
    const text = JSON.stringify(review({ enabled: false, host_access: true, allowed_targets: ['target-1', 'target-2', 'target-1#reports:/work'] }))
    expect(text).not.toContain('private-')
  })

  it('without runtime settings it says so instead of guessing', () => {
    const targets = buildConfigSummary(agent({ enabled: false, host_access: true, allowed_targets: ['host', 'target-1'] }), identity, undefined).computeTargets!
    expect(targets.map((t) => `${t.name} ${t.status}`)).toEqual(['host unchecked', 'target-1 unchecked'])
  })

  it.each([undefined, { enabled: true }, { enabled: false, host_access: true }, { enabled: true, host_access: true, allowed_targets: ['host', 'target-2', 'gone', 'target-1', 'target-1#reports:/work'] }] as AgentConfig['compute'][])(
    'available targets are the ones the runtime accepts: %j', (compute) => {
      for (const settings of [HOST_ON, HOST_OFF]) {
        const runtime = availableTargets(buildComputeCapabilities(agent(compute), { podmanService: {} as never, computeSettings: settings, runtimeHostAllowed: settings.hostAccessEnabled }))
        const shown = review(compute, settings).computeTargets!.filter((t) => t.status === 'available').map((t) => t.name)
        expect(shown.sort()).toEqual(runtime.sort())
      }
    })
})
