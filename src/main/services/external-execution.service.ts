import { isExecutionTarget } from '../../shared/utils/compute-targets'
import { execFile } from 'node:child_process'
import { accessSync, constants as fsConstants } from 'node:fs'
import { rm } from 'node:fs/promises'
import { platform } from 'node:os'
import { posix } from 'node:path'
import { killedByTimeout } from '../utils/exec-timeout'
import { findOnPathCommand } from '../utils/windows-tool'
import { addSkipped, listForCopy, packTar, unpackTar, type CopyReport } from './copy-archive'
import { CopyError, EngineError, failureReason, specialFilesLeftOut, type FailedStep } from './copy-errors'
import { COPIED, otherKindError, PREPARE_SCRIPT, prepareInput, shellQuote } from './copy-prepare'
import { runCopyProcess, Tail } from './copy-process'
import type {
  ContainerEngine,
  ExecutionTargetProbeResult,
  ExecutionTarget,
} from '../../shared/types/compute.types'

interface ExecResult {
  stdout: string
  stderr: string
  code: number
  /** True when the exec was killed by its own timeout (not a real failure). */
  timedOut?: boolean
}

const ENGINE_LOCATIONS: Record<ContainerEngine, Partial<Record<NodeJS.Platform, string[]>>> = {
  docker: {
    darwin: ['/usr/local/bin/docker', '/opt/homebrew/bin/docker'],
    linux: ['/usr/bin/docker', '/usr/local/bin/docker'],
    win32: ['C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe'],
  },
  podman: {
    darwin: ['/opt/homebrew/bin/podman', '/usr/local/bin/podman', '/opt/podman/bin/podman'],
    linux: ['/usr/bin/podman', '/usr/local/bin/podman'],
    win32: ['C:\\Program Files\\RedHat\\Podman\\podman.exe'],
  },
}

type Container = Exclude<ExecutionTarget, { engine: 'ssh' }>
type Ssh = Extract<ExecutionTarget, { engine: 'ssh' }>

export interface CopyOptions { signal?: AbortSignal; timeoutMs?: number }
const COPY_TIMEOUT_MS = 120_000

export function connectionArgs(target: Container): string[] {
  return target.kind === 'local-container' ? [] : [target.engine === 'docker' ? '--context' : '--connection', target.connection]
}

/** `stdin` leaves the child's stdin connected to the remote command. */
export function sshArgs(target: Ssh, command: string, stdin = false): string[] {
  return ['-T', ...(stdin ? [] : ['-n']), '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oClearAllForwardings=yes',
    '-oForwardAgent=no', '-oForwardX11=no', '-oConnectTimeout=10', '--', target.connection,
    'cd ' + shellQuote(target.workdir) + ' && exec sh -c ' + shellQuote(command)]
}

/** Execute only on owner-configured endpoints. Never provision or start them. */
export class ExternalExecutionService {
  private readonly binaryCache = new Map<ContainerEngine, string>()

