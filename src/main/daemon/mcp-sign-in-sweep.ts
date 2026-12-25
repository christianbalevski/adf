import type { DaemonAppOAuthStore } from '../services/mcp-oauth-store'
import type { FileSettingsStore } from './file-settings-store'

export interface McpSignInSweepDeps {
  store: Pick<DaemonAppOAuthStore, 'available' | 'listServers' | 'readRecord' | 'writeRecord'>
  settings: Pick<FileSettingsStore, 'get' | 'keysAtOpen'>
  /** Called with a listener for when the owner identity, and with it the secret store, becomes ready. */
  onReady(listener: () => void): void
}

/**
 * Remove the app-wide sign-ins of servers that are not in Settings. Versions up
 * to 0.8.13 also stored the sign-ins of agents' own servers there, and a server
 * added to Settings under the same name would use that agent's account.
 *
 * Runs once per daemon start: now, or when a locked secret store is unlocked. A
 * sign-in made since the start is kept: its server may not be saved yet.
 */
export function sweepMcpSignIns({ store, settings, onReady }: McpSignInSweepDeps): void {
  const startedAt = Date.now()
  let done = false
  const run = (): void => {
    if (done || !store.available()) return
    done = true
    try {
      const servers = settings.get('mcpServers')
      // A list that is only the default (file missing, damaged or without one) proves nothing.
      if (!settings.keysAtOpen.has('mcpServers') || !Array.isArray(servers)) return
      const inSettings = new Set(servers.map((s: { name: string }) => s.name))
      for (const name of store.listServers()) {
        const record = inSettings.has(name) ? undefined : store.readRecord(name)
        if (!record || (record.updatedAt ?? 0) >= startedAt) continue
        store.writeRecord(name, undefined)
        console.log(`[MCP][oauth] Removed the stored sign-in of "${name}": no server in Settings has this name`)
      }
    } catch (err) {
      console.warn('[MCP][oauth] Removing old sign-ins failed:', err instanceof Error ? err.message : err)
    }
  }
  run()
  if (!done) onReady(run)
}
