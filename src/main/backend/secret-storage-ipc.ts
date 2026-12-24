import { readFileSync } from 'node:fs'
// Studio-scope channels refuse a runtime tag (docs/design/multi-runtime.md §4.2).
import { ipcMain } from './studio-ipc'
import { IPC } from '../../shared/constants/ipc-channels'
import { chooseKeyringStorage, secretStorageView, type SecretStorageView } from '../services/secret-storage-policy'
import { keyringAvailable, studioSecretCipher } from '../utils/studio-safe-storage'

function readSettings(path: string): Record<string, unknown> {
  try {
    const data = JSON.parse(readFileSync(path, 'utf-8')) as unknown
    return data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

/**
 * Settings → Identity → Secret storage. The ADF daemon keeps its own secrets,
 * but Studio's settings file can still hold copies from when Studio ran the
 * agents (the owner phrase and runtime keys, kept at the handover) and the
 * saved plain-text choice: those are shown, with their warning and the switch
 * back, and changed in the file itself by a verified swap
 * (chooseKeyringStorage), never through the daemon.
 */
export function registerSecretStorageHandlers(deps: { settingsPath: string }): void {
  ipcMain.handle(IPC.STUDIO_SECRET_STORAGE_GET, (): SecretStorageView | null => {
    const view = secretStorageView(readSettings(deps.settingsPath), keyringAvailable())
    return view.storedSecrets > 0 || view.policy === 'plaintext' ? view : null
  })
  ipcMain.handle(IPC.STUDIO_SECRET_STORAGE_USE_KEYRING, () => {
    const result = chooseKeyringStorage(deps.settingsPath, studioSecretCipher, keyringAvailable())
    if (!result.ok) {
      console.warn(`[SecretStorage] Switching to the keychain failed: ${result.error}`)
      return { success: false, error: result.error }
    }
    console.log(`[SecretStorage] Encrypted ${result.encrypted} secret(s) with the keychain; keychain storage saved`)
    return { success: true, encrypted: result.encrypted }
  })
}