  async probe(target: ExecutionTarget): Promise<ExecutionTargetProbeResult> {
    try {
      validateTarget(target)
      if (target.engine === 'ssh') {
        const result = await run('ssh', sshArgs(target, 'printf adf-ready'), 15_000)
        if (result.code || result.stdout !== 'adf-ready') throw new Error(result.stderr || 'Check the SSH profile, known host key and working directory.')
        return { success: true, engine: 'ssh', running: true }
      }
      const bin = await this.findEngineBinary(target.engine)
      const versionResult = await run(bin, [...connectionArgs(target), 'version', '--format', '{{.Client.Version}}'], 10_000)
      const inspect = await this.inspect(bin, target)

      if (!inspect.running) {
        return {
          success: false,
          error: `Container "${target.containerRef}" is not running. ADF will not start external containers.`,
          engine: target.engine,
          engineVersion: versionResult.stdout,
          ...inspect,
        }
      }

      const ready = await run(bin, [
        ...connectionArgs(target), 'exec', '-w', target.workdir, inspect.containerId,
        'sh', '-lc', 'printf adf-ready',
      ], 10_000)
      if (ready.code !== 0 || ready.stdout !== 'adf-ready') {
        throw new Error(ready.stderr || `Container must provide sh and a usable ${target.workdir} working directory.`)
      }

      return {
        success: true,
        engine: target.engine,
        engineVersion: versionResult.stdout,
        ...inspect,
      }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err), engine: target?.engine }
    }
  }

  async execute(
    target: ExecutionTarget,
    command: string,
    timeoutMs: number,
  ): Promise<ExecResult> {
    validateTarget(target)
    if (target.engine === 'ssh') return run('ssh', sshArgs(target, command), timeoutMs)
    const bin = await this.findEngineBinary(target.engine)
    const inspect = await this.inspect(bin, target)
    if (!inspect.running) {
      throw new Error(`External container "${target.containerRef}" is not running. Start it outside ADF and retry.`)
    }

    return run(bin, [
      ...connectionArgs(target), 'exec', '-w', target.workdir, inspect.containerId,
      'sh', '-lc', command,
    ], timeoutMs)
  }

  /**
   * Copies a file or a directory from this computer to `relPath` below the
   * target's working directory. A file lands exactly there; the contents of a
   * directory are merged into it. A file never replaces a directory there, nor
   * the other way round. Links and special files are left out and reported.
   * After a failure, part of the copy may stay on the target.
   */
  async copyTo(target: ExecutionTarget, hostPath: string, relPath: string, opts: CopyOptions = {}): Promise<CopyReport> {
    return withCopyDeadline(opts, async (signal) => {
      validateTarget(target)
      const path = copyPath(relPath)
      const { directory, files, folders, report } = await listForCopy(hostPath, posix.basename(path), { signal })
      if (!directory && path === '.') throw new CopyError('A file needs a destination file name.')
      const into = directory ? path : posix.dirname(path)
      const prepare = (): AsyncGenerator<Buffer> => prepareInput(into, folders, files.map((file) => file.name))
      if (target.engine === 'ssh') {
        const input = async function* (): AsyncGenerator<Buffer> {
          yield* prepare()
          yield* packTar(files, signal)
        }
        const command = `${PREPARE_SCRIPT}; tar -xf - && printf ${COPIED}`
        await runConfirmed('ssh', 'ssh', sshArgs(target, command, true), input(), signal)
        return report
      }
      const { bin, containerId } = await this.runningContainer(target, signal)
      const connection = connectionArgs(target)
      await runConfirmed(target.engine, bin, [
        ...connection, 'exec', '-i', '-w', target.workdir, containerId, 'sh', '-c', `${PREPARE_SCRIPT}; printf ${COPIED}`,
      ], prepare(), signal)
      // Podman refuses an archive without entries.
      if (files.length === 0) return report
      const dir = posix.join(target.workdir, into)
      let result = await runCopyProcess(bin, [...connection, 'cp', '-', `${containerId}:${dir}`], signal, { input: packTar(files, signal) })
      if (needsTarInContainer(target, result)) {
        result = await runCopyProcess(bin, [
          ...connection, 'exec', '-i', '-e', 'LC_ALL=C', containerId, 'tar', '-xf', '-', '-C', dir,
        ], signal, { input: packTar(files, signal) })
      }
      checkCopy(target.engine, result)
      return report
    })
  }

  /**
   * Copies `relPath` below the target's working directory to `hostPath`, which
   * must not exist and does not exist after a failure. Links and special files
   * are left out and reported; hard links within the copy become files.
   */
  async copyFrom(target: ExecutionTarget, relPath: string, hostPath: string, opts: CopyOptions = {}): Promise<CopyReport> {
    return withCopyDeadline(opts, async (signal) => {
      validateTarget(target)
      const path = copyPath(relPath)
      const parent = posix.dirname(path)
      const name = `./${posix.basename(path)}`
      let report: CopyReport | undefined
      const output = async (stdout: AsyncIterable<Buffer>): Promise<void> => {
        report = await unpackTar(stdout, hostPath, path !== '.', { signal })
      }
      const finish = (result: { code: number; stderr: string }, tarRan: boolean): CopyReport => {
        checkCopy(target.engine, result, { download: true, started: report !== undefined })
        if (!report) throw new CopyError('The target sent no archive.')
        for (const left of tarRan ? specialFilesLeftOut(result.stderr) : []) {
          const parts = left.split('/').filter((part) => part !== '' && part !== '.')
          addSkipped(report, parts.slice(path === '.' ? 0 : 1).join('/'))
        }
        return report
      }
      try {
        if (target.engine === 'ssh') {
          // macOS tar would otherwise add a `._` file for every extended attribute,
          // and specialFilesLeftOut reads English warnings.
          const command = `COPYFILE_DISABLE=1 LC_ALL=C; export COPYFILE_DISABLE LC_ALL; exec tar -cf - -C ${shellQuote(`./${parent}`)} ${shellQuote(name)}`
          return finish(await runCopyProcess('ssh', sshArgs(target, command), signal, { output }), true)
        }
        const { bin, containerId } = await this.runningContainer(target, signal)
        // `/.` asks for the contents; posix.join would drop it.
        const source = path === '.' ? `${target.workdir.replace(/\/+$/, '')}/.` : posix.join(target.workdir, path)
        const result = await runCopyProcess(bin, [...connectionArgs(target), 'cp', `${containerId}:${source}`, '-'], signal, { output })
        if (!needsTarInContainer(target, result)) return finish(result, false)
        return finish(await runCopyProcess(bin, [
          ...connectionArgs(target), 'exec', '-e', 'LC_ALL=C', containerId, 'tar', '-cf', '-', '-C', posix.join(target.workdir, parent), name,
        ], signal, { output }), true)
      } catch (err) {
        if (report) await rm(hostPath, { recursive: true, force: true, maxRetries: 5 })
        throw err
      }
    })
  }

  private async runningContainer(target: Container, signal: AbortSignal): Promise<{ bin: string; containerId: string }> {
    const bin = await this.findEngineBinary(target.engine, signal)
    signal.throwIfAborted()
    const { running, containerId } = await this.inspect(bin, target, signal)
    signal.throwIfAborted()
    if (!running) throw new CopyError(`External container "${target.containerRef}" is not running. Start it outside ADF and retry.`)
    return { bin, containerId }
  }

  private async inspect(
    bin: string,
    target: Container,
    signal?: AbortSignal,
  ): Promise<{
    containerId: string
    containerName: string
    image: string
    running: boolean
  }> {
    const result = await run(bin, [...connectionArgs(target), 'container', 'inspect', target.containerRef], 10_000, signal)
    if (result.code !== 0) {
      throw new EngineError(result.stderr || `${target.engine} could not inspect container "${target.containerRef}".`, target.engine, result.code)
    }

    let raw: any
    try {
      const parsed = JSON.parse(result.stdout)
      raw = Array.isArray(parsed) ? parsed[0] : parsed
    } catch {
      throw new CopyError(`${target.engine} returned invalid inspect data for "${target.containerRef}".`)
    }

    const containerId = String(raw?.Id ?? raw?.ID ?? '')
    if (!/^[a-f0-9]{12,64}$/.test(containerId)) throw new CopyError(`Container "${target.containerRef}" has no stable ID.`)
    if (target.expectedContainerId && !sameContainerId(target.expectedContainerId, containerId)) {
      throw new CopyError(
        `Container reference "${target.containerRef}" now resolves to a different container. ` +
        'Update or re-test the execution target before using it.',
      )
    }

    return {
      containerId,
      containerName: String(raw?.Name ?? raw?.Config?.Hostname ?? target.containerRef).replace(/^\//, ''),
      image: String(raw?.Config?.Image ?? raw?.ImageName ?? raw?.Image ?? ''),
      running: raw?.State?.Running === true || raw?.State?.Status === 'running',
    }
  }

  private async findEngineBinary(engine: ContainerEngine, signal?: AbortSignal): Promise<string> {
    const cached = this.binaryCache.get(engine)
    if (cached) return cached

    const which = await run(...findOnPathCommand(engine, platform()), 5_000, signal)
    const discovered = which.code === 0 ? which.stdout.split(/\r?\n/)[0]?.trim() : ''
    if (discovered) {
      this.binaryCache.set(engine, discovered)
      return discovered
    }

    for (const candidate of ENGINE_LOCATIONS[engine][platform()] ?? []) {
      try {
        accessSync(candidate, fsConstants.X_OK)
        this.binaryCache.set(engine, candidate)
        return candidate
      } catch { /* try the next known location */ }
    }

    throw new CopyError(`${engine === 'docker' ? 'Docker' : 'Podman'} CLI was not found.`)
  }
}

