import { AdfDatabase } from '../adf/adf-database'
import type { AdfWorkspace } from '../adf/adf-workspace'
import type { RuntimeService } from '../runtime/runtime-service'
import { accessState, agentServerUses, type AgentIdentity, type AgentServerUse } from '../services/mcp-access'
import { McpAccessGrants, type McpAccessAgent, type McpAccessSettings } from '../services/mcp-access-grants'
import type { AgentConfig } from '../../shared/types/adf-v02.types'

/** Absent in a runtime that holds no open files. */
type OpenFiles = Partial<Pick<RuntimeService, 'getAgentWorkspaceByPath' | 'networks'>>

/** The stored values of an open workspace. */
export function workspaceIdentity(workspace: AdfWorkspace, derivedKey: Buffer | null): AgentIdentity {
  return {
    has: purpose => workspace.getIdentityRow(purpose) !== null,
    read: (purpose) => { try { return workspace.getIdentityDecrypted(purpose, derivedKey) } catch { return null } },
  }
}

/** The stored values of an agent file: of the open workspace, or read once from the closed file, whose sealed values stay out. */
export function identityOf(runtime: OpenFiles, filePath: string): AgentIdentity {
  const open = runtime.getAgentWorkspaceByPath?.(filePath)
  if (open) return workspaceIdentity(open.workspace, open.derivedKey)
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

/** The agent as it is stored, before or after a change. */
export interface StoredAgent {
  config: AgentConfig
  filePath: string
  identity: AgentIdentity
}

type OwnerDeps = { networks: RuntimeService['networks'] | undefined; settings: McpAccessSettings | undefined }

const report = (err: unknown): void => console.error('[McpAccess]', err instanceof Error ? err.message : err)

/**
 * The owner changes an agent's MCP servers or their stored values. What the
 * owner attaches is allowed, also after a revoke, what they remove is not any
 * more, and a server that was allowed stays so with the variables they set. One
 * that waited still waits. Called before the change, which connects the servers; the
 * function returned is called after it, also when it failed, and goes by what
 * is stored then.
 */
export function beginOwnerChange({ networks, settings }: OwnerDeps, before: StoredAgent, next: OwnerChange): (stored: () => StoredAgent) => void {
  if (!settings?.set) return () => {}
  const grants = McpAccessGrants.for(settings)
  const usesOf = (config: AgentConfig, identity: AgentIdentity): AgentServerUse[] =>
    agentServerUses(config, { registrations: settings.get('mcpServers'), compute: settings.get('compute'), network: networks?.get(before.config.id) }, identity)
  const whoIs = (agent: StoredAgent): McpAccessAgent => ({ agentId: agent.config.id, filePath: agent.filePath })
  const allowed: Array<{ server: string; putBack: (agent: McpAccessAgent) => void }> = []
  let had: string[] = []
  try {
    const who = whoIs(before)
    const later: AgentIdentity = {
      has: (purpose) => { const value = next.stored?.(purpose); return value === undefined ? before.identity.has(purpose) : value !== null },
      read: (purpose) => { const value = next.stored?.(purpose); return value === undefined ? before.identity.read(purpose) : value },
    }
    const now = usesOf(before.config, before.identity)
    had = now.map(use => use.server)
    for (const use of usesOf(next.config ?? before.config, later)) {
      if (use.unreadable.length || accessState(use, grants, who) === 'not_needed') continue
      const was = now.find(n => n.server === use.server)
      if (was && (grants.state(who, use) === 'allowed' || !was.needed || grants.state(who, was) !== 'allowed')) continue
      const putBack = grants.remember(who, use.server)
      grants.allow(who, use, { tell: false })
      allowed.push({ server: use.server, putBack })
    }
  } catch (err) {
    // The change itself goes on; its servers then wait for the owner.
    report(err)
  }
  return (stored) => {
    try {
      let after: StoredAgent | null = null
      try { after = stored() } catch (err) { report(err) }
      const who = whoIs(after ?? before)
      const uses = after && usesOf(after.config, after.identity)
      for (const { server, putBack } of allowed) {
        const use = uses?.find(u => u.server === server)
        if (!use || grants.state(who, use) !== 'allowed') putBack(who)
      }
      if (uses) for (const server of had) if (!uses.some(u => u.server === server)) grants.forget(who, server)
    } catch (err) {
      report(err)
    }
  }
}

/** beginOwnerChange around a change of a running agent or an open document. `read` names it as it is stored now. */
export async function withOwnerChange<T>(
  { runtime, settings }: { runtime: OpenFiles; settings: McpAccessSettings | undefined },
  read: () => { config: AgentConfig; filePath: string | null | undefined },
  next: (config: AgentConfig) => OwnerChange,
  change: () => T | Promise<T>,
): Promise<T> {
  const stored = (): StoredAgent => {
    const { config, filePath } = read()
    if (!filePath) throw new Error('The agent has no file.')
    return { config, filePath, identity: identityOf(runtime, filePath) }
  }
  let finish: ReturnType<typeof beginOwnerChange>
  try {
    const before = stored()
    finish = beginOwnerChange({ networks: runtime.networks, settings }, before, next(before.config))
  } catch {
    // Unknown, or a config that cannot be read: the change says so, or replaces it. Its servers then wait.
    return change()
  }
  try {
    return await change()
  } finally {
    finish(stored)
  }
}
