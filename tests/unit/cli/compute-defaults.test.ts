/**
 * No `adf compute` command moves the target an agent's commands run on by
 * default without naming the agent, the old and the new target. Judged with
 * the runtime's own capabilities and resolver, for every command there is.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { COMPUTE_COMMANDS, runCompute } from '../../../src/main/cli/compute'
import { agentCompute, defaultPlace } from '../../../src/shared/utils/compute-defaults'
import { computeAgent } from '../../../src/main/services/compute-inventory'
import { loadComputePolicy } from '../../../src/main/services/compute-policy'
import { buildComputeCapabilities } from '../../../src/main/tools/built-in/compute-capabilities'
import { resolveTarget } from '../../../src/main/tools/built-in/compute-target'
import { inheritsWorkspace, POLICY_DEFAULTS } from '../../../src/shared/utils/compute-policy'
import { hostApprovalDigest, mergeHostApprovals } from '../../../src/shared/utils/mcp-host-approval'
import type { AgentConfig, ComputeConfig, McpServerConfig } from '../../../src/shared/types/adf-v02.types'
import type { ComputeAppSettings, ComputePolicy, ExecutionTarget } from '../../../src/shared/types/compute.types'

afterEach(() => loadComputePolicy({}))

const LOGS = 'id-box#logs:/logs'
const AGENTS: Record<string, ComputeConfig | undefined> = {
  follows: undefined,
  followsWithHost: { enabled: false, host_access: true },
  onBox: { enabled: false, allowed_targets: ['shared', 'id-box'], default_target: 'id-box' },
  boxThenHost: { enabled: false, host_access: true, allowed_targets: ['id-box', 'host'] },
  hostThenShared: { enabled: false, host_access: true, allowed_targets: ['host', 'shared'] },
  hostThenUnknown: { enabled: false, host_access: true, allowed_targets: ['host', 'shared'], default_target: 'gone' },
  onHost: { enabled: false, host_access: true, allowed_targets: ['host', 'shared'], default_target: 'host' },
  unknown: { enabled: false, allowed_targets: ['shared'], default_target: 'gone' },
  onLogs: { enabled: false, host_access: true, allowed_targets: ['host', 'id-box', LOGS], default_target: LOGS },
  older: { enabled: false, target: 'id-box' },
  boxThenLab: { enabled: false, host_access: true, allowed_targets: ['id-box', 'id-lab'] },
  labUnknown: { enabled: false, host_access: true, allowed_targets: ['id-lab', 'shared'], default_target: 'gone' },
  ownPrivate: { enabled: true },
}
const EACH_AGENT = [
  ...['workspace=shared', 'workspace=private', 'workspace=inherit', 'targets=shared', 'targets=host,shared', 'targets=docker-box', 'targets=host',
    'host=on', 'host=off', 'default=shared', 'default=host', 'default=docker-box', 'targets=ssh-lab', 'default=ssh-lab', 'access=locked', 'desktop=on', 'pip=requests'].map(change => ['agent', '*', change]),
  ['agent', '*', 'workspace=private', 'default=isolated'], ['agent', '*', 'targets=host,shared', 'default=host'], ['agent', '*'],
  ['workdir', '*'], ['workdir', '*', 'add', 'docker-box', 'tmp', '/tmp'], ['workdir', '*', 'add', 'docker-box', 'tmp', '/tmp', 'default=tmp'],
  ['workdir', '*', 'remove', 'logs'], ['workdir', '*', 'remove', 'logs', 'default=host'],
  ['tools', '*'], ['tools', '*', 'compute_exec=on'],
  ['cp', '*', 'vfs:a', 'docker-box:a'], ['desktop', '*'],
]
const SERVER: McpServerConfig = { name: 'files', transport: 'stdio', command: 'node', args: ['s.js'], run_location: 'host' }
/** Every way each command writes. A new command has to be listed. */
const COMMANDS: Record<string, string[][]> = {
  help: [['help']], list: [['list']], agents: [['agents']], status: [['status']], show: [['show', 'docker-box']], targets: [['targets']], test: [['test', 'docker-box']],
  agent: EACH_AGENT.filter(a => a[0] === 'agent'), workdir: EACH_AGENT.filter(a => a[0] === 'workdir'), tools: EACH_AGENT.filter(a => a[0] === 'tools'),
  cp: EACH_AGENT.filter(a => a[0] === 'cp'), desktop: EACH_AGENT.filter(a => a[0] === 'desktop'),
  settings: [['settings'], ...['workspace=private', 'workspace=shared', 'hostAccessEnabled=on', 'hostAccessEnabled=off', 'mcpOnHost=on', 'warm=1', 'machineCpus=2'].map(change => ['settings', change])],
  network: [['network', '*'], ['network', '*', 'offline'], ['network', '*', 'allowlist', 'example.org'], ['network', '*', 'inherit']],
  approve: [['approve', 'follows', 'files'], ['approve', 'follows', 'files', hostApprovalDigest(SERVER, 'salt')]],
  add: [['add', 'Two', 'docker', 'two', '/w'], ['add', 'gone', 'docker', 'gone', '/w']],
  edit: [['edit', 'docker-box', 'name=Other'], ['edit', 'docker-box', 'cwd=/srv']],
  forget: [['forget', 'docker-box']],
  setup: [['setup', 'machine_start']],
  ...Object.fromEntries(['start', 'stop', 'restart', 'rebuild', 'remove'].map(op => [op, [[op, 'adf-agent-x']]])),
}
/** What the owner reads for a built-in target. */
const SHOWN: Record<string, string> = { isolated: 'the private workspace', shared: 'the shared container', host: 'the host' }
/** Commands that name the host. */
const NAMES_HOST = ['default=host', 'default=ssh-lab', 'hostAccessEnabled=on', 'mcpOnHost=on']

