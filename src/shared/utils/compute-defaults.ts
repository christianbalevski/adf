/**
 * Where an agent's commands run when they name no target, before and after a
 * change of its compute settings. Resolved as compute_exec resolves it, so a
 * change cannot move an agent's commands without its owner reading where to.
 */
import type { ComputeConfig } from '../types/adf-v02.types'
import type { ComputeAgent, ComputeAppSettings, ComputeInventory, ComputePolicy, ExecutionTarget } from '../types/compute.types'
import { effectiveNetwork, networkGain, someSites, type NetworkEdit } from './agent-network'
import { commandTargets, inheritsWorkspace, POLICY_DEFAULTS, privateWorkspace } from './compute-policy'
import { availableTargets, resolveTarget } from './compute-target'
import { registeredEndpoint, resolveExecutionTargetAliases } from './compute-targets'
import { resolveAgentComputeTargetSelection } from './execution-target-settings'

/** The runtime's side of the choice. */
export interface ComputeWorld {
  settings: Partial<Pick<ComputeAppSettings, 'executionTargets' | 'hostAccessEnabled'>>
  policy: ComputePolicy
}

export interface DefaultPlace {
  id: string
  alias: string
  /** What the owner called it. Undefined for a built-in target. */
  name?: string
  /** `host`, or an SSH target of kind local-server: the same computer and files, reached as the same or another user. */
  host: boolean
}

function isHost(id: string, { settings }: ComputeWorld): boolean {
  return id === 'host' || !!settings.executionTargets?.some(t => t.id === registeredEndpoint(id) && t.kind === 'local-server')
}

/** What an agent can use, as its tools resolve it. Podman counts as available. */
function reach(compute: ComputeConfig | undefined, world: ComputeWorld) {
  const { settings, policy } = world
  const selection = resolveAgentComputeTargetSelection(settings, compute)
  const place = (alias: string): DefaultPlace => {
    const target: ExecutionTarget | undefined = selection.externalTargets[alias]
    const id = target?.id ?? alias
    return { alias, id, ...(target && { name: target.name }), host: isHost(id, world) }
  }
  return { place, caps: {
    ...selection, agentId: '', hasShared: true, hasIsolated: privateWorkspace(compute, policy),
    hasHost: !!compute?.host_access && settings.hostAccessEnabled === true,
  } }
}

/** Null when a command without a target fails. */
export function defaultPlace(compute: ComputeConfig | undefined, world: ComputeWorld): DefaultPlace | null {
  const { place, caps } = reach(compute, world)
  try {
    return place(resolveTarget(undefined, caps))
  } catch {
    return null
  }
}

