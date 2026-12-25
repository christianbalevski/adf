/** `adf compute` commands that act on one agent, one target or the runtime's setup. */
import { describe, expect, it } from 'vitest'
import { COMPUTE_COMMANDS, COMPUTE_HELP, computeJson, formatCompute, printableResult, runCompute } from '../../../src/main/cli/compute'
import { runCli } from '../../../src/main/cli/index'
import { parseTransfer } from '../../../src/main/cli/compute-paths'
import { UNSAFE_DISPLAY_CHARS } from '../../../src/main/daemon/remote-access/config'
import { POLICY_DEFAULTS } from '../../../src/shared/utils/compute-policy'
import { resolveExecutionTargetAliases } from '../../../src/shared/utils/compute-targets'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'
import type { ExecutionTarget } from '../../../src/shared/types/compute.types'

const endpoint = (name: string, extra: Partial<ExecutionTarget> = {}) =>
  ({ id: 'id-' + name, name, engine: 'docker', kind: 'local-container', containerRef: name.replace(/\W/g, ''), workdir: '/w', ...extra }) as ExecutionTarget
const agent = (id: string, name: string, extra: object = {}) => ({ id, name, workspace: 'adf-mcp', targets: ['shared'], locked: false, host: false, closed: false, ...extra })

const winget = { command: 'winget install RedHat.Podman', autoRunnable: true, label: 'winget' }
const missing = { available: false, prerequisites: [], installMethods: [{ label: 'site', url: 'https://podman.io' }, winget] }

function runtime(opts: { targets?: ExecutionTarget[]; agents?: object[]; availability?: object; config?: Partial<AgentConfig>; reply?: Record<string, unknown> } = {}) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = []
  const state = {
    targets: opts.targets ?? [endpoint('box')],
    config: { id: 'a1', name: 'researcher', tools: [], ...opts.config } as unknown as AgentConfig,
  }
  const request = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    calls.push({ method, path, body })
    const reply = Object.entries(opts.reply ?? {}).find(([key]) => path.startsWith(key))
    if (reply) { if (reply[1] instanceof Error) throw reply[1]; return reply[1] }
    if (path === '/compute/setup') return { success: true, availability: opts.availability ?? missing }
    if (path === '/compute/status') return { status: 'running', containerName: 'adf-mcp', activeAgents: 1 }
    if (path.startsWith('/compute/users')) return { users: { 'adf-mcp': ['Studio pid 42'] } }
    if (path.startsWith('/compute/containers')) {
      return { containers: [{ id: 'c1', name: 'adf-mcp', scope: 'shared', managed: true, running: true, status: 'Up', state: 'running', image: 'node' }], agents: opts.agents ?? [agent('a1', 'researcher'), agent('a2', 'writer')], policy: POLICY_DEFAULTS }
    }
    if (path === '/compute/execution-targets/test') return { success: true, containerId: 'a'.repeat(64) }
    if (path === '/settings/compute') {
      if (method === 'GET') return { value: { executionTargets: structuredClone(state.targets), hostAccessEnabled: true } }
      state.targets = (body as { value: { executionTargets: ExecutionTarget[] } }).value.executionTargets
      return {}
    }
    if (path === '/client/sessions') return { sessionId: 's1' }
    if (path.endsWith('/documents')) return { agentId: 'a1' }
    if (path.endsWith('/compute/transfer')) return { success: true, transfer: { dest_path: 'a.md' } }
    if (path.includes('/config')) {
      if (method === 'PUT') state.config = structuredClone(body as AgentConfig)
      return { config: structuredClone(state.config), revision: 7 }
    }
    return {}
  }
  const writes = () => calls.filter(c => c.method === 'PUT' || (c.method === 'POST' && !c.path.endsWith('/test')))
  return { calls, state, writes, request, run: (...args: string[]) => runCompute(args, request) }
}

