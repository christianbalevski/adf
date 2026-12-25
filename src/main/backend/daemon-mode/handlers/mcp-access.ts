import { IPC } from '../../../../shared/constants/ipc-channels'
import type { McpAccessChange, McpAccessList, McpAccessRow } from '../../../../shared/types/mcp-access.types'
import type { DaemonHandlerTable } from '../context'

/** Which agent may use which MCP server of the runtime's settings. */
export const MCP_ACCESS_HANDLERS: DaemonHandlerTable = {
  [IPC.MCP_ACCESS_LIST]: async (ctx, _event, args?: { agent?: string }) => {
    const client = await ctx.ready()
    return client.request<McpAccessList>('GET', '/mcp-access', { query: args?.agent ? { agent: args.agent } : {} })
  },

  [IPC.MCP_ACCESS_SET]: async (ctx, _event, change: McpAccessChange) => {
    try {
      const client = await ctx.ready()
      return { success: true, ...await client.request<{ server: McpAccessRow | null }>('PUT', '/mcp-access', { body: change }) }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  },
}
