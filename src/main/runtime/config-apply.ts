interface ConfigApplyLog {
  insertLog(level: string, origin: string | null, event: string | null, target: string | null, message: string): void
}

function logFailure(log: ConfigApplyLog | null | undefined, field: string, error: unknown): void {
  const reason = error instanceof Error ? error.message : String(error)
  try { log?.insertLog('error', 'runtime', 'config_apply_failed', field, reason.slice(0, 500)) } catch { /* best-effort */ }
}

/**
 * Re-apply one section of a saved config. A throw or a rejection becomes one
 * config_apply_failed row naming the field, so the other sections and the
 * save go on. Never throws or rejects.
 */
export function applyConfigSection(
  log: ConfigApplyLog | null | undefined,
  field: string,
  apply: () => void | Promise<void>,
): Promise<void> {
  try {
    return Promise.resolve(apply()).catch(error => logFailure(log, field, error))
  } catch (error) {
    logFailure(log, field, error)
    return Promise.resolve()
  }
}
