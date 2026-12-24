import { createServer, type Server } from 'node:net'

/**
 * Ports this process has handed out. A run's ports must all differ: the
 * normalizer names each one by its number, and most are released before their
 * server binds them, so the OS may offer the same number again.
 */
const issued = new Set<number>()

/** Listens on a loopback port that was not handed out before. */
export async function listenOnNewPort(server: Server): Promise<number> {
  for (;;) {
    await new Promise<void>((done, fail) => {
      server.once('error', fail)
      server.listen(0, '127.0.0.1', () => { server.off('error', fail); done() })
    })
    const address = server.address()
    if (typeof address !== 'object' || !address) throw new Error('studio-daemon harness: a server has no port')
    if (!issued.has(address.port)) {
      issued.add(address.port)
      return address.port
    }
    await new Promise<void>((done) => server.close(() => done()))
  }
}

/** A loopback port for a server that another process starts. */
export async function freePort(): Promise<number> {
  const server = createServer()
  const port = await listenOnNewPort(server)
  await new Promise<void>((done) => server.close(() => done()))
  return port
}
