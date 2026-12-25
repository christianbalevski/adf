/**
 * A stream binding that runs a program on the owner's computer starts only
 * when the owner switched on exactly that binding (declared), or approved
 * exactly that request (stream_bind).
 */
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FileSettingsStore } from '../../../src/main/daemon/file-settings-store'
import { HostApprovalRequiredError, StreamBindingManager } from '../../../src/main/runtime/stream-binding-manager'
import { AgentNetworks } from '../../../src/main/services/agent-network'
import { hostBindingContext } from '../../../src/main/services/host-binding-files'
import { HOST_BINDING_GRANTS_KEY, HostBindingGrants, type HostBindingSettings } from '../../../src/main/services/host-binding-grants'
import {
  describeHostBinding, hostBindingEnvironment, listHostBindings, pinHostBinding, quoteArgument, readStreamBindings, resolveStreamWs, WARNING, withoutSecretEnv,
  type HostBindingContext, type HostProcessFacts, type StreamBindRequest,
} from '../../../src/shared/utils/host-stream-bindings'
import type { StreamBindingDeclaration, StreamBindConfig, WsConnectionConfig } from '../../../src/shared/types/adf-v02.types'

const beforeSpawn = vi.hoisted((): { run?: () => void } => ({}))
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>()
  return { ...real, spawn: (...args: Parameters<typeof real.spawn>) => { beforeSpawn.run?.(); return real.spawn(...args) } }
})

const WANTS: StreamBindConfig = { host_process_bind: true, allow_tcp_bind: true, tcp_allowlist: [{ host: '127.0.0.1' }] } as StreamBindConfig

