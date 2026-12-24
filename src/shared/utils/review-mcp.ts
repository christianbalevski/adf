import type { AgentConfigSummary } from '../types/ipc.types'

type ReviewServer = AgentConfigSummary['mcpServers'][number]

/** Where an MCP server of the review runs. A daemon that did not check sends only the file's choice. */
export function mcpServerPlace(server: ReviewServer): string {
  if (server.runsOn === 'container' && server.runLocation === 'host') return 'container, asks for host'
  if (server.runsOn) return server.runsOn
  if (server.transport === 'http') return 'remote'
  return server.runLocation === 'host' ? 'host' : 'container'
}

/** The place, and whether the owner's registered server runs instead of the file's. */
export function mcpServerNote(server: ReviewServer): string {
  return `${mcpServerPlace(server)}${server.registered ? ", your registered server instead of the file's" : ''}`
}
