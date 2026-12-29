import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('electron', () => ({
  app: { getPath: () => join(tmpdir(), `adf-send-lists-${process.pid}`), on: () => {}, getName: () => 't', getVersion: () => '0' },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() },
  shell: { openExternal: async () => {} },
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
  BrowserWindow: class {},
  dialog: {},
}))

const middleware = vi.hoisted(() => ({ rewrite: null as null | ((ctx: never) => unknown), runs: 0 }))
vi.mock('../../src/main/services/middleware-executor', () => ({
  executeMiddlewareChain: async (_refs: unknown, input: { data: never }, schema: ZodType) => {
    middleware.runs++
    if (!middleware.rewrite) return { data: input.data }
    const { success, data } = schema.safeParse(middleware.rewrite(structuredClone(input.data)))
    return success ? { data } : { rejected: { code: 500, reason: 'Middleware failed' } }
  },
}))

import type { ZodType } from 'zod'
import { createHeadlessAgent, MockLLMProvider } from '../../src/main/runtime/headless'
import { MeshManager } from '../../src/main/runtime/mesh-manager'
import { AgentNetworks } from '../../src/main/services/agent-network'
import type { AgentConfig, EgressContext } from '../../src/shared/types/adf-v02.types'
import type { SendMessageTool } from '../../src/main/tools/built-in/msg-send.tool'

const LISTED = 'did:key:zListed'
const OTHER = 'did:key:zOther'
const NO_DID = "Recipient DID not available; cannot evaluate sender's allow/block list. Pass the agent's DID as recipient."
const BLOCKED = "Recipient is blocked by sender's allow/block list"

// Several agents per test.
vi.setConfig({ testTimeout: 30_000 })

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  middleware.rewrite = null
  middleware.runs = 0
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type Messaging = Partial<NonNullable<AgentConfig['messaging']>>

/** agent-1 with the given lists, and an inbox on "another runtime" that counts what reaches it. */
async function setup(lists: Messaging, opts: { outbox?: boolean } = {}) {
  const received: Array<{ to: string; payload: { content: string } }> = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => { received.push(JSON.parse(body)); res.writeHead(202); res.end('{}') })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  cleanups.push(() => { server.closeAllConnections(); server.close() })
  const address = `http://127.0.0.1:${(server.address() as { port: number }).port}/agents/peer/inbox`

  const networks = new AgentNetworks()
  const dir = mkdtempSync(join(tmpdir(), 'adf-send-lists-'))
  const filePath = join(dir, 'agent-1.adf')
  const agent = createHeadlessAgent({
    networks, filePath, name: 'agent-1', provider: new MockLLMProvider(),
    createOptions: { handle: 'agent-1', messaging: { mode: 'proactive', visibility: 'localhost', receive: true, ...lists } as never },
  })
  const mesh = new MeshManager([dir], networks)
  mesh.enableMesh()
  const base = agent.workspace.getAgentConfig()
  const config = opts.outbox ? { ...base, security: { ...base.security, middleware: { outbox: [{ lambda: 'lib/out.js:onSend' }] } } } as AgentConfig : base
  mesh.registerServableAgent(filePath, config, agent.registry, agent.workspace, agent.executor, {} as never, {} as never, null)
  cleanups.push(() => { mesh.unregisterAgent(filePath); agent.dispose() })
  const { workspace } = agent
  const send = (recipient: string, to: string | undefined = address, attachments?: string[]) =>
    mesh.sendMessage(filePath, recipient, to, 'hello', undefined, undefined, undefined, attachments)
  /** Nothing left this runtime and nothing says that it did. */
  const expectNothingSent = () => {
    expect(received).toEqual([])
    expect(workspace.getOutbox()).toEqual([])
  }
  return { mesh, filePath, workspace, address, received, send, expectNothingSent, tool: agent.registry.get('msg_send') as SendMessageTool }
}

