/**
 * Re-applying one section of a saved config to a running agent.
 *
 * A save carries the whole config; each owner of a long-lived copy re-applies
 * only its own section. One section failing must not stop the others or fail
 * the save, so a throw or a rejection becomes one adf_logs row naming the field.
 */

interface ConfigApplyLog {
  insertLog(level: string, origin: string | null, event: string | null, target: string | null, message: string): void
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function logFailure(log: ConfigApplyLog | null | undefined, field: string, error: unknown): void {
  try {
    log?.insertLog('error', 'runtime', 'config_apply_failed', field, reasonOf(error).slice(0, 500))
  } catch { /* logging is best-effort */ }
}

/** Run `apply` for `field`; never throws or rejects. Resolves once the section has applied or failed. */
export function applyConfigSection(
  log: ConfigApplyLog | null | undefined,
  field: string,
  apply: () => void | Promise<void>,
): Promise<void> {
  try {
    const result = apply()
    if (result && typeof (result as Promise<void>).then === 'function') {
      return (result as Promise<void>).catch(error => logFailure(log, field, error))
    }
  } catch (error) {
    logFailure(log, field, error)
  }
  return Promise.resolve()
}
