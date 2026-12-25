import { AgentNetworks } from '../../src/main/services/agent-network'
import { describe, expect, it, vi, afterEach } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'

vi.mock('electron', () => {
  const dir = join(tmpdir(), `adf-inline-att-${process.pid}`)
  return {
    app: { getPath: () => dir, on: () => {}, getName: () => 'adf-inline-att-test', getVersion: () => '0.0.0-test' },
    safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s, 'utf-8'), decryptString: (b: Buffer) => b.toString('utf-8') },
    shell: { openExternal: async () => {} },
    ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
    BrowserWindow: class {},
    dialog: {},
  }
})

import { createHeadlessAgent, MockLLMProvider } from '../../src/main/runtime/headless'
import { MeshManager } from '../../src/main/runtime/mesh-manager'
import { MeshServer } from '../../src/main/services/mesh-server'
import { CodeSandboxService } from '../../src/main/runtime/code-sandbox'
import { MAX_INLINE_ATTACHMENT_BYTES } from '../../src/main/services/mesh-limits'
import type { AlfMessage, Visibility } from '../../src/shared/types/adf-v02.types'

// Each agent runs in its own MeshManager + MeshServer, so sends between them
// take the remote (HTTP) transport, not the same-runtime fast path.
async function standUp(handle: string, port: number, security?: { level: number }) {
  const dir = mkdtempSync(join(tmpdir(), `adf-inline-att-${handle}-`))
  const filePath = join(dir, `${handle}.adf`)
  const agent = createHeadlessAgent({ networks: new AgentNetworks(),
    filePath,
    name: handle,
    provider: new MockLLMProvider(),
    createOptions: {
      handle,
      messaging: { mode: 'proactive', visibility: 'localhost' as Visibility, receive: true } as never,
      ...(security && { security: security as never })
    }
  })
  const did = agent.workspace.getDid()!
  const mesh = new MeshManager([dir], new AgentNetworks())
  mesh.enableMesh()
  mesh.registerServableAgent(filePath, agent.workspace.getAgentConfig(), agent.registry, agent.workspace, agent.executor)

  const server = new MeshServer(new CodeSandboxService(), { get: (k: string) => (k === 'meshPort' ? port : undefined) })
  server.setMeshManager(mesh)
  await server.start()
  if (!server.isRunning()) throw new Error(`mesh server failed to start on ${port}`)
  const boundPort = server.getPort()
  const inboxUrl = `http://127.0.0.1:${boundPort}/agents/${handle}/inbox`

  const dispose = async () => {
    try { await server.stop() } catch { /* best-effort */ }
    try { mesh.unregisterAgent(filePath) } catch { /* best-effort */ }
    agent.dispose()
  }
  return { filePath, agent, did, mesh, inboxUrl, handle, dispose }
}

