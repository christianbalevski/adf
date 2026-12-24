import { app } from 'electron'
import { existsSync, mkdirSync, statSync } from 'fs'
import { join, dirname } from 'path'
import { createSettingsDefaults } from '../../src/shared/constants/settings-defaults'
import { withBuiltInAdapterRegistrations } from '../../src/shared/constants/adapter-registry'
import { applySettingsMigrations, mergeSettingsValue } from '../../src/shared/utils/settings-migrations'
import { writeJsonAtomic, readJsonOrQuarantine } from '../../src/main/utils/atomic-json'
import type { ProviderConfig } from '../../src/shared/types/ipc.types'
import type { AdapterRegistration } from '../../src/shared/types/channel-adapter.types'
import { OwnerIdentityService, type SecretStatus } from '../../src/main/services/owner-identity.service'
import type { SharedMnemonicStore } from '../../src/main/services/owner-secret-store'
import type { AdfWorkspace } from '../../src/main/adf/adf-workspace'
import { daemonEncKeyLabel } from '../../src/main/daemon/daemon-enc-key'
import { keyringAvailable, studioSecretCipher } from '../../src/main/utils/studio-safe-storage'
import {
  SAFE_STORAGE_PREFIX,
  SECRET_STORAGE_POLICY_KEY,
  isSecretSettingsKey,
} from '../../src/main/services/secret-storage-policy'

/**
 * Keys whose loss is unrecoverable (mnemonic, private keys, DIDs and their
 * delegations). Writes to these flush synchronously — a crash inside the
 * current tick must never be able to regenerate the owner mnemonic because
 * an earlier one only ever lived in memory.
 */
const IDENTITY_CRITICAL_KEYS = new Set([
  'ownerMnemonic',
  'runtimePrivateKey',
  'runtimeEncPrivateKey',
  'ownerDid',
  'runtimeDid',
  'ownerEncPublicKey',
  'runtimeEncPublicKey',
  'runtimeDelegation',
  'legacyOwnerDids',
  'legacyRuntimeDids',
  'ownerDidSeedDerived',
])

const FLUSH_RETRY_DELAY_MS = 1000

function recordQuarantine(originalPath: string, quarantinedTo: string): void {
  console.error(
    `[Settings] CORRUPT SETTINGS FILE: ${originalPath} could not be parsed. ` +
    `It was quarantined to ${quarantinedTo} (NOT deleted) and defaults were loaded. ` +
    'Providers, API keys, tracked directories and the owner mnemonic can be recovered from the quarantined file.'
  )
}

function getSettingsPath(): string {
  // ADF_USER_DATA_DIR redirects the daemon's settings path; honor it here too
  // so an override never makes Studio and the daemon read DIFFERENT files.
  const userDataPath = process.env.ADF_USER_DATA_DIR ?? app.getPath('userData')
  return join(userDataPath, 'adf-settings.json')
}

interface FileFingerprint {
  mtimeMs: number
  size: number
}

/** mtime alone misses same-ms writes (and 1s-granularity filesystems) — pair it with size. */
function fileFingerprint(path: string): FileFingerprint {
  try {
    const s = statSync(path)
    return { mtimeMs: s.mtimeMs, size: s.size }
  } catch {
    return { mtimeMs: 0, size: 0 }
  }
}

function loadStore(): {
  data: Record<string, unknown>
  fingerprint: FileFingerprint
  corruptUnpreserved: boolean
} {
  const path = getSettingsPath()
  const { data, quarantinedTo, corruptUnpreserved } = readJsonOrQuarantine<Record<string, unknown>>(path)
  if (quarantinedTo) recordQuarantine(path, quarantinedTo)
  return {
    data: { ...createSettingsDefaults(), ...(data ?? {}) },
    fingerprint: fileFingerprint(path),
    corruptUnpreserved,
  }
}

/**
 * The settings store of a Studio that ran agents itself (up to 0.8.x). The
 * product no longer has it: tests use it to write a profile exactly as such a
 * Studio did (safeStorage secrets, owner and runtime identity), which the
 * handover, the daemon's identity adoption and the envelope code must read.
 */
export class LegacyStudioSettings {
  private data: Record<string, unknown>
  private lastSynced: FileFingerprint
  /** Keys mutated in memory but not yet flushed to disk. */
  private readonly dirtyKeys = new Set<string>()
  private flushScheduled = false
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * Set when the on-disk file is corrupt AND could not be quarantined (held
   * open elsewhere): the corrupt bytes are the only copy of the user's data,
   * so writes are refused until a re-read succeeds or quarantines.
   */
  private writeBlocked = false

