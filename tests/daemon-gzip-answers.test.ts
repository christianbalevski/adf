/** Large JSON answers are gzipped for clients on other computers only, and the shared client reads them unchanged. */
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { createDaemonHttpApi } from '../src/main/daemon/http-api'
import { isDirectLocal, RemoteListeners } from '../src/main/daemon/remote-access/listeners'
import { MockLLMProvider } from '../src/main/runtime/headless'
import { RuntimeService } from '../src/main/runtime/runtime-service'
import { AgentNetworks } from '../src/main/services/agent-network'
import { DaemonClient, staticCredentials } from '../src/shared/daemon-client'

const TOKEN = 't'.repeat(43)
const TEXT = '# Notes\n' + 'The same line of a long document, over and over.\n'.repeat(2000)
const closers: Array<() => unknown> = []
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close() })

async function start(): Promise<{ server: FastifyInstance; agentId: string }> {
  const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false, providerFactory: () => new MockLLMProvider() })
  const settings: Record<string, unknown> = { theme: 'x'.repeat(20_000) }
  const server = createDaemonHttpApi(runtime, {
    settingsStore: { filePath: 'settings.json', get: key => settings[key], getAll: () => settings },
    security: { token: TOKEN },
  })
  closers.push(() => server.close())
  const { id } = runtime.createAgent({ name: 'agent-1', provider: new MockLLMProvider() })
  closers.push(() => runtime.unloadAgent(id))
  const workspace = runtime.getAgentWorkspace(id)!.workspace
  workspace.writeDocument(TEXT)
  workspace.writeFile('notes.md', TEXT)
  workspace.setIdentity('notes', TEXT)
  await server.ready()
  return { server, agentId: id }
}

describe('daemon API compression', () => {
  it('gzips a large answer for a remote client that accepts it, never for this computer', async () => {
    const { server, agentId } = await start()
    const url = `/agents/${agentId}/document`
    const get = (headers: Record<string, string>, path = url) => server.inject({ url: path, headers: { authorization: `Bearer ${TOKEN}`, ...headers } })
    const remote = { 'x-forwarded-for': '192.0.2.10' }

    const local = await get({ 'accept-encoding': 'gzip' })
    expect(local.headers['content-encoding']).toBeUndefined()
    expect(local.json().content).toBe(TEXT)

    const zipped = await get({ ...remote, 'accept-encoding': 'gzip' })
    expect(zipped.headers).toMatchObject({ 'content-encoding': 'gzip', vary: 'Accept-Encoding', 'content-length': String(zipped.rawPayload.length) })
    expect(zipped.headers['content-type']).toContain('application/json')
    expect(gunzipSync(zipped.rawPayload).toString()).toBe(local.body)
    expect(zipped.rawPayload.length * 10).toBeLessThan(local.rawPayload.length)

    const plain = await get(remote)
    expect(plain.headers['content-encoding']).toBeUndefined()
    expect(plain.headers.vary).toBe('Accept-Encoding')
    expect(plain.body).toBe(local.body)

    // Below the threshold, raw file bytes, and answers that can carry secrets.
    for (const path of ['/health', '/agents', `/agents/${agentId}/files/raw?path=notes.md`, `/agents/${agentId}/identity/notes`, '/settings']) {
      const answer = await get({ ...remote, 'accept-encoding': 'gzip' }, path)
      expect(answer.statusCode, path).toBe(200)
      expect(answer.headers['content-encoding'], path).toBeUndefined()
    }
  })

  it('leaves an agent config with MCP server env or header values uncompressed', async () => {
    const { server, agentId } = await start()
    const headers = { authorization: `Bearer ${TOKEN}`, 'x-forwarded-for': '192.0.2.10', 'accept-encoding': 'gzip' }
    const encodings = async () => Promise.all(['config', 'batch'].map(async path => (await server.inject({ url: `/agents/${agentId}/${path}`, headers })).headers['content-encoding']))
    const save = async (change: Record<string, unknown>) => {
      const { config } = (await server.inject({ url: `/agents/${agentId}/config`, headers })).json()
      const saved = await server.inject({ method: 'PUT', url: `/agents/${agentId}/config`, headers, payload: { ...config, ...change } })
      expect(saved.statusCode, saved.body).toBe(200)
    }
    headers['accept-encoding'] = 'identity'
    await save({ instructions: TEXT })
    headers['accept-encoding'] = 'gzip'
    expect(await encodings()).toEqual(['gzip', 'gzip'])
    headers['accept-encoding'] = 'identity'
    await save({ mcp: { servers: [{ name: 'example', transport: 'http', url: 'https://example.com/mcp', headers: { 'X-Key': 'value' } }] } })
    headers['accept-encoding'] = 'gzip'
    expect(await encodings()).toEqual([undefined, undefined])
  })

  it('is transparent to the shared daemon client', async () => {
    const { server, agentId } = await start()
    const encodings: Array<string | null> = []
    const client = new DaemonClient({
      baseUrl: await server.listen({ host: '127.0.0.1', port: 0 }),
      credentials: staticCredentials(TOKEN),
      fetch: async (input, init) => {
        const response = await fetch(input, { ...init, headers: { ...init?.headers as Record<string, string>, 'x-forwarded-for': '192.0.2.10' } })
        encodings.push(response.headers.get('content-encoding'))
        return response
      },
    })
    expect((await client.request<{ content: string }>('GET', `/agents/${agentId}/document`)).content).toBe(TEXT)
    expect(encodings).toEqual(['gzip'])
  })

  it('counts a remote listener as another computer, whatever address the socket shows', async () => {
    const seen: boolean[] = []
    const listeners = new RemoteListeners({
      port: 0,
      handler: (request, response) => { seen.push(isDirectLocal(request)); response.end() },
      bindAddress: () => '127.0.0.1',
    })
    closers.push(() => listeners.closeAll())
    await listeners.sync(['192.0.2.1'])
    const { port } = (listeners as unknown as { listeners: Map<string, { server: Server }> }).listeners.get('192.0.2.1')!.server.address() as AddressInfo
    await fetch(`http://127.0.0.1:${port}/`)
    expect(seen).toEqual([false])
  })
})
