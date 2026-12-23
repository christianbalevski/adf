import net from 'node:net'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket, { WebSocketServer } from 'ws'
import { afterEach, describe, expect, it } from 'vitest'

import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { AgentRuntimeBuilder } from '../../../src/main/runtime/agent-runtime-builder'
import { createHeadlessAgent, MockLLMProvider } from '../../../src/main/runtime/headless'
import { WsConnectionManager, type WsManagerDelegate } from '../../../src/main/services/ws-connection-manager'
import type { SysUpdateConfigTool } from '../../../src/main/tools/built-in/sys-update-config.tool'
import type { AgentConfig, StreamBindingDeclaration } from '../../../src/shared/types/adf-v02.types'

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
  const manager = new WsConnectionManager(delegate)
  cleanups.push(() => manager.stopAll())
  return manager
}

async function startAgent(patch: Partial<AgentConfig>, ws: WsConnectionManager | null = null) {
  const dir = mkdtempSync(join(tmpdir(), 'adf-stream-live-'))
  const filePath = join(dir, 'agent.adf')
  createHeadlessAgent({ filePath, name: 'agent', provider: new MockLLMProvider() }).dispose()
  const workspace = AdfWorkspace.open(filePath)
  workspace.setAgentConfig({ ...workspace.getAgentConfig(), ...patch })
  const config = workspace.getAgentConfig()
  const agent = await new AgentRuntimeBuilder({ wsConnectionManager: ws ?? undefined })
    .build({ workspace, filePath, config, provider: new MockLLMProvider() })
  cleanups.push(() => agent.disposeAsync())
  const manager = agent.streamBindingManager!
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

describe('stream bindings follow config saves', () => {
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
    expect(env.binding('proc')?.last_error).toMatch(/Host process stream binding is not enabled/)
    await waitFor(() => !alive(pid))

    // Let a failed retry push the backoff out, then grant again: it reopens at once.
    await sleep(1200)
    const t0 = Date.now()
    env.save({ stream_bind: { host_process_bind: true, allow_tcp_bind: true, tcp_allowlist: [{ host: '127.0.0.1', port: sink.port }] } })
    await waitFor(() => env.binding('proc')?.status === 'active')
    expect(Date.now() - t0).toBeLessThan(500)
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
    expect(env.binding('one')?.last_error).toMatch(/not allow-listed/)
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
    const a = await env.manager.bind({ a: hostProc('x', one.port).a, b: { kind: 'tcp', host: '127.0.0.1', port: one.port } })
    const b = await env.manager.bind({ a: hostProc('y', two.port).a, b: { kind: 'tcp', host: '127.0.0.1', port: two.port } })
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
    const opening = env.manager.bind({ a: { kind: 'tcp', host: '127.0.0.1', port: sink.port }, b: hostProc('x', sink.port).a })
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
})