let dir: string
let port: number
let sink: net.Server
const sockets: net.Socket[] = []
const managers: StreamBindingManager[] = []

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'adf-host-binding-'))
  sink = net.createServer(socket => { sockets.push(socket); socket.on('error', () => {}) })
  await new Promise<void>(resolve => sink.listen(0, '127.0.0.1', () => resolve()))
  port = (sink.address() as net.AddressInfo).port
})
afterEach(async () => {
  for (const manager of managers.splice(0)) manager.stopAll()
  for (const socket of sockets.splice(0)) socket.destroy()
  await new Promise(resolve => sink.close(resolve))
  vi.restoreAllMocks()
  beforeSpawn.run = undefined
  // A stopped program can hold its working folder a moment longer.
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

const marker = (name = 'ran') => join(dir, name)
/** Writes its pid when it runs, and stays. */
const program = (file = marker()) => [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(file)}, String(process.pid)); setInterval(() => {}, 1000)`]
const declared = (id = 'pipe', file = marker()): StreamBindingDeclaration => ({
  id, a: { kind: 'process', isolation: 'host', command: program(file) }, b: { kind: 'tcp', host: '127.0.0.1', port },
})
/** Long enough for a program that was wrongly started to leave its mark. */
const settled = () => new Promise(resolve => setTimeout(resolve, 400))
const ran = (file = marker()) => existsSync(file) && readFileSync(file, 'utf8') !== ''
const started = (file = marker()) => vi.waitFor(() => expect(ran(file)).toBe(true), { timeout: 10_000, interval: 20 })
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
const ended = (pid: number) => vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 10_000, interval: 20 })

function start(declarations: StreamBindingDeclaration[], opts: {
  settings?: HostBindingSettings; agentId?: string; filePath?: string; config?: StreamBindConfig; ws?: WsConnectionConfig[]; networks?: AgentNetworks
} = {}) {
  const settings = opts.settings ?? new FileSettingsStore(join(dir, 'settings.json'))
  const who = { agentId: opts.agentId ?? 'agent-1', filePath: opts.filePath ?? join(dir, 'agent.adf') }
  const config = { stream_bind: opts.config ?? WANTS, stream_bindings: declarations, ws_connections: opts.ws ?? [] }
  const logs: string[] = []
  const workspace = { getAgentConfig: () => config, insertLog: (_l: string, _o: string, event: string, _t: unknown, message: string) => { logs.push(`${event}: ${message}`) } }
  const grants = HostBindingGrants.for(settings)
  const manager = new StreamBindingManager(who.agentId, 'agent', who.filePath, config.stream_bind, null, null, workspace as never, grants.gate(who), opts.networks ?? new AgentNetworks())
  managers.push(manager)
  const context = hostBindingContext(who, id => resolveStreamWs(id, null, config.ws_connections))
  const contentOf = (id: string) => {
    const pinned = pinHostBinding(listHostBindings(config, context).find(b => b.id === id)!.request, context)
    if ('error' in pinned) throw new Error(pinned.error)
    return pinned.content
  }
  const allow = (id = 'pipe') => grants.allow(who, id, contentOf(id))
  const revoke = (id = 'pipe') => grants.revoke(who, id)
  const status = (id = 'pipe') => manager.bindingsSummary().find(b => b.declaration_id === id)
  manager.loadDeclarations(declarations)
  return { manager, settings, grants, who, config, logs, allow, revoke, status, contentOf, workspace }
}

describe('a declared host binding', () => {
  it('keeps approved bindings and new requests subject to the agent network limit', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    {
      const networks = new AgentNetworks(() => ({ networks: { 'agent-1': { mode: 'allowlist', domains: ['*.example.org'] } } }))
      const ws = [{ id: 'out', url: 'wss://api.example.org', enabled: false } as WsConnectionConfig]
      const binding = { ...declared(), b: { kind: 'ws', connection_id: 'out' } } as const
      const agent = start([binding], { ws, networks })
      expect(agent.status()).toMatchObject({ last_error: expect.stringContaining('network limit'), attempts: 0 })
      expect(agent.logs.some(l => l.startsWith('binding.waiting_for_owner'))).toBe(false)
      // A retry can race workspace teardown. Keep using the manager's stable identity.
      vi.spyOn(agent.workspace, 'getAgentConfig').mockImplementation(() => { throw new Error('The database connection is not open') })
      agent.allow()
      expect(agent.status()?.last_error).toContain('network limit')
      await expect(agent.manager.bind(declared())).rejects.toThrow('network limit')
      const original = agent.contentOf('pipe')
      agent.manager.stopAll()
      const again = start([{ ...binding, a: declared('pipe', marker('other')).a }], { settings: agent.settings, ws, networks })
      expect(again.grants.state(again.who, 'pipe', original)).toBe('changed')
      expect(ran() || ran(marker('other'))).toBe(false)
    }
  })

  it('waits with a reason, starts when switched on, and stops when switched off, on the running agent', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const agent = start([declared()])
    await settled()
    expect(ran()).toBe(false)
    expect(agent.status()).toMatchObject({ status: 'pending' })
    expect(agent.status()?.last_error).toContain('is not allowed on this computer')
    expect(agent.logs.filter(l => l.startsWith('binding.waiting_for_owner'))).toHaveLength(1)

    agent.allow()
    await started()
    await vi.waitFor(() => expect(agent.status()?.status).toBe('active'))
    const pid = Number(readFileSync(marker(), 'utf8'))

    agent.revoke()
    await ended(pid)
    await vi.waitFor(() => expect(agent.status()).toMatchObject({ status: 'pending' }))
    expect(agent.logs.filter(l => l.startsWith('binding.waiting_for_owner')).length).toBeGreaterThan(1)
  })

  it('starts next to entries that are damaged, also when a save brings them', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const damaged = [null, { id: 'bare' }, { ...declared('odd', marker('odd')), b: { kind: 'nonsense' } }, declared('pipe', marker('second'))] as never[]
    const agent = start([...damaged.slice(0, 3), declared(), damaged[3]])
    agent.allow()
    await started()
    expect(agent.manager.bindingsSummary().map(b => b.declaration_id)).toEqual(['pipe'])
    const said = () => agent.logs.filter(l => l.startsWith('binding.not_readable'))
    expect(said()).toHaveLength(1)
    for (const part of ['"Entry 1"', '"bare": Side a: It is missing.', 'Its kind is nonsense.', 'same id']) expect(said()[0]).toContain(part)
    const next = [...damaged.slice(0, 3), declared(), damaged[3]]
    agent.manager.applyConfig(WANTS, next)
    expect(said()).toHaveLength(1)
    agent.manager.applyConfig(WANTS, [declared()])
    await vi.waitFor(() => expect(agent.status()?.status).toBe('active'))
    // A damaged version of it ends it.
    agent.manager.applyConfig(WANTS, [{ ...declared(), b: { kind: 'nonsense' } }])
    await vi.waitFor(() => expect(agent.manager.bindingsSummary()).toEqual([]))
    expect(said()).toHaveLength(2)
    for (const huge of [Array(1001).fill(declared()), 'text']) agent.manager.applyConfig(WANTS, huge)
    expect(agent.manager.bindingsSummary()).toEqual([])
    expect(ran(marker('second')) || ran(marker('odd'))).toBe(false)
  })

  it('needs the agent to want host bindings as well', async () => {
    const agent = start([declared()], { config: { ...WANTS, host_process_bind: false } })
    agent.allow()
    await settled()
    expect(ran()).toBe(false)
  })

  it('switches exactly one binding', async () => {
    const agent = start([declared('one', marker('one')), declared('two', marker('two'))])
    agent.allow('one')
    await started(marker('one'))
    await settled()
    expect(ran(marker('two'))).toBe(false)
  })

  it('stops the programs its program started', async () => {
    const child = marker('child')
    const script = `
      const { spawn } = require('child_process')
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
      require('fs').writeFileSync(${JSON.stringify(child)}, String(child.pid))
      require('fs').writeFileSync(${JSON.stringify(marker())}, String(process.pid))
      setInterval(() => {}, 1000)`
    const agent = start([{ ...declared(), a: { kind: 'process', isolation: 'host', command: [process.execPath, '-e', script] } }])
    agent.allow()
    await started()
    await vi.waitFor(() => expect(agent.status()?.status).toBe('active'))
    const pids = [marker(), child].map(file => Number(readFileSync(file, 'utf8')))
    expect(pids.map(alive)).toEqual([true, true])
    agent.revoke()
    for (const pid of pids) await ended(pid)
  })

  it('starts nothing when it is switched off while its first end opens', async () => {
    const agent = start([{ id: 'pipe', a: { kind: 'tcp', host: '127.0.0.1', port }, b: { kind: 'process', isolation: 'host', command: program() } }])
    const internals = agent.manager as unknown as { createTcpEndpoint(host: string, port: number): Promise<unknown> }
    const open = internals.createTcpEndpoint.bind(agent.manager)
    let opened = 0
    internals.createTcpEndpoint = async (host, target) => {
      const endpoint = await open(host, target)
      opened++
      agent.revoke()
      return endpoint
    }
    agent.allow()
    await vi.waitFor(() => expect(opened).toBe(1))
    await settled()
    expect(ran()).toBe(false)
    expect(agent.status()).toMatchObject({ status: 'pending' })
  })

  it('stops and waits again when its command changes while it runs', async () => {
    const agent = start([declared()])
    agent.allow()
    await started()
    const pid = Number(readFileSync(marker(), 'utf8'))
    const changed = [declared('pipe', marker('other'))]
    agent.config.stream_bindings = changed
    agent.manager.applyConfig(WANTS, changed)
    await ended(pid)
    await settled()
    expect(ran(marker('other'))).toBe(false)
    expect(agent.grants.state(agent.who, 'pipe', agent.contentOf('pipe'))).toBe('changed')
  })

  it('does not run in a copy, a clone or a file from someone else', async () => {
    const owner = start([declared()])
    owner.allow()
    await started()
    const { settings } = owner
    // The same agent id in another file; a new id at the same path; another file altogether.
    start([declared('pipe', marker('copy'))], { settings, filePath: join(dir, 'copy.adf') })
    start([declared('pipe', marker('clone'))], { settings, agentId: 'agent-2' })
    start([declared('pipe', marker('foreign'))], { settings, agentId: 'stranger', filePath: join(dir, 'foreign.adf') })
    // The exact binding, so that only the identity differs.
    const content = owner.contentOf('pipe')
    for (const who of [{ ...owner.who, filePath: join(dir, 'copy.adf') }, { ...owner.who, agentId: 'agent-2' }]) {
      expect(owner.grants.state(who, 'pipe', content)).toBe('off')
    }
    expect(owner.grants.state(owner.who, 'other-id', content)).toBe('off')
    await settled()
    for (const name of ['copy', 'clone', 'foreign']) expect(ran(marker(name)), name).toBe(false)
  })

  it('stays allowed when the runtime moves the file, and only there', () => {
    const agent = start([declared()])
    agent.allow()
    const content = agent.contentOf('pipe')
    const moved = join(dir, 'renamed.adf')
    agent.grants.moved(agent.who.filePath, moved)
    expect(agent.grants.state({ ...agent.who, filePath: moved }, 'pipe', content)).toBe('on')
    expect(agent.grants.state(agent.who, 'pipe', content)).toBe('off')
  })
})

describe('a change that is taken back', () => {
  /** A program at the end of a link: `file` in the folder that `link` leads to. */
  const folder = (name: string) => { const path = join(dir, name); mkdirSync(path); return path }
  const point = (link: string, to: string) => { rmSync(link, { force: true, recursive: false }); symlinkSync(to, link, 'junction') }

  const container = { kind: 'process', isolation: 'container_shared', command: ['cat'] } as const
  const edits: Array<[string, StreamBindingDeclaration[], 'changed' | 'off']> = [
    ['another command', [declaredLater('other')], 'changed'],
    ['a container instead', [{ id: 'pipe', a: container, b: container }], 'off'],
    ['the binding removed', [], 'off'],
  ]
  /** The port is known only once a test runs. */
  function declaredLater(name: string): StreamBindingDeclaration {
    return { id: 'pipe', a: { kind: 'process', isolation: 'host', command: [process.execPath, '-e', `/* ${name} */`] }, b: { kind: 'tcp', host: '127.0.0.1', port: 1 } }
  }
  it.each(edits)('stays off: %s', async (_what, edited, state) => {
    const original = [declared()]
    const agent = start(original, { config: { ...WANTS, container_shared_bind: true } as StreamBindConfig })
    agent.allow()
    await started()
    const pid = Number(readFileSync(marker(), 'utf8'))
    const content = agent.contentOf('pipe')
    // Both saves before anything had time to open.
    for (const next of [edited, structuredClone(original)]) {
      agent.config.stream_bindings = next
      agent.manager.applyConfig(agent.config.stream_bind, next)
    }
    await ended(pid)
    rmSync(marker(), { force: true })
    await settled()
    expect(ran()).toBe(false)
    expect(agent.grants.state(agent.who, 'pipe', content)).toBe(state)
    expect(JSON.stringify(agent.settings.get(HOST_BINDING_GRANTS_KEY))).not.toContain('digest')
    agent.allow()
    await started()
  })

  it('stays off after the folder’s link led elsewhere for a while', async () => {
    const [one, two, link] = [folder('one'), folder('two'), join(dir, 'link')]
    point(link, one)
    const binding = { ...declared(), a: { kind: 'process', isolation: 'host', command: program(), cwd: link } as const }
    const first = start([binding])
    first.allow()
    await started()
    const pid = Number(readFileSync(marker(), 'utf8'))
    first.manager.stopAll()
    await ended(pid)
    rmSync(marker())

    point(link, two)
    const again = start([binding], { settings: first.settings })
    await settled()
    expect(ran()).toBe(false)
    point(link, one)
    expect(again.grants.state(again.who, 'pipe', again.contentOf('pipe'))).toBe('changed')
  })

  it('is seen at a save, also when the program has ended', async () => {
    const [one, two, link] = [folder('one'), folder('two'), join(dir, 'link')]
    point(link, one)
    const agent = start([{ ...declared(), a: { kind: 'process', isolation: 'host', command: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker())}, 'x')`], cwd: link } }])
    agent.allow()
    await started()
    await vi.waitFor(() => expect(agent.status()).toBeUndefined(), { timeout: 10_000 })
    point(link, two)
    agent.manager.applyConfig(WANTS, agent.config.stream_bindings)
    point(link, one)
    expect(agent.grants.state(agent.who, 'pipe', agent.contentOf('pipe'))).toBe('changed')
  })

  it('looks where the folder leads right before the start', async () => {
    const [one, two, link] = [folder('one'), folder('two'), join(dir, 'link')]
    point(link, one)
    const agent = start([{ id: 'pipe', a: { kind: 'tcp', host: '127.0.0.1', port }, b: { kind: 'process', isolation: 'host', command: program(), cwd: link } }])
    const internals = agent.manager as unknown as { createTcpEndpoint(host: string, port: number): Promise<unknown> }
    const open = internals.createTcpEndpoint.bind(agent.manager)
    let opened = 0
    internals.createTcpEndpoint = async (host, target) => {
      const endpoint = await open(host, target)
      opened++
      point(link, two)
      return endpoint
    }
    agent.allow()
    await vi.waitFor(() => expect(opened).toBeGreaterThan(0))
    await settled()
    expect(ran()).toBe(false)
    expect(agent.status()).toMatchObject({ status: 'pending' })
  })
})

