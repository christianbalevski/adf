import { existsSync, readFileSync } from 'fs'
import { mkdir } from 'fs/promises'
import { dirname, join } from 'path'
import { readJsonOrQuarantine, writeJsonAtomicAsync } from '../utils/atomic-json'
import { checkRemoteDaemonUrl, remoteUrlOrigin } from '../../shared/utils/remote-backend-url'
import type {
  BackendDaemonStatus,
  BackendDefaultSwitch,
  BackendSettingsErrorCode,
  BackendSettingsPatch,
  BackendSettingsSaveResult,
  BackendSettingsView,
  StudioBackendMode,
} from '../../shared/types/backend.types'

/**
 * `studio-backend.json` in Studio's userData: whether the ADF daemon keeps
 * running when Studio quits, the remote URL slot and the order of the saved
 * connections (docs/design/daemon-backend.md §4.1, multi-runtime.md §3.1).
 * Read once at boot, before any IPC handler is registered.
 *
 * Every launch uses the ADF daemon on this computer. The file still names a
 * `mode`, always written as `local`, because Studio 0.8.x reads it. A file
 * of an older Studio may say `embedded` (agents ran inside Studio;
 * first-launch.ts rewrites it and says so once) or `remote` (§7.3;
 * runtime-migration.ts rewrites it).
 *
 * The remote token is stored as `safe:` (Electron safeStorage) and MUST NOT
 * reach logs or the renderer. Only `readRemoteToken` returns it, for the
 * daemon client in main.
 *
 * Electron-free: safeStorage is injected as a `SecretCodec`.
 */

export const BACKEND_CONFIG_FILE = 'studio-backend.json'

/** Chose the backend in Studio 0.8.x. Ignored now, with a log line. */
const RETIRED_ENV_OVERRIDE = 'ADF_STUDIO_BACKEND'

const SAFE_PREFIX = 'safe:'
const MAX_TOKEN_LENGTH = 4096
/** Header-safe: printable ASCII without spaces, as `ADF_DAEMON_TOKEN` values are. */
const TOKEN_PATTERN = /^[\x21-\x7e]+$/

export interface StudioBackendConfig {
  v: 1
  /** `remote`: an older Studio's file, until runtime-migration.ts rewrote it (multi-runtime.md §7.3). Never `embedded`: see BootBackend.wasEmbedded. */
  mode: Exclude<StudioBackendMode, 'embedded'>
  /** Leave the daemon running when Studio quits (§8.3). Default off. */
  keepDaemonRunning: boolean
  remote: {
    url: string | null
    /** `safe:<base64>`; null when no token is saved. */
    token: string | null
    /** The user confirmed plain HTTP to a non-loopback, non-tailnet `url` (§9.2). */
    allowInsecureHttp: boolean
    /**
     * The computer `url` and `token` came from by pairing (remote-access.md
     * §9.3); null or absent for a pasted token. It belongs to the token.
     */
    paired?: RemotePairedComputer | null
    /**
     * An older Studio's file in `mode: remote`: the saved connection it used
     * (a name in `cli-remotes.json`). Read only by the migration, which
     * removes it (multi-runtime.md §7.3).
     */
    name?: string | null
  }
  /**
   * Origins whose plain HTTP the user confirmed for a saved connection in
   * `cli-remotes.json` (that file has no such field, and `adf` asks each time).
   */
  insecureHttpOrigins?: string[]
  /**
   * The remote runtimes in the order Studio first saw them
   * (docs/design/multi-runtime.md §3.1): `remote:<name>` and `remote`.
   * Written only when it changes, so never while no remote is saved.
   */
  runtimeOrder?: string[]
}

/** At most this many runtime ids are kept in `runtimeOrder`. */
const MAX_RUNTIME_ORDER = 256

/** A saved connection name as `adf remotes` shows it: 1-64 characters, no control characters. */
export function validRemoteName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64 && !/[\u0000-\u001f\u007f]/.test(value)
}

/** At most this many confirmed plain-HTTP origins are kept. */
const MAX_INSECURE_ORIGINS = 32

