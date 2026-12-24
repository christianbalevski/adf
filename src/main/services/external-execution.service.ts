import { isExecutionTarget } from '../../shared/utils/compute-targets'
import { execFile } from 'node:child_process'
import { accessSync, constants as fsConstants } from 'node:fs'
import { platform } from 'node:os'
import { killedByTimeout } from '../utils/exec-timeout'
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

export function connectionArgs(target: Container): string[] {
  return target.kind === 'local-container' ? [] : [target.engine === 'docker' ? '--context' : '--connection', target.connection]
}

export function sshArgs(target: Extract<ExecutionTarget, { engine: 'ssh' }>, command: string): string[] {
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"
  return ['-T', '-n', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oClearAllForwardings=yes',
    '-oForwardAgent=no', '-oForwardX11=no', '-oConnectTimeout=10', '--', target.connection,
    'cd ' + quote(target.workdir) + ' && exec sh -c ' + quote(command)]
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

  private async inspect(
    bin: string,
    target: Container,
  ): Promise<{
    containerId: string
    containerName: string
    image: string
    running: boolean
  }> {
    const result = await run(bin, [...connectionArgs(target), 'container', 'inspect', target.containerRef], 10_000)
    if (result.code !== 0) {
      throw new Error(result.stderr || `${target.engine} could not inspect container "${target.containerRef}".`)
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

function sameContainerId(expected: string, actual: string): boolean {
  return actual.startsWith(expected)
}

function run(command: string, args: string[], timeout: number): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout, maxBuffer: 2 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      const errorCode = (error as (NodeJS.ErrnoException & { code?: number }) | null)?.code
      const code = typeof errorCode === 'number' ? errorCode : error ? 1 : 0
      const timedOut = killedByTimeout(error)
      resolve({ stdout: stdout?.trim() ?? '', stderr: stderr?.trim() || (error && typeof errorCode !== 'number' ? String(errorCode ?? 'Execution failed') : ''), code, timedOut })
    })
  })
}
