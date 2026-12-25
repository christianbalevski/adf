/**
 * What of the owner's settings a config change by the agent must leave in
 * place: `restricted` and `restricted_methods` (keepRestrictions) and locked
 * items (lostLock). Every tool saves with saveAgentChange, which checks both.
 * The owner's own changes do not come through here.
 */
import { isDeepStrictEqual } from 'node:util'
import { mcpServerIsRestricted, toolIsRestricted } from '../../../shared/utils/tool-declarations'
import { CODE_EXECUTION_DEFAULTS, DEFAULT_TOOLS } from '../../../shared/types/adf-v02.types'
import type { AgentConfig } from '../../../shared/types/adf-v02.types'
import type { AdfWorkspace } from '../../adf/adf-workspace'

/** Who made a change: code the owner authorized, or a call the owner approved. */
export interface ChangeBy { authorized?: boolean; approved?: boolean; /** The call names what it removes. */ removes?: boolean }

/**
 * Saves a config that a call of the agent changed, or says why not: `error`
 * for the agent, with the path of the locked item in `lock` when that is the
 * reason. `kept` lists the restrictions put back into `after`.
 */
export function saveAgentChange(
  workspace: Pick<AdfWorkspace, 'getAgentConfig' | 'setAgentConfig'>, after: AgentConfig, by: ChangeBy = {}, before = workspace.getAgentConfig(),
): { error?: string; lock?: string; kept: string[] } {
  const lock = by.authorized || by.approved ? null : lostLock(before, after)
  const { error, kept } = keepRestrictions(before, after, !!by.authorized || (!!by.approved && !!by.removes))
  if (error) return { error, kept }
  if (lock) return { error: `'${lock}' is locked. Only the owner can change it: ask them to.`, lock, kept }
  workspace.setAgentConfig(after)
  return { kept }
}

export function declarationKey(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const obj = value as Record<string, unknown>
  if (typeof obj.name === 'string' && obj.name) return obj.name
  if (typeof obj.id === 'string' && obj.id) return obj.id
  return null
}

/** Whether calls to a tool need the owner; for one that is not declared, whether they would once it is. */
export function restrictedOnceDeclared(name: string, config: AgentConfig): boolean {
  if (toolIsRestricted(name, config)) return true
  if (config.tools?.some((t) => t.name === name)) return false
  return name.startsWith('mcp_')
    ? config.mcp?.new_tools_restricted !== false
    : DEFAULT_TOOLS.find((t) => t.name === name)?.restricted === true
}

/**
 * Restricts each server and tool of `after` that `before` restricts. `raised`
 * lists them; `cleared` is the first one that now says false and did not before.
 */
function raiseRestrictions(before: AgentConfig, after: AgentConfig, inBefore: (tool: string, config: AgentConfig) => boolean): { raised: string[]; cleared?: string } {
  const raised: string[] = []
  let cleared: string | undefined
  const raise = <T extends { name: string; restricted?: boolean }>(list: string, item: T, old: T[] | undefined): T => {
    const field = `${list}.${item.name}.restricted`
    if (item.restricted === false && old?.find((o) => o.name === item.name)?.restricted !== false) cleared ??= field
    raised.push(field)
    return { ...item, restricted: true }
  }
  // Servers first: whether a tool is restricted depends on its server.
  const servers = after.mcp?.servers ?? []
  for (const [i, server] of servers.entries()) {
    // Also a server whose longer name takes over tools of a restricted one.
    if (server.restricted !== true && mcpServerIsRestricted(`mcp_${server.name}_`, before)) servers[i] = raise('mcp.servers', server, before.mcp?.servers)
  }
  for (const [i, tool] of (after.tools ?? []).entries()) {
    if (!toolIsRestricted(tool.name, after) && inBefore(tool.name, before)) after.tools[i] = raise('tools', tool, before.tools)
  }
  return { raised, cleared }
}

/**
 * What needs the owner in the agent that creates a child, or in the template,
 * needs them in the child too. Returns the fields this restricted.
 */