/** A remote computer paired from Settings → Connections (remote-access.md §9.3). */
export interface RemotePairedComputer {
  fingerprint: string
  name: string
  deviceId: string
  label: string
}

function readPaired(raw: unknown): RemotePairedComputer | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const field = (key: string): string | null => {
    const value = r[key]
    return typeof value === 'string' && value.length > 0 && value.length <= 200 ? value : null
  }
  const fingerprint = field('fingerprint'), name = field('name'), deviceId = field('deviceId'), label = field('label')
  return fingerprint && name && deviceId && label ? { fingerprint, name, deviceId, label } : null
}

export interface SecretCodec {
  available(): boolean
  /** Why `available()` is false, in words the user can act on. */
  unavailableReason?(): string | null
  /** Returns `safe:<base64>`. Throws when encryption is unavailable. */
  encrypt(plain: string): string
  /** Null when the value cannot be decrypted in this process. */
  decrypt(stored: string): string | null
}

export interface BootBackend {
  /** `default`: there was no file (a new install, or an upgrade from 0.7.x); persistBackendConfig writes it. */
  source: 'default' | 'file'
  /** The file said `mode: embedded`: agents of this install ran inside Studio. The first launch rewrites it (first-launch.ts). */
  wasEmbedded?: boolean
  /**
   * What an older Studio kept to itself was not handed over to the daemon yet:
   * guardBoot sets it until settleDefaultBackend runs. Every write of the file
   * says so (backendFileContents), so the next launch checks for an old daemon
   * before anything moves, also after a launch that opened without a daemon.
   */
  handoverPending?: boolean
  configPath: string
  /** The file's contents, normalized (defaults when there is no file). */
  config: StudioBackendConfig
  /**
   * Set when the file exists but could not be read, or is corrupt and could
   * not be moved aside. Its bytes may be the only copy, so saves are refused.
   */
  writeBlocked: string | null
  /**
   * What the user should know about this launch, token-free: the file could
   * not be used, or fields of it were ignored.
   * Shown in Settings → Connections.
   */
  notices?: string[]
  /** File fields normalization ignored; the next save writes the file without them (that save says so). */
  dropped?: string[]
  /**
   * The file exists but cannot be used: it could not be read or parsed, it is
   * not a JSON object, or it names an unknown mode (first-launch.ts guardBoot).
   */
  fileProblem?: string | null
  /**
   * The file says remote (an older Studio) and this launch runs it as This
   * computer, but the migration (multi-runtime.md §7.3, runtime-migration.ts)
   * was not written. Every save of this launch writes `mode: remote` with
   * this `remote.name`, so the next launch still migrates it.
   */
  remoteModePending?: { name: string | null } | null
  /**
   * Set at boot (first-launch.ts) when this or an earlier launch moved this
   * install's agents from Studio to the daemon; Settings → Connections shows it.
   */
  defaultSwitch?: BackendDefaultSwitch | null
}

type Log = Pick<Console, 'log' | 'warn'>

export function defaultBackendConfig(): StudioBackendConfig {
  return { v: 1, mode: 'local', keepDaemonRunning: false, remote: { url: null, token: null, allowInsecureHttp: false } }
}

export function backendConfigPath(userDataDir: string): string {
  return join(userDataDir, BACKEND_CONFIG_FILE)
}

/**
 * Why Studio must not use the saved remote URL and token (design §9.2), or
 * null when it may: an unconfirmed plain-http address to a host that is not
 * loopback or tailnet. Checked wherever the token could be sent (boot,
 * `readRemoteToken`), so a stored but unconfirmed URL is shown in Settings
 * and kept in the file, yet never used.
 */
export function remoteTransportRefusal(config: StudioBackendConfig): string | null {
  const url = config.remote.url
  if (!url) return null
  const check = checkRemoteDaemonUrl(url)
  if (!check.url) return `The remote daemon URL is not valid: ${check.reason ?? url}`
  if (check.kind === 'insecure-http' && !config.remote.allowInsecureHttp) {
    return `${check.url} is plain http to an address that is not loopback or a tailnet address, and sending the token over it is not confirmed. Add the connection again in Settings → Connections and confirm it, or use https:// or an SSH tunnel.`
  }
  return null
}

