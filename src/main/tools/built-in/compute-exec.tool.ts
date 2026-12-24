/**
 * compute_exec — Execute shell commands in the agent's compute environment.
 *
 * Supports multiple authorized execution targets through one tool:
 *   - 'isolated' — agent's dedicated container (requires compute.enabled)
 *   - 'shared'   — shared MCP container (adf-mcp)
 *   - safe aliases — user-approved Docker/Podman targets configured for this agent
 *   - 'host'     — host machine directly (requires compute.host_access)
 *
 * The target field is exposed only when the agent is authorized for more than
 * one environment. Omitting it always uses the configured default.
 */

import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { ApprovalSubject, Tool, ToolCallContext } from '../tool.interface'
import type { AdfWorkspace } from '../../adf/adf-workspace'
import type { ToolResult, ToolProviderFormat } from '../../../shared/types/tool.types'
import { PodmanService } from '../../services/podman.service'
import { describeNotReady, withIsolatedCompute } from './compute-capabilities'
export { describeNotReady } from './compute-capabilities'
import {
  availableTargets, externalTarget, machine, quotedShort, registeredNote, resolveTarget, type ComputeCapabilities, type ComputeTarget,
} from './compute-target'
import { hostExec, ensureHostWorkspace, hostWorkspacePath } from '../../services/host-exec.service'
import { ExternalExecutionService } from '../../services/external-execution.service'
import { clampTimerDelay } from '../../utils/timer-delay'

const MAX_OUTPUT_BYTES = 512 * 1024 // 512 KB per stream
const DEFAULT_TIMEOUT_MS = 30_000

const BASE_DESCRIPTION =
  'Execute a shell command in a compute environment. ' +
  'Supports pipes, chaining (&&, ||), redirection, and all standard shell syntax. ' +
  'Returns stdout, stderr, and exit code.'

export class ComputeExecTool implements Tool {
  readonly name = 'compute_exec'
  readonly category = 'system' as const
  readonly requireApproval = true
  private readonly readCapabilities: () => ComputeCapabilities
  private presented: { key: string; description: string; inputSchema: z.ZodObject<any> } | null = null

  /** `capabilities` may be a function: it is then read on every use, so config changes apply live.
   *  `agentTimeoutMs` reads the agent's limits.execution_timeout_ms — the only ceiling — at use. */
  constructor(
    private podmanService: PodmanService | null,
    capabilities: ComputeCapabilities | (() => ComputeCapabilities),
    private agentTimeoutMs: () => number | undefined = () => undefined,
    private externalExecutionService = new ExternalExecutionService(),
  ) {
    this.readCapabilities = typeof capabilities === 'function' ? capabilities : () => capabilities
  }

  private get capabilities(): ComputeCapabilities {
    return this.readCapabilities()
  }

  private get ceiling(): number {
    return this.agentTimeoutMs() ?? DEFAULT_TIMEOUT_MS
  }

  get description(): string {
    return this.present().description
  }

  get inputSchema(): z.ZodObject<any> {
    return this.present().inputSchema
  }

