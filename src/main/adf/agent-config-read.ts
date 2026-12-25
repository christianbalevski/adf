/**
 * How the config stored in an .adf file is read, everywhere but in the
 * migrations of AdfDatabase.open, which run after this check. The file can
 * come from anywhere, and readers of a config walk it recursively, so its
 * shape and depth are checked here, before anything uses it.
 */

import type { AgentConfig, ComputeConfig } from '../../shared/types/adf-v02.types'
import { CONFIG_UNREADABLE_TEXT } from '../../shared/utils/agent-config-problem'

/** Far more than a config or a tool's JSON schema in it needs, far less than the stack holds. */
const MAX_DEPTH = 200

/** ADF cannot use the config, so the agent counts as neither reviewed nor allowed anything. The file was not changed. */
export class AgentConfigUnreadableError extends Error {
  readonly code = 'config_unreadable'
  constructor(reason: string) {
    super(`${CONFIG_UNREADABLE_TEXT.slice(0, -1)}: ${reason}.`)
    this.name = 'AgentConfigUnreadableError'
  }
}

/** Level by level, so that the depth of the value costs no stack. */
function isTooDeep(value: unknown): boolean {
  let level = new Set([value])
  for (let depth = 0; level.size > 0; depth++) {
    if (depth > MAX_DEPTH) return true
    level = new Set([...level].flatMap(part => Object.values(part as object)).filter(part => part && typeof part === 'object'))
  }
  return false
}

/** Throws AgentConfigUnreadableError for a config that readAgentConfig would refuse. */
export function checkAgentConfig(config: unknown): asserts config is AgentConfig {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new AgentConfigUnreadableError('it is not an object')
  if (isTooDeep(config)) throw new AgentConfigUnreadableError(`it is nested more than ${MAX_DEPTH} levels deep`)
  // A file without one still opens; a missing name becomes the file's name.
  for (const field of ['id', 'name'] as const) {
    const value = (config as Partial<AgentConfig>)[field]
    if (value != null && typeof value !== 'string') throw new AgentConfigUnreadableError(`its ${field} is not text`)
  }
  if (!Array.isArray((config as Partial<AgentConfig>).tools)) throw new AgentConfigUnreadableError('it has no list of tools')
}

/** The compute switches that are neither true nor false, with their values. They count as not set: only `true` grants access. */
export function unusableSwitches(config: AgentConfig): Array<['enabled' | 'host_access', unknown]> {
  return (['enabled', 'host_access'] as const)
    .map((name): ['enabled' | 'host_access', unknown] => [name, config.compute?.[name]])
    .filter(([, value]) => value != null && typeof value !== 'boolean')
}

/**
 * Takes out what no reader can use and no agent needs: an icon or handle that
 * is not text, provider entries without a text id, and unusableSwitches.
 * Reading leaves them in the file; the next save of the config drops them.
 */
export function withoutUnusable(config: AgentConfig): AgentConfig {
  const loose = config as { icon?: unknown; handle?: unknown; providers?: unknown }
  if (typeof loose.icon !== 'string') delete loose.icon
  if (typeof loose.handle !== 'string') delete loose.handle
  if (loose.providers !== undefined) {
    loose.providers = Array.isArray(loose.providers) ? loose.providers.filter(entry => typeof entry?.id === 'string') : []
  }
  for (const [name] of unusableSwitches(config)) delete (config.compute as Partial<ComputeConfig>)[name]
  return config
}

/** Parse adf_config.config_json for a reader. */
export function readAgentConfig(json: string): AgentConfig {
  return withoutUnusable(parseAgentConfig(json))
}

/** The config exactly as stored, for AdfDatabase.getConfig, which may write it back. */
export function parseAgentConfig(json: string): AgentConfig {
  let config: unknown
  try { config = JSON.parse(json) } catch { throw new AgentConfigUnreadableError('it is not valid JSON') }
  checkAgentConfig(config)
  return config
}
