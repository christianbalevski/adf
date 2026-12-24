/** How ADF Studio stores the secrets in its settings file, left from when it ran agents itself (src/main/services/secret-storage-policy.ts). */
export type SecretStoragePolicy = 'keyring' | 'plaintext'

/** What Settings → Identity shows. Names and counts only, never values. */
export interface SecretStorageView {
  /** The saved choice; `keyring` when nothing is saved. */
  policy: SecretStoragePolicy
  keyringAvailable: boolean
  /** Secrets stored as plain text in the settings file right now. */
  plaintextSecrets: number
  /** Secrets Studio holds in its settings file, encrypted or not. */
  storedSecrets: number
}
