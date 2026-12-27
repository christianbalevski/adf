import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  buildDaemonEnv,
  decideAttach,
  DaemonProcessController,
  DaemonProcessError,
  startupFailure,
  type SpawnFn,
} from '../../src/main/backend/daemon-process'
import { CLIENT_API_VERSION, type DaemonVersionInfo } from '../../src/main/daemon/routes/meta-routes'
import { localDaemonConnector, StudioQuittingError } from '../../src/main/backend/daemon-mode/connectors'

const TOKEN = 'a'.repeat(43)
const PORT = 17491

let dir: string
let settingsPath: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'adf-daemon-process-'))
  settingsPath = join(dir, 'adf-settings.json')
  writeFileSync(join(dir, 'daemon-token'), TOKEN)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function info(over: Partial<DaemonVersionInfo> = {}): DaemonVersionInfo {
  return {
    version: '0.7.8',
    clientApiVersion: CLIENT_API_VERSION,
    settingsPath,
    dataDir: dir,
    runtimeId: 'runtime-1',
    pid: 4242,
    startedBy: 'studio',
    ...over,
  }
}

/**
 * A daemon behind fetch: health, /version and /daemon/shutdown, with every
 * request recorded. /health reports the pid of `info` and, like a real daemon
 * (which writes it right after it listens), that pid is in the pid file,
 * unless `pidFile: false` (a listener that is not the daemon the file names).
 */
function fakeDaemon(state: { up: boolean; info: DaemonVersionInfo | null; versionStatus?: number; pidFile?: boolean; healthPid?: unknown; behindProxyProof?: string }) {
  const calls: Array<{ method: string; path: string; auth: string | null; proof?: string | null }> = []
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const headers = (init?.headers ?? {}) as Record<string, string>
    calls.push({ method: init?.method ?? 'GET', path: url.pathname, auth: headers.Authorization ?? null })
    if (!state.up) throw new TypeError('fetch failed')
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    if (url.pathname === '/health') {
      const pid = 'healthPid' in state ? state.healthPid : state.info?.pid
      if (state.pidFile !== false && typeof pid === 'number') writeFileSync(join(dir, `adf-daemon-${PORT}.pid`), JSON.stringify({ pid, startedAt: Date.now() }))
      return json(200, { ok: true, ...(pid !== undefined ? { pid } : {}) })
    }
    if (headers.Authorization !== `Bearer ${TOKEN}`) return json(401, { error: 'unauthorized', code: 'unauthorized' })
    // ADF_DAEMON_BEHIND_PROXY: local-only routes need the local proof (requireLocalCaller).
    if (state.behindProxyProof && ['/daemon/shutdown', '/client/sessions', '/client/reload-credentials'].includes(url.pathname) && headers['x-adf-local-proof'] !== state.behindProxyProof) {
      return json(403, { error: 'Stopping the daemon only from this machine: no local proof', code: 'loopback_only' })
    }
    if (url.pathname === '/version') {
      if (state.versionStatus) return json(state.versionStatus, { error: 'x' })
      return json(200, state.info)
    }
    if (url.pathname === '/daemon/shutdown') {
      state.up = false
      return json(202, { accepted: true, pid: state.info?.pid })
    }
    if (url.pathname === '/client/sessions/none/quit') {
      state.up = false
      return json(200, { sessionId: 'none', ended: false, stopping: true, reason: 'Studio started this daemon run and no other client session is open', otherSessions: 0 })
    }
    if (url.pathname === '/client/sessions') return json(200, { sessions: [{ client: 'tui', version: '0.7.8', exitDaemonWhenClosed: false }] })
    if (url.pathname === '/client/reload-credentials') {
      calls[calls.length - 1].proof = headers['x-adf-local-proof'] ?? null
      return json(200, { runtime: { state: 'absent' }, unlocked: [], stillLocked: [], sessions: [], recovered: 0 })
    }
    return json(404, { error: 'not found' })
  }) as typeof fetch
  return { fetchImpl, calls }
}