export function validateTarget(target: ExecutionTarget): void {
  if (typeof target?.workdir !== 'string' || !target.workdir.startsWith('/')) {
    throw new CopyError('Working directory must be an absolute Unix path.')
  }
  if (!isExecutionTarget(target)) throw new CopyError('Execution target is invalid. Check the profile, container name and working directory.')
}

/**
 * The caller normalises paths; this repeats the check at the boundary that
 * builds commands from them. No backslash on any system: GNU tar reads `\t` in
 * a file argument as a tab and would send another file.
 */
function copyPath(relPath: string): string {
  if (!relPath || /[\0\\]/.test(relPath) || relPath.startsWith('/') || relPath.split('/').includes('..')) {
    throw new CopyError('Copy paths must be relative to the working directory of the target and stay inside it.')
  }
  return posix.join(relPath, '.')
}

/** Gives a copy one deadline over all its steps, and errors that are safe to show an agent. */
async function withCopyDeadline<T>(opts: CopyOptions, copy: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const { signal, timeoutMs = COPY_TIMEOUT_MS } = opts
  const stop = new AbortController()
  const onAbort = (): void => stop.abort(new CopyError('The copy was cancelled.'))
  if (signal?.aborted) onAbort()
  signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => stop.abort(new CopyError(`The copy timed out after ${timeoutMs / 1000} s.`)), timeoutMs)
  try {
    stop.signal.throwIfAborted()
    return await copy(stop.signal)
  } catch (err) {
    // A child that was stopped fails in its own way; the reason is the abort.
    stop.signal.throwIfAborted()
    if (err instanceof CopyError) throw err
    if (err instanceof EngineError) throw new CopyError(`The copy failed: ${failureReason(err.engine, err.code, err.message)}`)
    throw new CopyError('The copy failed unexpectedly.')
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

function checkCopy(engine: ExecutionTarget['engine'], result: { code: number; stderr: string }, step?: FailedStep): void {
  if (result.code !== 0) throw new CopyError(`The copy failed: ${failureReason(engine, result.code, result.stderr, step)}`)
}

/** Runs a script with PREPARE_SCRIPT, which must end by printing COPIED. */
async function runConfirmed(
  engine: ExecutionTarget['engine'], command: string, args: string[], input: AsyncIterable<Buffer>, signal: AbortSignal,
): Promise<void> {
  const said = new Tail(COPIED.length)
  const output = async (stdout: AsyncIterable<Buffer>): Promise<void> => { for await (const chunk of stdout) said.add(chunk) }
  const result = await runCopyProcess(command, args, signal, { input, output })
  const refusal = otherKindError(result)
  if (refusal) throw refusal
  checkCopy(engine, result)
  if (said.toString() !== COPIED) throw new CopyError('The copy failed: the target did not confirm it.')
}

/**
 * Podman 5 opens `-` as /dev/stdin or /dev/stdout, which Windows does
 * not have, and gives up before it copies anything. The container's own tar
 * then does the same job.
 */
function needsTarInContainer(target: Container, result: { code: number; stderr: string }): boolean {
  return target.engine === 'podman' && result.code !== 0
    && /[\\/]dev[\\/]+std(in|out)"? could not be found on the host/.test(result.stderr)
}

function sameContainerId(expected: string, actual: string): boolean {
  return actual.startsWith(expected)
}

function run(command: string, args: string[], timeout: number, signal?: AbortSignal): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout, maxBuffer: 2 * 1024 * 1024, windowsHide: true, signal }, (error, stdout, stderr) => {
      const errorCode = (error as (NodeJS.ErrnoException & { code?: number }) | null)?.code
      const code = typeof errorCode === 'number' ? errorCode : error ? 1 : 0
      const timedOut = killedByTimeout(error)
      resolve({ stdout: stdout?.trim() ?? '', stderr: stderr?.trim() || (error && typeof errorCode !== 'number' ? String(errorCode ?? 'Execution failed') : ''), code, timedOut })
    })
  })
}
