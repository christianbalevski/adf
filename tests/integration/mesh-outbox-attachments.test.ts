import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('electron', () => ({
  app: { getPath: () => join(tmpdir(), `adf-outbox-files-${process.pid}`), on: () => {}, getName: () => 't', getVersion: () => '0' },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() },
  shell: { openExternal: async () => {} },
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
  BrowserWindow: class {},
  dialog: {},
}))

const limits = vi.hoisted(() => ({ local: null as number | null }))
vi.mock('../../src/main/services/mesh-limits', async (original) => {
  const real = await original<typeof import('../../src/main/services/mesh-limits')>()
  return { ...real, attachmentsLimit: (...[route, encrypted]: Parameters<typeof real.attachmentsLimit>) =>
    route === 'local' && limits.local !== null ? limits.local : real.attachmentsLimit(route, encrypted) }
})

import { createHeadlessAgent, MockLLMProvider } from '../../src/main/runtime/headless'
import { MeshManager } from '../../src/main/runtime/mesh-manager'
import { CodeSandboxService } from '../../src/main/runtime/code-sandbox'
import { AgentNetworks } from '../../src/main/services/agent-network'
import { findAvailablePort, MeshServer } from '../../src/main/services/mesh-server'
import type { AdfCallHandler } from '../../src/main/runtime/adf-call-handler'
import type { AgentConfig, AlfAttachment, AlfMessage } from '../../src/shared/types/adf-v02.types'

// Two agents, a sandbox and a server per test.
vi.setConfig({ testTimeout: 30_000 })

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  limits.local = null
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/**
 * Where the next server looks for a port. No two servers here share one: fetch
 * keeps connections per address, and a request on one of the server before is lost.
 */
let nextPort = 41_000 + Math.floor(Math.random() * 7_000)

const text = (data?: string) => data === undefined ? undefined : Buffer.from(data, 'base64').toString()

/**
 * agent-1 sends its files to agent-2 on the same or on another runtime.
 * `outbox` and `inbox` are bodies of middleware functions of `files`, the
 * attachments of the message; they return the changed attachments. `result` is
 * instead what the functions of both sides return, `inboxResult` only that of
 * the recipient.
 */
async function setup(where: 'this runtime' | 'another runtime', opts: { outbox?: string; inbox?: string; result?: string; inboxResult?: string } = {}) {
  const sandbox = new CodeSandboxService()
  cleanups.push(() => sandbox.destroyAll())
  const handler = {
    getEnabledToolNames: () => [], getHilToolNames: () => [], setAuthorizationContext: () => {}, handleCall: async () => null,
  } as unknown as AdfCallHandler
  const runtime = () => {
    const mesh = new MeshManager([], new AgentNetworks())
    mesh.enableMesh()
    return mesh
  }
  const add = (mesh: MeshManager, handle: string) => {
    const filePath = join(mkdtempSync(join(tmpdir(), 'adf-outbox-files-')), `${handle}.adf`)
    const agent = createHeadlessAgent({
      networks: new AgentNetworks(), filePath, name: handle, provider: new MockLLMProvider(),
      createOptions: { handle, messaging: { mode: 'proactive', visibility: 'localhost', receive: true } as never },
    })
    const { workspace } = agent
    const result = opts.result ?? (handle === 'agent-2' ? opts.inboxResult : undefined)
    workspace.writeFile('lib/mw.js', `
      const b64 = s => Buffer.from(s).toString('base64')
      function returned() { return ${result} }
      function outbox({ data }) { const files = data.message.payload.attachments; data.message.payload.attachments = (() => { ${opts.outbox} })(); return { data } }
      function inbox({ data }) { const files = data.payload.attachments; data.payload.attachments = (() => { ${opts.inbox} })(); return { data } }
    `)
    const base = workspace.getAgentConfig()
    const point = handle === 'agent-1' ? 'outbox' : 'inbox'
    workspace.setAgentConfig({ ...base, security: { ...base.security, require_middleware_authorization: false,
      ...(opts[point] || result ? { middleware: { [point]: [{ lambda: `lib/mw.js:${result ? 'returned' : point}` }] } } : {}) } } as AgentConfig)
    mesh.registerServableAgent(filePath, workspace.getAgentConfig(), agent.registry, workspace, agent.executor, handler, sandbox, null)
    cleanups.push(() => { mesh.unregisterAgent(filePath); agent.dispose() })
    return { filePath, workspace, audited: vi.spyOn(workspace, 'auditMessage') }
  }
  const mesh = runtime()
  const from = add(mesh, 'agent-1')
  const peerMesh = where === 'this runtime' ? mesh : runtime()
  const to = add(peerMesh, 'agent-2')
  let address = 'http://agent-2.invalid/inbox'
  if (where === 'another runtime') {
    const port = await findAvailablePort(nextPort, '127.0.0.1')
    nextPort = port + 25
    const server = new MeshServer(sandbox, { get: (k: string) => (k === 'meshPort' ? port : undefined) })
    server.setMeshManager(peerMesh)
    await server.start()
    cleanups.push(() => server.stop())
    if (!server.isRunning()) throw new Error('the server is not running')
    address = `http://127.0.0.1:${server.getPort()}/agents/agent-2/inbox`
  }
  for (const [path, content] of [['d1/a.txt', 'one'], ['d2/a.txt', 'two'], ['b.txt', 'three']]) from.workspace.writeFile(path, content)
  const files = ({ audited }: typeof from) => {
    const attachments = (JSON.parse(audited.mock.calls[0][1]) as AlfMessage).payload.attachments
    return attachments?.map(a => [a.filename, a.size_bytes, text(a.data)])
  }
  return {
    from, to, address,
    send: () => mesh.sendMessage(from.filePath, to.workspace.getDid()!, address, 'hello', undefined, undefined, undefined, ['d1/a.txt', 'd2/a.txt', 'b.txt']),
    /** The same files in every place that describes the message, as [name, size, content]. */
    seen: () => {
      const row = to.workspace.getInbox()[0]
      return {
        delivered: row.attachments?.map(a => [a.filename, a.size_bytes, to.workspace.readFileBuffer(a.path!)?.toString()]),
        imported: to.workspace.listFiles().map(f => f.path).filter(p => p.startsWith('imported/')).length,
        inboxAudit: files(to),
        outboxAudit: files(from),
        outbox: from.workspace.getOutbox()[0].attachments?.map(a => [a.path, a.filename, a.size_bytes]) ?? [],
      }
    },
  }
}

