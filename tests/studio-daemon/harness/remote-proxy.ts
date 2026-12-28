import { createServer as createHttpServer, request as httpRequest, type Server } from 'node:http'
import { helloBody } from '../../helpers/hello-proof'
import { listenOnNewPort } from './ports'

/** The header the proxy drops on the way to the daemon. */
const LOCAL_PROOF = 'x-adf-local-proof'
/**
 * The public name the remote proxy forwards as Host, as a TLS proxy or
 * `tailscale serve` does; the daemon allows it through
 * ADF_DAEMON_ALLOWED_HOSTS on its loopback bind.
 */
export const REMOTE_PROXY_HOST = 'adf-remote.studio.test'

/** The remote computer as Studio sees it: a proxy in front of its daemon. */
export interface RemoteProxy {
  server: Server
  port: number
  /** Requests that carried a local proof (a leak: Studio never sends one remotely). */
  proofsSeen: string[]
  /** Path, headers and body of every request. */
  sent: unknown[]
  /** Requests that carried an Authorization header, in order. */
  authorized: string[]
  /** The daemon the proxy forwards to (another computer at the same address: another port). */
  upstream: number
  /** What the proxy itself answers on /remote/hello; null: 404, remote access off; undefined: the daemon answers, as every other request. */
  hello?: { name: string; fingerprint: string } | null
  /**
   * Without `forwardHello`: the device token this computer issued to Studio, as the proxy plays the other computer.
   * Its hello proves it (remote-access.md §5.2.1), and a request with it reaches the daemon with `upstreamToken`
   * (the remote's master token: remote access is off there). Null: it holds no token (another computer).
   */
  issued: { token: string; upstreamToken: string } | null
  /** Every request but /health and /remote/hello answers 401 (the device token was revoked). */
  refuse: boolean
  /** Requests are accepted and never answered (a computer that went away without closing its connections). */
  blackhole: boolean
  /** Every new connection is closed at once (nothing listens there any more). */
  refuseConnections: boolean
  /** Every request but /health answers 502 (a proxy whose daemon behind it is down). */
  gateway: boolean
  /** /remote/hello goes to the daemon, whose remote access is on (`deviceToken`); `hello` then records what it answered. */
  forwardHello: boolean
}

/**
 * Forwards every request to the daemon port, streaming both ways (the client
 * event stream is SSE), as a reverse proxy on another host would, so the
 * daemon treats no request as local.
 */
export async function startRemoteProxy(upstream: number, options: Partial<Pick<RemoteProxy, 'hello' | 'issued' | 'forwardHello'>> = {}): Promise<RemoteProxy> {
  const proxy: RemoteProxy = { server: null as unknown as Server, port: 0, proofsSeen: [], sent: [], authorized: [], upstream, issued: null, refuse: false, blackhole: false, refuseConnections: false, gateway: false, forwardHello: false, ...options }
  proxy.server = createHttpServer(async (req, res) => {
    const path = (req.url ?? '').split('?')[0]
    const headers = { ...req.headers }
    if (headers[LOCAL_PROOF] !== undefined) {
      proxy.proofsSeen.push(`${req.method} ${req.url}`)
      delete headers[LOCAL_PROOF]
    }
    const request = { path: req.url, headers: { ...headers }, body: '' }
    proxy.sent.push(request)
    req.on('data', (chunk: Buffer) => { request.body += chunk })
    if (proxy.blackhole) { req.resume(); return }
    if (headers.authorization) proxy.authorized.push(`${proxy.upstream} ${req.method} ${path}`)
    if (proxy.gateway && path !== '/health') {
      req.resume()
      res.writeHead(502, { 'Content-Type': 'text/plain' })
      res.end('Bad Gateway')
      return
    }
    if (req.method === 'GET' && path === '/remote/hello' && proxy.hello !== undefined && !proxy.forwardHello) {
      req.resume()
      // The daemon that answers at the address shows the hello: nothing answers while it is down.
      const upstream = proxy.upstream
      const alive = await new Promise<boolean>((done) => {
        const probe = httpRequest({ host: '127.0.0.1', port: upstream, method: 'GET', path: '/health', timeout: 2_000 }, (answer) => { answer.resume(); done((answer.statusCode ?? 500) < 500) })
        probe.on('error', () => done(false))
        probe.on('timeout', () => { probe.destroy(); done(false) })
        probe.end()
      })
      if (!alive || upstream !== proxy.upstream) { res.socket?.destroy(); return }
      if (!proxy.hello) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Remote access is off on this computer.', code: 'remote_access_off' })); return }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(helloBody(new URL(req.url ?? '/', 'http://proxy'), { name: proxy.hello.name, fingerprint: proxy.hello.fingerprint, tokens: proxy.issued ? [proxy.issued.token] : [] })))
      return
    }
    if (proxy.refuse && path !== '/health') {
      req.resume()
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Unauthorized' }))
      return
    }
    // A forwarded hello reaches the remote daemon as through an SSH tunnel (a port forward: the Host dialed, no
    // forwarding header): the daemon proves only an origin it is reached at (remote-access.md §5.2.1), and a loopback
    // origin only when no proxy stands between. Every other request arrives as through a proxy, from another computer.
    if (!(req.method === 'GET' && path === '/remote/hello' && proxy.forwardHello)) {
      headers.host = REMOTE_PROXY_HOST
      headers['x-forwarded-for'] = '198.51.100.7'
    }
    if (proxy.issued && headers.authorization === `Bearer ${proxy.issued.token}`) headers.authorization = `Bearer ${proxy.issued.upstreamToken}`
    const up = httpRequest({ host: '127.0.0.1', port: proxy.upstream, method: req.method, path: req.url, headers }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers)
      // The daemon went away in the middle of an answer: `up` reports a reset only, `pipe` nothing.
      answer.on('error', () => res.destroy())
      // STUDIO_DAEMON_REMOTE_STREAM_DELAY_MS: the event stream arrives late, as over a slow link, while
      // requests answer at once (install answers must wait for their pushes).
      const delay = Number(process.env.STUDIO_DAEMON_REMOTE_STREAM_DELAY_MS) || 0
      if (delay > 0 && /\/events(\?|$)/.test(req.url ?? '')) {
        let chain = Promise.resolve()
        answer.on('data', (chunk: Buffer) => { chain = chain.then(() => new Promise<void>((r) => setTimeout(() => { if (!res.destroyed) res.write(chunk); r() }, delay))) })
        answer.on('end', () => { void chain.then(() => res.end()) })
        return
      }
      answer.pipe(res)
    })
    up.on('error', () => {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    })
    req.pipe(up)
    res.on('close', () => up.destroy())
  })
  proxy.server.on('connection', (socket) => { if (proxy.refuseConnections) socket.destroy() })
  proxy.port = await listenOnNewPort(proxy.server)
  return proxy
}

/** Requests that carried a local proof, as leaks. */
export const proofLeaks = (proxy: RemoteProxy | null) => (proxy?.proofsSeen ?? []).map((request) => `the local proof went to the remote daemon: ${request}`)

export async function closeProxy(proxy: RemoteProxy): Promise<void> {
  proxy.server.closeAllConnections()
  await new Promise<void>((done) => proxy.server.close(() => done()))
}