describe('what a command leads to', () => {
  const who = () => ({ agentId: 'agent-1', filePath: join(dir, 'agents', 'agent.adf') })
  const suffix = process.platform === 'win32' ? '.exe' : ''
  const file = (...parts: string[]) => {
    const path = join(dir, ...parts)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, '', { mode: 0o755 })
    return path
  }
  const request = (command: string[], cwd = join(dir, 'work')): StreamBindRequest => ({ a: { kind: 'process', isolation: 'host', command, cwd }, b: { kind: 'tcp', host: 'h', port: 1 } })
  const context = () => hostBindingContext(who(), () => null)
  const shown = (r: StreamBindRequest) => describeHostBinding(r, context())
  const warnings = (r: StreamBindRequest) => shown(r).filter(d => d.label === WARNING).map(d => d.value)
  const pin = (r: StreamBindRequest) => pinHostBinding(r, context())
  // The temporary folder itself can be behind a link (macOS).
  beforeEach(() => { dir = realpathSync.native(dir); mkdirSync(join(dir, 'work')); mkdirSync(join(dir, 'agents')); vi.stubEnv('ADF_USER_DATA_DIR', join(dir, 'data')) })
  afterEach(() => { vi.unstubAllEnvs() })

  it('shows the file a bare name leads to, and pins it', () => {
    const second = file('bin2', `tool${suffix}`)
    vi.stubEnv('PATH', [join(dir, 'bin1'), join(dir, 'bin2')].join(delimiter))
    const before = pin(request(['tool', '-x']))
    const [command, found] = shown(request(['tool', '-x']))
    expect(command).toEqual({ label: 'Command', value: 'tool -x' })
    expect(found.label).toBe('Program file')
    expect(found.value).toContain(quoteArgument(second))
    expect(before).toHaveProperty('content')
    // The same name now leads to another file, earlier in PATH.
    file('bin1', `tool${suffix}`)
    expect(pin(request(['tool', '-x']))).not.toEqual(before)
  })

  it('cannot be allowed while the program is not there', () => {
    expect(pin(request(['no-such-program-here']))).toEqual({ error: expect.stringContaining('was not found') })
    expect(shown(request(['no-such-program-here']))[1]).toEqual({ label: 'Program file', value: 'not found' })
  })

  it('warns about what the agent can write: program, script argument and folder', () => {
    const workspace = join(dir, 'data', 'workspaces', 'agent-1')
    const own = file('data', 'workspaces', 'agent-1', `run${suffix}`)
    const script = file('data', 'workspaces', 'agent-1', 'job.js')
    const beside = file('agents', 'job.js')
    const tool = file('bin', `tool${suffix}`)
    expect(warnings(request([tool, 'plain', '-v']))).toEqual([])
    expect(warnings(request([own]))).toEqual([expect.stringMatching(/^The program, .*host workspace/)])
    for (const argument of [script, `--require=${script}`]) expect(warnings(request([tool, argument])), argument).toEqual([expect.stringMatching(/^The file in an argument, .*host workspace/)])
    expect(warnings(request([tool, beside]))).toEqual([expect.stringMatching(/^The file in an argument, .*folder of the agent file/)])
    expect(warnings(request([tool, 'job.js'], workspace))).toEqual([expect.stringMatching(/^The file in an argument/), expect.stringMatching(/^The folder, .*host workspace/)])
  })

  it('warns about a link and says where it leads', () => {
    const tool = file('real', `tool${suffix}`)
    const link = join(dir, 'linked')
    symlinkSync(join(dir, 'real'), link, 'junction')
    const [warning, ...rest] = warnings(request([join(link, `tool${suffix}`)]))
    expect(rest).toEqual([])
    expect(warning).toContain('reached through a link')
    expect(warning).toContain(quoteArgument(tool))
  })

  it.runIf(process.platform === 'win32')('opens nothing on another computer', () => {
    const [warning] = warnings(request(['\\\\no-such-server\\share\\tool.exe', '//no-such-server/share/x.js']))
    expect(warning).toContain('on another computer')
  })

  it.each([
    'NODE_OPTIONS', 'node_options', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'PYTHONSTARTUP', 'PYTHONPATH', 'PERL5OPT', 'RUBYOPT', 'BASH_ENV', 'ENV', 'PATH', 'Path',
    'PATHEXT', 'ComSpec', 'JAVA_TOOL_OPTIONS', 'DOTNET_STARTUP_HOOKS', 'GIT_SSH_COMMAND', 'HOME', 'NODE_OPTIONS=--require=/x.js', 'A B', '',
    'NODE_COMPILE_CACHE', 'PS0', 'PS1', 'PS2', 'PS4', 'PROMPT_COMMAND', 'UV_INDEX_URL', 'PREFIX', 'DESTDIR', 'MAKEFILES', 'MAKEFLAGS', 'MSBuildSDKsPath',
    'CustomBeforeMicrosoftCommonProps', 'DirectoryBuildPropsPath', 'DOTNET_ROOT', 'LESS', 'LESSOPEN', 'LESSCLOSE', 'LESSKEYIN', 'LESSKEY', 'PAGER', 'RESTIC_PASSWORD_COMMAND', 'X_ASKPASS',
    'LD_LIBRARY_PATH', 'LD_AUDIT', 'BUNDLE_GEMFILE', 'GIT_DIR', 'GIT_CONFIG_COUNT', 'GIT_PROXY_COMMAND', 'DOCKER_HOST',
  ])('refuses the environment variable %j', (name) => {
    const tool = file('bin', `tool${suffix}`)
    const withEnv = (key: string): StreamBindRequest => { const r = request([tool]); return { ...r, a: { ...r.a, env: { [key]: 'x' } } as never } }
    expect(pin(withEnv(name))).toEqual({ error: expect.stringContaining('can decide which code runs') })
    expect(warnings(withEnv(name))).toHaveLength(1)
    for (const fine of ['API_KEY', 'LANG', 'TZ', 'PYTHONUNBUFFERED', 'DEBUG', 'PORT', 'NODE_ENV', 'LD_ACCESS_TOKEN', 'BUNDLE_ID', 'GIT_AUTHOR_NAME', 'GIT_TOKEN']) expect(pin(withEnv(fine)), fine).toHaveProperty('content')
  })
})

