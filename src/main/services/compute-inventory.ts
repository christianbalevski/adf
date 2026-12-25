import { rawParams, type AgentNetworks, type UnloadedLimits } from './agent-network'
import { mayBorrowAppKey } from '../providers/provider-factory'
import type { ProviderConfig } from '../../shared/types/ipc.types'
import { listAdfFilesCached } from '../utils/adf-file-scan'
import { maxDepthOf, peekBootStatusCachedAsync, storedDirs, type TrackedDirsSettings } from '../daemon/tracked-dirs'
import type { AgentConfig } from '../../shared/types/adf-v02.types'
import type { ComputeAgent, ComputeInventory } from '../../shared/types/compute.types'
import { commandTargets, privateWorkspace } from '../../shared/utils/compute-policy'
import { activePolicy } from './compute-policy'
import { isolatedContainerName } from './podman.service'

/** The agent sends model requests to another address than the owner's providers
 * do, or with its own parameters. A limit does not take that away. */
function hasOwnModelSetup(config: AgentConfig, ownerProviders: ProviderConfig[]): boolean {
  const ownerParams = new Set(rawParams(ownerProviders))
  return rawParams(config).some(params => !ownerParams.has(params))
    || Object.values(config.providers ?? {}).some((entry: Partial<ProviderConfig> | null) => !entry?.type || !mayBorrowAppKey(
      { type: entry.type, baseUrl: String(entry.baseUrl ?? '') }, ownerProviders.find(provider => provider.id === entry.id)))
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
    ...((providerKey || hasOwnModelSetup(config, Array.isArray(ownerProviders) ? ownerProviders : [])) && { ownModelSetup: true }),
    defaultTarget: activeNetwork ? 'isolated' : c?.default_target ?? c?.target ?? targets[0],
    locked: !!config.locked_fields?.includes('compute'), host: !activeNetwork && c?.host_access === true,
    compute: { enabled: c?.enabled === true, host_access: c?.host_access, target: c?.target, allowed_targets: c?.allowed_targets, default_target: c?.default_target },
    desktop: isolated && c?.browser !== false,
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
 * file that cannot be read are only counted. */
export async function includeTrackedAgents(
  open: ComputeAgent[], locked: string[], settings: TrackedDirsSettings | undefined, networks: AgentNetworks,
): Promise<Required<Pick<ComputeInventory, 'agents' | 'uncheckedAgents'>>> {
  const unchecked = new Set(locked)
  if (!settings) return { agents: open, uncheckedAgents: unchecked.size }
  const agents = new Map(open.map(a => [a.id, a]))
  const seen = new Set(open.map(a => a.filePath))
  for (const root of storedDirs(settings)) {
    for (const path of await listAdfFilesCached(root, maxDepthOf(settings))) {
      if (seen.has(path)) continue
      seen.add(path)
      const peek = await peekBootStatusCachedAsync(path)
      if (peek.config && agents.has(peek.config.id)) continue
      const config = peek.config
      const ids = config?.compute?.allowed_targets
      if (!peek.status || !config || peek.status.hasEncryptedIdentity
        || typeof config.id !== 'string' || !config.id || typeof config.name !== 'string'
        || (config.locked_fields && !Array.isArray(config.locked_fields))
        || (ids && (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')))) {
        unchecked.add(path)
        continue
      }
      agents.set(config.id, { ...computeAgent(config, path, networks.peek(config.id, peek.networkFile), peek.providerKey, settings.get('providers')), closed: true })
    }
  }
  return { agents: [...agents.values()], uncheckedAgents: unchecked.size }
}
