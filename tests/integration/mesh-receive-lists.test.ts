import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('electron', () => ({
  app: { getPath: () => join(tmpdir(), `adf-receive-lists-${process.pid}`), on: () => {}, getName: () => 't', getVersion: () => '0' },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() },
  shell: { openExternal: async () => {} },
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
  BrowserWindow: class {},
  dialog: {},
}))

import { createHeadlessAgent, MockLLMProvider } from '../../src/main/runtime/headless'
import { MeshManager } from '../../src/main/runtime/mesh-manager'
import { AgentNetworks } from '../../src/main/services/agent-network'
import type { AgentConfig, AlfMessage } from '../../src/shared/types/adf-v02.types'

const LISTED = 'did:key:zListed'
const OTHER = 'did:key:zOther'

// Several agents per test.
vi.setConfig({ testTimeout: 30_000 })

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** A recipient with the given lists and a sender on the same runtime. */
function setup(lists: Partial<NonNullable<AgentConfig['messaging']>>, senderDid: string | null) {
  const networks = new AgentNetworks()
  const dir = mkdtempSync(join(tmpdir(), 'adf-receive-lists-'))
  const mesh = new MeshManager([dir], networks)
  mesh.enableMesh()
  const add = (handle: string, messaging: object, did: string | null) => {
    const filePath = join(dir, `${handle}.adf`)
    const agent = createHeadlessAgent({
      networks, filePath, name: handle, provider: new MockLLMProvider(),
      createOptions: { handle, messaging: { mode: 'proactive', visibility: 'localhost', receive: true, ...messaging } as never },
    })
    const db = agent.workspace.getDatabase()
    if (did) db.setMeta('adf_did', did)
    else db.deleteMeta('adf_did')
    const base = agent.workspace.getAgentConfig()
    // Unsigned messages: the lists are what is tested.
    const config = { ...base, security: { ...base.security, level: 0, allow_unsigned: true } } as AgentConfig
    agent.workspace.setAgentConfig(config)
    mesh.registerServableAgent(filePath, config, agent.registry, agent.workspace, agent.executor)
    cleanups.push(() => { mesh.unregisterAgent(filePath); agent.dispose() })
    return { filePath, workspace: agent.workspace }
  }
  const to = add('agent-2', lists, 'did:key:zRecipient')
  const from = add('agent-1', {}, senderDid)
  const address = 'http://agent-2.invalid/inbox' // not used: the DID is on this runtime
  return {
    mesh, to,
    inbox: () => to.workspace.getInbox().map(m => m.from),
    /** The same sender by each way in: another runtime, msg_send on this runtime, the message bus. */
    remote: (sender: string) => mesh.processIngressMessage(to.filePath, {
      version: '0.1', network: 'devnet', id: 'm-1', timestamp: '2026-10-21T00:00:00Z', from: sender, to: 'did:key:zRecipient',
      reply_to: 'http://agent-3.invalid/inbox', payload: { content: 'hello', content_type: 'text/plain', sent_at: '2026-10-21T00:00:00Z' },
    } as AlfMessage),
    local: () => mesh.sendMessage(from.filePath, 'did:key:zRecipient', address, 'hello'),
    outbox: () => from.workspace.getOutbox(),
    bus: () => mesh.handleIncomingMessage(to.filePath, { id: 'b', from: from.filePath, to: [to.filePath], channel: [], type: 'message', content: 'hello', timestamp: 1 } as never, true),
  }
}

describe("the recipient's allow and block lists", () => {
  it('without lists a sender without a DID is received', async () => {
    const t = setup({}, null)
    expect(await t.remote('peer')).toMatchObject({ success: true })
    expect(await t.local()).toMatchObject({ success: true })
    t.bus()
    expect(t.inbox()).toHaveLength(3)
  })

  it.each([['block list', { block_list: [OTHER] }], ['allow list', { allow_list: [LISTED] }]])('with an %s a sender without a DID is refused', async (_name, lists) => {
    const t = setup(lists, null)
    expect(await t.remote('peer')).toEqual({ success: false, error: 'Sender DID not available; cannot evaluate allow/block list', statusCode: 400 })
    expect(await t.local()).toEqual({ success: false, error: "Sender DID not available; cannot evaluate recipient's allow/block list" })
    t.bus()
    expect(t.inbox()).toEqual([])
    expect(t.outbox()).toEqual([])
  })

  it.each([['block list', { block_list: [OTHER] }], ['allow list', { allow_list: [LISTED] }]])('with an %s the DID decides', async (_name, lists) => {
    const listed = setup(lists, LISTED)
    expect(await listed.remote(LISTED)).toMatchObject({ success: true })
    expect(await listed.local()).toMatchObject({ success: true })
    listed.bus()
    expect(listed.inbox()).toEqual([LISTED, LISTED, LISTED])
    const other = setup(lists, OTHER)
    expect(await other.remote(OTHER)).toEqual({ success: false, error: 'Sender blocked by allow/block list', statusCode: 403 })
    expect(await other.local()).toEqual({ success: false, error: "Sender is blocked by recipient's allow/block list" })
    other.bus()
    expect(other.inbox()).toEqual([])
  })

  it('a fragment or white space does not make it another DID', async () => {
    const t = setup({ block_list: [OTHER] }, null)
    for (const written of [`${OTHER}#key-1`, `${OTHER} `]) expect(await t.remote(written)).toMatchObject({ success: false, statusCode: 403 })
    expect(t.inbox()).toEqual([])
  })

  it('the list checks the DID that an unsigned message names; with require_signature it is refused', async () => {
    const t = setup({ allow_list: [LISTED] }, null)
    expect(await t.remote(LISTED)).toMatchObject({ success: true })
    t.mesh.getServableAgent('agent-2')!.config.security.require_signature = true
    expect(await t.remote(LISTED)).toMatchObject({ success: false, statusCode: 403 })
    expect(t.inbox()).toEqual([LISTED])
  })

  it("the owner's messages are not checked", () => {
    const t = setup({ allow_list: [LISTED] }, null)
    expect(t.mesh.deliverOwnerMessage(t.to.filePath, 'hello', 'owner')).toMatchObject({ success: true })
    expect(t.inbox()).toEqual(['owner'])
  })
})
