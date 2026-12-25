import { spawn } from 'node:child_process'
import { performServerHandshake, type ServerHttp2Stream } from 'node:http2'
import { connect, type Socket } from 'node:net'
import type { NetworkRule } from '../../shared/utils/agent-network'
import { matchesDomain } from './network-rules'
import { clientHelloReader } from './tls-server-name'
import { Duplex } from 'node:stream'
import { addressCheck, guardedLookup } from '../utils/guarded-fetch'
import { containerExec } from './firecracker'
import { networkGuest } from './network-guest'

// The guest is untrusted. Authorize the TLS connection here, using only the
// visible SNI and the public addresses returned by our guarded socket lookup.
// The guest and origin negotiate TLS directly, including ALPN and WSS.
export function forwardSite(stream: ServerHttp2Stream, domains: string[]) {
  const read = clientHelloReader()
  let upstream: Socket | undefined
  const timeout = setTimeout(() => stream.destroy(), 20_000)
  stream.on('error', () => stream.destroy())
  stream.once('close', () => {
    clearTimeout(timeout)
    upstream?.destroy()
  })
  stream.once('end', () => { if (!upstream) stream.destroy() })
  stream.respond({ ':status': 200 })
  stream.on('data', inspect)
  function inspect(chunk: Buffer) {
    try {
      const hello = read(chunk)
      if (!hello) return
      stream.pause()
      stream.off('data', inspect)
      const { host, initial, rest } = hello
      if (!matchesDomain(host, domains)) return stream.destroy()
      const socket = connect({
        host, port: 443,
        lookup: guardedLookup(addressCheck(new URL('https://' + host), { publicOnly: true })),
      })
      upstream = socket
      socket.on('error', () => stream.destroy())
      socket.once('close', () => { if (!socket.readableEnded) stream.destroy() })
      socket.once('connect', () => {
        clearTimeout(timeout)
        socket.write(initial)
        if (rest.length) socket.write(rest)
        socket.pipe(stream)
        stream.pipe(socket)
      })
    } catch { stream.destroy() }
  }
}

export type NetworkRelay = Awaited<ReturnType<typeof startNetworkRelay>>

/** Start the relay of a container whose limit allows sites, unless it runs.
 * `current` says whether the run it was started for is still the one in use. */
export async function ensureNetworkRelay(run: { relay?: NetworkRelay }, rule: NetworkRule | undefined, bin: string, name: string, current: () => boolean): Promise<void> {
  if (rule?.mode !== 'allowlist' || (run.relay && !run.relay.signal.aborted)) return
  run.relay = await startNetworkRelay(bin, name, rule.domains)
  if (current()) return
  run.relay.close()
  throw new Error('The private workspace stopped while it was starting.')
}

async function startNetworkRelay(bin: string, name: string, domains: string[]) {
  const child = spawn(bin, containerExec(name, ['node', '-e', networkGuest], { interactive: true }),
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
    // Supplying the DNS list over stdio avoids command-line size limits.
    if (headers[':path'] === '/names') {
      stream.on('error', () => stream.destroy())
      stream.end(JSON.stringify(domains))
      return
    }
    active++
    stream.once('close', () => { active-- })
    try { forwardSite(stream, domains) } catch { stream.destroy() }
  })
  const timer = setTimeout(close, 60_000)
  try {
    const pid = await new Promise<number>((resolve, reject) => {
      session.once('ping', (payload: Buffer) => resolve(payload.readUInt32BE()))
      controller.signal.addEventListener('abort', () => reject(new Error(
        'The network gateway stopped. Check that the guest can bind loopback ports 53 and 443 and configure DNS.')))
    })
    return { close, signal: controller.signal, pid, get busy() { return active > 0 } }
  } finally { clearTimeout(timer) }
}