  /** Description and schema for the current targets, rebuilt only when they change. */
  private present(): { description: string; inputSchema: z.ZodObject<any> } {
    const capabilities = this.capabilities
    const targets = availableTargets(capabilities)
    const showDisplay = capabilities.hasIsolated && !!capabilities.browserDisplay
    const ceiling = this.ceiling
    const key = JSON.stringify([targets, capabilities.defaultTarget, showDisplay, capabilities.hostInfo, ceiling, capabilities.network])
    if (this.presented?.key === key) return this.presented

    const schemaTargets = (targets.length > 0 ? targets : ['shared']) as [string, ...string[]]
    const shape: Record<string, z.ZodTypeAny> = {
      command: z.string().min(1).describe('Shell command to execute. Supports pipes, chaining, and redirection.'),
      timeout_ms: z.number().int().positive().optional().describe(`Timeout in milliseconds (default ${Math.min(DEFAULT_TIMEOUT_MS, ceiling)}, max ${ceiling} — your limits.execution_timeout_ms).`),
    }
    if (targets.length > 1) {
      shape.target = z.enum(schemaTargets).optional().describe('Optional execution environment. Omit to use the default.')
    }
    const defaultNote = capabilities.defaultTarget ? ` Default target: ${capabilities.defaultTarget}.` : ''
    const targetNote = targets.length > 1
      ? ` Available targets: ${targets.join(', ')}.${defaultNote}`
      : targets.length === 1
        ? ` Commands run in ${targets[0]}.`
        : ''
    const displayNote = showDisplay
      ? ' Your isolated container has a visible display at DISPLAY=:99 that the user can watch and interact with — launch browsers with headless:false (and --no-sandbox) to show them something. You set its size with `xrandr --fb 1440x900`; the user\'s view scales to fit.'
      : ''
    const network = capabilities.network
    const networkNote = !network ? '' : network.mode === 'offline' ? ' This workspace is offline.'
      : ` HTTPS and secure WebSockets (wss) on port 443 are limited to ${network.domains.join(', ')}. Wildcards cover subdomains only. Direct connections and custom ports are blocked.`
    const registration = targets.some(t => capabilities.externalTargets?.[t])
      ? ' To register a working directory on an assigned endpoint, use sys_update_config to append ID#alias:/absolute/path to compute.allowed_targets. You then call it ENDPOINT--alias, with the name the endpoint has here. Get its base ID from sys_get_config. New endpoints require the owner.'
      : ''
    this.presented = {
      key,
      description: `${BASE_DESCRIPTION}${targetNote}${networkNote}${registration}${displayNote}${capabilities.hostInfo ? ` ${capabilities.hostInfo}` : ''}`,
      inputSchema: z.object(shape),
    }
    return this.presented
  }

  approvalSubject(): (input: unknown) => ApprovalSubject {
    const caps = structuredClone(this.capabilities)
    return (input) => {
      const requested = (input as { target?: unknown } | undefined)?.target
      let target: ComputeTarget
      try {
        target = resolveTarget(requested ? String(requested) : undefined, caps)
      } catch {
        return { description: `${requested ? quotedShort(String(requested)) : 'The compute target'} is not available, so this command cannot run.`, binding: 'unavailable' }
      }
      const external = externalTarget(target, caps)
      return { description: describeCommand(target, caps), binding: JSON.stringify([external ?? target, external ? undefined : folderOf(target, caps)]) }
    }
  }

