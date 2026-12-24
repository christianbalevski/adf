/** `adf compute` and `/compute`: the shared command handler against an in-memory runtime. */
import { describe, expect, it } from 'vitest'
import { formatCompute, runCompute } from '../../../src/main/cli/compute'
import { buildComputeCapabilities } from '../../../src/main/tools/built-in/compute-capabilities'
import { availableTargets } from '../../../src/main/tools/built-in/compute-target'
import { POLICY_DEFAULTS, withWorkspace } from '../../../src/shared/utils/compute-policy'
import type { AgentConfig, ComputeConfig } from '../../../src/shared/types/adf-v02.types'
import type { ComputeAppSettings, ExecutionTarget } from '../../../src/shared/types/compute.types'

const agents = [{ id: 'agent-id-1', name: 'researcher', workspace: 'adf-mcp', targets: ['shared'], locked: false, host: false, closed: true }]
const containers = [{ id: 'c1', name: 'adf-mcp', scope: 'shared', managed: true, running: true, status: 'Up', state: 'running', image: 'node' }]
const endpoint = (name: string): ExecutionTarget => ({ id: 'id-' + name, name, engine: 'docker', kind: 'local-container', containerRef: name, workdir: '/w' })

function runtime(settings: Partial<ComputeAppSettings> = {}, compute?: ComputeConfig) {
  const state = {
    settings: { hostApproved: [], executionTargets: [], ...settings } as unknown as ComputeAppSettings,
    config: { id: 'x', name: 'x', compute } as AgentConfig,
    settingsWrites: [] as Array<Record<string, unknown>>,
    configWrites: 0,
    onProbe: () => {},
  }
  const request = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    if (path.startsWith('/compute/containers')) return { containers, agents, policy: POLICY_DEFAULTS }
    if (path === '/compute/execution-targets/test') { state.onProbe(); return { success: true, containerId: 'a'.repeat(64) } }
    if (path === '/settings/compute') {
      if (method === 'GET') return { value: structuredClone(state.settings) }
      const { value } = body as { value: Record<string, unknown> }
      state.settingsWrites.push(value)
      Object.assign(state.settings, value)
      return {}
    }
    if (method === 'PUT') { state.config = structuredClone((body as AgentConfig)); state.configWrites++; return {} }
    return { config: structuredClone(state.config), revision: 1 }
  }
  const commands = () => availableTargets(buildComputeCapabilities(state.config, { podmanService: {} as never, computeSettings: {}, runtimeHostAllowed: true }))
  return { state, commands, run: (...args: string[]) => runCompute(args, request) }
}

describe('host access through an agent edit', () => {
  // host_access without a host target: approved for MCP servers, not for commands.
  const mcpOnly: ComputeConfig = { enabled: true, host_access: true, allowed_targets: ['shared'], default_target: 'shared' }

  it.each(['private', 'shared'] as const)('workspace=%s keeps an MCP-only grant away from commands', async (choice) => {
    const r = runtime({}, mcpOnly)
    expect(r.commands()).not.toContain('host')
    await r.run('agent', 'x', 'workspace=' + choice, '--yes')
    expect(r.state.config.compute?.host_access).toBe(true)
    expect(r.commands()).toEqual([choice === 'private' ? 'isolated' : 'shared'])
  })

  it.each(['targets=shared,host', 'host=on', 'workspace=inherit'])('%s asks before an MCP-only grant reaches commands', async (change) => {
    const r = runtime({}, mcpOnly)
    await expect(r.run('agent', 'x', change)).rejects.toThrow('--yes')
    expect(r.state.configWrites).toBe(0)
    await r.run('agent', 'x', change, '--yes')
    expect(r.commands()).toContain('host')
  })

  it('asks for a first grant, and not again for one that already reaches commands', async () => {
    const r = runtime({}, { enabled: false })
    await expect(r.run('agent', 'x', 'host=on')).rejects.toThrow('--yes')
    await r.run('agent', 'x', 'host=on', '--yes')
    await r.run('agent', 'x', 'workspace=private', 'default=isolated')
    expect(r.commands()).toEqual(['isolated', 'host'])
    await r.run('agent', 'x', 'host=off')
    expect(r.commands()).toEqual(['isolated'])
  })

  it('withWorkspace carries over a legacy host target', () => {
    expect(withWorkspace({ enabled: false, target: 'host', host_access: true }, 'private').allowed_targets).toEqual(['isolated', 'host'])
    expect(withWorkspace({ enabled: false, target: 'shared', host_access: true }, 'private').allowed_targets).toEqual(['isolated'])
  })
})

describe('settings', () => {
  it('sends only the named policy keys', async () => {
    const r = runtime({ policy: { ...POLICY_DEFAULTS, vmNetwork: 'public' } })
    await r.run('settings', 'warm=2', 'maxStarts=3')
    expect(r.state.settingsWrites).toEqual([{ policy: { warm: 2, maxStarts: 3 } }])
  })

  it.each(['maxRunning=', 'idleMinutes= ', 'warm=1.5', 'maxStarts=0x2', 'machineCpus='])('refuses %j instead of reading it as a number', async (change) => {
    const r = runtime()
    await expect(r.run('settings', change)).rejects.toThrow('whole number')
    expect(r.state.settingsWrites).toEqual([])
  })

  it('revokes every named server, and refuses a repeated key or an unknown name', async () => {
    const r = runtime({ hostApproved: ['a', 'b', 'c'], hostApprovedSources: { a: '1', b: '2', c: '3' } })
    await expect(r.run('settings', 'revoke=a', 'revoke=b')).rejects.toThrow('only once')
    await expect(r.run('settings', 'revoke=a,typo')).rejects.toThrow('typo')
    await expect(r.run('settings', 'revoke=')).rejects.toThrow('Not approved')
    expect(r.state.settingsWrites).toEqual([])
    await r.run('settings', 'revoke=a,b')
    expect(r.state.settings).toMatchObject({ hostApproved: ['c'], hostApprovedSources: { c: '3' } })
  })
})

describe('add', () => {
  it('keeps targets added, and leaves out targets removed, while the probe ran', async () => {
    const r = runtime({ executionTargets: [endpoint('old')] })
    r.state.onProbe = () => { r.state.settings.executionTargets = [{ ...endpoint('new'), alias: 'docker-box' }] }
    await r.run('add', 'Box', 'docker', 'box', '/w')
    expect(r.state.settings.executionTargets.map(t => [t.name, t.alias])).toEqual([['new', 'docker-box'], ['Box', 'docker-box-2']])
  })
})

describe('list and agents', () => {
  it('filters by either --state form', async () => {
    const r = runtime()
    for (const args of [['--state', 'running'], ['--state=running'], ['mcp', '--state', 'all']]) {
      await expect(r.run('list', ...args), args.join(' ')).resolves.toHaveLength(1)
    }
    await expect(r.run('list', '--state', 'stopped')).resolves.toEqual([])
  })

  it.each([[['--state']], [['--state', 'runing']], [['--state=']], [['--bogus']]])('refuses %j instead of listing nothing', async (args) => {
    await expect(runtime().run('list', ...args)).rejects.toThrow(/--state must be|Unknown option/)
  })

  it('prints the ID that `adf compute agent` takes', async () => {
    const r = runtime()
    expect(formatCompute(await r.run('agents'))).toBe('researcher  agent-id-1  running  adf-mcp  shared')
    expect(formatCompute(await r.run('list'))).toMatch(/^adf-mcp {2}running/)
  })
})
