import type { AgentConfigSummary } from '../types/ipc.types'

/** Where an MCP server of the review runs. A daemon that did not check sends only the file's choice. */
export function mcpServerPlace(server: AgentConfigSummary['mcpServers'][number]): string {
  if (server.transport === 'http') return 'remote'
  if (!server.runsOn) return server.runLocation === 'host' ? 'host' : 'container'
  return server.runsOn === 'container' && server.runLocation === 'host' ? 'container, asks for host' : server.runsOn
}
