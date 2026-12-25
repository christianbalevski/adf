// Characterization of Studio's per-file envelope, attestation and claim
// handlers (IDENTITY_ENVELOPE_STATUS, _SHARE_SET_PASSWORD,
// _SHARE_REMOVE_PASSWORD, _UNLOCK_PASSWORD, IDENTITY_ATTESTATIONS_GET,
// _REISSUE, IDENTITY_CLAIM): services/envelope-actions.ts, which the daemon's
// owner-envelope routes call.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ userDataDir: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => h.userDataDir, on: () => {}, getName: () => 't', getVersion: () => '0' },
  // A usable (fake) keychain: Studio stores no secret without one unless the user chose plain text.
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() },
  shell: { openExternal: async () => {} },
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
  BrowserWindow: class {},
  dialog: {},
}))

import { LegacyStudioSettings } from '../../helpers/legacy-studio-settings'
import { AdfDatabase } from '../../../src/main/adf/adf-database'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { extractRawX25519PublicKey, generateX25519KeyPair } from '../../../src/main/crypto/envelope-crypto'
import {
  claimAgentWorkspace,
  envelopeSlotKeys,
  readAttestations,
  readEnvelopeStatus,
  reissueAttestations,
  removeSharePassword,
  setSharePassword,
  unlockWithSharePassword,
} from '../../../src/main/services/envelope-actions'

let rootDir: string
let settings: LegacyStudioSettings

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'adf-envelope-actions-'))
  h.userDataDir = join(rootDir, 'userData')
  mkdirSync(h.userDataDir, { recursive: true })
  settings = new LegacyStudioSettings()
  settings.getOwnerIdentity().ensureIdentity()
})

afterEach(() => { rmSync(rootDir, { recursive: true, force: true }) })

function provisioned(name: string): AdfWorkspace {
  const ws = AdfWorkspace.create(join(rootDir, `${name}.adf`), { name })
  settings.getOwnerIdentity().ensureWorkspaceIdentity(ws)
  return ws
}

const unlock = (ws: AdfWorkspace) => settings.getOwnerIdentity().unlockWorkspaceEnvelopes(ws)

describe('envelope status and share password', () => {
  it('reports both envelopes and the share-password slot', () => {
    const ws = provisioned('agent-1')
    try {
      const svc = settings.getOwnerIdentity()
      expect(readEnvelopeStatus(ws, svc, unlock)).toEqual({ success: true, identity: 'unlocked', credentials: 'unlocked', sharePasswordSet: false })
      expect(setSharePassword(ws, 'short')).toEqual({ success: false, error: 'Share password must be at least 8 characters' })
      expect(setSharePassword(ws, 'correct horse')).toEqual({ success: true })
      expect(setSharePassword(ws, 'battery staple')).toEqual({ success: true })
      expect((ws.readEnvelopeSlots('credentials') ?? []).filter((s) => s.type === 'password')).toHaveLength(1)
      expect(readEnvelopeStatus(ws, svc, unlock).sharePasswordSet).toBe(true)
      expect(removeSharePassword(ws)).toEqual({ success: true })
      expect(readEnvelopeStatus(ws, svc, unlock).sharePasswordSet).toBe(false)
    } finally {
      ws.close()
    }
  })

  it('unlock with the share password: wrong, session-only (adopt false), adopt', () => {
    const filePath = join(rootDir, 'agent-2.adf')
    const ws = provisioned('agent-2')
    setSharePassword(ws, 'correct horse')
    ws.close()
    // A fresh open is locked until something unlocks it.
    const fresh = AdfWorkspace.open(filePath)
    try {
      const svc = settings.getOwnerIdentity()
      expect(unlockWithSharePassword(fresh, 'wrong password', undefined, svc)).toEqual({ success: false, error: 'Wrong password' })
      expect(unlockWithSharePassword(fresh, 'correct horse', false, svc)).toEqual({ success: true, adopted: false, credentials: 'unlocked' })
      expect(unlockWithSharePassword(fresh, 'correct horse', true, svc)).toEqual({ success: true, adopted: true, credentials: 'unlocked' })
      // The password slot survives adoption (multi-route).
      expect((fresh.readEnvelopeSlots('credentials') ?? []).some((s) => s.type === 'password')).toBe(true)
    } finally {
      fresh.close()
    }
  }, 30_000) // password-slot KDF runs several times; slow under a loaded machine
})