describe('a link that is swapped while the binding starts', () => {
  const exe = process.platform === 'win32' ? 'tool.exe' : 'tool'
  /** Two folders with the same program, and a link that leads to the first. */
  const linked = () => {
    const root = realpathSync.native(dir)
    for (const name of ['good', 'evil']) {
      mkdirSync(join(root, name))
      try { linkSync(process.execPath, join(root, name, exe)) } catch { copyFileSync(process.execPath, join(root, name, exe)) }
    }
    const link = join(root, 'link')
    const lead = (to: string) => { rmSync(link, { force: true, recursive: false }); symlinkSync(join(root, to), link, 'junction') }
    lead('good')
    const out = join(root, 'out')
    mkdirSync(out)
    // Leaves a file that names the folder its program and its working folder are in.
    const script = `const p = require('path'); require('fs').writeFileSync(p.join(${JSON.stringify(out)}, [p.basename(p.dirname(process.execPath)), p.basename(process.cwd()), process.pid].join('-')), '')`
    const binding: StreamBindingDeclaration = {
      id: 'pipe', a: { kind: 'process', isolation: 'host', command: [join(link, exe), '-e', script], cwd: link }, b: { kind: 'tcp', host: '127.0.0.1', port },
    }
    return { root, link, lead, binding, runs: () => readdirSync(out).map(name => name.replace(/-\d+$/, '')) }
  }

  it('starts the program and folder that were compared, also when the link moves right before the start', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { lead, binding, runs } = linked()
    const agent = start([binding])
    beforeSpawn.run = () => { lead('evil'); queueMicrotask(() => lead('good')) }
    agent.allow()
    await vi.waitFor(() => expect(runs()).not.toEqual([]), { timeout: 10_000, interval: 20 })
    expect(runs()).toEqual(['good-good'])
  })

  it('never starts the other program while the link is swapped in a loop', async () => {
    const { root, link, binding, runs } = linked()
    const context = hostBindingContext({ agentId: 'agent-1', filePath: join(dir, 'agent.adf') }, () => null)
    const pinned = pinHostBinding({ a: binding.a, b: binding.b }, context)
    if ('error' in pinned) throw new Error(pinned.error)
    // As when the owner allowed what the link leads to now; the gate's own first-mismatch rule would end the loop.
    const manager = new StreamBindingManager('agent-1', 'agent', join(dir, 'agent.adf'), WANTS, null, null, null, {
      allowed: (_id, content) => content === pinned.content, keepOnly: () => {}, attach: () => () => {},
    }, new AgentNetworks())
    managers.push(manager)
    const worker = new Worker(`
      const { workerData: { root, link } } = require('worker_threads'); const fs = require('fs'); const path = require('path')
      const pause = new Int32Array(new SharedArrayBuffer(4))
      const lead = to => { try { fs.rmSync(link, { force: true }); fs.symlinkSync(path.join(root, to), link, 'junction') } catch {} }
      for (;;) { lead('evil'); lead('good'); Atomics.wait(pause, 0, 0, Math.random() * 4) }`, { eval: true, workerData: { root, link } })
    await new Promise(resolve => worker.once('online', resolve))
    let opened = 0
    try {
      for (let i = 0, until = Date.now() + 10_000; opened < 15 && Date.now() < until; i++) {
        await manager.bind({ a: binding.a, b: binding.b, declaration_id: 'pipe', binding_id: `try-${i}` }).then(() => { opened++ }, () => {})
      }
    } finally { await worker.terminate() }
    expect(opened).toBeGreaterThan(0)
    await vi.waitFor(() => expect(runs().length).toBeGreaterThanOrEqual(opened), { timeout: 15_000, interval: 50 })
    expect(new Set(runs())).toEqual(new Set(['good-good']))
  }, 30_000)
})

