/**
 * Spawned-child trust hook.
 *
 * An agent that another agent creates via sys_create_adf is trusted by
 * construction: the HIL gate sits on the tool call, not on the child. Review /
 * accept exists for foreign ADFs (different owner/operator), never for a child
 * the user's own agent spawned under an approved call.
 *
 * Module-level indirection (mirrors identity-provisioner) so the tool marks
 * the child reviewed regardless of which host assembled the parent.
 *
 * Safe no-op before registration; never throws.
 */

import type { AgentConfig } from '../../shared/types/adf-v02.types'

let registrar: ((config: AgentConfig, filePath: string) => void) | null = null

export function setChildTrustRegistrar(fn: ((config: AgentConfig, filePath: string) => void) | null): void {
  registrar = fn
}

export function markChildTrusted(config: AgentConfig, filePath: string): void {
  try {
    registrar?.(config, filePath)
  } catch (err) {
    console.warn(`[ChildTrust] Failed to mark spawned child ${config.id} trusted:`, err)
  }
}