describe('a share password that goes away', () => {
  const slotKeys = () => envelopeSlotKeys(settings.getOwnerIdentity().getEnvelopeRecipients()!)
  const byPassword = (path: string, password: string) => {
    const ws = AdfWorkspace.open(path)
    try {
      return ws.unlockEnvelopeWithPassword('credentials', password) ? ws.getIdentity('app:token') : null
    } finally {
      ws.close()
    }
  }

  it('change and removal give the credentials a new key; the old password and an earlier copy open nothing stored later', () => {
    const path = join(rootDir, 'agent-9.adf')
    const ws = provisioned('agent-9')
    try {
      ws.setIdentity('app:token', 'first')
      expect(setSharePassword(ws, 'correct horse', slotKeys())).toEqual({ success: true })
      ws.checkpoint()
      const earlier = join(rootDir, 'earlier.adf')
      copyFileSync(path, earlier)
      expect(byPassword(earlier, 'correct horse')).toBe('first')

      expect(setSharePassword(ws, 'battery staple', slotKeys())).toEqual({ success: true })
      ws.setIdentity('app:token', 'second')
      expect(ws.getIdentity('app:token')).toBe('second')
      expect(byPassword(path, 'correct horse')).toBeNull()
      expect(byPassword(path, 'battery staple')).toBe('second')

      // What the earlier copy's reader has: its key. The later file's rows do not open with it.
      const old = AdfWorkspace.open(earlier)
      try {
        old.unlockEnvelopeWithPassword('credentials', 'correct horse')
        const row = ws.getDatabase().getIdentityRaw('app:token')!
        old.getDatabase().setIdentityRaw('app:token', row.value, row.encryption_algo, null, null)
        expect(old.getIdentity('app:token')).toBeNull()
      } finally {
        old.close()
      }

      expect(removeSharePassword(ws, slotKeys())).toEqual({ success: true })
      expect(byPassword(path, 'battery staple')).toBeNull()
      expect(ws.getIdentity('app:token')).toBe('second')
    } finally {
      ws.close()
    }
    const reopened = AdfWorkspace.open(path)
    try {
      unlock(reopened)
      expect(reopened.getIdentity('app:token')).toBe('second')
    } finally {
      reopened.close()
    }
  }, 30_000)

  it('says so when a slot of another install keeps the key as it is', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ws = provisioned('agent-10')
    try {
      ws.addEnvelopeKeySlot('credentials', 'runtime', 'did:key:zOtherInstall', extractRawX25519PublicKey(generateX25519KeyPair().publicKey))
      setSharePassword(ws, 'correct horse', slotKeys())
      const kept = expect.stringContaining('keep their encryption key')
      expect(warn).not.toHaveBeenCalledWith(kept)
      const before = ws.readEnvelopeSlots('credentials')!.filter((s) => s.type !== 'password')
      expect(removeSharePassword(ws, slotKeys())).toEqual({ success: true })
      expect(ws.readEnvelopeSlots('credentials')).toEqual(before)
      expect(warn).toHaveBeenCalledWith(kept)
    } finally {
      warn.mockRestore()
      ws.close()
    }
  }, 30_000)
})

describe('a shared copy with a share password', () => {
  async function sharedCopy(name: string): Promise<string> {
    const ws = provisioned(name)
    ws.setIdentity('app:token', 'sealed-value')
    setSharePassword(ws, 'correct horse')
    ws.close()
    // Written while the envelope is locked, so stored plain.
    const locked = AdfWorkspace.open(join(rootDir, `${name}.adf`))
    locked.setIdentity('app:late', 'PLAIN-CREDENTIAL')
    expect(locked.getIdentityRow('app:late')!.encryption_algo).toBe('plain')
    locked.close()
    const dest = join(rootDir, `${name}-copy.adf`)
    await AdfDatabase.snapshotForSend(join(rootDir, `${name}.adf`), dest, 'full')
    return dest
  }

  it('leaves out credentials the password does not protect; the recipient enters the password and claims', async () => {
    const copy = await sharedCopy('agent-11')
    expect(readFileSync(copy).includes('PLAIN-CREDENTIAL')).toBe(false)

    const other = join(rootDir, 'other-user')
    mkdirSync(other)
    h.userDataDir = other
    const recipient = new LegacyStudioSettings().getOwnerIdentity()
    recipient.ensureIdentity()
    const ws = AdfWorkspace.open(copy)
    try {
      expect(ws.getIdentityRow('app:late')).toBeNull()
      recipient.unlockWorkspaceEnvelopes(ws)
      expect(ws.getIdentity('app:token')).toBeNull()
      expect(unlockWithSharePassword(ws, 'correct horse', false, recipient)).toMatchObject({ success: true })
      expect(claimAgentWorkspace(ws, { derivedKey: null, svc: recipient, ensureRuntimeIdentity: () => {}, onPasswordRemoved: () => {} })).toMatchObject({ success: true })
      const holders = ws.readEnvelopeSlots('credentials')!.map((s) => (s.type === 'password' ? 'password' : s.recipient_did))
      expect(holders.sort()).toEqual([recipient.getOwnerDid(), recipient.getRuntimeDid(), 'password'].sort())
    } finally {
      ws.close()
    }
    const again = AdfWorkspace.open(copy)
    try {
      recipient.unlockWorkspaceEnvelopes(again)
      expect(again.getIdentity('app:token')).toBe('sealed-value')
    } finally {
      again.close()
    }
  }, 30_000)

  it('opens for its owner without the password', async () => {
    const copy = await sharedCopy('agent-12')
    const svc = settings.getOwnerIdentity()
    const ws = AdfWorkspace.open(copy)
    try {
      svc.ensureWorkspaceIdentity(ws)
      unlock(ws)
      expect(ws.getIdentity('app:token')).toBe('sealed-value')
    } finally {
      ws.close()
    }
  }, 30_000)
})