function usablePlaces(compute: ComputeConfig | undefined, world: ComputeWorld): DefaultPlace[] {
  const { place, caps } = reach(compute, world)
  return availableTargets(caps).map(place)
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

export interface DefaultChange {
  name: string; from: DefaultPlace | null; to: DefaultPlace | null
  /** The agent stops following the runtime's default. */
  pinned: boolean
  /** With `pinned`: what it can use now and could not before, besides `to`. */
  gains: DefaultPlace[]
}

/** The agents whose default moves, starts or stops working, or stops following the runtime's. */
export function defaultChanges(
  agents: Array<{ name: string; before?: ComputeConfig; after?: ComputeConfig }>, before: ComputeWorld, after: ComputeWorld,
): DefaultChange[] {
  return agents.map(a => {
    const from = defaultPlace(a.before, before)
    const to = defaultPlace(a.after, after)
    const pinned = inheritsWorkspace(a.before) && !inheritsWorkspace(a.after)
    const had = pinned ? usablePlaces(a.before, before).map(p => p.id) : []
    const gains = pinned ? usablePlaces(a.after, after).filter(p => p.id !== to?.id && !had.includes(p.id)) : []
    return { name: a.name, from, to, pinned, gains }
  }).filter(c => c.pinned || movesDefault(c))
}

/** Whether commands that name no target run somewhere else after the change. */
export const movesDefault = ({ from, to }: DefaultChange): boolean => from?.id !== to?.id

/** An older daemon does not send `compute`: without a sure saved default, count it as unsaved. */
export function agentCompute(agent: ComputeAgent): ComputeConfig {
  return agent.compute ?? {
    enabled: agent.targets.includes('isolated'), host_access: agent.host, allowed_targets: agent.targets,
    ...(agent.defaultTarget !== agent.targets[0] && { default_target: agent.defaultTarget }),
  }
}

/** The runtime's settings that decide where agents' commands run. A stored policy is merged with the change. */
export type PlaceSettings = Partial<Pick<ComputeAppSettings, 'executionTargets' | 'hostAccessEnabled' | 'networkEdit'>> & { policy?: Partial<ComputePolicy> }

/** What a change of the runtime's settings does to its agents. `unchecked` is about agents that could not be read. */
export function settingsChanges(stored: PlaceSettings, patch: PlaceSettings, found: ComputeInventory): { changes: DefaultChange[]; unchecked?: string } {
  if (!patch.networkEdit && !patch.executionTargets && !patch.policy && patch.hostAccessEnabled === undefined) return { changes: [] }
  const world = (s: PlaceSettings): ComputeWorld => ({ settings: s, policy: { ...POLICY_DEFAULTS, ...s.policy } })
  const before = world(stored)
  const after = world({ ...stored, ...patch, policy: { ...stored.policy, ...patch.policy } })
  const removes = stored.executionTargets?.some(t => !after.settings.executionTargets?.some(n => n.id === t.id))
  const affects = removes || before.policy.workspace !== after.policy.workspace || !!stored.hostAccessEnabled !== !!after.settings.hostAccessEnabled
  // Compare both saved defaults as they would run after restart. activeNetwork
  // can still reflect an earlier edit.
  const isolated: DefaultPlace = { id: 'isolated', alias: 'isolated', host: false }
  const changes = (found.agents ?? []).map(agent => {
    const compute = agentCompute(agent)
    const edit = patch.networkEdit?.agentId === agent.id ? patch.networkEdit.rule : undefined
    const from = effectiveNetwork(agent.savedNetwork, agent.templateNetwork) ? isolated : defaultPlace(compute, before)
    const to = effectiveNetwork(edit ?? agent.savedNetwork, agent.templateNetwork) ? isolated : defaultPlace(compute, after)
    return { name: agent.name, from, to, pinned: false, gains: [] }
  }).filter(movesDefault)
  return { changes, ...(affects && uncheckedAgents(found) && { unchecked: uncheckedAgents(found) }) }
}

/** An agent's network limit before and after an edit, as it will be after a restart. `gain` is what the owner has to confirm, or ''.
 * `note` is what a new limit leaves as it is, or ''. */
export function networkChange(agent: ComputeAgent, edit: NetworkEdit, stored: PlaceSettings, shown: (name: string) => string) {
  const before = effectiveNetwork(agent.savedNetwork, agent.templateNetwork)
  const after = effectiveNetwork(edit, agent.templateNetwork)
  const gain = networkGain(shown(agent.name), before, after, !!stored.hostAccessEnabled && !!agentCompute(agent).host_access)
  const note = !after || !agent.ownModelSetup ? '' : agent.ownAddresses
    ? 'This agent has its own provider settings; they keep working. It can send model requests to ' + someSites(agent.ownAddresses) + '.'
    : 'This agent has its own provider key or parameters; they keep working. Check them under Providers.'
  return { after, note, gain: gain && 'After the runtime restarts, ' + gain, lifted: !!before && !after }
}

/** The agents that are missing from an inventory. A daemon that does not count them leaves their number open. */
export function uncheckedAgents({ uncheckedAgents: n }: Pick<ComputeInventory, 'uncheckedAgents'>): string {
  if (n === 0) return ''
  return n === undefined ? 'Password-protected agents could not be checked. They may be affected too.'
    : n + (n === 1 ? ' agent' : ' agents') + ' could not be checked (password-protected or unreadable) and may be affected too.'
}

/** The change puts this agent's default on the host. */
export const movesToHost = (c: DefaultChange): boolean => !!c.to?.host && !c.from?.host

/** Why a change is refused that would put a default on the host, which only its owner picks. Empty when it does not. */
export function hostRefusal(changes: DefaultChange[], chosen: string | undefined, name: (text: string) => string): string {
  const toHost = changes.filter(c => movesToHost(c) && c.to!.id !== chosen)
  if (!toHost.length) return ''
  const places = [...new Set(toHost.map(c => c.to!.id === 'host' ? 'the host' : ownerName(c.to!, name) + ', on the runtime’s own computer,'))]
  return 'This would make ' + places.join(' or ') + ' the default of ' + toHost.map(c => name(c.name)).join(', ') + '.'
}

const BUILT_IN: Record<string, string> = { isolated: 'the private workspace', shared: 'the shared container', host: 'the host' }

/** The owner's name first, then the one agents use. */
const ownerName = (place: Pick<DefaultPlace, 'name' | 'alias'>, name: (text: string) => string) =>
  place.name === undefined ? BUILT_IN[place.alias] ?? place.alias : name(place.name) + ' (' + place.alias + ')'

/** The names of the targets that a new list leaves out. */
export function removedTargets(stored: PlaceSettings, patch: PlaceSettings, name: (text: string) => string): string[] {
  if (!patch.executionTargets) return []
  return resolveExecutionTargetAliases(stored.executionTargets ?? [])
    .filter(({ target }) => !patch.executionTargets!.some(t => t.id === target.id))
    .map(({ target, alias }) => ownerName({ name: target.name, alias }, name))
}

/** One line for each kind of change. `name` prints a stored name safely. */
export function describeDefaultChanges(changes: DefaultChange[], name: (text: string) => string): string {
  const placeName = (place: DefaultPlace) => ownerName(place, name) + (place.host && place.id !== 'host' ? ' on the runtime’s own computer' : '')
  const groups = new Map<string, string[]>()
  for (const change of changes) {
    const { name: agent, from, to, pinned, gains } = change
    const move = movesDefault(change)
      ? 'from ' + (from ? placeName(from) : 'no target (they fail now)') + ' to ' + (to ? placeName(to) : 'no target (they would fail)')
      : 'stays on ' + (to ? placeName(to) : 'no target')
    const text = (gains.length > 0
      ? 'may now also use ' + gains.map(placeName).join(', ') + ', ' + (movesDefault(change) ? 'moves commands that name no target ' + move : move + ' for commands that name no target')
      : move) + (pinned ? ', and no longer follows the runtime’s default' : '')
    groups.set(text, [...groups.get(text) ?? [], name(agent)])
  }
  return (changes.some(movesDefault) ? 'This changes where commands run when they name no target:' : 'This changes compute settings of:')
    + [...groups].map(([text, agents]) => '\n  ' + agents.join(', ') + ': ' + text).join('')
}