const ONE = ['a.txt', 3, 'one'], TWO = ['a.txt', 3, 'two'], THREE = ['b.txt', 5, 'three']

describe.each(['this runtime', 'another runtime'] as const)('the attachments of a message to an agent on %s', (where) => {
  it.each<[string, string | undefined, unknown[][], unknown[][]]>([
    ['without middleware', undefined, [ONE, TWO, THREE], [['d1/a.txt', 'a.txt', 3], ['d2/a.txt', 'a.txt', 3], ['b.txt', 'b.txt', 5]]],
    ['unchanged', 'return files', [ONE, TWO, THREE], [['d1/a.txt', 'a.txt', 3], ['d2/a.txt', 'a.txt', 3], ['b.txt', 'b.txt', 5]]],
    ['removed', 'return files.slice(1)', [TWO, THREE], [['d2/a.txt', 'a.txt', 3], ['b.txt', 'b.txt', 5]]],
    ['reordered', 'return files.reverse()', [THREE, TWO, ONE], [['b.txt', 'b.txt', 5], ['d2/a.txt', 'a.txt', 3], ['d1/a.txt', 'a.txt', 3]]],
    ['with replaced data', "files[1].data = b64('redacted'); return files", [ONE, ['a.txt', 8, 'redacted'], THREE],
      [['d1/a.txt', 'a.txt', 3], [undefined, 'a.txt', 8], ['b.txt', 'b.txt', 5]]],
    ['renamed', "files[2].filename = 'c.txt'; return files", [ONE, TWO, ['c.txt', 5, 'three']],
      [['d1/a.txt', 'a.txt', 3], ['d2/a.txt', 'a.txt', 3], [undefined, 'c.txt', 5]]],
    ['added', "return [{ filename: 'new.txt', content_type: 'text/plain', transfer: 'inline', data: b64('new') }, files[2]]",
      [['new.txt', 3, 'new'], THREE], [[undefined, 'new.txt', 3], ['b.txt', 'b.txt', 5]]],
    ['all removed', 'return []', [], []],
    ['with data and another transfer, or none', "files[0].transfer = 'reference'; files[1].transfer = 'imported'; delete files[2].transfer; return files",
      [ONE, TWO, THREE], [['d1/a.txt', 'a.txt', 3], ['d2/a.txt', 'a.txt', 3], ['b.txt', 'b.txt', 5]]],
    ['with empty data', "files[1].data = ''; return files", [ONE, ['a.txt', 0, ''], THREE], [['d1/a.txt', 'a.txt', 3], [undefined, 'a.txt', 0], ['b.txt', 'b.txt', 5]]],
  ])('%s', async (_name, outbox, files, row) => {
    const { send, seen } = await setup(where, { outbox })
    expect((await send()).error).toBeUndefined()
    expect(seen()).toEqual({ delivered: files, imported: files.length, inboxAudit: files, outboxAudit: files, outbox: row })
  })

  it('the inbox middleware of the recipient can change them too', async () => {
    const { send, seen } = await setup(where, { inbox: "files[0].data = b64('ONE'); return files.slice(0, 1)" })
    expect((await send()).error).toBeUndefined()
    const files = [['a.txt', 3, 'ONE']]
    expect(seen()).toMatchObject({ delivered: files, imported: 1, inboxAudit: files, outboxAudit: [ONE, TWO, THREE] })
  })

  it.each([
    ['no data', 'delete files[0].data; return files', 'No inline data'],
    ['no data and no transfer', "return [{ filename: 'a.txt', content_type: 'text/plain' }]", 'No inline data'],
    ['no data and the transfer "imported"', "delete files[0].data; files[0].transfer = 'imported'; return files", 'No inline data'],
    ['data that is not base64', "files[0].data = '***'; return files", 'Inline data is not valid base64'],
  ])('an attachment with %s is not sent', async (_name, outbox, reason) => {
    const { from, to, send } = await setup(where, { outbox })
    expect(await send()).toEqual({ success: false, error: `Message not sent. Outbox middleware returned an attachment that cannot be sent: "a.txt": ${reason}` })
    expect(from.workspace.getOutbox()).toEqual([])
    expect(to.workspace.getInbox()).toEqual([])
  })

  it.each(['null', '{ data: null }'])('middleware of both sides that returns %s changes nothing and logs no error', async (result) => {
    const { from, to, send, seen } = await setup(where, { result })
    expect((await send()).error).toBeUndefined()
    const files = [ONE, TWO, THREE]
    expect(seen()).toMatchObject({ delivered: files, inboxAudit: files, outboxAudit: files })
    for (const { workspace } of [from, to]) {
      const logs = workspace.getLogs(50).filter(l => l.origin === 'middleware')
      expect(logs.map(l => [l.level, l.message])).toEqual([['info', expect.stringMatching(/middleware OK$/)]])
    }
  })

  it.each([
    ['outbox', { success: false, error: 'Outbox middleware rejected: Middleware failed' }, []],
    ['inbox', { success: false }, [['failed', where === 'this runtime' ? null : 500]]],
  ])('%s middleware that throws stops the message', async (point, answer, outbox) => {
    const { from, to, send } = await setup(where, { [point]: 'throw new Error()' })
    expect(await send()).toMatchObject(answer)
    expect(to.workspace.getInbox()).toEqual([])
    expect(from.workspace.getOutbox().map(row => [row.status, row.status_code])).toEqual(outbox)
  })

  it.each([
    ['an empty message', '({ data: {} })', 500, 'Middleware failed'],
    ['a message without content', '({ data: { from: "a", payload: {} } })', 500, 'Middleware failed'],
    ['a rejection without a code', '({ reject: { reason: "spam" } })', 403, 'spam'],
    ['a rejection with a code of success', '({ reject: { code: 202, reason: "spam" } })', 403, 'spam'],
  ])('inbox middleware that returns %s stops it, and the sender sees no internal error', async (_name, inboxResult, code, reason) => {
    const { from, to, send } = await setup(where, { inboxResult })
    const local = where === 'this runtime'
    expect(await send()).toMatchObject({ success: false, error: local ? `Inbox middleware rejected: ${reason}` : `HTTP ${code}` })
    expect(to.workspace.getInbox()).toEqual([])
    expect(from.workspace.getOutbox().map(row => [row.status, row.status_code])).toEqual([['failed', local ? null : code]])
  })

  it.each(['subject: {}', 'sender_alias: 7', 'attachments: [null]', 'attachments: 7'])('inbox middleware that returns a message with %s stops it, and only the recipient has the cause', async (field) => {
    const { to, send } = await setup(where, { inboxResult: `({ data: { from: 'a', payload: { content: 'x', ${field} } } })` })
    expect((await send()).error).toBe(where === 'this runtime' ? 'Local delivery failed' : 'HTTP 500')
    expect(to.workspace.getInbox()).toEqual([])
    expect(to.workspace.getLogs(20).find(l => l.event === 'ingress_failed')?.message).toMatch(/^Message not stored: \w*Error: ./)
  })

  it('a message that cannot be stored: the recipient logs the cause, and the sender does not get it', async () => {
    const { to, send } = await setup(where)
    vi.spyOn(to.workspace, 'addToInbox').mockImplementation(() => { throw new Error('disk I/O error') })
    const local = where === 'this runtime'
    expect((await send()).error).toBe(local ? 'Local delivery failed' : 'HTTP 500')
    expect(to.workspace.getLogs(20).find(l => l.event === 'ingress_failed')?.message).toBe('Message not stored: Error: disk I/O error')
  })

  it('a long name keeps its extension', async () => {
    const { to, send } = await setup(where, { outbox: "files[2].filename = 'x'.repeat(300) + '.txt'; return files.slice(2)" })
    expect((await send()).error).toBeUndefined()
    expect(to.workspace.getInbox()[0].attachments![0].path).toBe(`imported/agent-1/${'x'.repeat(196)}.txt`)
  })

  it('a reference has no file', async () => {
    const { to, send } = await setup(where, { outbox: "return [{ filename: 'r.bin', content_type: 'application/octet-stream', transfer: 'reference', url: 'https://r.invalid/r.bin', path: 'mind.md' }]" })
    expect((await send()).error).toBeUndefined()
    expect(to.workspace.getInbox()[0].attachments).toEqual([{ filename: 'r.bin', content_type: 'application/octet-stream', transfer: 'reference', url: 'https://r.invalid/r.bin' } satisfies AlfAttachment])
  })
})

