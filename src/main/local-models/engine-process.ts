/** Runs `llama-server` in router mode as a child process: start, stop, crash, log. */
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { backoffDelay } from '../utils/backoff'
import { inheritableEnv } from '../utils/child-env'
import { killTree, stopTree, trackChild } from '../utils/child-registry'
import { protectSecretFile } from '../utils/secret-file'
import { windowsTool } from '../utils/windows-tool'
import { LocalModelsError } from './contract'
import type { RunCommand } from './engine-install'

const LOG_LINES = 1000
/** macOS checks a new program on its first start. */
const START_TIMEOUT_MS = 90_000
const STOP_TIMEOUT_MS = 12_000
/** An engine that ran this long before it stopped starts the count again. */
const STEADY_MS = 5 * 60_000

export interface EngineLaunch {
  exe: string
  /** Port to use when it is free. */
  port: number
  maxLoaded: number
  presetPath: string
  modelsDir: string
  apiKey: string
  hfToken?: string
  /** MiB to keep free on the GPU by unloading other models; absent = no limit. */
  memoryMarginMib?: number
}

export interface EngineProcessDeps {
  spawn: (file: string, args: string[], options: SpawnOptions) => ChildProcess
  fetch: typeof fetch
  run: RunCommand
  platform: string
  pidFile: string
  /** The engine ended without being asked to. */
  onCrash: (message: string) => void
  now?: () => number
  startTimeoutMs?: number
}

/**
 * The environment for the engine: the daemon's, without the daemon's secrets
 * and without LLAMA_* and Hugging Face tokens from the owner's shell. Those are
 * settings of the engine and would apply to every model.
 */
export function engineEnv(base: NodeJS.ProcessEnv, own: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(inheritableEnv(base))) {
    if (!/^(LLAMA_.*|HF_TOKEN|MTMD_BACKEND_DEVICE)$/i.test(key)) env[key] = value
  }
  return { ...env, ...own }
}

export function engineArgs(launch: EngineLaunch, port: number): string[] {
  return [
    '--host', '127.0.0.1',
    '--port', String(port),
    '--models-max', String(launch.maxLoaded),
    '--models-preset', launch.presetPath,
    ...(launch.memoryMarginMib !== undefined ? ['--models-memory-margin', String(launch.memoryMarginMib)] : []),
    '--no-ui',
  ]
}

/** The engine's key, kept so that other apps on this machine can go on using it. */
export async function loadEngineKey(path: string): Promise<string> {
  const stored = (await readFile(path, 'utf-8').catch(() => '')).trim()
  if (/^[0-9a-f]{64}$/.test(stored)) return stored
  const key = randomBytes(32).toString('hex')
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, key, { mode: 0o600 })
  protectSecretFile(path)
  return key
}