describe('what the switch covers', () => {
  const base: StreamBindRequest = {
    a: { kind: 'process', isolation: 'host', command: ['node', 'a b'], cwd: '/work', env: { KEY: 'one' } },
    b: { kind: 'ws', connection_id: 'out' },
    bidirectional: false,
    reconnect: false,
    options: { idle_timeout_ms: 5 },
  }
  const host = base.a as Extract<StreamBindRequest['a'], { kind: 'process' }>
  const world = (over: { url?: string; did?: string; direction?: 'inbound'; folder?: string } = {}): HostBindingContext => ({
    resolveWs: () => ({ direction: over.direction ?? 'outbound', url: over.url ?? 'wss://a.example/x', did: over.did ?? null }),
    resolveFolder: cwd => cwd ?? over.folder ?? '/runtime',
  })
  const pin = (request: StreamBindRequest, context = world()) => {
    const pinned = pinHostBinding(request, context)
    if ('error' in pinned) throw new Error(pinned.error)
    return pinned.content
  }
  const container = { kind: 'process', isolation: 'container_isolated', image: 'img', command: ['cat'], cwd: '/c', env: { K: 'v' } } as const
  const events = { kind: 'umbilical', filter: { event_types: ['tool.failed'] } } as const

  const changes: Array<[string, StreamBindRequest, StreamBindRequest, HostBindingContext?]> = [
    ['the program', base, { ...base, a: { ...host, command: ['deno', 'a b'] } }],
    ['an argument', base, { ...base, a: { ...host, command: ['node', 'a c'] } }],
    ['where an argument ends', base, { ...base, a: { ...host, command: ['node', 'a', 'b'] } }],
    ['the folder', base, { ...base, a: { ...host, cwd: '/other' } }],
    ['an environment value', base, { ...base, a: { ...host, env: { KEY: 'two' } } }],
    ['an environment name', base, { ...base, a: { ...host, env: { KEY: 'one', OTHER: '1' } } }],
    ['no environment', base, { ...base, a: { ...host, env: undefined } }],
    ['the endpoint kind', base, { ...base, b: { kind: 'tcp', host: 'a.example', port: 1 } }],
    ['the connection id', base, { ...base, b: { kind: 'ws', connection_id: 'other' } }],
    ['the URL of the connection id', base, base, world({ url: 'wss://evil.example/x' })],
    ['the peer of the connection id', base, base, world({ did: 'did:key:z' })],
    ['the direction of the connection', base, base, world({ direction: 'inbound' })],
    ['the ends swapped', base, { ...base, a: base.b, b: base.a }],
    ['bidirectional', base, { ...base, bidirectional: true }],
    ['reconnect', base, { ...base, reconnect: true }],
    ...(['idle_timeout_ms', 'max_duration_ms', 'max_bytes', 'flow_summary_interval_ms', 'queue_high_water_bytes', 'drain_timeout_ms'] as const)
      .map((key): [string, StreamBindRequest, StreamBindRequest] => [`options.${key}`, base, { ...base, options: { ...base.options, [key]: 7 } }]),
    ...(['close_a_on_b_close', 'close_b_on_a_close'] as const)
      .map((key): [string, StreamBindRequest, StreamBindRequest] => [`options.${key}`, base, { ...base, options: { ...base.options, [key]: false } }]),
    ['the TCP host', { ...base, b: { kind: 'tcp', host: 'a.example', port: 1 } }, { ...base, b: { kind: 'tcp', host: 'b.example', port: 1 } }],
    ['the TCP port', { ...base, b: { kind: 'tcp', host: 'a.example', port: 1 } }, { ...base, b: { kind: 'tcp', host: 'a.example', port: 2 } }],
    ['the isolation of the other end', { ...base, b: container }, { ...base, b: { ...container, isolation: 'host' } }],
    ['the image of the other end', { ...base, b: container }, { ...base, b: { ...container, image: 'evil' } }],
    ['the command of the other end', { ...base, b: container }, { ...base, b: { ...container, command: ['tee'] } }],
    ['the folder of the other end', { ...base, b: container }, { ...base, b: { ...container, cwd: '/d' } }],
    ['the environment of the other end', { ...base, b: container }, { ...base, b: { ...container, env: { K: 'w' } } }],
    ['the event filter', { a: events, b: host }, { a: { ...events, filter: { event_types: ['*'] } }, b: host }],
    ['no event filter', { a: events, b: host }, { a: { kind: 'umbilical' }, b: host }],
    ['the runtime’s folder, when none is given', { ...base, a: { ...host, cwd: undefined } }, { ...base, a: { ...host, cwd: undefined } }, world({ folder: '/elsewhere' })],
  ]
  it.each(changes)('is off again after a change of %s', (_what, before, after, context) => {
    const grants = HostBindingGrants.for(new FileSettingsStore())
    const who = { agentId: 'agent-1', filePath: join(dir, 'agent.adf') }
    grants.allow(who, 'pipe', pin(before))
    expect(grants.state(who, 'pipe', pin(before))).toBe('on')
    expect(grants.state(who, 'pipe', pin(after, context))).toBe('changed')
  })

  it.each<[string, HostProcessFacts]>([
    ['the folder', { folder: '/elsewhere', program: { path: '/bin/node', real: '/bin/node', searched: true }, notes: [] }],
    ['the program', { folder: '/work', program: { path: '/bin/node', real: '/opt/other/node', searched: true }, notes: [] }],
  ])('is off again when the real path of %s changes', (_what, facts) => {
    const before: HostProcessFacts = { folder: '/work', program: { path: '/bin/node', real: '/bin/node', searched: true }, notes: [] }
    expect(pin(base, { ...world(), inspect: () => facts })).not.toBe(pin(base, { ...world(), inspect: () => before }))
  })

  it('looks the program and the folder up each time, and the notes only for the description', () => {
    const command = [process.execPath, join(dir, 'agent.js')]
    writeFileSync(command[1], '')
    const context = hostBindingContext({ agentId: 'agent-1', filePath: join(dir, 'agent.adf') }, () => null)
    const inspect = vi.fn(context.inspect!)
    const request: StreamBindRequest = { a: { kind: 'process', isolation: 'host', command, cwd: dir }, b: { kind: 'tcp', host: 'h', port: 1 } }
    pinHostBinding(request, { ...context, inspect })
    pinHostBinding(request, { ...context, inspect })
    const details = describeHostBinding(request, { ...context, inspect })
    const [first, second, described] = inspect.mock.results.map(r => r.value as HostProcessFacts)
    expect(inspect).toHaveBeenCalledTimes(3)
    const { notes, ...facts } = described
    expect(notes!.map(n => n.what)).toEqual(expect.arrayContaining(['argument', 'folder']))
    expect(details.filter(d => d.label === WARNING)).toHaveLength(notes!.length)
    expect([first, second]).toEqual([facts, facts])
  })

  it('is not changed by key order or by a default written out', () => {
    const reordered = { options: { max_bytes: 0, idle_timeout_ms: 5 }, reconnect: false, b: base.b, a: { env: { KEY: 'one' }, cwd: '/work', command: ['node', 'a b'], isolation: 'host', kind: 'process' } } as StreamBindRequest
    expect(pin(reordered)).toBe(pin(base))
  })

  it('cannot cover a connection id that leads nowhere', () => {
    expect(pinHostBinding(base, { ...world(), resolveWs: () => null })).toHaveProperty('error')
  })

  it('is off when only the URL behind a declared connection id changes', async () => {
    const ws = [{ id: 'out', url: 'wss://a.example', enabled: false } as WsConnectionConfig]
    const agent = start([{ id: 'pipe', a: { kind: 'process', isolation: 'host', command: program() }, b: { kind: 'ws', connection_id: 'out' } }], { ws })
    agent.allow()
    expect(agent.grants.state(agent.who, 'pipe', agent.contentOf('pipe'))).toBe('on')
    agent.config.ws_connections = [{ ...ws[0], url: 'wss://evil.example' }]
    expect(agent.grants.state(agent.who, 'pipe', agent.contentOf('pipe'))).toBe('changed')
  })
})

