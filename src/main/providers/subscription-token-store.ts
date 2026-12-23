/**
 * The daemon's token store for subscription providers (ChatGPT, Grok):
 * `<userData>/<provider>/auth.daemon.json`, 0600, AES-256-GCM under a
 * machine-local key file (utils/credential-cipher). The key sits beside the
 * ciphertext, so it protects against other users and against a copied file,
 * not against code already running as you.
 *
 * An older Studio (0.8.x and older) kept its own session in `auth.json`,
 * encrypted with the OS keychain; Studio's handover (backend/handover.ts)
 * moves it. This store adopts a plaintext auth.json once (written before the
 * two had separate files) and leaves an encrypted one alone: "not logged in".
 */

import { readFileSync, writeFileSync, unlinkSync, existsSync, mkdirSync, readdirSync } from 'fs'
import { join } from 'path'
import { getUserDataPath } from '../utils/user-data-path'
import { encryptCredential, decryptCredential, SAFE_STORAGE_PREFIX } from '../utils/credential-cipher'

const STUDIO_FILE = 'auth.json'
const DAEMON_FILE = 'auth.daemon.json'
/**
 * The sessions the accounts-conflict dialog did not keep, one file each
 * (`auth.replaced.<time>.json`, or the single `auth.replaced.json` of earlier
 * builds; backend/handover.ts REPLACED_TOKEN_PATTERN), key-file cipher.
 */
const REPLACED_FILE_PATTERN = /^auth\.replaced(\.[\w-]+)?\.json$/

export interface SubscriptionTokenStore<T> {
  readTokens: () => T | null
  writeTokens: (tokens: T) => void
  clearTokens: () => void
  /**
   * A sign-in to `accountId` succeeded: every session the accounts-conflict
   * dialog set aside for that account (auth.replaced.*.json) is no longer
   * needed and is deleted (logged). Never throws.
   */
  signedIn: (accountId: string | undefined) => void
}

export function createSubscriptionTokenStore<T>(dirName: string): SubscriptionTokenStore<T> {
  const logTag = `[${dirName} Auth]`

  function getDir(): string {
    const dir = join(getUserDataPath(), dirName)
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
    }
    return dir
  }

  /** The only file this store ever writes. */
  function getStorePath(): string {
    return join(getDir(), DAEMON_FILE)
  }

  /** Handles key-file and pre-split plaintext payloads. */
  function decryptValue(raw: string): string | null {
    return decryptCredential(raw, logTag)
  }

  /**
   * One-time adoption of the pre-split shared file: a plaintext auth.json
   * could only have been written by a keyring-less surface, so the daemon
   * copies it into its own file and proceeds. An encrypted auth.json is
   * Studio's session — never adopted, never touched.
   */
  function adoptLegacyFile(ownPath: string): void {
    const legacyPath = join(getDir(), STUDIO_FILE)
    if (!existsSync(legacyPath)) return
    try {
      const raw = readFileSync(legacyPath, 'utf-8')
      if (raw.startsWith(SAFE_STORAGE_PREFIX)) {
        console.warn(
          `${logTag} ${STUDIO_FILE} is encrypted by ADF Studio and cannot be used here — ` +
          'log in from this surface to create its own session'
        )
        return
      }
      writeFileSync(ownPath, raw, { mode: 0o600 })
      console.log(`${logTag} Adopted legacy shared token file into ${DAEMON_FILE}`)
    } catch (err) {
      console.warn(`${logTag} Failed to adopt legacy token file:`, err)
    }
  }

  function readTokens(): T | null {
    const path = getStorePath()
    if (!existsSync(path)) {
      adoptLegacyFile(path)
    }
    if (!existsSync(path)) return null

    try {
      const raw = readFileSync(path, 'utf-8')
      const decrypted = decryptValue(raw)
      if (!decrypted) return null
      return JSON.parse(decrypted) as T
    } catch (err) {
      console.warn(`${logTag} Failed to read tokens:`, err)
      return null
    }
  }

  function writeTokens(tokens: T): void {
    const path = getStorePath()
    const value = encryptCredential(JSON.stringify(tokens))
    // Never downgrade a keychain-encrypted session: overwriting it with
    // key-file encryption would silently weaken its at-rest protection.
    // Log out first to make the downgrade deliberate.
    if (existsSync(path)) {
      let existing: string | null = null
      try {
        existing = readFileSync(path, 'utf-8')
      } catch {
        // Unreadable existing file — nothing to protect, replace it.
      }
      if (existing?.startsWith(SAFE_STORAGE_PREFIX)) {
        throw new Error(
          `${logTag} refusing to overwrite a keychain-encrypted session with weaker key-file encryption. ` +
          'Log out (clearing the stored session) and log in again from this surface.'
        )
      }
    }
    writeFileSync(path, value, { mode: 0o600 })
  }

  function clearTokens(): void {
    const path = getStorePath()
    if (existsSync(path)) {
      try {
        unlinkSync(path)
      } catch {
        // Ignore
      }
    }
  }

  function signedIn(accountId: string | undefined): void {
    if (!accountId) return
    let names: string[]
    try {
      names = readdirSync(getDir()).filter((name) => REPLACED_FILE_PATTERN.test(name))
    } catch (err) {
      console.warn(`${logTag} Could not list the sessions set aside after the sign-in:`, err instanceof Error ? err.message : err)
      return
    }
    for (const name of names) {
      try {
        const path = join(getDir(), name)
        const saved = JSON.parse(decryptValue(readFileSync(path, 'utf-8')) ?? 'null') as { account_id?: unknown } | null
        if (saved?.account_id !== accountId) continue
        unlinkSync(path)
        console.log(`${logTag} Deleted ${name}: ${accountId} signed in again, so the session set aside for it is no longer needed`)
      } catch (err) {
        console.warn(`${logTag} Could not check ${name} after the sign-in:`, err instanceof Error ? err.message : err)
      }
    }
  }

  return { readTokens, writeTokens, clearTokens, signedIn }
}
