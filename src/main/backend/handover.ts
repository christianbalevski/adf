/**
 * The boot handover into the ADF daemon (design daemon-backend.md §11, §11.1,
 * §4.3, §5.3).
 *
 * Studio 0.7.x, and 0.8.x while it ran agents itself, kept state the daemon
 * cannot read. At boot Studio MOVES it, so exactly one live copy exists:
 *
 * | Item              | From → to                                             |
 * |-------------------|-------------------------------------------------------|
 * | Client settings   | adf-settings.json → studio-client-settings.json       |
 * | ChatGPT / Grok    | `<provider>/auth.json` (safeStorage) → `auth.daemon.json` (credential-cipher) |
 * | App MCP OAuth     | `mcpOauthCredentials` (safeStorage) → the daemon's secret backend (DaemonAppOAuthStore) |
 * | Runtime identity  | keychain `studio-runtime:<scope>` written (Studio keeps its own copy) |
 *
 * Refresh tokens rotate: a copy left behind is invalidated the first time
 * the other side refreshes, which is why these are moves and not copies.
 *
 * Every move is idempotent and resumable: write the destination, verify it,
 * then delete the source. A crash at any point leaves at least one complete
 * copy, and the next run finishes the move. The handover runs at Studio's
 * boot, before any backend handler or daemon is started. Once everything
 * moved it finds nothing to do.
 *
 * `<userData>/studio-handover.json` (HandoverMarker) records what moved, and
 * which sign-ins the daemon had of its own before it. Studio 0.8.x reads the
 * same file to move the sign-ins back when the user downgrades and chooses
 * Inside Studio, so its format must not change. A corrupt marker moves no
 * credential at all.
 *
 * Electron-free: Studio main injects safeStorage (`studioSecrets`), the
 * keychain the daemon reads (`daemonSecrets`) and the account-conflict
 * dialog. Never logs a secret value.
 */

import { promises as fsp } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { dirname, join } from 'node:path'
import { CLIENT_SETTINGS_KEYS } from '../../shared/constants/client-settings-keys'
import type { AlfAttestation } from '../../shared/types/adf-v02.types'
import { deriveOwnerIdentity } from '../crypto/mnemonic-identity'
import { createAttestation, verifyAttestation } from '../services/attestation.service'
import { DaemonAppOAuthStore, daemonAppOAuthAccount, MCP_OAUTH_SETTINGS_KEY } from '../services/mcp-oauth-store'
import type { McpOAuthRecord } from '../services/mcp-oauth.types'
import { OWNER_MNEMONIC_ACCOUNT, type SecretBackend } from '../services/owner-secret-store'
import { settingsScope } from '../services/provider-key-store'
import { DAEMON_TOKEN_FILENAME } from '../daemon/daemon-token'
import { LOCAL_PROOF_FILENAME } from '../daemon/local-access'
import { writeJsonAtomicAsync } from '../utils/atomic-json'
import {
  serializeStudioRuntimeEntry,
  studioRuntimeAccount,
  studioRuntimeScope,
  verifyStudioRuntimeEntry,
  type StudioRuntimeEntryInput,
} from '../daemon/studio-runtime-entry'

const HANDOVER_MARKER_FILE = 'studio-handover.json'
const CLIENT_FILE = 'studio-client-settings.json'
const STUDIO_TOKEN_FILE = 'auth.json'
export const DAEMON_TOKEN_FILE = 'auth.daemon.json'
/**
 * A session the accounts-conflict dialog did not keep, for one restore
 * (credential-cipher, as auth.daemon.json): `auth.replaced.<time>.json`, one
 * file per set-aside session, so a second conflict never overwrites the
 * first. Each is deleted after REPLACED_TOKEN_MAX_AGE_DAYS
 * (sweepReplacedSessions, every handover) or at the next sign-in to its
 * account (subscription-token-store signedIn). The pattern also matches the
 * single `auth.replaced.json` of earlier builds. One file per provider and
 * account: setting aside an account that already has one (a handover re-run
 * after a crash, or a later conflict over it) replaces that file.
 */
export const REPLACED_TOKEN_PATTERN = /^auth\.replaced(\.[\w-]+)?\.json$/
export const REPLACED_TOKEN_MAX_AGE_DAYS = 30

/**
 * Where `dropped` is set aside in `dir`: the file already holding a session of
 * its account, else a new file named by the time (never another existing one).
 */