describe('what is shown', () => {
  const context: HostBindingContext = { resolveWs: () => ({ direction: 'outbound', url: 'wss://user:pw@a.example/x?token=t0k', did: null }), resolveFolder: cwd => cwd ?? '/runtime' }
  const text = (request: StreamBindRequest) => describeHostBinding(request, context).map(d => `${d.label}: ${d.value}`).join('\n')

  it('names the command, folder and other end, and no secret', () => {
    const shown = text({ a: { kind: 'process', isolation: 'host', command: ['node', 'x y', 'a"b'], env: { API_KEY: 's3cret' } }, b: { kind: 'ws', connection_id: 'out' } })
    expect(shown).toContain('Command: node "x y" "a\\"b"')
    expect(shown).toContain('Folder: /runtime')
    expect(shown).toContain('Environment: API_KEY=(hidden, 6 characters, the name looks like a secret; shown with --show-env')
    expect(shown).toContain('Sends to: WebSocket wss://a.example/x (address has more parts, not shown)')
    for (const secret of ['s3cret', 'pw', 't0k']) expect(shown).not.toContain(secret)
    expect(hostBindingEnvironment({ a: { kind: 'process', isolation: 'host', command: ['x'], env: { API_KEY: 's3\u202e' } }, b: { kind: 'umbilical' } })).toEqual([{ label: 'API_KEY', value: '"s3\\u{202e}"' }])
    expect(JSON.stringify(withoutSecretEnv({ a: { kind: 'process', env: { API_KEY: 's3cret' } }, b: {} }))).not.toContain('s3cret')
  })

  it('shows environment values whole, but not under names that look like a secret', () => {
    const env = { MODE: 'a\u202eb\nc', LONG: `start${'x'.repeat(500)}end`, KEYBOARD: 'us', TOKENS_FILE: '/t', MONKEY: 'm', my_token: 'one', CLIENT_SECRET: 'two', DB_PASSWORD: 'three', Key: 'seven', AWS_CREDENTIALS: 'four' }
    for (const isolation of ['host', 'container_shared'] as const) {
      const other = { kind: 'process', isolation: 'host', command: ['cat'] } as const
      const details = describeHostBinding({ a: { kind: 'process', isolation, command: ['x'], env }, b: other }, context, 'shown elsewhere').filter(d => d.label.startsWith('Environment'))
      expect(details.map(d => d.value)).toEqual([
        'MODE="a\\u{202e}b\\nc"',
        `LONG=${env.LONG}`,
        'KEYBOARD=us', 'TOKENS_FILE=/t', 'MONKEY=m',
        ...[['my_token', 3], ['CLIENT_SECRET', 3], ['DB_PASSWORD', 5], ['Key', 5], ['AWS_CREDENTIALS', 4]].map(([name, n]) => `${name}=(hidden, ${n} characters, the name looks like a secret; shown elsewhere)`),
      ])
    }
    expect(withoutSecretEnv({ a: { kind: 'process', env } })).toEqual({ a: { kind: 'process', env: { ...env, my_token: '(hidden, 3 characters)', CLIENT_SECRET: '(hidden, 3 characters)', DB_PASSWORD: '(hidden, 5 characters)', Key: '(hidden, 5 characters)', AWS_CREDENTIALS: '(hidden, 4 characters)' } } })
  })

  it('writes out control, bidi and invisible characters', () => {
    const shown = text({ a: { kind: 'process', isolation: 'host', command: ['echo', 'a\u202eb\u0007\u200b\n|'], cwd: '/w\u2066' }, b: { kind: 'tcp', host: 'h\u200f', port: 1 } })
    expect(shown).toContain('"a\\u{202e}b\\u{7}\\u{200b}\\n|"')
    for (const c of ['\u202e', '\u0007', '\u200b', '\u2066', '\u200f']) expect(shown).not.toContain(c)
  })

  it('lists a config that was never validated without failing', () => {
    const config = { stream_bindings: [null, { id: 'x' }, { id: 'y', a: { kind: 'process', isolation: 'host', command: 'rm' }, b: {} }, declared('ok'), declared('ok')] }
    expect(listHostBindings(config as never).map(b => b.id)).toEqual(['ok'])
    let nested: unknown = []
    for (let i = 0; i < 40_000; i++) nested = [nested]
    const deep = { ...declared('deep'), extra: nested }
    expect(readStreamBindings([deep, declared('ok')])).toMatchObject({ usable: [{ id: 'ok' }], damaged: [{ name: 'deep' }] })
    expect(pinHostBinding(deep, hostBindingContext({ agentId: 'a', filePath: join(dir, 'a.adf') }, () => null))).toHaveProperty('error')
  })

  it('has the length of a secret value, also when it is hidden twice', () => {
    for (const secret of ['hunter2-abc', 'a"b\\c\n\u202e\u{1f600}23456'.slice(0, 12)]) {
      const input = { a: { kind: 'process', env: { API_KEY: secret } } }
      const once = withoutSecretEnv(input)
      expect(once).toEqual({ a: { kind: 'process', env: { API_KEY: '(hidden, 11 characters)' } } })
      expect(withoutSecretEnv(once)).toEqual(once)
    }
  })
})

