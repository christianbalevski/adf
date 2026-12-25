/**
 * The one reader of a config stored in an .adf file. The file can come from
 * anywhere, and readers of a config walk it recursively, so its shape and
 * depth are checked here, before anything uses it.
 */

import type { AgentConfig } from '../../shared/types/adf-v02.types'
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
}

/** Parse adf_config.config_json. */
export function readAgentConfig(json: string): AgentConfig {
  let config: unknown
  try { config = JSON.parse(json) } catch { throw new AgentConfigUnreadableError('it is not valid JSON') }
  checkAgentConfig(config)
  return config
}
