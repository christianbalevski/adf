// McpConnectOptions.signal (W3-C, the W1-D cancel follow-up): a cancelled
// connect closes the server it was still starting at once, instead of when
// its connect times out, and nothing retries it. The server is a node
// process that writes its pid and never answers the MCP handshake (no
// network, no npx).
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { McpClientManager } from '../../../src/main/services/mcp-client-manager'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

function silentServer(): { args: string[]; pidFile: string } {
  const dir = mkdtempSync(join(tmpdir(), 'adf-mcp-abort-'))
  dirs.push(dir)
  const pidFile = join(dir, 'pid')
  return { pidFile, args: ['-e', "require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)", pidFile] }
}

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitForPid(file: string): Promise<number> {
  // The file exists briefly before writeFileSync writes the PID. Number('')
  // is zero, which would make process.kill probe the whole process group.
  for (let i = 0; i < 200; i++) {
    if (existsSync(file)) {
      const pid = Number(readFileSync(file, 'utf-8'))
      if (Number.isSafeInteger(pid) && pid > 0) return pid
    }
    await sleep(50)
  }
  throw new Error('Silent MCP server did not write its PID')
}

describe('McpClientManager connect with a signal', () => {
  it('abort while the server starts: connect answers null at once and the server process is gone', async () => {
    const manager = new McpClientManager()
    const controller = new AbortController()
    const server = silentServer()
    const started = Date.now()
    const connecting = manager.connect({ name: 'silent', transport: 'stdio', command: 'node', args: server.args }, { signal: controller.signal })
    const pid = await waitForPid(server.pidFile)
    expect(isAlive(pid)).toBe(true)
    controller.abort()
    expect(await connecting).toBeNull()
    // Well before the 30 s connect timeout.
    expect(Date.now() - started).toBeLessThan(15_000)
    for (let i = 0; i < 100 && isAlive(pid); i++) await sleep(50)
    expect(isAlive(pid)).toBe(false)
    const messages = manager.getServerState('silent')?.logs.map((l) => l.message) ?? []
    expect(messages).toContain('Connect cancelled — closing the server it started')
    // No inline retry and no background retry after the cancel.
    expect(messages.some((m) => /Retrying/.test(m))).toBe(false)
    await manager.disconnectAll()
  }, 30_000)

  // E3: abandonAttempt read the pid after client.close(), which clears the
  // transport's process, so the Windows tree sweep never ran and a server
  // started through a cmd.exe shim (npx, uvx) outlived the cancel.
  it.runIf(process.platform === 'win32')('abort of a server behind a cmd.exe shim (npx/uvx) kills the whole tree', async () => {
    const manager = new McpClientManager()
    const controller = new AbortController()
    const server = silentServer()
    const script = join(dirname(server.pidFile), 'server.js')
    writeFileSync(script, "require('fs').writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000)")
    const shimmed = ['/d', '/c', 'node', script, server.pidFile]
    const connecting = manager.connect({ name: 'shim', transport: 'stdio', command: 'cmd.exe', args: shimmed }, { signal: controller.signal })
    const pid = await waitForPid(server.pidFile)
    expect(isAlive(pid)).toBe(true)
    controller.abort()
    expect(await connecting).toBeNull()
    for (let i = 0; i < 100 && isAlive(pid); i++) await sleep(50)
    const survived = isAlive(pid)
    if (survived) process.kill(pid)
    expect(survived, 'the node grandchild of the cmd.exe shim survived the cancel').toBe(false)
    await manager.disconnectAll()
  }, 30_000)

  it('an already aborted signal starts nothing', async () => {
    const manager = new McpClientManager()
    const controller = new AbortController()
    controller.abort()
    const server = silentServer()
    expect(await manager.connect({ name: 'silent', transport: 'stdio', command: 'node', args: server.args }, { signal: controller.signal })).toBeNull()
    expect(manager.getServerState('silent')).toBeNull()
    await sleep(300)
    expect(existsSync(server.pidFile)).toBe(false)
  })
})
