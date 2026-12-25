import { AgentNetworks } from '../../../src/main/services/agent-network'
import { describe, it, expect, afterEach } from 'vitest'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import { SysFetchTool } from '../../../src/main/tools/built-in/sys-fetch.tool'
import type { AdfWorkspace } from '../../../src/main/adf/adf-workspace'

const workspace = { getAgentConfig: () => ({ id: 'agent-1' }), insertLog: () => {} } as unknown as AdfWorkspace

const servers: Server[] = []
afterEach(() => { for (const s of servers.splice(0)) s.close() })

/** A server that records each request's headers and redirects the paths in `redirects` (filled in once ports are known). */
async function origin(): Promise<{ url: string; seen: Record<string, IncomingHttpHeaders>; redirects: Record<string, string> }> {
  const seen: Record<string, IncomingHttpHeaders> = {}
  const redirects: Record<string, string> = {}
  const server = createServer((req, res) => {
    const path = req.url ?? ''
    seen[path] = req.headers
    if (redirects[path]) res.writeHead(302, { location: redirects[path] })
    else res.writeHead(200, { 'content-type': 'text/plain' })
    res.end()
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, seen, redirects }
}

async function get(url: string, headers: Record<string, string>): Promise<void> {
  const result = await new SysFetchTool(new AgentNetworks()).execute({ url, method: 'GET', headers, timeout_ms: 5000 }, workspace)
  expect(result.isError, result.content).toBe(false)
  expect(JSON.parse(result.content).status).toBe(200)
}

const CREDENTIALS = { authorization: 'Bearer t', cookie: 'a=1', 'proxy-authorization': 'Basic p' }

describe('sys_fetch credentials across redirects', () => {
  it('drops credential headers, in any letter case, when the origin changes and keeps other headers', async () => {
    const a = await origin()
    const b = await origin()
    a.redirects['/start'] = `${b.url}/end`
    await get(`${a.url}/start`, { AUTHORIZATION: 'Bearer t', cOOkie: 'a=1', 'Proxy-authorization': 'Basic p', 'X-Api-Key': 'k' })

    expect(a.seen['/start']).toMatchObject({ ...CREDENTIALS, 'x-api-key': 'k' })
    expect(b.seen['/end']).toMatchObject({ 'x-api-key': 'k' })
    for (const name of Object.keys(CREDENTIALS)) expect(b.seen['/end'], name).not.toHaveProperty(name)
  })

  it('keeps them on a redirect within the same origin', async () => {
    const a = await origin()
    a.redirects['/start'] = '/end'
    await get(`${a.url}/start`, CREDENTIALS)

    expect(a.seen['/end']).toMatchObject(CREDENTIALS)
  })

  it('sends a Host header the caller set only to the origin it was set for', async () => {
    const a = await origin()
    const b = await origin()
    a.redirects['/start'] = '/same'
    a.redirects['/same'] = `${b.url}/end`
    await get(`${a.url}/start`, { Host: 'a.example' })

    expect(a.seen['/start'].host).toBe('a.example')
    expect(a.seen['/same'].host).toBe('a.example')
    expect(b.seen['/end'].host).toBe(new URL(b.url).host)
  })

  it('does not restore them when a chain returns to the first origin', async () => {
    const a = await origin()
    const b = await origin()
    a.redirects['/start'] = `${b.url}/middle`
    b.redirects['/middle'] = `${a.url}/end`
    await get(`${a.url}/start`, CREDENTIALS)

    for (const name of Object.keys(CREDENTIALS)) expect(a.seen['/end'], name).not.toHaveProperty(name)
  })
})