  async execute(input: unknown, _workspace: AdfWorkspace, context?: ToolCallContext): Promise<ToolResult> {
    const { command, target: requestedTarget, timeout_ms } = input as {
      command: string
      target?: ComputeTarget
      timeout_ms?: number
    }

    const capabilities = this.capabilities
    let effectiveTarget: ComputeTarget
    try {
      effectiveTarget = resolveTarget(requestedTarget, capabilities)
    } catch (err) {
      return { content: err instanceof Error ? err.message : String(err), isError: true }
    }

    // Resolve effective timeout: per-call, bounded by the agent's limit
    const ceiling = this.ceiling
    // Every backend arms a timer with it (hostExec, execFile's timeout).
    const effectiveTimeout = clampTimerDelay(timeout_ms
      ? Math.min(timeout_ms, ceiling)
      : Math.min(DEFAULT_TIMEOUT_MS, ceiling))

    try {
      let result: { stdout: string; stderr: string; code: number; timedOut?: boolean }

      switch (effectiveTarget) {
        case 'isolated': {
          if (!this.podmanService || !capabilities.isolatedContainerName) {
            return { content: 'Isolated container not available.', isError: true }
          }
          const name = capabilities.isolatedContainerName
          const podman = this.podmanService
          result = await withIsolatedCompute(podman, capabilities, capabilities.browserDisplay !== false, async () => {
            await podman.ensureWorkspace(name, '/workspace')
            if (context?.signal?.aborted) throw new Error('Command interrupted before execution')
            return podman.execInContainer(name, '/workspace', command, effectiveTimeout)
          })
          if (result.code !== 0 && PodmanService.isDeadContainerError(result.stderr)) {
            // The container died under us; say what state it is in now
            // rather than handing back podman's stderr as a shell failure.
            const phase = await this.podmanService.containerPhase(name)
            return { content: describeNotReady(phase.phase, phase.detail) ?? `compute_exec error: ${result.stderr}`, isError: true }
          }
          break
        }
        case 'shared': {
          if (!this.podmanService) {
            return { content: 'Podman not available for shared container.', isError: true }
          }
          const cwd = `/workspace/${capabilities.agentId}`
          await this.podmanService.ensureWorkspace('adf-mcp', cwd).catch(() => {})
          result = await this.podmanService.execInContainer(
            'adf-mcp', cwd, command, effectiveTimeout
          )
          break
        }
        default: {
          const externalTarget = capabilities.externalTargets?.[effectiveTarget]
          if (!externalTarget) return { content: `Execution target '${effectiveTarget}' is not configured.`, isError: true }
          const start = Date.now()
          result = await this.externalExecutionService.execute(
            externalTarget,
            command,
            effectiveTimeout,
          )
          this.podmanService?.recordActivity?.(externalTarget.id, command, start, result, capabilities.agentId)
          break
        }
        case 'host': {
          const cwd = ensureHostWorkspace(capabilities.agentId)
          // The interrupt kills the shell's process tree; Off kills every shell of this agent (owner).
          result = await hostExec(cwd, command, effectiveTimeout, { owner: capabilities.agentId, signal: context?.signal })
          break
        }
      }

      const timedOut = result.timedOut === true
      return {
        content: JSON.stringify({
          target: effectiveTarget,
          ...(capabilities.externalTargets?.[effectiveTarget]
            ? {
                kind: capabilities.externalTargets[effectiveTarget].engine === 'ssh' ? capabilities.externalTargets[effectiveTarget].kind : 'external-container',
                engine: capabilities.externalTargets[effectiveTarget].engine,
                target_name: capabilities.externalTargets[effectiveTarget].name,
              }
            : {}),
          // A killed command has no exit status of its own.
          exit_code: timedOut ? null : result.code,
          ...(timedOut
            ? {
                timed_out: true,
                timeout_ms: effectiveTimeout,
                error: `Command timed out after ${effectiveTimeout} ms and ${capabilities.externalTargets?.[effectiveTarget] ? 'the connection was closed; the command may still be running there' : 'was killed'} (limit: limits.execution_timeout_ms = ${ceiling} ms). ` +
                  'Pass a larger timeout_ms, raise the limit with sys_update_config, or run it with _async: true.',
              }
            : {}),
          ...(context?.signal?.aborted ? { interrupted: true } : {}),
          stdout: truncate(result.stdout, MAX_OUTPUT_BYTES),
          stderr: truncate(result.stderr, MAX_OUTPUT_BYTES),
        }),
        isError: timedOut,
      }
    } catch (err) {
      return {
        content: `compute_exec error: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      }
    }
  }

  toProviderFormat(): ToolProviderFormat {
    return {
      name: this.name,
      description: this.description,
      input_schema: zodToJsonSchema(this.inputSchema) as Record<string, unknown>
    }
  }

}

/** Where commands start in a built-in target. */
function folderOf(target: ComputeTarget, caps: ComputeCapabilities): string {
  if (target === 'host') return hostWorkspacePath(caps.agentId)
  return target === 'isolated' ? '/workspace' : `/workspace/${caps.agentId}`
}

function describeCommand(target: ComputeTarget, caps: ComputeCapabilities): string {
  const place = `Run a command on ${target === 'host' ? 'the runtime host' : machine(target, caps)}.`
  const external = externalTarget(target, caps)
  if (!external) return `${place} Folder: ${folderOf(target, caps)}`
  const name = registeredNote(target, caps)
  return name ? `${place} Chosen by the agent: folder ${quotedShort(external.workdir)}${name}.` : `${place} Folder: ${quotedShort(external.workdir)}`
}

function truncate(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text
  const truncated = Buffer.from(text).subarray(0, maxBytes).toString('utf-8')
  return truncated + `\n[truncated: output exceeded ${maxBytes} bytes]`
}
