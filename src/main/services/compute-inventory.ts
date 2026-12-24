import { agentNetwork, bindRule, templateNetwork } from './agent-network'
import { listAdfFilesCached } from '../utils/adf-file-scan'
import { maxDepthOf, peekBootStatusCachedAsync, storedDirs, type TrackedDirsSettings } from '../daemon/tracked-dirs'
import type { AgentConfig } from '../../shared/types/adf-v02.types'
import type { ComputeAgent } from '../../shared/types/compute.types'
import { commandTargets, privateWorkspace } from '../../shared/utils/compute-policy'
import { activePolicy } from './compute-policy'
import { isolatedContainerName } from './podman.service'

/** Project only compute information. Never send credentials or the full config. */
export function computeAgent(config: AgentConfig, filePath?: string | null): ComputeAgent {
  const policy = activePolicy()
  const c = config.compute
  const activeNetwork = agentNetwork(config.id)
  const isolated = !!activeNetwork || privateWorkspace(c, policy)
  const targets = activeNetwork ? ['isolated'] : commandTargets(c, policy)
  return {
    id: config.id, name: config.name, filePath, targets,
    workspace: isolated ? isolatedContainerName(config.name, config.id) : 'adf-mcp',
    ...(activeNetwork && { activeNetwork, templateNetwork: templateNetwork(config.id) }),
    defaultTarget: activeNetwork ? 'isolated' : c?.default_target ?? c?.target ?? targets[0],
    locked: !!config.locked_fields?.includes('compute'), host: !activeNetwork && c?.host_access === true,
    desktop: isolated && c?.browser !== false,
  }
}

/** Include stopped agents without opening a document, starting an agent or
 * migrating a file. The sidebar's WAL-aware cache keeps refreshes cheap. */
export async function includeTrackedAgents(open: ComputeAgent[], settings?: TrackedDirsSettings): Promise<ComputeAgent[]> {
  if (!settings) return open
  const agents = new Map(open.map(a => [a.id, a]))
  const seen = new Set(open.map(a => a.filePath))
  for (const root of storedDirs(settings)) {
    for (const path of await listAdfFilesCached(root, maxDepthOf(settings))) {
      if (seen.has(path)) continue
      seen.add(path)
      const peek = await peekBootStatusCachedAsync(path)
      if (!peek.status || !peek.config || agents.has(peek.config.id) || peek.status.hasEncryptedIdentity) continue
      const config = peek.config
      if (typeof config.id !== 'string' || !config.id || typeof config.name !== 'string') continue
      if (config.locked_fields && !Array.isArray(config.locked_fields)) continue
      const ids = config.compute?.allowed_targets
      if (ids && (!Array.isArray(ids) || ids.some(id => typeof id !== 'string'))) continue
      bindRule(config.id, peek.network)
      agents.set(config.id, { ...computeAgent(config, path), closed: true })
    }
  }
  return [...agents.values()]
}
