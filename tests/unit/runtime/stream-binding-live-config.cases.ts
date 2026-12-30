import { AgentNetworks } from '../../../src/main/services/agent-network'
import { spawn } from 'node:child_process'
import net from 'node:net'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket, { WebSocketServer } from 'ws'
import { afterEach, describe, expect, it } from 'vitest'
import { ensureUmbilicalBus } from '../../../src/main/runtime/umbilical-bus'

import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { AgentRuntimeBuilder } from '../../../src/main/runtime/agent-runtime-builder'
import { createHeadlessAgent, MockLLMProvider } from '../../../src/main/runtime/headless'
import { WsConnectionManager, type WsManagerDelegate } from '../../../src/main/services/ws-connection-manager'
import type { StreamBindingManager } from '../../../src/main/runtime/stream-binding-manager'
import type { SysUpdateConfigTool } from '../../../src/main/tools/built-in/sys-update-config.tool'
import type { AgentConfig, StreamBindingDeclaration } from '../../../src/shared/types/adf-v02.types'
import { allowDeclaredHostBindings, approvedRequest } from '../../fixtures/host-bindings'

// Config saves on a running agent, through the runtime builder's assembled
// agent: owner saves call applyConfigChange, the agent calls sys_update_config.

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

async function waitFor(predicate: () => boolean, ms = 2000): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < ms) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for condition')
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function tcpSink(): Promise<{ port: number; data: () => string; sockets: net.Socket[] }> {
  const server = net.createServer()
  const sockets: net.Socket[] = []
  let buffer = ''
  server.on('connection', socket => {
    sockets.push(socket)
    socket.on('data', chunk => { buffer += chunk.toString('utf-8') })
    socket.on('error', () => {})
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  cleanups.push(() => new Promise(resolve => { for (const s of sockets) s.destroy(); server.close(() => resolve(null)) }))
  return { port: (server.address() as net.AddressInfo).port, data: () => buffer, sockets }
}

async function wsPeer(): Promise<{ url: string; socket: Promise<WebSocket>; messages: string[] }> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  const messages: string[] = []
  const socket = new Promise<WebSocket>(resolve => server.once('connection', ws => {
    ws.on('message', data => messages.push(Buffer.from(data as Buffer).toString('utf-8')))
    resolve(ws)
  }))
  await new Promise<void>(resolve => server.once('listening', () => resolve()))
  cleanups.push(() => new Promise(resolve => { for (const c of server.clients) c.terminate(); server.close(() => resolve(null)) }))
  return { url: `ws://127.0.0.1:${(server.address() as net.AddressInfo).port}`, socket, messages }
}

function wsManager(): WsConnectionManager {
  const delegate: WsManagerDelegate = {
    getAgentDid: () => null,
    getPrivateKey: () => null,
    getPublicKey: () => null,
    processIngressMessage: async () => ({}),
    getCodeSandbox: () => null,
    getAdfCallHandler: () => null,
    getWorkspace: () => ({ getAgentConfig: () => ({ id: 'agent' }), insertLog: () => {} } as never),
    getToolConfig: () => null,
    requiresSignature: () => false,
  }
  const manager = new WsConnectionManager(delegate, new AgentNetworks())
  cleanups.push(() => manager.stopAll())
  return manager
}

async function startAgent(patch: Partial<AgentConfig>, ws: WsConnectionManager | null = null) {
  const dir = mkdtempSync(join(tmpdir(), 'adf-stream-live-'))
  const filePath = join(dir, 'agent.adf')
  createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'agent', provider: new MockLLMProvider() }).dispose()
  const workspace = AdfWorkspace.open(filePath)
  // 'held' (holdFirstB) must lead somewhere for the owner's switch to cover it.
  workspace.setAgentConfig({ ...workspace.getAgentConfig(), ws_connections: [{ id: 'held', url: 'ws://127.0.0.1:1', enabled: false }], ...patch })
  const config = workspace.getAgentConfig()
  cleanups.push(allowDeclaredHostBindings())
  const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(), wsConnectionManager: ws ?? undefined, settings: { get: () => undefined } })
    .build({ workspace, filePath, config, provider: new MockLLMProvider() })
  cleanups.push(() => agent.disposeAsync())
  const { manager } = agent.registry.get('stream_bindings') as unknown as { manager: StreamBindingManager }
  /** Owner save: persist, then fan out once. */
  const save = (next: Partial<AgentConfig>) => {
    const updated = { ...workspace.getAgentConfig(), ...next }
    workspace.setAgentConfig(updated)
    agent.applyConfigChange(workspace.getAgentConfig())
  }
  const sysUpdate = agent.registry.get('sys_update_config') as SysUpdateConfigTool
  const agentUpdate = (input: Record<string, unknown>) => sysUpdate.execute(input, workspace)
  const binding = (id: string) => manager.bindingsSummary().find(b => b.binding_id === id)
  const internal = (id: string) => (manager as unknown as { bindings: Map<string, unknown> }).bindings.get(id)
  const logs = () => workspace.getLogs?.() ?? []
  return { agent, workspace, manager, save, agentUpdate, binding, internal, logs, filePath }
}

