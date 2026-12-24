/**
 * Where an agent's commands run when they name no target, before and after a
 * write of `adf compute`. Resolved as compute_exec resolves it, so a write
 * cannot move an agent's commands without its owner reading where to.
 */
import type { ComputeConfig } from '../../shared/types/adf-v02.types'
import type { ComputeAgent, ComputeAppSettings, ComputePolicy } from '../../shared/types/compute.types'
import { commandTargets, inheritsWorkspace, privateWorkspace } from '../../shared/utils/compute-policy'
import { registeredEndpoint } from '../../shared/utils/compute-targets'
import { resolveAgentComputeTargetSelection } from '../services/execution-target-settings'
import { resolveTarget } from '../tools/built-in/compute-target'

/** The runtime's side of the choice. */
export interface ComputeWorld {
  settings: Partial<Pick<ComputeAppSettings, 'executionTargets' | 'hostAccessEnabled'>>
  policy: ComputePolicy
}

export interface DefaultPlace {
  id: string
  alias: string
  /** `host`, or an SSH target of kind local-server: the same computer and files, reached as the same or another user. */
  host: boolean
}

function isHost(id: string, { settings }: ComputeWorld): boolean {
  return id === 'host' || !!settings.executionTargets?.some(t => t.id === registeredEndpoint(id) && t.kind === 'local-server')
}

/** Null when a command without a target fails. Podman counts as available. */
export function defaultPlace(compute: ComputeConfig | undefined, world: ComputeWorld): DefaultPlace | null {
  const { settings, policy } = world
  const selection = resolveAgentComputeTargetSelection(settings, compute)
  try {
    const alias = resolveTarget(undefined, {
      ...selection, agentId: '', hasShared: true, hasIsolated: privateWorkspace(compute, policy),
      hasHost: !!compute?.host_access && settings.hostAccessEnabled === true,
    })
    const id = selection.externalTargets[alias]?.id ?? alias
    return { alias, id, host: isHost(id, world) }
  } catch {
    return null
  }
}

/**
 * The default for a new target list `ids` when its owner names none: the saved
 * one, else where commands run now, else the first target that is not on the
 * host. One on the host only if the agent already had it. Undefined if nothing else is left.
 */
export function standingDefault(before: ComputeConfig | undefined, saved: string | undefined, ids: string[], world: ComputeWorld): string | undefined {
  const had = commandTargets(before, world.policy)
  return [saved, defaultPlace(before, world)?.id].find(t => t && ids.includes(t) && (had.includes(t) || !isHost(t, world))) ?? ids.find(t => !isHost(t, world))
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

const placeName = (place: DefaultPlace) => place.alias + (place.host && place.id !== 'host' ? ' (the runtime’s own computer)' : '')

/** One line for each kind of change. `name` prints a stored name safely. */
export function describeDefaultChanges(changes: DefaultChange[], name: (text: string) => string): string {
  const groups = new Map<string, string[]>()
  for (const { name: agent, from, to, pinned } of changes) {
    const move = from?.id === to?.id
      ? 'stays on ' + (to ? placeName(to) : 'no target')
      : 'from ' + (from ? placeName(from) : 'no target (they fail now)') + ' to ' + (to ? placeName(to) : 'no target (they would fail)')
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
