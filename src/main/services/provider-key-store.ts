/**
 * Shared naming for app-level provider API keys kept in a secret store
 * instead of adf-settings.json (`apiKeyStorage: 'secret-store'`, empty
 * `apiKey` in the file). The daemon (provider-key-vault.ts) and the
 * handover derive the keychain account from here.
 *
 * Electron-free; never logs secret values.
 */

import { createHash } from 'crypto'
import { resolve } from 'path'

export const SECRET_STORE_KEY_STORAGE = 'secret-store' as const

/**
 * Keychain scope of one settings file: two installs with different settings
 * files stay apart in one keychain. Same hash as the daemon runtime key
 * account (daemon-identity.ts) — changing it orphans stored keys.
 */
export function settingsScope(settingsPath: string): string {
  return createHash('sha256').update(resolve(settingsPath)).digest('hex').slice(0, 12)
}

/** Keychain account of one provider's API key under a settings scope. */
export function providerKeyAccount(scope: string, providerId: string): string {
  return `provider-api-key:${scope}:${providerId}`
}
