import type { AgentConfig, AuditConfig } from '../types/adf-v02.types'

/** What applies when an agent has neither `context.audit` nor `audit`. */
export const AUDIT_OFF: AuditConfig = { loop: false, inbox: false, outbox: false, files: false }

/** The audit setting in effect (spec 5.19): `context.audit`, or `audit` when that is absent. They are not merged. */
export function effectiveAudit(config: Partial<Pick<AgentConfig, 'context' | 'audit'>>): AuditConfig | undefined {
  return config.context?.audit ?? config.audit
}

/**
 * The other path of the same audit setting: `audit.loop` for
 * `context.audit.loop`, and the reverse. Null for a path of another setting.
 * A lock on either path covers both.
 */
export function otherAuditPath<T extends string | number>(path: readonly T[]): (T | 'context')[] | null {
  if (path[0] === 'audit') return ['context', ...path]
  return path[0] === 'context' && path[1] === 'audit' ? path.slice(1) : null
}
