import { spawn, execFile, execFileSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { openDaemonSecrets } from '../../../src/main/backend/daemon-secrets'
import { runHandover, type StudioSecretCodec } from '../../../src/main/backend/handover'
import { decryptCredential, encryptCredential } from '../../../src/main/utils/credential-cipher'
import { FENCE_PATH, removeTreeWithoutLinks, type TestEnv } from './env'
import { waitForLeasesSettled } from './lease-settle'
import { freePort } from './ports'
import { waitForUsageOnDisk } from './usage-flush'

/**
 * The daemon as a test runs it: the built bundle `out/main/daemon.js` in a
 * child process, run by Studio's own Electron binary in Node mode, fenced, on
 * the fake compute seam. Always killed with `taskkill /T /F` (a process-group
 * SIGKILL elsewhere), never stopped gracefully: a graceful stop reaches
 * PodmanService.stopAll (incident 2026-10-14).
 */

const REPO = resolve(__dirname, '../../..')
export const ELECTRON = resolve(REPO, 'node_modules/electron/dist', process.platform === 'win32' ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron')
export const DAEMON_BUNDLE = resolve(REPO, 'out/main/daemon.js')
const BOOT_TIMEOUT_MS = 90_000

/**
 * Every daemon child still alive. If the test process exits before a
 * shutdown ran (a crash, a timeout that kills the worker), they are killed
 * on the way out, the same hard way.
 */
const LIVE_DAEMONS = new Set<number>()
process.on('exit', () => {
  for (const pid of LIVE_DAEMONS) {
    try {
      if (process.platform === 'win32') execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore' })
      else process.kill(-pid, 'SIGKILL')
    } catch { /* already gone */ }
  }
})

/** Kills `child` with the test process; the result answers its exit code, null while it runs. */
export function trackChild(child: ChildProcess): () => number | null {
  let exitCode: number | null = null
  if (child.pid !== undefined) LIVE_DAEMONS.add(child.pid)
  child.once('exit', (code) => {
    exitCode = code ?? -1
    if (child.pid !== undefined) LIVE_DAEMONS.delete(child.pid)
  })
  return () => exitCode
}

/** `safe:` values of the identity fixture use the electron fake's encoding (electron-fake.ts). */
const SAFE_PREFIX = 'fake-safe:'
const studioSecrets: StudioSecretCodec = {
  available: () => true,
  decrypt: (stored) => {
    if (!stored.startsWith('safe:')) return null
    const text = Buffer.from(stored.slice('safe:'.length), 'base64').toString('utf-8')
    return text.startsWith(SAFE_PREFIX) ? text.slice(SAFE_PREFIX.length) : null
  },
}

/**
 * The child runs with the sandbox standard library "already installed":
 * module stubs do not reach it, and its real service would `npm install` from the registry (the
 * fence refuses that). It gets that answer from a manifest that
 * names every pinned package at its version; the manifest is removed again
 * once the daemon logged that it read it, so the run's state is the
 * daemon's own.
 */
const STDLIB_DIR = 'sandbox-stdlib'
export function writeStdlibManifest(userDataDir: string): string {
  const source = readFileSync(resolve(REPO, 'src/main/services/sandbox-stdlib.service.ts'), 'utf-8')
  const list = source.slice(source.indexOf('const STDLIB_PACKAGES'), source.indexOf(']', source.indexOf('const STDLIB_PACKAGES')))
  const packages: Record<string, { name: string; version: string; installedAt: number }> = {}
  for (const m of list.matchAll(/\{ name: '([^']+)', version: '([^']+)' \}/g)) packages[m[1]] = { name: m[1], version: m[2], installedAt: 0 }
  if (Object.keys(packages).length === 0) throw new Error('studio-daemon harness: could not read STDLIB_PACKAGES from sandbox-stdlib.service.ts')
  const dir = join(userDataDir, STDLIB_DIR)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'sandbox-stdlib-manifest.json'), JSON.stringify({ packages }, null, 2))
  return dir
}

/**
 * Studio's `ready` resolves before its client session is open, and requests do
 * not wait for it. The daemon sends events only to sessions it has, so a
 * scenario that acts earlier on a slow machine misses them.
 */