function fakeSpawner(onSpawn: () => void = () => {}, pid = 4242) {
  const spawns: Array<{ command: string; args: string[]; options: Parameters<SpawnFn>[2] }> = []
  let unrefs = 0
  let kills = 0
  const child = Object.assign(new EventEmitter(), { pid, unref: () => { unrefs++ }, kill: () => { kills++; child.emit('exit', null); return true } })
  const spawn: SpawnFn = (command, args, options) => {
    spawns.push({ command, args, options })
    onSpawn()
    return child as unknown as ReturnType<SpawnFn>
  }
  return { spawn, spawns, child, unrefs: () => unrefs, kills: () => kills }
}

function controller(fetchImpl: typeof fetch, extra: { spawn?: SpawnFn; alive?: (pid: number) => boolean; env?: NodeJS.ProcessEnv; startTimeoutMs?: number } = {}) {
  const logs: string[] = []
  const ctl = new DaemonProcessController({
    settingsPath,
    userDataDir: dir,
    port: PORT,
    daemonEntry: join('app', 'out', 'main', 'daemon.js'),
    execPath: join('app', 'ADF Studio.exe'),
    env: extra.env ?? { PATH: '/usr/bin' },
  }, {
    fetch: fetchImpl,
    spawn: extra.spawn,
    processAlive: extra.alive ?? (() => true),
    sleep: () => new Promise(r => setTimeout(r, 1)),
    log: (line) => logs.push(line),
    startTimeoutMs: extra.startTimeoutMs ?? 2000,
    stopTimeoutMs: 2000,
    staleWaitMs: 200,
    raceSettleMs: 200,
    pidFileWaitMs: 200,
  })
  return { ctl, logs }
}

describe('buildDaemonEnv', () => {
  it('drops Electron and Node switches, sets run-as-node and the CLI locations', () => {
    const env = buildDaemonEnv({
      PATH: '/usr/bin',
      ELECTRON_RENDERER_URL: 'http://localhost:5173',
      ELECTRON_ENABLE_LOGGING: '1',
      electron_no_attach_console: '1',
      NODE_OPTIONS: '--inspect=9229',
      ADF_DAEMON_PORT: '9999',
      ADF_DAEMON_STARTED_BY: 'cli',
      MESH_PORT: '7295',
    }, { settingsPath, pidFile: join(dir, 'adf-daemon.pid'), port: PORT, userDataDir: dir })
    expect(Object.keys(env).filter(k => /^ELECTRON_/i.test(k))).toEqual(['ELECTRON_RUN_AS_NODE'])
    expect(env).toMatchObject({
      PATH: '/usr/bin',
      MESH_PORT: '7295',
      ELECTRON_RUN_AS_NODE: '1',
      ADF_DAEMON_PORT: String(PORT),
      ADF_DAEMON_HOST: '127.0.0.1',
      ADF_DAEMON_SETTINGS: settingsPath,
      ADF_DAEMON_PIDFILE: join(dir, 'adf-daemon.pid'),
      ADF_DAEMON_STARTED_BY: 'studio',
      ADF_USER_DATA_DIR: dir,
    })
    expect(env.NODE_OPTIONS).toBeUndefined()
  })
})

describe('decideAttach', () => {
  it('attaches to a daemon on the same settings and client API version', () => {
    expect(decideAttach(info(), { settingsPath })).toEqual({ kind: 'attach' })
  })

  it('attaches when the daemon names the same file through a link', () => {
    const linked = join(dir, 'linked')
    symlinkSync(dir, linked, 'junction')
    expect(decideAttach(info({ settingsPath: join(linked, 'adf-settings.json') }), { settingsPath })).toEqual({ kind: 'attach' })
  })
  it('refuses a daemon on another settings file and names it', () => {
    const d = decideAttach(info({ settingsPath: join(dir, 'other', 'adf-settings.json') }), { settingsPath })
    expect(d.kind).toBe('settings-mismatch')
    expect(d.kind === 'settings-mismatch' && d.message).toContain(join(dir, 'other', 'adf-settings.json'))
  })
  it('reports a client API version mismatch with both versions', () => {
    const d = decideAttach(info({ clientApiVersion: CLIENT_API_VERSION + 1, version: '0.9.0' }), { settingsPath })
    expect(d).toMatchObject({ kind: 'version-mismatch', daemonVersion: '0.9.0', daemonClientApiVersion: CLIENT_API_VERSION + 1 })
  })
})

