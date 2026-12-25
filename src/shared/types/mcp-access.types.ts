import type { HostBindingDetail } from '../utils/host-stream-bindings'
import type { UncheckedAgentFile } from './host-bindings.types'

/** `changed`: allowed once, with other variables than now. */
export type McpAccessState = 'allowed' | 'off' | 'changed'

/** One agent that uses a local MCP server of the runtime's settings (GET /mcp-access). */
export interface McpAccessRow {
  agentId: string
  agentName: string
  filePath: string
  server: string
  state: McpAccessState
  /** False: the server holds nothing of the owner and runs in a container, so it starts without being allowed. */
  needed: boolean
  /** The agent supplies variables of its own for this server. */
  hasVariables: boolean
  /** Why it cannot be allowed now. */
  reason?: string
  /** What the agent gets and sets: whole, with invisible characters written out. Values are hidden where the name looks like a secret. */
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
  server: string
  allowed: boolean
  /** Required to allow. */
  revision?: string
}
