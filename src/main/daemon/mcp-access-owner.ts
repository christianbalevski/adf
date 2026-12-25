import { AdfDatabase } from '../adf/adf-database'
import type { RuntimeService } from '../runtime/runtime-service'
import { agentServerUses, type AgentIdentity, type AgentServerUse } from '../services/mcp-access'
import { McpAccessGrants, type McpAccessAgent, type McpAccessSettings } from '../services/mcp-access-grants'
import type { AgentConfig } from '../../shared/types/adf-v02.types'

/** Absent in a runtime that holds no open files. */
type OpenFiles = Partial<Pick<RuntimeService, 'getAgentWorkspaceByPath' | 'networks'>>

/** The stored values of an agent file: of the open workspace, or read once from the closed file, whose sealed values stay out. */
export function identityOf(runtime: OpenFiles, filePath: string): AgentIdentity {
  const open = runtime.getAgentWorkspaceByPath?.(filePath)
  if (open) {
    return {
      has: purpose => open.workspace.getIdentityRow(purpose) !== null,
      read: purpose => { try { return open.workspace.getIdentityDecrypted(purpose, open.derivedKey) } catch { return null } },
    }
  }
  let rows: Map<string, string | null> | null = null
  const load = (): Map<string, string | null> => rows ??= AdfDatabase.peek(filePath, (db) => {
    let found: Array<{ purpose: string; value: Buffer | string; encryption_algo: string | null }> = []
    try {
      found = db.prepare("SELECT purpose, value, encryption_algo FROM adf_identity WHERE substr(purpose, 1, 4) = 'mcp:'").all() as typeof found
    } catch { /* no identity table in an old file */ }
    return new Map(found.map(r => [r.purpose, (r.encryption_algo ?? 'plain') === 'plain' ? r.value.toString() : null]))
  })
  return { has: purpose => load().has(purpose), read: purpose => load().get(purpose) ?? null }
}

/** What an owner's change does to the agent, for the parts it changes. */
export interface OwnerChange {
  config?: AgentConfig
  /** The stored value after the change; null when it is deleted, undefined when the change leaves it alone. */
  stored?: (purpose: string) => string | null | undefined
}

/**
 * The owner changes an agent's MCP servers or their stored values. What the
 * owner attaches is allowed, what they remove is not any more, and a server
 * that was allowed stays so with the variables they set. One that waited
 * still waits. Settled before the change, which connects the servers.
 */
export async function withOwnerChange<T>(
  deps: { runtime: OpenFiles; settings: McpAccessSettings | undefined },
  agent: { config: AgentConfig; filePath: string | null | undefined },
  next: OwnerChange,
  change: () => T | Promise<T>,
): Promise<T> {
  const { settings } = deps
  if (!settings?.set || !agent.filePath) return change()
  const grants = McpAccessGrants.for(settings)
  const who: McpAccessAgent = { agentId: agent.config.id, filePath: agent.filePath }
  const undo: Array<() => void> = []
  const removed: string[] = []
  try {
    const now = identityOf(deps.runtime, agent.filePath)
    const later: AgentIdentity = {
      has: (purpose) => { const value = next.stored?.(purpose); return value === undefined ? now.has(purpose) : value !== null },
      read: (purpose) => { const value = next.stored?.(purpose); return value === undefined ? now.read(purpose) : value },
    }
    const uses = (config: AgentConfig, identity: AgentIdentity): AgentServerUse[] =>
      agentServerUses(config, settings.get('mcpServers'), settings.get('compute'), identity, deps.runtime.networks?.get(agent.config.id))
    const before = uses(agent.config, now)
    const after = next.config ? uses(next.config, later) : uses(agent.config, later)
    for (const use of after) {
      const was = before.find(b => b.server === use.server)
      if (use.unreadable.length || (was && (was.content === use.content || grants.state(who, was.server, was.content) !== 'allowed'))) continue
      grants.allow(who, use.server, use.content, { tell: false })
      undo.push(() => { if (was) grants.allow(who, was.server, was.content, { tell: false }); else grants.revoke(who, use.server) })
    }
    removed.push(...before.map(b => b.server).filter(server => !after.some(a => a.server === server)))
  } catch (err) {
    // The change itself goes on; its servers then wait for the owner.
    console.error('[McpAccess]', err instanceof Error ? err.message : err)
  }
  const quietly = (act: () => void): void => {
    try { act() } catch (err) { console.error('[McpAccess]', err instanceof Error ? err.message : err) }
  }
  let result: T
  try {
    result = await change()
  } catch (err) {
    for (const act of undo) quietly(act)
    throw err
  }
  for (const server of removed) quietly(() => grants.revoke(who, server))
  return result
}
