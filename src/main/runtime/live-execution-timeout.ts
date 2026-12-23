import type { AdfWorkspace } from '../adf/adf-workspace'

const readers = new WeakMap<AdfWorkspace, () => number | undefined>()

/**
 * The agent's limits.execution_timeout_ms, read live by the tools that build
 * their schema from it (sys_code, sys_lambda, compute_exec) and by the lambda
 * entry points that run per event (taps, WebSocket frames). The config is
 * re-read only when its stamp moved — a write through this connection
 * (configWriteCount) or a commit by another (data_version) — like
 * RuntimeService.syncManagedConfig. One reader per workspace, shared by every
 * caller. A closed workspace keeps the last value.
 */
export function liveExecutionTimeout(workspace: AdfWorkspace): () => number | undefined {
  const existing = readers.get(workspace)
  if (existing) return existing
  let seen: { writes: number; dataVersion: number } | null = null
  let value: number | undefined
  const read = (): number | undefined => {
    try {
      const writes = workspace.configWriteCount()
      const dataVersion = workspace.dataVersion()
      if (seen?.writes === writes && seen.dataVersion === dataVersion) return value
      value = workspace.getAgentConfig().limits?.execution_timeout_ms
      // Counted after the read, as syncManagedConfig does: a write the read made is in `value`.
      seen = { writes: workspace.configWriteCount(), dataVersion }
    } catch { /* workspace closed: keep the last known limit */ }
    return value
  }
  readers.set(workspace, read)
  return read
}