describe('setup', () => {
  it('shows the install command, runs it only with --yes, and sends exactly that command', async () => {
    const r = runtime()
    await expect(r.run('setup', 'install')).rejects.toThrow(/winget install RedHat\.Podman[\s\S]*--yes/)
    expect(r.calls.map(c => c.body)).toEqual([{ step: 'check' }])
    await expect(r.run('setup', 'install', '--yes')).resolves.toMatchObject({ command: winget.command })
    expect(r.calls.at(-1)?.body).toEqual({ step: 'install', installCommand: winget.command })
  })

  it.each([
    [{ ...missing, prerequisites: [{ name: 'WSL', installed: false, requiresReboot: true, installCommand: 'wsl --install' }] }, 'wsl --install'],
    [{ ...missing, installMethods: [{ label: 'site', url: 'https://podman.io' }] }, 'https://podman.io'],
  ])('names the manual step when ADF cannot install', async (availability, text) => {
    const r = runtime({ availability })
    await expect(r.run('setup', 'install', '--yes')).rejects.toThrow(text)
    expect(r.calls).toHaveLength(1)
  })

  it('does nothing when Podman is there, and refuses an unknown step or extra words', async () => {
    const r = runtime({ availability: { ...missing, available: true } })
    await r.run('setup', 'install', '--yes')
    expect(r.calls).toHaveLength(1)
    await expect(r.run('setup', 'instal', '--yes')).rejects.toThrow('check|install')
    await expect(r.run('setup', 'install', 'now', '--yes')).rejects.toThrow('check|install')
    await expect(r.run('setup', 'machine_start')).rejects.toThrow('--yes')
    expect(r.calls).toHaveLength(1)
  })
})