describe('a request to the inbox of an agent', () => {
  const post = async (address: string, payload: object) => {
    const res = await fetch(address, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from: 'agent-9', payload: { content: 'hi', ...payload } }),
    })
    return { status: res.status, body: await res.json() }
  }

  it('gets no internal error text when the message cannot be stored', async () => {
    const { to, address } = await setup('another runtime')
    vi.spyOn(to.workspace, 'addToInbox').mockImplementation(() => { throw new Error('disk I/O error') })
    expect(await post(address, {})).toEqual({ status: 500, body: { error: 'Ingress processing failed' } })
  })

  it('gets the rejection of the middleware', async () => {
    const { address } = await setup('another runtime', { inboxResult: '({ reject: { code: 200 } })' })
    expect(await post(address, {})).toEqual({ status: 403, body: { error: 'Inbox middleware rejected: Rejected by middleware' } })
  })

  it.each([undefined, 'arguments[0]'])('is refused when a field holds a list (middleware returns %s)', async (inboxResult) => {
    const { to, address } = await setup('another runtime', { inboxResult })
    for (const fields of [{ subject: ['a'] }, { subject: ['a', 'b'], recipient_alias: [] }, { content_type: [], thread_id: ['a', 'b'] }]) {
      expect(await post(address, fields), JSON.stringify(fields)).toEqual({ status: 500, body: { error: 'Ingress processing failed' } })
    }
    expect(to.workspace.getInbox()).toEqual([])
  })

  it('is stored when middleware returns it unchanged, also with an attachment without a name', async () => {
    const { to, address } = await setup('another runtime', { inboxResult: 'arguments[0]' })
    const attachments = [{ transfer: 'reference', url: 'https://r.invalid/r.bin' }, { filename: 7, content_type: {}, transfer: 'reference' }]
    expect((await post(address, { attachments, subject: null })).status).toBe(202)
    expect(to.workspace.getInbox()[0].attachments).toEqual(attachments)
  })
})

it('files that the middleware adds count toward the total for an agent on this runtime', async () => {
  limits.local = 20
  const { from, to, send } = await setup('this runtime', { outbox: "return [...files, { ...files[2], data: b64('x'.repeat(10)) }]" })
  expect(await send()).toEqual({ success: false, error: expect.stringMatching(/^Message not sent\. The attachments are 21 bytes .*together, over the limit of 20 bytes .*to an agent on this runtime/) })
  expect(from.workspace.getOutbox()).toEqual([])
  expect(to.workspace.getInbox()).toEqual([])
  limits.local = 21
  expect((await send()).success).toBe(true)
})
