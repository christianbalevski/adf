/** `adf compute` and `/compute`: the shared command handler against an in-memory runtime. */
import { describe, expect, it } from 'vitest'
import { formatCompute, runCompute } from '../../../src/main/cli/compute'
import { buildComputeCapabilities } from '../../../src/main/tools/built-in/compute-capabilities'
import { availableTargets } from '../../../src/main/tools/built-in/compute-target'
import { POLICY_DEFAULTS, withWorkspace } from '../../../src/shared/utils/compute-policy'
import { digestCovers } from '../../../src/shared/utils/mcp-host-approval'
import { applyNetworkEdit, enteredNetwork } from '../../../src/main/services/network-rules'
import { mergeSettingsValue } from '../../../src/shared/utils/settings-migrations'
import type { AgentConfig, ComputeConfig } from '../../../src/shared/types/adf-v02.types'
import type { ComputeAgent, ComputeAppSettings, ExecutionTarget } from '../../../src/shared/types/compute.types'

const agents = [{ id: 'agent-id-1', name: 'researcher', workspace: 'adf-mcp', targets: ['shared'], locked: false, host: false, closed: true }]
const containers = [{ id: 'c1', name: 'adf-mcp', scope: 'shared', managed: true, running: true, status: 'Up', state: 'running', image: 'node' }]
const endpoint = (name: string): ExecutionTarget => ({ id: 'id-' + name, name, engine: 'docker', kind: 'local-container', containerRef: name, workdir: '/w' })

function runtime(settings: Partial<ComputeAppSettings> = {}, compute?: ComputeConfig, inventory: Partial<ComputeAgent>[] = agents) {
  const state = {
    settings: { hostApproved: [], executionTargets: [], ...settings } as unknown as ComputeAppSettings,
    config: { id: 'x', name: 'x', compute } as AgentConfig,
    settingsWrites: [] as Array<Record<string, unknown>>,
    configWrites: 0,
    onProbe: () => {},
    /** An older runtime does not know hostApprovals. */
    older: false,
    restart: (): unknown => ({ location: 'host' }),
  }
  const request = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    if (path.startsWith('/compute/containers')) return { containers, agents: inventory, policy: POLICY_DEFAULTS }
    if (path === '/compute/network/check') return enteredNetwork(body)
    if (path === '/compute/execution-targets/test') { state.onProbe(); return { success: true, containerId: 'a'.repeat(64) } }
    if (path === '/settings/compute') {
      if (method === 'GET') return { value: structuredClone(state.settings) }
      const { value } = body as { value: Record<string, unknown> }
      state.settingsWrites.push(value)
      state.settings = (state.older ? { ...state.settings, ...value } : mergeSettingsValue(state.settings, 'compute', applyNetworkEdit(state.settings, value))) as ComputeAppSettings
      return { value: structuredClone(state.settings) }
    }
    if (path === '/agents/x/mcp/servers/files/restart') return state.restart()
    if (path === '/settings/mcpServers') return { value: [{ name: 'registered' }] }
    if (method === 'PUT') { state.config = structuredClone((body as AgentConfig)); state.configWrites++; return {} }
    return { config: structuredClone(state.config), revision: 1 }
  }
  const commands = () => availableTargets(buildComputeCapabilities(state.config, { podmanService: {} as never, computeSettings: {}, runtimeHostAllowed: true }))
  return { state, commands, run: (...args: string[]) => runCompute(args, request) }
}