export async function waitForClientSession(spec: DaemonSpec, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const res = await fetch(`${spec.url}/client/sessions`, { headers: { Authorization: `Bearer ${spec.token}` }, signal: AbortSignal.timeout(30_000) })
    if (!res.ok) throw new Error(`studio-daemon harness: GET /client/sessions answered ${res.status}`)
    if (((await res.json()) as { sessions: unknown[] }).sessions.length > 0) return
    if (Date.now() > deadline) throw new Error('studio-daemon harness: Studio opened no client session')
    await new Promise((r) => setTimeout(r, 20))
  }
}

/** Waits for a line in the daemon's log; fails with the end of the log when the daemon exits or takes too long. */
export async function waitForLog(logFile: string, text: string, timeoutMs: number, from: number, exited: () => number | null): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const stop = exited() !== null || Date.now() >= deadline
    try { if (readFileSync(logFile, 'utf-8').slice(from).includes(text)) return } catch { /* not yet */ }
    if (stop) throw new Error(`studio-daemon harness: the daemon did not log "${text}"${exitNote(exited)} (${logFile})\n${logTail(logFile)}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

const exitNote = (exited: () => number | null) => exited() !== null ? ` (exited ${exited()})` : ''

function logTail(logFile: string): string {
  try { return readFileSync(logFile, 'utf-8').split(/\r?\n/).slice(-30).join('\n') } catch { return '' }
}

/**
 * The switch to local mode before Studio first attaches: the real
 * handover (src/main/backend/handover.ts), as Studio's boot runs it. It
 * moves the client keys into studio-client-settings.json, mirrors the owner
 * phrase and writes the `studio-runtime:<scope>` entry into the "OS
 * keychain" (the plaintext test keychain file the daemon child reads), with
 * the electron fake's safeStorage encoding for Studio's secrets.
 */
async function switchToLocalMode(userDataDir: string, keychainFile: string): Promise<void> {
  // The daemon child's environment: the test keychain file instead of the run's file store (daemonEnv below).
  const { ADF_SECRET_STORE: _store, ADF_KEYCHAIN: _keychain, ...childLike } = process.env
  const secrets = openDaemonSecrets({ ...childLike, ADF_TEST_SEAMS: '1', ADF_TEST_KEYCHAIN_FILE: keychainFile })
  if (!secrets.backend) throw new Error(`studio-daemon harness: the test keychain is not available to the handover (${secrets.unavailable})`)
  const report = await runHandover({
    userDataDir,
    settingsPath: join(userDataDir, 'adf-settings.json'),
    studioSecrets,
    daemonCipher: { encrypt: encryptCredential, decrypt: (raw) => decryptCredential(raw, '[studio-daemon]') },
    daemonSecrets: secrets.backend,
    log: () => {},
  })
  if (report.failed) throw new Error(`studio-daemon harness: the switch to local mode failed: ${JSON.stringify(report.items)}`)
}

export async function waitHealthy(url: string, child: ChildProcess, exited: () => number | null, logFile: string): Promise<void> {
  const deadline = Date.now() + BOOT_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (exited() !== null) break
    try {
      const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) })
      // Another daemon can have the port: then this child exits.
      if (res.ok && (await res.json() as { pid: number }).pid === child.pid) return
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`studio-daemon harness: the daemon child (pid ${child.pid}) did not answer ${url}/health${exitNote(exited)}\n${logTail(logFile)}`)
}

/** Hard kill of the daemon and everything it started. Never graceful (see the file comment). */
export async function killTree(child: ChildProcess, exited: () => number | null): Promise<void> {
  if (child.pid === undefined || exited() !== null) return
  if (process.platform === 'win32') {
    await new Promise<void>((done) => execFile('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true }, () => done()))
  } else {
    try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch { /* gone */ } }
  }
  const deadline = Date.now() + 10_000
  while (exited() === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
}

/** One daemon: its port, token, user data, and the folder of its log, pid file and keychain. */
export interface DaemonSpec {
  port: number
  url: string
  token: string
  userDataDir: string
  outside: string
  logFile: string
  keychainFile: string
  extraEnv: NodeJS.ProcessEnv
}

export interface DaemonChild {
  child: ChildProcess
  exited(): number | null
}

/** A daemon to start: a port and a token of its own, and its user data switched to local mode. */
export async function prepareDaemon(env: TestEnv, at: { userDataDir: string; outside: string; extraEnv?: NodeJS.ProcessEnv }): Promise<DaemonSpec> {
  if (!existsSync(DAEMON_BUNDLE)) throw new Error(`studio-daemon harness: ${DAEMON_BUNDLE} is missing; build it first (npx electron-vite build)`)
  const port = await freePort()
  env.allowPort(port)
  const keychainFile = join(at.outside, 'keychain.json')
  await switchToLocalMode(at.userDataDir, keychainFile)
  return { extraEnv: {}, ...at, port, url: `http://127.0.0.1:${port}`, token: randomBytes(32).toString('base64url'), logFile: join(at.outside, 'adf-daemon.log'), keychainFile }
}

