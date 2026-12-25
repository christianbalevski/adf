/**
 * What runs after a message is stored or sent (its trigger, its events, its
 * outbox status) can fail; the message is delivered all the same. Reported as a
 * failure, the sender would send it again and the recipient have it twice.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { assembleAgent } from '../../../src/main/runtime/assemble-agent'
import { createHeadlessAgent, MockLLMProvider, type HeadlessAgent } from '../../../src/main/runtime/headless'
import { MeshManager } from '../../../src/main/runtime/mesh-manager'
import { AgentNetworks } from '../../../src/main/services/agent-network'
import { ChannelAdapterManager } from '../../../src/main/services/channel-adapter-manager'
import { ToolRegistry } from '../../../src/main/tools/tool-registry'
import type { AlfMessage } from '../../../src/shared/types/adf-v02.types'
import type { AdapterContext } from '../../../src/shared/types/channel-adapter.types'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
})

const PEER = 'did:key:zPeer'
const fail = (): never => { throw new Error('trigger broke') }

function agentIn(dir: string, name: string): { filePath: string; agent: HeadlessAgent } {
  const filePath = join(dir, `${name}.adf`)
  const agent = createHeadlessAgent({
    networks: new AgentNetworks(), filePath, name, provider: new MockLLMProvider(),
    createOptions: { handle: name, start_in_state: 'idle', messaging: { mode: 'proactive', visibility: 'localhost', receive: true } as never },
  })
  cleanups.push(() => agent.dispose())
  return { filePath, agent }
}

/** agent-1 sends, agent-2 receives; the on_inbox trigger of agent-2 throws. */
function pair() {
  const dir = mkdtempSync(join(tmpdir(), 'adf-after-delivery-'))
  const mesh = new MeshManager([dir], new AgentNetworks())
  mesh.enableMesh()
  const [from, to] = [agentIn(dir, 'agent-1'), agentIn(dir, 'agent-2')]
  const onInbox = vi.spyOn(to.agent.triggerEvaluator, 'onInbox').mockImplementation(fail)
  for (const { filePath, agent } of [from, to]) {
    mesh.registerServableAgent(filePath, agent.workspace.getAgentConfig(), agent.registry, agent.workspace, agent.executor, null, null, agent.triggerEvaluator)
    cleanups.push(() => mesh.unregisterAgent(filePath))
  }
  const send = (address = 'http://127.0.0.1:7295/agents/agent-2/inbox', recipient = PEER) => mesh.sendMessage(from.filePath, recipient, address, 'hello')
  return { mesh, from, to, onInbox, send }
}

/** An agent as a host assembles it, with its channels. */
function assembled() {
  const workspace = AdfWorkspace.create(join(mkdtempSync(join(tmpdir(), 'adf-after-delivery-')), 'agent-1.adf'), { name: 'agent-1', start_in_state: 'active' })
  const adapters = new ChannelAdapterManager()
  const agent = assembleAgent({
    networks: new AgentNetworks(), profile: 'daemon', workspace, config: workspace.getAgentConfig(),
    provider: new MockLLMProvider(), registry: new ToolRegistry(), adapterManager: adapters,
  })
  cleanups.push(() => agent.disposeAsync({ mode: 'immediate' }))
  return { agent, workspace, adapters }
}

const failures = (workspace: AdfWorkspace) => workspace.getLogs(100).filter(row => row.event === 'after_delivery_failed')
const steps = (workspace: AdfWorkspace) => failures(workspace).map(row => row.target)
const inbox = (workspace: AdfWorkspace) => workspace.getInbox().map(row => [row.id, row.content])