const hostProc = (id: string, port: number, script = 'setInterval(() => {}, 1000)'): StreamBindingDeclaration => ({
  id,
  a: { kind: 'process', isolation: 'host', command: [process.execPath, '-e', script] },
  b: { kind: 'tcp', host: '127.0.0.1', port },
})

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

/**
 * Hold the first open of endpoint b until the test releases it; later opens
 * return at once. Endpoint a stays real, so a host process is really spawned.
 */
function holdFirstB(manager: unknown) {
  const target = manager as { createEndpoint: (e: unknown, label: 'a' | 'b', c: unknown) => Promise<unknown> }
  const original = target.createEndpoint.bind(manager)
  const held: Array<() => void> = []
  let calls = 0
  target.createEndpoint = async (endpoint, label, context) => {
    if (label === 'a') return original(endpoint, label, context)
    calls += 1
    if (calls === 1) await new Promise<void>(resolve => held.push(resolve))
    return {
      summary: { kind: 'ws', connection_id: 'held' },
      readable: false,
      writable: true,
      onData: () => {},
      onClose: () => {},
      onError: () => {},
      write: async () => {},
      close: () => {},
      dispose: () => {},
    }
  }
  return { calls: () => calls, release: () => held.shift()?.() }
}

type PodmanStep = 'ensureRunning' | 'registerAgent'
/** A podman whose `waitsIn` step takes until the test calls `ready`; `calls` lists its steps, `started` the commands it ran. */
function slowPodman(manager: unknown, waitsIn: PodmanStep) {
  let ready!: () => void
  const done = new Promise<void>(resolve => { ready = resolve })
  const calls: PodmanStep[] = []
  const started: string[] = []
  const step = (name: PodmanStep) => async () => { calls.push(name); if (name === waitsIn) await done }
  ;(manager as { podmanService: unknown }).podmanService = {
    ensureRunning: step('ensureRunning'),
    registerAgent: step('registerAgent'),
    spawnExec: (_agentId: string, command: string) => {
      started.push(command)
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'pipe', windowsHide: true })
      cleanups.push(() => child.kill())
      return child
    },
  }
  const waiting = (attempts: number) => waitFor(() => calls.filter(c => c === waitsIn).length === attempts)
  return { ready, calls, started, waiting }
}
const containerProc = (command: string): StreamBindingDeclaration['a'] => ({ kind: 'process', isolation: 'container_shared', command: [command] })

/** A declared host process that appends its pid to `file`, then stays up. */
function pidProc(id: string, file: string): StreamBindingDeclaration {
  return {
    id,
    a: { kind: 'process', isolation: 'host', command: [process.execPath, '-e', `require('fs').appendFileSync(${JSON.stringify(file)}, process.pid + '\\n'); setInterval(() => {}, 1000)`] },
    b: { kind: 'ws', connection_id: 'held' },
  }
}
const pids = (file: string) => existsSync(file) ? readFileSync(file, 'utf-8').trim().split('\n').filter(Boolean).map(Number) : []

