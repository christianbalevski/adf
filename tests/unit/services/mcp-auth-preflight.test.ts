import { describe, expect, it, vi } from 'vitest'
import { runMcpAuthPreflight, type McpAuthPreflightIO } from '../../../src/main/services/mcp-auth-preflight'
import type { McpServerConfig } from '../../../src/shared/types/adf-v02.types'

/**
 * Drives the preflight with real child processes (`node -e ...`) so spawn,
 * URL scraping, exit and timeout semantics are exercised end-to-end.
 * POSIX-oriented: the Windows cmd.exe quoting path is not exercised here.
 */

function serverCfg(script: string): McpServerConfig {
  return {
    name: 'auth_test',
    transport: 'stdio',
    command: process.execPath,
    args: ['-e', script],
  }
}

function makeIO(overrides: Partial<McpAuthPreflightIO> = {}): McpAuthPreflightIO & { opened: string[] } {
  const opened: string[] = []
  return {
    opened,
    openUrl: (url: string) => { opened.push(url) },
    log: () => {},
    ...overrides,
  }
}

/**
 * Grace for the "child exits during the startup grace" cases. The preflight
 * resolves this wait as soon as the child closes, so a generous bound costs
 * nothing at runtime but removes the race against process-startup latency
 * (spawning `node`/electron-as-node takes far longer than 100ms on a machine
 * running the rest of the suite in parallel).
 */
const DIES_EARLY_GRACE_MS = 15_000

