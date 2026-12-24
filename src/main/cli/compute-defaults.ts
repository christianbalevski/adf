/**
 * Where an agent's commands run when they name no target, before and after a
 * write of `adf compute`. Resolved as compute_exec resolves it, so a write
 * cannot move an agent's commands without its owner reading where to.
 */
import type { ComputeConfig } from '../../shared/types/adf-v02.types'
import type { ComputeAgent, ComputeAppSettings, ComputePolicy } from '../../shared/types/compute.types'
import { inheritsWorkspace, privateWorkspace } from '../../shared/utils/compute-policy'
import { resolveAgentComputeTargetSelection } from '../services/execution-target-settings'
import { resolveTarget } from '../tools/built-in/compute-target'

/** The runtime's side of the choice. */
export interface ComputeWorld {
  settings: Partial<Pick<ComputeAppSettings, 'executionTargets' | 'hostAccessEnabled'>>
  policy: ComputePolicy
}

export interface DefaultPlace { id: string; alias: string }

/** Null when a command without a target fails. Podman counts as available. */
export function defaultPlace(compute: ComputeConfig | undefined, { settings, policy }: ComputeWorld): DefaultPlace | null {
  const selection = resolveAgentComputeTargetSelection(settings, compute)
  try {
    const alias = resolveTarget(undefined, {
      ...selection, agentId: '', hasShared: true, hasIsolated: privateWorkspace(compute, policy),
      hasHost: !!compute?.host_access && settings.hostAccessEnabled === true,
    })
    return { alias, id: selection.externalTargets[alias]?.id ?? alias }
  } catch {
    return null
  }
}

export interface DefaultChange { name: string; from: DefaultPlace | null; to: DefaultPlace | null; pinned: boolean }

/** The agents whose default moves, starts or stops working, or stops following the runtime's. */
export function defaultChanges(
  agents: Array<{ name: string; before?: ComputeConfig; after?: ComputeConfig }>, before: ComputeWorld, after: ComputeWorld,
): DefaultChange[] {
  return agents.map(a => ({
    name: a.name, from: defaultPlace(a.before, before), to: defaultPlace(a.after, after),
    pinned: inheritsWorkspace(a.before) && !inheritsWorkspace(a.after),
  })).filter(c => c.pinned || c.from?.id !== c.to?.id)
}

/** One line for each kind of change. `name` prints a stored name safely. */
export function describeDefaultChanges(changes: DefaultChange[], name: (text: string) => string): string {
  const groups = new Map<string, string[]>()
  for (const { name: agent, from, to, pinned } of changes) {
    const move = from?.id === to?.id
      ? 'stays on ' + (to?.alias ?? 'no target')
      : 'from ' + (from?.alias ?? 'no target (they fail now)') + ' to ' + (to?.alias ?? 'no target (they would fail)')
    const text = move + (pinned ? ', and no longer follows the runtime’s default' : '')
    groups.set(text, [...groups.get(text) ?? [], name(agent)])
  }
  return 'This changes where commands run when they name no target:'
    + [...groups].map(([text, agents]) => '\n  ' + agents.join(', ') + ': ' + text).join('')
}

/** An older daemon does not send `compute`: without a sure saved default, count it as unsaved. */
export function agentCompute(agent: ComputeAgent): ComputeConfig {
  return agent.compute ?? {
    enabled: agent.targets.includes('isolated'), host_access: agent.host, allowed_targets: agent.targets,
    ...(agent.defaultTarget !== agent.targets[0] && { default_target: agent.defaultTarget }),
  }
}