export const saves = () => describe('stream bindings follow config saves', () => {
  it('a save that does not change a stream leaves it open and loses no bytes', async () => {
    const ws = wsManager()
    const left = await wsPeer()
    const right = await wsPeer()
    // Connections must belong to the agent's file path, so start first, then connect.
    const env = await startAgent({}, ws)
    const leftConn = await ws.connectOutbound(env.filePath, { id: 'left', url: left.url, enabled: true, auth: 'none' })
    const rightConn = await ws.connectOutbound(env.filePath, { id: 'right', url: right.url, enabled: true, auth: 'none' })
    const leftSocket = await left.socket
    await right.socket
    const declaration = {
      id: 'pipe',
      a: { kind: 'ws', connection_id: leftConn.connection_id! },
      b: { kind: 'ws', connection_id: rightConn.connection_id! },
    } as StreamBindingDeclaration
    env.save({ stream_bindings: [declaration] })
    await waitFor(() => env.binding('pipe')?.status === 'active')
    const createdAt = env.binding('pipe')!.created_at
    const before = env.internal('pipe')

    let sent = 0
    const pump = setInterval(() => { leftSocket.send(`m${sent++}`) }, 2)
    await sleep(30)
    env.save({ description: 'unrelated change' })
    await sleep(30)
    // Same meaning: other key order, defaults written out.
    env.save({
      stream_bindings: [{
        options: { flow_summary_interval_ms: 1000, close_a_on_b_close: true },
        reconnect: false,
        bidirectional: false,
        b: { connection_id: rightConn.connection_id!, kind: 'ws' },
        a: { connection_id: leftConn.connection_id!, kind: 'ws' },
        id: 'pipe',
      } as StreamBindingDeclaration],
    })
    await sleep(30)
    clearInterval(pump)
    await waitFor(() => right.messages.length === sent)
    expect(right.messages).toEqual(Array.from({ length: sent }, (_, i) => `m${i}`))
    expect(env.binding('pipe')?.created_at).toBe(createdAt)
    expect(env.internal('pipe')).toBe(before)
  })

  it('sys_update_config removing a permission (owner-approved) closes the stream; another allowed TCP stream stays open', async () => {
    const one = await tcpSink()
    const two = await tcpSink()
    const env = await startAgent({
      stream_bind: { host_process_bind: true, allow_tcp_bind: true, tcp_allowlist: [{ host: '127.0.0.1', port: one.port }, { host: '127.0.0.1', port: two.port }] },
      stream_bindings: [hostProc('one', one.port), hostProc('two', two.port)],
    })
    await waitFor(() => env.binding('one')?.status === 'active' && env.binding('two')?.status === 'active')
    const twoCreated = env.binding('two')!.created_at
    await waitFor(() => one.sockets.length === 1)

    const result = await env.agentUpdate({
      path: 'stream_bind.tcp_allowlist',
      value: [{ host: '127.0.0.1', port: two.port }],
      _protection_override: true,
    })
    expect(result.isError).toBeFalsy()
    expect(env.binding('one')?.status).toBe('pending')
    // The 0 ms retry fails on the permission check and records why.
    await waitFor(() => /not allow-listed/.test(env.binding('one')?.last_error ?? ''))
    expect(env.binding('two')?.status).toBe('active')
    expect(env.binding('two')?.created_at).toBe(twoCreated)
    await waitFor(() => one.sockets[0].destroyed || one.sockets[0].readableEnded)

    const proc = await env.agentUpdate({ path: 'stream_bind.host_process_bind', value: false, _protection_override: true })
    expect(proc.isError).toBeFalsy()
    expect(env.binding('two')?.status).toBe('pending')
  })

  it('an imperative TCP stream closes when its target leaves the allowlist', async () => {
    const one = await tcpSink()
    const two = await tcpSink()
    const env = await startAgent({
      stream_bind: { host_process_bind: true, allow_tcp_bind: true, tcp_allowlist: [{ host: '127.0.0.1', port: one.port }, { host: '127.0.0.1', port: two.port }] },
    })
    const a = await env.manager.bind(await approvedRequest(env.manager, { a: hostProc('x', one.port).a, b: { kind: 'tcp', host: '127.0.0.1', port: one.port } }))
    const b = await env.manager.bind(await approvedRequest(env.manager, { a: hostProc('y', two.port).a, b: { kind: 'tcp', host: '127.0.0.1', port: two.port } }))
    env.save({ stream_bind: { host_process_bind: true, allow_tcp_bind: true, tcp_allowlist: [{ host: '127.0.0.1', port: two.port }] } })
    expect(env.binding(a.binding_id)).toBeUndefined()
    expect(env.binding(b.binding_id)?.status).toBe('active')
  })

  it('the agent cannot grant stream_bind to itself without approval, even with sys_update_config always-approved', async () => {
    const sink = await tcpSink()
    const env = await startAgent({ stream_bindings: [hostProc('proc', sink.port)] })
    await sleep(50)
    expect(env.binding('proc')?.status).toBe('pending')

    for (const alwaysApprove of [false, true]) {
      if (alwaysApprove) {
        const cfg = env.workspace.getAgentConfig()
        env.save({ tools: cfg.tools.map(t => t.name === 'sys_update_config' ? { ...t, enabled: true, restricted: false } : t) })
      }
      for (const input of [
        { path: 'stream_bind.host_process_bind', value: true },
        { path: 'stream_bind.tcp_allowlist', value: [{ host: '127.0.0.1', port: sink.port }] },
        { path: 'stream_bind', value: { host_process_bind: true, allow_tcp_bind: true, tcp_allowlist: [{ host: '*' }] } },
      ]) {
        const result = await env.agentUpdate(input)
        expect(result.isError).toBe(true)
        expect(JSON.stringify(result)).toMatch(/locked/)
      }
      expect(env.workspace.getAgentConfig().stream_bind).toBeUndefined()
      await sleep(50)
      expect(env.binding('proc')?.status).toBe('pending')
    }

    // The owner's approval re-runs the call with _protection_override.
    await env.agentUpdate({ path: 'stream_bind', value: { host_process_bind: true, allow_tcp_bind: true, tcp_allowlist: [{ host: '127.0.0.1', port: sink.port }] }, _protection_override: true })
    await waitFor(() => env.binding('proc')?.status === 'active')
  })

  it('declarations added, removed, edited, and edited to something that cannot open', async () => {
    const one = await tcpSink()
    const two = await tcpSink()
    const env = await startAgent({
      stream_bind: { host_process_bind: true, allow_tcp_bind: true, tcp_allowlist: [{ host: '127.0.0.1', port: one.port }, { host: '127.0.0.1', port: two.port }] },
    })
    env.save({ stream_bindings: [hostProc('d', one.port, 'process.stdout.write("v1")')] })
    await waitFor(() => one.data().includes('v1'))

    env.save({ stream_bindings: [hostProc('d', two.port, 'process.stdout.write("v2"); setInterval(() => {}, 1000)')] })
    await waitFor(() => two.data().includes('v2') && env.binding('d')?.status === 'active')
    expect(env.binding('d')?.b).toMatchObject({ port: two.port })

    // Edited to an unreachable target: the save stands, the declaration is pending with the reason.
    env.save({ stream_bindings: [hostProc('d', 1)] })
    expect(env.workspace.getAgentConfig().stream_bindings?.[0].b).toMatchObject({ port: 1 })
    await waitFor(() => !!env.binding('d')?.last_error)
    expect(env.binding('d')).toMatchObject({ status: 'pending', last_error: expect.stringMatching(/not allow-listed/) })

    // A pending declaration with a retry already scheduled uses the edit.
    env.save({ stream_bindings: [hostProc('d', one.port, 'process.stdout.write("v3"); setInterval(() => {}, 1000)')] })
    await waitFor(() => one.data().includes('v3'), 500)

    env.save({ stream_bindings: [] })
    expect(env.binding('d')).toBeUndefined()
  })

  it('an open still connecting when its permission goes away does not end up open', async () => {
    const sink = await tcpSink()
    const env = await startAgent({ stream_bind: { host_process_bind: true, allow_tcp_bind: true, tcp_allowlist: [{ host: '127.0.0.1', port: sink.port }] } })
    // TCP first: its permission is checked, then the connect is awaited.
    const opening = env.manager.bind(await approvedRequest(env.manager, { a: { kind: 'tcp', host: '127.0.0.1', port: sink.port }, b: hostProc('x', sink.port).a }))
    env.save({ stream_bind: { host_process_bind: true } })
    await expect(opening).rejects.toThrow(/TCP stream binding is not enabled/)
    expect(env.manager.bindingsSummary()).toEqual([])

    // Declarative: removed while its connect is in flight.
    env.save({ stream_bind: { host_process_bind: true, allow_tcp_bind: true, tcp_allowlist: [{ host: '127.0.0.1', port: sink.port }] }, stream_bindings: [{ id: 'd', a: { kind: 'tcp', host: '127.0.0.1', port: sink.port }, b: hostProc('d', sink.port).a }] })
    await sleep(0) // the manager's 0 ms timer fires first: TCP connect in flight
    env.save({ stream_bindings: [] })
    await sleep(100)
    expect(env.manager.bindingsSummary()).toEqual([])
  })

  it('after stopAll a config change opens nothing', async () => {
    const sink = await tcpSink()
    const env = await startAgent({ stream_bind: { host_process_bind: true, allow_tcp_bind: true, tcp_allowlist: [{ host: '127.0.0.1', port: sink.port }] } })
    env.manager.stopAll('agent_stopped')
    env.save({ stream_bindings: [hostProc('d', sink.port)] })
    await sleep(100)
    expect(env.manager.bindingsSummary()).toEqual([])
    expect(sink.sockets).toHaveLength(0)
  })

  it('a save while a declared host process is still connecting starts it once', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'adf-stream-pid-')), 'pids')
    const env = await startAgent({ stream_bind: { host_process_bind: true } })
    const held = holdFirstB(env.manager)
    env.save({ stream_bindings: [pidProc('d', file)] })
    await waitFor(() => held.calls() === 1 && pids(file).length === 1)

    env.save({ description: 'unrelated change' })
    // stream_bind changes but still allows the stream: the attempt in flight stands.
    env.save({ stream_bind: { host_process_bind: true, container_shared_bind: false } })
    // Revoked and granted again while connecting: the attempt in flight re-checks; no second copy.
    env.save({ stream_bind: {} })
    env.save({ stream_bind: { host_process_bind: true } })
    await sleep(300)
    expect(held.calls()).toBe(1)
    expect(pids(file)).toHaveLength(1)

    held.release()
    await waitFor(() => env.binding('d')?.status === 'active')
    expect(pids(file)).toHaveLength(1)
  })

  for (const change of ['revoked permission', 'removed declaration', 'agent stop'] as const) {
    it(`${change}: a host process whose other end is still connecting ends at once`, async () => {
      const file = join(mkdtempSync(join(tmpdir(), 'adf-stream-pid-')), 'pid')
      const env = await startAgent({ stream_bind: { host_process_bind: true } })
      const held = holdFirstB(env.manager)
      env.save({ stream_bindings: [pidProc('d', file)] })
      await waitFor(() => held.calls() === 1 && pids(file).length === 1)
      const [pid] = pids(file)
      if (change === 'revoked permission') env.save({ stream_bind: {} })
      else if (change === 'removed declaration') env.save({ stream_bindings: [] })
      else env.manager.stopAll()
      await waitFor(() => !alive(pid))
      await sleep(50) // its exit event has been delivered: nothing is left to end a stream bound to it
      // Granted again before the other end answers: the dead process is not bound.
      if (change === 'revoked permission') env.save({ stream_bind: { host_process_bind: true } })
      held.release()
      await sleep(20)
      expect(env.binding('d')?.status).not.toBe('active')
    })
  }

  for (const waitsIn of ['ensureRunning', 'registerAgent'] as const) {
    for (const [change, starts] of [
      ['none', ['source', 'sink']],
      ['unrelated permission', ['source', 'sink']],
      ['permission revoked and given back', ['source', 'sink']],
      ['edited declaration', ['new source', 'sink']],
      ['revoked permission', []],
      ['removed declaration', []],
      ['agent stop', []],
    ] as const) {
      it(`${change} while podman is in ${waitsIn}: starts ${starts.join(' and ') || 'no container process'}`, async () => {
        const env = await startAgent({ stream_bind: { container_shared_bind: true } })
        const podman = slowPodman(env.manager, waitsIn)
        env.save({ stream_bindings: [{ id: 'd', a: containerProc('source'), b: containerProc('sink') }] })
        await podman.waiting(1)
        if (change === 'edited declaration') {
          env.save({ stream_bindings: [{ id: 'd', a: containerProc('new source'), b: containerProc('sink') }] })
          await podman.waiting(2)
        } else if (change === 'unrelated permission') env.save({ stream_bind: { container_shared_bind: true, host_process_bind: true } })
        else if (change === 'permission revoked and given back') {
          env.save({ stream_bind: {} })
          env.save({ stream_bind: { container_shared_bind: true } })
        } else if (change === 'revoked permission') env.save({ stream_bind: {} })
        else if (change === 'removed declaration') env.save({ stream_bindings: [] })
        else if (change === 'agent stop') env.manager.stopAll()
        const before = [...podman.calls]
        podman.ready()
        await sleep(50)
        expect(podman.started).toEqual(starts)
        if (starts.length === 0) expect(podman.calls).toEqual(before)
      })
    }
  }

  it('a host process does not start for a stream whose other end is not allowed', async () => {
    const env = await startAgent({ stream_bind: { host_process_bind: true } })
    const opened: string[] = []
    const target = env.manager as unknown as { createProcessEndpoint: (...args: unknown[]) => Promise<unknown> }
    const original = target.createProcessEndpoint.bind(env.manager)
    target.createProcessEndpoint = (...args) => { opened.push('process'); return original(...args) }
    await expect(env.manager.bind({ a: hostProc('x', 1).a, b: { kind: 'tcp', host: '127.0.0.1', port: 1 } })).rejects.toThrow('TCP stream binding is not enabled')
    expect(opened).toEqual([])
  })

  it('a container process does not start for a stream whose other end was closed, also when the permission is back', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'adf-stream-pid-')), 'pid')
    const env = await startAgent({ stream_bind: { host_process_bind: true, container_shared_bind: true } })
    const podman = slowPodman(env.manager, 'ensureRunning')
    const bound = env.manager.bind(await approvedRequest(env.manager, { a: pidProc('x', file).a, b: containerProc('sink') }))
    const refused = expect(bound).rejects.toThrow('closed while connecting')
    await podman.waiting(1)
    env.save({ stream_bind: { container_shared_bind: true } })
    env.save({ stream_bind: { host_process_bind: true, container_shared_bind: true } })
    podman.ready()
    await refused
    expect(podman.calls).toEqual(['ensureRunning'])
    expect(podman.started).toEqual([])
  })

  it('a pending declaration edited while its old attempt is connecting opens only the new version', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-stream-pid-'))
    const oldFile = join(dir, 'old')
    const newFile = join(dir, 'new')
    const env = await startAgent({ stream_bind: { host_process_bind: true } })
    const held = holdFirstB(env.manager)
    env.save({ stream_bindings: [pidProc('d', oldFile)] })
    await waitFor(() => held.calls() === 1 && pids(oldFile).length === 1)
    const [oldPid] = pids(oldFile)

    env.save({ stream_bindings: [pidProc('d', newFile)] })
    await waitFor(() => env.binding('d')?.status === 'active')
    held.release()
    await waitFor(() => !alive(oldPid))

    const live = env.manager.bindingsSummary()
    expect(live).toHaveLength(1)
    expect(live[0]).toMatchObject({ binding_id: 'd', status: 'active' })
    expect(live[0].a).toMatchObject({ command: pidProc('d', newFile).a.command })
    expect(pids(newFile).every(alive)).toBe(true)
  })

  describe('a declared stream that has ended stays ended across saves', () => {
    const lines = (file: string) => existsSync(file) ? readFileSync(file, 'utf-8').trim().split('\n').filter(Boolean).length : 0
    const allow = (port: number, extra: Record<string, unknown> = {}) => ({
      stream_bind: { host_process_bind: true, allow_tcp_bind: true, tcp_allowlist: [{ host: '127.0.0.1', port }], ...extra },
    })
    const oneShot = (file: string, port: number, tag = 'v1'): StreamBindingDeclaration => ({
      id: 'once',
      a: { kind: 'process', isolation: 'host', command: [process.execPath, '-e', `require('fs').appendFileSync(${JSON.stringify(file)}, '${tag}\\n')`] },
      b: { kind: 'tcp', host: '127.0.0.1', port },
    })

    it('a one-shot host command that finished is not rerun by saves, only by an edit', async () => {
      const file = join(mkdtempSync(join(tmpdir(), 'adf-stream-once-')), 'runs')
      const sink = await tcpSink()
      const env = await startAgent({ ...allow(sink.port), stream_bindings: [oneShot(file, sink.port)] })
      await waitFor(() => lines(file) === 1 && env.binding('once') === undefined)

      env.save({ description: 'unrelated change' })
      env.save(allow(sink.port, { container_shared_bind: false }))
      await sleep(300)
      expect(lines(file)).toBe(1)

      // Nothing was open to revoke: removing and granting the permission again leaves it ended.
      env.save({ stream_bind: { allow_tcp_bind: true, tcp_allowlist: [{ host: '127.0.0.1', port: sink.port }] } })
      env.save(allow(sink.port))
      await sleep(300)
      expect(lines(file)).toBe(1)
      expect(env.binding('once')).toBeUndefined()

      env.save({ stream_bindings: [oneShot(file, sink.port, 'v2')] })
      await waitFor(() => lines(file) === 2)
      await sleep(300)
      expect(lines(file)).toBe(2)
    })

    it('a declared stream closed with stream_unbind stays closed after a save', async () => {
      const file = join(mkdtempSync(join(tmpdir(), 'adf-stream-once-')), 'pids')
      const sink = await tcpSink()
      const declaration = { ...pidProc('d', file), b: { kind: 'tcp', host: '127.0.0.1', port: sink.port } } as StreamBindingDeclaration
      const env = await startAgent({ ...allow(sink.port), stream_bindings: [declaration] })
      await waitFor(() => env.binding('d')?.status === 'active' && pids(file).length === 1)
      await env.manager.unbind('d')

      env.save({ description: 'unrelated change' })
      await sleep(300)
      expect(env.binding('d')).toBeUndefined()
      expect(pids(file)).toHaveLength(1)
    })

    it('a declared stream closed by max_bytes stays closed after a save', async () => {
      const sink = await tcpSink()
      const declaration: StreamBindingDeclaration = {
        ...hostProc('d', sink.port, 'process.stdout.write("x".repeat(100)); setInterval(() => {}, 1000)'),
        options: { max_bytes: 10, flow_summary_interval_ms: 100 },
      }
      const env = await startAgent({ ...allow(sink.port), stream_bindings: [declaration] })
      await waitFor(() => sink.sockets.length === 1 && env.binding('d') === undefined)

      env.save({ description: 'unrelated change' })
      await sleep(300)
      expect(env.binding('d')).toBeUndefined()
      expect(sink.sockets).toHaveLength(1)
    })
  })

  describe('closing a stream during a save cannot throw', () => {
    const allowBoth = (p: number, q: number) => ({ host_process_bind: true, allow_tcp_bind: true, tcp_allowlist: [{ host: '127.0.0.1', port: p }, { host: '127.0.0.1', port: q }] })

    async function twoStreams() {
      const p = await tcpSink()
      const q = await tcpSink()
      const env = await startAgent({ stream_bind: allowBoth(p.port, q.port), stream_bindings: [hostProc('p', p.port), hostProc('q', q.port)] })
      await waitFor(() => env.binding('p')?.status === 'active' && env.binding('q')?.status === 'active')
      const notified: AgentConfig[] = []
      env.agent.attachHost({ onConfigChanged: config => { notified.push(config) } })
      return { env, p, q, notified }
    }

    async function saveStillApplies(setup: (env: Awaited<ReturnType<typeof startAgent>>) => void) {
      const { env, p, q, notified } = await twoStreams()
      setup(env)
      const model = { ...env.workspace.getAgentConfig().model, model_id: 'changed-model' }
      expect(() => env.save({ stream_bind: undefined, model } as Partial<AgentConfig>)).not.toThrow()
      for (const id of ['p', 'q']) expect(env.binding(id)?.status ?? 'gone').not.toMatch(/active|draining/)
      expect(notified.at(-1)?.model?.model_id).toBe('changed-model')
      expect(env.agent.executor.getConfig().model?.model_id).toBe('changed-model')
      env.save({ stream_bind: allowBoth(p.port, q.port) })
      await waitFor(() => env.binding('p')?.status === 'active' && env.binding('q')?.status === 'active')
    }

    it('an endpoint whose dispose throws', async () => {
      await saveStillApplies(env => {
        const p = env.internal('p') as { a: { dispose: () => void } }
        const dispose = p.a.dispose
        p.a.dispose = () => { dispose(); throw new Error('dispose failed') }
      })
    })

    it('an event listener that throws', async () => {
      await saveStillApplies(env => {
        const bus = ensureUmbilicalBus(env.agent.executor.getConfig().id)
        const off = bus.subscribe(event => {
          if (event.event_type === 'binding.terminated') throw new Error('listener failed')
        })
        cleanups.push(off)
      })
    })
  })

  describe('repeated declaration ids use the first one', () => {
    it('saves that change nothing leave one connection; an ended one stays ended', async () => {
      const sink = await tcpSink()
      const allow = { host_process_bind: true, allow_tcp_bind: true, tcp_allowlist: [{ host: '127.0.0.1', port: sink.port }] }
      const twice = [hostProc('d', sink.port, 'setInterval(() => {}, 1000) // one'), hostProc('d', sink.port, 'setInterval(() => {}, 1000) // two')]
      const env = await startAgent({ stream_bind: allow, stream_bindings: twice })
      await waitFor(() => env.binding('d')?.status === 'active' && sink.sockets.length === 1)
      env.save({ stream_bindings: structuredClone(twice) })
      env.save({ stream_bindings: structuredClone(twice) })
      await sleep(300)
      expect(sink.sockets).toHaveLength(1)
      expect(JSON.stringify(env.binding('d')?.a)).toContain('// one')

      const file = join(mkdtempSync(join(tmpdir(), 'adf-stream-dup-')), 'runs')
      const once = (tag: string): StreamBindingDeclaration => ({
        id: 'once',
        a: { kind: 'process', isolation: 'host', command: [process.execPath, '-e', `require('fs').appendFileSync(${JSON.stringify(file)}, '${tag}\\n')`] },
        b: { kind: 'tcp', host: '127.0.0.1', port: sink.port },
      })
      env.save({ stream_bindings: [once('first'), once('second')] })
      await waitFor(() => existsSync(file) && env.binding('once') === undefined)
      env.save({ description: 'unrelated change' })
      env.save({ stream_bindings: [once('first'), once('second')] })
      await sleep(300)
      expect(readFileSync(file, 'utf-8')).toBe('first\n')
    })
  })

  describe('a waiting stream is retried at once only when its own permission changed', () => {
    it('an unreachable host is not retried when another host is allowed; one waiting for permission opens', async () => {
      const open = await tcpSink()
      const closed = await new Promise<number>(resolve => {
        const server = net.createServer().listen(0, '127.0.0.1', () => {
          const port = (server.address() as net.AddressInfo).port
          server.close(() => resolve(port))
        })
      })
      const base = { host_process_bind: true, allow_tcp_bind: true, tcp_allowlist: [{ host: '127.0.0.1', port: closed }] }
      const env = await startAgent({ stream_bind: base, stream_bindings: [hostProc('unreachable', closed), hostProc('waiting', open.port)] })
      await waitFor(() => (env.binding('unreachable')?.attempts ?? 0) >= 1 && (env.binding('waiting')?.attempts ?? 0) >= 1)
      const attempts = env.binding('unreachable')!.attempts

      env.save({ stream_bind: { ...base, tcp_allowlist: [...base.tcp_allowlist, { host: '127.0.0.1', port: open.port }] } })
      await waitFor(() => env.binding('waiting')?.status === 'active', 300)
      expect(env.binding('unreachable')?.attempts).toBe(attempts)
    })

    it('a stream waiting to reconnect keeps its wait across an unrelated stream_bind change', async () => {
      const sink = await tcpSink()
      const file = join(mkdtempSync(join(tmpdir(), 'adf-stream-reconnect-')), 'runs')
      const allow = { host_process_bind: true, allow_tcp_bind: true, tcp_allowlist: [{ host: '127.0.0.1', port: sink.port }] }
      const declaration: StreamBindingDeclaration = {
        id: 'r',
        reconnect: true,
        a: { kind: 'process', isolation: 'host', command: [process.execPath, '-e', `require('fs').appendFileSync(${JSON.stringify(file)}, 'run\\n')`] },
        b: { kind: 'tcp', host: '127.0.0.1', port: sink.port },
      }
      const env = await startAgent({ stream_bind: allow, stream_bindings: [declaration] })
      await waitFor(() => existsSync(file) && env.binding('r')?.status === 'pending')
      env.save({ stream_bind: { ...allow, tcp_allowlist: [...allow.tcp_allowlist, { host: '127.0.0.1', port: 1 }] } })
      await sleep(400)
      expect(readFileSync(file, 'utf-8')).toBe('run\n')
    })
  })
})