function world(settings: Partial<ComputeAppSettings>, agents = AGENTS, older = false, uncheckedAgents: number | undefined = 0) {
  const box = { id: 'id-box', name: 'box', alias: 'docker-box', engine: 'docker', kind: 'local-container', containerRef: 'box', workdir: '/w' } as ExecutionTarget
  // SSH to the runtime's own computer: the host by another name.
  const lab = { id: 'id-lab', name: 'lab', alias: 'ssh-lab', engine: 'ssh', kind: 'local-server', connection: 'lab', workdir: '/home/me' } as ExecutionTarget
  const state = {
    settings: { executionTargets: [box, lab], policy: POLICY_DEFAULTS, ...settings } as unknown as ComputeAppSettings,
    configs: Object.fromEntries(Object.entries(agents).map(([name, compute]) => [name, { id: name, name, tools: [], compute, mcp: { servers: [SERVER] } } as unknown as AgentConfig])),
    writes: 0,
  }
  const policy = () => ({ ...POLICY_DEFAULTS, ...state.settings.policy }) as ComputePolicy
  const request = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    if (path.startsWith('/compute/containers?')) {
      const inventory = Object.values(state.configs).map(c => computeAgent(structuredClone(c), null, {}, false))
      if (older) for (const a of inventory) delete a.compute
      return { containers: [{ id: 'c', name: 'adf-agent-x', scope: 'isolated', managed: true, running: false, state: 'exited', status: '', image: 'node' }], agents: inventory, uncheckedAgents, policy: policy() }
    }
    if (path === '/settings/mcpServers') return { value: null }
    if (path === '/settings/compute') {
      if (method === 'GET') return { value: structuredClone(state.settings) }
      const { value: { hostApprovals, ...value } } = body as { value: Partial<ComputeAppSettings> & { hostApprovals?: unknown } }
      const approvals = mergeHostApprovals({ ...state.settings }, { hostApprovals })
      state.writes++
      state.settings = { ...state.settings, ...value, ...approvals, policy: { ...policy(), ...value.policy } }
      loadComputePolicy(state.settings)
      return { value: state.settings }
    }
    const id = /^\/agents\/([^/]+)\/config/.exec(path)?.[1]
    if (id && method === 'PUT') { state.writes++; state.configs[id] = structuredClone(body as AgentConfig) }
    if (id) return { config: structuredClone(state.configs[id]), revision: 1 }
    return { success: true, containerId: 'a'.repeat(64), transfer: {} }
  }
  loadComputePolicy(state.settings)
  /** Where compute_exec would run now, by target ID. */
  const places = () => Object.fromEntries(Object.values(state.configs).map(config => {
    const caps = buildComputeCapabilities(config, { podmanService: {} as never, computeSettings: state.settings, runtimeHostAllowed: state.settings.hostAccessEnabled === true })
    let at: string | null = null
    try { at = resolveTarget(undefined, caps) } catch { /* fails closed */ }
    return [config.name, { at: at && (caps.externalTargets?.[at]?.id ?? at), alias: at, follows: inheritsWorkspace(config.compute) }]
  }))
  return { state, places, policy, run: (...args: string[]) => runCompute(args, request).then(() => null, (err: Error) => err.message) }
}

const WORLDS = [true, false].flatMap(hostAccessEnabled => (['shared', 'private'] as const).map(workspace => ({ hostAccessEnabled, policy: { ...POLICY_DEFAULTS, workspace } })))