  constructor() {
    const { data, fingerprint, corruptUnpreserved } = loadStore()
    this.data = data
    this.lastSynced = fingerprint
    this.writeBlocked = corruptUnpreserved
    const { changedKeys } = applySettingsMigrations(this.data)
    if (changedKeys.length > 0) this.scheduleSave(...changedKeys)
    // Flush migrations synchronously: a second store constructed in
    // the same tick (or a crash inside it) must see the migrated store on disk.
    this.flush()
    // Best-effort safety net; explicit flush() on shutdown is still preferred.
    process.once('exit', () => this.flush())
  }

  /**
   * Mark keys dirty and coalesce disk writes: bursts of set()/setSecret()
   * calls produce a single write on the next microtask. get() reads the
   * in-memory store, so set() stays synchronous in observable behavior.
   * Identity-critical keys bypass coalescing — their set()/setSecret()
   * callers flush synchronously.
   */
  private scheduleSave(...keys: string[]): void {
    for (const key of keys) this.dirtyKeys.add(key)
    if (this.flushScheduled) return
    this.flushScheduled = true
    queueMicrotask(() => this.flush())
  }

  /**
   * Write pending changes to disk now. Safe to call any time (no-op when
   * clean, never throws — a settings write must never crash the process).
   * On failure the dirty keys are retained and a retry is scheduled.
   * Call on shutdown to guarantee persistence.
   */
  flush(): void {
    this.flushScheduled = false
    if (this.dirtyKeys.size === 0) return
    try {
      this.flushNow()
    } catch (err) {
      console.error('[Settings] Failed to persist settings (changes retained; will retry):', err)
      this.scheduleRetry()
    }
  }

