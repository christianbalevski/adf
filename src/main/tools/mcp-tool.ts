import { z } from 'zod'
import type { Tool, ToolCallContext, ToolCategory } from './tool.interface'
import type { AdfWorkspace } from '../adf/adf-workspace'
import type { ToolResult, ToolProviderFormat } from '../../shared/types/tool.types'
import type { McpClientManager } from '../services/mcp-client-manager'
import type { McpToolInfo } from '../../shared/types/adf-v02.types'

const mcpInput = z.record(z.unknown())

/** The name an agent sees for a server's tool. */
export function mcpToolName(serverName: string, toolName: string): string {
  return `mcp_${serverName}_${toolName}`
}

/**
 * Wraps an MCP tool so it's indistinguishable from built-in tools.
 * Name format: mcp_{serverName}_{originalToolName}
 */
export class McpTool implements Tool {
  readonly name: string
  readonly description: string
  readonly inputSchema = mcpInput
  readonly category: ToolCategory = 'external'

  private readonly serverName: string
  private readonly mcpToolName: string
  private readonly mcpInputSchema: Record<string, unknown>
  private readonly mcpManager: McpClientManager

  constructor(
    serverName: string,
    toolInfo: McpToolInfo,
    mcpManager: McpClientManager
  ) {
    this.serverName = serverName
    this.mcpToolName = toolInfo.name
    this.name = mcpToolName(serverName, toolInfo.name)
    this.description = toolInfo.description ?? `MCP tool: ${toolInfo.name} (via ${serverName})`
    this.mcpInputSchema = toolInfo.input_schema
    this.mcpManager = mcpManager
  }

  getServerName(): string { return this.serverName }
  getMcpToolName(): string { return this.mcpToolName }

  async execute(input: unknown, _workspace: AdfWorkspace, context?: ToolCallContext): Promise<ToolResult> {
    const raw = (input ?? {}) as Record<string, unknown>
    // Strip internal metadata fields before forwarding to MCP server
    const { _reason: _, _async: __, ...args } = raw
    // The interrupt cancels the request (the SDK sends notifications/cancelled).
    return context?.signal
      ? this.mcpManager.callTool(this.serverName, this.mcpToolName, args, { signal: context.signal })
      : this.mcpManager.callTool(this.serverName, this.mcpToolName, args)
  }

  toProviderFormat(): ToolProviderFormat {
    return {
      name: this.name,
      description: this.description,
      input_schema: this.mcpInputSchema
    }
  }
}
