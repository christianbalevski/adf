import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DaemonIdentity } from '../../../src/main/daemon/daemon-identity'
import { FileSettingsStore } from '../../../src/main/daemon/file-settings-store'
import { KeychainSecretBackend } from '../../../src/main/services/owner-secret-store'
import { providerKeyAccount, settingsScope } from '../../../src/main/services/provider-key-store'

/** Provider keys in the OS keychain: entry names. An in-memory keyring; never the real keychain. */
const KEY = 'sk-or-v1-0123456789abcdef0123456789abcdef'

function fakeKeyring() {
  const store = new Map<string, string>()
  let reads = 0
  class Entry {
    constructor(private service: string, private account: string) {}
    getPassword() { reads++; return store.get(`${this.service}/${this.account}`) ?? null }
    setPassword(p: string) { store.set(`${this.service}/${this.account}`, p) }
    deleteCredential() { return store.delete(`${this.service}/${this.account}`) }
  }
  return { store, backend: new KeychainSecretBackend(Entry), reads: () => reads }
}

let root: string
let settingsPath: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'adf-provider-key-store-'))
  settingsPath = join(root, 'adf-settings.json')
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

describe('provider-key-store naming', () => {
  it('scope is the daemon runtime-key hash of the resolved settings path', () => {
    const expected = createHash('sha256').update(resolve(settingsPath)).digest('hex').slice(0, 12)
    expect(settingsScope(settingsPath)).toBe(expected)
    expect(providerKeyAccount('abc', 'custom:x')).toBe('provider-api-key:abc:custom:x')
  })

  it('the daemon vault stores a key under that name', () => {
    const kr = fakeKeyring()
    // daemon-identity.ts computes the scope itself.
    const daemon = new DaemonIdentity({ settings: new FileSettingsStore(settingsPath), settingsPath, encKey: null, backend: kr.backend })
    daemon.providerKeys.set('custom:or1', KEY)
    expect([...kr.store.keys()]).toEqual([`ADF/provider-api-key:${settingsScope(settingsPath)}:custom:or1`])
  })
})