describe('attestations', () => {
  it('reads and reissues the owner/operator attestations', () => {
    const ws = provisioned('agent-3')
    try {
      const svc = settings.getOwnerIdentity()
      const before = readAttestations(ws)
      expect(before.did).toBe(ws.getDid())
      expect(before.attestations.length).toBeGreaterThan(0)
      const after = reissueAttestations(ws, svc)
      expect(after.success).toBe(true)
      expect((after as { attestations: unknown[] }).attestations.length).toBeGreaterThan(0)
    } finally {
      ws.close()
    }
    const bare = AdfWorkspace.create(join(rootDir, 'agent-4.adf'), { name: 'agent-4' })
    try {
      expect(reissueAttestations(bare, settings.getOwnerIdentity())).toEqual({ success: false, error: 'Agent has no DID — generate keys first' })
      expect(readAttestations(bare)).toEqual({ attestations: [], did: null })
    } finally {
      bare.close()
    }
  })
})

describe('claimAgentWorkspace', () => {
  it('claims an identity-less file under the local owner', () => {
    const ws = AdfWorkspace.create(join(rootDir, 'agent-5.adf'), { name: 'agent-5' })
    try {
      const svc = settings.getOwnerIdentity()
      const ensureRuntimeIdentity = vi.fn(() => settings.ensureRuntimeIdentity())
      const result = claimAgentWorkspace(ws, { derivedKey: null, svc, ensureRuntimeIdentity, onPasswordRemoved: () => {} })
      expect(result).toEqual({ success: true, did: ws.getDid() })
      expect(ensureRuntimeIdentity).toHaveBeenCalled()
      expect(ws.getMeta('adf_owner_did')).toBe(svc.getOwnerDid())
    } finally {
      ws.close()
    }
  })

  it('refuses a password-protected file without the derived key, and without recipients', () => {
    const ws = AdfWorkspace.create(join(rootDir, 'agent-6.adf'), { name: 'agent-6' })
    try {
      ws.generateIdentityKeys(null)
      ws.setPassword('hunter22')
      const svc = settings.getOwnerIdentity()
      expect(claimAgentWorkspace(ws, { derivedKey: null, svc, ensureRuntimeIdentity: () => {}, onPasswordRemoved: () => {} }))
        .toEqual({ success: false, error: 'File is password-protected — enter the password before claiming' })
    } finally {
      ws.close()
    }
    const ws2 = AdfWorkspace.create(join(rootDir, 'agent-7.adf'), { name: 'agent-7' })
    try {
      const noKeys = Object.assign(Object.create(settings.getOwnerIdentity()), { getEnvelopeRecipients: () => null }) as Parameters<typeof claimAgentWorkspace>[1]['svc']
      expect(claimAgentWorkspace(ws2, { derivedKey: null, svc: noKeys, ensureRuntimeIdentity: () => {}, onPasswordRemoved: () => {} }))
        .toEqual({ success: false, error: 'Owner and runtime encryption keys are unavailable (keystore locked?), so the template cannot be claimed securely.' })
      expect(claimAgentWorkspace(ws2, { derivedKey: null, svc: settings.getOwnerIdentity(), ensureRuntimeIdentity: () => { throw new Error('no owner') }, onPasswordRemoved: () => {} }))
        .toEqual({ success: false, error: 'Error: no owner' })
    } finally {
      ws2.close()
    }
  })

  it('removes a password first when the derived key is known', () => {
    const ws = AdfWorkspace.create(join(rootDir, 'agent-8.adf'), { name: 'agent-8' })
    try {
      ws.generateIdentityKeys(null)
      ws.setPassword('hunter22')
      const key = ws.unlockWithPassword('hunter22')
      const onPasswordRemoved = vi.fn()
      const result = claimAgentWorkspace(ws, { derivedKey: key, svc: settings.getOwnerIdentity(), ensureRuntimeIdentity: () => {}, onPasswordRemoved })
      expect(result.success).toBe(true)
      expect(onPasswordRemoved).toHaveBeenCalledTimes(1)
      expect(ws.isPasswordProtected()).toBe(false)
    } finally {
      ws.close()
    }
  })
})

