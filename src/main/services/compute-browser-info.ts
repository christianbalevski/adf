import { shouldIsolate } from '../services/container-routing'
/**
 * The Computer tab's container lookup: the agent's isolated container, its
 * phase and, once ready, the noVNC host port (COMPUTE_BROWSER_INFO in Studio,
 * GET /compute/browser-info in the daemon).
 *
 * The tab opens in any phase and shows it; only a ready container gets the
 * (slow) browser bring-up awaited, so the viewer never lands on
 * connection-refused right after a restart.
 */

import type { NetworkRule } from '../../shared/utils/agent-network'
import type { AgentConfig } from '../../shared/types/adf-v02.types'
import { isFirecracker } from './firecracker'
import { isolatedContainerName, type PodmanService } from './podman.service'

export interface BrowserInfoPodman {
  requestDesktop?: PodmanService['requestDesktop']
  containerPhase(containerName: string): Promise<{ phase: string; detail?: string }>
  browserReady(containerName: string): Promise<unknown>
  getNovncHostPort(containerName: string): Promise<number | null>
}

export async function getComputeBrowserInfo(
  podman: BrowserInfoPodman,
  args: { agentName: string; agentId: string },
  live?: { config: AgentConfig; filePath: string | null; network: NetworkRule | undefined },
) {
  const containerName = isolatedContainerName(args.agentName, args.agentId)
  // Never provision from caller-supplied identity or an unloaded file.
  const config = live?.config
  if (config && config.id === args.agentId && config.name === args.agentName
    && shouldIsolate(config, live.network) && config.compute?.browser !== false) {
    podman.requestDesktop?.(config.name, config.id, config.compute?.packages?.pip ?? [], live.filePath ?? undefined)
  } else if (isFirecracker(containerName)) {
    return { containerName, hostPort: null, phase: 'stopped', detail: 'No active desktop for this agent.' }
  }
  const { phase, detail } = await podman.containerPhase(containerName)
  if (phase !== 'ready') return { containerName, hostPort: null, phase, detail }
  let browserError: string | undefined
  await podman.browserReady(containerName).catch((err) => {
    browserError = err instanceof Error ? err.message : String(err)
  })
  const hostPort = await podman.getNovncHostPort(containerName)
  return { containerName, hostPort, phase, detail: browserError }
}
