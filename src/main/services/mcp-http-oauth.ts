import { createServer } from 'http'
import type { Server } from 'http'
import { randomBytes } from 'crypto'
import { mcpAuth } from './mcp-sdk'
import type { AddressInfo } from 'net'
import type {
  OAuthClientProvider,
  OAuthDiscoveryState,
  AuthResult,
} from '@modelcontextprotocol/sdk/client/auth.js'
import type {
  OAuthClientMetadata,
  OAuthClientInformationMixed,
  OAuthClientInformationFull,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js'
import type { McpOAuthStore, McpOAuthRecord } from './mcp-oauth.types'
import { canonicalizeServerUrl } from './mcp-oauth.types'
import { mcpHttpFetch, RedirectRefusedError } from '../utils/guarded-fetch'
import type { McpHttpOAuthClientOpts } from '../../shared/utils/mcp-config'

/**
 * Interactive HTTP-OAuth for remote (`type: 'http'`) MCP servers — the
 * browser-consent alternative to pasting a bearer token (see
 * docs/design/mcp-http-oauth.md, sub-task A).
 *
 * Runtime-agnostic core — MUST NOT import 'electron'. Like
 * mcp-auth-preflight.ts, each runtime supplies its IO:
 *  - Studio passes `openUrl: shell.openExternal` (+ a logger).
 *  - Headless runtimes best-effort open + log; v1 runtime is Studio-only
 *    interactive, so the daemon never drives this flow (it relies on an
 *    agent-sealed token instead — fail plainly otherwise).
 *
 * The SDK's `auth()` orchestrator does all the protocol work (RFC 9728 →
 * RFC 8414/OIDC discovery → RFC 7591 DCR → PKCE → refresh); this module only
 * supplies an `OAuthClientProvider` (store-backed persistence + browser
 * redirect) and a loopback callback server to receive the authorization code.
 */

/** ~5 min — matches the interactive-auth timeout used elsewhere (preflight). */
const DEFAULT_FLOW_TIMEOUT_MS = 300_000

/**
 * Injected IO. Studio passes `shell.openExternal`; headless best-effort.
 * Mirrors McpAuthPreflightIO's split — no 'electron' dependency in this file.
 */
export interface McpHttpOAuthIO {
  /** Open the (https) authorization URL in the user's browser. */
  openUrl(url: string): void | Promise<void>
  log?(msg: string): void
}

export interface AdfOAuthClientProviderOpts {
  /** Pre-registered client id (skips DCR); otherwise DCR registers one. */
  clientId?: string
  /** Requested OAuth scopes. */
  scopes?: string[]
  /** The owner's client file, when it is the server's only client (no dynamic registration). */
  clientFile?: string
  /** Loopback callback URL — set by the flow after the callback server binds. */
  redirectUrl: string
}

/** Log a URL with its query stripped (state/code/PKCE never reach the log). */
function urlWithoutQuery(url: string | URL): string {
  try {
    const u = typeof url === 'string' ? new URL(url) : url
    return `${u.origin}${u.pathname}`
  } catch {
    return '<url>'
  }
}

/** What the owner can do about a redirect that was refused: only the MCP server's own address is theirs to change. */
export function refusedRedirectAdvice(refused: RedirectRefusedError, serverUrl: string): string {
  const [from, to] = [new URL(serverUrl), new URL(refused.target)]
  if (new URL(refused.requested).href === from.href) {
    const moved = `This MCP server has moved to ${refused.target}. Nothing was sent there.`
    // The query can hold a key: it is not shown.
    const query = from.search ? ' Keep the part of the present URL from "?" on.' : ''
    if (from.protocol !== 'https:' || to.protocol === 'https:') return `${moved} If you trust that address, set it as the server's URL.${query}`
    // A server behind a TLS proxy names the address it sees itself.
    const secure = to.host === from.host ? refused.target.replace(/^http:/, 'https:') : urlWithoutQuery(from)
    return `${moved} That address is not encrypted: do not use it. ${secure === urlWithoutQuery(from)
      ? 'Its provider has to correct the redirect.' : `Set ${secure} as the server's URL instead.${query}`}`
  }
  return `The sign-in service at ${urlWithoutQuery(refused.requested)} redirects to ${refused.target}. No credentials were sent there. Changing the server's URL does not help: its provider has to publish the new sign-in address.`
}

/** The server's owner client is not stored or was rejected; only the owner can fix it. */
export class OAuthClientMissingError extends Error {}

/** Whether a sign-in can start without dynamic registration: true unless the owner's client file is required and `store` holds no client. */
export async function ownerClientReady(store: McpOAuthStore, url: string, opts: { clientId?: string; clientFile?: string } | undefined): Promise<boolean> {
  return !opts?.clientFile || !!opts.clientId || !!(await store.get(url))?.clientInformation
}

/**
 * `OAuthClientProvider` backed by an {@link McpOAuthStore}. Tokens, the
 * DCR-issued client registration, and the discovery cache persist through the
 * store (sealed at rest by the concrete store); the PKCE code verifier and the
 * per-flow `state` are in-memory (ephemeral — must not cross sessions).
 */
export class AdfOAuthClientProvider implements OAuthClientProvider {
  private _codeVerifier: string | undefined
  private _state: string | undefined
  /** The server rejected the stored client (the SDK cleared it to retry). */
  private _clientRejected = false
  /** Serializes read-modify-write of the single store record for this URL. */
  private _writeChain: Promise<void> = Promise.resolve()

  constructor(
    private readonly serverUrl: string,
    private readonly store: McpOAuthStore,
    private readonly io: McpHttpOAuthIO,
    private readonly opts: AdfOAuthClientProviderOpts,
  ) {}

  get redirectUrl(): string {
    return this.opts.redirectUrl
  }

  get clientMetadata(): OAuthClientMetadata {
    const scopes = this.opts.scopes
    return {
      client_name: 'ADF Studio',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      ...(scopes && scopes.length ? { scope: scopes.join(' ') } : {}),
    }
  }

  /** The state generated for the in-flight authorization (callback validates). */
  get lastState(): string | undefined {
    return this._state
  }

  state(): string {
    // Fresh cryptographically-random state per authorization; retained so the
    // loopback callback can reject a mismatched/forged redirect.
    this._state = randomBytes(32).toString('base64url')
    return this._state
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    // A statically-known client id short-circuits DCR.
    if (this.opts.clientId) return { client_id: this.opts.clientId }
    const info = (await this.store.get(this.serverUrl))?.clientInformation
    // Without the owner's client the SDK would register one dynamically, which
    // such a server doesn't offer. Sign out removes it, and so does the SDK
    // when the server rejects it (invalid_client) before it retries.
    if (!info && this.opts.clientFile) {
      throw new OAuthClientMissingError(this._clientRejected
        ? `The authorization server rejected the OAuth client in ${this.opts.clientFile}. Choose a current client file in ADF Studio Settings → MCP Servers.`
        : `${this.opts.clientFile} is not stored. Choose it again in ADF Studio Settings → MCP Servers.`)
    }
    return info
  }

  async saveClientInformation(info: OAuthClientInformationMixed): Promise<void> {
    // REQUIRED for DCR — auth() throws without it. DCR yields a full record.
    await this.merge({ clientInformation: info as OAuthClientInformationFull })
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    const record = await this.store.get(this.serverUrl)
    return record?.tokens
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    await this.merge({ tokens })
  }

  async saveDiscoveryState(discoveryState: OAuthDiscoveryState): Promise<void> {
    await this.merge({ discoveryState })
  }

  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    const record = await this.store.get(this.serverUrl)
    return record?.discoveryState
  }

  saveCodeVerifier(codeVerifier: string): void {
    this._codeVerifier = codeVerifier
  }

  codeVerifier(): string {
    if (!this._codeVerifier) {
      throw new Error('No PKCE code verifier available — authorization was not started in this flow')
    }
    return this._codeVerifier
  }

  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): Promise<void> {
    switch (scope) {
      case 'verifier':
        this._codeVerifier = undefined
        return
      case 'discovery': {
        // The store's invalidate has no 'discovery' scope; drop just that field.
        const record = await this.store.get(this.serverUrl)
        if (record?.discoveryState) {
          const { discoveryState: _drop, ...rest } = record
          await this.store.save(this.serverUrl, {
            ...rest,
            serverUrl: canonicalizeServerUrl(this.serverUrl),
            updatedAt: Date.now(),
          })
        }
        return
      }
      case 'all':
        // The SDK clears everything only when the server rejects the client.
        this._clientRejected = true
        this._codeVerifier = undefined
        this._state = undefined
        await this.store.invalidate(this.serverUrl, 'all')
        return
      case 'tokens':
        await this.store.invalidate(this.serverUrl, 'tokens')
        return
      case 'client':
        await this.store.invalidate(this.serverUrl, 'client')
        return
    }
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    // Only ever send the browser to an https URL from SDK discovery.
    if (authorizationUrl.protocol !== 'https:') {
      throw new Error(`Refusing to open non-https authorization URL (${authorizationUrl.protocol})`)
    }
    this.io.log?.(`[MCP][oauth] Opening authorization URL: ${urlWithoutQuery(authorizationUrl)}`)
    await Promise.resolve(this.io.openUrl(authorizationUrl.toString()))
  }

  /** Read-modify-write the single store record, serialized against races. */
  private merge(patch: Partial<Omit<McpOAuthRecord, 'updatedAt'>>): Promise<void> {
    const run = this._writeChain.then(async () => {
      const existing = (await this.store.get(this.serverUrl)) ?? { updatedAt: 0 }
      // Stamp the minted-for url on every write so the store can URL-bind the
      // sealed token (a tampered .adf that swaps the url keeps the name but
      // cannot claim this record).
      await this.store.save(this.serverUrl, {
        ...existing,
        ...patch,
        serverUrl: canonicalizeServerUrl(this.serverUrl),
        updatedAt: Date.now(),
      })
    })
    // Keep the chain alive even if one write rejects.
    this._writeChain = run.catch(() => {})
    return run
  }
}

