import type { PodmanService } from '../services/podman.service'

/**
 * Start the shared MCP container after boot, only when it was provisioned
 * before, so starting it is local. First-time provisioning (podman machine
 * init, image pull, apt) downloads from the network and happens on first use
 * instead: an agent that needs the container calls ensureRunning() itself.
 * Never rejects: a failed check or start is logged.
 */
export async function prewarmSharedContainer(podman: Pick<PodmanService, 'sharedContainerExists' | 'ensureRunning'>): Promise<void> {
  try {
    if (!await podman.sharedContainerExists()) return
    await podman.ensureRunning()
    console.log('[Compute] Shared MCP container ready')
  } catch (err) {
    console.warn('[Compute] Shared container failed to start (shared MCP servers need compute):', err instanceof Error ? err.message : err)
  }
}
