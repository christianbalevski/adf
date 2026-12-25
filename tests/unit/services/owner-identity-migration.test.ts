import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

// encryptionAvailable/decryptThrows default to a usable (fake) keychain; the
// locked-secret tests flip them per case.
const h = vi.hoisted(() => ({ userDataDir: '', encryptionAvailable: true, decryptThrows: false }))

vi.mock('electron', () => ({
  app: { getPath: () => h.userDataDir, on: () => {}, getName: () => 't', getVersion: () => '0' },
  safeStorage: {
    isEncryptionAvailable: () => h.encryptionAvailable,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => {
      if (h.decryptThrows) throw new Error('keychain access denied')
      return b.toString()
    }
  },
  shell: { openExternal: async () => {} },
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
  BrowserWindow: class {},
  dialog: {}
}))

import { LegacyStudioSettings } from '../../helpers/legacy-studio-settings'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { appendAdfAttestation, createAttestation, readAdfAttestations, verifyAttestation } from '../../../src/main/services/attestation.service'
import { extractRawPublicKey, generateEd25519KeyPair, publicKeyToDid } from '../../../src/main/crypto/identity-crypto'
import { deriveOwnerIdentity, generateMnemonic } from '../../../src/main/crypto/mnemonic-identity'

const LEGACY_OWNER = 'did:key:zLegacyOwner111'
const LEGACY_RUNTIME = 'did:key:zLegacyRuntime111'

let rootDir: string
let trackedDir: string

function seedSettings(data: Record<string, unknown>): void {
  writeFileSync(join(h.userDataDir, 'adf-settings.json'), JSON.stringify(data), 'utf-8')
}

function makeAdf(name: string, opts?: { ownerDid?: string; runtimeDid?: string; withKeys?: boolean; password?: string }): string {
  const filePath = join(trackedDir, `${name}.adf`)
  const ws = AdfWorkspace.create(filePath, { name })
  try {
    if (opts?.withKeys) ws.generateIdentityKeys(null)
    if (opts?.ownerDid) ws.setMeta('adf_owner_did', opts.ownerDid, 'readonly')
    if (opts?.runtimeDid) ws.setMeta('adf_runtime_did', opts.runtimeDid, 'readonly')
    if (opts?.password) ws.setPassword(opts.password)
  } finally {
    ws.close()
  }
  return filePath
}

/** Only a reviewed file (or one that proves its owner) is restamped. */
function idOf(filePath: string): string {
  const ws = AdfWorkspace.open(filePath)
  try {
    return ws.getAgentConfig().id
  } finally {
    ws.close()
  }
}

function readMeta(filePath: string, key: string): string | null {
  const ws = AdfWorkspace.open(filePath)
  try {
    return ws.getMeta(key)
  } finally {
    ws.close()
  }
}

const legacyOwners = (settings: LegacyStudioSettings) => settings.get('legacyOwnerDids') ?? []

beforeEach(() => {
  h.encryptionAvailable = true
  h.decryptThrows = false
  rootDir = mkdtempSync(join(tmpdir(), 'adf-owner-identity-'))
  h.userDataDir = join(rootDir, 'userData')
  // getUserDataPath() prefers the env var over the mocked app.getPath.
  process.env.ADF_USER_DATA_DIR = h.userDataDir
  trackedDir = join(rootDir, 'agents')
  mkdirSync(h.userDataDir, { recursive: true })
  mkdirSync(trackedDir, { recursive: true })
})

afterEach(() => {
  rmSync(rootDir, { recursive: true, force: true })
})

