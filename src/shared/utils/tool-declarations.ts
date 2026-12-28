/**
 * One shared reading of a config's `tools[]` array.
 *
 * Two enforcement points consume the same declarations — the executor (which
 * builds the LLM's tool schema and decides HIL) and `deriveLoopConfig` (which
 * decides what a side loop inherits). If they disagree about which declaration
 * a duplicated name resolves to, a config that declares a tool twice can make
 * derivation see "unrestricted" while the executor sees "restricted": the side
 * loop then gets the tool with no HIL while main is still gated. So the collapse
 * lives here, imported by both, and is never re-implemented.
 */

import { CODE_EXECUTION_DEFAULTS } from '../types/adf-v02.types'
import { mcpToolServer } from './mcp-config'

/** The subset of `ToolDeclaration` this collapse actually reads. */
export interface DedupableToolDeclaration {
  name: string
  restricted?: boolean
  locked?: boolean
}

/**
 * Collapse duplicate `tools[]` entries to exactly one declaration per name.
 *
 * Semantics: the FIRST declaration wins for every field, and `restricted` /
 * `locked` are sticky-true — a later duplicate may RAISE a guard but can never
 * lower one. A last-wins `new Map(decls.map(d => [d.name, d]))` would let a
 * config that appended `{ name: 'sys_update_config', restricted: false }`
 * shadow the restricted original: an agent editing its own config could
 * de-restrict itself. Configs with one declaration per name are unaffected.
 */
export function dedupeToolDeclarations<T extends DedupableToolDeclaration>(
  declarations: T[]
): { deduped: T[]; duplicateNames: string[] } {
  const byName = new Map<string, T>()
  const duplicateNames = new Set<string>()
  for (const decl of declarations) {
    const existing = byName.get(decl.name)
    if (!existing) {
      byName.set(decl.name, decl)
      continue
    }
    duplicateNames.add(decl.name)
    if (decl.restricted === true || decl.locked === true) {
      byName.set(decl.name, {
        ...existing,
        ...(decl.restricted === true ? { restricted: true } : {}),
        ...(decl.locked === true ? { locked: true } : {}),
      })
    }
  }
  return { deduped: [...byName.values()], duplicateNames: [...duplicateNames] }
}

interface RestrictionConfig {
  tools?: DedupableToolDeclaration[]
  mcp?: { servers?: Array<{ name: string; restricted?: boolean; available_tools?: Array<{ name: string }> }> }
}

/**
 * The name of a restricted server (`mcp.servers[].restricted`) that covers a
 * tool. Each one whose name begins the tool's name does, since `mcp_box_a_x` can be of
 * `box` or of `box_a`. For a whole server, ask with `mcpToolPrefix`.
 */
export function restrictingMcpServer(toolName: string, config: RestrictionConfig): string | undefined {
  return config.mcp?.servers?.find((s) => s.restricted === true && toolName.startsWith(mcpToolPrefix(s.name)))?.name
}

/** What the names of a server's tools begin with. */
export const mcpToolPrefix = (server: string): string => `mcp_${server}_`

/** What the owner's switch of a server's approval came to, as `config` is now. */
export function mcpServerApprovalText(config: RestrictionConfig, server: string): string {
  if (config.mcp?.servers?.some((s) => s.name === server && s.restricted)) return `MCP server ${server} needs approval as a whole: each call of its tools waits for you`
  const off = `MCP server ${server} no longer needs approval as a whole`
  const other = restrictingMcpServer(mcpToolPrefix(server), config)
  if (other) return `${off}, but its tools still do: MCP server ${other} does, which covers every tool named ${mcpToolPrefix(other)}…`
  const left = config.tools?.filter((t) => mcpToolServer(t.name, config.mcp?.servers ?? [])?.name === server && toolIsRestricted(t.name, config)).length
  return left ? `${off}; ${left} of its tools still ${left === 1 ? 'does' : 'do'} (see /tools in the terminal app)` : off
}

/** `config` with an MCP server restricted or not. Its tools keep their own flags. For the owner's switches. */
export function withMcpServerRestricted<C extends RestrictionConfig>(config: C, server: string, restricted: boolean): C {
  const servers = config.mcp?.servers?.map((s) => (s.name === server ? { ...s, restricted: restricted || undefined } : s))
  return servers ? { ...config, mcp: { ...config.mcp, servers } } : config
}

/**
 * Whether calls to a tool need the owner: by any declaration of it, or by its
 * MCP server, which its own declaration cannot loosen. The turn, code calls,
 * the shell and the agent's config changes all ask this.
 */
export function toolIsRestricted(toolName: string, config: RestrictionConfig): boolean {
  return !!config.tools?.some((t) => t.name === toolName && t.restricted === true) || restrictingMcpServer(toolName, config) !== undefined
}

/** Why another app's call of a restricted tool is refused: it cannot wait for the owner's answer. */
export const needsApprovalInAdf = (toolName: string): string => `${toolName} needs the owner's approval for each call, which works only in ADF.`

/** The methods only authorized code may call (`code_execution.restricted_methods`, or its default). */
export function restrictedMethods(config: { code_execution?: { restricted_methods?: string[] } }): string[] {
  return config.code_execution?.restricted_methods ?? CODE_EXECUTION_DEFAULTS.restricted_methods ?? []
}