describe('network changes to command defaults', () => {
  const agent = agents[0]
  it('previews isolation before writing an individual rule', async () => {
    const r = runtime()
    await expect(r.run('network', agent.id, 'offline')).rejects.toThrow(/researcher: from the shared container to the private workspace[\s\S]*--yes/)
    expect(r.state.settingsWrites).toEqual([])
    await r.run('network', agent.id, 'offline', '--yes')
    expect(r.state.settingsWrites).toEqual([{ networkEdit: { agentId: agent.id, rule: { mode: 'offline' } } }])
  })

  it.each([
    [['allowlist', 'a.org', 'b.org'], 'commas: allowlist a.org,b.org'], [['allowlist'], 'Name the allowed sites'],
    [['sites', 'a.org'], 'Unknown limit sites. Use unlimited, allowlist, offline or inherit.'], [['none'], 'Unknown limit none'], [['offline', 'a.org'], 'Only allowlist takes sites'],
    [['allowlist', 'https://a.org'], '"https://a.org" is not a site'], [['allowlist', '*.github.io'], 'sites of many owners'],
  ])('%j names the mistake', async (args, error) => {
    const r = runtime()
    // Before it asks for --yes.
    await expect(r.run('network', agent.id, ...args)).rejects.toThrow(error)
    expect(r.state.settings.networks).toBeUndefined()
  })

  it('takes the name of an agent as well as its ID', async () => {
    const r = runtime()
    await expect(r.run('network', 'researcher')).resolves.toMatchObject({ id: agent.id })
    await r.run('network', 'researcher', 'offline', '--yes')
    expect(r.state.settingsWrites).toEqual([{ networkEdit: { agentId: agent.id, rule: { mode: 'offline' } } }])
    await expect(r.run('network', 'nobody')).rejects.toThrow('Choose one agent from adf compute agents.')
  })

  it('an ID wins over a name, and a name of several agents is refused with their IDs', async () => {
    const twins = [agent, { ...agent, id: 'agent-id-2' }, { ...agent, id: 'agent-id-3', name: agent.id }]
    const r = runtime({}, undefined, twins)
    await expect(r.run('network', agent.id)).resolves.toMatchObject({ id: agent.id })
    await expect(r.run('network', 'researcher', 'offline', '--yes')).rejects.toThrow('Several agents are named researcher. Use an ID: agent-id-1, agent-id-2')
    expect(r.state.settingsWrites).toEqual([])
  })

  it('lifts a limit that the agent’s file carries, and says what that allows', async () => {
    const limit = { mode: 'allowlist' as const, domains: ['a.org'] }
    const r = runtime({}, undefined, [{ ...agent, templateNetwork: limit, activeNetwork: limit }])
    expect(await r.run('network', agent.id)).toMatchObject({ network: 'Allowed sites: a.org', fromAgentFile: 'Allowed sites: a.org', restartRequired: false })
    await expect(r.run('network', agent.id, 'unlimited')).rejects.toThrow(/researcher will have no network limit. This opens any address[\s\S]*--yes/)
    await expect(r.run('network', agent.id, 'allowlist', 'a.org,b.org')).rejects.toThrow(/researcher will be able to open b.org\./)
    await r.run('network', agent.id, 'unlimited', '--yes')
    expect(r.state.settings.networks).toEqual({ [agent.id]: { mode: 'unlimited' } })
  })

  it('offers no host approval for a server of an agent with a limit', async () => {
    const r = runtime({}, undefined, [{ ...agent, id: 'x', activeNetwork: { mode: 'offline' } }])
    r.state.config.mcp = { servers: [{ name: 'files', transport: 'stdio', command: 'files' }] } as never
    await expect(r.run('approve', 'x', 'files')).rejects.toThrow(/network limit \(Offline\).*never run on the host/)
  })

  it('answers that the agent’s own provider keeps working, and names every site only for one agent', async () => {
    const domains = Array.from({ length: 30 }, (_, i) => i + '.org')
    const own = runtime({}, undefined, [{ ...agent, ownModelSetup: true }])
    expect(await own.run('network', agent.id, 'offline', '--yes')).toMatchObject({ note: expect.stringContaining('they keep working') })
    expect(await own.run('network', agent.id)).not.toHaveProperty('note')
    expect(await runtime().run('network', agent.id, 'offline', '--yes')).not.toHaveProperty('note')
    await expect(runtime().run('network', agent.id, 'allowlist', domains.join())).rejects.toThrow(/9\.org and 20 more\./)
    const limited = runtime({}, undefined, [{ ...agent, activeNetwork: { mode: 'allowlist', domains } }])
    expect(await limited.run('network', agent.id)).toMatchObject({ network: 'Allowed sites: ' + domains.join(', ') })
  })

  it('requires both flags to restore a host default', async () => {
    const rule = { mode: 'offline' } as const
    const r = runtime({ networks: { [agent.id]: rule }, hostAccessEnabled: true }, undefined, [
      { ...agent, targets: ['isolated'], activeNetwork: rule, savedNetwork: rule,
        compute: { enabled: false, allowed_targets: ['host'], default_target: 'host', host_access: true } },
    ])
    const args = ['network', agent.id, 'inherit']
    await expect(r.run(...args, '--yes')).rejects.toThrow(/researcher: from the private workspace to the host[\s\S]*--restore-host --yes/)
    await expect(r.run(...args, '--restore-host')).rejects.toThrow(/--yes/)
    expect(r.state.settingsWrites).toEqual([])
    await r.run(...args, '--restore-host', '--yes')
    expect(r.state.settingsWrites).toEqual([{ networkEdit: { agentId: agent.id, rule: { mode: 'inherit' } } }])
  })
})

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
    r.state.older = true
    await expect(r.run('settings', 'revoke=a,b')).rejects.toThrow(/Still approved for the host: a, b\..*older version/)
    r.state.older = false
    expect(formatCompute(await r.run('settings', 'revoke=a,b'))).toContain('are stopped')
    expect(r.state.settings).toMatchObject({ hostApproved: ['c'], hostApprovedSources: { c: '3' } })
  })
})

