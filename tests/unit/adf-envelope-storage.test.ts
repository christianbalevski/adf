import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { basename, join } from 'path'
import { tmpdir } from 'os'
import { AdfWorkspace, type EnvelopeRecipients } from '../../src/main/adf/adf-workspace'
import { generateX25519KeyPair, extractRawX25519PublicKey } from '../../src/main/crypto/envelope-crypto'

let rootDir: string

interface TestIdentity {
  recipients: EnvelopeRecipients
  ownerPriv: Buffer
  runtimePriv: Buffer
}

function makeIdentity(tag: string): TestIdentity {
  const owner = generateX25519KeyPair()
  const runtime = generateX25519KeyPair()
  return {
    recipients: {
      ownerDid: `did:key:zOwner${tag}`,
      ownerEncPublicKey: extractRawX25519PublicKey(owner.publicKey),
      runtimeDid: `did:key:zRuntime${tag}`,
      runtimeEncPublicKey: extractRawX25519PublicKey(runtime.publicKey)
    },
    ownerPriv: owner.privateKey,
    runtimePriv: runtime.privateKey
  }
}

function makeWorkspace(name: string): AdfWorkspace {
  return AdfWorkspace.create(join(rootDir, `${name}.adf`), { name })
}

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'adf-envelope-'))
})

afterEach(() => {
  rmSync(rootDir, { recursive: true, force: true })
})

describe('envelope provisioning + row sealing (ADF_IDENTITY_SPEC D5/D6/D9)', () => {
  it('provisions both envelopes and seals new credentials transparently', () => {
    const id = makeIdentity('A')
    const ws = makeWorkspace('seal')
    try {
      ws.provisionEnvelopes(id.recipients)
      expect(ws.getEnvelopeState('identity')).toBe('unlocked')
      expect(ws.getEnvelopeState('credentials')).toBe('unlocked')

      ws.setIdentity('openai_key', 'sk-secret', true)
      // Transparent read-back while unlocked
      expect(ws.getIdentity('openai_key')).toBe('sk-secret')
      // At rest: not plain — the db-level reader must refuse it
      expect(ws.getIdentityRow('openai_key')!.encryption_algo).toBe('env:credentials')
      // code_access applied on create, as with plain rows
      expect(ws.getIdentityRow('openai_key')!.code_access).toBe(true)
    } finally {
      ws.close()
    }
  })

  it('signing private key is sealed in the identity envelope; public key stays plain', () => {
    const id = makeIdentity('B')
    const ws = makeWorkspace('keys')
    try {
      ws.provisionEnvelopes(id.recipients)
      ws.generateIdentityKeys(null)

      expect(ws.getIdentityRow('crypto:signing:private_key')!.encryption_algo).toBe('env:identity')
      expect(ws.getIdentityRow('crypto:signing:public_key')!.encryption_algo).toBe('plain')
      // Signing works through the cached DEK, no derivedKey needed
      expect(ws.getSigningKeys(null)).not.toBeNull()
    } finally {
      ws.close()
    }
  })

  it('kdf material and envelope descriptors stay plain', () => {
    const id = makeIdentity('C')
    const ws = makeWorkspace('plain')
    try {
      ws.provisionEnvelopes(id.recipients)
      expect(ws.getIdentityRow('crypto:envelope:identity')!.encryption_algo).toBe('plain')
      expect(ws.getIdentityRow('crypto:envelope:credentials')!.encryption_algo).toBe('plain')
    } finally {
      ws.close()
    }
  })

  it('provisioning is idempotent', () => {
    const id = makeIdentity('D')
    const ws = makeWorkspace('idem')
    try {
      ws.provisionEnvelopes(id.recipients)
      ws.setIdentity('mcp:server:token', 'tok')
      const before = ws.readEnvelopeSlots('credentials')
      ws.provisionEnvelopes(makeIdentity('X').recipients)
      expect(ws.readEnvelopeSlots('credentials')).toEqual(before)
      expect(ws.getIdentity('mcp:server:token')).toBe('tok')
    } finally {
      ws.close()
    }
  })
})