describe('envelope actions: boundaries the review called out', () => {
  type FakeWs = Parameters<typeof readEnvelopeStatus>[0]
  const svc = { getOwnerDid: () => 'did:key:zOwner', getRuntimeDid: () => 'did:key:zRuntime' } as unknown as Parameters<typeof readEnvelopeStatus>[1]

  it("a 'foreign' envelope with one of this install's key slots reads 'locked'; with only others' slots it stays 'foreign'", () => {
    const slots: Record<string, Array<{ type: string; recipient_did?: string }>> = {
      identity: [{ type: 'owner', recipient_did: 'did:key:zOwner' }],
      credentials: [{ type: 'password' }, { type: 'owner', recipient_did: 'did:key:zSomeoneElse' }],
    }
    const ws = {
      getEnvelopeState: () => 'foreign',
      readEnvelopeSlots: (name: string) => slots[name],
    } as unknown as FakeWs
    expect(readEnvelopeStatus(ws, svc, () => {})).toEqual({ success: true, identity: 'locked', credentials: 'foreign', sharePasswordSet: true })
    // A password slot never counts as ours, whatever it names.
    slots.credentials = [{ type: 'password', recipient_did: 'did:key:zOwner' }]
    expect(readEnvelopeStatus(ws, svc, () => {}).credentials).toBe('foreign')
  })

  it('share password: 7 characters refused, 8 accepted', () => {
    const calls: string[] = []
    const ws = {
      replaceSharePassword: (pw: string) => { calls.push(`replace:${pw.length}`); return { replaced: false, rekeyed: false } },
    } as unknown as FakeWs
    expect(setSharePassword(ws, '1234567')).toEqual({ success: false, error: 'Share password must be at least 8 characters' })
    expect(calls).toEqual([])
    expect(setSharePassword(ws, '12345678')).toEqual({ success: true })
    expect(calls).toEqual(['replace:8'])
  })

  it('adopting seals rows written plain while the envelope was locked; session-only unlock writes nothing', () => {
    const calls: string[] = []
    const ws = {
      unlockEnvelopeWithPassword: () => true,
      getEnvelopeState: () => 'unlocked',
      adoptEnvelope: () => { calls.push('adopt') },
      sealPlainRowsIntoEnvelopes: () => { calls.push('seal') },
    } as unknown as FakeWs
    const owner = {
      ...svc,
      getOwnerDid: () => 'did:key:zOwner',
      getRuntimeDid: () => 'did:key:zRuntime',
      getOwnerEncPublicKey: () => Buffer.alloc(32, 1),
      getRuntimeEncPublicKey: () => Buffer.alloc(32, 2),
    } as unknown as Parameters<typeof unlockWithSharePassword>[3]
    expect(unlockWithSharePassword(ws, 'pw', false, owner)).toEqual({ success: true, adopted: false, credentials: 'unlocked' })
    expect(calls).toEqual([])
    expect(unlockWithSharePassword(ws, 'pw', true, owner)).toEqual({ success: true, adopted: true, credentials: 'unlocked' })
    expect(calls).toEqual(['adopt', 'seal'])
    // Without local enc keys: no adopt, still sealed, and a warning.
    calls.length = 0
    const noKeys = { ...owner, getOwnerEncPublicKey: () => null } as unknown as typeof owner
    expect(unlockWithSharePassword(ws, 'pw', undefined, noKeys)).toMatchObject({ success: true, adopted: false, warning: expect.stringMatching(/session only/) })
    expect(calls).toEqual(['seal'])
  })
})
