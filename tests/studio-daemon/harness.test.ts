import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createRequire } from 'node:module'
import { createServer, connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { IPC } from '../../src/shared/constants/ipc-channels'
import type { Backend, BootedBackend } from './harness/backend'
import { waitForLog, waitHealthy } from './harness/daemon-child'
import { createFakeElectron } from './harness/electron-fake'
import { createTestEnv, removeTreeWithoutLinks, type TestEnv } from './harness/env'
import { createComputeLog, createFakePodmanServiceClass } from './harness/fake-compute'
import { freePort, listenOnNewPort, shareOf, SHARES } from './harness/ports'
import { runScenario, SLICE_DELTA_BOUND_MS, streamingProblems, streamingReport, type Scenario } from './harness/scenario'
import { verifySignatures } from './harness/signatures'
import { APP_API_KEY, IDENTITY } from './harness/fixtures'
import { isSave, SAVE_CHANNELS, savesByRoute } from './harness/saves'
import type { PushRecord } from './harness/electron-fake'

/** Self-tests of the harness: isolation and fences, the checks on a run, and the runner. */

describe('studio-daemon harness: signatures', () => {
  it('verifies attestations against their issuer, in objects, rows and raw JSON', () => {
    const fixture = IDENTITY.runtimeDelegation as { issuer: string; subject: string; role: string; issued_at: string; signature: string }
    const row = { id: 1, ...fixture, expires_at: null, scope: null, raw_json: JSON.stringify(fixture) }
    // Same fields, other issuer: the signature does not verify against it.
    const forged = { ...fixture, issuer: IDENTITY.runtimeDid, signature: fixture.signature.replace(/^ed25519:./, (m) => m.endsWith('A') ? 'ed25519:B' : 'ed25519:A') }
    const map = verifySignatures({ a: fixture, b: [row], c: { ...fixture, issuer: IDENTITY.runtimeDid, signature: forged.signature } })
    expect(map.get(fixture.signature)).toBe(true)
    expect(map.get(forged.signature)).toBe(false)
  })
})

describe('studio-daemon harness: streaming check', () => {
  const push = (t: number, type: string): PushRecord => ({ seq: 0, t, channel: 'adf:agent:event', args: [{ type }] })
  it('wants one batch per slice, each within the bound', () => {
    const streams = [{ request: 0, textWrites: [100, 300, 500] }]
    const ok = streamingReport([push(110, 'text_delta_batch'), push(320, 'text_delta_batch'), push(505, 'text_delta_batch')], streams)
    expect(streamingProblems(ok)).toEqual([])
    const merged = streamingReport([push(110, 'text_delta_batch'), push(505, 'text_delta_batch')], streams)
    expect(streamingProblems(merged).join('\n')).toMatch(/3 text slice\(s\) arrived as 2/)
    // Relative to the bound in force: STUDIO_DAEMON_SLICE_BOUND_MS widens it on CI.
    const atBound = streamingReport([push(110, 'text_delta_batch'), push(320, 'text_delta_batch'), push(500 + SLICE_DELTA_BOUND_MS, 'text_delta_batch')], streams)
    expect(streamingProblems(atBound)).toEqual([])
    const lateBy = SLICE_DELTA_BOUND_MS + 1
    const late = streamingReport([push(110, 'text_delta_batch'), push(320, 'text_delta_batch'), push(500 + lateBy, 'text_delta_batch')], streams)
    expect(streamingProblems(late)).toEqual([`streaming: slice 3 reached the window after ${lateBy} ms (bound ${SLICE_DELTA_BOUND_MS} ms)`])
  })
})

describe('studio-daemon harness: isolation', () => {
  it('never hands out a port twice, also when the OS offers a released one again', async () => {
    const first = await freePort()
    const server = createServer()
    const listen = server.listen.bind(server) as (port: number, host: string, done: () => void) => typeof server
    const offered = [first, 0]
    server.listen = ((_port: number, host: string, done: () => void) => listen(offered.shift()!, host, done)) as typeof server.listen
    const second = await listenOnNewPort(server)
    await new Promise((done) => server.close(done))
    expect(offered).toEqual([])
    expect(second).not.toBe(first)
  })

  it('takes only this worker\'s share of the ports', async () => {
    const ports = await Promise.all(Array.from({ length: 5 }, () => freePort()))
    expect(new Set(ports.map(shareOf))).toEqual(new Set([Number(process.env.VITEST_POOL_ID) % SHARES]))
    // Linux offers odd ports only: every worker must find some among them.
    const odd = Array.from({ length: SHARES }, (_, i) => 40_001 + 2 * i)
    expect(new Set(odd.map(shareOf)).size).toBe(SHARES)
  })

  it('a daemon that finds its port taken by another one fails at once, with its log', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-harness-'))
    const other = createHttpServer((_req, res) => res.end(JSON.stringify({ ok: true, pid: process.pid })))
    const port = await listenOnNewPort(other)
    const logFile = join(dir, 'daemon.log')
    writeFileSync(logFile, 'port is already in use')
    let code: number | null = null
    const child = spawn(process.execPath, ['-e', 'process.exit(1)'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true })
    child.once('exit', (c) => { code = c })
    try {
      await expect(waitHealthy(`http://127.0.0.1:${port}`, child, () => code, logFile)).rejects.toThrow(/exited 1[^]*port is already in use/)
      await expect(waitForLog(logFile, 'Listening on', 30_000, 0, () => code)).rejects.toThrow(/did not log "Listening on" \(exited 1\)[^]*port is already in use/)
    } finally {
      other.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('points every per-user location at the run root, drops inherited ADF_* and restores the env', async () => {
    process.env.ADF_DAEMON_URL = 'http://127.0.0.1:7385'
    const before = { ...process.env }
    const env = await createTestEnv('selftest')
    try {
      for (const key of ['ADF_USER_DATA_DIR', 'ADF_LEASE_DIR', 'HOME', 'USERPROFILE', 'APPDATA', 'TEMP']) {
        expect(process.env[key]?.startsWith(env.root), key).toBe(true)
      }
      expect(process.env.ADF_DAEMON_URL).toBeUndefined()
      expect(Object.keys(process.env).filter((k) => k.startsWith('ADF_')).sort())
        .toEqual(['ADF_KEYCHAIN', 'ADF_LEASE_DIR', 'ADF_MACHINE_ID', 'ADF_SECRET_STORE', 'ADF_TEMP_DIR', 'ADF_TEST_ENVELOPE_SWEEP', 'ADF_TEST_SEAMS', 'ADF_USER_DATA_DIR'])
      expect(process.env.ADF_MACHINE_ID).toMatch(/^[0-9a-f-]{36}$/)
      expect(process.env.ADF_SECRET_STORE).toBe('file')
      expect(process.env.ADF_KEYCHAIN).toBe('0')
      expect(env.appPath('userData')).toBe(env.userDataDir)
      expect(() => env.appPath('exe')).toThrow(/not mapped/)
    } finally {
      env.dispose()
    }
    for (const key of ['ADF_USER_DATA_DIR', 'ADF_DAEMON_URL', 'HOME', 'USERPROFILE', 'APPDATA', 'TEMP', 'ADF_KEYCHAIN', 'ADF_MACHINE_ID']) {
      expect(process.env[key], key).toBe(before[key])
    }
    delete process.env.ADF_DAEMON_URL
  })

  it('refuses to load the OS keychain addon during a run', async () => {
    const env = await createTestEnv('selftest')
    try {
      const req = createRequire(join(tmpdir(), 'x.js'))
      expect(() => req('@napi-rs/keyring')).toThrow(/keychain access is forbidden/)
      expect(() => env.assertRealStateUntouched()).toThrow(/keychain addon requested/)
    } finally {
      env.dispose()
    }
  })

  it('refuses to delete a run root that contains a link, and deletes one that does not', () => {
    const base = join(tmpdir(), `adf-sd-linktest-${process.pid}`)
    const target = join(base, 'target')
    const victim = join(target, 'keep.txt')
    const root = join(base, 'root')
    mkdirSync(target, { recursive: true })
    mkdirSync(root, { recursive: true })
    writeFileSync(victim, 'keep')
    symlinkSync(target, join(root, 'link'), 'junction')
    expect(removeTreeWithoutLinks(root)).toEqual([join(root, 'link')])
    expect(readFileSync(victim, 'utf-8')).toBe('keep')
    // Unlink the link itself, then the tree goes.
    unlinkSync(join(root, 'link'))
    expect(removeTreeWithoutLinks(root)).toEqual([])
    expect(removeTreeWithoutLinks(base)).toEqual([])
  })

  it('electron fake records pushes with seq and time, notifications and menus, and misses', async () => {
    const env = await createTestEnv('selftest')
    try {
      const electron = createFakeElectron(env)
      const m = electron.module as Record<string, any>
      expect(m.BrowserWindow.getAllWindows()).toHaveLength(0)
      electron.openWindow()
      const payload = { n: 1 }
      m.BrowserWindow.getAllWindows()[0].webContents.send('ch', payload)
      payload.n = 2
      expect(electron.pushes).toMatchObject([{ seq: 1, channel: 'ch', args: [{ n: 1 }] }])
      expect(m.Notification.isSupported()).toBe(true)
      new m.Notification({ title: 'T', body: 'B' }).show()
      m.Menu.setApplicationMenu(m.Menu.buildFromTemplate([{ label: 'File', click: () => {}, submenu: [{ label: 'Open' }] }]))
      expect(electron.localCalls.map((c) => c.api)).toEqual(['Notification.new', 'Notification.show', 'Menu.setApplicationMenu'])
      expect(electron.localCalls[2].args[0]).toEqual([{ label: 'File', submenu: [{ label: 'Open' }] }])
      expect(() => m.app.requestSingleInstanceLock).toThrow(/no app.requestSingleInstanceLock/)
      expect(() => m.webFrameMain).toThrow(/no electron.webFrameMain/)
      expect(electron.missing).toEqual(['app.requestSingleInstanceLock', 'electron.webFrameMain'])
      electron.closeWindow()
      expect(m.BrowserWindow.getAllWindows()).toHaveLength(0)
    } finally {
      env.dispose()
    }
  })
})

describe('studio-daemon harness: fences', () => {
  it('fake PodmanService answers as a Podman-less machine and records calls', async () => {
    const log = createComputeLog()
    const Fake = createFakePodmanServiceClass(log)
    const svc = new Fake() as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>
    await svc.stopAll()
    expect(await svc.findPodman()).toBeNull()
    await expect(svc.ensureRunning()).rejects.toThrow(/Podman not found/)
    await expect(svc.someFutureMethod()).rejects.toThrow(/Podman not found/)
    expect(log.calls).toEqual(['stopAll', 'findPodman', 'ensureRunning', 'someFutureMethod (unsupported)'])
  })

  it('refuses podman/wsl in argv, shell lines and wrappers, through ESM and require, and logs it', async () => {
    const env = await createTestEnv('selftest')
    try {
      const esm = await import('node:child_process')
      const cjs = createRequire(join(tmpdir(), 'x.js'))('child_process') as typeof esm
      expect(() => esm.spawn('podman', ['ps'])).toThrow(/test fence: refused spawn/)
      expect(() => cjs.execFile(String.raw`C:\Program Files\RedHat\Podman\podman.exe`, ['stop', 'adf-mcp'])).toThrow(/refused/)
      expect(() => esm.exec(String.raw`"C:\Program Files\RedHat\Podman\podman.exe" stop adf-mcp`)).toThrow(/refused/)
      expect(() => esm.spawn('cmd', ['/c', 'podman stop adf-mcp'])).toThrow(/refused/)
      expect(() => esm.spawn('sh', ['-c', 'cd /x && podman ps'])).toThrow(/refused/)
      expect(() => esm.spawn('echo podman.exe', [], { shell: true })).toThrow(/refused/)
      expect(() => esm.execSync('wsl -l')).toThrow(/refused/)
      expect(env.violations()).toHaveLength(7)
      const { promisify } = await import('node:util')
      const { stdout } = await promisify(esm.execFile)(process.execPath, ['-e', 'process.stdout.write("ok")'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
      expect(stdout).toBe('ok')
      expect(() => env.assertRealStateUntouched()).toThrow(/fence violation/)
    } finally {
      env.dispose()
    }
  })

  it('allows only the run\'s own loopback ports, never 7385, never a remote host', async () => {
    const server = createServer((s) => s.end())
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as { port: number }).port
    const env = await createTestEnv('selftest')
    try {
      expect(() => connect(port, '127.0.0.1')).toThrow(/refused net/)
      env.allowPort(port)
      const ok = connect(port, '127.0.0.1')
      await new Promise((r) => ok.once('close', r))
      expect(() => connect(7385, '127.0.0.1')).toThrow(/refused net: 127.0.0.1:7385/)
      env.allowPort(7385)
      expect(() => connect(7385, '127.0.0.1')).toThrow(/refused net/)
      await expect(fetch('https://example.com/')).rejects.toThrow(/refused fetch: example.com:443/)
      const http = await import('node:http')
      expect(() => http.get('http://10.0.0.1:80/')).toThrow(/refused http: 10.0.0.1:80/)
      const net = await import('node:net')
      expect(() => new net.Socket().connect(7385, '127.0.0.1')).toThrow(/refused net: 127.0.0.1:7385/)
      const dgram = await import('node:dgram')
      const udp = dgram.createSocket('udp4')
      expect(() => udp.send('x', 5353, '224.0.0.251')).toThrow(/refused dgram: 224.0.0.251:5353/)
      expect(() => udp.addMembership('224.0.0.251')).toThrow(/refused dgram: multicast/)
      udp.close()
      expect(env.violations().length).toBe(8)
    } finally {
      env.dispose()
      server.close()
    }
  })

  it('reaches workers and child processes (Worker execArgv, NODE_OPTIONS)', async () => {
    const env = await createTestEnv('selftest')
    try {
      const { Worker } = await import('node:worker_threads')
      const code = "const wt = require('node:worker_threads'); try { require('node:net').connect(7385, '127.0.0.1'); wt.parentPort.postMessage('connected') } catch (e) { wt.parentPort.postMessage(e.message) }"
      const w = new Worker(code, { eval: true })
      expect(await new Promise((r) => w.once('message', r))).toMatch(/refused net: 127.0.0.1:7385/)
      await w.terminate()
      const { execFileSync } = await import('node:child_process')
      const out = execFileSync(process.execPath, ['-e', "try { require('net').connect(7385, '127.0.0.1'); console.log('connected') } catch (e) { console.log(e.message) }"],
        { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf-8', windowsHide: true })
      expect(out).toMatch(/refused net: 127.0.0.1:7385/)
      // Both refusals are in the run's log, written by the worker and by the child.
      expect(env.violations().length).toBe(2)
    } finally {
      env.dispose()
    }
  })

  it('a fenced child refuses the OS keychain addon and records it', async () => {
    const env = await createTestEnv('selftest')
    try {
      const { execFileSync } = await import('node:child_process')
      const out = execFileSync(process.execPath, ['-e', "try { require('@napi-rs/keyring'); console.log('loaded') } catch (e) { console.log(e.message) }"],
        { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf-8', windowsHide: true })
      expect(out).toMatch(/refused keychain: load of @napi-rs\/keyring/)
      expect(env.violations().map((v) => JSON.parse(v).kind)).toEqual(['keychain'])
    } finally {
      env.dispose()
    }
  })

  it.runIf(process.platform === 'win32')('allows a named pipe only when the lease registry of the run names it', async () => {
    const env = await createTestEnv('selftest')
    try {
      const pipe = '\\\\.\\pipe\\adf-runtime-0123456789abcdef'
      expect(() => connect(pipe).destroy()).toThrow(/refused net: pipe/)
      mkdirSync(join(env.leaseDir, 'hosts'), { recursive: true })
      writeFileSync(join(env.leaseDir, 'hosts', '4242.json'), JSON.stringify({ endpoint: pipe }))
      const sock = connect(pipe)
      sock.on('error', () => {}) // nothing listens: ENOENT, not a fence refusal
      sock.destroy()
      expect(() => connect('\\\\.\\pipe\\adf-runtime-fedcba9876543210').destroy()).toThrow(/refused net: pipe/)
      expect(env.violations()).toHaveLength(2)
      unlinkSync(join(env.leaseDir, 'hosts', '4242.json'))
    } finally {
      env.dispose()
    }
  })

  it('reaches a child spawned with a clean env (no NODE_OPTIONS, no TEST_FENCE_*)', async () => {
    const env = await createTestEnv('selftest')
    try {
      const { execFileSync } = await import('node:child_process')
      const out = execFileSync(process.execPath, ['-e', "try { require('net').connect(7385, '127.0.0.1'); console.log('connected') } catch (e) { console.log(e.message) }"],
        { env: { ELECTRON_RUN_AS_NODE: '1', SystemRoot: process.env.SystemRoot ?? '' }, encoding: 'utf-8', windowsHide: true })
      expect(out).toMatch(/refused net: 127.0.0.1:7385/)
      expect(env.violations().length).toBe(1)
    } finally {
      env.dispose()
    }
  })

})

describe('studio-daemon harness: runner', () => {
  // A minimal backend: one handler that answers and pushes once, 50 ms later;
  // shutdown pushes a goodbye while the window is still open.
  type Toy = { env: TestEnv; handle(channel: string, answer: (...args: any[]) => unknown): void; push(channel: string, payload: unknown): void }
  const toyBackend = (more: (toy: Toy) => Partial<BootedBackend> | void = () => {}): Backend => ({
    name: 'toy',
    async boot(env, electron) {
      const ipcMain = electron.module.ipcMain as { handle(c: string, f: (...a: unknown[]) => unknown): void }
      const BrowserWindow = electron.module.BrowserWindow as { getAllWindows(): { webContents: { send(c: string, p: unknown): void } }[] }
      const push = (c: string, p: unknown) => BrowserWindow.getAllWindows()[0]?.webContents.send(c, p)
      ipcMain.handle('toy:ping', () => {
        setTimeout(() => push('toy:late', { n: 1 }), 50)
        return 'pong'
      })
      const booted = more({ env, push, handle: (channel, answer) => ipcMain.handle(channel, (_event, ...args) => answer(...args)) })
      electron.openWindow()
      return {
        async shutdown() { push('toy:bye', { n: 2 }) },
        leaks: () => [],
        usageOnDisk: async () => {},
        ...booted,
      }
    },
  })

  it('records teardown pushes and the push watermarks of each step', async () => {
    const scenario: Scenario = {
      name: 'toy', description: 'toy', fixtures: [], quietMs: 200,
      async run(ctx) {
        await ctx.invoke('toy:ping')
        await ctx.waitForPush('toy:late', 'late push', () => true)
      },
    }
    const { run } = await runScenario(scenario, toyBackend())
    expect(run.pushes.map((p) => [p.seq, p.channel, p.args[0]])).toEqual([[1, 'toy:late', { n: 1 }], [2, 'toy:bye', { n: 2 }]])
    expect(run.steps).toEqual([
      { kind: 'invoke', channel: 'toy:ping', args: [], result: 'pong', pushes: { before: 0, after: 0 } },
      { kind: 'wait', channel: 'toy:late', description: 'late push', pushes: { matched: 1 } },
      { kind: 'shutdown', pushes: { before: 1, after: 2 } },
    ])
  })

  it('fails a scenario that is declared done while the backend still pushes', async () => {
    const scenario: Scenario = {
      name: 'toy', description: 'toy', fixtures: [], quietMs: 300,
      async run(ctx) { await ctx.invoke('toy:ping') },
    }
    await expect(runScenario(scenario, toyBackend())).rejects.toThrow(/was done but the backend kept going[\s\S]*toy:late/)
  })

  // --- the general rules (rules.ts, saves.ts): one bad run for each ---
  const agentFile = (env: TestEnv) => join(env.agentsDir, 'agent-1.adf')
  const sql = (env: TestEnv, statement: string) => {
    const db = new Database(agentFile(env))
    try { db.exec(statement) } finally { db.close() }
  }
  const event = (toy: Toy, type: string, payload: unknown) => toy.push(IPC.AGENT_EVENT, { type, payload, timestamp: 1 })
  const BAD: Array<[rule: string, channel: string, bad: (toy: Toy) => unknown, problem: RegExp, more?: Partial<BootedBackend>]> = [
    ['a secret in an answer', 'toy:bad', () => ({ key: Buffer.from(APP_API_KEY).toString('base64') }), /secret: the app provider key in toy:bad/],
    ['a key the agent\'s code may read', 'toy:bad', ({ env }) => sql(env, "INSERT INTO adf_identity (purpose, value, encryption_algo, code_access) VALUES ('app:token', x'01', 'plain', 1)"), /the agent's code may read agent-1 app:token/],
    ['a save that changes something else', IPC.SETTINGS_SET, ({ env }) => {
      const file = join(env.userDataDir, 'adf-settings.json')
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf-8')) as object, theme: 'dark', logLevel: 'odd' }))
    }, /set changed settings\.logLevel from undefined to "odd"/],
    ['a stored usage no reply had', 'toy:bad', ({ env }) => sql(env, `INSERT INTO adf_loop (role, content_json, model, tokens, created_at) VALUES ('assistant', '[]', 'mock', '{"input":7,"output":7}', 1)`), /agent-1 row \d+ has the usage \{"input":7,"output":7\} of "mock", which no reply had/],
    ['a turn the model did not say', 'toy:bad', (toy) => event(toy, 'turn_complete', { content: 'made up' }), /a turn ended with "made up", which the model did not say/],
    ['a tool call the model did not make', 'toy:bad', (toy) => event(toy, 'tool_call_start', { id: 'call-1', name: 'fs_write', input: {} }), /the call call-1 shown is /],
    ['a tool result that is not stored', 'toy:bad', (toy) => event(toy, 'tool_call_result', { id: 'call-1', name: 'fs_write', result: { content: 'ok' } }), /the tool result call-1 is not in the stored chat/],
    ['another agent\'s handle', 'toy:bad', ({ env }) => ({ filePath: agentFile(env), handle: 'agent-9' }), /toy:bad calls agent-1 handle "agent-9"/],
    ['a folder of this computer from a remote daemon', 'toy:bad', ({ env }) => join(env.userDataDir, 'x'), /toy:bad names .*user-data.*, a folder of the other computer/, { remoteAddress: '127.0.0.1:1' }],
  ]
  it.each(BAD)('reports %s', async (_rule, channel, bad, problem, more) => {
    const scenario: Scenario = {
      name: 'toy', description: 'toy', fixtures: [{ name: 'agent-1' }], quietMs: 0,
      async run(ctx) { await ctx.invoke(channel, { theme: 'dark' }) },
    }
    const run = runScenario(scenario, toyBackend((toy) => { toy.handle(channel, () => bad(toy)); return more }))
    await expect(run).rejects.toThrow(problem)
    // And nothing else: the other rules hold on this run.
    await run.catch((err: Error) => expect(err.message.split('\n')).toHaveLength(2))
  })

  it('knows every channel that saves by its daemon routes', () => {
    expect(SAVE_CHANNELS.filter((channel) => !savesByRoute(channel))).toEqual([])
    expect(isSave(IPC.SETTINGS_GET)).toBe(false)
    expect(() => isSave(IPC.IDENTITY_WIPE_ALL)).toThrow(/wipe-all saves/)
  })
})