/** Has a latency budget, so it runs alone (scripts/timing-tests.mjs). */
export const reopensAtOnce = () => describe('stream bindings follow config saves', () => {
  it('owner save removing host_process_bind closes the stream and ends the process; restoring reopens it', async () => {
    const sink = await tcpSink()
    const env = await startAgent({
      stream_bind: { host_process_bind: true, allow_tcp_bind: true, tcp_allowlist: [{ host: '127.0.0.1', port: sink.port }] },
      stream_bindings: [hostProc('proc', sink.port, 'process.stdout.write(String(process.pid) + "\\n"); setInterval(() => {}, 1000)')],
    })
    await waitFor(() => env.binding('proc')?.status === 'active' && sink.data().includes('\n'))
    const pid = Number(sink.data().trim())
    expect(alive(pid)).toBe(true)

    env.save({ stream_bind: { allow_tcp_bind: true, tcp_allowlist: [{ host: '127.0.0.1', port: sink.port }] } })
    expect(env.binding('proc')?.status).toBe('pending')
    // The 0 ms retry fails on the permission check and records why.
    await waitFor(() => /Host process stream binding is not enabled/.test(env.binding('proc')?.last_error ?? ''))
    await waitFor(() => !alive(pid))

    // Let a failed retry push the backoff out, then grant again: it reopens at once.
    await sleep(1200)
    const t0 = Date.now()
    env.save({ stream_bind: { host_process_bind: true, allow_tcp_bind: true, tcp_allowlist: [{ host: '127.0.0.1', port: sink.port }] } })
    await waitFor(() => env.binding('proc')?.status === 'active')
    expect(Date.now() - t0).toBeLessThan(500)
  })
})
