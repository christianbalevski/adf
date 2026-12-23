import type { RuntimeId } from '../../shared/runtime-tag'
import { isRuntimeWebsiteLink, meshWebsiteUrl, resolveRelativeWebsiteLink } from '../../shared/utils/agent-website-url'
import { runtimesOf } from '../stores/runtimes.store'
import { apiFor } from './runtime-api'

function connectionHost(url: string): string {
  const connection = new URL(url)
  if (!['http:', 'https:'].includes(connection.protocol)) throw new Error('The runtime connection address is unavailable.')
  return connection.hostname
}

/** A browser's local runtime lives on the Studio host. Use the host the
 * browser actually reached (including over Tailscale), with the mesh
 * server's own protocol and port. Explicit remote runtimes keep their URL. */
export function runtimeWebsiteUrl(server: { host: string; port: number }, path: string, remoteUrl?: string | null): string {
  if (!remoteUrl && typeof window !== 'undefined' && window.adfApi?.platform === 'web') {
    return meshWebsiteUrl({ ...server, host: connectionHost(window.location.href) }, path)
  }
  return meshWebsiteUrl(server, path, remoteUrl)
}

/** Resolve against the view's explicit runtime, freshly at activation time. */
export async function resolveRuntimeWebsiteLink(href: string, runtimeId: RuntimeId): Promise<string> {
  if (!isRuntimeWebsiteLink(href)) return href
  const api = apiFor(runtimeId)
  const [connections, server] = await Promise.all([
    window.adfApi.listConnections(),
    api.getMeshServerStatus(),
  ])
  const runtime = runtimesOf(connections).find((r) => r.id === runtimeId)
  if (!runtime || runtime.state !== 'connected') throw new Error('Connect to this document’s runtime to open its website.')
  if (!server?.running) throw new Error('The runtime’s website server is off. Turn it on in Settings › Networking.')
  if (runtime.kind !== 'remote') return resolveRelativeWebsiteLink(href, runtimeWebsiteUrl(server, '/agents/'))
  if (!runtime.url) throw new Error('The remote runtime address is unavailable.')
  // Relative references always follow the connection even for a LAN bind.
  return resolveRelativeWebsiteLink(href, meshWebsiteUrl({ ...server, host: connectionHost(runtime.url) }, '/agents/'))
}

/** Keep the browser's user gesture across the asynchronous runtime lookup. */
export async function openRuntimeWebsiteLink(href: string, runtimeId: RuntimeId, isCurrent: () => boolean): Promise<void> {
  const browserTab = window.adfApi.platform === 'web' ? window.open('about:blank', '_blank') : null
  if (browserTab) browserTab.opener = null
  try {
    if (window.adfApi.platform === 'web' && !browserTab) throw new Error('Allow pop-ups to open the agent’s website.')
    const url = await resolveRuntimeWebsiteLink(href, runtimeId)
    if (!isCurrent()) { browserTab?.close(); return }
    if (browserTab) browserTab.location.replace(url)
    else window.open(url, '_blank', 'noopener,noreferrer')
  } catch (error) {
    browserTab?.close()
    throw error
  }
}