it('lists every command', () => { expect(Object.keys(COMMANDS).sort()).toEqual([...COMPUTE_COMMANDS].sort()) })

describe.each(Object.entries(COMMANDS))('%s', (_command, forms) => {
  const cases = forms.flatMap(form => form.includes('*') ? Object.keys(AGENTS).map(name => form.map(arg => arg === '*' ? name : arg)) : [form])

  it.each(WORLDS)('moves no default unseen (host access $hostAccessEnabled, runtime default $policy.workspace)', async (settings) => {
    for (const args of cases) {
      const label = args.join(' ')
      const chosen = args.find(a => a.startsWith('default='))?.slice('default='.length)
      const moved = (before: ReturnType<ReturnType<typeof world>['places']>, after: typeof before) =>
        Object.keys(before).filter(name => before[name].at !== after[name].at || (before[name].follows && !after[name].follows))

      const asked = world(settings)
      const start = asked.places()
      const refusal = await asked.run(...args)
      const unconfirmed = asked.places()
      const isChosen = (alias: string | null) => !!chosen && (alias === chosen || alias === 'docker-box--' + chosen)
      for (const name of moved(start, unconfirmed)) expect([label, name, isChosen(unconfirmed[name].alias)]).toEqual([label, args[1], true])
      if (refusal) expect([label, asked.state.writes]).toEqual([label, 0])

      const confirmed = world(settings)
      await confirmed.run(...args, '--yes')
      const end = confirmed.places()
      for (const name of moved(start, end)) {
        const onHost = (at: string | null) => at === 'host' || at === 'id-lab'
        if (onHost(end[name].at) && !onHost(start[name].at)) expect(NAMES_HOST.some(word => args.includes(word)), label + ' put ' + name + ' on the host').toBe(true)
        if (isChosen(end[name].alias)) continue
        const line = refusal?.split('\n').find(l => l.startsWith('  ') && l.split(':')[0].split(/[ ,]+/).includes(name))
        expect(line, label + ' does not name ' + name + ':\n' + refusal).toBeTruthy()
        for (const { alias } of [start[name], end[name]]) expect(line, label).toContain(SHOWN[alias ?? ''] ?? alias ?? 'no target')
        if (start[name].follows && !end[name].follows) expect(line, label).toContain('no longer follows')
      }
    }
  })
})

it('resolves as the runtime does', () => {
  for (const settings of WORLDS) {
    const w = world(settings)
    for (const [name, place] of Object.entries(w.places())) {
      expect(defaultPlace(AGENTS[name], { settings: w.state.settings, policy: w.policy() })?.alias ?? null, name).toBe(place.alias)
    }
  }
})

it('approve shows what the server runs, approves it with --yes, and leaves Host access as it is', async () => {
  const w = world({ hostAccessEnabled: false })
  const [, args] = COMMANDS.approve
  expect(await w.run(...args)).toBe('This lets the MCP server files of follows run on the host:\n  Command: node\n  Argument 1: s.js\nRepeat with --yes to confirm.')
  expect(await w.run(...args, '--yes')).toBeNull()
  expect(w.state.settings).toMatchObject({ hostAccessEnabled: false, hostApproved: ['files'], hostApprovedCommands: { files: { follows: args[3] } } })
})