describe('cp', () => {
  const named = resolveExecutionTargetAliases([endpoint('Build box'), endpoint('twin'), endpoint('twin', { id: 'id-2' })])

  it.each([
    ['vfs:a.md', 'host:a.md', { from: 'vfs', to: 'host', path: 'a.md' }],
    ['vfs:notes/a.md', 'shared:', { from: 'vfs', to: 'shared', path: 'notes/a.md' }],
    ['vfs:notes/a.md', 'isolated:in/', { from: 'vfs', to: 'isolated', path: 'notes/a.md', save_as: 'in/a.md' }],
    ['docker-build-box:a:b.txt', 'vfs:c.txt', { from: 'docker-build-box', to: 'vfs', path: 'a:b.txt', save_as: 'c.txt' }],
    ['id-Build box:a', 'vfs:b', { from: 'docker-build-box', to: 'vfs', path: 'a', save_as: 'b' }],
    ['Build box:a', 'vfs:b', { from: 'docker-build-box', to: 'vfs', path: 'a', save_as: 'b' }],
  ])('%s to %s', (from, to, expected) => { expect(parseTransfer(from, to, named)).toEqual(expected) })

  it.each([
    ['C:\\Users\\me\\a.md', 'vfs:a', 'this computer'],
    ['c:/a.md', 'vfs:a', 'this computer'],
    ['vfs:a', '-', 'this computer'],
    ['./a.md', 'vfs:a', 'this computer'],
    ['/a.md', 'vfs:a', 'this computer'],
    ['a.md', 'vfs:a', 'No environment'],
    ['nope:a.md', 'vfs:a', 'Use vfs, isolated, shared, host, docker-build-box'],
    ['twin:a', 'vfs:a', 'Several environments'],
    ['vfs:', 'host:a', 'Name a file'],
    ['vfs:a', 'vfs:b', 'two different'],
  ])('refuses %s to %s', (from, to, message) => { expect(() => parseTransfer(from, to, named)).toThrow(message) })

  it('sends the alias for one agent, found by name', async () => {
    const r = runtime()
    await expect(r.run('cp', 'researcher', 'box:out/a.log', 'vfs:logs/')).resolves.toEqual({ transfer: { dest_path: 'a.md' } })
    expect(r.writes()).toEqual([{ method: 'POST', path: '/agents/a1/compute/transfer', body: { from: 'docker-box', to: 'vfs', path: 'out/a.log', save_as: 'logs/a.log' } }])
  })

  it('knows the agent’s own working directories', async () => {
    const r = runtime({ agents: [agent('a1', 'researcher', { targets: ['id-box', 'id-box#logs:/logs'] }), agent('a2', 'writer')] })
    await r.run('cp', 'a1', 'docker-box--logs:a', 'vfs:a')
    await expect(r.run('cp', 'a1', 'logs:a', 'vfs:a')).rejects.toThrow('No environment named logs')
    expect(r.writes()[0].body).toEqual({ from: 'docker-box--logs', to: 'vfs', path: 'a' })
    await expect(r.run('cp', 'a2', 'docker-box--logs:a', 'vfs:a')).rejects.toThrow('No environment named docker-box--logs')
  })

  it('refuses a shared agent name, a missing side and an extra one, and passes on the runtime’s refusal', async () => {
    const r = runtime({ agents: [agent('a1', 'same'), agent('a2', 'same')], reply: { '/agents/a1/compute/transfer': { success: false, error: 'host is not allowed for this agent' } } })
    await expect(r.run('cp', 'same', 'vfs:a', 'host:a')).rejects.toThrow('a1, a2')
    await expect(r.run('cp', 'a1', 'vfs:a')).rejects.toThrow('cp AGENT')
    await expect(r.run('cp', 'a1', 'vfs:a', 'host:a', 'x')).rejects.toThrow('cp AGENT')
    expect(r.writes()).toEqual([])
    await expect(r.run('cp', 'a1', 'vfs:a', 'host:a')).rejects.toThrow('host is not allowed')
  })

  it('keeps the result when the session is already gone, and gives the copy its own time limit', async () => {
    const r = runtime({ agents: [agent('a1', 'researcher', { closed: true, filePath: '/a.adf' })], reply: { '/client/sessions/s1': new Error('Unknown session'), '/client/sessions/s1/documents': { agentId: 'a1' } } })
    const limits: unknown[] = []
    const request = async (method: string, path: string, body?: unknown, timeoutMs?: number) => {
      if (path.endsWith('/documents')) return { agentId: 'a1' }
      if (timeoutMs) limits.push([path, timeoutMs])
      return r.request(method, path, body)
    }
    await expect(runCompute(['cp', 'researcher', 'vfs:a', 'host:a'], request)).resolves.toEqual({ transfer: { dest_path: 'a.md' } })
    expect(r.calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/client/sessions/s1' })
    expect(limits).toEqual([['/agents/a1/compute/transfer', 1_800_000]])
  })

  it('opens a closed agent for the copy and closes it after a failure', async () => {
    const r = runtime({ agents: [agent('a1', 'researcher', { closed: true, filePath: '/a.adf' })], reply: { '/agents/a1/compute/transfer': new Error('busy') } })
    await expect(r.run('cp', 'researcher', 'vfs:a', 'host:a')).rejects.toThrow('busy')
    expect(r.calls.slice(-4).map(c => c.method + ' ' + c.path)).toEqual([
      'POST /client/sessions', 'POST /client/sessions/s1/documents', 'POST /agents/a1/compute/transfer', 'DELETE /client/sessions/s1'])
  })
})

describe('edit', () => {
  it('changes the name and keeps the ID and the alias agents use', async () => {
    const r = runtime()
    await r.run('edit', 'docker-box', 'name=Build server')
    expect(r.state.targets).toEqual([{ ...endpoint('box'), name: 'Build server', alias: 'docker-box' }])
    expect(r.calls.some(c => c.path.endsWith('/test'))).toBe(false)
  })

  it('checks a new directory, and asks when agents work there', async () => {
    const r = runtime({ agents: [agent('a1', 'researcher', { targets: ['id-box'] })] })
    await expect(r.run('edit', 'docker-box', 'cwd=/srv')).rejects.toThrow(/from \/w to \/srv\.\nAgents that use it: researcher\.\nPassword-protected agents could not be checked[\s\S]*--yes/)
    expect(r.writes()).toEqual([])
    await r.run('edit', 'docker-box', 'cwd=/srv', '--yes')
    expect(r.state.targets[0]).toMatchObject({ id: 'id-box', workdir: '/srv' })
    const broken = runtime({ reply: { '/compute/execution-targets/test': { success: false, error: 'no such directory' } } })
    await expect(broken.run('edit', 'docker-box', 'cwd=/nope')).rejects.toThrow(/No agent is known to use it\.\nPassword-protected/)
    await expect(broken.run('edit', 'docker-box', 'cwd=/nope', '--yes')).rejects.toThrow('no such directory')
    expect(broken.writes()).toEqual([])
  })

  it.each(['edit', 'forget'])('%s saves nothing when another client changed or removed the target first', async (op) => {
    for (const other of [[endpoint('box', { workdir: '/other' })], []]) {
      const r = runtime()
      // The second read is the one right before the write.
      let reads = 0
      const changed = async (method: string, path: string, body?: unknown) => {
        if (method === 'GET' && path === '/settings/compute' && ++reads === 2) r.state.targets = other
        return r.request(method, path, body)
      }
      await expect(runCompute([op, 'docker-box', ...(op === 'edit' ? ['name=x'] : []), '--yes'], changed)).rejects.toThrow(/Another client (changed|removed) box[\s\S]*Nothing was saved/)
      expect(r.writes()).toEqual([])
      expect(r.state.targets).toEqual(other)
    }
  })

  it.each([[[]], [['name=']], [['cwd=work']], [['containerRef=x']], [['name=a', 'name=b']]])('refuses %j', async (args) => {
    const r = runtime()
    await expect(r.run('edit', 'docker-box', ...args)).rejects.toThrow()
    await expect(r.run('edit', 'nope', 'name=x')).rejects.toThrow('Choose an alias')
    expect(r.writes()).toEqual([])
  })
})

describe('workdir', () => {
  const config = { compute: { enabled: false, allowed_targets: ['shared', 'id-box'], default_target: 'shared' } }

  it('adds, lists and removes a directory', async () => {
    const r = runtime({ config })
    await r.run('workdir', 'researcher', 'add', 'docker-box', 'logs', '/var/log')
    expect(r.state.config.compute?.allowed_targets).toEqual(['shared', 'id-box', 'id-box#logs:/var/log'])
    await expect(r.run('workdir', 'researcher')).resolves.toMatchObject({ workdirs: [{ alias: 'docker-box--logs', workdir: '/var/log' }] })
    await expect(r.run('workdir', 'researcher', 'add', 'docker-box', 'logs', '/other')).rejects.toThrow('The name docker-box--logs is already in use')
    await expect(r.run('workdir', 'researcher', 'add', 'docker-box', 'logs', '/var/log')).rejects.toThrow('already in use')
    await expect(r.run('workdir', 'researcher', 'remove', 'log')).rejects.toThrow('Registered: docker-box--logs')
    await r.run('workdir', 'researcher', 'remove', 'logs')
    expect(r.state.config.compute?.allowed_targets).toEqual(['shared', 'id-box'])
  })

  describe('when the default goes away', () => {
    const logs = 'id-box#logs:/logs'
    const withDefault = (...ids: string[]) => runtime({ config: { compute: { enabled: false, host_access: true, allowed_targets: ids, default_target: logs } } })

    it('asks and names the new default, or takes it from default=', async () => {
      const r = withDefault('host', 'id-box', logs, 'shared')
      await expect(r.run('workdir', 'a1', 'remove', 'logs')).rejects.toThrow(/researcher: from box \/ logs \(docker-box--logs\) to box \(docker-box\)\nName another with default=ALIAS[\s\S]*--yes/)
      expect(r.writes()).toEqual([])
      await r.run('workdir', 'a1', 'remove', 'logs', 'default=shared')
      expect(r.state.config.compute?.default_target).toBe('shared')
      const confirmed = withDefault('host', 'id-box', logs)
      await confirmed.run('workdir', 'a1', 'remove', 'logs', '--yes')
      expect(confirmed.state.config.compute).toMatchObject({ allowed_targets: ['host', 'id-box'], default_target: 'id-box' })
    })

    it('never picks the host, not even with --yes', async () => {
      const r = withDefault('host', logs)
      await expect(r.run('workdir', 'a1', 'remove', logs, '--yes')).rejects.toThrow('default=host')
      expect(r.writes()).toEqual([])
      await r.run('workdir', 'a1', 'remove', logs, 'default=host')
      expect(r.state.config.compute?.default_target).toBe('host')
    })

    it('also for targets= and host=off', async () => {
      const r = withDefault('host', 'id-box', logs)
      await expect(r.run('agent', 'a1', 'targets=shared,docker-box')).rejects.toThrow('from box / logs (docker-box--logs) to the shared container')
      await expect(r.run('agent', 'a1', 'targets=docker-box')).rejects.toThrow('from box / logs (docker-box--logs) to box (docker-box)')
      await r.run('agent', 'a1', 'targets=docker-box', '--yes')
      expect(r.state.config.compute?.default_target).toBe('id-box')
      const host = runtime({ config: { compute: { enabled: false, host_access: true, allowed_targets: ['host', 'shared'], default_target: 'host' } } })
      await expect(host.run('agent', 'a1', 'host=off')).rejects.toThrow('from the host to the shared container')
      await host.run('agent', 'a1', 'host=off', '--yes')
      expect(host.state.config.compute).toMatchObject({ allowed_targets: ['shared'], default_target: 'shared', host_access: false })
    })

    it('stays when another directory is removed, and refuses a default that is not assigned or another key', async () => {
      const r = withDefault('id-box', logs, 'id-box#tmp:/tmp')
      await r.run('workdir', 'a1', 'remove', 'tmp')
      expect(r.state.config.compute?.default_target).toBe(logs)
      await expect(r.run('workdir', 'a1', 'remove', 'logs', 'default=shared')).rejects.toThrow('must be assigned')
      await expect(r.run('workdir', 'a1', 'remove', 'logs', 'targets=shared')).rejects.toThrow('remove NAME] [default=ALIAS]')
    })
  })

  it('refuses the name of the agent’s own files', async () => {
    const r = runtime({ config })
    await expect(r.run('workdir', 'a1', 'add', 'docker-box', 'vfs', '/logs', '--yes')).rejects.toThrow('vfs is the name of the agent’s own files')
    expect(r.writes()).toEqual([])
  })

  it('asks before it also assigns the target', async () => {
    const r = runtime()
    await expect(r.run('workdir', 'a1', 'add', 'docker-box', 'logs', '/logs')).rejects.toThrow('--yes')
    expect(r.writes()).toEqual([])
    await r.run('workdir', 'a1', 'add', 'docker-box', 'logs', '/logs', '--yes')
    expect(r.state.config.compute?.allowed_targets).toEqual(expect.arrayContaining(['id-box', 'id-box#logs:/logs']))
  })

  it.each([
    [['add', 'nope', 'logs', '/logs']], [['add', 'docker-box', 'Logs', '/logs']], [['add', 'docker-box', 'host', '/logs']],
    [['add', 'docker-box', 'logs', 'logs']], [['add', 'docker-box', 'logs']], [['drop', 'logs']],
  ])('refuses %j', async (args) => {
    const r = runtime({ config })
    await expect(r.run('workdir', 'a1', ...args, '--yes')).rejects.toThrow()
    expect(r.writes()).toEqual([])
  })
})

describe('allowed_targets that is not a list of target IDs', () => {
  const odd = (compute: object = {}) => runtime({ config: { compute: { enabled: false, allowed_targets: 'host', ...compute } } as never })
  const note = expect.stringContaining('allowed_targets in the agent file is not a list of target IDs')

  it.each([['host'], ['an endpoint with a long name'], [{ a: 1 }], [5], [['shared', 5]]])('is shown as not usable: %j', async (allowed_targets) => {
    const r = odd({ allowed_targets })
    await expect(r.run('agent', 'a1')).resolves.toMatchObject({ compute: { allowed_targets }, note })
    await expect(r.run('workdir', 'a1')).resolves.toMatchObject({ workdirs: [], note })
    expect(r.writes()).toEqual([])
  })

  it.each([
    [['agent', 'a1', 'workspace=shared'], ['shared']],
    [['agent', 'a1', 'workspace=private'], ['isolated']],
    [['agent', 'a1', 'workspace=inherit'], undefined],
    [['agent', 'a1', 'targets=shared'], ['shared']],
    [['agent', 'a1', 'default=host', 'host=on'], ['host']],
    [['workdir', 'a1', 'add', 'docker-box', 'logs', '/logs'], ['id-box', 'id-box#logs:/logs']],
  ])('%j replaces it, after a confirmation', async (args, ids) => {
    const r = odd()
    await expect(r.run(...args)).rejects.toThrow('--yes')
    expect(r.writes()).toEqual([])
    await expect(r.run(...args, '--yes')).resolves.not.toHaveProperty('note')
    expect(r.state.config.compute?.allowed_targets).toEqual(ids)
  })

  it('host=off takes the host away and leaves the rest', async () => {
    const r = odd({ host_access: true })
    await expect(r.run('agent', 'a1', 'host=off')).resolves.toMatchObject({ note })
    expect(r.state.config.compute).toEqual({ enabled: false, allowed_targets: 'host', host_access: false })
  })

  it.each([[['host']], [['host', 5]]])('host=off takes the host away from an agent with no other target: %j', async (allowed_targets) => {
    const r = odd({ host_access: true, allowed_targets })
    await expect(r.run('agent', 'a1', 'host=off')).rejects.toThrow('from the host to no target (they would fail)')
    await r.run('agent', 'a1', 'host=off', '--yes')
    expect(r.state.config.compute).toMatchObject({ host_access: false, allowed_targets })
  })

  it('a new grant names commands and MCP servers', async () => {
    const r = odd({ host_access: false })
    await expect(r.run('agent', 'a1', 'targets=shared,host')).rejects.toThrow('This lets researcher run commands and MCP servers on the host.')
  })

  it('workspace=inherit names the host when it opens it', async () => {
    const r = odd({ host_access: true })
    await expect(r.run('agent', 'a1', 'workspace=inherit')).rejects.toThrow(/This lets researcher run commands on the host\.[\s\S]*--yes/)
    expect(r.writes()).toEqual([])
  })
})

describe('tools', () => {
  const tool = (name: string, extra: object = {}) => ({ name, enabled: false, visible: false, ...extra })

  it('asks before it enables a tool or drops its approval, not before it restricts', async () => {
    const r = runtime({ config: { tools: [tool('fs_read', { enabled: true }), tool('compute_exec', { restricted: true })] } as never })
    await expect(r.run('tools', 'researcher', 'compute_exec=approval')).rejects.toThrow(/compute_exec=approval[\s\S]*--yes/)
    await r.run('tools', 'researcher', 'compute_exec=approval', '--yes')
    await expect(r.run('tools', 'researcher', 'compute_exec=on')).rejects.toThrow('--yes')
    await r.run('tools', 'researcher', 'compute_exec=on', 'fs_transfer=on', '--yes')
    expect(r.state.config.tools).toEqual([
      tool('fs_read', { enabled: true }), { name: 'compute_exec', enabled: true, visible: true, restricted: undefined }, { name: 'fs_transfer', enabled: true, visible: true, restricted: undefined }])
    await r.run('tools', 'researcher', 'compute_exec=approval')
    await expect(r.run('tools', 'researcher', 'fs_transfer=off')).resolves.toMatchObject({ tools: { compute_exec: { state: 'approval' }, fs_transfer: { state: 'blocked' } } })
  })

  it('says that authorized code can still use a tool that is off, and blocks it on request', async () => {
    const r = runtime({ config: { tools: [tool('compute_exec', { enabled: true, visible: true, restricted: true })] } as never })
    await expect(r.run('tools', 'a1', 'compute_exec=off')).resolves.toMatchObject({ tools: { compute_exec: { state: 'off', effect: 'off for the agent; authorized code can still use it' } } })
    expect(r.state.config.tools).toEqual([tool('compute_exec', { visible: true, restricted: true })])
    await expect(r.run('tools', 'a1', 'compute_exec=blocked')).resolves.toMatchObject({ tools: { compute_exec: { state: 'blocked', effect: 'off for the agent and for authorized code' } } })
    expect(r.state.config.tools).toEqual([tool('compute_exec', { visible: true, restricted: undefined })])
  })

  it('reads a tool declared twice as the runtime does', async () => {
    const r = runtime({ config: { tools: [tool('compute_exec', { enabled: true }), tool('compute_exec', { restricted: true })] } as never })
    await expect(r.run('tools', 'a1')).resolves.toMatchObject({ tools: { compute_exec: { state: 'approval' } } })
  })

  it('reads without writing, and refuses other tools, other states and a locked tool', async () => {
    const r = runtime({ config: { tools: [tool('compute_exec', { locked: true })] } as never })
    await expect(r.run('tools', 'a1')).resolves.toMatchObject({ tools: { compute_exec: { state: 'blocked', locked: true }, fs_transfer: { state: 'blocked' } } })
    for (const change of ['fs_write=on', 'compute_exec=yes', 'compute_exec']) await expect(r.run('tools', 'a1', change, '--yes')).rejects.toThrow()
    await expect(r.run('tools', 'a1', 'compute_exec=on', '--yes')).rejects.toThrow('locked')
    expect(r.writes()).toEqual([])
  })
})

describe('status, desktop and who uses an environment', () => {
  it('prints the container service status', async () => {
    await expect(runtime().run('status')).resolves.toMatchObject({ status: 'running' })
    await expect(runtime().run('status', 'x')).rejects.toThrow('takes no name')
  })

  it('lists the agents and other runtimes on an environment', async () => {
    const r = runtime()
    expect(formatCompute(await r.run('list', 'adf-mcp'))).toContain('researcher, writer  also used by Studio pid 42')
    await expect(r.run('show', 'adf-mcp')).resolves.toMatchObject({ users: ['Studio pid 42'], assigned: [{ name: 'researcher' }, { name: 'writer' }] })
    await expect(r.run('agent', 'a1')).resolves.toMatchObject({ alsoUsedBy: { 'adf-mcp': ['writer'] } })
    await expect(runtime({ reply: { '/compute/users': new Error('404') } }).run('list', 'adf-mcp')).resolves.toHaveLength(1)
  })

  it('prints the desktop address once there is one', async () => {
    const agents = [agent('a1', 'researcher', { desktop: true }), agent('a2', 'writer')]
    const ready = runtime({ agents, reply: { '/compute/browser-info': { containerName: 'adf-x', hostPort: 6081, phase: 'ready' } } })
    await expect(ready.run('desktop', 'researcher')).resolves.toMatchObject({ url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:6081\/vnc\.html/), note: expect.stringContaining('The agent can change this page.') })
    await expect(ready.run('desktop', 'writer')).rejects.toThrow('no desktop')
    const starting = runtime({ agents, reply: { '/compute/browser-info': { containerName: 'adf-x', hostPort: null, phase: 'absent' } } })
    await expect(starting.run('desktop', 'a1')).resolves.toMatchObject({ url: null, phase: 'absent' })
  })
})

