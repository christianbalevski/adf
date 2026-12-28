/** Limited access (shared/utils/limited-access.ts) for an agent file: what it would change, and the change. */
import type { AgentConfig, TaskStatus } from '../../shared/types/adf-v02.types'
import type { NetworkRule } from '../../shared/utils/agent-network'
import { limitAccess, type LimitedAccess } from '../../shared/utils/limited-access'
import type { AdfWorkspace } from '../adf/adf-workspace'
import { shouldIsolate } from './container-routing'

/** What of the runtime decides about the servers of the file. */
export interface LimitedAccessContext {
  /** The `mcpServers` setting. */
  mcpServers: unknown
  network: NetworkRule | undefined
}

const UNFINISHED: readonly TaskStatus[] = ['pending', 'pending_approval', 'running']

export const authorizedFiles = (workspace: AdfWorkspace): string[] =>
  workspace.listFiles().filter((file) => file.authorized).map((file) => file.path)

export function clearAuthorizations(workspace: AdfWorkspace): void {
  for (const path of authorizedFiles(workspace)) workspace.setFileAuthorized(path, false)
}

const unfinishedTasks = (workspace: AdfWorkspace): string[] =>
  UNFINISHED.flatMap((status) => workspace.getTasksByStatus(status).map((task) => task.id))

/** `config`, of this workspace, with limited access. Writes nothing. */
export function limitedAccessOf(workspace: AdfWorkspace, config: AgentConfig, context: LimitedAccessContext): LimitedAccess {
  const servers = Array.isArray(context.mcpServers) ? context.mcpServers : []
  return limitAccess(config, {
    authorizedFiles: authorizedFiles(workspace),
    openTasks: unfinishedTasks(workspace).length,
    registeredServers: servers.map((server) => (server as { name?: unknown } | null)?.name).filter((name) => typeof name === 'string'),
    ownContainer: shouldIsolate(config, undefined),
    networkLimit: context.network !== undefined,
  })
}

/**
 * Gives the agent limited access: its config, the authorizations of its code
 * and the calls it holds. For the caller's transaction, on an agent that does
 * not run: what runs has read the old settings. Writes nothing when there is
 * nothing to change.
 */
export function limitWorkspaceAccess(workspace: AdfWorkspace, config: AgentConfig, context: LimitedAccessContext): LimitedAccess {
  const limited = limitedAccessOf(workspace, config, context)
  clearAuthorizations(workspace)
  for (const id of unfinishedTasks(workspace)) workspace.updateTaskStatus(id, 'cancelled', undefined, 'Cancelled when the owner limited the access of this agent.')
  if (limited.changes.length > 0) workspace.setAgentConfig(limited.config)
  return limited
}