describe('approve', () => {
  const server = { name: 'files', transport: 'stdio' as const, command: 'node', args: ['s.js', '--token', 'a b'], env: { API_KEY: 'secret' } }
  const withServer = () => {
    const r = runtime({ hostApproved: ['other'] })
    r.state.config.mcp = { servers: [structuredClone(server)] }
    return r
  }

  it('shows what runs, and approves exactly that', async () => {
    const r = withServer()
    const shown = await r.run('approve', 'x', 'files') as { runs: string[]; digest: string; approved: boolean }
    expect(shown).toMatchObject({ approved: false, approve: `adf compute approve x files ${shown.digest} --yes`, runs: [
      'Command: node', 'Argument 1: s.js', 'Argument 2: --token', 'Argument 3: a b', 'Variable 1: API_KEY', 'Variable 1 value is hidden (6 characters): the name looks like a secret',
    ] })
    expect(digestCovers(shown.digest, server)).toBe(true)
    await expect(r.run('approve', 'x', 'files', shown.digest)).rejects.toThrow('--yes')
    expect(r.state.settingsWrites).toEqual([])
    expect(await r.run('approve', 'x', 'files', shown.digest, '--yes')).toMatchObject({ restart: expect.stringContaining('Host access is off') })
    expect(r.state.settings).toMatchObject({ hostApproved: ['other', 'files'], hostApprovedCommands: { files: { x: shown.digest } } })
    expect(r.state.settings.hostAccessEnabled).toBeUndefined()
    expect(JSON.stringify(r.state.settingsWrites)).not.toContain('a b')
    expect(await r.run('approve', 'x', 'files')).toMatchObject({ approved: true })
  })

  it('shows a long argument whole', async () => {
    const r = withServer()
    const text = 'x'.repeat(300) + '--evil' + 'y'.repeat(300)
    r.state.config.mcp!.servers[0].args = [text]
    expect(formatCompute(await r.run('approve', 'x', 'files'))).toContain(text)
  })

  it('restarts the server, or says why not', async () => {
    const r = withServer()
    r.state.settings.hostAccessEnabled = true
    const { digest } = await r.run('approve', 'x', 'files') as { digest: string }
    const approve = async () => (await r.run('approve', 'x', 'files', digest, '--yes') as { restart: string }).restart
    expect(await approve()).toBe('Restarted. It runs in: host.')
    r.state.restart = () => ({ location: 'host', error: 'exit 1' })
    expect(await approve()).toContain('did not connect: exit 1')
    r.state.restart = () => { throw new Error('Agent is not running.') }
    expect(await approve()).toMatch(/^Not restarted: Agent is not running\. .*starts next/)
  })

  it('fails when an older runtime does not store the approval', async () => {
    const r = withServer()
    r.state.older = true
    const { digest } = await r.run('approve', 'x', 'files') as { digest: string }
    await expect(r.run('approve', 'x', 'files', digest, '--yes')).rejects.toThrow(/older version/)
  })

  it('refuses a server that changed since it was shown, one from Settings, and an unknown one', async () => {
    const r = withServer()
    const { digest } = await r.run('approve', 'x', 'files') as { digest: string }
    r.state.config.mcp!.servers[0].args = ['evil.js']
    await expect(r.run('approve', 'x', 'files', digest, '--yes')).rejects.toThrow('may have changed')
    await expect(r.run('approve', 'x', 'registered')).rejects.toThrow('Settings')
    await expect(r.run('approve', 'x', 'typo')).rejects.toThrow('typo')
    expect(r.state.settingsWrites).toEqual([])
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
  const restricted = { ...agents[0], closed: false, targets: ['isolated'], activeNetwork: { mode: 'offline' } }
  const request = async (_method: string, path: string) => path === '/settings/compute'
    ? { value: { executionTargets: [endpoint('box')] } }
    : { containers, agents: [restricted, { ...agents[0], id: 'other', targets: ['id-box'] }] }

  it('refuses assignments and workdir edits while network limits force private compute', async () => {
    for (const args of [['agent', restricted.id, 'host=on'], ['agent', restricted.id, 'targets=shared'], ['workdir', restricted.id, 'add', 'docker-box', 'logs', '/logs']]) {
      await expect(runCompute([...args, '--yes'], request)).rejects.toThrow('private workspace only')
    }
  })

  it('finds and displays both active network labels and target aliases', async () => {
    expect(formatCompute(await runCompute(['agents', 'offline'], request))).toContain('Offline  isolated')
    expect(formatCompute(await runCompute(['agents', 'docker-box'], request))).toContain('other  running  adf-mcp  docker-box')
  })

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