describe('runMcpAuthPreflight', () => {
  it('never opens a URL printed by an auth command that exits before the startup grace (error help text)', async () => {
    // The URL gate opens when the grace timer fires; a child slow to spawn under
    // load would outlive a short grace and get its help-text URL opened.
    const io = makeIO({ startupGraceMs: DIES_EARLY_GRACE_MS })
    await expect(runMcpAuthPreflight(
      serverCfg('console.error("OAuth credentials not found. Go to the Google Cloud Console (https://console.cloud.google.com/) to create them"); process.exit(1)'),
      {},
      io,
    )).rejects.toThrow(/exited with code 1.*credentials not found/s)
    expect(io.opened).toEqual([])
  })

  it('interactive: fails with stderr before showing the dialog when the auth command dies early', async () => {
    const waitForUser = vi.fn(async () => {})
    // The grace is an upper bound the preflight short-circuits on child exit,
    // so this stays fast; it only has to exceed the child's *startup* cost,
    // which under full-suite parallel load is well over 100ms.
    const io = makeIO({ waitForUser, startupGraceMs: DIES_EARLY_GRACE_MS })
    await expect(runMcpAuthPreflight(
      serverCfg('console.error("Credentials file not found: /root/.config/x.json"); process.exit(1)'),
      {},
      io,
    )).rejects.toThrow(/exited with code 1 before authorization completed.*Credentials file not found/s)
    expect(waitForUser).not.toHaveBeenCalled()
    expect(io.opened).toEqual([])
  })

  it('interactive: skips the dialog when the auth command completes on its own', async () => {
    const waitForUser = vi.fn(async () => {})
    const io = makeIO({ waitForUser, startupGraceMs: DIES_EARLY_GRACE_MS })
    await runMcpAuthPreflight(
      serverCfg('console.log("already authorized"); process.exit(0)'),
      {},
      io,
    )
    expect(waitForUser).not.toHaveBeenCalled()
  })

  it('interactive: closing the dialog while the command still runs is a cancelled sign-in, not a sign-in', async () => {
    const waitForUser = vi.fn(async () => {})
    const io = makeIO({ waitForUser, startupGraceMs: 100 })
    const start = Date.now()
    await expect(runMcpAuthPreflight(
      serverCfg('console.log("https://example.com/auth"); setTimeout(() => {}, 60000)'),
      {},
      io,
    )).rejects.toThrow('Sign-in to "auth_test" was cancelled. It is not signed in.')
    expect(waitForUser).toHaveBeenCalledOnce()
    // The child is killed, not waited out.
    expect(Date.now() - start).toBeLessThan(20_000)
  }, 30_000)

  it('interactive: the dialog closes itself when the command exits 0; the server opens its own page', async () => {
    let sawUrl: string | null = null
    const waitForUser = vi.fn((info: { authUrl: () => string | null; signal: AbortSignal }) => new Promise<void>((resolve) => {
      // Read at the end: on a slow machine the dialog opens before the command has printed it.
      info.signal.addEventListener('abort', () => { sawUrl = info.authUrl(); resolve() }, { once: true })
    }))
    const io = makeIO({ waitForUser, startupGraceMs: 100 })
    await runMcpAuthPreflight(
      serverCfg('console.log("Visit https://example.com/auth?x=1."); setTimeout(() => process.exit(0), 1500)'),
      {},
      io,
    )
    expect(waitForUser).toHaveBeenCalledOnce()
    expect(sawUrl).toBe('https://example.com/auth?x=1')
    expect(io.opened).toEqual([])
  }, 30_000)

  it('interactive: fails as soon as the command exits nonzero while the dialog is up', async () => {
    const waitForUser = vi.fn((info: { signal: AbortSignal }) => new Promise<void>((resolve) => {
      info.signal.addEventListener('abort', () => resolve(), { once: true })
    }))
    const io = makeIO({ waitForUser, startupGraceMs: 100 })
    await expect(runMcpAuthPreflight(
      serverCfg('console.error("late failure"); setTimeout(() => process.exit(2), 1500)'),
      {},
      io,
    )).rejects.toThrow(/exited with code 2 before authorization completed/)
    expect(waitForUser).toHaveBeenCalledOnce()
  }, 30_000)

  it('headless: resolves on clean exit and opens the scraped URL with trailing punctuation stripped', async () => {
    // Child survives the startup grace (URL opens), then exits cleanly.
    const io = makeIO({ startupGraceMs: 100 })
    await runMcpAuthPreflight(
      serverCfg('console.log("Visit https://example.com/auth?x=1. to authorize"); setTimeout(() => process.exit(0), 400)'),
      {},
      io,
    )
    expect(io.opened).toEqual(['https://example.com/auth?x=1'])
  })

  it('headless: rejects with the exit code on nonzero exit', async () => {
    const io = makeIO()
    await expect(runMcpAuthPreflight(
      serverCfg('console.error("boom: token store unavailable"); process.exit(3)'),
      {},
      io,
    )).rejects.toThrow(/exited with code 3/)
  })

  it('headless: rejects on timeout, kills the child, and says how to try again', async () => {
    const io = makeIO({ waitForExitTimeoutMs: 500, startupGraceMs: 100 })
    const start = Date.now()
    await expect(runMcpAuthPreflight(
      serverCfg('console.log("open https://example.com/slow-auth please"); setTimeout(() => {}, 10000)'),
      {},
      io,
    )).rejects.toThrow(/^(?!.*https:).*timed out.*call mcp_install with auth:true/s)
    // Killed at the timeout, not after the child's 10s sleep.
    expect(Date.now() - start).toBeLessThan(5000)
    expect(io.opened).toEqual(['https://example.com/slow-auth'])
  })

  it('headless: rejects plainly when the command cannot be spawned', async () => {
    const cfg: McpServerConfig = {
      name: 'auth_test',
      transport: 'stdio',
      command: '/nonexistent/definitely-not-a-binary',
      args: [],
    }
    await expect(runMcpAuthPreflight(cfg, {}, makeIO()))
      .rejects.toThrow(/failed to spawn/)
  })

  it('appends authArgs to the spawned command', async () => {
    const io = makeIO()
    // Child echoes its argv; authArgs must arrive as the trailing args.
    await runMcpAuthPreflight(
      serverCfg('console.log("args:" + process.argv.slice(1).join(","))'),
      { authArgs: ['auth', '--flag'] },
      io,
    )
    // Success (exit 0) is the assertion; argv content is verified via log below.
    const logs: string[] = []
    await runMcpAuthPreflight(
      serverCfg('console.log("args:" + process.argv.slice(1).join(","))'),
      { authArgs: ['auth', '--flag'] },
      { ...makeIO(), log: (m) => logs.push(m) },
    )
    expect(logs.some(l => l.includes('args:auth,--flag'))).toBe(true)
  })

  it('a pypi_package config with a resolved command runs exactly that command — the npx fallback never fires', async () => {
    // The Settings registration Connect test resolves the launch command
    // (`uv tool run <pkg> <userArgs>`) BEFORE the preflight and passes it as
    // command/args. With command set, neither the npx nor the uvBinPath
    // branch may rewrite the invocation — a registration-shaped config
    // without a command used to fall through to `npx <authArgs>`, executing
    // an unrelated npm package named after the auth arg.
    const logs: string[] = []
    const cfg: McpServerConfig = {
      name: 'pypi_auth',
      transport: 'stdio',
      pypi_package: 'mcp-foo',
      command: process.execPath,
      args: ['-e', 'console.log("args:" + process.argv.slice(1).join(","))', 'tool-run-marker'],
    }
    await runMcpAuthPreflight(cfg, { authArgs: ['auth'] }, { ...makeIO(), log: (m) => logs.push(m) })
    // Spawned the resolved command with user args kept and authArgs appended.
    expect(logs.some(l => l.includes(`Auth preflight: ${process.execPath}`))).toBe(true)
    expect(logs.some(l => l.includes('Auth preflight: npx'))).toBe(false)
    expect(logs.some(l => l.includes('args:tool-run-marker,auth'))).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Containerized preflight: loopback port detection, tunnel, container spawn
// ---------------------------------------------------------------------------

import { extractLoopbackPort, startLoopbackTunnel } from '../../../src/main/services/mcp-auth-preflight'
import { createServer as createNetServer, connect as netConnect, type AddressInfo } from 'net'
import { rmSync, mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join as joinPath } from 'path'

describe('extractLoopbackPort', () => {
  it('finds an explicit localhost port in redirect_uri', () => {
    expect(extractLoopbackPort('https://accounts.example.com/auth?client_id=x&redirect_uri=' + encodeURIComponent('http://localhost:3000/callback'))).toBe(3000)
  })

  it('accepts 127.0.0.1 redirects', () => {
    expect(extractLoopbackPort('https://a.example.com/o?redirect_url=' + encodeURIComponent('http://127.0.0.1:8123/cb'))).toBe(8123)
  })

  it('returns null when no redirect param exists', () => {
    expect(extractLoopbackPort('https://example.com/device-code')).toBeNull()
  })

  it('returns null for non-localhost redirects', () => {
    expect(extractLoopbackPort('https://a.example.com/o?redirect_uri=' + encodeURIComponent('https://hosted.example.com:443/cb'))).toBeNull()
  })

  it('returns null for malformed URLs', () => {
    expect(extractLoopbackPort('not a url at all')).toBeNull()
  })

  it('returns null when the redirect has no explicit port', () => {
    expect(extractLoopbackPort('https://a.example.com/o?redirect_uri=' + encodeURIComponent('http://localhost/callback'))).toBeNull()
  })
})

const posixOnly = describe.skipIf(process.platform === 'win32')

/** Fake podman for the tunnel: drops `exec -i <name>` and execs the rest
 * (`node -e <bridge> <port>`) locally, so the bridge dials the "container"
 * loopback — which in the test is just the host loopback. */
function writeTunnelFakePodman(dir: string): string {
  const p = joinPath(dir, 'podman')
  writeFileSync(p, '#!/bin/sh\nshift 3\nexec "$@"\n')
  chmodSync(p, 0o755)
  return p
}

posixOnly('startLoopbackTunnel', () => {
  it('bridges host connections into the target port and releases the port on close', async () => {
    const dir = mkdtempSync(joinPath(tmpdir(), 'adf-tunnel-'))
    const fakePodman = writeTunnelFakePodman(dir)

    // Real TCP echo server plays the in-container callback listener.
    const echo = createNetServer((s) => { s.pipe(s) })
    await new Promise<void>((res) => echo.listen(0, '127.0.0.1', res))
    const echoPort = (echo.address() as AddressInfo).port

    const hostPort = 19473
    const tunnel = startLoopbackTunnel({ podmanBin: fakePodman, containerName: 'adf-mcp', hostPort, containerPort: echoPort })
    await tunnel.ready

    const roundTrip = await new Promise<string>((resolve, reject) => {
      const sock = netConnect(hostPort, '127.0.0.1', () => sock.write('ping-through-tunnel'))
      sock.on('data', (d) => { resolve(d.toString()); sock.destroy() })
      sock.on('error', reject)
      setTimeout(() => reject(new Error('tunnel round-trip timed out')), 5000)
    })
    expect(roundTrip).toBe('ping-through-tunnel')

    tunnel.close()
    // Port released: a fresh listener can bind it.
    await new Promise<void>((resolve, reject) => {
      const probe = createNetServer()
      probe.once('error', reject)
      probe.listen(hostPort, '127.0.0.1', () => probe.close(() => resolve()))
    })
    echo.close()
  }, 15_000)

  it('rejects ready plainly when the port is already in use', async () => {
    const dir = mkdtempSync(joinPath(tmpdir(), 'adf-tunnel-'))
    const fakePodman = writeTunnelFakePodman(dir)
    const holder = createNetServer()
    await new Promise<void>((res) => holder.listen(0, '127.0.0.1', res))
    const heldPort = (holder.address() as AddressInfo).port

    const tunnel = startLoopbackTunnel({ podmanBin: fakePodman, containerName: 'adf-mcp', hostPort: heldPort })
    await expect(tunnel.ready).rejects.toThrow(new RegExp(`127\\.0\\.0\\.1:${heldPort}.*already using that port`))
    tunnel.close()
    holder.close()
  })

  it('survives the bridge closing mid-write (EPIPE on bridge.stdin must not crash)', async () => {
    const dir = mkdtempSync(joinPath(tmpdir(), 'adf-tunnel-'))
    const fakePodman = writeTunnelFakePodman(dir)

    // Target plays an OAuth callback listener: answer the first chunk, then
    // close — the bridge process exits while the host socket keeps writing,
    // which raises EPIPE on bridge.stdin. Without stream error handlers this
    // crashed the whole process.
    const target = createNetServer((s) => { s.once('data', () => { s.write('ok'); s.end() }) })
    await new Promise<void>((res) => target.listen(0, '127.0.0.1', res))
    const targetPort = (target.address() as AddressInfo).port

    const hostPort = 19474
    const tunnel = startLoopbackTunnel({ podmanBin: fakePodman, containerName: 'adf-mcp', hostPort, containerPort: targetPort })
    await tunnel.ready

    await new Promise<void>((resolve, reject) => {
      const sock = netConnect(hostPort, '127.0.0.1', () => sock.write('GET /callback'))
      sock.on('data', () => {
        // Bridge is now tearing down; keep writing into the dying pipe.
        const keepWriting = setInterval(() => { try { sock.write('trailing-bytes') } catch { /* socket gone */ } }, 20)
        const finish = () => { clearInterval(keepWriting); resolve() }
        sock.on('close', finish)
        sock.on('error', finish)
        setTimeout(finish, 2000)
      })
      sock.on('error', () => { /* expected once the bridge dies */ })
      setTimeout(() => reject(new Error('no response through tunnel')), 5000)
    })

    // Reaching here without an uncaughtException is the assertion; vitest
    // fails the run if the EPIPE escapes.
    tunnel.close()
    target.close()
  }, 15_000)
})

posixOnly('runMcpAuthPreflight container mode', () => {
  it('keeps an automatically detected callback away from an unrelated listener', async () => {
    const dir = mkdtempSync(joinPath(tmpdir(), 'adf-callback-'))
    const podmanBin = joinPath(dir, 'podman')
    const holder = createNetServer()
    await new Promise<void>(resolve => holder.listen(0, '127.0.0.1', resolve))
    try {
      const port = (holder.address() as AddressInfo).port
      const redirect = encodeURIComponent(`http://127.0.0.1:${port}/callback`)
      writeFileSync(podmanBin, `#!/bin/sh\necho 'https://auth.example.com/?redirect_uri=${redirect}'\nsleep 2`, { mode: 0o755 })
      const io = makeIO({ startupGraceMs: 10 })
      await expect(runMcpAuthPreflight(serverCfg(''), {
        container: { podmanBin, containerName: 'adf-fc-' + 'a'.repeat(64), command: 'node', args: [] },
      }, io)).rejects.toThrow('already using that port')
      expect(io.opened).toEqual([])
    } finally {
      holder.close()
      rmSync(dir, { force: true, recursive: true })
    }
  })

  it('passes the crossing env via a 0600 --env-file (never on argv) and reaps it after the child exits', async () => {
    const dir = mkdtempSync(joinPath(tmpdir(), 'adf-container-preflight-'))
    const argvFile = joinPath(dir, 'argv.txt')
    const envCopyFile = joinPath(dir, 'envfile-copy.txt')
    const envModeFile = joinPath(dir, 'envfile-mode.txt')
    const fakePodman = joinPath(dir, 'podman')
    // The fake podman records its argv, then locates the --env-file value and
    // snapshots that file's contents + POSIX mode WHILE it still exists (podman
    // reads it at exec launch — the preflight reaps it only after this exits).
    writeFileSync(fakePodman, [
      '#!/bin/sh',
      `printf '%s\\n' "$@" > "${argvFile}"`,
      'prev=""',
      'for a in "$@"; do',
      '  if [ "$prev" = "--env-file" ]; then',
      `    cp "$a" "${envCopyFile}"`,
      // GNU stat (-c %a = octal perms) first, BSD/macOS fallback (-f %Lp).
      // GNU-first matters: BSD `stat -c` errors and falls through, but GNU
      // `stat -f` means --file-system and would NOT error (wrong output).
      `    { stat -c '%a' "$a" 2>/dev/null || stat -f '%Lp' "$a"; } > "${envModeFile}"`,
      '    break',
      '  fi',
      '  prev="$a"',
      'done',
      // Auth URL with a loopback redirect so tunnel auto-detection also runs.
      'echo "Visit https://auth.example.com/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A18923%2Fcallback to authorize"',
      // Survive the startup grace so the URL is opened (a fast-exiting child
      // deliberately gets no browser tab), then exit cleanly.
      'sleep 0.4',
      'exit 0',
    ].join('\n'))
    chmodSync(fakePodman, 0o755)

    const cfg: McpServerConfig = {
      name: 'gdrive',
      transport: 'stdio',
      npm_package: '@example/gdrive-mcp',
      env: { SKEY: 'sval-secret' },
    }
    const io = makeIO({ startupGraceMs: 100 })
    await runMcpAuthPreflight(cfg, {
      authArgs: ['auth', '--flow'],
      resolvedEnv: { GKEY: 'gval-secret' },
      container: { podmanBin: fakePodman, containerName: 'adf-mcp', command: 'npx', args: ['-y', '@example/gdrive-mcp'], home: '/workspace/agent-1/home' },
    }, io)

    expect(existsSync(argvFile)).toBe(true)
    const argv = readFileSync(argvFile, 'utf8').split('\n').filter(Boolean)

    // Framing: exec -i --env-file <path> containerName command args authArgs
    expect(argv[0]).toBe('exec')
    expect(argv[1]).toBe('-i')
    expect(argv[2]).toBe('--env-file')
    const envFilePath = argv[3]
    const nameIdx = argv.indexOf('adf-mcp')
    expect(nameIdx).toBe(4)
    expect(argv.slice(nameIdx)).toEqual(['adf-mcp', 'npx', '-y', '@example/gdrive-mcp', 'auth', '--flow'])

    // No credential value may appear anywhere on argv, and no -e flag survives.
    expect(argv).not.toContain('-e')
    for (const secret of ['sval-secret', 'gval-secret']) {
      expect(argv.some(a => a.includes(secret))).toBe(false)
    }

    // The env-file itself is mode 0600 and carries the crossing env as KEY=VALUE
    // lines — agent HOME first (so an explicit serverCfg.env.HOME would win),
    // then the server env + resolvedEnv. No host process.env leak (no PATH).
    expect(readFileSync(envModeFile, 'utf8').trim()).toBe('600')
    const envLines = readFileSync(envCopyFile, 'utf8').split('\n').filter(Boolean)
    expect(envLines[0]).toBe('HOME=/workspace/agent-1/home')
    expect(envLines.slice(1).sort()).toEqual(['GKEY=gval-secret', 'SKEY=sval-secret'])
    expect(envLines.some(l => l.startsWith('PATH='))).toBe(false)
    expect(envLines.filter(l => l.startsWith('HOME=')).length).toBe(1)

    // The plaintext-credential env-file is unlinked once the child has exited.
    expect(existsSync(envFilePath)).toBe(false)

    // URL still scraped and opened in container mode.
    expect(io.opened).toEqual(['https://auth.example.com/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A18923%2Fcallback'])
  })
})

describe('runMcpAuthPreflight: bundled server', () => {
  it('a bundled npm server runs on Studio\'s executable with ELECTRON_RUN_AS_NODE=1 and its auth args; others keep npx', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const resources = mkdtempSync(join(tmpdir(), 'adf-preflight-bundle-'))
    const entry = join(resources, 'mcp-servers', 'gmail', 'index.mjs')
    mkdirSync(join(resources, 'mcp-servers', 'gmail'), { recursive: true })
    writeFileSync(entry, 'console.log("run-as-node:" + process.env.ELECTRON_RUN_AS_NODE + ",args:" + process.argv.slice(2).join(","))')
    const proc = process as { resourcesPath?: string }
    const saved = proc.resourcesPath
    proc.resourcesPath = resources
    Object.defineProperty(process.versions, 'electron', { value: '43.0.0', configurable: true, enumerable: true })
    try {
      const logs: string[] = []
      const cfg: McpServerConfig = { name: 'gmail', transport: 'stdio', npm_package: '@gongrzhe/server-gmail-autoauth-mcp', source: 'npm:@gongrzhe/server-gmail-autoauth-mcp' }
      await runMcpAuthPreflight(cfg, { authArgs: ['auth'] }, { ...makeIO(), log: (m) => logs.push(m) })
      expect(logs.some(l => l.includes(`Auth preflight: ${process.execPath} ${entry} auth`))).toBe(true)
      expect(logs.some(l => l.includes('run-as-node:1,args:auth'))).toBe(true)
    } finally {
      proc.resourcesPath = saved
      delete (process.versions as { electron?: string }).electron
      rmSync(resources, { recursive: true, force: true })
    }
  }, 30_000)

  it('the bundled spawn drops Studio\'s ELECTRON_* / NODE_OPTIONS and blocklisted config env; other preflights keep their env', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const resources = mkdtempSync(join(tmpdir(), 'adf-preflight-bundle-env-'))
    const entry = join(resources, 'mcp-servers', 'gmail', 'index.mjs')
    const other = join(resources, 'other.mjs')
    mkdirSync(join(resources, 'mcp-servers', 'gmail'), { recursive: true })
    const report = 'console.log("env:" + JSON.stringify({ logging: process.env.ELECTRON_ENABLE_LOGGING ?? null, nodeOptions: process.env.NODE_OPTIONS ?? null, preload: process.env.LD_PRELOAD ?? null, foo: process.env.FOO ?? null }))'
    writeFileSync(entry, report)
    writeFileSync(other, report)
    const proc = process as { resourcesPath?: string }
    const saved = { resourcesPath: proc.resourcesPath, logging: process.env.ELECTRON_ENABLE_LOGGING }
    proc.resourcesPath = resources
    process.env.ELECTRON_ENABLE_LOGGING = '1'
    Object.defineProperty(process.versions, 'electron', { value: '43.0.0', configurable: true, enumerable: true })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // NODE_OPTIONS in config env: a value Node accepts, so the non-bundled run shows it is passed through.
      const env = { FOO: 'bar', NODE_OPTIONS: '--no-deprecation', LD_PRELOAD: '' }
      const logs: string[] = []
      const cfg: McpServerConfig = { name: 'gmail', transport: 'stdio', npm_package: '@gongrzhe/server-gmail-autoauth-mcp', source: 'npm:@gongrzhe/server-gmail-autoauth-mcp', env }
      await runMcpAuthPreflight(cfg, { authArgs: ['auth'] }, { ...makeIO(), log: (m) => logs.push(m) })
      expect(logs.find(l => l.includes('env:'))).toContain('env:{"logging":null,"nodeOptions":null,"preload":null,"foo":"bar"}')
      const plainLogs: string[] = []
      await runMcpAuthPreflight({ name: 'x', transport: 'stdio', command: process.execPath, args: [other], env }, {}, { ...makeIO(), log: (m) => plainLogs.push(m) })
      expect(plainLogs.find(l => l.includes('env:'))).toContain('env:{"logging":"1","nodeOptions":"--no-deprecation","preload":"","foo":"bar"}')
    } finally {
      warn.mockRestore()
      proc.resourcesPath = saved.resourcesPath
      if (saved.logging === undefined) delete process.env.ELECTRON_ENABLE_LOGGING
      else process.env.ELECTRON_ENABLE_LOGGING = saved.logging
      delete (process.versions as { electron?: string }).electron
      rmSync(resources, { recursive: true, force: true })
    }
  }, 30_000)
})