describe('a message in the inbox is delivered, whatever its trigger does', () => {
  it('to an agent on this runtime: sent once, and the log of the recipient names the message and the error', async () => {
    const { mesh, from, to, send } = pair()
    const events: string[] = []
    mesh.on('inbox_updated', () => events.push('inbox_updated'))
    mesh.on('mesh_event', event => events.push(event.type))
    const result = await send()
    expect(result).toEqual({ success: true, messageId: expect.any(String) })
    expect(inbox(to.agent.workspace)).toEqual([[result.messageId, 'hello']])
    expect(from.agent.workspace.getOutbox().map(row => row.status)).toEqual(['delivered'])
    expect(events).toEqual(['inbox_updated', 'message_routed'])
    const [row] = failures(to.agent.workspace)
    expect(row).toMatchObject({ level: 'error', target: 'on_inbox', message: expect.stringContaining('trigger broke') })
    expect(JSON.stringify(row.data)).toContain(result.messageId!)
    expect(JSON.stringify(row.data)).toContain('after-delivery.test')
  })

  it('from another runtime', async () => {
    const { mesh, to } = pair()
    const message: AlfMessage = {
      version: '0.1', network: 'devnet', id: 'm-1', timestamp: '2026-10-21T00:00:00Z', from: PEER,
      to: to.agent.workspace.getDid()!, reply_to: 'http://192.168.1.30:7295/agents/agent-3/inbox',
      payload: { content: 'hello', content_type: 'text/plain', sent_at: '2026-10-21T00:00:00Z' },
    }
    const updated = vi.fn()
    mesh.on('inbox_updated', updated)
    const result = await mesh.processIngressMessage(to.filePath, message)
    expect(result).toEqual({ success: true, messageId: expect.any(String) })
    expect(inbox(to.agent.workspace)).toEqual([[result.messageId, 'hello']])
    expect(updated).toHaveBeenCalledTimes(1)
    expect(steps(to.agent.workspace)).toEqual(['on_inbox'])
  })

  it('from the owner, also when its entry in the loop fails: the woken loop writes it instead', () => {
    const { mesh, to, onInbox } = pair()
    expect(mesh.deliverOwnerMessage(to.filePath, 'hello', 'did:owner')).toMatchObject({ success: true })
    expect(onInbox.mock.lastCall![2]).toMatchObject({ loopSeq: expect.any(Number), preAppendedLoop: 'main' })
    vi.spyOn(to.agent.workspace, 'forLoop').mockImplementation(fail)
    expect(mesh.deliverOwnerMessage(to.filePath, 'again', 'did:owner')).toMatchObject({ success: true })
    expect(onInbox.mock.lastCall![2]).not.toHaveProperty('preAppendedLoop')
    expect(steps(to.agent.workspace).sort()).toEqual(['loop entry', 'on_inbox', 'on_inbox'])
  })

  it('from the message bus', () => {
    const { mesh, from, to } = pair()
    mesh.handleIncomingMessage(to.filePath, { id: 'b', from: from.filePath, to: [to.filePath], channel: [], type: 'message', content: 'hello', timestamp: 1 } as never, true)
    expect(inbox(to.agent.workspace)).toHaveLength(1)
    expect(steps(to.agent.workspace)).toEqual(['on_inbox'])
  })

  it('from a channel, before and after the start of the agent: the adapter is told that it was taken in', async () => {
    const { agent, workspace, adapters } = assembled()
    vi.spyOn(agent.triggerEvaluator, 'onInbox').mockImplementation(fail)
    let ingest!: AdapterContext['ingest']
    await adapters.startAdapter('telegram', () => ({
      start: async (ctx: AdapterContext) => { ingest = ctx.ingest }, stop: async () => {}, status: () => 'connected',
    }) as never, { enabled: true }, workspace)
    const early = ingest({ sender: '1', payload: 'early' })
    await agent.start()
    const late = ingest({ sender: '1', payload: 'late' })
    expect(inbox(workspace).sort()).toEqual([[early, 'early'], [late, 'late']].sort())
    expect(steps(workspace)).toEqual(['on_inbox', 'on_inbox'])
    await adapters.stopAll()
  })

  it('stored while the agent was off: one row whose trigger fails stops neither the others nor the start turn', async () => {
    const { agent, workspace } = assembled()
    for (const from of ['a', 'b']) workspace.addToInbox({ from, content: 'hello', source: 'mesh', received_at: 1, status: 'unread' })
    const onInbox = vi.spyOn(agent.triggerEvaluator, 'onInbox').mockImplementation(fail)
    vi.spyOn(agent.executor, 'executeTurn').mockResolvedValue(undefined)
    await agent.start()
    expect(await agent.dispatchStartup()).toBe(true)
    expect(onInbox).toHaveBeenCalledTimes(2)
    expect(steps(workspace)).toEqual(['on_inbox', 'on_inbox'])
  })
})

describe('an event or the outbox status that fails', () => {
  it('does not make the message fail, nor stop the trigger', async () => {
    const { mesh, from, to, onInbox, send } = pair()
    onInbox.mockImplementation(() => {})
    cleanups.push(() => mesh.removeAllListeners())
    mesh.on('inbox_updated', fail)
    mesh.on('mesh_event', fail)
    vi.spyOn(from.agent.workspace, 'updateOutboxStatus').mockImplementation(fail)
    expect(await send()).toMatchObject({ success: true })
    expect(onInbox).toHaveBeenCalledTimes(1)
    expect(steps(to.agent.workspace)).toEqual(['inbox_updated'])
    expect(steps(from.agent.workspace).sort()).toEqual(['mesh_event', 'outbox status'])
  })

  it('to a peer over HTTP, or over a WebSocket: it is not sent a second time', async () => {
    const { mesh, from, send } = pair()
    let posts = 0
    const server = createServer((req, res) => { posts++; req.resume(); res.writeHead(202, { 'content-type': 'application/json' }); res.end('{"message_id":"in-1"}') })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    cleanups.push(() => { server.closeAllConnections(); server.close() })
    const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/inbox`
    vi.spyOn(from.agent.workspace, 'updateOutboxDeliveryFull').mockImplementation(fail)
    expect(await send(address)).toEqual({ success: true, messageId: 'in-1', statusCode: 202 })
    const overSocket = vi.fn(async () => ({ success: true }))
    mesh.setWsConnectionManager({ findConnectionByDid: () => 'c1', needsUpdate: () => false, send: overSocket, unregisterAgent: () => {} } as never)
    expect(await send(address)).toMatchObject({ success: true })
    expect([posts, overSocket.mock.calls.length]).toEqual([1, 1])
    expect(steps(from.agent.workspace)).toEqual(['outbox status', 'outbox status'])
  })

  it('on a channel: what the platform took is not sent again', async () => {
    const { mesh, from, send } = pair()
    const sent = vi.fn(async () => ({ success: true, sourceMeta: { message_id: 7 } }))
    mesh.setAdapterManager(from.filePath, { isConnected: () => true, registerDelivery: fail, send: sent } as never)
    vi.spyOn(from.agent.workspace, 'updateOutboxStatus').mockImplementation(fail)
    expect(await send(undefined, 'telegram:1')).toMatchObject({ success: true })
    expect(sent).toHaveBeenCalledTimes(1)
    expect(steps(from.agent.workspace).sort()).toEqual(['outbox metadata', 'outbox status'])
  })
})

it('a failure before the message is stored is still a failed delivery', async () => {
  const { from, to, onInbox, send } = pair()
  vi.spyOn(to.agent.workspace, 'addToInbox').mockImplementation(fail)
  expect(await send()).toMatchObject({ success: false, error: expect.stringContaining('trigger broke') })
  expect(from.agent.workspace.getOutbox().map(row => row.status)).toEqual(['failed'])
  expect(onInbox).not.toHaveBeenCalled()
  expect(failures(to.agent.workspace)).toEqual([])
})
