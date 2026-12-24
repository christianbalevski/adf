import { promises as fsp } from 'node:fs'
import { deriveOwnerIdentity } from '../crypto/mnemonic-identity'

/**
 * The owner phrase a Studio that ran agents itself left in adf-settings.json
 * (`ownerMnemonic`), when it is the phrase of `ownerDid`; else null. The
 * handover copies it into the keychain entry the daemon reads. Where there is
 * no such keychain, this is the only copy, so Settings → Identity shows it.
 * `decrypt`: Electron safeStorage. The phrase MUST NOT reach a log.
 */
export async function readStudioOwnerPhrase(settingsPath: string, ownerDid: string, decrypt: (stored: string) => string | null): Promise<string | null> {
  try {
    const settings = JSON.parse((await fsp.readFile(settingsPath, 'utf-8')).replace(/^\uFEFF/, '')) as { ownerMnemonic?: unknown } | null
    const raw = settings?.ownerMnemonic
    if (typeof raw !== 'string' || raw === '') return null
    const phrase = raw.startsWith('safe:') ? decrypt(raw) : raw
    return phrase && deriveOwnerIdentity(phrase).did === ownerDid ? phrase : null
  } catch {
    return null
  }
}
