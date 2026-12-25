import { createServer, type Server } from 'node:net'

/**
 * Ports this process has handed out. A run's ports must all differ: most
 * are released before their server binds them, so the OS may offer the same
 * number again.
 */
const issued = new Set<number>()

/**
 * Test workers run at the same time and cannot see each other's ports, so
 * each takes only its own share of them. Linux offers odd ports only, so
 * whether a port is odd must not matter.
 */
export const SHARES = 16
export const shareOf = (port: number) => (port >> 1) % SHARES
const share = Number(process.env.VITEST_POOL_ID ?? 0) % SHARES

/** Listens on a loopback port that was not handed out before. */
export async function listenOnNewPort(server: Server): Promise<number> {
  for (let tries = 0; tries < 2_000; tries++) {
    await new Promise<void>((done, fail) => {
      server.once('error', fail)
      server.listen(0, '127.0.0.1', () => { server.off('error', fail); done() })
    })
    const address = server.address()
    if (typeof address !== 'object' || !address) throw new Error('studio-daemon harness: a server has no port')
    if (shareOf(address.port) === share && !issued.has(address.port)) {
      issued.add(address.port)
      return address.port
    }
    await new Promise<void>((done) => server.close(() => done()))
  }
  throw new Error('studio-daemon harness: the OS offered no port of this worker\'s share')
}

/** A loopback port for a server that another process starts. */
export async function freePort(): Promise<number> {
  const server = createServer()
  const port = await listenOnNewPort(server)
  await new Promise<void>((done) => server.close(() => done()))
  return port
}