export function daemonEnv(spec: DaemonSpec): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    ADF_DAEMON_PORT: String(spec.port),
    ADF_DAEMON_HOST: '127.0.0.1',
    ADF_DAEMON_SETTINGS: join(spec.userDataDir, 'adf-settings.json'),
    ADF_DAEMON_PIDFILE: join(spec.outside, 'daemon.pid'),
    ADF_DAEMON_TOKEN: spec.token,
    ADF_DAEMON_STARTED_BY: 'studio',
    ADF_TEST_SEAMS: '1',
    ADF_COMPUTE: 'fake',
    ADF_TEST_KEYCHAIN_FILE: spec.keychainFile,
    ...spec.extraEnv,
  }
  // The test keychain file stands in for the OS keychain; the fence
  // refuses the real keychain addon in the child (fence.cjs).
  delete childEnv.ADF_KEYCHAIN
  delete childEnv.ADF_SECRET_STORE
  return childEnv
}

/** Starts the daemon, also again after it exited; resolves once it answers /health. */
export async function startDaemon(spec: DaemonSpec): Promise<DaemonChild> {
  const { logFile } = spec
  const stdlibDir = writeStdlibManifest(spec.userDataDir)
  const logStart = existsSync(logFile) ? readFileSync(logFile, 'utf-8').length : 0
  const out = openSync(logFile, 'a')
  const child = spawn(ELECTRON, ['--require', FENCE_PATH, DAEMON_BUNDLE], { env: daemonEnv(spec), stdio: ['ignore', out, out], windowsHide: true, detached: process.platform !== 'win32', cwd: spec.outside })
  closeSync(out)
  const exited = trackChild(child)
  try {
    await waitHealthy(spec.url, child, exited, logFile)
    // The fake compute seam MUST be on: a real PodmanService stops every adf-* container on shutdown.
    await waitForLog(logFile, '[Compute] ADF_COMPUTE=fake', 5_000, logStart, exited)
    await waitForLog(logFile, '[SandboxStdlib] Standard library up to date', 30_000, logStart, exited)
  } catch (err) {
    await killTree(child, exited)
    throw err
  }
  const links = removeTreeWithoutLinks(stdlibDir)
  if (links.length) throw new Error(`studio-daemon harness: ${stdlibDir} contains links: ${links.join(', ')}`)
  return { child, exited }
}

/** Debugging aid: STUDIO_DAEMON_LOG_DIR=<dir> keeps a copy of each run's daemon log. */
export function keepLog(spec: DaemonSpec, name: string): void {
  const dir = process.env.STUDIO_DAEMON_LOG_DIR
  if (!dir) return
  try {
    mkdirSync(dir, { recursive: true })
    copyFileSync(spec.logFile, join(dir, `adf-daemon-${name}.log`))
  } catch { /* no log */ }
}

/**
 * The daemon records the usage (its TokenUsageService): its live view is GET
 * /runtime/usage. Then the lease registry's real state (lease-settle.ts):
 * Studio's client record names the daemon (`controlUrl`), nothing in flight.
 */
export async function daemonSettled(env: TestEnv, { url, token }: DaemonSpec, controlUrl: string): Promise<void> {
  await waitForUsageOnDisk(env, async () => {
    const res = await fetch(`${url}/runtime/usage`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) })
    if (!res.ok) throw new Error(`studio-daemon harness: GET /runtime/usage answered ${res.status}`)
    return ((await res.json()) as { usage: unknown }).usage
  }, 'daemon')
  await waitForLeasesSettled(env, controlUrl)
}
