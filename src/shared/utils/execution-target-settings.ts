import type { ExecutionTarget } from '../types/compute.types'
import type { ComputeConfig } from '../types/adf-v02.types'
import { resolveExecutionTargetAliases, isExecutionTarget, assignedTargets, configuredTargetIds } from './compute-targets'

export function executionTargetsFromSettings(value: unknown): ExecutionTarget[] {
  const raw = value as { executionTargets?: unknown } | undefined
  if (!Array.isArray(raw?.executionTargets)) return []
  return raw.executionTargets.filter(isExecutionTarget)
}

export function resolveExecutionTarget(value: unknown, targetId: string | undefined): ExecutionTarget | undefined {
  if (!targetId) return undefined
  return executionTargetsFromSettings(value).find(target => target.id === targetId)
}

export interface AgentComputeTargetSelection {
  /** External targets keyed by the safe aliases exposed through compute_exec. */
  externalTargets: Record<string, ExecutionTarget>
  /** Undefined preserves the legacy capability-derived allowlist. */
  allowedTargets?: string[]
  defaultTarget?: string
}

/**
 * Resolve persisted target IDs into safe runtime aliases. The app-level
 * registry remains the source of truth; unknown IDs are retained only as a
 * default so routing fails closed with a useful error.
 */
export function resolveAgentComputeTargetSelection(
  value: unknown,
  compute: ComputeConfig | undefined,
): AgentComputeTargetSelection {
  const configured = configuredTargetIds(compute)
  const ids = configured ?? []
  const resolved = resolveExecutionTargetAliases(assignedTargets(executionTargetsFromSettings(value), ids))
  const externalTargets = Object.fromEntries(resolved.map(({ alias, target }) => [alias, target]))
  const byId = new Map(resolved.map(({ alias, target }) => [target.id, alias]))
  // A removed ID must never bind to another endpoint's alias.
  const mapKey = (key: string): string => byId.get(key) ?? (Object.hasOwn(externalTargets, key) ? 'missing:' + key : key)

  if (compute?.allowed_targets && configured) {
    return {
      externalTargets,
      allowedTargets: [...new Set(configured.map(mapKey))],
      defaultTarget: compute.default_target ? mapKey(compute.default_target) : undefined,
    }
  }

  // Backward compatibility for the original single-target field.
  if (configured) {
    const allowedTargets = configured.map(mapKey)
    return { externalTargets, allowedTargets, defaultTarget: allowedTargets[0] }
  }

  return {
    externalTargets,
    defaultTarget: compute?.default_target ? mapKey(compute.default_target) : undefined,
  }
}

export { isExecutionTarget }
