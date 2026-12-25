import { basename } from 'node:path'
import { rawParams, type AgentNetworks, type UnloadedLimits } from './agent-network'
import { otherAddress } from '../providers/provider-factory'
import type { ProviderConfig } from '../../shared/types/ipc.types'
import { AgentConfigUnreadableError } from '../adf/agent-config-read'
import { listAdfFilesCached } from '../utils/adf-file-scan'
import { maxDepthOf, peekBootStatusCachedAsync, storedDirs, unusableReason, type TrackedDirsSettings } from '../daemon/tracked-dirs'
import type { AgentConfig } from '../../shared/types/adf-v02.types'
import type { ComputeAgent, ComputeInventory, UnreadableAgent } from '../../shared/types/compute.types'
import { CONFIG_UNREADABLE_TEXT } from '../../shared/utils/agent-config-problem'
import { commandTargets, privateWorkspace } from '../../shared/utils/compute-policy'
import { activePolicy } from './compute-policy'
import { isolatedContainerName } from './podman.service'

/** What a limit does not take away: model requests to another address than the
 * owner's providers use, with the agent's own key or with its own parameters. */
function ownModelSetup(config: AgentConfig, key: boolean, ownerProviders: ProviderConfig[]): Pick<ComputeAgent, 'ownModelSetup' | 'ownAddresses'> {
  const ownerParams = new Set(rawParams(ownerProviders))
  const addresses = Object.values(config.providers ?? {}).flatMap((entry: Partial<ProviderConfig> | null) =>
    otherAddress(entry, ownerProviders.find(provider => provider.id === entry?.id)) ?? [])
  if (!key && !addresses.length && rawParams(config).every(params => ownerParams.has(params))) return {}
  return { ownModelSetup: true, ...(addresses.length && { ownAddresses: [...new Set(addresses)] }) }
}

/** Project only compute information. Never send credentials or the full config.
 * `ownerProviders` is the `providers` setting. */
export function computeAgent(
  config: AgentConfig, filePath: string | null | undefined, network: ReturnType<AgentNetworks['peek']>, providerKey: boolean, ownerProviders?: unknown,
): ComputeAgent {
  const policy = activePolicy()
  const c = config.compute
  const { active: activeNetwork, inherited: templateNetwork } = network
  const isolated = !!activeNetwork || privateWorkspace(c, policy)
  const targets = activeNetwork ? ['isolated'] : commandTargets(c, policy)
  return {
    id: config.id, name: config.name, filePath, targets,
    workspace: isolated ? isolatedContainerName(config.name, config.id) : 'adf-mcp',
    ...(activeNetwork && { activeNetwork }),
    ...(templateNetwork && { templateNetwork }),
    ...ownModelSetup(config, providerKey, Array.isArray(ownerProviders) ? ownerProviders : []),
    defaultTarget: activeNetwork ? 'isolated' : c?.default_target ?? c?.target ?? targets[0],
    locked: !!config.locked_fields?.includes('compute'), host: !activeNetwork && c?.host_access === true,
    compute: { enabled: c?.enabled === true, host_access: c?.host_access, target: c?.target, allowed_targets: c?.allowed_targets, default_target: c?.default_target },
    desktop: isolated && c?.browser !== false,
  }
}

const COMPUTE_UNUSABLE_TEXT = "This agent's compute settings can't be used."
const NO_ID_TEXT = "This agent's config has no id."
const unreadable = (name: string, filePath: string | null | undefined, problem = CONFIG_UNREADABLE_TEXT): UnreadableAgent => ({ name, filePath, problem })

/** One agent's entry. Nobody has checked its config, so an odd one gets an
 * entry that says so and grants nothing, and must not cost the owner the list. */
export function readComputeAgent(
  file: { name: string; filePath: string | null | undefined }, config: () => AgentConfig, entry: (config: AgentConfig) => ComputeAgent,
): { agent: ComputeAgent; unreadable?: undefined } | { agent?: undefined; unreadable: UnreadableAgent } {
  try {
    const c = config()
    if (!c.id) return { unreadable: unreadable(file.name, file.filePath, NO_ID_TEXT) }
    const { target, default_target, allowed_targets } = c.compute ?? {}
    const usable = [allowed_targets ?? [], c.locked_fields ?? []].every(Array.isArray)
      && [target ?? '', default_target ?? '', ...(allowed_targets ?? [])].every(value => typeof value === 'string')
    return usable ? { agent: entry({ ...c, name: c.name || file.name }) } : { unreadable: unreadable(file.name, file.filePath, COMPUTE_UNUSABLE_TEXT) }
  } catch (err) {
    return { unreadable: unreadable(file.name, file.filePath, err instanceof AgentConfigUnreadableError ? err.message : undefined) }
  }
}

/** The limits in all agent files of the tracked folders. A password protects an
 * agent's credentials, not its limit, so those files count too. */
export async function trackedLimits(settings: TrackedDirsSettings): Promise<UnloadedLimits> {
  const limits: UnloadedLimits = []
  for (const root of storedDirs(settings)) {
    for (const path of await listAdfFilesCached(root, maxDepthOf(settings))) {
      const peek = await peekBootStatusCachedAsync(path)
      if (peek.status) limits.push({ id: peek.status.agentId, text: peek.networkFile })
    }
  }
  return limits
}

/** Include stopped agents without opening a document, starting an agent or
 * migrating a file. The sidebar's WAL-aware cache keeps refreshes cheap.
 * `locked` are open files that wait for their password. They and every tracked
 * file with a password are only counted. `broken` are open agents without an
 * entry; the tracked files that cannot be read join them. */
export async function includeTrackedAgents(
  open: ComputeAgent[], locked: string[], settings: TrackedDirsSettings | undefined, networks: AgentNetworks, broken: UnreadableAgent[] = [],
): Promise<Pick<ComputeInventory, 'unreadableAgents'> & Required<Pick<ComputeInventory, 'agents' | 'uncheckedAgents'>>> {
  const passworded = new Set(locked)
  const unreadableAgents = [...broken]
  const agents = new Map(open.map(a => [a.id, a]))
  const seen = new Set([...[...open, ...broken].map(a => a.filePath), ...locked])
  const found = () => ({
    agents: [...agents.values()], uncheckedAgents: passworded.size + unreadableAgents.length,
    ...(unreadableAgents.length && { unreadableAgents }),
  })
  if (!settings) return found()
  for (const root of storedDirs(settings)) {
    for (const path of await listAdfFilesCached(root, maxDepthOf(settings))) {
      if (seen.has(path)) continue
      seen.add(path)
      const peek = await peekBootStatusCachedAsync(path)
      if (peek.config && agents.has(peek.config.id)) continue
      const file = { name: basename(path, '.adf'), filePath: path }
      if (!peek.status) {
        unreadableAgents.push(unreadable(file.name, path, unusableReason(peek)))
      } else if (peek.status.hasEncryptedIdentity) {
        passworded.add(path)
      } else {
        const read = readComputeAgent(file, () => peek.config, config =>
          computeAgent(config, path, networks.peek(config.id, peek.networkFile), peek.providerKey, settings.get('providers')))
        if (read.agent) agents.set(read.agent.id, { ...read.agent, closed: true })
        else unreadableAgents.push(read.unreadable)
      }
    }
  }
  return found()
}