export function inheritRestrictions(from: AgentConfig, child: AgentConfig): string[] {
  const { raised } = raiseRestrictions(from, child, toolIsRestricted)
  if (child.mcp?.new_tools_restricted === false && from.mcp?.new_tools_restricted !== false) {
    delete child.mcp.new_tools_restricted
    raised.push('mcp.new_tools_restricted')
  }
  const held = child.code_execution?.restricted_methods ?? CODE_EXECUTION_DEFAULTS.restricted_methods ?? []
  const missing = (from.code_execution?.restricted_methods ?? CODE_EXECUTION_DEFAULTS.restricted_methods ?? []).filter((m) => !held.includes(m))
  if (missing.length > 0) {
    child.code_execution = { ...child.code_execution, restricted_methods: [...held, ...missing] } as AgentConfig['code_execution']
    raised.push('code_execution.restricted_methods')
  }
  return raised
}

/**
 * Compares what is restricted before and after a change, whatever path it was
 * written to: a flag the new value leaves out is put back into `after`; a
 * change that clears one, or drops the entry that carries it, returns an
 * error. `removed` allows the entry to go.
 */
export function keepRestrictions(before: AgentConfig, after: AgentConfig, removed: boolean): { error?: string; kept: string[] } {
  const lost = (field: string) => ({ error: `This change would remove '${field}', which only the owner can change: ask them to.`, kept })
  let kept: string[] = []

  const gone = before.mcp?.servers?.find((old) => old.restricted === true && !after.mcp?.servers?.some((s) => s.name === old.name))
  if (gone && !removed) return lost(`mcp.servers.${gone.name}.restricted`)
  const { raised, cleared } = raiseRestrictions(before, after, restrictedOnceDeclared)
  if (cleared) return lost(cleared)
  kept = raised
  const dropped = before.tools?.find((old) => old.restricted === true && !after.tools?.some((t) => t.name === old.name))
  if (dropped && !removed) return lost(`tools.${dropped.name}.restricted`)

  const methods = before.code_execution?.restricted_methods
  if (methods && !after.code_execution?.restricted_methods) {
    after.code_execution = { ...after.code_execution, restricted_methods: methods } as AgentConfig['code_execution']
    kept.push('code_execution.restricted_methods')
  }
  const held = after.code_execution?.restricted_methods ?? CODE_EXECUTION_DEFAULTS.restricted_methods ?? []
  if ((methods ?? CODE_EXECUTION_DEFAULTS.restricted_methods ?? []).some((m) => !held.includes(m))) {
    return lost('code_execution.restricted_methods')
  }
  return { kept }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object'
}

const withoutLock = (value: Record<string, unknown>) => ({ ...value, locked: undefined })

/**
 * The path of a `locked: true` item that `after` no longer holds unchanged, or
 * null. The per-element checks see only the element a path names; this also
 * covers an item inside a replaced parent. A copy that differs only in the
 * missing flag gets the flag back.
 */
export function lostLock(before: unknown, after: unknown, path: string[] = []): string | null {
  if (!isObject(before)) return null
  if (before.locked === true && !Array.isArray(before)) {
    return isObject(after) && isDeepStrictEqual(withoutLock(before), withoutLock(after))
      ? ((after.locked = true), null) : path.join('.')
  }
  const used = new Set<unknown>()
  for (const [key, item] of Object.entries(before)) {
    let next = isObject(after) ? after[key] : undefined
    if (Array.isArray(before) && Array.isArray(after) && isObject(item)) {
      const name = declarationKey(item)
      next = item.locked === true
        ? after.find((el) => !used.has(el) && isObject(el) && isDeepStrictEqual(withoutLock(item), withoutLock(el)))
        : name ? after.find((el) => declarationKey(el) === name) : next
      used.add(next)
    }
    const lost = lostLock(item, next, [...path, declarationKey(item) ?? key])
    if (lost) return lost
  }
  return null
}
