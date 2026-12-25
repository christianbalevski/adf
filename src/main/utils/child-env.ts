/**
 * The environment a runtime hands to processes it spawns for MCP servers and
 * their auth preflights: its own, minus the variables that hold the
 * runtime's own secrets. An MCP server is third-party code; it must not read
 * the daemon's access token (which drives every route, including ones that
 * run commands) or the owner identity passphrase.
 *
 * Removed: `ADF_DAEMON_TOKEN` and `ADF_OWNER_PASSPHRASE*` (the passphrase and
 * the path of the file holding it). Kept: everything else, including the
 * non-secret daemon location variables (`ADF_DAEMON_PORT`, `ADF_DAEMON_URL`,
 * `ADF_DAEMON_SETTINGS`, …), so a server that shells out to `adf` still finds
 * a daemon on a non-default port. The other `ADF_*` variables the code reads
 * are paths, switches and display settings, not credentials.
 */

const RUNTIME_SECRET_ENV = /^(ADF_DAEMON_TOKEN|ADF_OWNER_PASSPHRASE.*)$/i

export function isRuntimeSecretEnvKey(key: string): boolean {
  return RUNTIME_SECRET_ENV.test(key)
}

export function inheritableEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined || isRuntimeSecretEnvKey(key)) continue
    env[key] = value
  }
  return env
}

/** Env vars that no MCP config, the owner's included, may override. What an agent file may not set on the host: shared/utils/mcp-host-env.ts. */
export const BLOCKED_ENV_VARS = new Set([
  'ELECTRON_RUN_AS_NODE',
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'DYLD_INSERT_LIBRARIES',
  'LD_LIBRARY_PATH',
  'DYLD_LIBRARY_PATH',
])

/** Strip security-sensitive env vars that MCP server configs must not override. */
export function filterBlockedEnv(env: Record<string, string>): Record<string, string> {
  const filtered: Record<string, string> = {}
  const blocked: string[] = []
  for (const [key, value] of Object.entries(env)) {
    if (BLOCKED_ENV_VARS.has(key.toUpperCase())) {
      blocked.push(key)
    } else {
      filtered[key] = value
    }
  }
  if (blocked.length) {
    console.warn(`[MCP] Blocked security-sensitive env vars: ${blocked.join(', ')}`)
  }
  return filtered
}

/** The environment of ADF's own helper processes (sandbox host, query reader):
 *  only what the runtime needs to start. Notably NOT the parent's env: API
 *  keys, tokens and NODE_OPTIONS stay out.
 *
 *  TZ is the one exception, copied whenever the parent has it, even empty
 *  (an empty TZ means UTC). It names a zone and carries no secret. It is
 *  needed because the runtime evaluates cron timers in its own local zone,
 *  which honours TZ. Without it, sandbox code (Intl, Date) would fall back to
 *  the system zone and report a different zone from the one the timers fire
 *  in. */
export function minimalNodeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ELECTRON_RUN_AS_NODE: '1' }
  if (process.env.TZ !== undefined) env.TZ = process.env.TZ
  if (process.platform === 'win32') {
    for (const k of ['SystemRoot', 'SYSTEMROOT', 'windir', 'WINDIR']) {
      if (process.env[k]) env[k] = process.env[k]
    }
  }
  return env
}
