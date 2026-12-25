import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer } from 'http'
import type { Server, IncomingMessage, ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import { auth } from '@modelcontextprotocol/sdk/client/auth.js'
import {
  AdfOAuthClientProvider,
  startOAuthCallbackServer,
  runMcpHttpOAuthFlow,
  parseOAuthClientFile,
  saveOwnerOAuthClient,
  ownerClientReady,
  type McpHttpOAuthIO,
  type OwnerOAuthClient,
} from '../../../src/main/services/mcp-http-oauth'
import {
  buildOAuthProviderFactory,
  SILENT_OAUTH_REDIRECT_PLACEHOLDER,
} from '../../../src/main/services/mcp-oauth-connect'
import { McpClientManager } from '../../../src/main/services/mcp-client-manager'
import type { McpOAuthStore, McpOAuthRecord, McpOAuthInvalidateScope } from '../../../src/main/services/mcp-oauth.types'
import { canonicalizeServerUrl } from '../../../src/main/services/mcp-oauth.types'

/**
 * Sub-task A tests (docs/design/mcp-http-oauth.md). Two layers:
 *  - Full flow: a mock authorization server on http loopback (RFC 8414
 *    metadata + RFC 7591 DCR + token endpoint) driven end-to-end by
 *    runMcpHttpOAuthFlow. The browser hop is short-circuited: io.openUrl
 *    parses the authorization URL and fetches the loopback callback with
 *    code+state, exactly as a real browser redirect would.
 *  - Unit: the provider methods (metadata shape, state, store round-trip) and
 *    the callback server (state validation, single-use, code extraction).
 *
 * The mock AS advertises an https authorization_endpoint (so the provider's
 * https-only guard passes) that is never actually fetched — only its query is
 * read by openUrl — while /register and /token stay on http loopback.
 */

/** Map-backed McpOAuthStore for tests. */
function makeStore(): McpOAuthStore & { map: Map<string, McpOAuthRecord> } {
  const map = new Map<string, McpOAuthRecord>()
  return {
    map,
    async get(url) { return map.get(url) },
    async save(url, record) { map.set(url, record) },
    async invalidate(url, scope: McpOAuthInvalidateScope = 'all') {
      const rec = map.get(url)
      if (!rec) return
      if (scope === 'all') { map.delete(url); return }
      if (scope === 'tokens') { const { tokens: _t, ...rest } = rec; map.set(url, { ...rest, updatedAt: Date.now() }) }
      if (scope === 'client') { const { clientInformation: _c, ...rest } = rec; map.set(url, { ...rest, updatedAt: Date.now() }) }
    },
  }
}

interface MockAS {
  server: Server
  origin: string
  hits: { register: number; token: number; grants: string[] }
  close(): Promise<void>
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = ''
    req.on('data', (c) => { data += c })
    req.on('end', () => resolve(data))
  })
}

