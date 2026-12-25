import { AgentNetworks } from '../../../src/main/services/agent-network'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { activePolicy, loadComputePolicy } from '../../../src/main/services/compute-policy'
import { firecrackerImage } from '../../../src/main/services/firecracker'
import { computeAgent, includeTrackedAgents } from '../../../src/main/services/compute-inventory'
import { PodmanService } from '../../../src/main/services/podman.service'
import { shouldIsolate, shouldContainerize } from '../../../src/main/services/container-routing'
import { resolveAgentComputeTargetSelection } from '../../../src/main/services/execution-target-settings'
import { connectionArgs, sshArgs, validateTarget } from '../../../src/main/services/external-execution.service'
import { resolveTarget } from '../../../src/main/tools/built-in/compute-target'
import { buildComputeCapabilities } from '../../../src/main/tools/built-in/compute-capabilities'
import { environmentRows, environmentSearch, matchesInventory } from '../../../src/shared/utils/compute-inventory'
import { withWorkspace } from '../../../src/shared/utils/compute-policy'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'
import type { ContainerSummary } from '../../../src/shared/types/compute.types'
import { installFakePodman } from './fake-podman'

const agent = { id: 'a', name: 'A', compute: { enabled: false } } as AgentConfig
const target = { id: 'endpoint', kind: 'remote-vm', engine: 'ssh', connection: 'lab', name: 'Lab', workdir: '/home/user' } as const
const settings = { executionTargets: [target] }

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); loadComputePolicy({}) })

describe('runtime compute policy', () => {
  it('keeps shared as the default and aligns the workspace, MCP and commands after opting in', () => {
    expect(computeAgent(agent, null, {}, false).workspace).toBe('adf-mcp')
    loadComputePolicy({ policy: { workspace: 'private', backend: 'vm', vmImage: 'f'.repeat(64), vmMonitor: 'qemu', warm: 2 } })
    expect(activePolicy().warm).toBe(2)
    const c = buildComputeCapabilities(agent, { podmanService: new PodmanService({ networks: new AgentNetworks() }), runtimeHostAllowed: false, computeSettings: settings })
    expect(resolveTarget(undefined, c)).toBe('isolated')
    expect(c.isolatedContainerName).toMatch(/^adf-fc-/)
    expect(computeAgent(agent, null, {}, false).workspace).toBe(c.isolatedContainerName)
    expect(shouldIsolate(agent)).toBe(true)
    expect(shouldContainerize('shared', { run_location: 'shared' } as never, agent, { hostAccessEnabled: true, hostApproved: [], mcpOnHost: true })).toBe(true)
    const shared = { ...agent, compute: withWorkspace(agent.compute, 'shared') }
    expect(computeAgent(shared, null, {}, false).workspace).toBe('adf-mcp')
    vi.stubEnv('ADF_FIRECRACKER_AGENTS', 'other')
    expect(computeAgent(agent, null, {}, false).workspace).not.toMatch(/^adf-fc-/)
  })

  it('does not activate a VM with a mutable image reference', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    loadComputePolicy({ policy: { backend: 'vm', vmImage: 'latest' } })
    // Still a VM, so the agent cannot start instead of moving to Podman.
    expect(activePolicy()).toMatchObject({ backend: 'vm', vmImage: '' })
    expect(() => firecrackerImage()).toThrow('image ID')
  })

  it('starts with an invalid saved policy, keeps its valid fields and says what it ignored', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    loadComputePolicy({ policy: { workspace: 'private', warm: 99, idleMinutes: 30, vmMonitor: 'future', vmAgents: ['a', 7], containerAgents: ['a', 'b'] } })
    expect(activePolicy()).toMatchObject({ workspace: 'private', warm: 0, idleMinutes: 30, vmMonitor: 'firecracker', vmAgents: ['a'], containerAgents: ['b'] })
    expect(String(error.mock.calls[0])).toMatch(/warm.*vmMonitor|vmMonitor.*warm/)
    for (const policy of [{ workspace: 'shraed' }, { workspace: null }, 'shared', ['shared']]) {
      loadComputePolicy({ policy })
      expect(activePolicy().workspace).toBe('private')
    }
    error.mockClear()
    for (const compute of [undefined, null, {}, { policy: null }, { policy: { workspace: 'shared' } }]) {
      loadComputePolicy(compute)
      expect(activePolicy().workspace).toBe('shared')
    }
    expect(error).not.toHaveBeenCalled()
  })

  it('includes a single shared environment, all assignments, and unassigned endpoints', () => {
    const agents = Array.from({ length: 44 }, (_, i) => computeAgent({ ...agent, id: String(i) }, null, {}, false))
    const rows = environmentRows({ agents, containers: [{ name: 'adf-mcp', scope: 'shared' } as ContainerSummary] }, [target])
    expect(rows).toHaveLength(2)
    expect(rows[0].assigned).toHaveLength(44)
    expect(rows[1]).toMatchObject({ assigned: [], managed: false, state: 'unknown' })
    expect(matchesInventory('Researcher', 'exited', 'search', 'stopped')).toBe(true)
    expect(matchesInventory('Researcher', 'failed', '', 'stopped')).toBe(false)
  })

  it('shows each environment’s own network even when the runtime policy differs', () => {
    const containers = [
      { name: 'adf-fc-1', managed: true, vmMonitor: 'jailer', vmNetwork: 'public' },
      { name: 'adf-fc-2', managed: true, vmMonitor: 'qemu', vmNetwork: 'none' },
      { name: 'adf-fc-3', managed: true },
      { name: 'adf-mcp', managed: true },
      { name: 'adf-agent-a', managed: true, outdated: true },
      { name: 'legacy', managed: false },
    ] as ContainerSummary[]
    const rows = environmentRows({ containers, policy: { ...activePolicy(), vmNetwork: 'none' } }, [target])
    expect(rows.map(r => r.network.label)).toEqual([
      'Public internet', 'Offline', 'Unknown', 'Bridge', 'Bridge · legacy', 'Unknown', 'Target managed',
    ])
    expect(environmentSearch(rows[0])).toContain('Public internet')
    expect(environmentSearch(rows[1])).toContain('Offline')
  })

  it('reads only the requested inspector tab and never starts a stopped workspace', async () => {
    const service = new PodmanService({ networks: new AgentNetworks() })
    const fake = installFakePodman(service)
    fake.add({ name: 'adf-mcp', running: false })
    await service.getContainerDetail('adf-mcp', 'summary')
    expect(fake.calls).toEqual([['inspect', 'adf-mcp']])
  })
})