describe('the reported cases', () => {
  const on = { hostAccessEnabled: true }

  it('workspace= names the move and takes default=', async () => {
    const w = world(on)
    expect(await w.run('agent', 'onBox', 'workspace=shared')).toMatch(/onBox: from box \(docker-box\) to the shared container\nName another with default=ALIAS\.\nRepeat with --yes/)
    expect(await w.run('agent', 'onBox', 'workspace=shared', 'default=docker-box')).toBeNull()
    expect(w.places().onBox.at).toBe('id-box')
  })

  it('an unknown saved default never becomes the host', async () => {
    for (const args of [['workdir', 'hostThenUnknown', 'add', 'docker-box', 'tmp', '/tmp'], ['agent', 'hostThenUnknown', 'targets=host,shared']]) {
      const w = world(on)
      expect(await w.run(...args)).toContain('hostThenUnknown: from no target (they fail now) to the shared container')
      expect(await w.run(...args, '--yes')).toBeNull()
      expect(w.places().hostThenUnknown.at).toBe('shared')
    }
  })

  it('workdir add says that the agent stops following the runtime’s default, along with the grant', async () => {
    const w = world(on)
    const refusal = await w.run('workdir', 'follows', 'add', 'docker-box', 'tmp', '/tmp')
    expect(refusal).toContain('lets the agent run commands on box (docker-box).')
    expect(refusal).toContain('This changes compute settings of:\n  follows: may now also use box (docker-box), box / tmp (docker-box--tmp), stays on the shared container for commands that name no target, and no longer follows the runtime’s default')
    // default= answers the second question only.
    const chosen = await w.run('workdir', 'follows', 'add', 'docker-box', 'tmp', '/tmp', 'default=tmp')
    expect(chosen).toContain('lets the agent run commands on box (docker-box).')
    expect(chosen).not.toContain('This changes where')
    expect(await w.run('workdir', 'follows', 'add', 'docker-box', 'tmp', '/tmp', 'default=tmp', '--yes')).toBeNull()
    expect(w.places().follows.alias).toBe('docker-box--tmp')
  })

  it('SSH to the runtime’s own computer counts as the host', async () => {
    const w = world(on, { boxThenLab: AGENTS.boxThenLab })
    expect(await w.run('forget', 'docker-box', '--yes')).toContain('This would make lab (ssh-lab), on the runtime’s own computer, the default of boxThenLab. The host is never chosen')
    expect(w.state.writes).toBe(0)
    expect(await w.run('agent', 'boxThenLab', 'targets=ssh-lab')).toContain('as in default=ssh-lab')
    expect(await w.run('agent', 'boxThenLab', 'default=ssh-lab')).toBeNull()
    expect(await w.run('forget', 'docker-box', '--yes')).toBeNull()
    expect(await world({ hostAccessEnabled: false }, { boxThenLab: { ...AGENTS.boxThenLab!, default_target: 'id-lab' } }).run('settings', 'hostAccessEnabled=on'))
      .toContain('boxThenLab: from no target (they fail now) to lab (ssh-lab) on the runtime’s own computer')
  })

  it('says how many agents could not be checked, and asks for them alone', async () => {
    const none = { onBox: AGENTS.onBox }
    for (const [args, settings] of [
      [['settings', 'workspace=private'], {}], [['settings', 'hostAccessEnabled=on'], {}], [['settings', 'mcpOnHost=on'], {}], [['settings', 'hostAccessEnabled=off'], on], [['forget', 'docker-box'], {}],
    ] as Array<[string[], object]>) {
      const w = world(settings, none, false, 3)
      expect(await w.run(...args), args.join(' ')).toContain('3 agents could not be checked (password-protected or unreadable) and may be affected too.\n')
      expect(w.state.writes).toBe(0)
      expect(await w.run(...args, '--yes')).toBeNull()
    }
    expect(await world({}, none, false, 1).run('settings', 'workspace=private')).toContain('1 agent could not')
    expect(await world({}, none, true, undefined).run('settings', 'workspace=private')).toBeNull()
    // Nothing they depend on changes, or there are none.
    for (const change of ['warm=1', 'machineCpus=2', 'workspace=shared']) expect(await world({}, none, false, 3).run('settings', change), change).toBeNull()
    expect(await world({}, none).run('settings', 'workspace=private')).toBeNull()
  })

  it('forget names its agents, and refuses to leave one on the host', async () => {
    const without = Object.fromEntries(Object.entries(AGENTS).filter(([name]) => !name.startsWith('boxThen')))
    const w = world(on, without)
    expect(await w.run('forget', 'docker-box')).toMatch(/^[\s\S]*This removes box \(docker-box\)\.\nAgents that use it: onBox, onLogs, older\.[\s\S]*onBox, older: from box \(docker-box\) to no target/)
    const refused = world(on)
    expect(await refused.run('forget', 'docker-box', '--yes')).toMatch(/make the host or lab \(ssh-lab\), on the runtime’s own computer, the default of boxThenHost, boxThenLab\..*adf compute agent AGENT default=ALIAS/)
    expect(refused.state.writes).toBe(0)
    expect(await refused.run('agent', 'boxThenHost', 'default=host')).toBeNull()
    expect(await refused.run('agent', 'boxThenLab', 'default=ssh-lab')).toBeNull()
    expect(await refused.run('forget', 'docker-box', '--yes')).toBeNull()
  })

  it('asks on the safe side when an older daemon does not say whether the default is saved', async () => {
    expect(await world(on, AGENTS, true).run('forget', 'docker-box', '--yes')).toContain('boxThenHost')
    expect(agentCompute({ ...computeAgent({ id: 'a', name: 'a', compute: AGENTS.onBox } as AgentConfig, null, {}, false), compute: undefined })).toEqual({ ...AGENTS.onBox, host_access: false })
  })
})