async function replacedTokenPath(dir: string, dropped: SessionTokens, decrypt: (stored: string) => string | null): Promise<string> {
  const names = await fsp.readdir(dir).catch(() => [] as string[])
  for (const name of names.filter((n) => REPLACED_TOKEN_PATTERN.test(n)).sort()) {
    const raw = await readText(join(dir, name))
    let saved: SessionTokens | null = null
    try { saved = raw === null ? null : parseTokens(decrypt(raw)) } catch { /* unreadable: not this account's */ }
    if (saved && (saved.refresh_token === dropped.refresh_token || (!!dropped.account_id && saved.account_id === dropped.account_id))) return join(dir, name)
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  for (let n = 0; ; n++) {
    const path = join(dir, `auth.replaced.${stamp}${n ? `-${n}` : ''}.json`)
    try {
      await fsp.access(path)
    } catch {
      return path
    }
  }
}
const SAFE_PREFIX = 'safe:'
const AES_GCM_PREFIX = 'aesgcm:'

export type HandoverItemId = 'client-settings' | 'chatgpt' | 'grok' | 'mcp-oauth' | 'runtime-identity' | 'owner-phrase' | 'handover-record'

export type HandoverOutcome =
  /** The item now lives at the destination only. */
  | 'moved'
  /** Written (runtime identity entry, owner phrase mirror). */
  | 'written'
  /** Nothing to do: already where it belongs, or absent from a store that was read. */
  | 'unchanged'
  /** Left where it is; `pending` says whether a later start retries. */
  | 'kept'
  /** The move failed; the source is untouched and the next start retries. */
  | 'failed'

export interface HandoverItemResult {
  id: HandoverItemId
  label: string
  outcome: HandoverOutcome
  /** One sentence for the log and the summary dialog. Never contains a secret. */
  detail: string
  /** Not done: the source is kept and the next start retries. */
  pending?: boolean
  /**
   * The source cannot be decrypted now (a locked or refused keychain, or one of another computer). Every start tries
   * again, but only the first-launch notice says so: it may never succeed, so it is no warning at each start.
   */
  unreadable?: boolean
}

export interface HandoverReport {
  items: HandoverItemResult[]
  /** True when anything was written (the daemon then reloads its stores). */
  changed: boolean
  /** True when an item failed or is pending: the summary dialog shows it as a warning. */
  failed: boolean
}

/** The `safe:` format of Studio's settings secrets and auth.json (Electron safeStorage). */
export interface StudioSecretCodec {
  available(): boolean
  /** Null when this value cannot be decrypted here. */
  decrypt(stored: string): string | null
}

/** The daemon's at-rest cipher for auth.daemon.json (utils/credential-cipher.ts). */
export interface DaemonTokenCipher {
  encrypt(plain: string): string
  decrypt(raw: string): string | null
}

export interface SessionTokens {
  access_token: string
  refresh_token: string
  expires_at: number
  account_id: string
}

type SubscriptionId = 'chatgpt' | 'grok'

/** Both sides hold a session of one provider for different accounts (§11 accounts conflict). */
export interface SessionConflict {
  provider: SubscriptionId
  label: string
  studio: { account: string; expiresAt: number }
  daemon: { account: string; expiresAt: number }
  /** The folder where the session not kept is saved, encrypted, for one restore (auth.replaced.<time>.json; the report names the file). */
  replacedDir: string
}

export interface HandoverDeps {
  userDataDir: string
  /** adf-settings.json: Studio's settings file, which the local daemon uses too. */
  settingsPath: string
  studioSecrets: StudioSecretCodec
  daemonCipher: DaemonTokenCipher
  /**
   * The secret store the local daemon reads: the OS keychain (or the test
   * keychain seam). Null when the daemon cannot share one with Studio (no
   * keychain, ADF_KEYCHAIN=0, or ADF_SECRET_STORE=file): then the runtime
   * identity and app MCP sign-ins stay with Studio (§5.3.1 fallback).
   */
  daemonSecrets: Pick<SecretBackend, 'get' | 'set' | 'delete' | 'isUnlocked'> | null
  /** Why `daemonSecrets` is null, for the dialog and the log. */
  daemonSecretsUnavailable?: string
  /** Which session to keep when both sides hold one for different accounts. Default: Studio's. */
  chooseSession?: (conflict: SessionConflict) => Promise<'studio' | 'daemon'>
  log?: (line: string) => void
  /** Tests: runs after a destination was written and verified, before its source is deleted. */
  beforeSourceDelete?: (id: HandoverItemId) => void | Promise<void>
}

type Json = Record<string, unknown>

const SUBSCRIPTIONS = [
  { id: 'chatgpt', dir: 'chatgpt-subscription', label: 'ChatGPT session' },
  { id: 'grok', dir: 'grok-subscription', label: 'Grok session' },
] as const

const CLIENT_KEYS: ReadonlySet<string> = new Set(CLIENT_SETTINGS_KEYS)

// --- files --------------------------------------------------------------------

async function readText(path: string): Promise<string | null> {
  try {
    return await fsp.readFile(path, 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/** A JSON object file; null when absent. Throws on a corrupt file: a handover never overwrites what it cannot read. */
async function readJsonObject(path: string): Promise<Json | null> {
  const raw = await readText(path)
  if (raw === null) return null
  const parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${path} is not a JSON object`)
  return parsed as Json
}

async function fingerprint(path: string): Promise<string> {
  try {
    const s = await fsp.stat(path)
    return `${s.mtimeMs}:${s.size}`
  } catch {
    return 'absent'
  }
}

/**
 * Read-modify-write of a JSON settings file another process (a running
 * daemon) may also write: the write happens only when the file is unchanged
 * since it was read, else the change is re-applied to the new contents.
 * `mutate` returns false when nothing changes.
 */
async function updateJsonFile(path: string, mutate: (data: Json) => boolean): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const before = await fingerprint(path)
    const data = (await readJsonObject(path)) ?? {}
    if (!mutate(data)) return false
    if (await fingerprint(path) !== before) continue
    await fsp.mkdir(dirname(path), { recursive: true })
    await writeJsonAtomicAsync(path, data)
    return true
  }
  throw new Error(`${path} kept changing while Studio updated it`)
}

/** Atomic write of a token file, readable by the user only (as subscription-token-store writes it). */
async function writeTokenFile(path: string, value: string): Promise<void> {
  await fsp.mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.handover.tmp`
  await fsp.writeFile(tmp, value, { mode: 0o600 })
  await fsp.rename(tmp, path)
}

async function unlinkIfExists(path: string): Promise<void> {
  try {
    await fsp.unlink(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}

// --- marker -------------------------------------------------------------------

export type CredentialHolder = 'studio' | 'daemon'

interface SignIns {
  /** account_id per subscription */
  sessions: Partial<Record<SubscriptionId, string>>
  /** MCP server URLs */
  mcpServers: string[]
}

export interface HandoverMarker {
  v: 2
  holder: CredentialHolder
  updatedAt: string
  /** Studio wrote into the daemon's keychain (false: there was none it could share). */
  keychainUsed: boolean
  /** What Studio moved into the daemon's stores. */
  moved: SignIns
  /** The daemon's own sign-ins before the first move. */
  daemonOwn: SignIns
  /**
   * The daemon's MCP store could not be read when `daemonOwn` was recorded
   * (no keychain opened, or locked) while a daemon had already run on these
   * settings: its own MCP sign-ins are unknown. Without such a daemon the store cannot
   * exist, and its own sign-ins are known to be none.
   */
  daemonOwnMcpUnknown?: boolean
  /** Written by Studio 0.8.x when the marker was missing and Studio's runtime entry was found: what was moved is unknown. */
  reconstructed?: boolean
}

export type MarkerState =
  | { state: 'absent' }
  | { state: 'corrupt'; detail: string }
  | { state: 'ok'; marker: HandoverMarker }

const emptySignIns = (): SignIns => ({ sessions: {}, mcpServers: [] })

/** Whether the daemon's own MCP sign-ins are unknown (`daemonOwnMcpUnknown`). */
function daemonOwnMcpUnknown(marker: HandoverMarker | null): boolean {
  return marker?.daemonOwnMcpUnknown === true
}

/**
 * A daemon has run on these settings: it writes `daemon-token` (unless
 * ADF_DAEMON_TOKEN is set) and `daemon-local-proof[-port]` beside the
 * settings file at every start. Without either, its MCP store cannot exist.
 */
async function daemonRanOnSettings(settingsPath: string): Promise<boolean> {
  try {
    return (await fsp.readdir(dirname(settingsPath))).some((name) => name === DAEMON_TOKEN_FILENAME || name.startsWith(LOCAL_PROOF_FILENAME))
  } catch {
    return false
  }
}

function handoverMarkerPath(userDataDir: string): string {
  return join(userDataDir, HANDOVER_MARKER_FILE)
}

function parseSignIns(raw: unknown): SignIns | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as { sessions?: unknown; mcpServers?: unknown }
  const sessions: SignIns['sessions'] = {}
  if (r.sessions && typeof r.sessions === 'object') {
    for (const id of ['chatgpt', 'grok'] as const) {
      const v = (r.sessions as Record<string, unknown>)[id]
      if (typeof v === 'string') sessions[id] = v
    }
  }
  const mcpServers = Array.isArray(r.mcpServers) ? r.mcpServers.filter((u): u is string => typeof u === 'string') : []
  return { sessions, mcpServers }
}

export async function readHandoverMarker(userDataDir: string): Promise<MarkerState> {
  const path = handoverMarkerPath(userDataDir)
  let data: Json | null
  try {
    data = await readJsonObject(path)
  } catch (err) {
    return { state: 'corrupt', detail: `${path} cannot be read (${errorText(err)})` }
  }
  if (!data) return { state: 'absent' }
  if (data.holder !== 'daemon' && data.holder !== 'studio') return { state: 'corrupt', detail: `${path} names no credential holder` }
  if (data.v === 1) {
    // Development builds of W4-A: no record of what moved; the daemon held nothing of its own then.
    return { state: 'ok', marker: { v: 2, holder: data.holder, updatedAt: String(data.updatedAt ?? ''), keychainUsed: true, moved: emptySignIns(), daemonOwn: emptySignIns() } }
  }
  const moved = parseSignIns(data.moved)
  const daemonOwn = parseSignIns(data.daemonOwn)
  if (data.v !== 2 || !moved || !daemonOwn || typeof data.keychainUsed !== 'boolean') return { state: 'corrupt', detail: `${path} is not a handover record this Studio reads` }
  return { state: 'ok', marker: { v: 2, holder: data.holder, updatedAt: String(data.updatedAt ?? ''), keychainUsed: data.keychainUsed, moved, daemonOwn, ...(data.daemonOwnMcpUnknown === true ? { daemonOwnMcpUnknown: true } : {}), ...(data.reconstructed === true ? { reconstructed: true } : {}) } }
}

async function writeMarker(userDataDir: string, marker: HandoverMarker): Promise<void> {
  await fsp.mkdir(userDataDir, { recursive: true })
  await writeJsonAtomicAsync(handoverMarkerPath(userDataDir), { ...marker, updatedAt: new Date().toISOString() })
}

// --- helpers --------------------------------------------------------------------

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Studio's settings secret: `safe:` decrypted, a plain (legacy, no-keychain) value as is. */
function studioSecret(deps: HandoverDeps, settings: Json, key: string): string | null {
  const raw = settings[key]
  if (typeof raw !== 'string' || raw === '') return null
  return raw.startsWith(SAFE_PREFIX) ? deps.studioSecrets.decrypt(raw) : raw
}

function parseTokens(text: string | null): SessionTokens | null {
  if (!text) return null
  try {
    const parsed = JSON.parse(text) as Partial<SessionTokens>
    return typeof parsed.refresh_token === 'string' && typeof parsed.access_token === 'string' ? parsed as SessionTokens : null
  } catch {
    return null
  }
}

/** The account a session belongs to, for the conflict dialog: the e-mail in the access token when there is one, else the account id. */
function sessionAccountLabel(tokens: SessionTokens): string {
  try {
    const payload = JSON.parse(Buffer.from(tokens.access_token.split('.')[1] ?? '', 'base64url').toString('utf-8')) as Record<string, unknown>
    const profile = payload['https://api.openai.com/profile'] as { email?: unknown } | undefined
    const email = typeof payload.email === 'string' ? payload.email : typeof profile?.email === 'string' ? profile.email : null
    if (email) return email
  } catch { /* not a JWT */ }
  return tokens.account_id || 'unknown account'
}

/**
 * The two sides of an accounts conflict, told apart. One email can hold two
 * accounts (a ChatGPT login's personal and team workspaces have their own
 * account ids), and an older build may not have recorded the id at all: the
 * email alone would show the same name twice.
 */
export function conflictAccountLabels(studio: SessionTokens, daemon: SessionTokens): [string, string] {
  const a = sessionAccountLabel(studio)
  const b = sessionAccountLabel(daemon)
  if (a !== b) return [a, b]
  const id = (tokens: SessionTokens): string => tokens.account_id ? `account ${tokens.account_id}` : 'no account id recorded'
  return [`${a} (${id(studio)})`, `${b} (${id(daemon)})`]
}

function decryptStudioToken(deps: HandoverDeps, raw: string): string | null {
  if (raw.startsWith(SAFE_PREFIX)) return deps.studioSecrets.decrypt(raw)
  // Studio falls back to the key-file cipher without safeStorage; plaintext is a pre-split legacy file.
  return raw.startsWith(AES_GCM_PREFIX) ? deps.daemonCipher.decrypt(raw) : raw
}

async function readDaemonTokens(deps: HandoverDeps, sub: (typeof SUBSCRIPTIONS)[number]): Promise<{ raw: string | null; tokens: SessionTokens | null }> {
  const raw = await readText(join(deps.userDataDir, sub.dir, DAEMON_TOKEN_FILE))
  return { raw, tokens: raw === null ? null : parseTokens(deps.daemonCipher.decrypt(raw)) }
}

// --- client settings --------------------------------------------------------------

async function moveClientSettings(deps: HandoverDeps): Promise<HandoverItemResult> {
  const label = 'Client settings'
  const clientPath = join(deps.userDataDir, CLIENT_FILE)
  const result = (outcome: HandoverOutcome, detail: string): HandoverItemResult => ({ id: 'client-settings', label, outcome, detail })

  const settings = (await readJsonObject(deps.settingsPath)) ?? {}
  const moving = Object.fromEntries(Object.entries(settings).filter(([key]) => CLIENT_KEYS.has(key)))
  const keys = Object.keys(moving)
  if (keys.length === 0) return result('unchanged', `no client keys in ${deps.settingsPath}`)
  const client = (await readJsonObject(clientPath)) ?? {}
  // adf-settings.json holds the newer value of every key it has (a Studio
  // that ran agents itself wrote it last). A client file left by an earlier build's one-time
  // seed only contributes keys the settings file does not hold.
  const stale = keys.filter((key) => key in client && !isDeepStrictEqual(client[key], moving[key]))
  const merged = { ...client, ...moving }
  await fsp.mkdir(deps.userDataDir, { recursive: true })
  await writeJsonAtomicAsync(clientPath, merged)
  const written = (await readJsonObject(clientPath)) ?? {}
  const wrong = keys.filter((key) => !isDeepStrictEqual(written[key], merged[key]))
  if (wrong.length > 0) return result('failed', `${CLIENT_FILE} does not hold ${wrong.join(', ')} after the write; ${deps.settingsPath} kept`)
  await deps.beforeSourceDelete?.('client-settings')
  await updateJsonFile(deps.settingsPath, (data) => {
    let changed = false
    for (const key of keys) if (key in data) { delete data[key]; changed = true }
    return changed
  })
  return result('moved', `${keys.length} keys moved from ${deps.settingsPath} into ${CLIENT_FILE}${stale.length ? ` (older values of ${stale.join(', ')} in ${CLIENT_FILE} replaced)` : ''}`)
}

// --- ChatGPT / Grok -----------------------------------------------------------------

interface SessionMove {
  item: HandoverItemResult
  /** Studio's account, when it moved to the daemon. */
  movedAccount?: string
}

async function moveSubscription(
  sub: (typeof SUBSCRIPTIONS)[number],
  deps: HandoverDeps,
  marker: HandoverMarker | null,
): Promise<SessionMove> {
  const dir = join(deps.userDataDir, sub.dir)
  const studioPath = join(dir, STUDIO_TOKEN_FILE)
  const daemonPath = join(dir, DAEMON_TOKEN_FILE)
  const result = (outcome: HandoverOutcome, detail: string, pending = false): SessionMove => ({ item: { id: sub.id, label: sub.label, outcome, detail, ...(pending ? { pending } : {}) } })
  const studioRaw = await readText(studioPath)
  if (studioRaw === null) return result('unchanged', 'no session to move')
  const studio = parseTokens(decryptStudioToken(deps, studioRaw))
  if (!studio && studioRaw.startsWith(SAFE_PREFIX)) {
    const { item } = result('kept', `${studioPath} cannot be decrypted (is the OS keychain locked?); left in place. Unlock the keychain and restart Studio, or sign in again in Settings → Providers`)
    return { item: { ...item, unreadable: true } }
  }
  if (!studio) {
    return result('kept', `${studioPath} cannot be read here; left in place. Sign out there (or delete it) if it is no longer needed.`)
  }
  const { tokens: daemon } = await readDaemonTokens(deps, sub)

  let keep: SessionTokens = studio
  let note = ''
  if (daemon && daemon.refresh_token !== studio.refresh_token) {
    if (daemon.account_id && daemon.account_id === studio.account_id) {
      if (marker?.daemonOwn.sessions[sub.id] === daemon.account_id) {
        // The daemon signed in to this account itself before the first move:
        // two independent logins, two refresh-token families, both valid. The
        // daemon uses its own; Studio's file stays where it is.
        return result('kept', `Studio and the daemon are each signed in to ${sessionAccountLabel(studio)} on their own; the daemon uses its session, and Studio's stays in ${studioPath}`)
      }
      // One account, two token sets of one family (a move resumed after the
      // other side refreshed): the more recently refreshed one is current.
      // The other is saved once anyway, in case it was a separate login.
      keep = daemon.expires_at > studio.expires_at ? daemon : studio
      const dropped = keep === studio ? daemon : studio
      const replacedPath = await replacedTokenPath(dir, dropped, (stored) => deps.daemonCipher.decrypt(stored))
      await writeTokenFile(replacedPath, deps.daemonCipher.encrypt(JSON.stringify(dropped)))
      note = `; both sides held ${sessionAccountLabel(studio)}, the more recently refreshed session kept (the other saved encrypted in ${replacedPath})`
    } else {
      const [studioAccount, daemonAccount] = conflictAccountLabels(studio, daemon)
      const conflict: SessionConflict = {
        provider: sub.id,
        label: sub.label,
        studio: { account: studioAccount, expiresAt: studio.expires_at },
        daemon: { account: daemonAccount, expiresAt: daemon.expires_at },
        replacedDir: dir,
      }
      const choice = deps.chooseSession ? await deps.chooseSession(conflict) : 'studio'
      keep = choice === 'studio' ? studio : daemon
      const dropped = keep === studio ? daemon : studio
      // The account not kept is saved, encrypted with the daemon's cipher (the format of auth.daemon.json), once per account.
      const replacedPath = await replacedTokenPath(dir, dropped, (stored) => deps.daemonCipher.decrypt(stored))
      await writeTokenFile(replacedPath, deps.daemonCipher.encrypt(JSON.stringify(dropped)))
      note = `; both sides were signed in (Studio: ${conflict.studio.account}, daemon: ${conflict.daemon.account}); kept ${keep === studio ? studioAccount : daemonAccount}, signed out ${dropped === studio ? studioAccount : daemonAccount} (saved encrypted in ${replacedPath}: stop the daemon and rename it to ${DAEMON_TOKEN_FILE} to use that account in the daemon)`
    }
  }

  if (!daemon || daemon.refresh_token !== keep.refresh_token) {
    await writeTokenFile(daemonPath, deps.daemonCipher.encrypt(JSON.stringify(keep)))
    const { tokens: back } = await readDaemonTokens(deps, sub)
    if (!back || back.refresh_token !== keep.refresh_token) {
      return result('failed', `${daemonPath} did not read back after the write; ${studioPath} kept`, true)
    }
  }
  await deps.beforeSourceDelete?.(sub.id)
  await unlinkIfExists(studioPath)
  // Recorded as moved only when Studio's own session went over (a conflict won by the daemon's session leaves it the daemon's).
  return { item: { id: sub.id, label: sub.label, outcome: 'moved', detail: `${sessionAccountLabel(keep)} moved from ${studioPath} to ${daemonPath}${note}` }, ...(keep === studio ? { movedAccount: keep.account_id } : {}) }
}

// --- app-level MCP OAuth --------------------------------------------------------------

function newerRecord(a: McpOAuthRecord | undefined, b: McpOAuthRecord | undefined): McpOAuthRecord | undefined {
  if (!a) return b
  if (!b) return a
  return (b.updatedAt ?? 0) > (a.updatedAt ?? 0) ? b : a
}

/** The daemon's app-level MCP store, on the canonical scope (the studio-runtime entry's), legacy records adopted. */
function daemonOAuthStore(deps: HandoverDeps): DaemonAppOAuthStore | null {
  if (!deps.daemonSecrets) return null
  const store = new DaemonAppOAuthStore(deps.daemonSecrets, daemonAppOAuthAccount(studioRuntimeScope(deps.settingsPath)))
  try { store.adoptLegacyAccount(daemonAppOAuthAccount(settingsScope(deps.settingsPath))) } catch { /* the daemon adopts them at its boot */ }
  return store
}

interface McpMove {
  item: HandoverItemResult
  movedUrls?: string[]
}

async function moveMcpOAuth(deps: HandoverDeps): Promise<McpMove> {
  const label = 'MCP sign-ins'
  const result = (outcome: HandoverOutcome, detail: string): McpMove => ({ item: { id: 'mcp-oauth', label, outcome, detail } })
  const store = daemonOAuthStore(deps)
  const settings = (await readJsonObject(deps.settingsPath)) ?? {}
  const rawStudio = settings[MCP_OAUTH_SETTINGS_KEY]
  const studioText = studioSecret(deps, settings, MCP_OAUTH_SETTINGS_KEY)
  let studioBlob: Record<string, McpOAuthRecord> = {}
  if (studioText) {
    try { studioBlob = JSON.parse(studioText) as Record<string, McpOAuthRecord> } catch { studioBlob = {} }
  }
  if (rawStudio === undefined) return result('unchanged', 'no app-level MCP sign-ins in Studio')
  if (studioText === null) return result('kept', `${MCP_OAUTH_SETTINGS_KEY} cannot be decrypted here; left in Studio's settings`)
  if (!store) return result('kept', `left in Studio: ${deps.daemonSecretsUnavailable ?? 'the daemon has no keychain Studio can write'}; agents keep their own sealed copies`)
  if (!store.available()) return result('kept', 'left in Studio: the daemon\'s secret store is locked')
  const existing = store.exportBlob()
  const urls = Object.keys(studioBlob)
  for (const url of urls) {
    const winner = newerRecord(studioBlob[url], existing[url])
    if (winner && !isDeepStrictEqual(winner, existing[url])) store.importBlob({ [url]: winner })
  }
  const after = store.exportBlob()
  const missing = urls.filter((url) => !after[url])
  if (missing.length > 0) return result('failed', `the daemon's store does not hold ${missing.length} of ${urls.length} servers after the write; Studio's copy kept`)
  await deps.beforeSourceDelete?.('mcp-oauth')
  await updateJsonFile(deps.settingsPath, (data) => {
    if (!(MCP_OAUTH_SETTINGS_KEY in data)) return false
    delete data[MCP_OAUTH_SETTINGS_KEY]
    return true
  })
  return { item: { id: 'mcp-oauth', label, outcome: urls.length > 0 ? 'moved' : 'unchanged', detail: `${urls.length} server sign-in(s) moved into the daemon's secret store` }, movedUrls: urls }
}

// --- runtime identity -----------------------------------------------------------------

export interface RuntimeEntrySync {
  outcome: 'written' | 'unchanged' | 'skipped' | 'failed'
  detail: string
}

/**
 * Write (or rewrite) the `studio-runtime:<scope>` keychain entry from
 * Studio's settings (§5.3.1), with `serializeStudioRuntimeEntry` and nothing
 * else. When the stored delegation is not signed by the current owner (an
 * owner switch, a restore), it is re-signed with the owner phrase when one is
 * at hand. Unchanged values are
 * not rewritten. Also used after an owner import.
 */
export async function syncStudioRuntimeEntry(deps: HandoverDeps, opts: { ownerPhrase?: string | null } = {}): Promise<RuntimeEntrySync> {
  if (!deps.daemonSecrets) return { outcome: 'skipped', detail: deps.daemonSecretsUnavailable ?? 'no keychain the daemon can read' }
  const settings = (await readJsonObject(deps.settingsPath)) ?? {}
  const ownerDid = typeof settings.ownerDid === 'string' ? settings.ownerDid : null
  const runtimeDid = typeof settings.runtimeDid === 'string' ? settings.runtimeDid : null
  const runtimeEncPublicKey = typeof settings.runtimeEncPublicKey === 'string' ? settings.runtimeEncPublicKey : null
  const runtimePrivateKey = studioSecret(deps, settings, 'runtimePrivateKey')
  const runtimeEncPrivateKey = studioSecret(deps, settings, 'runtimeEncPrivateKey')
  if (!ownerDid || !runtimeDid || !runtimeEncPublicKey || !runtimePrivateKey || !runtimeEncPrivateKey) {
    return { outcome: 'skipped', detail: 'Studio has no complete runtime identity yet; the daemon uses its own runtime' }
  }
  const account = studioRuntimeAccount(studioRuntimeScope(deps.settingsPath))
  const current = deps.daemonSecrets.get(account)
  let delegation = settings.runtimeDelegation as AlfAttestation | undefined
  const valid = !!delegation && delegation.issuer === ownerDid && verifyAttestation(delegation, { expectedSubject: runtimeDid })
  if (!valid && current) {
    // A delegation re-signed earlier (Studio's settings keep the old one):
    // keep the entry while it verifies and carries Studio's current keys.
    const existing = verifyStudioRuntimeEntry(current, { ownerDid, runtimeDid, runtimeEncPublicKey })
    if (existing.ok && existing.runtime.runtimePrivateKeyB64 === runtimePrivateKey && existing.runtime.runtimeEncPrivateKeyB64 === runtimeEncPrivateKey) {
      return { outcome: 'unchanged', detail: `keychain entry ${account} is current` }
    }
  }
  if (!valid) {
    const phrase = opts.ownerPhrase ?? studioSecret(deps, settings, 'ownerMnemonic') ?? deps.daemonSecrets.get(OWNER_MNEMONIC_ACCOUNT)
    let signed = false
    if (phrase) {
      try {
        const owner = deriveOwnerIdentity(phrase)
        if (owner.did === ownerDid) {
          delegation = createAttestation({ issuer: ownerDid, subject: runtimeDid, role: 'runtime', issued_at: new Date().toISOString() }, owner.privateKeyPkcs8)
          signed = true
        }
      } catch { /* not a phrase */ }
    }
    if (!signed) return { outcome: 'skipped', detail: `Studio's runtime delegation is not signed by the owner ${ownerDid} and no owner phrase is at hand to re-sign it; the daemon uses its own runtime` }
  }
  const input: StudioRuntimeEntryInput = { runtimeDid, runtimeDelegation: delegation!, runtimePrivateKey, runtimeEncPrivateKey, runtimeEncPublicKey }
  if (current) {
    try {
      const { writtenAt: _w, v: _v, ...fields } = JSON.parse(current) as Json
      if (isDeepStrictEqual(fields, { ...input })) return { outcome: 'unchanged', detail: `keychain entry ${account} is current` }
    } catch { /* rewrite a malformed entry */ }
  }
  deps.daemonSecrets.set(account, serializeStudioRuntimeEntry(input))
  const check = verifyStudioRuntimeEntry(deps.daemonSecrets.get(account) ?? '', { ownerDid, runtimeDid, runtimeEncPublicKey })
  if (!check.ok) return { outcome: 'failed', detail: `keychain entry ${account} was written but does not verify (${check.reason}: ${check.detail})` }
  return { outcome: 'written', detail: `keychain entry ${account} written${valid ? '' : ' with a delegation re-signed by the current owner'}` }
}

/** The daemon reads the owner phrase from the keychain. */
async function mirrorOwnerPhrase(deps: HandoverDeps): Promise<HandoverItemResult> {
  const result = (outcome: HandoverOutcome, detail: string): HandoverItemResult => ({ id: 'owner-phrase', label: 'Owner phrase', outcome, detail })
  if (!deps.daemonSecrets) return result('kept', deps.daemonSecretsUnavailable ?? 'no keychain the daemon can read')
  if (deps.daemonSecrets.get(OWNER_MNEMONIC_ACCOUNT)) return result('unchanged', 'already in the keychain')
  const settings = (await readJsonObject(deps.settingsPath)) ?? {}
  const phrase = studioSecret(deps, settings, 'ownerMnemonic')
  if (!phrase) return result('unchanged', 'Studio holds no owner phrase')
  try {
    if (deriveOwnerIdentity(phrase).did !== settings.ownerDid) return result('kept', 'Studio\'s phrase is not the owner on record; not mirrored')
  } catch {
    return result('kept', 'Studio\'s owner phrase is not valid; not mirrored')
  }
  deps.daemonSecrets.set(OWNER_MNEMONIC_ACCOUNT, phrase)
  return result('written', 'mirrored into the keychain entry ADF / owner-mnemonic')
}

// --- run ----------------------------------------------------------------------

/**
 * Whether the handover can touch the keychain the daemon reads, so Studio
 * opens it only then: when Studio holds an owner phrase, a runtime key or MCP
 * sign-ins.
 */
export async function handoverNeedsKeychain(userDataDir: string): Promise<boolean> {
  const settings = await readJsonObject(join(userDataDir, 'adf-settings.json')).catch(() => null)
  return !!settings && ['ownerMnemonic', 'runtimePrivateKey', MCP_OAUTH_SETTINGS_KEY].some((key) => settings[key] !== undefined)
}

/** The daemon's sign-ins now, read before the first move (they stay the daemon's); MCP ones unknown without its store. */
async function daemonSignIns(deps: HandoverDeps): Promise<Pick<HandoverMarker, 'daemonOwn' | 'daemonOwnMcpUnknown'>> {
  const own = emptySignIns()
  for (const sub of SUBSCRIPTIONS) {
    const { tokens } = await readDaemonTokens(deps, sub)
    if (tokens?.account_id) own.sessions[sub.id] = tokens.account_id
  }
  const store = daemonOAuthStore(deps)
  if (store?.available()) {
    own.mcpServers = store.listServers()
    return { daemonOwn: own }
  }
  // Not readable here: unknown only when a daemon may have written it (a fresh install has no daemon store).
  if (!await daemonRanOnSettings(deps.settingsPath)) return { daemonOwn: own }
  deps.log?.(`[Handover] The daemon's MCP sign-ins cannot be read now (${store ? 'its secret store is locked' : deps.daemonSecretsUnavailable ?? 'no keychain'}) and a daemon has run on these settings: which of them are its own is recorded as unknown`)
  return { daemonOwn: own, daemonOwnMcpUnknown: true }
}

/**
 * Delete each set-aside session (REPLACED_TOKEN_PATTERN) older than
 * REPLACED_TOKEN_MAX_AGE_DAYS (by its write time). Logged per file; never
 * throws. Returns the deleted paths.
 */
async function sweepReplacedSessions(userDataDir: string, opts: { now?: number; log?: (line: string) => void } = {}): Promise<string[]> {
  const log = opts.log ?? ((line: string) => console.log(line))
  const cutoff = (opts.now ?? Date.now()) - REPLACED_TOKEN_MAX_AGE_DAYS * 24 * 60 * 60 * 1000
  const deleted: string[] = []
  for (const sub of SUBSCRIPTIONS) {
    const dir = join(userDataDir, sub.dir)
    let names: string[]
    try {
      names = (await fsp.readdir(dir)).filter((name) => REPLACED_TOKEN_PATTERN.test(name))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`[Handover] Could not list ${dir}: ${errorText(err)}`)
      continue
    }
    for (const name of names) {
      const path = join(dir, name)
      try {
        const st = await fsp.stat(path)
        if (!st.isFile() || st.mtimeMs > cutoff) continue
        await fsp.unlink(path)
        deleted.push(path)
        log(`[Handover] Deleted ${path}: the ${sub.label} set aside by the accounts dialog is older than ${REPLACED_TOKEN_MAX_AGE_DAYS} days`)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`[Handover] Could not check ${path}: ${errorText(err)}`)
      }
    }
  }
  return deleted
}

/**
 * Move everything that belongs to the daemon there (see the module comment).
 * Never throws: each item's failure is reported, its source kept, and the
 * next start retries.
 */
export async function runHandover(deps: HandoverDeps): Promise<HandoverReport> {
  const log = deps.log ?? ((line: string) => console.log(line))
  await sweepReplacedSessions(deps.userDataDir, { log })
  const items: HandoverItemResult[] = []
  const record = (item: HandoverItemResult): void => {
    items.push(item)
    const line = `[Handover] ${item.label}: ${item.outcome}${item.pending ? ' (retried at the next start)' : ''} (${item.detail})`
    if (item.outcome === 'failed' || item.pending) console.warn(line)
    else if (item.outcome !== 'unchanged') log(line)
  }
  const run = async <T extends { item: HandoverItemResult }>(id: HandoverItemId, label: string, step: () => Promise<T>): Promise<T | null> => {
    try {
      const out = await step()
      record(out.item)
      return out
    } catch (err) {
      record({ id, label, outcome: 'failed', detail: `${errorText(err)}; the source is kept and the next start retries`, pending: true })
      return null
    }
  }
  const wrap = (item: Promise<HandoverItemResult>) => item.then((i) => ({ item: i }))

  await run('client-settings', 'Client settings', () => wrap(moveClientSettings(deps)))

  const read = await readHandoverMarker(deps.userDataDir)
  if (read.state === 'corrupt') {
    record({ id: 'handover-record', label: 'Sign-ins', outcome: 'kept', detail: `not moved: ${read.detail}. Fix or delete it, then restart Studio; until then ChatGPT, Grok and MCP sign-ins stay where they are`, pending: true })
  } else {
    await toDaemon(deps, read.state === 'ok' ? read.marker : null, run)
  }

  const changed = items.some((i) => i.outcome === 'moved' || i.outcome === 'written')
  const failed = items.some((i) => i.outcome === 'failed' || i.pending === true)
  if (changed || failed) log(`[Handover] ${items.filter((i) => i.outcome !== 'unchanged').map((i) => `${i.label} ${i.outcome}`).join(', ')}`)
  return { items, changed, failed }
}

type Runner = <T extends { item: HandoverItemResult }>(id: HandoverItemId, label: string, step: () => Promise<T>) => Promise<T | null>

async function toDaemon(deps: HandoverDeps, existing: HandoverMarker | null, run: Runner): Promise<void> {
  // Recorded first, with the daemon's own sign-ins as they are before anything moves: a crash from here on resumes at the next start.
  // A record kept from a launch without a keychain keeps its daemonOwn unknown (the flag survives keychainUsed turning true).
  let marker: HandoverMarker = existing?.holder === 'daemon'
    ? { ...existing, keychainUsed: existing.keychainUsed || !!deps.daemonSecrets, ...(daemonOwnMcpUnknown(existing) ? { daemonOwnMcpUnknown: true } : {}) }
    : { v: 2, holder: 'daemon', updatedAt: '', keychainUsed: !!deps.daemonSecrets, moved: emptySignIns(), ...await daemonSignIns(deps) }
  await writeMarker(deps.userDataDir, marker)
  await run('owner-phrase', 'Owner phrase', () => mirrorOwnerPhrase(deps).then((item) => ({ item })))
  await run('runtime-identity', 'Runtime identity', async () => {
    const sync = await syncStudioRuntimeEntry(deps)
    return { item: { id: 'runtime-identity' as const, label: 'Runtime identity', outcome: sync.outcome === 'skipped' ? 'kept' as const : sync.outcome, detail: sync.detail } }
  })
  for (const sub of SUBSCRIPTIONS) {
    const out = await run(sub.id, sub.label, () => moveSubscription(sub, deps, marker))
    if (out?.movedAccount) marker = { ...marker, moved: { ...marker.moved, sessions: { ...marker.moved.sessions, [sub.id]: out.movedAccount } } }
  }
  const mcp = await run('mcp-oauth', 'MCP sign-ins', () => moveMcpOAuth(deps))
  if (mcp?.movedUrls?.length) marker = { ...marker, moved: { ...marker.moved, mcpServers: [...new Set([...marker.moved.mcpServers, ...mcp.movedUrls])] } }
  await writeMarker(deps.userDataDir, marker)
}