describe('DaemonProcessController', () => {
  it('detects no daemon', async () => {
    const { fetchImpl } = fakeDaemon({ up: false, info: null })
    expect(await controller(fetchImpl).ctl.detect()).toEqual({ state: 'absent' })
  })

  it('detects a starting daemon from a live pid in the CLI pid file', async () => {
    const { fetchImpl } = fakeDaemon({ up: false, info: null })
    writeFileSync(join(dir, `adf-daemon-${PORT}.pid`), JSON.stringify({ pid: 777, startedAt: Date.now() }))
    const { ctl } = controller(fetchImpl, { alive: (pid) => pid === 777 })
    expect(ctl.paths.pidFile).toBe(join(dir, `adf-daemon-${PORT}.pid`))
    expect(await ctl.detect()).toEqual({ state: 'starting', pid: 777 })
  })

  it('detects a running daemon through GET /version with the data dir token', async () => {
    const { fetchImpl, calls } = fakeDaemon({ up: true, info: info({ startedBy: 'cli' }) })
    expect(await controller(fetchImpl).ctl.detect()).toEqual({ state: 'running', info: info({ startedBy: 'cli' }) })
    expect(calls.find(c => c.path === '/version')?.auth).toBe(`Bearer ${TOKEN}`)
  })

  it('ignores a pid file from before this boot (the pid now belongs to another process)', async () => {
    const { fetchImpl } = fakeDaemon({ up: false, info: null })
    writeFileSync(join(dir, `adf-daemon-${PORT}.pid`), JSON.stringify({ pid: 777, startedAt: 1, image: 'adf-daemon' }))
    const { ctl } = controller(fetchImpl, { alive: () => true })
    expect(await ctl.detect()).toEqual({ state: 'absent' })
  })

  it('treats a live but silent pid as stale after the wait, removes the pid file and spawns', async () => {
    const pidFile = join(dir, `adf-daemon-${PORT}.pid`)
    writeFileSync(pidFile, JSON.stringify({ pid: 777, startedAt: Date.now(), image: 'adf-daemon' }))
    const state = { up: false, info: info({ pid: 4242 }) }
    const { fetchImpl } = fakeDaemon(state)
    const spawner = fakeSpawner(() => setTimeout(() => { state.up = true }, 0))
    const { ctl, logs } = controller(fetchImpl, { spawn: spawner.spawn, alive: (pid) => pid === 777 || (pid === 4242 && state.up) })
    const result = await ctl.ensure()
    expect(result).toMatchObject({ kind: 'spawned', handle: { pid: 4242, spawnedHere: true } })
    expect(logs.some(l => l.includes('Pid 777') && l.includes('removing it'))).toBe(true)
    expect(logs.some(l => l.includes('treating the pid file as stale'))).toBe(true)
  })

  it('reports a daemon that rejects the token as unidentified', async () => {
    const { fetchImpl } = fakeDaemon({ up: true, info: info() })
    const { ctl } = controller(fetchImpl, { env: { ADF_DAEMON_TOKEN: 'b'.repeat(43) } })
    const d = await ctl.detect()
    expect(d).toMatchObject({ state: 'unidentified', status: 401 })
    expect(d.state === 'unidentified' && d.message).toBe(`A daemon is running on port ${PORT} but Studio cannot authenticate to it (token from ADF_DAEMON_TOKEN).`)
  })

  it('spawns detached, hidden, in Node mode, on the CLI pid file, and attaches', async () => {
    const state = { up: false, info: info({ pid: 4242 }) }
    const { fetchImpl } = fakeDaemon(state)
    // The daemon answers once it has been spawned.
    const spawner = fakeSpawner(() => setTimeout(() => { state.up = true }, 0))
    const { ctl, logs } = controller(fetchImpl, { spawn: spawner.spawn })
    const progress: string[] = []
    const result = await ctl.ensure(text => progress.push(text))
    expect(result.kind).toBe('spawned')
    expect(result.kind === 'spawned' && result.handle).toMatchObject({ pid: 4242, spawnedHere: true })
    expect(spawner.spawns).toHaveLength(1)
    const { command, args, options } = spawner.spawns[0]
    expect(command).toBe(join('app', 'ADF Studio.exe'))
    expect(args).toEqual([join('app', 'out', 'main', 'daemon.js')])
    expect(options).toMatchObject({ detached: true, windowsHide: true, cwd: dir })
    expect(options.env).toMatchObject({
      ELECTRON_RUN_AS_NODE: '1',
      ADF_DAEMON_PIDFILE: join(dir, `adf-daemon-${PORT}.pid`),
      ADF_DAEMON_SETTINGS: settingsPath,
      ADF_DAEMON_STARTED_BY: 'studio',
    })
    expect(spawner.unrefs()).toBe(1)
    expect(progress).toEqual(['Starting the ADF daemon…'])
    expect(logs.some(l => l.includes('Starting the ADF daemon'))).toBe(true)
    expect(logs.some(l => l.includes('Started and attached to the ADF daemon pid 4242'))).toBe(true)
  })

  it('attaches to the winner, not spawnedHere, when the child loses the start race and exits', async () => {
    const state = { up: false, info: info({ pid: 900, startedBy: 'cli' }) }
    const { fetchImpl } = fakeDaemon(state)
    // A CLI daemon binds the port; ours exits on EADDRINUSE.
    const spawner = fakeSpawner(() => setTimeout(() => { spawner.child.emit('exit', 1); setTimeout(() => { state.up = true }, 20) }, 0), 4242)
    const { ctl, logs } = controller(fetchImpl, { spawn: spawner.spawn, alive: (pid) => pid === 900 })
    const result = await ctl.ensure()
    expect(result).toMatchObject({ kind: 'attached', handle: { pid: 900, spawnedHere: false } })
    expect(logs.some(l => l.includes('exited (code 1)') && l.includes('pid 900'))).toBe(true)
  })

  it('does not mark another daemon spawnedHere when it answers before the child', async () => {
    const state = { up: false, info: info({ pid: 900, startedBy: 'studio' }) }
    const { fetchImpl, calls } = fakeDaemon(state)
    const spawner = fakeSpawner(() => setTimeout(() => { state.up = true }, 0), 4242)
    const { ctl } = controller(fetchImpl, { spawn: spawner.spawn, alive: () => true })
    const result = await ctl.ensure()
    expect(result).toMatchObject({ kind: 'attached', handle: { pid: 900, spawnedHere: false } })
    expect(calls.some(c => c.path === '/daemon/shutdown')).toBe(false)
  })

  it('attaches to a running daemon without spawning', async () => {
    const { fetchImpl } = fakeDaemon({ up: true, info: info({ startedBy: 'cli', pid: 900 }) })
    const spawner = fakeSpawner()
    const result = await controller(fetchImpl, { spawn: spawner.spawn }).ctl.ensure()
    expect(result).toMatchObject({ kind: 'attached', handle: { pid: 900, spawnedHere: false } })
    expect(spawner.spawns).toHaveLength(0)
  })

  it('does not attach to, restart or replace a daemon of another client API version', async () => {
    const { fetchImpl, calls } = fakeDaemon({ up: true, info: info({ clientApiVersion: 99 }) })
    const spawner = fakeSpawner()
    const result = await controller(fetchImpl, { spawn: spawner.spawn }).ctl.ensure()
    expect(result).toMatchObject({ kind: 'refused', decision: { kind: 'version-mismatch' } })
    expect(spawner.spawns).toHaveLength(0)
    expect(calls.some(c => c.path === '/daemon/shutdown')).toBe(false)
  })

  it('fails visibly when the spawned daemon exits during startup', async () => {
    const { fetchImpl } = fakeDaemon({ up: false, info: null })
    const spawner = fakeSpawner(() => setTimeout(() => spawner.child.emit('exit', 1), 0))
    const { ctl, logs } = controller(fetchImpl, { spawn: spawner.spawn })
    await expect(ctl.spawn()).rejects.toThrow(DaemonProcessError)
    await expect(ctl.spawn()).rejects.toThrow(/exited during startup \(code 1\)/)
    expect(logs.some(l => l.includes('exited during startup'))).toBe(true)
  })

  it('MODE-10: a daemon that fails on a busy port names it, from this run\'s own log line', async () => {
    const { fetchImpl } = fakeDaemon({ up: false, info: null })
    const spawner = fakeSpawner(() => {
      const fd = (spawner.spawns.at(-1)!.options.stdio as unknown[])[2] as number
      writeSync(fd, `[ADF Daemon] Failed to start: port ${PORT} on 127.0.0.1 is already in use — an ADF daemon (or another service) is likely running there already. Stop the existing daemon, or pick another port via ADF_DAEMON_PORT.\n`)
      setTimeout(() => spawner.child.emit('exit', 1), 0)
    })
    const { ctl } = controller(fetchImpl, { spawn: spawner.spawn })
    const logFile = ctl.paths.logFile
    // An earlier run's failure is in the log already; it must not be reported for this one.
    mkdirSync(dirname(logFile), { recursive: true })
    writeFileSync(logFile, '[ADF Daemon] Failed to start: an older reason — ignore it\n')
    await expect(ctl.spawn()).rejects.toThrow(`The ADF daemon exited during startup (code 1). Its log says: "Failed to start: port ${PORT} on 127.0.0.1 is already in use".`)
    expect(await startupFailure(logFile, statSync(logFile).size)).toBeNull()
  })

  it('stops a daemon Studio started, through POST /daemon/shutdown with the token', async () => {
    const state = { up: true, info: info({ startedBy: 'studio', pid: 4242 }) }
    const { fetchImpl, calls } = fakeDaemon(state)
    const { ctl } = controller(fetchImpl, { alive: () => state.up })
    const attached = await ctl.ensure()
    if (attached.kind !== 'attached') throw new Error(attached.kind)
    const result = await ctl.stop(attached.handle)
    expect(result.stopped).toBe(true)
    expect(calls.filter(c => c.path === '/daemon/shutdown')).toEqual([{ method: 'POST', path: '/daemon/shutdown', auth: `Bearer ${TOKEN}` }])
  })

  it('never stops a daemon the CLI started', async () => {
    const state = { up: true, info: info({ startedBy: 'cli', pid: 900 }) }
    const { fetchImpl, calls } = fakeDaemon(state)
    const { ctl, logs } = controller(fetchImpl, { alive: () => state.up })
    const attached = await ctl.ensure()
    if (attached.kind !== 'attached') throw new Error(attached.kind)
    const result = await ctl.stop(attached.handle)
    expect(result).toEqual({ stopped: false, message: 'Not stopping the ADF daemon pid 900: it was started by cli, not Studio.' })
    expect(calls.some(c => c.path === '/daemon/shutdown')).toBe(false)
    expect(logs).toContain('[DaemonProcess] Not stopping the ADF daemon pid 900: it was started by cli, not Studio.')
  })

  it('never stops a different daemon that took the port after Studio attached', async () => {
    const state = { up: true, info: info({ startedBy: 'studio', pid: 4242 }) }
    const { fetchImpl, calls } = fakeDaemon(state)
    const { ctl } = controller(fetchImpl, { alive: () => true })
    const attached = await ctl.ensure()
    if (attached.kind !== 'attached') throw new Error(attached.kind)
    state.info = info({ startedBy: 'studio', pid: 5555 })
    const result = await ctl.stop(attached.handle)
    expect(result.stopped).toBe(false)
    expect(result.message).toContain('pid 5555')
    expect(calls.some(c => c.path === '/daemon/shutdown')).toBe(false)
  })

  it('keeps waiting for a race winner that is still booting (pid file appears after the child exits) (W4-A)', async () => {
    const state = { up: false, info: info({ pid: 900, startedBy: 'cli' }) }
    const { fetchImpl } = fakeDaemon(state)
    const pidFile = join(dir, `adf-daemon-${PORT}.pid`)
    const spawner = fakeSpawner(() => setTimeout(() => {
      spawner.child.emit('exit', 1)
      setTimeout(() => writeFileSync(pidFile, JSON.stringify({ pid: 900, startedAt: Date.now() })), 100)
      setTimeout(() => { state.up = true }, 230)
    }, 0), 4242)
    const { ctl, logs } = controller(fetchImpl, { spawn: spawner.spawn, alive: (pid) => pid === 900 && existsSync(pidFile) })
    const progress: string[] = []
    const result = await ctl.ensure((text) => progress.push(text))
    expect(result).toMatchObject({ kind: 'attached', handle: { pid: 900, spawnedHere: false } })
    expect(progress).toContain('Waiting for the ADF daemon (pid 900)…')
    expect(logs.some(l => l.includes('won the start race'))).toBe(true)
    expect(spawner.spawns).toHaveLength(1)
  })

  it('starts the daemon once more when the child exits and no other daemon takes over (W4-A)', async () => {
    const state = { up: false, info: info({ pid: 4242, startedBy: 'studio' }) }
    const { fetchImpl } = fakeDaemon(state)
    let spawns = 0
    const spawner = fakeSpawner(() => {
      spawns++
      if (spawns === 1) setTimeout(() => spawner.child.emit('exit', 1), 0)
      else setTimeout(() => { state.up = true }, 0)
    }, 4242)
    // A generous start budget: a loaded test machine must not turn this into the timeout path.
    const { ctl, logs } = controller(fetchImpl, { spawn: spawner.spawn, alive: (pid) => pid === 4242 && state.up, startTimeoutMs: 15_000 })
    const result = await ctl.ensure()
    expect(result).toMatchObject({ kind: 'spawned', handle: { pid: 4242, spawnedHere: true } })
    expect(spawner.spawns).toHaveLength(2)
    expect(logs.some(l => l.includes('starting it once more'))).toBe(true)
  })

  it("restart (the user's version-mismatch choice) stops the running daemon, whoever started it, then starts Studio's (W4-A)", async () => {
    const state = { up: true, info: info({ clientApiVersion: 99, startedBy: 'cli', pid: 900 }) as DaemonVersionInfo }
    const { fetchImpl, calls } = fakeDaemon(state)
    const spawner = fakeSpawner(() => { state.info = info({ pid: 4242, startedBy: 'studio' }); setTimeout(() => { state.up = true }, 0) }, 4242)
    const { ctl, logs } = controller(fetchImpl, { spawn: spawner.spawn, alive: (pid) => pid === 900 ? state.up : pid === 4242 })
    const refused = await ctl.ensure()
    if (refused.kind !== 'refused') throw new Error(refused.kind)
    const progress: string[] = []
    const result = await ctl.restart(refused.info, (t) => progress.push(t))
    expect(calls.filter(c => c.path === '/daemon/shutdown')).toHaveLength(1)
    expect(result).toMatchObject({ kind: 'spawned', handle: { pid: 4242, spawnedHere: true } })
    expect(progress[0]).toBe('Stopping the ADF daemon (pid 900)…')
    // The replacement counts as started by the CLI too: Studio's quit never stops a CLI user's daemon.
    expect(spawner.spawns[0].options.env?.ADF_DAEMON_STARTED_BY).toBe('cli')
    expect(await ctl.listClientSessions()).toEqual([{ client: 'tui', version: '0.7.8', exitDaemonWhenClosed: false }])
    expect(logs.some(l => l.includes('as the user chose'))).toBe(true)
  })

  it('restart, stop and the client list send the local proof, which a daemon behind a proxy requires (review 4300792063)', async () => {
    const proof = 'p'.repeat(43)
    writeFileSync(join(dir, `daemon-local-proof-${PORT}`), `${proof}
`)
    const state = { up: true, info: info({ clientApiVersion: 99, startedBy: 'cli', pid: 900 }) as DaemonVersionInfo, behindProxyProof: proof }
    const { fetchImpl } = fakeDaemon(state)
    const spawner = fakeSpawner(() => { state.info = info({ pid: 4242, startedBy: 'studio' }); setTimeout(() => { state.up = true }, 0) }, 4242)
    const { ctl } = controller(fetchImpl, { spawn: spawner.spawn, alive: (pid) => pid === 900 ? state.up : pid === 4242 ? state.up : false })
    const refused = await ctl.ensure()
    if (refused.kind !== 'refused') throw new Error(refused.kind)
    expect(await ctl.listClientSessions()).toEqual([{ client: 'tui', version: '0.7.8', exitDaemonWhenClosed: false }])
    const restarted = await ctl.restart(refused.info)
    if (restarted.kind !== 'spawned') throw new Error(restarted.kind)
    expect((await ctl.stop(restarted.handle)).stopped).toBe(true)
  })

  it('sends no token or proof to a listener the pid file does not name, and says why (W5-D1)', async () => {
    const pidFile = join(dir, `adf-daemon-${PORT}.pid`)
    const cases: Array<{ name: string; state: Parameters<typeof fakeDaemon>[0]; alive?: (pid: number) => boolean; before?: () => void; message: RegExp }> = [
      { name: 'no pid file', state: { up: true, info: info({ pid: 4242 }), pidFile: false }, message: /is pid 4242, but the daemon pid file .* does not exist/ },
      { name: 'another pid in the pid file', state: { up: true, info: info({ pid: 4242 }), pidFile: false }, before: () => writeFileSync(pidFile, JSON.stringify({ pid: 900, startedAt: Date.now() })), message: /is pid 4242, but the daemon pid file .* names pid 900/ },
      { name: 'the pid is not running', state: { up: true, info: info({ pid: 4242 }) }, alive: () => false, message: /names pid 4242, which is not running/ },
      { name: 'no pid in /health', state: { up: true, info: info({ pid: 4242 }), pidFile: false, healthPid: undefined }, message: /does not report its pid/ },
    ]
    for (const c of cases) {
      rmSync(pidFile, { force: true })
      c.before?.()
      const { fetchImpl, calls } = fakeDaemon(c.state)
      const { ctl, logs } = controller(fetchImpl, { alive: c.alive })
      const detected = await ctl.detect()
      expect(detected, c.name).toMatchObject({ state: 'unidentified' })
      expect(detected.state === 'unidentified' && detected.message, c.name).toMatch(c.message)
      expect(calls.filter((call) => call.path !== '/health'), c.name).toEqual([])
      expect(calls.every((call) => call.auth === null), c.name).toBe(true)
      expect(await ctl.ensure(), c.name).toMatchObject({ kind: 'unidentified' })
      expect(logs.some((l) => l.includes('Not sending the token')), c.name).toBe(true)
    }
  })

  it('waits for the pid file a daemon writes right after it listens', async () => {
    const pidFile = join(dir, `adf-daemon-${PORT}.pid`)
    const { fetchImpl } = fakeDaemon({ up: true, info: info({ pid: 4242 }), pidFile: false })
    setTimeout(() => writeFileSync(pidFile, JSON.stringify({ pid: 4242, startedAt: Date.now() })), 50)
    expect(await controller(fetchImpl).ctl.detect()).toMatchObject({ state: 'running', info: { pid: 4242 } })
  })

})