/**
 * Normalize parsed file contents. Unknown or malformed fields fall back to
 * their defaults with a warning; warnings never contain the token. `dropped`
 * names, for the user, the fields a later save will not write back.
 */
export function normalizeBackendConfig(raw: unknown): { config: StudioBackendConfig; warnings: string[]; dropped: string[]; modeProblem: string | null; wasEmbedded: boolean; handoverPending: boolean } {
  const config = defaultBackendConfig()
  const warnings: string[] = []
  const dropped: string[] = []
  let modeProblem: string | null = null
  let wasEmbedded = false
  let handoverPending = false
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    if (raw !== null && raw !== undefined) {
      modeProblem = 'the file is not a JSON object'
      warnings.push(`${modeProblem}; using the defaults`)
    }
    return { config, warnings, dropped, modeProblem, wasEmbedded, handoverPending }
  }
  const obj = raw as Record<string, unknown>
  if (obj.mode !== undefined) {
    if (obj.mode === 'embedded') wasEmbedded = true
    else if (obj.mode === 'local' || obj.mode === 'remote') config.mode = obj.mode
    else {
      modeProblem = `the file names the unknown mode ${JSON.stringify(obj.mode)}`
      warnings.push(`unknown mode ${JSON.stringify(obj.mode)}; using local`)
      dropped.push(`the unknown mode ${JSON.stringify(obj.mode)}`)
    }
  }
  if (obj.handoverPending === true) handoverPending = true
  if (obj.keepDaemonRunning !== undefined) config.keepDaemonRunning = obj.keepDaemonRunning === true
  const remote = obj.remote
  if (remote && typeof remote === 'object' && !Array.isArray(remote)) {
    const r = remote as Record<string, unknown>
    if (typeof r.url === 'string' && r.url) {
      const check = checkRemoteDaemonUrl(r.url)
      if (check.url) config.remote.url = check.url
      else {
        warnings.push('remote.url is not a valid daemon URL; ignored')
        dropped.push(`the remote daemon URL, which is not valid (${check.reason ?? 'not a URL'})`)
      }
    }
    config.remote.allowInsecureHttp = config.remote.url !== null && r.allowInsecureHttp === true
    // An unconfirmed plain-HTTP URL is kept (Settings shows it, a save keeps
    // it) but never used (§9.2): remoteTransportRefusal answers for it at
    // boot and in readRemoteToken, so the token is never sent over it.
    if (config.remote.url && !config.remote.allowInsecureHttp && checkRemoteDaemonUrl(config.remote.url).kind === 'insecure-http') {
      warnings.push('remote.url is plain http to an address that is not loopback or tailnet, and allowInsecureHttp is not set; it is not used until confirmed')
    }
    if (r.token !== undefined && r.token !== null && config.remote.url) {
      if (typeof r.token === 'string' && r.token.startsWith(SAFE_PREFIX)) {
        config.remote.token = r.token
        const paired = readPaired(r.paired)
        if (paired) config.remote.paired = paired
      } else {
        warnings.push('remote.token is not an encrypted (safe:) token; ignored')
        dropped.push('the remote token, which was not stored encrypted')
      }
    }
  }
  if (remote && typeof remote === 'object' && !Array.isArray(remote)) {
    const name = (remote as Record<string, unknown>).name
    if (validRemoteName(name)) config.remote.name = name
    else if (name !== undefined && name !== null) {
      warnings.push('remote.name is not a valid connection name; ignored')
      dropped.push('the saved connection name, which was not valid')
    }
  }
  if (Array.isArray(obj.insecureHttpOrigins)) {
    const origins = obj.insecureHttpOrigins.filter((o): o is string => typeof o === 'string' && remoteUrlOrigin(o) === o).slice(0, MAX_INSECURE_ORIGINS)
    if (origins.length > 0) config.insecureHttpOrigins = origins
  }
  if (Array.isArray(obj.runtimeOrder)) {
    const ids = obj.runtimeOrder.filter((id): id is string => typeof id === 'string' && (id === 'remote' || (id.startsWith('remote:') && validRemoteName(id.slice('remote:'.length)))))
    config.runtimeOrder = [...new Set(ids)].slice(0, MAX_RUNTIME_ORDER)
  }
  return { config, warnings, dropped, modeProblem, wasEmbedded, handoverPending }
}

