// A refused WebSocket upgrade answers with its status and gives the socket
// back, on the loopback listener and on a remote one, so the daemon's close
// is not held up by it.
import { AgentNetworks } from '../src/main/services/agent-network'
import type { AddressInfo } from 'node:net'
import { connect, type Socket } from 'node:net'
import { once } from 'node:events'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { createDaemonHttpApi } from '../src/main/daemon/http-api'
import { RemoteListeners } from '../src/main/daemon/remote-access/listeners'
import { RuntimeService } from '../src/main/runtime/runtime-service'

const TOKEN = 'a'.repeat(43)
const cleanups: Array<() => Promise<unknown> | unknown> = []
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn() })

async function start(): Promise<{ api: FastifyInstance; port: number }> {
  const api = createDaemonHttpApi(new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false }), { security: { token: TOKEN } })
  await api.listen({ host: '127.0.0.1', port: 0 })
  cleanups.push(() => api.close())
  return { api, port: (api.server.address() as AddressInfo).port }
}

/** The refusal a WebSocket client sees. The connection is left as the server leaves it. */
function refusal(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers })
    ws.on('unexpected-response', (_req, res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
    })
    ws.on('open', () => reject(new Error('The upgrade was accepted')))
    ws.on('error', reject)
  })
}

const connections = (server: { getConnections(cb: (err: Error | null, count: number) => void): unknown }): Promise<number> =>
  new Promise((resolve, reject) => { server.getConnections((err, count) => err ? reject(err) : resolve(count)) })

async function drained(server: Parameters<typeof connections>[0]): Promise<void> {
  for (let i = 0; i < 100 && await connections(server) > 0; i++) await new Promise(r => setTimeout(r, 10))
  expect(await connections(server)).toBe(0)
}

describe('refused WebSocket upgrades', () => {
  it('answer 401 or 403, leave no connection, and do not delay close', async () => {
    const { api, port } = await start()
    const base = `ws://127.0.0.1:${port}`
    const desktop = `${base}/compute/desktop/agent-1/websockify`
    expect(await refusal(desktop)).toMatchObject({ status: 401, body: expect.stringContaining('"code":"unauthorized"') })
    expect(await refusal(desktop, { authorization: `Bearer ${TOKEN}`, origin: 'https://attacker.example' })).toMatchObject({ status: 403, body: expect.stringContaining('"code":"cross_origin"') })
    expect(await refusal(`${base}/no-such-route`)).toMatchObject({ status: 401 })
    // Browser Studio's own checks.
    expect(await refusal(`${base}/web/desktop/agent-1/websockify`)).toMatchObject({ status: 401, body: expect.stringContaining('web_session_required') })
    expect(await refusal(`${base}/web/desktop/agent-1/websockify`, { origin: 'https://attacker.example' })).toMatchObject({ status: 403 })
    await drained(api.server)
    const from = Date.now()
    await api.close()
    expect(Date.now() - from).toBeLessThan(2_000)
  })

  it('leave no connection on a remote listener either', async () => {
    const { api } = await start()
    const probe = await start()
    await probe.api.close()
    const listeners = new RemoteListeners({
      port: probe.port, bindAddress: () => '127.0.0.1',
      handler: (req, res) => api.routing(req, res), upgrade: (req, socket, head) => { api.server.emit('upgrade', req, socket, head) },
    })
    expect(await listeners.sync(['192.0.2.10'])).toEqual(new Map())
    cleanups.push(() => listeners.closeAll())
    const sockets = (listeners as unknown as { listeners: Map<string, { sockets: Set<unknown> }> }).listeners.get('192.0.2.10')!.sockets
    // The install's own token is not accepted there.
    expect(await refusal(`ws://127.0.0.1:${probe.port}/compute/desktop/agent-1/websockify`, { authorization: `Bearer ${TOKEN}` })).toMatchObject({ status: 401, body: expect.stringContaining('master_token_remote') })
    for (let i = 0; i < 100 && sockets.size > 0; i++) await new Promise(r => setTimeout(r, 10))
    expect(sockets.size).toBe(0)
  })

  it('a client that resets the connection right after asking does no harm', async () => {
    const { api, port } = await start()
    for (let i = 0; i < 20; i++) {
      const socket: Socket = connect(port, '127.0.0.1')
      socket.on('error', () => {})
      await once(socket, 'connect')
      socket.write(`GET /events HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${'A'.repeat(22)}==\r\n\r\n`, () => socket.resetAndDestroy())
    }
    await drained(api.server)
    expect((await api.inject('/health')).statusCode).toBe(200)
  })
})
