import type { McpServerConfig } from '../types/adf-v02.types'
import type { AgentConfigSummary, HostProgramVariable } from '../types/ipc.types'
import { isSecretEnv } from './mcp-host-env'
import { shownCommand, shownLine } from './review-text'

type ReviewServer = AgentConfigSummary['mcpServers'][number]

/** Where an MCP server of the review runs. A daemon that did not check sends only the file's choice. */
export function mcpServerPlace(server: ReviewServer): string {
  if (server.needsHostApproval) return 'container, on the host only after you approve its command'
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

/** The variables of an `env` in the file. A secret keeps its name only. */
export function processVariables(env: unknown): HostProgramVariable[] {
  if (!env || typeof env !== 'object') return []
  return Object.entries(env).map(([name, value]) => isSecretEnv(name) ? { name } : { name, value: String(value) })
}

/** The variables the file sets for a server. Those of `env_keys` and `env_schema` have their values in the file's identity. */
export function serverVariables(server: McpServerConfig): HostProgramVariable[] {
  const set = processVariables(server.env)
  const list = <T>(value: T[] | undefined): T[] => Array.isArray(value) ? value : []
  const stored = [...list(server.env_keys), ...list(server.env_schema).filter((e) => e?.scope === 'agent').map((e) => e.key)].map(String)
  return [...set, ...[...new Set(stored)].filter((name) => !set.some((v) => v.name === name)).map((name) => ({ name }))]
}

/** One text of the file, after ADF's own words in `label`. */
export interface FileFact { label: string; text: string; shortenedFrom?: number }

/** What the owner has to know about a program next to its command. `whole` does not shorten. */
export function programFacts({ cwd, env }: { cwd?: string; env?: HostProgramVariable[] }, whole = false): FileFact[] {
  return [
    ...(cwd ? [{ label: 'Folder', ...shownLine(cwd, whole) }] : []),
    ...(env ?? []).map((v) => v.value === undefined
      ? { label: 'Variable, value not shown', ...shownLine(v.name, whole) }
      : { label: 'Variable', ...shownLine(`${v.name}=${v.value}`, whole) }),
  ]
}

/** A host stream binding does not start because the file declares it. Said wherever one is reviewed. */
export const HOST_BINDING_OFF = 'off until you allow it on this computer'

/**
 * What the file starts on this computer, or asks to start there, from a summary that went through
 * shownSummary. The texts come from the file: show them apart from ADF's wording.
 */
export function hostCommands(summary: AgentConfigSummary, whole = false): Array<FileFact & { facts: FileFact[] }> {
  return [
    ...summary.mcpServers.flatMap((s) => s.command && mcpServerPlace(s) === 'host' ? [{ label: `MCP server ${s.name}`, ...shownCommand(s.command, whole), facts: programFacts(s, whole) }] : []),
    ...(summary.hostBindings ?? []).map((b) => ({ label: `Stream binding ${b.id} (${HOST_BINDING_OFF})`, ...shownCommand(b.command, whole), facts: programFacts(b, whole) })),
  ]
}