export interface OAuthCallbackServer {
  /** Bound loopback callback URL, e.g. http://127.0.0.1:54321/callback. */
  url: string
  /** Resolves with the authorization `code` once a valid callback arrives. */
  waitForCode: Promise<string>
  /** Stop listening and settle the wait (idempotent). */
  close(): void
}

/**
 * Loopback OAuth callback server: binds 127.0.0.1:0 (ephemeral port — per
 * locked decision #4, no fixed port ⇒ no EADDRINUSE class), serves a single
 * `GET /callback?code=...&state=...`, validates `state` against
 * `expectedState()`, and resolves `waitForCode` with the code. Single-use and
 * hard-timed-out; binds loopback only.
 */
export function startOAuthCallbackServer(
  expectedState: () => string | undefined,
  timeoutMs: number = DEFAULT_FLOW_TIMEOUT_MS,
): Promise<OAuthCallbackServer> {
  return new Promise<OAuthCallbackServer>((resolveServer, rejectServer) => {
    let resolveCode!: (code: string) => void
    let rejectCode!: (err: Error) => void
    const waitForCode = new Promise<string>((res, rej) => {
      resolveCode = res
      rejectCode = rej
    })
    // Never let waitForCode reject unhandled if no one awaits it yet.
    waitForCode.catch(() => {})

    let settled = false
    let timer: NodeJS.Timeout | undefined
    // A stray/forged loopback hit (wrong or absent state) MUST NOT tear down the
    // in-flight authorization — the ephemeral port is reachable by any local
    // process or a port-scanning web page, so settling on the first mismatch is
    // a trivial local DoS. We answer 400 and keep listening for the genuine
    // redirect. Capped so a flood still cannot hold the port open past the
    // timeout.
    let strayMismatches = 0
    const MAX_STRAY_MISMATCHES = 50

    const server: Server = createServer((req, res) => {
      const host = req.headers.host ?? '127.0.0.1'
      let parsed: URL
      try {
        parsed = new URL(req.url ?? '/', `http://${host}`)
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain' })
        res.end('Bad request')
        return
      }
      if (parsed.pathname !== '/callback') {
        res.writeHead(404, { 'content-type': 'text/plain' })
        res.end('Not found')
        return
      }
      const state = parsed.searchParams.get('state') ?? undefined
      const code = parsed.searchParams.get('code') ?? undefined
      const oauthError = parsed.searchParams.get('error') ?? undefined

      const expected = expectedState()
      if (!expected || state !== expected) {
        // Do NOT settle: this is a stray/forged hit, not the real AS redirect.
        // Answer 400 and keep listening so the genuine callback can still land.
        res.writeHead(400, { 'content-type': 'text/html' })
        res.end(errorPage('State mismatch — this authorization request could not be verified.'))
        strayMismatches++
        if (strayMismatches >= MAX_STRAY_MISMATCHES) {
          finish(() => rejectCode(new Error(
            `OAuth callback aborted after ${MAX_STRAY_MISMATCHES} stray requests with mismatched state`,
          )))
        }
        return
      }
      // From here on `state === expected`, so these ARE genuine AS responses —
      // settling (success / AS error / missing code) is correct.
      if (oauthError) {
        res.writeHead(400, { 'content-type': 'text/html' })
        res.end(errorPage(`Authorization failed: ${oauthError}`))
        finish(() => rejectCode(new Error(`Authorization server returned error: ${oauthError}`)))
        return
      }
      if (!code) {
        res.writeHead(400, { 'content-type': 'text/html' })
        res.end(errorPage('Authorization response was missing a code.'))
        finish(() => rejectCode(new Error('OAuth callback missing authorization code')))
        return
      }
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end(successPage())
      // Single-use: settle with the code and stop accepting further callbacks.
      finish(() => resolveCode(code))
    })

    // Settle exactly once: run the resolve/reject, stop the timer, close the
    // listener. `close()` (external) routes here too.
    function finish(fn: () => void): void {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      fn()
      try { server.close() } catch { /* already closing */ }
    }

    server.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return
      // Pre-bind failure: reject the whole start.
      rejectServer(new Error(`Cannot start OAuth callback server on 127.0.0.1: ${err.message}`))
    })

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo
      const url = `http://127.0.0.1:${addr.port}/callback`
      timer = setTimeout(() => {
        finish(() => rejectCode(new Error(`OAuth authorization timed out after ${Math.round(timeoutMs / 1000)}s`)))
      }, timeoutMs)
      timer.unref?.()
      resolveServer({
        url,
        waitForCode,
        close(): void {
          finish(() => rejectCode(new Error('OAuth callback server closed before authorization completed')))
        },
      })
    })
  })
}

