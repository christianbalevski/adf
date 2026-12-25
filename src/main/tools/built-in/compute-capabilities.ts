import type { NetworkRule } from '../../../shared/utils/agent-network'
import { shouldIsolate } from '../../services/container-routing'
/**
 * Live compute capabilities for compute_exec and fs_transfer.
 *
 * The capabilities follow the agent's current config, not its start-time
 * snapshot: an agent that turns on compute (or changes its targets) with
 * sys_update_config gets the new targets on its next call, without a restart.
 */

import type { ContainerPhase } from '../../../shared/types/compute.types'
import type { AgentConfig } from '../../../shared/types/adf-v02.types'
import { isolatedContainerName, type PodmanService } from '../../services/podman.service'
import { resolveAgentComputeTargetSelection } from '../../services/execution-target-settings'
import { deriveLoopConfig, MAIN_LOOP } from '../../adf/derive-loop-config'
import { dedupeToolDeclarations } from '../../../shared/utils/tool-declarations'
import type { ComputeCapabilities } from './compute-target'

export interface ComputeCapabilityInputs {
  podmanService: PodmanService | null | undefined
  /** The runtime's `compute` settings (execution targets, host access). */
  computeSettings: unknown
  runtimeHostAllowed: boolean
  /** The agent's network limit: only its own workspace is left then. */
  network?: NetworkRule
  /** Host OS/shell note; only called when host access is allowed. */
  describeHost?: () => string
}

export function buildComputeCapabilities(config: AgentConfig, inputs: ComputeCapabilityInputs): ComputeCapabilities {
  const { network } = inputs
  const isolated = shouldIsolate(config, network)
  const hostAllowed = !network && !!config.compute?.host_access && inputs.runtimeHostAllowed
  return {
    hasIsolated: !!(isolated && inputs.podmanService),
    hasShared: !network && !!inputs.podmanService,
    hasHost: hostAllowed,
    ...(network ? { network, allowedTargets: ['isolated'], defaultTarget: 'isolated', externalTargets: {} }
      : resolveAgentComputeTargetSelection(inputs.computeSettings, config.compute)),
    legacyTarget: !network && !config.compute?.allowed_targets && !!config.compute?.target,
    computeExec: computeExecDeclaration(config),
    isolatedContainerName: isolated ? isolatedContainerName(config.name, config.id) : undefined,
    agentName: config.name,
    pipPackages: config.compute?.packages?.pip,
    browserDisplay: config.compute?.browser !== false,
    agentId: config.id,
    hostInfo: hostAllowed ? inputs.describeHost?.() : undefined,
  }
}

/** Read as the executor and the call handler read it. An undeclared tool is disabled. */
function computeExecDeclaration(config: AgentConfig): ComputeCapabilities['computeExec'] {
  const declared = dedupeToolDeclarations(config.tools ?? []).deduped.find(t => t.name === 'compute_exec')
  return { enabled: !!declared?.enabled, restricted: !!declared?.restricted }
}

/** A side loop shares the agent's targets but has its own tool list. */
function forSideLoop(caps: ComputeCapabilities, config: AgentConfig, name: string): ComputeCapabilities {
  const loop = config.loops?.find(l => l.name === name)
  return { ...caps, computeExec: loop ? computeExecDeclaration(deriveLoopConfig(config, loop)) : { enabled: false, restricted: false } }
}

/**
 * A capabilities source that re-reads the agent config on every use.
 * `loopName` is the loop that makes the call; unset or `main` for the agent's own.
 */
export function liveComputeCapabilities(
  initial: ComputeCapabilities,
  getConfig: () => AgentConfig,
  getInputs: () => ComputeCapabilityInputs,
  agentFilePath?: string,
): (loopName?: string) => ComputeCapabilities {
  let last = initial
  let hostInfo = initial.hostInfo
  return (loopName) => {
    const sideLoop = loopName && loopName !== MAIN_LOOP ? loopName : undefined
    let config: AgentConfig
    try {
      config = getConfig()
    } catch {
      // workspace closed mid-call: keep the last known state
      return sideLoop ? { ...last, computeExec: undefined } : last
    }
    const inputs = getInputs()
    // describeHost probes the shell once; the host does not change mid-run.
    const next = buildComputeCapabilities(config, {
      ...inputs,
      describeHost: () => (hostInfo ??= inputs.describeHost?.()) ?? '',
    })
    next.agentFilePath = agentFilePath
    last = next
    return sideLoop ? forSideLoop(next, config, sideLoop) : next
  }
}

/** Run after target approval. Reading capabilities alone never starts compute. */
export function withIsolatedCompute<T>(
  podman: PodmanService, caps: ComputeCapabilities, display: boolean, work: () => Promise<T>, describe = describeNotReady,
): Promise<T> {
  const { isolatedContainerName: name, agentName, agentId, pipPackages = [], agentFilePath } = caps
  if (!name || !agentName) throw new Error('Isolated container not available.')
  return podman.useIsolated(name, async () => {
    const { phase, detail } = await podman.containerPhase(name)
    if (phase === 'failed' || phase === 'starting' || phase === 'provisioning') {
      throw new Error(describe(phase, detail) ?? detail)
    }
    if (phase !== 'ready' || !podman.isPrepared(name, agentId, pipPackages, display)) {
      try {
        await podman.ensureIsolatedRunning(agentName, agentId, pipPackages, agentFilePath, display)
      } catch (err) {
        const after = await podman.containerPhase(name)
        if (after.phase === 'failed') throw new Error(describe(after.phase, after.detail) ?? after.detail)
        throw err
      }
    }
    return work()
  })
}

/** What the agent's owner reads instead of describeNotReady. */
export function describeNotReadyToOwner(phase: ContainerPhase, detail?: string): string | null {
  const why = detail ? ` (${detail})` : ''
  switch (phase) {
    case 'ready':
      return null
    case 'provisioning':
    case 'starting':
      return `The agent's private workspace is still being set up${why}. Wait about a minute and retry.`
    default:
      return `The agent's private workspace is not ready: ${phase}${why}. See adf compute list, and rebuild it with adf compute rebuild NAME.`
  }
}

/** Agent-facing wording for a container that cannot run a command right now. */
export function describeNotReady(phase: ContainerPhase, detail?: string): string | null {
  switch (phase) {
    case 'ready':
      return null
    case 'provisioning':
      return `Your isolated container is still being set up${detail ? ` (${detail.toLowerCase()})` : ''}. Wait about a minute and retry.`
    case 'starting':
      return 'Your isolated container is starting. Retry in a few seconds.'
    case 'failed':
      return `Your isolated container could not be set up: ${detail ?? 'unknown error'}. Your principal can rebuild it in ADF Studio → Settings → Compute; ask them, then retry.`
    case 'stopped':
      return `Your isolated container is stopped${detail ? ` (${detail})` : ''}. Retry the command or ask your principal to start it from ADF Studio → Settings → Compute.`
    case 'absent':
      return `Your isolated container does not exist${detail ? ` (${detail})` : ''}. Retry the command; ask your principal to check ADF Studio → Settings → Compute if this persists.`
  }
}