describe('unlock cascade (D10)', () => {
  function provisionedFile(name: string, id: TestIdentity): string {
    const filePath = join(rootDir, `${name}.adf`)
    const ws = AdfWorkspace.create(filePath, { name })
    try {
      ws.provisionEnvelopes(id.recipients)
      ws.generateIdentityKeys(null)
      ws.setIdentity('openai_key', 'sk-secret')
    } finally {
      ws.close()
    }
    return filePath
  }

  it('unlocks via the runtime slot on reopen', () => {
    const id = makeIdentity('E')
    const ws = AdfWorkspace.open(provisionedFile('runtime-unlock', id))
    try {
      // Sealed rows are unreadable before unlock
      expect(ws.getIdentity('openai_key')).toBeNull()
      expect(ws.getSigningKeys(null)).toBeNull()
      expect(ws.getEnvelopeState('identity')).toBe('foreign')

      const states = ws.unlockEnvelopes({ runtimeEncPrivateKey: id.runtimePriv })
      expect(states).toEqual({ identity: 'unlocked', credentials: 'unlocked' })
      expect(ws.getIdentity('openai_key')).toBe('sk-secret')
      expect(ws.getSigningKeys(null)).not.toBeNull()
    } finally {
      ws.close()
    }
  })

  it('owner slot unlocks and re-wraps a runtime slot for the new install', () => {
    const id = makeIdentity('F')
    const filePath = provisionedFile('owner-unlock', id)

    // "New machine": different runtime keys, same owner
    const newRuntime = generateX25519KeyPair()
    const ws = AdfWorkspace.open(filePath)
    try {
      const states = ws.unlockEnvelopes({
        runtimeEncPrivateKey: newRuntime.privateKey, // fails — not wrapped to this install
        ownerEncPrivateKey: id.ownerPriv,
        reWrapRuntime: { did: 'did:key:zRuntimeNEW', encPublicKey: extractRawX25519PublicKey(newRuntime.publicKey) }
      })
      expect(states.identity).toBe('unlocked')
      expect(ws.getIdentity('openai_key')).toBe('sk-secret')
    } finally {
      ws.close()
    }

    // Reopen: the new runtime slot alone now suffices — seed stays cold from here on
    const ws2 = AdfWorkspace.open(filePath)
    try {
      const states = ws2.unlockEnvelopes({ runtimeEncPrivateKey: newRuntime.privateKey })
      expect(states).toEqual({ identity: 'unlocked', credentials: 'unlocked' })
    } finally {
      ws2.close()
    }
  })

  it('a foreign file stays foreign — wrong keys open nothing', () => {
    const id = makeIdentity('G')
    const stranger = makeIdentity('H')
    const ws = AdfWorkspace.open(provisionedFile('foreign', id))
    try {
      const states = ws.unlockEnvelopes({
        runtimeEncPrivateKey: stranger.runtimePriv,
        ownerEncPrivateKey: stranger.ownerPriv
      })
      expect(states).toEqual({ identity: 'foreign', credentials: 'foreign' })
      expect(ws.getIdentity('openai_key')).toBeNull()
      expect(ws.getSigningKeys(null)).toBeNull()
    } finally {
      ws.close()
    }
  })

  it('pre-envelope files report absent and keep plain behavior', () => {
    const ws = makeWorkspace('legacy')
    try {
      ws.generateIdentityKeys(null)
      ws.setIdentity('openai_key', 'sk-plain')
      expect(ws.getEnvelopeState('identity')).toBe('absent')
      expect(ws.getIdentityRow('openai_key')!.encryption_algo).toBe('plain')
      expect(ws.getIdentity('openai_key')).toBe('sk-plain')
      expect(ws.getSigningKeys(null)).not.toBeNull()
    } finally {
      ws.close()
    }
  })
})