function unsignedMessage(to: string, attachments: AlfMessage['payload']['attachments'], senderAlias = 'peer'): AlfMessage {
  return {
    version: '0.1', network: 'devnet', id: `m-${Math.random().toString(36).slice(2)}`, timestamp: new Date(0).toISOString(),
    from: 'did:key:zPeerSenderDid0123456789', to, reply_to: 'http://127.0.0.1:1/agents/peer/inbox',
    payload: { content: 'see attached', content_type: 'text/plain', sent_at: new Date(0).toISOString(), sender_alias: senderAlias, attachments }
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('mesh inline attachments between runtimes', () => {
  it('sends the bytes in the signed message and imports them on arrival (1 MiB, over HTTP)', async () => {
    const recipient = await standUp('recv-att', 38941)
    const sender = await standUp('send-att', 38942)
    try {
      const bytes = randomBytes(1024 * 1024)
      sender.agent.workspace.writeFileBuffer('blob.bin', bytes, 'application/octet-stream')
      const fetchSpy = vi.spyOn(globalThis, 'fetch')

      const result = await sender.mesh.sendMessage(
        sender.filePath, recipient.did, recipient.inboxUrl, 'see attached',
        undefined, undefined, undefined, ['blob.bin']
      )
      expect(result.error).toBeUndefined()
      expect(result.statusCode).toBe(202)

      // (a) The wire message carries the bytes and is signed.
      const call = fetchSpy.mock.calls.find(c => String(c[0]) === recipient.inboxUrl)!
      const wire = JSON.parse(String((call[1] as RequestInit).body)) as AlfMessage
      const wireAtt = wire.payload.attachments![0]
      expect(wireAtt.transfer).toBe('inline')
      expect(wireAtt.size_bytes).toBe(bytes.length)
      expect(wireAtt.data).toBe(bytes.toString('base64'))
      expect(wire.signature).toBeTruthy()

      // (b) The recipient verified the signature and imported the file.
      const row = recipient.agent.workspace.getInbox()[0]
      expect(row.meta?.message_verified).toBe(true)
      const stored = row.attachments![0]
      expect(stored.transfer).toBe('imported')
      expect(stored.path).toBe('imported/send-att/blob.bin')
      expect(stored.data).toBeUndefined()
      expect(stored.size_bytes).toBe(bytes.length)
      expect(recipient.agent.workspace.readFileBuffer('imported/send-att/blob.bin')!.equals(bytes)).toBe(true)

      // Neither inbox nor outbox rows hold the base64 copy.
      const sample = bytes.subarray(0, 300).toString('base64')
      expect(JSON.stringify(row)).not.toContain(sample)
      expect(JSON.stringify(sender.agent.workspace.getOutbox())).not.toContain(sample)
    } finally {
      await sender.dispose()
      await recipient.dispose()
    }
  })

  it('rejects a signed message whose attachment bytes were altered in transit', async () => {
    const recipient = await standUp('recv-tamper', 38943)
    const sender = await standUp('send-tamper', 38944)
    try {
      sender.agent.workspace.writeFileBuffer('note.txt', Buffer.from('original'), 'text/plain')
      let captured: AlfMessage | null = null
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        captured = JSON.parse(String((init as RequestInit).body)) as AlfMessage
        return new Response(JSON.stringify({ message_id: 'x' }), { status: 202 })
      })
      await sender.mesh.sendMessage(sender.filePath, recipient.did, recipient.inboxUrl, 'hi', undefined, undefined, undefined, ['note.txt'])
      vi.restoreAllMocks()

      const tampered = captured! as AlfMessage
      tampered.payload.attachments![0].data = Buffer.from('replaced').toString('base64')
      const res = await recipient.mesh.processIngressMessage(recipient.filePath, tampered)
      expect(res.success).toBe(false)
      expect(recipient.agent.workspace.getInbox().length).toBe(0)
      expect(recipient.agent.workspace.fileExists('imported/send-tamper/note.txt')).toBe(false)
    } finally {
      await sender.dispose()
      await recipient.dispose()
    }
  })

  it('keeps the record but writes nothing when the decoded size does not match size_bytes', async () => {
    const recipient = await standUp('recv-size', 38945)
    try {
      const message = unsignedMessage(recipient.did, [{
        filename: 'short.txt', content_type: 'text/plain', transfer: 'inline',
        data: Buffer.from('abc').toString('base64'), size_bytes: 999
      }])
      const res = await recipient.mesh.processIngressMessage(recipient.filePath, message)
      expect(res.success).toBe(true)

      const stored = recipient.agent.workspace.getInbox()[0].attachments![0]
      expect(stored.skipped).toBe(true)
      expect(stored.reason).toContain('does not match size_bytes')
      expect(stored.transfer).toBe('inline')
      expect(stored.path).toBeUndefined()
      expect(stored.data).toBeUndefined()
      expect(recipient.agent.workspace.fileExists('imported/peer/short.txt')).toBe(false)
    } finally {
      await recipient.dispose()
    }
  })

  it('confines wire filenames and sender aliases to one folder under imported/', async () => {
    const recipient = await standUp('recv-path', 38946)
    try {
      const message = unsignedMessage(recipient.did, [{
        filename: '../../mind.md', content_type: 'text/markdown', transfer: 'inline',
        data: Buffer.from('# not yours').toString('base64'), size_bytes: 11
      }, {
        // `path` is a storage-side field; a wire value must never be kept.
        filename: 'ref.bin', content_type: 'application/octet-stream', transfer: 'reference',
        url: 'https://example.invalid/ref.bin', path: 'mind.md'
      } as never], '../owner')
      const res = await recipient.mesh.processIngressMessage(recipient.filePath, message)
      expect(res.success).toBe(true)

      const [imported, reference] = recipient.agent.workspace.getInbox()[0].attachments!
      expect(imported.path).toBe('imported/.._owner/mind.md')
      expect(recipient.agent.workspace.readFileBuffer('imported/.._owner/mind.md')!.toString()).toBe('# not yours')
      expect(reference.transfer).toBe('reference')
      expect(reference.path).toBeUndefined()
    } finally {
      await recipient.dispose()
    }
  })
})