describe('OwnerIdentityService.ensureIdentity', () => {
  it('fresh install: mints mnemonic-backed owner + runtime identity with delegation', () => {
    const settings = new LegacyStudioSettings()
    const { ownerDid, runtimeDid, migrated } = settings.getOwnerIdentity().ensureIdentity()

    expect(migrated).toBe(false)
    expect(ownerDid.startsWith('did:key:z')).toBe(true)
    expect(runtimeDid.startsWith('did:key:z')).toBe(true)
    expect(ownerDid).not.toBe(runtimeDid)

    expect(settings.get('ownerSeedBackupConfirmed')).toBe(false)
    expect(legacyOwners(settings)).toEqual([])

    // Runtime delegation verifies: owner attests the runtime key
    const delegation = settings.getOwnerIdentity().getRuntimeDelegation()
    expect(delegation).not.toBeNull()
    expect(delegation!.issuer).toBe(ownerDid)
    expect(delegation!.role).toBe('runtime')
    expect(verifyAttestation(delegation!, { expectedSubject: runtimeDid })).toBe(true)

    // Mnemonic re-derives the same owner DID
    const mnemonic = settings.getSecret('ownerMnemonic')
    expect(deriveOwnerIdentity(mnemonic!).did).toBe(ownerDid)
  })

  it('upgrade: migrates legacy DIDs, restamps matching ADFs only, attests keyed files', () => {
    const mine = makeAdf('mine', { ownerDid: LEGACY_OWNER, runtimeDid: LEGACY_RUNTIME, withKeys: true })
    seedSettings({ ownerDid: LEGACY_OWNER, runtimeDid: LEGACY_RUNTIME, trackedDirectories: [trackedDir], reviewedAgents: [idOf(mine)] })
    const foreign = makeAdf('foreign', { ownerDid: 'did:key:zSomeoneElse', withKeys: true })
    const unstamped = makeAdf('unstamped', { withKeys: true })

    const settings = new LegacyStudioSettings()
    const { ownerDid, runtimeDid, migrated } = settings.getOwnerIdentity().ensureIdentity()

    expect(migrated).toBe(true)
    expect(ownerDid).not.toBe(LEGACY_OWNER)
    expect(legacyOwners(settings)).toEqual([LEGACY_OWNER])

    // Owner-matched file: restamped + attested
    expect(readMeta(mine, 'adf_owner_did')).toBe(ownerDid)
    expect(readMeta(mine, 'adf_runtime_did')).toBe(runtimeDid)
    const ws = AdfWorkspace.open(mine)
    try {
      const atts = readAdfAttestations(ws)
      expect(atts.length).toBeGreaterThanOrEqual(1)
      const ownerAtt = atts.find((a) => a.role === 'owner')!
      expect(ownerAtt.issuer).toBe(ownerDid)
      expect(verifyAttestation(ownerAtt, { expectedSubject: ws.getDid()! })).toBe(true)
    } finally {
      ws.close()
    }

    // Foreign + unstamped files: untouched
    expect(readMeta(foreign, 'adf_owner_did')).toBe('did:key:zSomeoneElse')
    expect(readMeta(unstamped, 'adf_owner_did')).toBeNull()
  })

  it('restamps password-locked files (attestations live in adf_meta, not the encrypted keystore)', () => {
    const locked = makeAdf('locked', { ownerDid: LEGACY_OWNER, withKeys: true, password: 'hunter2' })
    seedSettings({ ownerDid: LEGACY_OWNER, trackedDirectories: [trackedDir], reviewedAgents: [idOf(locked)] })

    const settings = new LegacyStudioSettings()
    const { ownerDid } = settings.getOwnerIdentity().ensureIdentity()

    expect(readMeta(locked, 'adf_owner_did')).toBe(ownerDid)
    const ws = AdfWorkspace.open(locked)
    try {
      expect(ws.isPasswordProtected()).toBe(true)
      expect(readAdfAttestations(ws).length).toBeGreaterThanOrEqual(1)
    } finally {
      ws.close()
    }
  })

  it('is idempotent: second launch changes nothing', () => {
    seedSettings({ ownerDid: LEGACY_OWNER, trackedDirectories: [trackedDir] })
    const settings = new LegacyStudioSettings()
    const first = settings.getOwnerIdentity().ensureIdentity()

    const settings2 = new LegacyStudioSettings()
    const second = settings2.getOwnerIdentity().ensureIdentity()
    expect(second.migrated).toBe(false)
    expect(second.ownerDid).toBe(first.ownerDid)
    expect(second.runtimeDid).toBe(first.runtimeDid)
    expect(legacyOwners(settings2)).toEqual([LEGACY_OWNER])
  })
})