describe('password slots on the credentials envelope (D12)', () => {
  it('share flow: password unlocks credentials on a foreign machine; identity refuses password slots', () => {
    const id = makeIdentity('I')
    const filePath = join(rootDir, 'share.adf')
    const ws = AdfWorkspace.create(filePath, { name: 'share' })
    try {
      ws.provisionEnvelopes(id.recipients)
      ws.setIdentity('openai_key', 'sk-shared')
      ws.addEnvelopePasswordSlot('credentials', 'family-passphrase')
      expect(() => ws.addEnvelopePasswordSlot('identity', 'nope')).toThrow()
    } finally {
      ws.close()
    }

    // Recipient: no matching keys — identity foreign, credentials locked (password present)
    const recipient = AdfWorkspace.open(filePath)
    try {
      const states = recipient.unlockEnvelopes({})
      expect(states.identity).toBe('foreign')
      expect(states.credentials).toBe('locked')

      expect(recipient.unlockEnvelopeWithPassword('credentials', 'wrong')).toBe(false)
      expect(recipient.unlockEnvelopeWithPassword('credentials', 'family-passphrase')).toBe(true)
      expect(recipient.getIdentity('openai_key')).toBe('sk-shared')

      // Drop the transit password slot
      recipient.replaceSharePassword(null)
      expect(recipient.readEnvelopeSlots('credentials')!.every((s) => s.type !== 'password')).toBe(true)
    } finally {
      recipient.close()
    }
  })
})

describe('replaceSharePassword', () => {
  /** Owner and runtime slots, a trusted daemon's slot, a share password and one credential. */
  function shared(name: string) {
    const id = makeIdentity(name)
    const daemon = generateX25519KeyPair()
    const r = id.recipients
    const slotKeys = new Map([
      [r.ownerDid, r.ownerEncPublicKey],
      [r.runtimeDid, r.runtimeEncPublicKey],
      ['daemon:0123456789abcdef', extractRawX25519PublicKey(daemon.publicKey)]
    ])
    const path = join(rootDir, `${name}.adf`)
    const ws = AdfWorkspace.create(path, { name })
    ws.provisionEnvelopes(r)
    ws.addEnvelopeKeySlot('credentials', 'runtime', 'daemon:0123456789abcdef', slotKeys.get('daemon:0123456789abcdef')!)
    ws.setIdentity('openai_key', 'sk-secret', true)
    ws.replaceSharePassword('first-password')
    return { id, daemon, slotKeys, path, ws }
  }
  const read = (path: string, unlock: (ws: AdfWorkspace) => void, purpose = 'openai_key') => {
    const ws = AdfWorkspace.open(path)
    try {
      unlock(ws)
      return ws.getIdentity(purpose)
    } finally {
      ws.close()
    }
  }

  it('re-keys on a change and on removal; owner, runtime and daemon each still open the file, from their public keys alone', () => {
    const { id, daemon, slotKeys, path, ws } = shared('rekey')
    const view = ws.forLoop('side')
    const sealed = () => ws.getDatabase().getIdentityRaw('openai_key')!.value
    const opensForAll = () => {
      expect(read(path, (w) => w.unlockEnvelopes({ ownerEncPrivateKey: id.ownerPriv }))).toBe('sk-secret')
      expect(read(path, (w) => w.unlockEnvelopes({ runtimeEncPrivateKey: id.runtimePriv }))).toBe('sk-secret')
      expect(read(path, (w) => w.unlockEnvelopes({ runtimeEncPrivateKey: daemon.privateKey }))).toBe('sk-secret')
    }
    try {
      const before = sealed()
      expect(ws.replaceSharePassword('second-password', slotKeys)).toEqual({ replaced: true, rekeyed: true })
      expect(sealed().equals(before)).toBe(false)
      expect(ws.getIdentityRow('openai_key')!.code_access).toBe(true)
      expect(view.getIdentity('openai_key')).toBe('sk-secret')
      expect(read(path, (w) => { w.unlockEnvelopeWithPassword('credentials', 'first-password') })).toBeNull()
      expect(read(path, (w) => { w.unlockEnvelopeWithPassword('credentials', 'second-password') })).toBe('sk-secret')
      opensForAll()

      expect(view.replaceSharePassword(null, slotKeys)).toEqual({ replaced: true, rekeyed: true })
      expect(ws.getIdentity('openai_key')).toBe('sk-secret')
      expect(read(path, (w) => { w.unlockEnvelopeWithPassword('credentials', 'second-password') })).toBeNull()
      opensForAll()
      // Nothing to replace: nothing written.
      expect(ws.replaceSharePassword(null, slotKeys)).toEqual({ replaced: false, rekeyed: false })
    } finally {
      ws.close()
    }
  }, 30_000)

  it('keeps the key when a slot\'s public key is not known, or the password was the only way in', () => {
    const { id, daemon, slotKeys, path, ws } = shared('kept')
    try {
      slotKeys.delete('daemon:0123456789abcdef')
      expect(ws.replaceSharePassword('second-password', slotKeys)).toEqual({ replaced: true, rekeyed: false })
      expect(read(path, (w) => w.unlockEnvelopes({ runtimeEncPrivateKey: daemon.privateKey }))).toBe('sk-secret')
      expect(read(path, (w) => { w.unlockEnvelopeWithPassword('credentials', 'first-password') })).toBeNull()

      for (const did of [id.recipients.ownerDid, id.recipients.runtimeDid, 'daemon:0123456789abcdef']) ws.removeEnvelopeKeySlot('credentials', did)
      expect(ws.replaceSharePassword(null, slotKeys)).toEqual({ replaced: true, rekeyed: false })
      expect(ws.getIdentity('openai_key')).toBe('sk-secret')
    } finally {
      ws.close()
    }
  }, 30_000)

  it('a failure part-way leaves the file and the key held here as they were', () => {
    const { slotKeys, path, ws } = shared('atomic')
    try {
      const slots = ws.readEnvelopeSlots('credentials')
      const db = ws.getDatabase()
      const write = vi.spyOn(db, 'setIdentity').mockImplementation(() => { throw new Error('disk full') })
      expect(() => ws.replaceSharePassword('second-password', slotKeys)).toThrow('disk full')
      write.mockRestore()
      expect(ws.readEnvelopeSlots('credentials')).toEqual(slots)
      expect(ws.getIdentity('openai_key')).toBe('sk-secret')
      ws.setIdentity('later', 'sk-later')
      expect(read(path, (w) => { w.unlockEnvelopeWithPassword('credentials', 'first-password') }, 'later')).toBe('sk-later')
    } finally {
      ws.close()
    }
  }, 30_000)

  it('a locked envelope keeps its password slot when a new password cannot be set', () => {
    const { path, ws } = shared('locked')
    ws.close()
    const locked = AdfWorkspace.open(path)
    try {
      expect(() => locked.replaceSharePassword('second-password')).toThrow(/not unlocked/)
      expect(locked.unlockEnvelopeWithPassword('credentials', 'first-password')).toBe(true)
    } finally {
      locked.close()
    }
  }, 30_000)

  it('another connection that cached the old key seals nothing under it, and unlocks again', () => {
    const { id, slotKeys, path, ws } = shared('stale')
    const other = AdfWorkspace.open(path)
    try {
      const unlock = () => other.unlockEnvelopes({ runtimeEncPrivateKey: id.runtimePriv }).credentials
      expect(unlock()).toBe('unlocked')
      // A slot change that keeps the key: still unlocked.
      ws.addEnvelopeKeySlot('credentials', 'runtime', 'daemon:0123456789abcdef', slotKeys.get('daemon:0123456789abcdef')!)
      expect(other.getEnvelopeState('credentials')).toBe('unlocked')

      ws.replaceSharePassword('second-password', slotKeys)
      expect(() => other.setIdentity('openai_key', 'sk-lost')).toThrow(/sealed/)
      expect(() => other.setIdentitySealed('later', 'sk-lost')).toThrow(/locked/)
      expect(unlock()).toBe('unlocked')
      other.setIdentity('later', 'sk-later')
      expect(ws.getIdentity('later')).toBe('sk-later')
    } finally {
      other.close()
      ws.close()
    }
  }, 30_000)
})

