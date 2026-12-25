/**
 * The Computer tab on a remote runtime: a loopback relay on this computer for
 * one agent container's desktop.
 *
 * The container's noVNC port is on the remote host's loopback. Each relay
 * listens on 127.0.0.1 and forwards the VNC stream, and nothing else, to the
 * remote daemon's /compute/desktop/:container/websockify with this Studio's
 * device token, so the desktop never travels unauthenticated and the token
 * never reaches the page.
 *
 * A relay answers only at a random path, which Studio's windows get with the
 * port.
 *
 * A relay closes after it has had no connection for IDLE_MS; the next
 * Computer tab lookup opens a new one.
 */

import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import WebSocket, { WebSocketServer } from 'ws'
import { tokensEqual } from '../../../daemon/daemon-token'
import { pipeWebSockets } from '../../../services/ws-pipe'

/** The remote daemon, as the session-stamped client gives it. */
export interface RelayTarget {
  url(path: string): string
  headers(extra?: Record<string, string>): Record<string, string>
}

const IDLE_MS = 10 * 60_000

interface Relay {
  server: Server
  port: number
  /** The one path it answers at. */
  path: string
  sockets: Set<Socket>
  idle: ReturnType<typeof setTimeout> | null
}

export class DesktopRelays {
  private readonly relays = new Map<string, Promise<Relay>>()

  constructor(private readonly target: () => Promise<RelayTarget>) {}

  /** Where on 127.0.0.1 `container`'s VNC stream is. */
  async streamFor(container: string): Promise<{ hostPort: number; streamPath: string }> {
    let relay = this.relays.get(container)
    if (!relay) {
      relay = this.open(container)
      this.relays.set(container, relay)
      relay.catch(() => this.relays.delete(container))
    }
    const { port, path } = await relay
    return { hostPort: port, streamPath: path }
  }

  async closeAll(): Promise<void> {
    const all = [...this.relays.values()]
    this.relays.clear()
    await Promise.all(all.map(async (p) => {
      const relay = await p.catch(() => null)
      if (relay) await close(relay)
    }))
  }

  private async open(container: string): Promise<Relay> {
    const wss = new WebSocketServer({ noServer: true })
    const relay: Relay = { server: createServer((_req, res) => { res.writeHead(404).end() }), port: 0, path: `/${randomUUID()}`, sockets: new Set(), idle: null }

    relay.server.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
      if (!tokensEqual(req.url ?? '', relay.path)) { socket.destroy(); return }
      wss.handleUpgrade(req, socket, head, (ws) => {
        void this.target().then((client) => {
          const url = client.url(`/compute/desktop/${encodeURIComponent(container)}/websockify`).replace(/^http/, 'ws')
          pipeWebSockets(ws, new WebSocket(url, ws.protocol ? [ws.protocol] : [], { headers: client.headers() }))
        }).catch(() => ws.terminate())
      })
    })

    relay.server.on('connection', (socket: Socket) => {
      relay.sockets.add(socket)
      if (relay.idle) { clearTimeout(relay.idle); relay.idle = null }
      socket.once('close', () => {
        relay.sockets.delete(socket)
        if (relay.sockets.size === 0) this.armIdle(container, relay)
      })
    })

    await new Promise<void>((resolve, reject) => {
      relay.server.once('error', reject)
      relay.server.listen({ host: '127.0.0.1', port: 0 }, () => {
        relay.server.removeListener('error', reject)
        resolve()
      })
    })
    relay.port = (relay.server.address() as AddressInfo).port
    relay.server.once('close', () => wss.close())
    this.armIdle(container, relay)
    return relay
  }

  private armIdle(container: string, relay: Relay): void {
    if (relay.idle) clearTimeout(relay.idle)
    relay.idle = setTimeout(() => {
      this.relays.delete(container)
      void close(relay)
    }, IDLE_MS)
    relay.idle.unref?.()
  }
}

function close(relay: Relay): Promise<void> {
  if (relay.idle) clearTimeout(relay.idle)
  for (const socket of relay.sockets) socket.destroy()
  return new Promise((resolve) => relay.server.close(() => resolve()))
}
