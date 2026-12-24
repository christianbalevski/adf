import type { McpServerConfig } from '../types/adf-v02.types'
import type { AgentConfigSummary } from '../types/ipc.types'
import { shownCommand } from './review-text'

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

/** What the server starts, as resolveMcpSpawnConfig does it without an installed package. */
export function serverCommand(server: McpServerConfig): string[] | undefined {
  const args = (server.args ?? []).filter(Boolean)
  if (server.npm_package && !server.command) {
    return ['npx', '-y', server.npm_package, ...(args[0] === '-y' && args[1] === server.npm_package ? args.slice(2) : args)]
  }
  if (server.pypi_package) return ['uvx', server.pypi_package, ...args]
  return server.command ? [server.command, ...args] : undefined
}

/**
 * What the file starts on this computer, from a summary that went through
 * shownSummary. `text` comes from the file: show it apart from ADF's wording.
 */
export function hostCommands(summary: AgentConfigSummary): Array<{ label: string; text: string; shortenedFrom?: number }> {
  return [
    ...summary.mcpServers.flatMap((s) => s.command && mcpServerPlace(s) === 'host' ? [{ label: `MCP server ${s.name}`, ...shownCommand(s.command) }] : []),
    ...(summary.hostBindings ?? []).map((b) => ({ label: `Stream binding ${b.id}`, ...shownCommand(b.command) })),
  ]
}
