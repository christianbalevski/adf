/**
 * mcp_uninstall — Remove an MCP server from this agent's configuration.
 *
 * Removes the server entry from config.mcp.servers and cleans up
 * associated tool declarations (mcp_{name}_*) from config.tools.
 */

import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { Tool } from '../tool.interface'
import type { AdfWorkspace } from '../../adf/adf-workspace'
import type { ToolResult, ToolProviderFormat } from '../../../shared/types/tool.types'
import { mcpToolServer } from '../../../shared/utils/mcp-config'
import { toolIsRestricted } from '../../../shared/utils/tool-declarations'
import { saveAgentChange } from './config-restrictions'

const InputSchema = z.object({
  name: z.string().describe('Name of the MCP server to uninstall'),
})

export class McpUninstallTool implements Tool {
  readonly name = 'mcp_uninstall'
  readonly description =
    'Remove an MCP server from this agent. ' +
    'Removes the server configuration and all associated tool declarations.'
  readonly inputSchema = InputSchema
  readonly category = 'system' as const

  constructor(private onServerUninstalled?: (name: string) => void) {}

  async execute(input: unknown, workspace: AdfWorkspace): Promise<ToolResult> {
    const { name: serverName } = input as z.infer<typeof InputSchema>

    const config = workspace.getAgentConfig()

    // Find the server
    const servers = config.mcp?.servers ?? []
    const idx = servers.findIndex((s) => s.name === serverName)
    if (idx === -1) {
      return { content: JSON.stringify({ success: false, error: `Server "${serverName}" not found.` }), isError: true }
    }

    // Remove associated tool declarations (mcp_{serverName}_*), not those of a
    // server whose longer name starts the same. A restricted one stays, marked
    // as removed: it is restricted again when a server lists it again.
    const listed = config.tools.filter((t) => t.restricted === true && mcpToolServer(t.name, servers)?.name === serverName)
    config.tools = config.tools.flatMap((t) =>
      mcpToolServer(t.name, servers)?.name !== serverName ? [t]
        : t.restricted === true ? [{ ...t, enabled: false, visible: false, mcp_tool_status: 'removed' as const }] : [])

    // Remove server
    servers.splice(idx, 1)
    if (config.mcp) config.mcp.servers = servers

    const { error } = saveAgentChange(workspace, config, { authorized: (input as { _authorized?: boolean })._authorized === true })
    if (error) return { content: JSON.stringify({ success: false, name: serverName, error }), isError: true }

    // Notify IPC to disconnect
    this.onServerUninstalled?.(serverName)

    return {
      content: JSON.stringify({
        success: true,
        name: serverName,
        message: `Server "${serverName}" removed.` + (listed.length > 0 ? ' Its restricted tools stay listed as removed and are restricted again if a server lists them again.' : ''),
      }),
      isError: false,
    }
  }

  toProviderFormat(): ToolProviderFormat {
    return {
      name: this.name,
      description: this.description,
      input_schema: zodToJsonSchema(this.inputSchema) as Record<string, unknown>
    }
  }
}
