// MCP HTTP transports and the egress guard (tracker §6, W4-B follow-up
// owned by W5-A). Written first as a characterization (E3); the fix commit
// flips the row.
import { createServer, type IncomingHttpHeaders } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import type { McpServerConfig } from '../../../src/shared/types/adf-v02.types'

const h = vi.hoisted(() => {
  class MockClient {
    async connect(): Promise<void> {}
    async listTools(): Promise<{ tools: Array<Record<string, unknown>> }> { return { tools: [{ name: 'x', inputSchema: {} }] } }
    getServerVersion(): undefined { return undefined }
    async close(): Promise<void> {}
    async ping(): Promise<void> {}
  }
  return { MockClient }
})
vi.mock('../../../src/main/services/mcp-sdk', async (original) => ({
  ...await original<typeof import('../../../src/main/services/mcp-sdk')>(),
  mcpClient: () => ({ Client: h.MockClient }),
}))

import { MCP_HTTP_EGRESS, McpClientManager } from '../../../src/main/services/mcp-client-manager'
import { daemonGuardPort } from '../../../src/main/utils/guarded-fetch'

class TestManager extends McpClientManager {
  public httpOpts: Array<Record<string, unknown>> = []
  protected override createHttpTransport(_url: URL, opts: Record<string, unknown>): never {
    this.httpOpts.push(opts)
    return { async start() {}, async send() {}, async close() {} } as never
  }
}

const config = { name: 'remote', transport: 'http', url: 'http://mcp.adf-test.invalid/mcp' } as McpServerConfig

describe('MCP HTTP transport', () => {
  it('after: built with a fetch that connects only to checked addresses: LAN and loopback allowed, cloud metadata and the daemon port refused', async () => {
    const mgr = new TestManager()
    await mgr.connect(config)
    expect(mgr.httpOpts).toHaveLength(1)
    const fetchFn = mgr.httpOpts[0].fetch as typeof fetch
    expect(typeof fetchFn).toBe('function')
    await expect(fetchFn('http://169.254.169.254/latest/meta-data')).rejects.toThrow(/cloud-metadata/)
    await expect(fetchFn('http://[64:ff9b::a9fe:a9fe]/')).rejects.toThrow(/cloud-metadata/)
    await expect(fetchFn(`http://127.0.0.1:${daemonGuardPort()}/agents`)).rejects.toThrow(/daemon control API/)
    // A LAN server is not refused by the guard (the connection itself fails: nothing listens there).
    await expect(fetchFn('http://10.255.255.1:9/', { signal: AbortSignal.timeout(200) })).rejects.not.toThrow(/Blocked/)
    expect(MCP_HTTP_EGRESS()).toMatchObject({ allowLocal: true, allowLinkLocal: true })
    await mgr.disconnectAll()
  })

  it('a redirect to another origin drops every configured header and is refused with a body; within the origin both stay', async () => {
    const seen: Record<string, IncomingHttpHeaders> = {}
    const listen = async (redirects: Record<string, string>, status = 302) => {
      const server = createServer((req, res) => {
        const path = req.url ?? ''
        seen[path] = req.headers
        if (redirects[path]) res.writeHead(status, { location: redirects[path] })
        res.end()
      })
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
      return { server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` }
    }
    const other = await listen({})
    const first = await listen({ '/leave': `${other.url}/other`, '/stay': '/same' })
    const replays = await listen({ '/post-leave': `${other.url}/post-other`, '/post-stay': '/post-same' }, 307)
    const mgr = new TestManager()
    try {
      await mgr.connect(config)
      const fetchFn = mgr.httpOpts[0].fetch as typeof fetch
      const credentials = { authorization: 'Bearer t', cookie: 'a=1', 'proxy-authorization': 'Basic p' }
      const headers = { ...credentials, 'x-api-key': 'k', 'x-custom': 'c', 'mcp-session-id': 's' }
      const ordinary = { accept: 'text/event-stream', 'mcp-protocol-version': '2025-06-18' }
      for (const path of ['/leave', '/stay']) await (await fetchFn(first.url + path, { headers: { ...headers, ...ordinary } })).text()
      expect(seen['/leave']).toMatchObject(headers)
      expect(seen['/same']).toMatchObject(headers)
      expect(seen['/other']).toMatchObject(ordinary)
      for (const name of Object.keys(headers)) expect(seen['/other'], name).not.toHaveProperty(name)

      const post = { method: 'POST', body: '{"jsonrpc":"2.0"}', headers }
      await (await fetchFn(`${replays.url}/post-stay`, post)).text()
      expect(seen['/post-same']).toMatchObject(headers)
      await expect(fetchFn(`${replays.url}/post-leave`, post)).rejects.toThrow(/body was not sent/)
      expect(seen).not.toHaveProperty('/post-other')
    } finally {
      await mgr.disconnectAll()
      first.server.close()
      replays.server.close()
      other.server.close()
    }
  })
})
