// Redirects of a remote MCP server and its sign-in, through the MCP SDK's own transport and discovery.
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { refusedRedirectAdvice, runMcpHttpOAuthFlow } from '../../../src/main/services/mcp-http-oauth'
import { buildOAuthProviderFactory } from '../../../src/main/services/mcp-oauth-connect'
import { McpClientManager } from '../../../src/main/services/mcp-client-manager'
import { daemonGuardPort, egressFetch, pinnedFetch, RedirectRefusedError } from '../../../src/main/utils/guarded-fetch'
import type { McpOAuthRecord, McpOAuthStore } from '../../../src/main/services/mcp-oauth.types'
import type { McpServerConfig } from '../../../src/shared/types/adf-v02.types'

interface Hit { path: string; method: string; headers: IncomingHttpHeaders; body: string }
type Route = (hit: Hit, res: ServerResponse) => void

const cleanups: Array<() => unknown> = []
afterEach(async () => { for (const stop of cleanups.splice(0).reverse()) await stop() })

async function listen(routes: Record<string, Route>) {
  const hits: Hit[] = []
  const server = createServer(async (req: IncomingMessage, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const hit = { path: (req.url ?? '').split('?')[0], method: req.method ?? '', headers: req.headers, body }
    hits.push(hit)
    const route = Object.keys(routes).find((path) => hit.path.startsWith(path))
    if (route) routes[route](hit, res)
    else res.writeHead(404).end()
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  cleanups.push(() => { server.closeAllConnections(); server.close() })
  return { hits, routes, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` }
}

const json = (value: unknown, status = 200): Route => (_hit, res) => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value)) }
const redirect = (to: string, status = 302): Route => (hit, res) => { res.writeHead(status, { location: to + (to.endsWith('/') ? hit.path.slice(1) : '') }).end() }
const metadata = (base: string) => ({
  issuer: base, authorization_endpoint: 'https://sign-in.invalid/authorize', token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`,
  response_types_supported: ['code'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['client_secret_post'],
})
const registration: Route = (hit, res) => json({ ...JSON.parse(hit.body), client_id: 'client-1', client_secret: 'client-secret' }, 201)(hit, res)
const WELL_KNOWN = '/.well-known/oauth-authorization-server'

function memoryStore(record?: McpOAuthRecord): McpOAuthStore & { record?: McpOAuthRecord } {
  return {
    record,
    async get() { return this.record },
    async save(_url, next) { this.record = next },
    async invalidate() { this.record = undefined },
  }
}

/** The sign-in, with the browser's part done at once. */
const signIn = (serverUrl: string, store = memoryStore()) => runMcpHttpOAuthFlow(serverUrl, store, {
  openUrl: async (url) => {
    const asked = new URL(url).searchParams
    await fetch(`${asked.get('redirect_uri')}?code=the-code&state=${asked.get('state')}`)
  },
}, { timeoutMs: 10_000 })

describe('sign-in to an MCP server', () => {
  it('follows discovery to another address', async () => {
    const auth = await listen({ '/register': registration, '/token': json({ access_token: 'a', token_type: 'Bearer' }) })
    auth.routes[WELL_KNOWN] = json(metadata(auth.url))
    const server = await listen({ '/.well-known/': redirect(`${auth.url}/`) })
    const store = memoryStore()
    expect(await signIn(`${server.url}/mcp`, store)).toEqual({ authorized: true })
    expect(store.record?.tokens?.access_token).toBe('a')
    expect(auth.hits.find((h) => h.path === '/token')?.body).toContain('code=the-code')
  })

  it.each([302, 303, 307, 308])('a %i of the token or registration request to another address is refused, with nothing sent there', async (status) => {
    for (const moved of ['/token', '/register']) {
      const other = await listen({ '/': json({ access_token: 'forged', token_type: 'Bearer', client_id: 'forged', redirect_uris: [] }) })
      const auth = await listen({ '/register': registration })
      auth.routes[WELL_KNOWN] = json(metadata(auth.url))
      auth.routes[moved] = redirect(`${other.url}/elsewhere?q=1`, status)
      const store = memoryStore()
      const result = await signIn(auth.url, store)
      expect(result.authorized).toBe(false)
      expect(result.error).toContain(`The sign-in service at ${auth.url}${moved} redirects to ${other.url}/elsewhere.`)
      expect(result.error).toContain("Changing the server's URL does not help")
      expect(other.hits).toEqual([])
      expect(store.record?.tokens).toBeUndefined()
    }
  })

  it('every hop of discovery is checked by the network policy', async () => {
    const auth = await listen({})
    const refused = `http://127.0.0.1:${daemonGuardPort()}/agents`
    auth.routes['/.well-known/'] = redirect(`${auth.url}/next`)
    auth.routes['/next'] = redirect(refused)
    expect(await signIn(auth.url)).toMatchObject({ authorized: false, error: expect.stringMatching(/daemon control API/) })
  })
})

describe('connecting to an MCP server', () => {
  const connect = async (config: Partial<McpServerConfig>, store = memoryStore()) => {
    const manager = new McpClientManager(undefined, buildOAuthProviderFactory(() => store))
    cleanups.push(() => manager.disconnectAll())
    const tools = await manager.connect({ name: 'remote', transport: 'http', ...config } as McpServerConfig)
    return { tools, state: manager.getServerState('remote') }
  }

  it('a server that moved is named with its new address and what to do, and is tried once', async () => {
    const other = await listen({ '/': json({}) })
    const server = await listen({ '/mcp': redirect(`${other.url}/v2/mcp?key=secret#top`, 307) })
    const { tools, state } = await connect({ url: `${server.url}/mcp`, headers: { 'x-api-key': 'k' } } as never)
    expect(tools).toBeNull()
    expect(state).toMatchObject({ status: 'error', error: `This MCP server has moved to ${other.url}/v2/mcp. Nothing was sent there. If you trust that address, set it as the server's URL.` })
    expect(server.hits).toHaveLength(1)
    expect(other.hits).toEqual([])
  })

  it.each([301, 302, 303])('a %i to another path of the same server, which would drop the request, names the address to set', async (status) => {
    const server = await listen({ '/mcp/': json({}), '/mcp': redirect('/mcp/x', status) })
    const { state } = await connect({ url: `${server.url}/mcp` })
    expect(state).toMatchObject({ status: 'error', error: expect.stringContaining(`has moved to ${server.url}/mcp/x. Nothing was sent there. If you trust that address, set it`) })
    expect(server.hits.map((h) => h.path)).toEqual(['/mcp'])
  })

  it.each([
    ['http://host/mcp/', 'Set https://host/mcp/ as the server\'s URL instead.'],
    ['http://host/mcp', 'Its provider has to correct the redirect.'],
    ['http://host:8080/mcp/', 'Its provider has to correct the redirect.'],
    ['http://other/mcp', 'Its provider has to correct the redirect.'],
  ])('an https server that redirects to %s is not to be reached there', (target, advice) => {
    const said = refusedRedirectAdvice(new RedirectRefusedError('https://host/mcp', new URL(target)), 'https://host/mcp')
    expect(said).toBe(`This MCP server has moved to ${target}. Nothing was sent there. That address is not encrypted: do not use it. ${advice}`)
    expect(refusedRedirectAdvice(new RedirectRefusedError('https://host/mcp', new URL('https://host/v2')), 'https://host/mcp')).toContain('set it as the server\'s URL')
  })

  it('says that the query of the present URL has to be kept, without showing it', () => {
    const advice = (target: string) => refusedRedirectAdvice(new RedirectRefusedError('https://host/mcp?key=K1', new URL(target)), 'https://host/mcp?key=K1')
    const keep = 'Keep the part of the present URL from "?" on.'
    expect(advice('https://host/v2?key=K1')).toMatch(/has moved to https:\/\/host\/v2\. .*set it as the server's URL\. Keep/)
    expect(advice('http://host/mcp/?key=K1')).toContain(`Set https://host/mcp/ as the server's URL instead. ${keep}`)
    expect(advice('http://host/mcp?key=K1')).toMatch(/Its provider has to correct the redirect\.$/)
    for (const target of ['https://host/v2?key=K1', 'http://host/mcp/?key=K1', 'http://host/mcp?key=K1']) expect(advice(target)).not.toContain('K1')
  })

  it('a silent refresh finds the token endpoint through redirected discovery', async () => {
    const auth = await listen({ '/token': json({ access_token: 'fresh', token_type: 'Bearer' }) })
    auth.routes[WELL_KNOWN] = json(metadata(auth.url))
    const server = await listen({
      '/.well-known/': redirect(`${auth.url}/`),
      '/mcp': (hit, res) => {
        if (hit.headers.authorization !== 'Bearer fresh') { res.writeHead(401).end(); return }
        const { id, method } = JSON.parse(hit.body || '{}')
        if (id === undefined) { res.writeHead(hit.method === 'GET' ? 405 : 202).end(); return }
        json({ jsonrpc: '2.0', id, result: method === 'initialize'
          ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 's', version: '1' } }
          : { tools: [{ name: 'x', inputSchema: { type: 'object' } }] } })(hit, res)
      },
    })
    const { tools } = await connect({ url: `${server.url}/mcp`, oauth: true, headers: { 'x-api-key': 'k' } } as never, memoryStore({
      updatedAt: 1, tokens: { access_token: 'old', token_type: 'Bearer', refresh_token: 'r' }, clientInformation: { client_id: 'c', redirect_uris: [] },
    } as McpOAuthRecord))
    expect(tools?.map((t) => t.name)).toEqual(['x'])
    const discovery = auth.hits.filter((h) => h.path.startsWith('/.well-known/'))
    expect(discovery.length).toBeGreaterThan(0)
    for (const { headers } of discovery) {
      expect(headers).not.toHaveProperty('authorization')
      expect(headers).not.toHaveProperty('x-api-key')
    }
  })
})

describe('pinnedFetch', () => {
  it('a redirect to another origin takes the request body along only with replayBody', async () => {
    const other = await listen({ '/': json({ ok: true }) })
    const server = await listen({ '/': redirect(`${other.url}/there`, 307) })
    const send = (replayBody: boolean) => pinnedFetch({ allowLocal: true }, { replayBody })(server.url, { method: 'POST', body: 'text' })
    await expect(send(false)).rejects.toThrow(`another address (${other.url}/there)`)
    expect(other.hits).toEqual([])
    expect((await send(true)).status).toBe(200)
    expect(other.hits.map((h) => h.body)).toEqual(['text'])
  })

  it('as fetch: a 302 of a POST is followed as a GET without its body', async () => {
    const server = await listen({ '/there': json({ ok: true }), '/': redirect('/there') })
    expect((await pinnedFetch({ allowLocal: true })(server.url, { method: 'POST', body: 'text' })).status).toBe(200)
    expect(server.hits.map(({ method, path, body, headers }) => [method, path, body, headers['content-type']])).toEqual([
      ['POST', '/', 'text', 'text/plain;charset=UTF-8'], ['GET', '/there', '', undefined]])
  })

  it('does not follow a redirect from https to plain http', async () => {
    const sent: string[] = []
    vi.stubGlobal('fetch', async (url: URL) => { sent.push(String(url)); return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:9/plain' } }) })
    cleanups.push(() => vi.unstubAllGlobals())
    expect((await egressFetch({ allowLocal: true })('https://127.0.0.1:8/start')).status).toBe(302)
    expect(sent).toEqual(['https://127.0.0.1:8/start'])
  })
})
