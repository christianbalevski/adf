import type { HostBindingDetail } from '../utils/host-stream-bindings'
import type { UncheckedAgentFile } from './host-bindings.types'

/**
 * `not_needed`: the server holds nothing of the owner and does not run on their computer.
 * `changed`: allowed once, but the agent supplies something else now, or the server
 * holds more of the owner. `revoked`: only the owner allows it again,
 * also when the server needs no approval.
 */
export type McpAccessState = 'not_needed' | 'allowed' | 'off' | 'changed' | 'revoked'

/** One agent that uses an MCP server of the runtime's settings (GET /mcp-access). */
export interface McpAccessRow {
  agentId: string
  agentName: string
  filePath: string
  serverName: string
  state: McpAccessState
  /** The agent supplies variables or credential files of its own for this server. */
  hasVariables: boolean
  /** Why it cannot be allowed now. */
  reason?: string
  /** What the agent gets and sets: whole, with invisible characters written out. Stored values are hidden, and others whose name looks like a secret. */
  details: HostBindingDetail[]
  /** Names exactly what `details` shows; allowing needs it. Changes when that changes or the runtime restarts. */
  revision: string | null
}

export interface McpAccessList {
  servers: McpAccessRow[]
  unchecked: UncheckedAgentFile[]
}

export interface McpAccessChange {
  agentId: string
  filePath: string
  serverName: string
  allowed: boolean
  /** Required to allow. */
  revision?: string
}
