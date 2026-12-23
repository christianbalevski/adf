import { spawn as nodeSpawn, type ChildProcess } from 'child_process'
import { createServer, type Server, type Socket } from 'net'
import { containerExec, isFirecracker } from './firecracker'

/**
 * In-container half of the loopback tunnel: connects to the callback port on
 * the container's loopback and pipes stdin/stdout. Runs via `node -e` inside
 * the MCP container (node is guaranteed there — it runs npx servers).
 */
const BRIDGE_SRC =
  "const net=require('net');const p=+process.argv[1];const s=net.connect(p,'127.0.0.1');" +
  'process.stdin.pipe(s);s.pipe(process.stdout);' +
  "const bye=()=>process.exit(0);s.on('close',bye);s.on('error',bye);process.stdin.on('close',bye);process.stdin.on('error',bye);"

/**
 * Ephemeral host→container TCP tunnel for OAuth loopback callbacks: listens
 * on 127.0.0.1:hostPort on the host and bridges each connection into
 * 127.0.0.1:containerPort inside the container via `podman exec node -e`.
 *
 * `ready` rejects plainly on listen errors (EADDRINUSE names the port);
 * `close()` stops listening and reaps live bridges.
 */
export function startLoopbackTunnel(opts: {
  podmanBin: string
  containerName: string
  hostPort: number
  containerPort?: number
  log?: (m: string) => void
}): { close(): void; ready: Promise<void>; readonly port: number | null } {
  const { podmanBin, containerName, hostPort } = opts
  const containerPort = opts.containerPort ?? hostPort
  const log = opts.log ?? (() => {})
  const bridges = new Set<ChildProcess>()
  const sockets = new Set<Socket>()

  // A viewer opens many connections. Avoid booting a Node runtime
  // in the microVM for every script and stylesheet.
  const command = isFirecracker(containerName)
    ? ['socat', 'STDIO', `TCP4:127.0.0.1:${containerPort}`]
    : ['node', '-e', BRIDGE_SRC, String(containerPort)]
  const server: Server = createServer((socket) => {
    const bridge = nodeSpawn(podmanBin, containerExec(containerName, command, { interactive: true }), {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    })
    bridges.add(bridge)
    sockets.add(socket)
    socket.pipe(bridge.stdin!)
    bridge.stdout!.pipe(socket)
    const teardown = () => {
      bridges.delete(bridge)
      sockets.delete(socket)
      try { socket.destroy() } catch { /* already gone */ }
      try { bridge.kill() } catch { /* already gone */ }
    }
    socket.on('close', teardown)
    socket.on('error', teardown)
    bridge.on('close', teardown)
    bridge.on('error', teardown)
    // .pipe() attaches no error handler to its destination: a bridge that
    // exits mid-transfer (the normal OAuth shape — the in-container listener
    // answers and closes) raises EPIPE on stdin, and an unhandled stream
    // 'error' would crash the whole process.
    bridge.stdin!.on('error', teardown)
    bridge.stdout!.on('error', teardown)
  })

  const ready = new Promise<void>((resolve, reject) => {
    let listening = false
    server.on('error', (err: NodeJS.ErrnoException) => {
      if (listening) {
        // Post-bind errors are rare on a bound server; log rather than crash.
        log(`[MCP] Auth tunnel listener error on 127.0.0.1:${hostPort}: ${err.message}`)
        return
      }
      reject(new Error(
        err.code === 'EADDRINUSE'
          ? `Cannot listen on 127.0.0.1:${hostPort} for the MCP auth callback — another process is already using that port. Free the port (or pass a different auth_port matching the server's redirect URI) and retry.`
          : `Cannot listen on 127.0.0.1:${hostPort} for the MCP auth callback: ${err.message}`,
      ))
    })
    server.maxConnections = 32
    server.listen(hostPort, '127.0.0.1', () => {
      listening = true
      log(`[MCP] Auth tunnel: forwarding 127.0.0.1:${hostPort} (host) → 127.0.0.1:${containerPort} (${containerName})`)
      resolve()
    })
  })

  return {
    ready,
    get port() {
      const address = server.address()
      return address && typeof address !== 'string' ? address.port : null
    },
    close() {
      try { server.close() } catch { /* already closed */ }
      for (const socket of sockets) { try { socket.destroy() } catch { /* ignore */ } }
      for (const bridge of bridges) { try { bridge.kill() } catch { /* ignore */ } }
      sockets.clear()
      bridges.clear()
    },
  }
}