describe('a message goes out with all its attachments or not at all', () => {
  const MIB = 1024 * 1024
  const send = (from: Awaited<ReturnType<typeof standUp>>, to: { did: string; inboxUrl: string }, paths: string[]) =>
    from.mesh.sendMessage(from.filePath, to.did, to.inboxUrl, 'see attached', undefined, undefined, undefined, paths)

  it('delivers every size up to the limit, whatever the limit for writing files is', async () => {
    const recipient = await standUp('recv-sizes', 38951)
    const sender = await standUp('send-sizes', 38952)
    try {
      expect(sender.agent.workspace.getAgentConfig().limits?.max_file_write_bytes ?? 5_000_000).toBeLessThan(20 * MIB)
      for (const size of [0, 20 * MIB, MAX_INLINE_ATTACHMENT_BYTES]) {
        sender.agent.workspace.writeFileBuffer(`f${size}.bin`, Buffer.alloc(size, 7))
        expect(await send(sender, recipient, [`f${size}.bin`])).toMatchObject({ success: true, statusCode: 202 })
        expect(recipient.agent.workspace.readFileBuffer(`imported/send-sizes/f${size}.bin`)?.length).toBe(size)
      }
      expect(recipient.agent.workspace.getInbox().flatMap(m => m.attachments!).some(a => a.skipped)).toBe(false)
    } finally {
      await sender.dispose()
      await recipient.dispose()
    }
  }, 60_000)

  it('fails before sending and names each file that is missing or too large, to another runtime and to a local agent', async () => {
    const recipient = await standUp('recv-whole', 38953)
    const sender = await standUp('send-whole', 38954)
    try {
      const files = sender.agent.workspace
      files.writeFileBuffer('ok.txt', Buffer.from('ok'))
      files.writeFileBuffer('big.bin', Buffer.alloc(MAX_INLINE_ATTACHMENT_BYTES + 1))
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
      for (const to of [recipient, sender]) {
        const { success, error } = await send(sender, to, ['ok.txt', 'big.bin', 'gone.txt'])
        expect(success).toBe(false)
        expect(error).toMatch(/not sent.*"big\.bin" is 26214401 bytes, over the limit of 26214400 bytes \(25 MiB\).*no setting raises it.*"gone\.txt" is not in this agent's files/)
        expect(error).not.toContain('ok.txt')
      }
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(files.getOutbox()).toEqual([])
      expect([...recipient.agent.workspace.getInbox(), ...files.getInbox()]).toEqual([])
      expect(files.fileExists('imported/send-whole/ok.txt')).toBe(false)
    } finally {
      await sender.dispose()
      await recipient.dispose()
    }
  }, 30_000)

  it('copies the files of a message to a local agent', async () => {
    const agent = await standUp('local-att', 38955)
    try {
      agent.agent.workspace.writeFileBuffer('f.bin', Buffer.alloc(6 * MIB, 1))
      agent.agent.workspace.writeFileBuffer('empty.txt', Buffer.alloc(0))
      expect((await send(agent, agent, ['f.bin', 'empty.txt'])).success).toBe(true)
      expect(agent.agent.workspace.getInbox()[0].attachments!.map(a => [a.transfer, a.size_bytes])).toEqual([['imported', 6 * MIB], ['imported', 0]])
    } finally { await agent.dispose() }
  })

  it('checks the total from the stored sizes, before a file is read, for every route', async () => {
    const recipient = await standUp('recv-total', 38961)
    const sender = await standUp('send-total', 38962)
    const sealed = await standUp('send-sealed', 38963, { level: 2 })
    try {
      for (const from of [sender, sealed]) {
        from.agent.workspace.writeFileBuffer('f.bin', Buffer.alloc(10 * MIB))
        const read = vi.spyOn(from.agent.workspace, 'readFileBuffer')
        const times = (n: number) => Array<string>(n).fill('f.bin')
        from.mesh.setAdapterManager(from.filePath, { isConnected: () => true } as never)
        const [http, httpMib] = from === sealed ? [2, '19.1'] : [3, '25.5']
        const results = [
          [await send(from, recipient, times(http)), new RegExp(`${http}0 MiB\\) together, over the limit of .*\\(${httpMib} MiB\\) for one (encrypted )?message over HTTP`)],
          [await send(from, from, times(11)), /110 MiB\) together, over the limit of .*\(100 MiB\).*to an agent on this runtime/],
          [await from.mesh.sendMessage(from.filePath, 'telegram:1', undefined, 'hi', undefined, undefined, undefined, times(11)), /\(100 MiB\).*to a channel/]
        ] as const
        for (const [result, reason] of results) expect(result).toMatchObject({ success: false, error: expect.stringMatching(reason) })
        expect(read).not.toHaveBeenCalled()
        expect(from.agent.workspace.getOutbox()).toEqual([])
      }
    } finally {
      for (const agent of [sealed, sender, recipient]) await agent.dispose()
    }
  }, 30_000)

  it.each(['a local agent', 'another runtime'])('stores all files and the message, or nothing, when a write fails: %s', async (where) => {
    const sender = await standUp('send-undo', where === 'a local agent' ? 38964 : 38965)
    const recipient = where === 'a local agent' ? sender : await standUp('recv-undo', 38966)
    try {
      for (const name of ['a.txt', 'b.txt']) sender.agent.workspace.writeFileBuffer(name, Buffer.from(name))
      const { workspace } = recipient.agent
      const changes: string[] = []
      workspace.setOnDataChangeCallback((scope) => { changes.push(scope) })
      const write = workspace.writeFileBuffer.bind(workspace)
      vi.spyOn(workspace, 'writeFileBuffer').mockImplementationOnce(write).mockImplementationOnce(() => { throw new Error('disk full') })
      expect(await send(sender, recipient, ['a.txt', 'b.txt'])).toMatchObject({ success: false })
      const stored = () => workspace.listFiles().map(f => f.path).filter(p => p.startsWith('imported/')).sort()
      expect(stored()).toEqual([])
      expect(workspace.getInbox()).toEqual([])
      expect(changes.filter(c => c !== 'outbox')).toEqual([])
      expect(sender.agent.workspace.getOutbox().map(m => m.status)).toEqual(['failed'])

      expect((await send(sender, recipient, ['a.txt', 'b.txt'])).success).toBe(true)
      expect(stored()).toEqual(['imported/send-undo/a.txt', 'imported/send-undo/b.txt'])
      expect(workspace.getInbox()).toHaveLength(1)
      expect(changes).toEqual(expect.arrayContaining(['files', 'inbox']))
    } finally {
      await sender.dispose()
      if (recipient !== sender) await recipient.dispose()
    }
  }, 30_000)

  it('encrypted: arrives, or fails with the total and the limit', async () => {
    const recipient = await standUp('recv-enc', 38956)
    const sender = await standUp('send-enc', 38957, { level: 2 })
    try {
      sender.agent.workspace.writeFileBuffer('a.bin', Buffer.alloc(10 * MIB, 3))
      sender.agent.workspace.writeFileBuffer('b.bin', Buffer.alloc(24 * MIB, 3))
      expect(await send(sender, recipient, ['a.bin'])).toMatchObject({ success: true, statusCode: 202 })
      const [row] = recipient.agent.workspace.getInbox()
      expect(row.meta).toMatchObject({ payload_encrypted: true })
      expect(row.attachments![0]).toMatchObject({ transfer: 'imported', size_bytes: 10 * MIB })
      const failed = await send(sender, recipient, ['b.bin'])
      expect(failed).toMatchObject({ success: false, error: expect.stringMatching(/\(24 MiB\) together, over the limit of .*\(19\.1 MiB\) for one encrypted message over HTTP/) })
      expect(sender.agent.workspace.getOutbox().map(m => m.status)).toEqual(['delivered'])
    } finally {
      await sender.dispose()
      await recipient.dispose()
    }
  }, 60_000)

  it('hands a channel all files of any size, and nothing when one is missing', async () => {
    const agent = await standUp('chan-att', 38958)
    const sent: Array<{ attachments?: Array<{ filename: string; data: Buffer }> }> = []
    try {
      agent.mesh.setAdapterManager(agent.filePath, {
        isConnected: () => true, registerDelivery: () => {},
        send: async (_type: string, message: never) => { sent.push(message); return { success: true } }
      } as never)
      agent.agent.workspace.writeFileBuffer('f.bin', Buffer.alloc(30 * MIB))
      const toChannel = (paths: string[]) =>
        agent.mesh.sendMessage(agent.filePath, 'telegram:1', undefined, 'hi', undefined, undefined, undefined, paths)
      expect(await toChannel(['f.bin', 'gone.txt'])).toMatchObject({ success: false, error: expect.stringContaining('"gone.txt" is not in') })
      expect(agent.agent.workspace.getOutbox()).toEqual([])
      expect((await toChannel(['f.bin'])).success).toBe(true)
      expect(sent.map(m => m.attachments!.map(a => a.data.length))).toEqual([[30 * MIB]])
    } finally { await agent.dispose() }
  })
})
