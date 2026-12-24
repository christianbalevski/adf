/**
 * API keys of app-level model providers added through the daemon, kept in the
 * daemon's secret store (the OS keychain, or the owner's passphrase-protected
 * file on machines without one) instead of the settings JSON.
 *
 * The settings entry carries `apiKeyStorage: 'secret-store'` and an empty
 * `apiKey`; FileSettingsStore fills the key back in on read, so every daemon
 * code path (provider factory, model listing, diagnostics) sees an ordinary
 * provider. Values are never logged.
 */

import type { ProviderKeyStatus } from '../../shared/types/ipc.types'
import type { SecretBackend } from '../services/owner-secret-store'
import { providerKeyAccount } from '../services/provider-key-store'

// Naming lives in provider-key-store.ts so Studio resolves the same entries.
export { SECRET_STORE_KEY_STORAGE } from '../services/provider-key-store'

export interface ProviderKeyVault {
  /** False while the store is locked (a passphrase file not unlocked yet, or none created). */
  available(): boolean
  get(providerId: string): string | null
  /** Why `get` answers no key; null when it answers one. */
  status(providerId: string): ProviderKeyStatus | null
  /** True while this store stands in for a keychain that could not be read: a key may be in that keychain, out of reach of `delete` and `set`. */
  standsIn(): boolean
  set(providerId: string, value: string): void
  delete(providerId: string): void
}

/** A provider write refused to keep a stored key with its provider (409 over HTTP). */
export class ProviderKeyVaultLockedError extends Error {
  constructor(message = 'The daemon secret store is locked: set up or unlock the owner identity first (it holds provider keys on machines without an OS keychain).', readonly code = 'secret_store_locked') {
    super(message)
    this.name = 'ProviderKeyVaultLockedError'
  }
}

/**
 * `scope` keeps two daemons with different settings files apart in one
 * keychain: settingsScope(settingsPath) from provider-key-store.ts (same hash
 * as the daemon runtime key account).
 */
export class SecretBackendProviderKeyVault implements ProviderKeyVault {
  private readonly cache = new Map<string, string | null>()
  /** Providers whose last read failed (a locked or unreachable keychain). */
  private readonly unreadable = new Set<string>()

  /**
   * `fallback`: true while the backend stands in for a keychain that could not
   * be read, so a key it does not hold may still be in that keychain.
   */
  constructor(private readonly backend: SecretBackend, private readonly scope: string, private readonly fallback: () => boolean = () => false) {}

  private account(providerId: string): string {
    return providerKeyAccount(this.scope, providerId)
  }

  available(): boolean {
    return this.backend.isUnlocked()
  }

  get(providerId: string): string | null {
    if (!this.backend.isUnlocked()) return null
    if (this.cache.has(providerId)) return this.cache.get(providerId) ?? null
    let value: string | null = null
    try {
      value = this.backend.get(this.account(providerId))
    } catch {
      this.unreadable.add(providerId)
      return null
    }
    this.unreadable.delete(providerId)
    this.cache.set(providerId, value)
    return value
  }

  /** After a `get` this reads nothing again: a refused keychain read may prompt the user each time. */
  status(providerId: string): ProviderKeyStatus | null {
    if (!this.backend.isUnlocked()) return 'unavailable'
    if (!this.cache.has(providerId) && !this.unreadable.has(providerId)) this.get(providerId)
    if (this.cache.get(providerId)) return null
    return this.unreadable.has(providerId) || this.fallback() ? 'unavailable' : 'missing'
  }

  standsIn(): boolean {
    return this.fallback()
  }

  set(providerId: string, value: string): void {
    if (!this.backend.isUnlocked()) throw new ProviderKeyVaultLockedError()
    this.backend.set(this.account(providerId), value)
    this.unreadable.delete(providerId)
    this.cache.set(providerId, value)
  }

  delete(providerId: string): void {
    this.cache.delete(providerId)
    this.unreadable.delete(providerId)
    if (!this.backend.isUnlocked()) return
    this.backend.delete(this.account(providerId))
  }
}

/** In-memory vault (tests). */
export class MemoryProviderKeyVault implements ProviderKeyVault {
  readonly values = new Map<string, string>()
  constructor(private unlocked = true) {}
  setUnlocked(on: boolean): void { this.unlocked = on }
  available(): boolean { return this.unlocked }
  get(providerId: string): string | null { return this.unlocked ? this.values.get(providerId) ?? null : null }
  status(providerId: string): ProviderKeyStatus | null {
    if (!this.unlocked) return 'unavailable'
    return this.values.get(providerId) ? null : 'missing'
  }
  standsIn(): boolean { return false }
  set(providerId: string, value: string): void {
    if (!this.unlocked) throw new ProviderKeyVaultLockedError()
    this.values.set(providerId, value)
  }
  delete(providerId: string): void { this.values.delete(providerId) }
}
