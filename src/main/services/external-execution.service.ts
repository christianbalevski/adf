import { isExecutionTarget } from '../../shared/utils/compute-targets'
import { execFile } from 'node:child_process'
import { accessSync, constants as fsConstants } from 'node:fs'
import { rm } from 'node:fs/promises'
import { platform } from 'node:os'
import { posix } from 'node:path'
import { killedByTimeout } from '../utils/exec-timeout'
import { addSkipped, listForCopy, packTar, unpackTar, type CopyReport, type PackItem } from './copy-archive'
import { CopyError, EngineError, failureReason, hideDetails, OTHER_KIND, specialFilesLeftOut } from './copy-errors'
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
/** Exit code of the upload script when the destination is of the other kind. */
const OTHER_KIND_CODE = 79
/** Printed by the upload script after tar succeeded: a remote command that never ran can also exit with 0. */
const COPIED = 'adf-copied'

const shellQuote = (s: string): string => "'" + s.replaceAll("'", "'\\''") + "'"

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
   * directory are merged into it. Links and special files are left out and
   * reported. After a failure, part of the copy may stay on the target.
   */
  async copyTo(target: ExecutionTarget, hostPath: string, relPath: string, opts: CopyOptions = {}): Promise<CopyReport> {
    return withCopyDeadline(hostPath, opts, async (signal) => {
      validateTarget(target)
      const path = copyPath(relPath)
      const { directory, items, report } = await listForCopy(hostPath, posix.basename(path), { signal })
      if (!directory && path === '.') throw new CopyError('A file needs a destination file name.')
      const into = directory ? path : posix.dirname(path)
      if (target.engine === 'ssh') {
        const dir = shellQuote(`./${into}`)
        const destination = shellQuote(`./${path}`)
        const command = `LC_ALL=C; export LC_ALL; if [ -e ${destination} ] && [ ! ${directory ? '-d' : '-f'} ${destination} ]; then exit ${OTHER_KIND_CODE}; fi; `
          + `mkdir -p ${dir} && tar -xf - -C ${dir} && printf ${COPIED}`
        const said = new Tail(COPIED.length)
        const output = async (stdout: AsyncIterable<Buffer>): Promise<void> => { for await (const chunk of stdout) said.add(chunk) }
        const result = await runCopyProcess('ssh', sshArgs(target, command, true), signal, { input: packTar(items, signal), output })
        if (result.code === OTHER_KIND_CODE) throw otherKind()
        checkCopy('ssh', result, hostPath)
        if (said.toString() !== COPIED) throw new CopyError('The copy failed: the target did not confirm it.')
      } else {
        await this.copyToContainer(target, hostPath, path, directory, items, signal)
      }
      return report
    })
  }

  /**
   * Copies `relPath` below the target's working directory to `hostPath`, which
   * must not exist and does not exist after a failure. Links and special files
   * are left out and reported; hard links within the copy become files.
   */
  async copyFrom(target: ExecutionTarget, relPath: string, hostPath: string, opts: CopyOptions = {}): Promise<CopyReport> {
    return withCopyDeadline(hostPath, opts, async (signal) => {
      validateTarget(target)
      const path = copyPath(relPath)
      const parent = posix.dirname(path)
      const name = `./${posix.basename(path)}`
      let report: CopyReport | undefined
      const output = async (stdout: AsyncIterable<Buffer>): Promise<void> => {
        report = await unpackTar(stdout, hostPath, path !== '.', { signal })
      }
      const finish = (result: { code: number; stderr: string }, tarRan: boolean): CopyReport => {
        checkCopy(target.engine, result, hostPath)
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

  private async copyToContainer(target: Container, hostPath: string, path: string, directory: boolean, items: PackItem[], signal: AbortSignal): Promise<void> {
    const { bin, containerId } = await this.runningContainer(target, signal)
    const destination = posix.join(target.workdir, path)
    const dir = directory ? destination : posix.dirname(destination)
    const taken = await run(bin, [
      ...connectionArgs(target), 'exec', containerId, 'test', '-e', destination, '-a', '!', directory ? '-d' : '-f', destination,
    ], 0, signal)
    signal.throwIfAborted()
    if (taken.code === 0) throw otherKind()
    const made = await run(bin, [
      ...connectionArgs(target), 'exec', '-w', target.workdir, containerId, 'mkdir', '-p', '--', dir,
    ], 0, signal)
    signal.throwIfAborted()
    checkCopy(target.engine, made, hostPath)
    // An empty directory is done, and Podman refuses an archive without entries.
    if (items.length === 0) return
    const result = await runCopyProcess(bin, [...connectionArgs(target), 'cp', '-', `${containerId}:${dir}`], signal, { input: packTar(items, signal) })
    if (!needsTarInContainer(target, result)) return checkCopy(target.engine, result, hostPath)
    checkCopy(target.engine, await runCopyProcess(bin, [
      ...connectionArgs(target), 'exec', '-i', '-e', 'LC_ALL=C', containerId, 'tar', '-xf', '-', '-C', dir,
    ], signal, { input: packTar(items, signal) }), hostPath)
  }

  private async runningContainer(target: Container, signal: AbortSignal): Promise<{ bin: string; containerId: string }> {
    const bin = await this.findEngineBinary(target.engine)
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
      throw new Error(`${target.engine} returned invalid inspect data for "${target.containerRef}".`)
    }

    const containerId = String(raw?.Id ?? raw?.ID ?? '')
    if (!/^[a-f0-9]{12,64}$/.test(containerId)) throw new Error(`Container "${target.containerRef}" has no stable ID.`)
    if (target.expectedContainerId && !sameContainerId(target.expectedContainerId, containerId)) {
      throw new Error(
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

  private async findEngineBinary(engine: ContainerEngine): Promise<string> {
    const cached = this.binaryCache.get(engine)
    if (cached) return cached

    const which = await run(platform() === 'win32' ? 'where' : 'which', [engine], 5_000)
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

    throw new Error(`${engine === 'docker' ? 'Docker' : 'Podman'} CLI was not found.`)
  }
}

export function validateTarget(target: ExecutionTarget): void {
  if (typeof target?.workdir !== 'string' || !target.workdir.startsWith('/')) {
    throw new Error('Working directory must be an absolute Unix path.')
  }
  if (!isExecutionTarget(target)) throw new Error('Execution target is invalid. Check the profile, container name and working directory.')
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
async function withCopyDeadline<T>(hostPath: string, opts: CopyOptions, copy: (signal: AbortSignal) => Promise<T>): Promise<T> {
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
    if (err instanceof CopyError) throw err
    const message = err instanceof Error ? err.message : String(err)
    throw new CopyError(err instanceof EngineError ? `The copy failed: ${failureReason(err.engine, err.code, message, hostPath)}` : hideDetails(message, hostPath, true))
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

function checkCopy(engine: ExecutionTarget['engine'], result: { code: number; stderr: string }, hostPath: string): void {
  if (result.code !== 0) throw new CopyError(`The copy failed: ${failureReason(engine, result.code, result.stderr, hostPath)}`)
}

const otherKind = (): CopyError => new CopyError(`The copy failed: ${OTHER_KIND}.`)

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
