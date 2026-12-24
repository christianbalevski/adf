import { spawn } from 'node:child_process'
import { performServerHandshake, type ServerHttp2Stream, type IncomingHttpHeaders } from 'node:http2'
import { request } from 'node:https'
import { Duplex } from 'node:stream'
import { addressCheck, guardedLookup } from '../utils/guarded-fetch'
import { containerExec } from './firecracker'
import { networkGuest } from './network-guest'

const hopHeaders = new Set(['host', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'])

function forwardHeaders(headers: IncomingHttpHeaders) {
  return Object.fromEntries(Object.entries(headers).filter(([key]) => !key.startsWith(':') && !hopHeaders.has(key)))
}

// No CONNECT tunnels. Derive the upstream socket, TLS server name and Host
// solely from a matching policy entry. Redirects return to the client, whose
// next request must pass the same checks. Stream bodies without decoding.
export function forwardSite(stream: ServerHttp2Stream, headers: IncomingHttpHeaders, domains: string[]) {
  stream.on('error', () => stream.destroy())
  const host = headers[':authority']
  const method = headers[':method']
  const path = headers[':path']
  if (!host || !domains.includes(host) || headers[':scheme'] !== 'https' || !path?.startsWith('/')
    || !method || !['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    stream.respond({ ':status': 403 })
    stream.end()
    return
  }
  const upstream = request({
    hostname: host, method, path, headers: forwardHeaders(headers), agent: false, rejectUnauthorized: true,
    lookup: guardedLookup(addressCheck(new URL('https://' + host), { publicOnly: true })),
    signal: AbortSignal.timeout(120_000),
  }, response => {
    response.on('error', () => stream.destroy())
    if (stream.destroyed || stream.closed) return response.destroy()
    try {
      stream.respond({ ...forwardHeaders(response.headers), ':status': response.statusCode })
      response.pipe(stream)
    } catch { response.destroy(); stream.destroy() }
  })
  stream.once('close', () => upstream.destroy())
  upstream.on('error', () => {
    if (stream.closed || stream.destroyed) return
    if (stream.headersSent) return stream.destroy()
    stream.respond({ ':status': 502 })
    stream.end()
  })
  stream.pipe(upstream)
}

export async function startNetworkRelay(bin: string, name: string, domains: string[]) {
  const child = spawn(bin, containerExec(name, ['node', '-e', networkGuest, JSON.stringify(domains)], { interactive: true }),
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  // Node accepts a pair of Node streams here. The @types/node overload
  // currently lists only Web streams for this form.
  const channel = Duplex.from({ readable: child.stdout, writable: child.stdin } as unknown as Parameters<typeof Duplex.from>[0])
  const session = performServerHandshake(channel, {
    settings: { maxConcurrentStreams: 32, maxHeaderListSize: 32768 },
    maxSessionMemory: 8,
  })
  const controller = new AbortController()
  const close = () => {
    if (controller.signal.aborted) return
    controller.abort()
    // Closing the transport also closes its HTTP/2 session. Don't race an
    // explicit GOAWAY write against an already closing child pipe.
    channel.destroy()
    child.kill()
  }
  for (const source of [session, channel, child, child.stdin, child.stdout]) source.on('error', close)
  child.once('exit', close)
  session.once('close', close)
  let active = 0
  session.on('stream', (stream, headers) => {
    active++
    stream.once('close', () => { active-- })
    try { forwardSite(stream, headers, domains) } catch { stream.destroy() }
  })
  const timer = setTimeout(close, 60_000)
  try {
    const pid = await new Promise<number>((resolve, reject) => {
      session.once('ping', (payload: Buffer) => resolve(payload.readUInt32BE()))
      controller.signal.addEventListener('abort', () => reject(new Error(
        'The HTTPS gateway stopped. Rebuild the workspace using an image with OpenSSL, ca-certificates and certutil.')))
    })
    return { close, signal: controller.signal, pid, get busy() { return active > 0 } }
  } finally { clearTimeout(timer) }
}