  private scheduleRetry(): void {
    if (this.retryTimer) return
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.flush()
    }, FLUSH_RETRY_DELAY_MS)
    this.retryTimer.unref?.()
  }

  /**
   * Before writing, if another writer (e.g. the daemon) touched the file
   * since our last read/write, re-read it and merge: our dirty keys win,
   * every other key comes from disk — so two writers no longer clobber
   * each other with stale snapshots.
   */
  private flushNow(): void {
    const path = getSettingsPath()
    const dir = dirname(path)
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
    }

    const disk = fileFingerprint(path)
    const stale = disk.mtimeMs !== 0 &&
      (disk.mtimeMs !== this.lastSynced.mtimeMs || disk.size !== this.lastSynced.size)
    if (this.writeBlocked || stale) {
      const { data: onDisk, quarantinedTo, corruptUnpreserved } =
        readJsonOrQuarantine<Record<string, unknown>>(path)
      if (quarantinedTo) recordQuarantine(path, quarantinedTo)
      if (corruptUnpreserved) {
        this.writeBlocked = true
        console.error(
          `[Settings] ${path} is corrupt and could not be quarantined (held open by another process?). ` +
          'Refusing to overwrite the only copy of the user\'s data; changes stay pending.'
        )
        this.scheduleRetry()
        return
      }
      this.writeBlocked = false
      if (onDisk) {
        const merged: Record<string, unknown> = { ...createSettingsDefaults(), ...onDisk }
        for (const key of this.dirtyKeys) {
          if (key in this.data) merged[key] = this.data[key]
          else delete merged[key]
        }
        this.data = merged
      }
    }

    writeJsonAtomic(path, this.data)
    this.lastSynced = fileFingerprint(path)
    this.dirtyKeys.clear()
  }

  get(key: string): unknown {
    if (key === 'adapters') {
      return withBuiltInAdapterRegistrations(this.data.adapters as AdapterRegistration[] | undefined)
    }
    return this.data[key]
  }

  set(key: string, value: unknown): void {
    // Secrets go through setSecret (encrypted, or the user's plain-text
    // choice); the choice itself only through useKeyringForSecrets and the
    // launch prompt. Never as an ordinary setting, e.g. from the renderer.
    if (isSecretSettingsKey(key) || key === SECRET_STORAGE_POLICY_KEY) {
      throw new Error(`[Settings] ${key} cannot be written as an ordinary setting`)
    }
    // Compute settings are updated from several independent controls. Merge
    // partial updates so an execution-target write cannot erase machine or
    // host-access settings (and vice versa).
    this.data[key] = mergeSettingsValue(this.data[key], key, value)
    this.scheduleSave(key)
    if (IDENTITY_CRITICAL_KEYS.has(key)) this.flush()
  }

  getAll(): Record<string, unknown> {
    const all: Record<string, unknown> = {
      ...this.data,
      adapters: withBuiltInAdapterRegistrations(this.data.adapters as AdapterRegistration[] | undefined),
    }
    // Never ship key material to the renderer — even encrypted blobs have no
    // business there, and plain-text values (the user's no-keychain choice) definitely don't.
    // Owner phrase (and superseded copies), runtime keys, the MCP OAuth token blob.
    for (const key of Object.keys(all)) if (isSecretSettingsKey(key)) delete all[key]
    return all
  }

  delete(key: string): void {
    delete this.data[key]
    this.scheduleSave(key)
    if (IDENTITY_CRITICAL_KEYS.has(key)) this.flush()
  }

  /** Look up a provider by its id (e.g. 'anthropic' or 'custom:m3k9x1'). */
  getProvider(id: string): ProviderConfig | undefined {
    const providers = (this.data['providers'] as ProviderConfig[]) ?? []
    return providers.find((p) => p.id === id)
  }

  /**
   * Store a secret: encrypted with the OS keychain (Electron safeStorage),
   * or as plain text only when the user chose that (secret-storage-policy.ts).
   * With the keychain chosen and unusable, nothing is written and
   * an error is thrown. Always flushed synchronously —
   * secrets (mnemonic, private keys) must be durable before control returns
   * to the caller.
   */
  setSecret(key: string, value: string): void {
    if (!isSecretSettingsKey(key)) throw new Error(`[Settings] ${key} is not a secret settings key`)
    const refusal = this.secretWriteRefusal()
    if (refusal) throw new Error(refusal)
    if (this.keepsPlaintext()) {
      this.data[key] = value
    } else {
      const sealed = studioSecretCipher.encrypt(value)
      if (studioSecretCipher.decrypt(sealed) !== value) throw new Error('The OS keychain did not decrypt a value it had just encrypted, so it was not saved.')
      this.data[key] = sealed
    }
    this.scheduleSave(key)
    this.flush()
  }

  /** The user chose unencrypted storage (the default is the keychain). */
  private keepsPlaintext(): boolean {
    return this.data[SECRET_STORAGE_POLICY_KEY] === 'plaintext'
  }

  /** Why setSecret would refuse right now, or null. */
  private secretWriteRefusal(): string | null {
    if (this.keepsPlaintext() || keyringAvailable()) return null
    return 'The OS keychain is not available, and ADF Studio does not store secrets unencrypted unless you choose to.'
  }

  /**
   * Retrieve a secret value, decrypting if it was stored via safeStorage.
   */
  getSecret(key: string): string | null {
    const raw = this.data[key]
    if (raw === undefined || raw === null) return null
    if (typeof raw !== 'string') return String(raw)

    if (raw.startsWith(SAFE_STORAGE_PREFIX)) {
      const plain = studioSecretCipher.decrypt(raw)
      if (plain === null) console.warn(`[Settings] The OS keychain cannot decrypt "${key}"`)
      return plain
    }

    return raw
  }

  /**
   * Classify a secret without exposing it. getSecret() collapses "never
   * stored" and "stored but undecryptable" into null; this keeps them apart
   * so callers can refuse to overwrite key material they simply cannot read
   * right now (keychain denied, unsigned rebuild, moved profile).
   */
  secretStatus(key: string): SecretStatus {
    const raw = this.data[key]
    if (raw === undefined || raw === null) return 'absent'
    if (typeof raw === 'string' && raw.startsWith(SAFE_STORAGE_PREFIX)) {
      return this.getSecret(key) === null ? 'locked' : 'ok'
    }
    return 'ok'
  }

  /**
   * Ensure key-backed owner and runtime identities exist. Delegates to
   * OwnerIdentityService, which handles first launch, migration from legacy
   * label-only DIDs (whose private keys were discarded), and restamping.
   */
  ensureRuntimeIdentity(): { ownerDid: string; runtimeDid: string } {
    const { ownerDid, runtimeDid } = this.getOwnerIdentity().ensureIdentity()
    return { ownerDid, runtimeDid }
  }

  /** Owner identity service over this store. */
  getOwnerIdentity(): OwnerIdentityService {
    if (!this.ownerIdentity) {
      this.ownerIdentity = new OwnerIdentityService(this)
    }
    return this.ownerIdentity
  }

  private ownerIdentity: OwnerIdentityService | undefined
}

/** The keychain copy of its owner phrase such a Studio wrote at every start; the daemon reads it there. Returns the phrase. */
export function mirrorOwnerPhrase(studio: LegacyStudioSettings, shared: SharedMnemonicStore): string {
  const phrase = studio.getSecret('ownerMnemonic')
  if (!phrase) throw new Error('Studio has no owner phrase yet (call ensureIdentity first)')
  shared.write(phrase)
  return phrase
}

/** The credentials slots such a Studio added to every agent it opened, one per key in its `trustedDaemonEncKeys`. */
export function wrapToTrustedDaemons(studio: LegacyStudioSettings, workspace: AdfWorkspace): void {
  for (const b64 of (studio.get('trustedDaemonEncKeys') as string[] | undefined) ?? []) {
    const pub = Buffer.from(b64, 'base64')
    workspace.addEnvelopeKeySlot('credentials', 'runtime', daemonEncKeyLabel(pub), pub)
  }
}