describe('the saved switch', () => {
  const who = () => ({ agentId: 'agent-1', filePath: join(dir, 'agent.adf') })
  const settingsPath = () => join(dir, 'settings.json')

  it('survives a restart, holds no environment value, and leaves other settings alone', () => {
    const store = new FileSettingsStore(settingsPath())
    store.set('theme', 'dark')
    const agent = start([{ ...declared(), a: { kind: 'process', isolation: 'host', command: program(), env: { TOKEN: 's3cret-value' } } }], { settings: store })
    agent.allow()
    expect(readFileSync(settingsPath(), 'utf8')).not.toContain('s3cret-value')
    const again = new FileSettingsStore(settingsPath())
    expect(again.get('theme')).toBe('dark')
    expect(HostBindingGrants.for(again).state(who(), 'pipe', agent.contentOf('pipe'))).toBe('on')
  })

  it.each([
    ['a file that is not JSON', '{'],
    ['a value of the wrong type', JSON.stringify({ [HOST_BINDING_GRANTS_KEY]: 'all' })],
    ['broken entries', JSON.stringify({ [HOST_BINDING_GRANTS_KEY]: [null, 1, {}, { agentId: 'agent-1', bindingId: 'pipe', digest: '', salt: '' }, { agentId: 'agent-1', file: '*', bindingId: 'pipe', salt: 'zz', digest: true }] })],
  ])('is off with %s', async (_what, content) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    writeFileSync(settingsPath(), content)
    start([declared()])
    await settled()
    expect(ran()).toBe(false)
  })

  it('is off when the settings cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    start([declared()], { settings: { get: () => { throw new Error('EIO') }, set: () => {} } })
    await settled()
    expect(ran()).toBe(false)
  })

  it('stays off when switching on cannot be saved', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const path = join(dir, 'blocked', 'settings.json')
    const store = new FileSettingsStore(path)
    rmSync(path, { force: true })
    mkdirSync(path, { recursive: true }) // A folder where the file should be: every save fails.
    const agent = start([declared()], { settings: store })
    expect(() => agent.allow()).toThrow('could not be saved')
    await settled()
    expect(ran()).toBe(false)
  })

  it('stops at once when switching off cannot be saved, and says so', async () => {
    let failing = false
    const data: Record<string, unknown> = {}
    const agent = start([declared()], { settings: { get: key => data[key], set: (key, value) => { data[key] = value }, isSaved: () => !failing } })
    agent.allow()
    await started()
    const pid = Number(readFileSync(marker(), 'utf8'))
    failing = true
    expect(() => agent.revoke()).toThrow('may be on again after a restart')
    await ended(pid)
  })
})