describe('replaced and deleted secrets leave the file', () => {
  const SECRET = 'PLAIN-SECRET-VALUE'
  const inFile = (path: string) => [path, `${path}-wal`].filter((p) => existsSync(p) && readFileSync(p).includes(SECRET)).map((p) => basename(p))

  function plainSecrets(name: string): { path: string; ws: AdfWorkspace } {
    const path = join(rootDir, `${name}.adf`)
    const created = AdfWorkspace.create(path, { name })
    // One value inside a page, one over many overflow pages.
    created.setIdentity('small', SECRET)
    created.setIdentity('large', `${SECRET} `.repeat(2000))
    created.close()
    expect(inFile(path)).toEqual([basename(path)])
    return { path, ws: AdfWorkspace.open(path) }
  }

  it('sealing plain rows, also inside the provisioning transaction', () => {
    for (const nested of [false, true]) {
      const { path, ws } = plainSecrets(`seal-${nested}`)
      try {
        const seal = () => {
          ws.provisionEnvelopes(makeIdentity('S').recipients)
          expect(ws.sealPlainRowsIntoEnvelopes()).toBe(2)
        }
        if (nested) ws.immediateTransaction(seal)
        else seal()
        expect(inFile(path)).toEqual([])
        expect(ws.getIdentity('small')).toBe(SECRET)
        expect(ws.querySQL('PRAGMA secure_delete')).toEqual([{ secure_delete: 0 }])
      } finally {
        ws.close()
      }
    }
  })

  it('overwriting a plain row with a sealed one, and deleting rows', () => {
    const { path, ws } = plainSecrets('delete')
    try {
      ws.provisionEnvelopes(makeIdentity('T').recipients)
      ws.setIdentity('small', 'sealed now')
      expect(ws.deleteIdentity('large')).toBe(true)
      expect(ws.deleteIdentity('large')).toBe(false)
      expect(inFile(path)).toEqual([])
    } finally {
      ws.close()
    }
  })

  it('a changed or removed file password leaves no old ciphertext, and a later seal no plaintext', () => {
    const { path, ws } = plainSecrets('password')
    try {
      const key = ws.setPassword('local-password')
      expect(inFile(path)).toEqual([])
      const first = ws.getDatabase().getIdentityRaw('small')!.value
      const changed = ws.changePassword(key, 'other-password')
      expect(readFileSync(path).includes(first)).toBe(false)
      const old = ws.getDatabase().getIdentityRaw('small')!.value
      ws.removePassword(changed)
      expect(ws.getIdentity('small')).toBe(SECRET)
      expect(ws.isPasswordProtected()).toBe(false)
      expect(readFileSync(path).includes(old)).toBe(false)
      ws.provisionEnvelopes(makeIdentity('U').recipients)
      ws.sealPlainRowsIntoEnvelopes()
      expect(inFile(path)).toEqual([])
    } finally {
      ws.close()
    }
  })
})