/** Binds a loopback port for a moment; 0 asks for a free one. Null when it is in use. */
function tryPort(port: number): Promise<number | null> {
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(null))
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      const address = server.address()
      server.close(() => resolve(typeof address === 'object' && address ? address.port : null))
    })
  })
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Whether process `pid` runs the program at `exe`. */
async function runsProgram(pid: number, exe: string, platform: string, run: RunCommand): Promise<boolean> {
  if (platform === 'win32') {
    const { stdout } = await run(windowsTool('powershell'), ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).Path`], { timeoutMs: 15_000 })
    return stdout.trim().toLowerCase() === exe.toLowerCase()
  }
  const { stdout } = await run('ps', ['-ww', '-p', String(pid), '-o', 'args='], { timeoutMs: 5000 })
  const command = stdout.trim()
  return command === exe || command.startsWith(`${exe} `)
}

export class EngineProcess {
  private child: ChildProcess | null = null
  private exited: Promise<void> = Promise.resolve()
  private stopping = false
  private startedAt = 0
  private crashes = 0
  private retryAt = 0
  private secrets: string[] = []
  private log: string[] = []
  private partial = { stdout: '', stderr: '' }
  private readonly now: () => number

  origin: string | null = null
  portTaken = false

  constructor(private readonly deps: EngineProcessDeps) {
    this.now = deps.now ?? Date.now
  }

  get running(): boolean {
    return this.origin !== null
  }

  lines(): string[] {
    return [...this.log]
  }

  /** Throws while the engine waits after repeated crashes. */
  assertMayStart(lastError: string | undefined): void {
    const seconds = Math.ceil((this.retryAt - this.now()) / 1000)
    if (seconds > 0) {
      throw new LocalModelsError('engine_failed', `The engine stopped ${this.crashes} times in a row and starts again in ${seconds} s.${lastError ? ` ${lastError}` : ''}`)
    }
  }

  /** The owner started it by hand or changed something: try at once. */
  forgetCrashes(): void {
    this.crashes = 0
    this.retryAt = 0
  }

  async start(launch: EngineLaunch): Promise<string> {
    if (this.origin) return this.origin
    await this.stopLeftover()
    const wanted = await tryPort(launch.port)
    const port = wanted ?? await tryPort(0)
    if (port === null) throw new LocalModelsError('engine_failed', 'The engine found no free port on this machine.')
    this.portTaken = wanted === null
    this.secrets = [launch.apiKey, launch.hfToken].filter((s): s is string => !!s)
    this.log = []
    this.stopping = false

    const child = this.deps.spawn(launch.exe, engineArgs(launch, port), {
      cwd: dirname(launch.exe),
      env: engineEnv(process.env, {
        LLAMA_CACHE: launch.modelsDir,
        LLAMA_API_KEY: launch.apiKey,
        ...(launch.hfToken && { HF_TOKEN: launch.hfToken }),
      }),
      // Its own process group, so that a stop reaches the processes of the models too.
      detached: this.deps.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    trackChild(child)
    this.child = child
    child.stdout?.on('data', (chunk: Buffer) => this.addLog('stdout', chunk))
    child.stderr?.on('data', (chunk: Buffer) => this.addLog('stderr', chunk))
    const ended: { how: string | null } = { how: null }
    this.exited = new Promise((resolve) => {
      const end = (how: string): void => {
        if (ended.how !== null) return
        ended.how = how
        this.onEnd(child, how)
        // stop() resolves when the file is gone: a new daemon can start right after this one.
        void rm(this.deps.pidFile, { force: true }).catch(() => {}).then(resolve)
      }
      child.once('error', (err) => end(`did not start: ${err.message}`))
      child.once('exit', (code, signal) => end(signal ? `was stopped by ${signal}` : `ended with code ${code}`))
    })
    if (child.pid !== undefined) {
      await writeFile(this.deps.pidFile, JSON.stringify({ pid: child.pid, exe: launch.exe, owner: process.pid })).catch(() => {})
      if (ended.how !== null) await rm(this.deps.pidFile, { force: true }).catch(() => {})
    }

    const origin = `http://127.0.0.1:${port}`
    const deadline = this.now() + (this.deps.startTimeoutMs ?? START_TIMEOUT_MS)
    while (ended.how === null) {
      const healthy = await this.deps.fetch(`${origin}/health`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false)
      if (healthy && ended.how === null) {
        this.origin = origin
        this.startedAt = this.now()
        return origin
      }
      if (this.now() > deadline) {
        await this.stop()
        throw new LocalModelsError('engine_failed', `The engine did not answer in time. ${this.lastWords()}`.trim())
      }
      await new Promise((r) => setTimeout(r, 100))
    }
    this.countCrash()
    throw new LocalModelsError('engine_failed', `The engine ${ended.how}. ${this.lastWords()}`.trim())
  }

  private onEnd(child: ChildProcess, how: string): void {
    if (this.child !== child) return
    // What a killed router leaves behind on macOS and Linux.
    stopTree(child)
    this.child = null
    if (this.origin === null) return
    this.origin = null
    if (this.stopping) return
    if (this.now() - this.startedAt > STEADY_MS) this.crashes = 0
    this.countCrash()
    this.deps.onCrash(`The engine ${how}. ${this.lastWords()}`.trim())
  }

  /** The first restart is immediate, the next ones wait 2 s, 4 s, … up to a minute. */
  private countCrash(): void {
    this.crashes++
    this.retryAt = this.crashes < 2 ? 0 : this.now() + backoffDelay(this.crashes - 2, 2000, 60_000)
  }

  async stop(): Promise<void> {
    const child = this.child
    if (!child) return
    this.stopping = true
    if (this.deps.platform === 'win32') killTree(child)
    // The router ends its models itself and waits for them; the group gets SIGKILL when it does not end.
    else child.kill('SIGTERM')
    let timer: NodeJS.Timeout | undefined
    await Promise.race([this.exited, new Promise<void>((r) => { timer = setTimeout(r, STOP_TIMEOUT_MS) })])
    clearTimeout(timer)
    if (this.child === child) {
      killTree(child)
      await Promise.race([this.exited, new Promise<void>((r) => { timer = setTimeout(r, 5000) })])
      clearTimeout(timer)
    }
    this.origin = null
  }

  /** Ends the engine a killed daemon left running. */
  async stopLeftover(): Promise<void> {
    if (this.child) return
    try {
      const { pid, exe, owner } = JSON.parse(await readFile(this.deps.pidFile, 'utf-8')) as { pid: number; exe: string; owner: number }
      if (!Number.isInteger(pid) || pid <= 1 || typeof exe !== 'string') return
      // Another daemon that uses this folder at the same time keeps its engine.
      if (owner !== process.pid && isAlive(owner)) return
      if (isAlive(pid) && await runsProgram(pid, exe, this.deps.platform, this.deps.run)) {
        if (this.deps.platform === 'win32') {
          await this.deps.run(windowsTool('taskkill'), ['/pid', String(pid), '/T', '/F'], { timeoutMs: 15_000 })
        } else {
          signalGroup(pid, 'SIGTERM')
          for (let i = 0; i < 50 && isAlive(pid); i++) await new Promise((r) => setTimeout(r, 100))
          if (isAlive(pid)) signalGroup(pid, 'SIGKILL')
        }
      }
      await rm(this.deps.pidFile, { force: true })
    } catch { /* no engine left */ }
  }

  private addLog(stream: 'stdout' | 'stderr', chunk: Buffer): void {
    const lines = (this.partial[stream] + chunk.toString('utf-8')).split(/\r?\n/)
    this.partial[stream] = (lines.pop() ?? '').slice(-10_000)
    for (const line of lines) {
      if (line.trim() !== '') this.log.push(this.redact(line).trimEnd().slice(0, 2000))
    }
    if (this.log.length > LOG_LINES) this.log.splice(0, this.log.length - LOG_LINES)
  }

  private redact(line: string): string {
    return this.secrets.reduce((text, secret) => text.replaceAll(secret, '[key]'), line)
  }

  /** The end of the log, for an error. */
  private lastWords(): string {
    const last = this.log.slice(-3).map((line) => line.trim().slice(0, 300)).join(' | ')
    return last ? `Last log lines: ${last}` : ''
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  } catch {
    try { process.kill(pid, signal) } catch { /* gone */ }
  }
}

export function pidFilePath(folder: string): string {
  return join(folder, 'engine.pid.json')
}