/**
 * Read the file for boot. Strips a UTF-8 BOM (hand-edited on Windows). A
 * parse failure is handed to `readJsonOrQuarantine`, which moves the file
 * aside or reports that it could not.
 */
function readBootFile(configPath: string): { found: boolean; data: unknown; problem: string | null; writeBlocked: string | null } {
  if (!existsSync(configPath)) return { found: false, data: null, problem: null, writeBlocked: null }
  let raw: string
  try {
    raw = readFileSync(configPath, 'utf-8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code ?? 'unknown error'
    return {
      found: true,
      data: null,
      problem: `the file could not be read (${code}); using the defaults, and Settings → Connections will not overwrite it`,
      writeBlocked: `${configPath} could not be read (${code}). Fix its permissions or delete it, then restart Studio.`,
    }
  }
  try {
    return { found: true, data: JSON.parse(raw.replace(/^\uFEFF/, '')), problem: null, writeBlocked: null }
  } catch {
    const { quarantinedTo, corruptUnpreserved } = readJsonOrQuarantine<unknown>(configPath)
    if (quarantinedTo) {
      return { found: true, data: null, problem: `the file could not be parsed and was moved to ${quarantinedTo}; using the defaults`, writeBlocked: null }
    }
    if (corruptUnpreserved) {
      return {
        found: true,
        data: null,
        problem: `the file could not be parsed or moved aside; using the defaults, and Settings → Connections will not overwrite it`,
        writeBlocked: `${configPath} is corrupt and could not be moved aside. Fix or delete it, then restart Studio.`,
      }
    }
    // Readable on the second read: the file changed in between.
    return { found: true, data: null, problem: `the file changed while it was read; using the defaults`, writeBlocked: `${configPath} changed while Studio read it. Restart Studio.` }
  }
}

/**
 * Read studio-backend.json for this launch. Synchronous and called once,
 * before any IPC handler is registered (D9). With no file it is a single
 * existence check and resolves the defaults with source `default`.
 */
export function resolveBootBackend(configPath: string, env: NodeJS.ProcessEnv, log: Log = console): BootBackend {
  const file = readBootFile(configPath)
  const { config, warnings, dropped, modeProblem, wasEmbedded, handoverPending } = normalizeBackendConfig(file.data)
  if (file.problem) warnings.push(file.problem)
  for (const w of warnings) log.warn(`[Backend] ${configPath}: ${w}`)
  const notices: string[] = []
  if (file.problem) notices.push(`studio-backend.json: ${file.problem}.`)
  if (dropped.length > 0) notices.push(`studio-backend.json: ignored ${dropped.join('; ')}.`)

  const override = env[RETIRED_ENV_OVERRIDE]?.trim()
  if (override) log.warn(`[Backend] Ignoring ${RETIRED_ENV_OVERRIDE}=${JSON.stringify(override)}: Studio always uses the ADF daemon on this computer`)
  if (wasEmbedded) log.log(`[Backend] ${configPath} says embedded (an older Studio): agents run in the ADF daemon now`)
  // An older Studio's remote mode: This computer, with that connection in the runtime set (multi-runtime.md §7.3).
  if (config.mode === 'remote') log.log(`[Backend] ${configPath} says remote (an older Studio): that connection joins the runtime set`)
  const fileProblem = file.found ? (file.problem ?? modeProblem) : null
  return { source: file.found ? 'file' : 'default', wasEmbedded, handoverPending, configPath, config, writeBlocked: file.writeBlocked, notices, dropped, fileProblem }
}

/**
 * What studio-backend.json holds for `config`: still remote mode while the
 * migration of an older Studio's file is pending, and marked (still
 * `embedded`, if it said so) while the handover to the daemon is.
 */
export function backendFileContents(boot: Pick<BootBackend, 'remoteModePending' | 'handoverPending' | 'wasEmbedded'>, config: StudioBackendConfig): Omit<StudioBackendConfig, 'mode'> & { mode: StudioBackendMode; handoverPending?: true } {
  const { remoteModePending: remote, handoverPending } = boot
  return {
    ...config,
    ...(remote ? { mode: 'remote', remote: { ...config.remote, name: remote.name } } : {}),
    ...(handoverPending ? { ...(boot.wasEmbedded ? { mode: 'embedded' } : {}), handoverPending: true } : {}),
  }
}

/**
 * Write the config this launch resolved: on the first launch, after a file
 * that said `embedded`, and after one that could not be used. Returns whether
 * the file was written; logged either way, never throws.
 */
export async function persistBackendConfig(boot: BootBackend, reason: string, log: Log = console): Promise<boolean> {
  if (boot.writeBlocked) return false
  try {
    await mkdir(dirname(boot.configPath), { recursive: true })
    await writeJsonAtomicAsync(boot.configPath, backendFileContents(boot, boot.config))
    log.log(`[Backend] Wrote ${boot.configPath} (${reason})`)
    return true
  } catch (err) {
    log.warn(`[Backend] Could not write ${boot.configPath} (${reason}): ${(err as Error)?.message ?? 'unknown error'}; the next launch tries again`)
    return false
  }
}

/**
 * The saved remote token in plain text, for the daemon client in main only.
 * Null when the transport rule refuses the saved URL (remoteTransportRefusal):
 * the token is never handed out for an address it may not be sent to.
 */
export function readRemoteToken(config: StudioBackendConfig, codec: SecretCodec): string | null {
  if (remoteTransportRefusal(config)) return null
  return config.remote.token ? codec.decrypt(config.remote.token) : null
}

export function toBackendSettingsView(
  config: StudioBackendConfig,
  boot: Pick<BootBackend, 'notices' | 'defaultSwitch' | 'writeBlocked'>,
  codec: SecretCodec,
  daemon: BackendDaemonStatus | null = null,
): BackendSettingsView {
  return {
    // writeBlocked: nothing set here is kept for the next launch.
    active: { notices: [...(boot.notices ?? []), ...(boot.writeBlocked ? [boot.writeBlocked] : [])] },
    remoteUrlProblem: remoteTransportRefusal(config),
    configured: {
      keepDaemonRunning: config.keepDaemonRunning,
      remoteUrl: config.remote.url,
      remoteTokenSaved: config.remote.token !== null,
      allowInsecureHttp: config.remote.allowInsecureHttp,
      remotePaired: config.remote.paired ? { fingerprint: config.remote.paired.fingerprint, name: config.remote.paired.name, label: config.remote.paired.label } : null,
    },
    daemon,
    defaultSwitch: boot.defaultSwitch ?? null,
    encryptionAvailable: codec.available(),
    encryptionUnavailableReason: codec.available() ? null : (codec.unavailableReason?.() ?? null),
  }
}

export type ApplyPatchResult =
  | { ok: true; config: StudioBackendConfig; notices: string[]; changes: string[] }
  | { ok: false; code: BackendSettingsErrorCode; error: string }

function fail(code: BackendSettingsErrorCode, error: string): ApplyPatchResult {
  return { ok: false, code, error }
}

/**
 * Apply a Settings → Connections patch. Pure: returns the next config, or an
 * error the renderer shows as is. `changes` is a token-free summary for the
 * log; `notices` tell the user about side effects of their save.
 *
 * The token is bound to the URL's origin (§9.2: sent only to that origin), so
 * changing the origin without entering a new token removes the saved one.
 */
export function applyBackendPatch(
  current: StudioBackendConfig,
  patch: BackendSettingsPatch,
  /**
   * `paired`: main only, when a pairing saves this URL and token (remote-access.md §9.3); never from the renderer's patch.
   */
  opts: { codec: SecretCodec; paired?: RemotePairedComputer },
): ApplyPatchResult {
  const next: StudioBackendConfig = { ...current, remote: { ...current.remote }, ...(current.insecureHttpOrigins ? { insecureHttpOrigins: [...current.insecureHttpOrigins] } : {}) }
  const notices: string[] = []
  const changes: string[] = []

  // The patch crosses IPC from the renderer: check every field's type first.
  const fieldTypes: Array<[keyof BackendSettingsPatch, 'string' | 'boolean' | 'string|null', BackendSettingsErrorCode]> = [
    ['keepDaemonRunning', 'boolean', 'invalid_patch'],
    ['remoteUrl', 'string|null', 'invalid_url'],
    ['remoteToken', 'string', 'invalid_token'],
    ['clearRemoteToken', 'boolean', 'invalid_patch'],
    ['allowInsecureHttp', 'boolean', 'invalid_patch'],
    ['insecureHttpOrigin', 'string', 'invalid_patch'],
    ['trustInsecureOrigin', 'string', 'invalid_patch'],
  ]
  for (const [field, type, code] of fieldTypes) {
    const value: unknown = patch[field]
    if (value === undefined) continue
    const okType = type === 'string|null' ? value === null || typeof value === 'string' : typeof value === type
    if (!okType) return fail(code, `${field} has the wrong type.`)
  }

  if (patch.trustInsecureOrigin !== undefined) {
    const origin = remoteUrlOrigin(patch.trustInsecureOrigin)
    if (!origin || origin !== patch.trustInsecureOrigin) return fail('invalid_patch', 'trustInsecureOrigin is not an origin.')
    const origins = next.insecureHttpOrigins ?? []
    if (!origins.includes(origin)) {
      next.insecureHttpOrigins = [...origins, origin].slice(-MAX_INSECURE_ORIGINS)
      changes.push(`plain http confirmed for ${origin}`)
    }
  }

  if (patch.keepDaemonRunning !== undefined && patch.keepDaemonRunning !== current.keepDaemonRunning) {
    next.keepDaemonRunning = patch.keepDaemonRunning
    changes.push(`keepDaemonRunning=${next.keepDaemonRunning}`)
  }

  let originChanged = false
  if (patch.remoteUrl !== undefined) {
    const raw = (patch.remoteUrl ?? '').trim()
    if (!raw) {
      if (current.remote.url !== null || current.remote.token !== null) {
        if (current.remote.token !== null) notices.push('The saved token was removed with the URL.')
        next.remote = { url: null, token: null, allowInsecureHttp: false }
        changes.push('remote URL and token removed')
      }
    } else {
      const check = checkRemoteDaemonUrl(raw)
      if (!check.url) return fail('invalid_url', check.reason ?? 'Invalid URL.')
      if (check.url !== current.remote.url) {
        if (remoteUrlOrigin(check.url) !== remoteUrlOrigin(current.remote.url)) {
          originChanged = true
          if (current.remote.token !== null && patch.remoteToken === undefined) {
            notices.push('The saved token was removed because the daemon address changed. Enter the token for the new address.')
            changes.push('remote token removed (origin changed)')
          }
          next.remote.token = null
          next.remote.allowInsecureHttp = false
        }
        next.remote.url = check.url
        changes.push(`remote URL=${check.url}`)
      }
    }
  }

  if (patch.allowInsecureHttp !== undefined) {
    // A confirmation counts only for the origin it names. An earlier one
    // survives only while the origin stays the same, so a stale `true` sent
    // with a new address does not carry over.
    const nextOrigin = remoteUrlOrigin(next.remote.url)
    const fresh = patch.insecureHttpOrigin !== undefined && patch.insecureHttpOrigin === nextOrigin
    const kept = !originChanged && current.remote.allowInsecureHttp
    const allow = patch.allowInsecureHttp && nextOrigin !== null && (fresh || kept)
    if (allow !== next.remote.allowInsecureHttp) changes.push(`allowInsecureHttp=${allow}`)
    next.remote.allowInsecureHttp = allow
  }

  if (patch.clearRemoteToken && next.remote.token !== null) {
    next.remote.token = null
    changes.push('remote token removed')
  }
  // The pairing record belongs to the token: another token, or none, drops it.
  if (next.remote.paired && (next.remote.token === null || patch.remoteToken !== undefined)) delete next.remote.paired

  if (patch.remoteToken !== undefined) {
    const token = patch.remoteToken.trim()
    if (!token || token.length > MAX_TOKEN_LENGTH || !TOKEN_PATTERN.test(token)) {
      return fail('invalid_token', 'The token must be printable characters without spaces.')
    }
    if (!next.remote.url) return fail('token_without_url', 'Enter the daemon URL before the token.')
    if (!opts.codec.available()) {
      return fail('encryption_unavailable', opts.codec.unavailableReason?.() ?? 'The OS keychain is not available, so the token cannot be stored encrypted. It was not saved.')
    }
    try {
      next.remote.token = opts.codec.encrypt(token)
    } catch {
      return fail('encryption_unavailable', 'The token could not be encrypted. It was not saved.')
    }
    changes.push('remote token saved')
    if (opts.paired) {
      next.remote.paired = { ...opts.paired }
      changes.push(`paired with ${opts.paired.name} (${opts.paired.fingerprint})`)
    }
  }

  // Only a save that touches the remote fields is checked, so an unrelated
  // save (keepDaemonRunning) is never blocked by the stored URL.
  const touchesRemote = patch.remoteUrl !== undefined || patch.remoteToken !== undefined || patch.allowInsecureHttp !== undefined
  const unconfirmedHttp = !!next.remote.url && !next.remote.allowInsecureHttp && checkRemoteDaemonUrl(next.remote.url).kind === 'insecure-http'
  // Withdrawing the confirmation of the saved address is allowed (W0-E
  // follow-up): the URL and token stay saved but are not used until the
  // user confirms again or changes the address.
  const withdrawn = unconfirmedHttp && current.remote.allowInsecureHttp && next.remote.url === current.remote.url
    && patch.allowInsecureHttp === false && patch.remoteToken === undefined
  if (withdrawn) {
    notices.push(`Studio will not send the token to ${next.remote.url} until you confirm plain http for it again.`)
  } else if (touchesRemote && unconfirmedHttp) {
    return fail('insecure_url_unconfirmed', 'This http:// address is not loopback or a tailnet address. Confirm that you trust this network, or use https://.')
  }
  return { ok: true, config: next, notices, changes }
}

export interface BackendSettingsStore {
  get(): BackendSettingsView
  set(patch: BackendSettingsPatch): Promise<BackendSettingsSaveResult>
  /** Main only: save the URL and token a pairing returned, with the paired computer (remote-access.md §9.3). */
  savePairing(patch: Pick<BackendSettingsPatch, 'remoteUrl' | 'remoteToken' | 'allowInsecureHttp' | 'insecureHttpOrigin'>, paired: RemotePairedComputer): Promise<BackendSettingsSaveResult>
  /** Current config (main only; holds the encrypted token). */
  config(): StudioBackendConfig
  /**
   * Save the order of the remote runtimes (multi-runtime.md §3.1). Written
   * only when it differs from the saved one; never throws (a failed write is
   * logged and the order stays in memory for this launch).
   */
  setRuntimeOrder(order: readonly string[]): Promise<boolean>
}

/**
 * Settings → Connections state for one Studio process. Studio main is the only
 * writer of `studio-backend.json` (§4.2), so the boot read stays the source
 * of truth and saves go straight to disk. Saves are serialized.
 */
export function createBackendSettingsStore(deps: {
  boot: BootBackend
  codec: SecretCodec
  log?: Log
  /** The daemon line of the view (daemon mode). */
  daemonStatus?: () => BackendDaemonStatus | null
  /** keepDaemonRunning was saved with a new value (the running session follows it). */
  onKeepDaemonRunningChange?: (keep: boolean) => void
}): BackendSettingsStore {
  const log = deps.log ?? console
  let current = deps.boot.config
  let queue: Promise<unknown> = Promise.resolve()
  /** Fields the boot read ignored: the first write leaves them out of the file, and that save says so. */
  let droppedUnwritten = [...(deps.boot.dropped ?? [])]

  const view = (): BackendSettingsView => toBackendSettingsView(current, deps.boot, deps.codec, deps.daemonStatus?.() ?? null)

  const save = async (patch: BackendSettingsPatch, paired?: RemotePairedComputer): Promise<BackendSettingsSaveResult> => {
    if (deps.boot.writeBlocked) return { ok: false, code: 'file_unreadable', error: deps.boot.writeBlocked }
    const previous = current
    const result = applyBackendPatch(current, patch, { codec: deps.codec, ...(paired ? { paired } : {}) })
    if (!result.ok) return result
    if (result.changes.length > 0) {
      if (droppedUnwritten.length > 0) {
        result.notices.push(`studio-backend.json no longer holds ${droppedUnwritten.join('; ')}.`)
        log.log(`[Backend] This save leaves out what the boot read ignored: ${droppedUnwritten.join('; ')}`)
      }
      try {
        await mkdir(dirname(deps.boot.configPath), { recursive: true })
        await writeJsonAtomicAsync(deps.boot.configPath, backendFileContents(deps.boot, result.config))
      } catch (err) {
        log.warn(`[Backend] Could not write ${deps.boot.configPath}: ${(err as Error)?.message ?? 'unknown error'}`)
        return { ok: false, code: 'write_failed', error: `Could not save ${deps.boot.configPath}.` }
      }
      current = result.config
      droppedUnwritten = []
      log.log(`[Backend] Settings → Connections saved: ${result.changes.join(', ')}`)
    }
    if (result.config.keepDaemonRunning !== previous.keepDaemonRunning) deps.onKeepDaemonRunningChange?.(result.config.keepDaemonRunning)
    return { ok: true, view: view(), notices: result.notices }
  }

  return {
    get: view,
    set: (patch) => {
      const run = queue.then(() => save(patch))
      queue = run.catch(() => {})
      return run
    },
    savePairing: (patch, paired) => {
      const { remoteUrl, remoteToken, allowInsecureHttp, insecureHttpOrigin } = patch
      const run = queue.then(() => save({ remoteUrl, remoteToken, allowInsecureHttp, insecureHttpOrigin }, paired))
      queue = run.catch(() => {})
      return run
    },
    setRuntimeOrder: (order) => {
      const run = queue.then(async () => {
        const next = [...order]
        if ((current.runtimeOrder ?? []).join('\n') === next.join('\n') && (current.runtimeOrder !== undefined || next.length === 0)) return false
        if (deps.boot.writeBlocked) {
          log.warn(`[Backend] The runtime order is not saved: ${deps.boot.writeBlocked}`)
          return false
        }
        const config: StudioBackendConfig = { ...current, runtimeOrder: next }
        try {
          await mkdir(dirname(deps.boot.configPath), { recursive: true })
          await writeJsonAtomicAsync(deps.boot.configPath, backendFileContents(deps.boot, config))
        } catch (err) {
          log.warn(`[Backend] Could not save the runtime order to ${deps.boot.configPath}: ${(err as Error)?.message ?? 'unknown error'}`)
          return false
        }
        current = config
        if (droppedUnwritten.length > 0) log.log(`[Backend] Saving the runtime order left out what the boot read ignored: ${droppedUnwritten.join('; ')}`)
        log.log(`[Backend] Runtime order saved: ${next.length ? next.join(', ') : '(none)'}`)
        return true
      })
      queue = run.catch(() => {})
      return run
    },
    config: () => current,
  }
}