describe("the sender's allow and block lists on a send to another runtime", () => {
  it('without lists every recipient is sent to, with or without a DID', async () => {
    for (const lists of [{}, { allow_list: [], block_list: [] }]) {
      const { send, received } = await setup(lists)
      expect((await send(OTHER)).success).toBe(true)
      expect((await send('peer')).success).toBe(true)
      expect(received).toHaveLength(2)
    }
  })

  it('refuses a DID that is not on the allow list, and one that is on the block list', async () => {
    for (const lists of [{ allow_list: [LISTED] }, { block_list: [OTHER] }]) {
      const { send, received, expectNothingSent } = await setup(lists)
      expect(await send(OTHER)).toEqual({ success: false, error: BLOCKED })
      expectNothingSent()
      expect((await send(LISTED)).success).toBe(true)
      expect(received).toHaveLength(1)
    }
  })

  it('a fragment, a query, a path or white space does not make it another DID', async () => {
    const blocked = await setup({ block_list: [OTHER] })
    for (const written of [`${OTHER}#key-1`, `${OTHER}?v=1`, `${OTHER}/inbox`, `${OTHER} `]) {
      expect(await blocked.send(written)).toEqual({ success: false, error: BLOCKED })
    }
    blocked.expectNothingSent()
    const listed = await setup({ block_list: [` ${OTHER}#key-1`] })
    expect(await listed.send(OTHER)).toEqual({ success: false, error: BLOCKED })
    expect((await (await setup({ allow_list: [LISTED] })).send(`${LISTED}#key-1`)).success).toBe(true)
  })

  it('refuses a recipient whose DID is not known', async () => {
    for (const lists of [{ allow_list: [LISTED] }, { block_list: [OTHER] }]) {
      const { send, expectNothingSent } = await setup(lists)
      expect(await send('peer')).toEqual({ success: false, error: NO_DID })
      expectNothingSent()
    }
  })

  it('an attachment of a refused message is not read', async () => {
    const { send, workspace, expectNothingSent } = await setup({ allow_list: [LISTED] })
    const read = vi.spyOn(workspace, 'readFileBuffer')
    workspace.writeFile('a.txt', 'secret')
    expect(await send(OTHER, undefined, ['a.txt'])).toEqual({ success: false, error: BLOCKED })
    expect(read).not.toHaveBeenCalled()
    expectNothingSent()
  })

  it('a reply through msg_send follows the DID of the parent message', async () => {
    const { workspace, address, received, tool } = await setup({ block_list: [OTHER] })
    const reply = async (from: string) => {
      const parent_id = workspace.addToInbox({ from, content: 'hi', reply_to: address, received_at: Date.now(), status: 'unread', source: 'mesh' } as never)
      return tool.execute({ parent_id, content: 'answer' }, workspace)
    }
    expect(await reply(LISTED)).toMatchObject({ isError: false })
    expect(await reply(OTHER)).toEqual({ content: BLOCKED, isError: true })
    expect(await reply('peer')).toEqual({ content: NO_DID, isError: true })
    expect(received.map(m => m.to)).toEqual([LISTED])
  })

  it('channel recipients have no DID and are sent as before, also as a reply', async () => {
    const { mesh, filePath, workspace, tool } = await setup({ allow_list: [LISTED] })
    const sent: string[] = []
    mesh.setAdapterManager(filePath, {
      isConnected: () => true, getStatus: () => 'connected', getAdapter: () => null,
      send: async (type: string, message: { recipientId: string }) => { sent.push(`${type}:${message.recipientId}`); return { success: true } },
    } as never)
    expect(await mesh.sendMessage(filePath, 'telegram:123', undefined, 'hello')).toMatchObject({ success: true })
    const parent_id = workspace.addToInbox({ from: 'telegram:7', content: 'hi', received_at: Date.now(), status: 'unread', source: 'telegram', source_context: { chat_id: 7 } } as never)
    expect(await tool.execute({ parent_id, content: 'answer' }, workspace)).toMatchObject({ isError: false })
    expect(sent).toEqual(['telegram:123', 'telegram:7'])
  })
})