describe('names with terminal sequences', () => {
  const evil = 'bad\u001b[2J\u001b]0;x\u0007\u009b31m\u202ename\nRepeat with --yes'
  const lines = (text: string) => text.replaceAll('\n', '')
  const agents = [agent('a1', evil, { targets: ['id-box'] }), agent('a2', 'writer', { targets: ['id-box'] })]
  const targets = [endpoint('box', { name: evil, alias: 'docker-box' })]
  const config = { name: evil, compute: { enabled: false, allowed_targets: ['id-box', 'shared'], default_target: 'id-box' } }

  it.each([
    [['list']], [['agents']], [['targets']], [['show', 'docker-box']], [['agent', 'a1']], [['workdir', 'a1']], [['tools', 'a1']], [['edit', 'docker-box', 'cwd=/w']],
  ])('%j prints none', async (args) => {
    const result = await runtime({ agents, targets, config }).run(...args)
    for (const text of [formatCompute(result), computeJson(result), JSON.stringify(printableResult(result))]) expect(lines(text)).not.toMatch(UNSAFE_DISPLAY_CHARS)
    // --json keeps the stored text, escaped.
    expect(JSON.parse(computeJson(result))).toEqual(JSON.parse(JSON.stringify(result)))
  })

  it('lists an agent whose config cannot be read, with the reason', async () => {
    const problem = "This agent's config can't be read: it is nested more than 200 levels deep."
    const rows = [{ name: 'deep', filePath: '/agents/deep.adf', problem, state: 'unreadable' }]
    expect(formatCompute(rows)).toBe(`deep  ${problem}  /agents/deep.adf`)
  })

  it('a listed name cannot start a line of its own', async () => {
    const text = formatCompute(await runtime({ agents, targets }).run('agents'))
    expect(text.split('\n')).toHaveLength(2)
    expect(text).toContain('badname Repeat with --yes  a1')
  })

  it.each([
    [['edit', 'docker-box', 'cwd=/x']], [['agent', 'a1', 'targets=shared,isolated']], [['tools', 'a1', 'compute_exec=on']], [['desktop', 'a1']],
  ])('%j refuses with a clean text', async (args) => {
    const error = await runtime({ agents, targets, config }).run(...args).then(() => { throw new Error('not refused') }, (err: Error) => err)
    expect(error.message).toContain('badname Repeat')
    expect(lines(error.message)).not.toMatch(UNSAFE_DISPLAY_CHARS)
  })

  it('cleans the daemon’s own refusals and log text', async () => {
    const r = runtime({ reply: { '/agents/a1/compute/transfer': { success: false, error: 'No file "' + evil + '"' }, '/compute/containers/adf-mcp': { logs: 'a\tb\u001b[31m\nc' } } })
    await expect(r.run('cp', 'a1', 'vfs:a', 'host:a')).rejects.toThrow('No file "badname')
    expect(formatCompute(await r.run('show', 'adf-mcp', 'logs'))).toBe('a    b\nc')
  })
})