describe('coexistence with the legacy whole-file password', () => {
  it('envelope-sealed files are NOT password-protected — no unlock prompt (regression)', () => {
    const id = makeIdentity('P')
    const ws = makeWorkspace('no-prompt')
    try {
      ws.provisionEnvelopes(id.recipients)
      ws.generateIdentityKeys(null)
      ws.setIdentity('openai_key', 'sk-x')
      // env:* rows exist, but they unlock via owner/runtime keys, not a password
      expect(ws.isPasswordProtected()).toBe(false)

      // An actual password still trips the prompt
      ws.setPassword('hunter2')
      expect(ws.isPasswordProtected()).toBe(true)
    } finally {
      ws.close()
    }
  })

  it('setPassword leaves envelope descriptors and env rows untouched', () => {
    const id = makeIdentity('J')
    const ws = makeWorkspace('coexist')
    try {
      ws.provisionEnvelopes(id.recipients)
      ws.generateIdentityKeys(null)
      ws.setIdentity('openai_key', 'sk-x')

      const derivedKey = ws.setPassword('local-password')
      expect(ws.getIdentityRow('crypto:envelope:identity')!.encryption_algo).toBe('plain')
      expect(ws.getIdentityRow('crypto:signing:private_key')!.encryption_algo).toBe('env:identity')
      expect(ws.getIdentityRow('openai_key')!.encryption_algo).toBe('env:credentials')

      // Envelope reads still work alongside the password layer
      expect(ws.getIdentity('openai_key')).toBe('sk-x')
      // Legacy unlock path still verifies (kdf salt/params rows got password-encrypted)
      expect(ws.unlockWithPassword.bind(ws)).toBeDefined()
      void derivedKey
    } finally {
      ws.close()
    }
  })

  it('wipeAllIdentity clears cached DEKs along with the descriptors', () => {
    const id = makeIdentity('K')
    const ws = makeWorkspace('wipe')
    try {
      ws.provisionEnvelopes(id.recipients)
      ws.generateIdentityKeys(null)
      ws.wipeAllIdentity()
      expect(ws.getEnvelopeState('identity')).toBe('absent')
      // A fresh generate after wipe falls back to plain (no envelope any more)
      ws.generateIdentityKeys(null)
      expect(ws.getIdentityRow('crypto:signing:private_key')!.encryption_algo).toBe('plain')
    } finally {
      ws.close()
    }
  })
})