describe('local connector: version mismatch choice (§8.2 step 3, W4-A)', () => {
  function connector(state: { up: boolean; info: DaemonVersionInfo | null }, choice: 'restart' | 'quit' | 'dismissed', spawn?: SpawnFn) {
    const { fetchImpl, calls } = fakeDaemon(state)
    const asked: string[] = []
    const connect = localDaemonConnector({
      userDataDir: dir,
      execPath: join('app', 'ADF Studio.exe'),
      daemonEntry: join('app', 'out', 'main', 'daemon.js'),
      env: { PATH: '/usr/bin', ADF_DAEMON_PORT: String(PORT) },
      log: () => {},
      onVersionMismatch: async (decision, running) => { asked.push(`${decision.daemonVersion}/${running.pid}`); return choice },
      processDeps: { fetch: fetchImpl, spawn, processAlive: (pid) => pid === 900 ? state.up : true, sleep: () => new Promise(r => setTimeout(r, 1)), startTimeoutMs: 2000, stopTimeoutMs: 2000, staleWaitMs: 200, raceSettleMs: 200 },
    })
    return { connect, calls, asked }
  }

  it('"Quit Studio" fails the connection as quitting and restarts nothing', async () => {
    const { connect, calls, asked } = connector({ up: true, info: info({ clientApiVersion: 99, version: '0.6.0', pid: 900 }) }, 'quit')
    await expect(connect(() => {})).rejects.toBeInstanceOf(StudioQuittingError)
    expect(asked).toEqual(['0.6.0/900'])
    expect(calls.some(c => c.path === '/daemon/shutdown')).toBe(false)
  })

  it('"Restart the daemon with Studio’s version" stops it and attaches to the new one', async () => {
    const state = { up: true, info: info({ clientApiVersion: 99, version: '0.6.0', pid: 900, startedBy: 'cli' }) as DaemonVersionInfo }
    const spawner = fakeSpawner(() => { state.info = info({ pid: 4242, startedBy: 'studio' }); setTimeout(() => { state.up = true }, 0) }, 4242)
    const { connect, calls } = connector(state, 'restart', spawner.spawn)
    const endpoint = await connect(() => {})
    expect(calls.filter(c => c.path === '/daemon/shutdown')).toHaveLength(1)
    expect(endpoint).toMatchObject({ how: 'spawned', daemon: { pid: 4242 } })
  })
})