describe('the adf command', () => {
  const adf = async (fetch: () => Promise<Response>, ...args: string[]) => {
    let out = '', err = ''
    const code = await runCli(['--url', 'http://127.0.0.1:1', '--token', 't', ...args], { fetch: fetch as never, stdout: t => { out += t }, stderr: t => { err += t }, env: {} })
    return { code, out, err }
  }

  it('adf agents prints no terminal sequence from a name', async () => {
    const { out } = await adf(async () => new Response(JSON.stringify([{ id: 'a1', handle: 'h', name: 'x\u001b[2J\u009b31m\ny' }])), 'agents')
    expect(out).toMatch(/a1\s+h\s+x y\s+false/)
  })

  it.each([
    ['its own time limit', new DOMException('The operation timed out', 'TimeoutError')],
    ['Node’s limit', Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } })],
  ])('says a request ran out of time (%s), not that the daemon is unreachable', async (_name, error) => {
    const { code, err } = await adf(async () => { throw error }, 'compute', 'status')
    expect(code).toBe(1)
    expect(err).toContain('did not finish this in time')
    expect((await adf(async () => { throw new TypeError('fetch failed') }, 'compute', 'status')).err).toContain('Cannot reach the ADF daemon')
  })
})

it('help covers every command', () => {
  for (const command of COMPUTE_COMMANDS.filter(c => c !== 'help')) expect(COMPUTE_HELP, command).toMatch(new RegExp('\\b' + command + '\\b'))
})