describe('with an outbox middleware', () => {
  const to = (did: string) => (ctx: EgressContext) => { ctx.message.to = did; return ctx }

  it('a handle that the middleware resolves is checked by the resolved DID', async () => {
    const { send, received, expectNothingSent } = await setup({ allow_list: [LISTED] }, { outbox: true })
    middleware.rewrite = to(OTHER) as never
    expect(await send('peer')).toEqual({ success: false, error: BLOCKED })
    middleware.rewrite = null
    expect(await send('peer')).toEqual({ success: false, error: NO_DID })
    expectNothingSent()
    middleware.rewrite = to(LISTED) as never
    expect((await send('peer')).success).toBe(true)
    expect(received.map(m => m.to)).toEqual([LISTED])
  })

  it('it cannot change a listed recipient to one that is not listed, and does not run for a refused DID', async () => {
    const { send, expectNothingSent } = await setup({ allow_list: [LISTED] }, { outbox: true })
    middleware.rewrite = to(OTHER) as never
    expect(await send(LISTED)).toEqual({ success: false, error: BLOCKED })
    expect(middleware.runs).toBe(1)
    expect(await send(OTHER)).toEqual({ success: false, error: BLOCKED })
    expect(middleware.runs).toBe(1)
    expectNothingSent()
  })

  /** A second agent on this runtime. */
  function localPeer(mesh: MeshManager, did: string, handle = 'agent-2') {
    const filePath = join(mkdtempSync(join(tmpdir(), 'adf-send-lists-')), `${handle}.adf`)
    const agent = createHeadlessAgent({
      networks: new AgentNetworks(), filePath, name: handle, provider: new MockLLMProvider(),
      createOptions: { handle, messaging: { mode: 'proactive', visibility: 'localhost', receive: true } as never },
    })
    agent.workspace.getDatabase().setMeta('adf_did', did)
    mesh.registerServableAgent(filePath, agent.workspace.getAgentConfig(), agent.registry, agent.workspace, agent.executor)
    cleanups.push(() => { mesh.unregisterAgent(filePath); agent.dispose() })
    return agent.workspace
  }

  it('a changed recipient is not sent to over the connection of the previous one', async () => {
    const { mesh, send, received, workspace } = await setup({}, { outbox: true })
    const overWs: string[] = []
    mesh.setWsConnectionManager({
      findConnectionByDid: (_file: string, did: string) => did === LISTED ? 'connection-1' : null, needsUpdate: () => false, unregisterAgent: () => {},
      send: async (_id: string, body: string) => { overWs.push(JSON.parse(body).to); return { success: true } },
    } as never)
    middleware.rewrite = to(OTHER) as never
    expect((await send(LISTED)).success).toBe(true)
    expect(overWs).toEqual([])
    expect(received.map(m => m.to)).toEqual([OTHER])
    // and the connection of the new one is used
    middleware.rewrite = to(LISTED) as never
    expect((await send(OTHER)).success).toBe(true)
    expect(overWs).toEqual([LISTED])
    expect(workspace.getOutbox().map(m => m.to).sort()).toEqual([LISTED, OTHER])
  })

  it('it cannot select a transport or a connection', async () => {
    const { send, received } = await setup({}, { outbox: true })
    middleware.rewrite = ((ctx: EgressContext) => { ctx.transport = { ...ctx.transport, method: 'ws', connection_id: 'connection-9' }; return ctx }) as never
    expect((await send(OTHER)).success).toBe(true)
    expect(received).toHaveLength(1)
  })

  it('a recipient on this runtime can be changed to one on another runtime, with the attachment', async () => {
    const { mesh, address, send, received, workspace } = await setup({}, { outbox: true })
    const second = localPeer(mesh, LISTED)
    workspace.writeFile('a.txt', 'text of the file')
    middleware.rewrite = ((ctx: EgressContext) => { ctx.message.to = OTHER; ctx.transport.address = address; return ctx }) as never
    expect((await send(LISTED, 'http://agent-2.invalid/inbox', ['a.txt'])).success).toBe(true)
    expect(second.getInbox()).toEqual([])
    expect(received.map(m => m.to)).toEqual([OTHER])
    const [file] = (received[0].payload as unknown as { attachments: Array<{ data: string }> }).attachments
    expect(Buffer.from(file.data, 'base64').toString()).toBe('text of the file')
  })

  it('an invalid result is refused, and nothing is sent', async () => {
    const { send, expectNothingSent } = await setup({}, { outbox: true })
    const invalid: Array<(ctx: EgressContext) => unknown> = [
      () => 'text', () => [], () => ({}),
      ({ message: _message, ...ctx }) => ctx,
      ctx => ({ ...ctx, message: { ...ctx.message, to: undefined } }),
      ctx => ({ ...ctx, message: { ...ctx.message, to: 7 } }),
      ctx => ({ ...ctx, message: { ...ctx.message, payload: null } }),
      ctx => ({ ...ctx, message: { ...ctx.message, payload: { ...ctx.message.payload, attachments: [null] } } }),
      ({ transport: _transport, ...ctx }) => ctx,
      ctx => ({ ...ctx, transport: { ...ctx.transport, address: 7 } }),
    ]
    for (const result of invalid) {
      middleware.rewrite = result as never
      expect(await send(OTHER)).toEqual({ success: false, error: 'Outbox middleware rejected: Middleware failed' })
    }
    expectNothingSent()
  })

  it('and the reverse; the lists of both sides are checked for the changed recipient', async () => {
    const { mesh, send, received, expectNothingSent, filePath } = await setup({}, { outbox: true })
    const second = localPeer(mesh, LISTED)
    middleware.rewrite = to(LISTED) as never
    const lists = (file: string) => mesh.getServableAgents().find(a => a.filePath === file)!.config.messaging!
    lists(second.getFilePath()).allow_list = [OTHER]
    expect((await send('peer')).error).toMatch(/recipient's allow\/block list/)
    lists(second.getFilePath()).allow_list = []
    lists(filePath).block_list = [LISTED]
    expect(await send('peer')).toEqual({ success: false, error: BLOCKED })
    expect(second.getInbox()).toEqual([])
    expectNothingSent()
    lists(filePath).block_list = []
    expect((await send('peer')).success).toBe(true)
    expect(second.getInbox()).toHaveLength(1)
    expect(received).toEqual([])
  })
})