describe('OwnerIdentityService.ensureIdentity with a locked mnemonic', () => {
  const EXISTING_OWNER = 'did:key:zExistingOwner111'
  const EXISTING_RUNTIME = 'did:key:zExistingRuntime111'
  const LOCKED_MNEMONIC = 'safe:' + Buffer.from('not-really-ciphertext').toString('base64')
  const LOCKED_RUNTIME_KEY = 'safe:' + Buffer.from('not-really-a-key').toString('base64')
  const LOCKED_ENC_KEY = 'safe:' + Buffer.from('not-really-an-enc-key').toString('base64')

  let consoleError: ReturnType<typeof vi.spyOn>
  let consoleWarn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    consoleError.mockRestore()
    consoleWarn.mockRestore()
  })

  function seedLockedIdentity(): void {
    seedSettings({
      ownerDid: EXISTING_OWNER,
      runtimeDid: EXISTING_RUNTIME,
      ownerMnemonic: LOCKED_MNEMONIC,
      runtimePrivateKey: LOCKED_RUNTIME_KEY,
      runtimeEncPrivateKey: LOCKED_ENC_KEY,
      trackedDirectories: [trackedDir]
    })
  }

  function readSettingsFile(): Record<string, unknown> {
    return JSON.parse(readFileSync(join(h.userDataDir, 'adf-settings.json'), 'utf-8'))
  }

  function expectNothingRotated(settings: LegacyStudioSettings): void {
    const raw = readSettingsFile()
    expect(raw.ownerMnemonic).toBe(LOCKED_MNEMONIC)
    expect(raw.ownerDid).toBe(EXISTING_OWNER)
    expect(raw.runtimeDid).toBe(EXISTING_RUNTIME)
    expect(raw.runtimePrivateKey).toBe(LOCKED_RUNTIME_KEY)
    expect(raw.runtimeEncPrivateKey).toBe(LOCKED_ENC_KEY)

    expect(settings.secretStatus('ownerMnemonic')).toBe('locked')
    expect(legacyOwners(settings)).toEqual([])
    expect(settings.get('legacyRuntimeDids') ?? []).toEqual([])
  }

  it('refuses to re-mint when the blob is present but decryption fails', () => {
    h.encryptionAvailable = true
    h.decryptThrows = true
    seedLockedIdentity()

    const settings = new LegacyStudioSettings()
    const result = settings.getOwnerIdentity().ensureIdentity()

    expect(result).toEqual({ ownerDid: EXISTING_OWNER, runtimeDid: EXISTING_RUNTIME, migrated: false })
    expectNothingRotated(settings)
  })

  it('refuses to re-mint when safeStorage is unavailable but a blob exists', () => {
    h.encryptionAvailable = false
    seedLockedIdentity()

    const settings = new LegacyStudioSettings()
    const result = settings.getOwnerIdentity().ensureIdentity()

    expect(result).toEqual({ ownerDid: EXISTING_OWNER, runtimeDid: EXISTING_RUNTIME, migrated: false })
    expectNothingRotated(settings)
  })

  it('leaves a locked runtime encryption keypair alone while the mnemonic still reads', () => {
    // Mnemonic stored plaintext (readable) but the enc key is a stale blob:
    // ensureEncryptionKeys must not mint over it.
    const mnemonic = generateMnemonic()
    h.encryptionAvailable = false
    seedSettings({
      // A plain-text phrase with no keychain: the user kept unencrypted storage at launch.
      secretStoragePolicy: 'plaintext',
      ownerDid: deriveOwnerIdentity(mnemonic).did,
      runtimeDid: EXISTING_RUNTIME,
      ownerMnemonic: mnemonic,
      runtimeEncPrivateKey: LOCKED_ENC_KEY,
      runtimeEncPublicKey: 'stale-public-half'
    })

    const settings = new LegacyStudioSettings()
    settings.getOwnerIdentity().ensureIdentity()

    const raw = readSettingsFile()
    expect(raw.runtimeEncPrivateKey).toBe(LOCKED_ENC_KEY)
    expect(raw.runtimeEncPublicKey).toBe('stale-public-half')
  })

  it('a genuinely absent mnemonic still mints (fresh install unchanged)', () => {
    const settings = new LegacyStudioSettings()
    const { ownerDid, runtimeDid } = settings.getOwnerIdentity().ensureIdentity()

    expect(ownerDid.startsWith('did:key:z')).toBe(true)
    expect(runtimeDid.startsWith('did:key:z')).toBe(true)

    expect(settings.secretStatus('ownerMnemonic')).toBe('ok')
  })
})

describe('OwnerIdentityService.importMnemonic', () => {
  it('converges to the imported identity and restamps local files', () => {
    seedSettings({ trackedDirectories: [trackedDir] })
    const settings = new LegacyStudioSettings()
    const before = settings.getOwnerIdentity().ensureIdentity()

    const mine = makeAdf('mine', { ownerDid: before.ownerDid, withKeys: true })
    settings.set('reviewedAgents', [idOf(mine)])

    // Import a "machine A" mnemonic
    const sharedMnemonic = generateMnemonic()
    const expected = deriveOwnerIdentity(sharedMnemonic)
    const result = settings.getOwnerIdentity().importMnemonic(sharedMnemonic)

    expect(result.ownerDid).toBe(expected.did)
    expect(result.restamped).toBe(1)
    expect(readMeta(mine, 'adf_owner_did')).toBe(expected.did)

    expect(legacyOwners(settings)).toContain(before.ownerDid)
    expect(settings.get('ownerSeedBackupConfirmed')).toBe(true)

    // Runtime delegation re-signed under the imported owner
    const delegation = settings.getOwnerIdentity().getRuntimeDelegation()
    expect(delegation!.issuer).toBe(expected.did)
    expect(verifyAttestation(delegation!, { expectedSubject: before.runtimeDid })).toBe(true)
  })

  it('rejects invalid phrases', () => {
    const settings = new LegacyStudioSettings()
    settings.getOwnerIdentity().ensureIdentity()
    expect(() => settings.getOwnerIdentity().importMnemonic('twelve garbage words that are not a bip39 phrase at all')).toThrow(/Invalid mnemonic/)
  })
})