it('counts the tracked files it cannot read, and open ones waiting for a password once', async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'adf-inventory-')))
  try {
    for (const name of ['broken.adf', 'locked.adf']) writeFileSync(join(dir, name), 'not a database')
    const settings = { get: (key: string) => key === 'trackedDirectories' ? [dir] : undefined }
    await expect(includeTrackedAgents([], [join(dir, 'locked.adf')], settings, new AgentNetworks())).resolves.toEqual({
      agents: [], uncheckedAgents: 2,
      unreadableAgents: [{ name: 'broken', filePath: join(dir, 'broken.adf'), problem: 'Not a readable .adf: file is not a database' }],
    })
    await expect(includeTrackedAgents([], ['/elsewhere.adf'], undefined, new AgentNetworks())).resolves.toEqual({ agents: [], uncheckedAgents: 1 })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

describe('registered connections', () => {
  it('executes a named workdir through the assigned endpoint and revokes it with that endpoint', () => {
    const id = 'endpoint#reports:/work/reports'
    const config = { enabled: false, allowed_targets: ['shared', 'endpoint', id], default_target: id }
    const resolved = resolveAgentComputeTargetSelection(settings, config)
    expect(resolved.externalTargets['ssh-lab--reports']).toMatchObject({ workdir: '/work/reports', connection: 'lab' })
    expect(resolved.defaultTarget).toBe('ssh-lab--reports')
    const revoked = resolveAgentComputeTargetSelection({}, config)
    expect(() => resolveTarget(undefined, { ...revoked, hasShared: true } as never)).toThrow('unavailable')
  })

  it('ends a registration when its endpoint is unassigned, for that agent alone', () => {
    const id = 'endpoint#reports:/work/reports'
    const compute = { enabled: false, allowed_targets: ['shared', id] }
    const selection = resolveAgentComputeTargetSelection(settings, compute)
    expect(Object.keys(selection.externalTargets)).toEqual(['ssh-lab'])
    expect(() => resolveTarget('reports', { ...selection, hasShared: true } as never)).toThrow('not available')
    const unassigned = computeAgent({ ...agent, compute }, null, {}, false)
    const assigned = computeAgent({ ...agent, id: 'b', name: 'B', compute: { enabled: false, allowed_targets: ['endpoint', id] } }, null, {}, false)
    expect(environmentRows({ agents: [unassigned], containers: [] }, [target])).toHaveLength(1)
    const row = environmentRows({ agents: [unassigned, assigned], containers: [] }, [target]).find(r => r.id === id)
    expect(row?.assigned.map(a => a.name)).toEqual(['B'])
  })

  it('never treats a saved connection as a CLI option or an inline URL', () => {
    for (const connection of ['-F', 'a b', 'ssh://lab', 'a@host', 'foo\nbar']) {
      expect(() => validateTarget({ ...target, connection })).toThrow('invalid')
    }
    const remote = { ...target, kind: 'remote-container', engine: 'docker', containerRef: 'app' } as const
    expect(connectionArgs(remote)).toEqual(['--context', 'lab'])
    expect(connectionArgs({ ...remote, engine: 'podman' })).toEqual(['--connection', 'lab'])
    const args = sshArgs({ ...target, workdir: "/it's here" }, "printf '%s' ok")
    expect(args).toContain('-oStrictHostKeyChecking=yes')
    expect(args.slice(-3)).toEqual(['--', 'lab', "cd '/it'\\''s here' && exec sh -c 'printf '\\''%s'\\'' ok'"])
  })
})

it('requires both host grants on a registered local server', () => {
  for (const host of [true, false]) {
    for (const runtimeHostAllowed of [true, false]) {
      const caps = buildComputeCapabilities({ ...agent, compute: { enabled: false, host_access: host, allowed_targets: ['endpoint'] } }, {
        podmanService: null, runtimeHostAllowed, computeSettings: { executionTargets: [{ ...target, kind: 'local-server' }] },
      })
      if (host && runtimeHostAllowed) expect(resolveTarget(undefined, caps)).toBe('ssh-lab')
      else expect(() => resolveTarget(undefined, caps)).toThrow('No compute environment')
    }
  }
})