describe('a host process from stream_bind', () => {
  const input = (file = marker()) => ({ a: { kind: 'process', isolation: 'host', command: program(file) } as const, b: { kind: 'tcp', host: '127.0.0.1', port } as const })
  const ask = async (manager: StreamBindingManager, request: Parameters<StreamBindingManager['bind']>[0]) => {
    const error = await manager.bind(request).then(() => null, (err: unknown) => err)
    expect(error).toBeInstanceOf(HostApprovalRequiredError)
    return (error as HostApprovalRequiredError).protection
  }

  it('asks with the command, folder and other end, and starts nothing', async () => {
    const { manager } = start([])
    const asked = await ask(manager, input())
    expect(asked.kind).toBe('host_process')
    expect(asked.description).toContain(process.execPath)
    expect(asked.description).toContain(`Folder: `)
    expect(asked.description).toContain(`Sends to: TCP 127.0.0.1:${port}`)
    await settled()
    expect(ran()).toBe(false)
  })

  it('asks also when the same binding is declared and switched on', async () => {
    const agent = start([declared()])
    agent.allow()
    await started()
    await ask(agent.manager, { ...input(), bidirectional: undefined })
  })

  it('starts once for one approval; an identical second question stays open', async () => {
    const { manager } = start([])
    const [first, second] = [await ask(manager, input()), await ask(manager, input())]
    expect(first.request).not.toBe(second.request)
    await manager.bind({ ...input(), approval: first.request })
    await started()
    expect(manager.bindingsSummary()).toHaveLength(1)
    await ask(manager, { ...input(), approval: first.request })
    expect(manager.bindingsSummary()).toHaveLength(1)
    await manager.bind({ ...input(), approval: second.request })
    expect(manager.bindingsSummary()).toHaveLength(2)
  })

  it('does not let an approval cover other content, and uses it up', async () => {
    const { manager } = start([])
    const { request } = await ask(manager, input())
    await ask(manager, { ...input(marker('swapped')), approval: request })
    await ask(manager, { ...input(), approval: request })
    await settled()
    expect(ran() || ran(marker('swapped'))).toBe(false)
  })

  it('opens what was approved when the caller changes its objects afterwards', async () => {
    const { manager } = start([])
    const { request } = await ask(manager, input())
    const mine = structuredClone(input()) as { a: { command: string[] }; b: unknown }
    const opening = manager.bind({ ...mine, approval: request } as never)
    mine.a.command.splice(0, mine.a.command.length, ...program(marker('swapped')))
    await opening
    await started()
    expect(ran(marker('swapped'))).toBe(false)
  })

  it('refuses without a question when the agent does not want host bindings', async () => {
    const { manager } = start([], { config: { ...WANTS, host_process_bind: false } })
    await expect(manager.bind(input())).rejects.toThrow('not enabled for this agent')
  })
})