describe('stopStarted: Studio quits before it has a connection', () => {
  const until = async (ok: () => boolean) => { while (!ok()) await new Promise(r => setTimeout(r, 1)) }

  it('a daemon that is still starting: its process is ended, and none is started again', async () => {
    const { fetchImpl, calls } = fakeDaemon({ up: false, info: info() })
    const spawner = fakeSpawner()
    const { ctl } = controller(fetchImpl, { spawn: spawner.spawn, alive: () => false })
    const starting = ctl.ensure().then(() => null, (err: Error) => err)
    await until(() => spawner.spawns.length === 1)
    expect(await ctl.stopStarted()).toMatchObject({ stopping: true, reason: 'it was still starting (pid 4242)' })
    expect(spawner.kills()).toBe(1)
    expect(await starting).toBeInstanceOf(StudioQuittingError)
    expect(spawner.spawns).toHaveLength(1)
    expect(calls.some(c => c.path !== '/health')).toBe(false)
  })

  it('one that answers already is asked to stop, not killed', async () => {
    const state = { up: false, info: info() }
    const { fetchImpl, calls } = fakeDaemon(state)
    const spawner = fakeSpawner(() => setTimeout(() => { state.up = true }, 0))
    const { ctl } = controller(fetchImpl, { spawn: spawner.spawn })
    expect((await ctl.ensure()).kind).toBe('spawned')
    expect(await ctl.stopStarted()).toMatchObject({ stopping: true })
    expect(calls.filter(c => c.method === 'POST').map(c => c.path)).toEqual(['/client/sessions/none/quit'])
    expect(spawner.kills()).toBe(0)
  })

  it('a daemon Studio attached to is left alone', async () => {
    const { fetchImpl, calls } = fakeDaemon({ up: true, info: info() })
    const spawner = fakeSpawner()
    const { ctl } = controller(fetchImpl, { spawn: spawner.spawn })
    expect((await ctl.ensure()).kind).toBe('attached')
    expect(await ctl.stopStarted()).toBeNull()
    expect(spawner.spawns).toHaveLength(0)
    expect(calls.some(c => c.method === 'POST')).toBe(false)
  })

  it('a child that lost the start race and exited: the winner is left alone, whatever runs under the child\'s pid now', async () => {
    const state = { up: false, info: info({ pid: 777, startedBy: 'cli' }) }
    const { fetchImpl, calls } = fakeDaemon(state)
    const spawner = fakeSpawner(() => setTimeout(() => { spawner.child.emit('exit', 1); state.up = true }, 0))
    const { ctl } = controller(fetchImpl, { spawn: spawner.spawn, alive: () => true })
    expect(await ctl.ensure()).toMatchObject({ kind: 'attached', handle: { pid: 777 } })
    expect(await ctl.stopStarted()).toBeNull()
    expect(spawner.kills()).toBe(0)
    expect(calls.some(c => c.method === 'POST')).toBe(false)
  })

  it('before the daemon is spawned: it is not started', async () => {
    const { fetchImpl } = fakeDaemon({ up: false, info: null })
    const spawner = fakeSpawner()
    const { ctl } = controller(fetchImpl, { spawn: spawner.spawn, alive: () => false })
    const starting = ctl.ensure().then(() => null, (err: Error) => err)
    expect(await ctl.stopStarted()).toBeNull()
    expect(await starting).toBeInstanceOf(StudioQuittingError)
    expect(spawner.spawns).toHaveLength(0)
  })

  it('the replacement of a daemon the CLI started stays the CLI\'s', async () => {
    const { fetchImpl } = fakeDaemon({ up: false, info: info({ startedBy: 'cli' }) })
    const spawner = fakeSpawner()
    const { ctl } = controller(fetchImpl, { spawn: spawner.spawn, alive: () => false, startTimeoutMs: 50 })
    const starting = ctl.spawn(undefined, false, 'cli').then(() => null, (err: Error) => err)
    await until(() => spawner.spawns.length === 1)
    expect(await ctl.stopStarted()).toBeNull()
    expect(spawner.kills()).toBe(0)
    expect(await starting).toBeInstanceOf(DaemonProcessError)
  })
})