/**
 * Drive an interactive HTTP-OAuth sign-in for one remote MCP server end to
 * end: start the loopback callback server, run the SDK `auth()` orchestrator,
 * open the browser on `'REDIRECT'`, await the code, exchange it, and persist
 * tokens (+ DCR client info + discovery) into the store. The callback server
 * is always closed. Expected auth failures return `{ authorized: false, error }`
 * rather than throwing; token/code values never reach the log.
 *
 * `signal` lets the caller cancel a flow still waiting for its callback (the
 * daemon's sign-in request was denied, or the agent stopped): the listener
 * closes and the flow returns `{ authorized: false }` at once.
 */
export async function runMcpHttpOAuthFlow(
  serverUrl: string,
  store: McpOAuthStore,
  io: McpHttpOAuthIO,
  opts?: McpHttpOAuthClientOpts & { timeoutMs?: number; signal?: AbortSignal },
): Promise<{ authorized: boolean; error?: string }> {
  const log = io.log ?? (() => {})
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_FLOW_TIMEOUT_MS

  // A single overall deadline that ALSO bounds the auth() network hops
  // (discovery + DCR before redirect, code→token exchange after). The loopback
  // server's own timer only rejects waitForCode; without this an auth-server
  // that accepts the request then stalls the response would hang the flow up to
  // undici's ~300s body timeout, blocking the awaiting IPC. On the deadline we
  // abort the in-flight fetch → auth() rejects → surfaces as {authorized:false}.
  const controller = new AbortController()
  const deadline = setTimeout(() => controller.abort(), timeoutMs)
  deadline.unref?.()
  // fetchFn threaded into auth() so its discovery/DCR/token fetches share the
  // deadline signal. They go out as the MCP transport's do: each hop checked
  // by the egress guard and connected to a checked address (MCP_HTTP_EGRESS).
  // Redirects are followed there, not by the SDK, which stops at the origin:
  // discovery may move to another one, credentials may not.
  const send = mcpHttpFetch()
  const fetchFn = (input: string | URL, init?: RequestInit): Promise<Response> =>
    send(input, { ...init, redirect: 'follow', signal: controller.signal })

  let provider: AdfOAuthClientProvider | undefined
  const server = await startOAuthCallbackServer(() => provider?.lastState, timeoutMs)
  provider = new AdfOAuthClientProvider(serverUrl, store, io, {
    clientId: opts?.clientId,
    scopes: opts?.scopes,
    clientFile: opts?.clientFile,
    redirectUrl: server.url,
  })
  const cancel = (): void => {
    controller.abort()
    server.close()
  }
  if (opts?.signal?.aborted) cancel()
  else opts?.signal?.addEventListener('abort', cancel, { once: true })

  try {
    log(`[MCP][oauth] Starting authorization for ${urlWithoutQuery(serverUrl)}`)
    const { auth } = mcpAuth()
    // Without an explicit scope the SDK requests every scope the server lists.
    const r1: AuthResult = await auth(provider, { serverUrl, scope: provider.clientMetadata.scope, fetchFn })
    if (r1 === 'AUTHORIZED') {
      // Valid token/refresh already in the store — nothing interactive to do.
      log('[MCP][oauth] Already authorized (existing token/refresh) — no browser step')
      return { authorized: true }
    }

    // 'REDIRECT' — the browser is opening; await the loopback callback.
    log('[MCP][oauth] Awaiting authorization callback…')
    const code = await server.waitForCode
    const r2: AuthResult = await auth(provider, { serverUrl, authorizationCode: code, fetchFn })
    if (r2 === 'AUTHORIZED') {
      log('[MCP][oauth] Authorization complete — tokens stored')
      return { authorized: true }
    }
    return { authorized: false, error: 'Authorization did not complete (unexpected redirect after code exchange)' }
  } catch (err) {
    const message = opts?.signal?.aborted
      ? 'OAuth authorization was cancelled'
      : controller.signal.aborted
        ? `OAuth authorization timed out after ${Math.round(timeoutMs / 1000)}s`
        : err instanceof RedirectRefusedError
          ? refusedRedirectAdvice(err, serverUrl)
          : (err instanceof Error ? err.message : String(err))
    log(`[MCP][oauth] Authorization failed: ${message}`)
    return { authorized: false, error: message }
  } finally {
    opts?.signal?.removeEventListener('abort', cancel)
    clearTimeout(deadline)
    server.close()
  }
}