describe('secret redaction', () => {
  it('getAll never exposes the mnemonic or runtime private key', () => {
    const settings = new LegacyStudioSettings()
    settings.getOwnerIdentity().ensureIdentity()
    const all = settings.getAll()
    expect(all.ownerMnemonic).toBeUndefined()
    expect(all.runtimePrivateKey).toBeUndefined()
    // But they are persisted on disk (plaintext fallback in this mock)
    const raw = JSON.parse(readFileSync(join(h.userDataDir, 'adf-settings.json'), 'utf-8'))
    expect(raw.ownerMnemonic).toBeDefined()
  })
})

describe('OwnerIdentityService with a phrase of another owner than the settings name', () => {
  it('never signs with it, and keeps it', () => {
    const old = generateMnemonic()
    new LegacyStudioSettings().getOwnerIdentity().importMnemonic(old)
    const path = join(h.userDataDir, 'adf-settings.json')
    const disk = JSON.parse(readFileSync(path, 'utf-8'))
    const next = deriveOwnerIdentity(generateMnemonic()).did
    writeFileSync(path, JSON.stringify({ ...disk, ownerDid: next }), 'utf-8')

    const settings = new LegacyStudioSettings()
    const svc = settings.getOwnerIdentity()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(svc.ensureIdentity()).toMatchObject({ ownerDid: next, migrated: false })
    expect(warn.mock.calls.some((c) => String(c[0]).includes('does not match mnemonic-derived'))).toBe(true)
    warn.mockRestore()
    expect(settings.getSecret('ownerMnemonic')).toBe(old)
    expect(svc.getOwnerSigningKey()).toBeNull()
  })
})

describe('OwnerIdentityService.restampAndAttest', () => {
  it('a file with no runtime stamp still gets an operator attestation from this runtime', () => {
    h.encryptionAvailable = true
    const settings = new LegacyStudioSettings()
    const svc = settings.getOwnerIdentity()
    svc.ensureIdentity()
    settings.set('legacyOwnerDids', [LEGACY_OWNER])
    const filePath = makeAdf('agent-2', { ownerDid: LEGACY_OWNER, withKeys: true })
    const ws = AdfWorkspace.open(filePath)
    try {
      expect(svc.restampAndAttest(ws)).toMatchObject({ restamped: true, attested: true })
      const operators = readAdfAttestations(ws).filter((a) => a.role === 'operator')
      expect(operators.map((a) => a.issuer)).toEqual([svc.getRuntimeDid()])
      expect(verifyAttestation(operators[0], { expectedSubject: ws.getDid()! })).toBe(true)
    } finally {
      ws.close()
    }
  })

  it('keeps the operator attestations of a file stamped by another runtime', () => {
    h.encryptionAvailable = true
    const settings = new LegacyStudioSettings()
    const svc = settings.getOwnerIdentity()
    svc.ensureIdentity()
    settings.set('legacyOwnerDids', [LEGACY_OWNER])
    const other = generateEd25519KeyPair()
    const otherDid = publicKeyToDid(extractRawPublicKey(other.publicKey))
    const filePath = makeAdf('agent-1', { ownerDid: LEGACY_OWNER, runtimeDid: otherDid, withKeys: true })
    const ws = AdfWorkspace.open(filePath)
    try {
      const subject = ws.getDid()!
      const operator = createAttestation({ issuer: otherDid, subject, role: 'operator', issued_at: new Date().toISOString() }, other.privateKey)
      appendAdfAttestation(ws, operator)
      expect(svc.restampAndAttest(ws)).toMatchObject({ restamped: true, attested: true })
      const atts = readAdfAttestations(ws)
      expect(atts.filter((a) => a.role === 'owner').map((a) => a.issuer)).toEqual([svc.getOwnerDid()])
      expect(atts.filter((a) => a.role === 'operator')).toEqual([operator])
      expect(verifyAttestation(operator, { expectedSubject: subject })).toBe(true)
    } finally {
      ws.close()
    }
  })
})