/** Mock authorization server: RFC 8414 metadata, DCR /register, /token. */
async function startMockAS(opts: { hangToken?: boolean } = {}): Promise<MockAS> {
  const hits = { register: 0, token: 0, grants: [] as string[] }
  let origin = ''
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', origin)
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        issuer: origin,
        // https so the provider's guard passes; never fetched (browser hop is
        // short-circuited), only its query is parsed by openUrl.
        authorization_endpoint: `https://127.0.0.1${new URL(origin).port ? ':' + new URL(origin).port : ''}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      }))
      return
    }
    if (url.pathname === '/register' && req.method === 'POST') {
      hits.register++
      const body = JSON.parse((await readBody(req)) || '{}')
      res.writeHead(201, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        client_id: 'mock-client-id',
        redirect_uris: body.redirect_uris ?? [],
        grant_types: body.grant_types,
        response_types: body.response_types,
        token_endpoint_auth_method: 'none',
        client_id_issued_at: Math.floor(Date.now() / 1000),
      }))
      return
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      hits.token++
      const params = new URLSearchParams(await readBody(req))
      hits.grants.push(params.get('grant_type') ?? '')
      // Stalled token endpoint: accept the request but never send a response,
      // so the flow's overall deadline (not undici's default) must cut it off.
      if (opts.hangToken) return
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        access_token: `access-${hits.token}`,
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: `refresh-${hits.token}`,
        scope: 'read',
      }))
      return
    }
    // RFC 9728 protected-resource metadata not served → 404, SDK falls back to
    // treating the server URL as the authorization server.
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as AddressInfo).port
  origin = `http://127.0.0.1:${port}`
  return {
    server,
    origin,
    hits,
    close: () => new Promise<void>((r) => {
      // Force-close any lingering sockets (e.g. a hung /token request whose
      // client was aborted) so server.close resolves promptly.
      ;(server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.()
      server.close(() => r())
    }),
  }
}

let toClose: Array<{ close(): void | Promise<void> }> = []
afterEach(async () => {
  for (const c of toClose) { try { await c.close() } catch { /* ignore */ } }
  toClose = []
})

describe('runMcpHttpOAuthFlow (full flow against a mock AS)', () => {
  it('drives DCR → authorize → token exchange to authorized:true and persists tokens + client info', async () => {
    const as = await startMockAS()
    toClose.push(as)
    const store = makeStore()

    // Browser hop: parse the authorization URL and hit the loopback callback.
    const openUrl = vi.fn(async (authUrl: string) => {
      const u = new URL(authUrl)
      const state = u.searchParams.get('state')!
      const redirectUri = u.searchParams.get('redirect_uri')!
      await fetch(`${redirectUri}?code=the-code&state=${encodeURIComponent(state)}`)
    })
    const io: McpHttpOAuthIO = { openUrl, log: () => {} }

    const result = await runMcpHttpOAuthFlow(as.origin, store, io)

    expect(result).toEqual({ authorized: true })
    expect(openUrl).toHaveBeenCalledTimes(1)
    // Opened URL was the https authorization endpoint.
    expect((openUrl.mock.calls[0][0] as string).startsWith('https://')).toBe(true)
    expect(as.hits.register).toBe(1)
    expect(as.hits.grants).toEqual(['authorization_code'])

    const record = store.map.get(as.origin)!
    expect(record.tokens?.access_token).toBe('access-1')
    expect(record.tokens?.refresh_token).toBe('refresh-1')
    expect(record.clientInformation?.client_id).toBe('mock-client-id')
    expect(record.discoveryState?.authorizationServerUrl).toBeTruthy()
    // Minted-for url stamped for later URL-binding at read time.
    expect(record.serverUrl).toBe(canonicalizeServerUrl(as.origin))
  })

  it('bounds the token-exchange hop: a stalled /token response fails at the deadline, not undici default', async () => {
    const as = await startMockAS({ hangToken: true })
    toClose.push(as)
    const store = makeStore()

    const openUrl = vi.fn(async (authUrl: string) => {
      const u = new URL(authUrl)
      const state = u.searchParams.get('state')!
      const redirectUri = u.searchParams.get('redirect_uri')!
      await fetch(`${redirectUri}?code=the-code&state=${encodeURIComponent(state)}`)
    })
    const io: McpHttpOAuthIO = { openUrl, log: () => {} }

    const started = Date.now()
    const result = await runMcpHttpOAuthFlow(as.origin, store, io, { timeoutMs: 800 })
    const elapsed = Date.now() - started

    expect(result.authorized).toBe(false)
    expect(result.error).toMatch(/timed out/i)
    // Cut off near the deadline, nowhere near undici's ~300s default.
    expect(elapsed).toBeLessThan(5000)
    expect(store.map.get(as.origin)?.tokens).toBeUndefined()
    // The code exchange was actually attempted (request reached /token).
    expect(as.hits.token).toBe(1)
  })

  it('reuses a stored refresh token on a second run: AUTHORIZED with no browser hop and no re-registration', async () => {
    const as = await startMockAS()
    toClose.push(as)
    const store = makeStore()

    const openUrl = vi.fn(async (authUrl: string) => {
      const u = new URL(authUrl)
      const state = u.searchParams.get('state')!
      const redirectUri = u.searchParams.get('redirect_uri')!
      await fetch(`${redirectUri}?code=the-code&state=${encodeURIComponent(state)}`)
    })
    const io: McpHttpOAuthIO = { openUrl, log: () => {} }

    const first = await runMcpHttpOAuthFlow(as.origin, store, io)
    expect(first.authorized).toBe(true)
    expect(openUrl).toHaveBeenCalledTimes(1)

    const second = await runMcpHttpOAuthFlow(as.origin, store, io)
    expect(second.authorized).toBe(true)
    // No new browser hop, no new DCR — just a refresh_token grant.
    expect(openUrl).toHaveBeenCalledTimes(1)
    expect(as.hits.register).toBe(1)
    expect(as.hits.grants).toEqual(['authorization_code', 'refresh_token'])
    expect(store.map.get(as.origin)?.tokens?.access_token).toBe('access-2')
  })

  it('a forged-state callback does not settle or persist tokens — the flow times out instead', async () => {
    // A stray/forged redirect (wrong state) must NOT tear down the in-flight
    // authorization (that would be a local DoS); with no genuine redirect to
    // follow, the flow simply reaches its deadline. No tokens are minted.
    const as = await startMockAS()
    toClose.push(as)
    const store = makeStore()

    const openUrl = vi.fn(async (authUrl: string) => {
      const u = new URL(authUrl)
      const redirectUri = u.searchParams.get('redirect_uri')!
      // Deliberately wrong state.
      await fetch(`${redirectUri}?code=the-code&state=WRONG`)
    })
    const io: McpHttpOAuthIO = { openUrl, log: () => {} }

    const result = await runMcpHttpOAuthFlow(as.origin, store, io, { timeoutMs: 300 })
    expect(result.authorized).toBe(false)
    expect(result.error).toMatch(/timed out/i)
    // No token exchange happened, nothing persisted.
    expect(as.hits.token).toBe(0)
    expect(store.map.get(as.origin)?.tokens).toBeUndefined()
  })

  it('a caller abort cancels a flow waiting for its callback and closes the listener', async () => {
    const as = await startMockAS()
    toClose.push(as)
    const store = makeStore()
    const controller = new AbortController()
    let redirectUri = ''
    // The "browser" never comes back; the caller gives up instead.
    const openUrl = vi.fn((authUrl: string) => {
      redirectUri = new URL(authUrl).searchParams.get('redirect_uri')!
      setTimeout(() => controller.abort(), 20)
    })
    const io: McpHttpOAuthIO = { openUrl, log: () => {} }

    const started = Date.now()
    const result = await runMcpHttpOAuthFlow(as.origin, store, io, { timeoutMs: 30_000, signal: controller.signal })

    expect(result).toEqual({ authorized: false, error: 'OAuth authorization was cancelled' })
    expect(Date.now() - started).toBeLessThan(5000)
    expect(as.hits.token).toBe(0)
    await expect(fetch(`${redirectUri}?code=late&state=x`)).rejects.toThrow()
  })

  it('an already-aborted signal never opens the browser', async () => {
    const as = await startMockAS()
    toClose.push(as)
    const controller = new AbortController()
    controller.abort()
    const openUrl = vi.fn()

    const result = await runMcpHttpOAuthFlow(as.origin, makeStore(), { openUrl, log: () => {} }, { signal: controller.signal })

    expect(result.authorized).toBe(false)
    expect(result.error).toBe('OAuth authorization was cancelled')
    expect(openUrl).not.toHaveBeenCalled()
  })
})

/**
 * Regression: the SILENT connect-time provider (buildOAuthProviderFactory) must
 * carry a NON-EMPTY redirectUrl. An empty one makes the SDK's auth() classify
 * the provider as non-interactive (client_credentials) and, on any connect where
 * the stored access token is missing/expired, throw "Either
 * provider.prepareTokenRequest() or authorizationCode is required" — skipping
 * BOTH silent refresh and the clean REDIRECT/unauthorized path. These drive the
 * real SDK auth() against the mock AS to prove the connect provider refreshes
 * silently and, tokenless, dead-ends at REDIRECT rather than throwing.
 */
describe('silent connect provider under SDK auth() (redirectUrl regression)', () => {
  it('silently refreshes a stored refresh_token — AUTHORIZED, browser never opened, no throw', async () => {
    const as = await startMockAS()
    toClose.push(as)
    const store = makeStore()
    // Pre-seed a prior grant: DCR client + a refresh_token (access token stale).
    store.map.set(as.origin, {
      updatedAt: Date.now(),
      serverUrl: canonicalizeServerUrl(as.origin),
      clientInformation: { client_id: 'mock-client-id', redirect_uris: [] } as never,
      tokens: { access_token: 'stale', token_type: 'Bearer', refresh_token: 'seed-refresh' },
    })

    const openUrl = vi.fn(() => { /* silent: no-op */ })
    const factory = buildOAuthProviderFactory(() => store, { openUrl, log: () => {} })
    const provider = factory({ name: 'srv', transport: 'http', url: as.origin, oauth: true } as never)!
    // The connect provider must NOT look non-interactive to the SDK.
    expect(provider.redirectUrl).toBe(SILENT_OAUTH_REDIRECT_PLACEHOLDER)

    const result = await auth(provider, { serverUrl: as.origin })

    expect(result).toBe('AUTHORIZED')
    // Refreshed via the refresh_token grant — no browser, no re-registration.
    expect(openUrl).not.toHaveBeenCalled()
    expect(as.hits.register).toBe(0)
    expect(as.hits.grants).toEqual(['refresh_token'])
    expect(store.map.get(as.origin)?.tokens?.access_token).toBe('access-1')
  })

  it('with no stored token, auth() returns REDIRECT (never the client_credentials throw)', async () => {
    const as = await startMockAS()
    toClose.push(as)
    const store = makeStore()
    // Client is registered but there is no token yet — the "needs sign-in" case.
    store.map.set(as.origin, {
      updatedAt: Date.now(),
      serverUrl: canonicalizeServerUrl(as.origin),
      clientInformation: { client_id: 'mock-client-id', redirect_uris: [] } as never,
    })

    const openUrl = vi.fn(() => { /* silent: no-op */ })
    const factory = buildOAuthProviderFactory(() => store, { openUrl, log: () => {} })
    const provider = factory({ name: 'srv', transport: 'http', url: as.origin, oauth: true } as never)!

    // Before the fix this threw "Either provider.prepareTokenRequest() or
    // authorizationCode is required"; now it cleanly signals a redirect (which
    // the transport turns into UnauthorizedError → "sign in from Settings").
    const result = await auth(provider, { serverUrl: as.origin })
    expect(result).toBe('REDIRECT')
    // No token was minted; the connect fails plainly as unauthorized.
    expect(as.hits.token).toBe(0)
    expect(store.map.get(as.origin)?.tokens).toBeUndefined()
  })
})

describe('AdfOAuthClientProvider', () => {
  const io: McpHttpOAuthIO = { openUrl: () => {}, log: () => {} }

  it('builds the expected client metadata (public client, DCR grants, scopes joined)', () => {
    const store = makeStore()
    const p = new AdfOAuthClientProvider('https://mcp.example.com', store, io, {
      redirectUrl: 'http://127.0.0.1:5000/callback',
      scopes: ['read', 'write'],
    })
    expect(p.redirectUrl).toBe('http://127.0.0.1:5000/callback')
    expect(p.clientMetadata).toEqual({
      client_name: 'ADF Studio',
      redirect_uris: ['http://127.0.0.1:5000/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: 'read write',
    })
  })

  it('omits scope from metadata when none configured', () => {
    const p = new AdfOAuthClientProvider('https://mcp.example.com', makeStore(), io, {
      redirectUrl: 'http://127.0.0.1:5000/callback',
    })
    expect('scope' in p.clientMetadata).toBe(false)
  })

  it('generates fresh random state and exposes it for callback validation', () => {
    const p = new AdfOAuthClientProvider('https://mcp.example.com', makeStore(), io, {
      redirectUrl: 'http://127.0.0.1:5000/callback',
    })
    expect(p.lastState).toBeUndefined()
    const s1 = p.state()
    expect(p.lastState).toBe(s1)
    expect(s1.length).toBeGreaterThan(20)
    const s2 = p.state()
    expect(s2).not.toBe(s1)
    expect(p.lastState).toBe(s2)
  })

  it('round-trips tokens, client information and discovery state through the store', async () => {
    const store = makeStore()
    const url = 'https://mcp.example.com'
    const p = new AdfOAuthClientProvider(url, store, io, { redirectUrl: 'http://127.0.0.1:5000/callback' })

    expect(await p.tokens()).toBeUndefined()
    expect(await p.clientInformation()).toBeUndefined()

    await p.saveClientInformation({ client_id: 'abc', redirect_uris: [] } as never)
    await p.saveTokens({ access_token: 'tok', token_type: 'Bearer', refresh_token: 'ref' })
    await p.saveDiscoveryState({ authorizationServerUrl: 'https://as.example.com' } as never)

    expect((await p.clientInformation())?.client_id).toBe('abc')
    expect((await p.tokens())?.access_token).toBe('tok')
    expect((await p.discoveryState())?.authorizationServerUrl).toBe('https://as.example.com')
    // All merged into one record.
    const rec = store.map.get(url)!
    expect(rec.tokens && rec.clientInformation && rec.discoveryState).toBeTruthy()
  })

  it('short-circuits DCR when a static clientId is provided', async () => {
    const store = makeStore()
    const p = new AdfOAuthClientProvider('https://mcp.example.com', store, io, {
      redirectUrl: 'http://127.0.0.1:5000/callback',
      clientId: 'preregistered',
    })
    expect((await p.clientInformation())?.client_id).toBe('preregistered')
  })

  it('keeps the PKCE verifier in memory (never touches the store)', async () => {
    const store = makeStore()
    const p = new AdfOAuthClientProvider('https://mcp.example.com', store, io, { redirectUrl: 'http://127.0.0.1:5000/callback' })
    expect(() => p.codeVerifier()).toThrow(/code verifier/)
    p.saveCodeVerifier('verifier-123')
    expect(p.codeVerifier()).toBe('verifier-123')
    expect(store.map.size).toBe(0)
  })

  it('refuses to open a non-https authorization URL', async () => {
    const opened: string[] = []
    const p = new AdfOAuthClientProvider('https://mcp.example.com', makeStore(),
      { openUrl: (u) => { opened.push(u) } },
      { redirectUrl: 'http://127.0.0.1:5000/callback' })
    await expect(p.redirectToAuthorization(new URL('http://evil.example.com/authorize'))).rejects.toThrow(/non-https/)
    expect(opened).toEqual([])
    await p.redirectToAuthorization(new URL('https://as.example.com/authorize?state=x'))
    expect(opened).toEqual(['https://as.example.com/authorize?state=x'])
  })

  it('maps invalidateCredentials scopes to the store', async () => {
    const store = makeStore()
    const url = 'https://mcp.example.com'
    const p = new AdfOAuthClientProvider(url, store, io, { redirectUrl: 'http://127.0.0.1:5000/callback' })
    await p.saveTokens({ access_token: 'tok', token_type: 'Bearer' })
    await p.saveClientInformation({ client_id: 'abc', redirect_uris: [] } as never)

    await p.invalidateCredentials('tokens')
    expect((await p.tokens())).toBeUndefined()
    expect((await p.clientInformation())?.client_id).toBe('abc')

    await p.invalidateCredentials('all')
    expect(store.map.has(url)).toBe(false)
  })
})

describe('startOAuthCallbackServer', () => {
  it('resolves waitForCode with the code when state matches, and serves a close-tab page', async () => {
    const server = await startOAuthCallbackServer(() => 'good-state')
    toClose.push({ close: () => server.close() })

    const res = await fetch(`${server.url}?code=xyz&state=good-state`)
    expect(res.status).toBe(200)
    expect((await res.text()).toLowerCase()).toContain('authorization complete')
    await expect(server.waitForCode).resolves.toBe('xyz')
  })

  it('binds loopback only', async () => {
    const server = await startOAuthCallbackServer(() => 'good-state')
    toClose.push({ close: () => server.close() })
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)
  })

  it('answers 400 on a state mismatch but KEEPS listening, then resolves on a later valid callback', async () => {
    const server = await startOAuthCallbackServer(() => 'good-state')
    toClose.push({ close: () => server.close() })

    // Stray/forged hit: 400, but the listener must stay up (no DoS teardown).
    const bad = await fetch(`${server.url}?code=xyz&state=bad-state`)
    expect(bad.status).toBe(400)

    // waitForCode is still pending — a subsequent genuine redirect resolves it.
    const good = await fetch(`${server.url}?code=real&state=good-state`)
    expect(good.status).toBe(200)
    await expect(server.waitForCode).resolves.toBe('real')
  })

  it('rejects waitForCode when close() is called before a callback', async () => {
    const server = await startOAuthCallbackServer(() => 'good-state')
    server.close()
    await expect(server.waitForCode).rejects.toThrow(/closed before/)
  })

  it('is single-use: a second valid callback does not reach the (closed) server', async () => {
    const server = await startOAuthCallbackServer(() => 'good-state')
    toClose.push({ close: () => server.close() })
    const url = server.url

    const first = await fetch(`${url}?code=one&state=good-state`)
    expect(first.status).toBe(200)
    await expect(server.waitForCode).resolves.toBe('one')

    // The listener has closed; a second request should fail to connect.
    await expect(fetch(`${url}?code=two&state=good-state`)).rejects.toThrow()
  })

  it('times out and rejects waitForCode', async () => {
    const server = await startOAuthCallbackServer(() => 'good-state', 150)
    toClose.push({ close: () => server.close() })
    await expect(server.waitForCode).rejects.toThrow(/timed out/i)
  })
})

/**
 * Mock authorization server shaped like Google's: no registration endpoint,
 * client_secret_post / client_secret_basic only, and a token endpoint that
 * rejects any request without the client secret.
 */
async function startSecretAS(client: { id: string; secret: string }, { scopesSupported, rejectClient = false }: { scopesSupported?: string[]; rejectClient?: boolean } = {}) {
  const hits = { token: 0, grants: [] as string[], withSecret: [] as boolean[] }
  let origin = ''
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', origin)
    if (scopesSupported && url.pathname === '/.well-known/oauth-protected-resource') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ resource: origin, authorization_servers: [origin], scopes_supported: scopesSupported }))
      return
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        issuer: origin,
        authorization_endpoint: `https://127.0.0.1:${new URL(origin).port}/authorize`,
        token_endpoint: `${origin}/token`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
      }))
      return
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      hits.token++
      const params = new URLSearchParams(await readBody(req))
      hits.grants.push(params.get('grant_type') ?? '')
      const basic = req.headers.authorization?.startsWith('Basic ')
        ? Buffer.from(req.headers.authorization.slice(6), 'base64').toString('utf8')
        : ''
      const ok = basic === `${client.id}:${client.secret}`
        || (params.get('client_id') === client.id && params.get('client_secret') === client.secret)
      hits.withSecret.push(ok)
      if (!ok) {
        res.writeHead(rejectClient ? 401 : 400, { 'content-type': 'application/json' })
        res.end(JSON.stringify(rejectClient ? { error: 'invalid_client' } : { error: 'invalid_request', error_description: 'client_secret is missing.' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ access_token: `access-${hits.token}`, token_type: 'Bearer', expires_in: 3600, refresh_token: `refresh-${hits.token}` }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    origin,
    hits,
    close: () => new Promise<void>((r) => {
      ;(server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.()
      server.close(() => r())
    }),
  }
}

/** The browser hop: follow the authorization URL straight to the loopback callback. */
const browserIO = (): McpHttpOAuthIO => ({
  openUrl: async (authUrl: string) => {
    const u = new URL(authUrl)
    await fetch(`${u.searchParams.get('redirect_uri')}?code=the-code&state=${encodeURIComponent(u.searchParams.get('state')!)}`)
  },
  log: () => {},
})

describe('owner-supplied OAuth client (authorization server without dynamic registration)', () => {
  const client = { id: 'owner-client.apps.googleusercontent.com', secret: 'owner-secret' }

  it('first exchange: sends the stored client secret and is authorized', async () => {
    const as = await startSecretAS(client)
    toClose.push(as)
    const store = makeStore()
    await saveOwnerOAuthClient(store, as.origin, { client_id: client.id, client_secret: client.secret })

    expect(await runMcpHttpOAuthFlow(as.origin, store, browserIO())).toEqual({ authorized: true })
    expect(as.hits.grants).toEqual(['authorization_code'])
    expect(as.hits.withSecret).toEqual([true])
    expect(store.map.get(as.origin)?.tokens?.access_token).toBe('access-1')
    // Client and tokens are bound to the authorization server that accepted them.
    const issuer = expect.stringContaining(as.origin)
    expect(store.map.get(as.origin)?.clientInformation).toEqual({ client_id: client.id, client_secret: client.secret, issuer })
    expect(store.map.get(as.origin)?.tokens).toMatchObject({ issuer })
  })

  it('a server that requires a client file: with none stored (after sign out) the flow asks for it and never opens the browser', async () => {
    const as = await startSecretAS(client)
    toClose.push(as)
    const store = makeStore()
    await saveOwnerOAuthClient(store, as.origin, { client_id: client.id, client_secret: client.secret })
    expect(await runMcpHttpOAuthFlow(as.origin, store, browserIO(), { clientFile: 'client.json' })).toEqual({ authorized: true })

    await store.invalidate(as.origin, 'all') // Sign out
    const opened: string[] = []
    const io: McpHttpOAuthIO = { openUrl: async (u: string) => { opened.push(u) }, log: () => {} }
    expect(await runMcpHttpOAuthFlow(as.origin, store, io, { clientFile: 'client.json' }))
      .toEqual({ authorized: false, error: 'client.json is not stored. Choose it again in ADF Studio Settings → MCP Servers.' })
    expect(opened).toEqual([])
    expect(as.hits.token).toBe(1)
  })

  it('a server that rejects the stored client mid sign-in (deleted client, reset secret) says so and asks for a current file, not dynamic registration', async () => {
    const as = await startSecretAS(client, { rejectClient: true })
    toClose.push(as)
    const store = makeStore()
    await saveOwnerOAuthClient(store, as.origin, { client_id: client.id, client_secret: 'reset-secret' })
    const rec = store.map.get(as.origin)!
    store.map.set(as.origin, { ...rec, tokens: { access_token: 'old', token_type: 'Bearer', refresh_token: 'r' } })
    const opened: string[] = []
    const io: McpHttpOAuthIO = { openUrl: async (u: string) => { opened.push(u) }, log: () => {} }

    // The refresh gets invalid_client; the SDK clears the client and retries.
    expect(await runMcpHttpOAuthFlow(as.origin, store, io, { clientFile: 'client.json' }))
      .toEqual({ authorized: false, error: 'The authorization server rejected the OAuth client in client.json. Choose a current client file in ADF Studio Settings → MCP Servers.' })
    expect(as.hits.grants).toEqual(['refresh_token'])
    expect(opened).toEqual([])
  })

  it('a connect without the owner client stored fails plainly instead of attempting dynamic registration', async () => {
    const as = await startSecretAS(client)
    toClose.push(as)
    const provider = buildOAuthProviderFactory(() => makeStore(), { openUrl: () => {}, log: () => {} }, () => ({ clientFile: 'client.json' }))(
      { name: 'srv', transport: 'http', url: as.origin, oauth: true } as never)!
    await expect(auth(provider, { serverUrl: as.origin })).rejects.toThrow('client.json is not stored. Choose it again in ADF Studio Settings → MCP Servers.')
    expect(as.hits.token).toBe(0)
  })

  /** A manager whose http transport runs the SDK's auth() on start, as the real transport does on a 401. */
  class AuthOnStartManager extends McpClientManager {
    attempts = 0
    protected override createHttpTransport(url: URL, opts: { authProvider?: AdfOAuthClientProvider } | undefined): never {
      this.attempts++
      return {
        async start() {
          await auth(opts!.authProvider!, { serverUrl: url.origin })
          throw new Error('unexpected: auth() did not throw')
        },
        async send() {},
        async close() {},
      } as never
    }
  }

  it('a connect whose stored client the server rejects fails once with the rejection, not retried into "is not stored"', async () => {
    const as = await startSecretAS(client, { rejectClient: true })
    toClose.push(as)
    const store = makeStore()
    await saveOwnerOAuthClient(store, as.origin, { client_id: client.id, client_secret: 'reset-secret' })
    store.map.set(as.origin, { ...store.map.get(as.origin)!, tokens: { access_token: 'old', token_type: 'Bearer', refresh_token: 'r' } })
    const mgr = new AuthOnStartManager(undefined, buildOAuthProviderFactory(() => store, undefined, () => ({ clientFile: 'client.json' })))
    toClose.push({ close: () => mgr.disconnect('srv') })

    expect(await mgr.connect({ name: 'srv', transport: 'http', url: as.origin, oauth: true } as never)).toBeNull()
    expect(mgr.attempts).toBe(1)
    expect(mgr.getServerState('srv')).toMatchObject({
      status: 'error',
      error: 'The authorization server rejected the OAuth client in client.json. Choose a current client file in ADF Studio Settings → MCP Servers.',
    })
  })

  it('a connect with no owner client stored fails once with "is not stored"', async () => {
    const as = await startSecretAS(client)
    toClose.push(as)
    const mgr = new AuthOnStartManager(undefined, buildOAuthProviderFactory(() => makeStore(), undefined, () => ({ clientFile: 'client.json' })))
    toClose.push({ close: () => mgr.disconnect('srv') })

    expect(await mgr.connect({ name: 'srv', transport: 'http', url: as.origin, oauth: true } as never)).toBeNull()
    expect(mgr.attempts).toBe(1)
    expect(mgr.getServerState('srv')).toMatchObject({ status: 'error', error: 'client.json is not stored. Choose it again in ADF Studio Settings → MCP Servers.' })
    expect(as.hits.token).toBe(0)
  })

  it('first exchange: a client without its secret is rejected by the token endpoint and stores no token', async () => {
    const as = await startSecretAS(client)
    toClose.push(as)
    const store = makeStore()
    await saveOwnerOAuthClient(store, as.origin, { client_id: client.id } as OwnerOAuthClient)

    const result = await runMcpHttpOAuthFlow(as.origin, store, browserIO())
    expect(result.authorized).toBe(false)
    expect(result.error).toContain('client_secret is missing')
    expect(as.hits.withSecret).toEqual([false])
    expect(store.map.get(as.origin)?.tokens).toBeUndefined()
  })

  it('refresh: the silent connect provider sends the stored client secret', async () => {
    const as = await startSecretAS(client)
    toClose.push(as)
    const store = makeStore()
    await saveOwnerOAuthClient(store, as.origin, { client_id: client.id, client_secret: client.secret })
    const rec = store.map.get(as.origin)!
    store.map.set(as.origin, { ...rec, tokens: { access_token: 'stale', token_type: 'Bearer', refresh_token: 'seed-refresh' } })

    const openUrl = vi.fn()
    const provider = buildOAuthProviderFactory(() => store, { openUrl, log: () => {} })({ name: 'srv', transport: 'http', url: as.origin, oauth: true } as never)!

    expect(await auth(provider, { serverUrl: as.origin })).toBe('AUTHORIZED')
    expect(as.hits.grants).toEqual(['refresh_token'])
    expect(as.hits.withSecret).toEqual([true])
    expect(openUrl).not.toHaveBeenCalled()
    expect(store.map.get(as.origin)?.tokens?.access_token).toBe('access-1')
  })

  it('refresh: without the secret the token endpoint rejects the refresh', async () => {
    const as = await startSecretAS(client)
    toClose.push(as)
    const store = makeStore()
    store.map.set(as.origin, {
      updatedAt: Date.now(),
      serverUrl: canonicalizeServerUrl(as.origin),
      clientInformation: { client_id: client.id } as never,
      tokens: { access_token: 'stale', token_type: 'Bearer', refresh_token: 'seed-refresh' },
    })
    const provider = buildOAuthProviderFactory(() => store, { openUrl: () => {}, log: () => {} })({ name: 'srv', transport: 'http', url: as.origin, oauth: true } as never)!

    await expect(auth(provider, { serverUrl: as.origin })).rejects.toThrow('client_secret is missing')
    expect(as.hits.withSecret).toEqual([false])
  })

  it('requests the configured scopes, not every scope the server lists; without any it requests the listed ones as before', async () => {
    const scopesAsked: (string | null)[] = []
    const io: McpHttpOAuthIO = {
      openUrl: async (authUrl: string) => { scopesAsked.push(new URL(authUrl).searchParams.get('scope')); await browserIO().openUrl(authUrl) },
      log: () => {},
    }
    for (const scopes of [['read'], undefined]) {
      const as = await startSecretAS(client, { scopesSupported: ['read', 'write', 'admin'] })
      toClose.push(as)
      const store = makeStore()
      await saveOwnerOAuthClient(store, as.origin, { client_id: client.id, client_secret: client.secret })
      expect(await runMcpHttpOAuthFlow(as.origin, store, io, { scopes })).toEqual({ authorized: true })
    }
    expect(scopesAsked).toEqual(['read', 'read write admin'])
  })

  it('saveOwnerOAuthClient keeps tokens for the same client and drops them for a different one', async () => {
    const store = makeStore()
    const url = 'https://mcp.example.test/mcp'
    store.map.set(url, { updatedAt: 1, clientInformation: { client_id: 'a' } as never, tokens: { access_token: 't', token_type: 'Bearer' } })
    await saveOwnerOAuthClient(store, url, { client_id: 'a', client_secret: 'new' })
    expect(store.map.get(url)?.tokens?.access_token).toBe('t')
    await saveOwnerOAuthClient(store, url, { client_id: 'b', client_secret: 's' })
    expect(store.map.get(url)?.tokens).toBeUndefined()
    expect(store.map.get(url)?.clientInformation).toEqual({ client_id: 'b', client_secret: 's' })
  })
})

describe('ownerClientReady', () => {
  const url = 'https://mcp.example.com/mcp'
  it('is true without a client file, or with a client id, whatever the store holds', async () => {
    const store = makeStore()
    expect(await ownerClientReady(store, url, undefined)).toBe(true)
    expect(await ownerClientReady(store, url, {})).toBe(true)
    expect(await ownerClientReady(store, url, { clientId: 'id', clientFile: 'client.json' })).toBe(true)
  })
  it('with a client file, is true only when the store holds the client', async () => {
    const store = makeStore()
    expect(await ownerClientReady(store, url, { clientFile: 'client.json' })).toBe(false)
    await saveOwnerOAuthClient(store, url, { client_id: 'a', client_secret: 's' })
    expect(await ownerClientReady(store, url, { clientFile: 'client.json' })).toBe(true)
  })
})

describe('parseOAuthClientFile', () => {
  it("reads Google's Desktop (installed) client JSON and a flat client", () => {
    expect(parseOAuthClientFile(JSON.stringify({ installed: { client_id: 'id', client_secret: 'sec', redirect_uris: ['http://localhost'] } })))
      .toEqual({ client_id: 'id', client_secret: 'sec' })
    expect(parseOAuthClientFile(JSON.stringify({ client_id: 'id', client_secret: 'sec' }))).toEqual({ client_id: 'id', client_secret: 'sec' })
  })

  it('rejects a client without its secret, before any browser sign-in', () => {
    for (const file of [{ client_id: 'id' }, { client_id: 'id', client_secret: '' }, { installed: { client_id: 'id' } }]) {
      expect(() => parseOAuthClientFile(JSON.stringify(file))).toThrow('Not an OAuth client file: client_secret is missing.')
    }
  })

  it('reads a Desktop client saved with a UTF-8 byte order mark (Windows editors)', () => {
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify({ installed: { client_id: 'id', client_secret: 'sec' } }))])
    expect(parseOAuthClientFile(bom.toString('utf8'))).toEqual({ client_id: 'id', client_secret: 'sec' })
  })

  it('rejects a Web application client and asks for a Desktop client', () => {
    expect(() => parseOAuthClientFile(JSON.stringify({ web: { client_id: 'id', client_secret: 'SECRET' } })))
      .toThrow('Not an OAuth client file: it is a Web application client; create a Desktop app client.')
  })

  it('rejects a Google service-account key and a gcloud credentials file, so a wrong file never replaces the client', () => {
    const serviceAccount = { type: 'service_account', client_id: '1043210987654321', private_key: 'SECRET' }
    const gcloud = { type: 'authorized_user', client_id: 'id.apps.googleusercontent.com', client_secret: 'SECRET', refresh_token: 'SECRET' }
    for (const file of [serviceAccount, gcloud]) {
      expect(() => parseOAuthClientFile(JSON.stringify(file)))
        .toThrow('Not an OAuth client file: it is a service account or gcloud credentials file, not an OAuth client.')
    }
  })

  it('rejects files that are not a client, without echoing their content', () => {
    for (const bad of ['not json SECRET', '[]', JSON.stringify({ installed: { client_secret: 'SECRET' } }), JSON.stringify({ client_id: 'id', client_secret: 7 })]) {
      expect(() => parseOAuthClientFile(bad)).toThrow(/^Not an OAuth client file/)
      try { parseOAuthClientFile(bad) } catch (e) { expect((e as Error).message).not.toContain('SECRET') }
    }
  })
})