function successPage(): string {
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>Authorization complete</title></head>',
    '<body style="font-family:system-ui,sans-serif;background:#111;color:#eee;display:flex;',
    'min-height:100vh;align-items:center;justify-content:center;margin:0">',
    '<main style="text-align:center;max-width:26rem;padding:2rem">',
    '<h1 style="font-size:1.25rem;margin:0 0 .5rem">Authorization complete</h1>',
    '<p style="opacity:.75;margin:0">You can close this tab and return to ADF Studio.</p>',
    '</main></body></html>',
  ].join('')
}

function errorPage(detail: string): string {
  const safe = detail.replace(/[<>&]/g, (c) => (c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&amp;'))
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>Authorization failed</title></head>',
    '<body style="font-family:system-ui,sans-serif;background:#111;color:#eee;display:flex;',
    'min-height:100vh;align-items:center;justify-content:center;margin:0">',
    '<main style="text-align:center;max-width:26rem;padding:2rem">',
    '<h1 style="font-size:1.25rem;margin:0 0 .5rem">Authorization failed</h1>',
    `<p style="opacity:.75;margin:0">${safe}</p>`,
    '</main></body></html>',
  ].join('')
}

/** An OAuth client the owner registered with the provider themselves. */
export interface OwnerOAuthClient {
  client_id: string
  client_secret: string
}

/**
 * Read an owner-supplied OAuth client file, for authorization servers without
 * dynamic client registration (Google): Google's Desktop client JSON
 * (`installed`) or a flat `{ client_id, client_secret }`. Messages never
 * include the input.
 */
export function parseOAuthClientFile(content: string): OwnerOAuthClient {
  const fail = (why: string): never => {
    throw new Error(`Not an OAuth client file: ${why}.`)
  }
  let doc: unknown
  // Windows editors may save the file with a UTF-8 byte order mark.
  try { doc = JSON.parse(content.replace(/^\uFEFF/, '')) } catch { return fail('it is not valid JSON') }
  const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
  if (!isObject(doc)) return fail('expected a JSON object')
  // A Web application client fails on the random loopback port and gets no refresh token.
  if (doc.web !== undefined && doc.installed === undefined) return fail('it is a Web application client; create a Desktop app client')
  const client = doc.installed ?? doc
  if (!isObject(client)) return fail('expected a JSON object')
  // A Google service-account key or gcloud credentials file names its type; an OAuth client file doesn't.
  if (client.type !== undefined) return fail('it is a service account or gcloud credentials file, not an OAuth client')
  if (typeof client.client_id !== 'string' || client.client_id === '') return fail('client_id is missing')
  if (typeof client.client_secret !== 'string' || client.client_secret === '') return fail('client_secret is missing')
  return { client_id: client.client_id, client_secret: client.client_secret }
}

/**
 * Store an owner-supplied client in the record a dynamic registration would
 * fill, so sign-in, capture into the agent keystore and silent refresh all
 * send it. Tokens minted for a different client are dropped.
 */
export async function saveOwnerOAuthClient(store: McpOAuthStore, serverUrl: string, client: OwnerOAuthClient): Promise<void> {
  const { tokens, ...rest }: Partial<McpOAuthRecord> = (await store.get(serverUrl)) ?? {}
  const sameClient = rest.clientInformation?.client_id === client.client_id
  await store.save(serverUrl, {
    ...rest,
    ...(sameClient && tokens ? { tokens } : {}),
    clientInformation: client as OAuthClientInformationFull,
    updatedAt: Date.now(),
  })
}
