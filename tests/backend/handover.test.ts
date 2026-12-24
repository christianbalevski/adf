/**
 * Boot handover (design daemon-backend.md §11, tracker W4-A): what a Studio
 * that ran the agents itself (0.8.x and older) kept moves into the daemon.
 * ChatGPT, Grok and app MCP OAuth sessions stay alive against a provider whose refresh tokens rotate; every move
 * is write, verify, delete, and a crash at any point leaves a complete copy.
 *
 * Studio's safeStorage is a fake codec; the daemon side is the real code
 * (subscription-token-store under Node, credential-cipher, DaemonAppOAuthStore)
 * on an in-memory keychain. Never touches the real keychain.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, mkdirSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  handoverNeedsKeychain,
  conflictAccountLabels,
  readHandoverMarker,
  REPLACED_TOKEN_PATTERN,
  REPLACED_TOKEN_MAX_AGE_DAYS,
  runHandover,
  syncStudioRuntimeEntry,
  type HandoverDeps,
  type SessionConflict,
  type StudioSecretCodec,
} from '../../src/main/backend/handover'
import { decryptCredential, encryptCredential, resetCredentialKeyCache } from '../../src/main/utils/credential-cipher'
import { createSubscriptionTokenStore } from '../../src/main/providers/subscription-token-store'
import {
  chunkedSecretDelete,
  chunkedSecretRead,
  chunkedSecretWrite,
  DaemonAppOAuthStore,
  daemonAppOAuthAccount,
  MAX_SECRET_CHUNKS,
  MCP_OAUTH_SETTINGS_KEY,
  SECRET_CHUNK_CHARS,
  splitOnCodePoints,
} from '../../src/main/services/mcp-oauth-store'
import type { McpOAuthRecord } from '../../src/main/services/mcp-oauth.types'
import { settingsScope } from '../../src/main/services/provider-key-store'
import { generateEd25519KeyPair, extractRawPublicKey, publicKeyToDid } from '../../src/main/crypto/identity-crypto'
import { generateX25519KeyPair, extractRawX25519PublicKey } from '../../src/main/crypto/envelope-crypto'
import { deriveOwnerIdentity, generateMnemonic } from '../../src/main/crypto/mnemonic-identity'
import { createAttestation } from '../../src/main/services/attestation.service'
import { studioRuntimeAccount, studioRuntimeScope, verifyStudioRuntimeEntry } from '../../src/main/daemon/studio-runtime-entry'
import { OWNER_MNEMONIC_ACCOUNT } from '../../src/main/services/owner-secret-store'
import { fakeKeychain } from '../helpers/studio-runtime-entry'

// --- fakes --------------------------------------------------------------------

/** Studio's safeStorage stand-in: `safe:` values only this codec opens. */
const studioCodec: StudioSecretCodec & { encrypt(plain: string): string } = {
  available: () => true,
  encrypt: (plain) => 'safe:' + Buffer.from(`studio-safe:${plain}`).toString('base64'),
  decrypt: (stored) => {
    if (!stored.startsWith('safe:')) return null
    const text = Buffer.from(stored.slice(5), 'base64').toString('utf-8')
    return text.startsWith('studio-safe:') ? text.slice('studio-safe:'.length) : null
  },
}

/** An OAuth server whose refresh tokens rotate: each refresh token works once. */
class RotatingAuthServer {
  /** subject#login → current refresh token: each login (sign-in) is its own refresh-token family. */
  private live = new Map<string, string>()
  issue(subject: string, login = 'default'): { access_token: string; refresh_token: string; expires_at: number; account_id: string } {
    const refresh = `rt-${randomBytes(6).toString('hex')}`
    this.live.set(`${subject}#${login}`, refresh)
    return { access_token: `at-${randomBytes(6).toString('hex')}`, refresh_token: refresh, expires_at: Date.now() + 3_600_000 + this.live.size, account_id: subject }
  }
  refresh(subject: string, refreshToken: string, login = 'default') {
    if (this.live.get(`${subject}#${login}`) !== refreshToken) throw new Error(`invalid_grant: ${subject} refresh token was already used (session lost)`)
    return this.issue(subject, login)
  }
}

let dir: string
let settingsPath: string
let keychain: ReturnType<typeof fakeKeychain>
let auth: RotatingAuthServer
const previousUserData = process.env.ADF_USER_DATA_DIR

function deps(over: Partial<HandoverDeps> = {}): HandoverDeps {
  return {
    userDataDir: dir,
    settingsPath,
    studioSecrets: studioCodec,
    daemonCipher: { encrypt: encryptCredential, decrypt: (raw) => decryptCredential(raw, '[test]') },
    daemonSecrets: keychain.backend,
    log: () => {},
    ...over,
  }
}

function readSettings(): Record<string, unknown> {
  return JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>
}
function writeSettings(data: Record<string, unknown>): void {
  writeFileSync(settingsPath, JSON.stringify(data, null, 2))
}

// --- the two sides of each store ---------------------------------------------------

const SUBS = [
  { name: 'ChatGPT', dir: 'chatgpt-subscription', subject: 'acct-chatgpt-1' },
  { name: 'Grok', dir: 'grok-subscription', subject: 'acct-grok-1' },
] as const

/** An older Studio: auth.json under safeStorage. */
function studioTokens(sub: (typeof SUBS)[number]) {
  const path = join(dir, sub.dir, 'auth.json')
  return {
    path,
    exists: () => existsSync(path),
    read: () => JSON.parse(studioCodec.decrypt(readFileSync(path, 'utf-8'))!) as ReturnType<RotatingAuthServer['issue']>,
    write: (t: object) => { mkdirSync(join(dir, sub.dir), { recursive: true }); writeFileSync(path, studioCodec.encrypt(JSON.stringify(t))) },
  }
}

/** The daemon: the real token store, which under Node uses auth.daemon.json and credential-cipher. */
/** The set-aside sessions of `sub` (auth.replaced.<time>.json), sorted. */
function replacedFiles(sub: (typeof SUBS)[number]): string[] {
  const at = join(dir, sub.dir)
  return existsSync(at) ? readdirSync(at).filter((name) => REPLACED_TOKEN_PATTERN.test(name)).sort().map((name) => join(at, name)) : []
}

function daemonTokens(sub: (typeof SUBS)[number]) {
  const store = createSubscriptionTokenStore<ReturnType<RotatingAuthServer['issue']>>(sub.dir)
  return { path: join(dir, sub.dir, 'auth.daemon.json'), read: store.readTokens, write: store.writeTokens }
}

const MCP_URL = 'https://mcp.example.com/mcp'
/** App-level sign-ins are stored by server name (the blob key handover moves verbatim). */
const MCP_NAME = 'example'

function studioMcp() {
  return {
    read: (): Record<string, McpOAuthRecord> => {
      const raw = readSettings()[MCP_OAUTH_SETTINGS_KEY]
      return typeof raw === 'string' ? JSON.parse(studioCodec.decrypt(raw)!) : {}
    },
    write: (blob: Record<string, McpOAuthRecord>) => writeSettings({ ...readSettings(), [MCP_OAUTH_SETTINGS_KEY]: studioCodec.encrypt(JSON.stringify(blob)) }),
  }
}
function daemonMcp(): DaemonAppOAuthStore {
  // The canonical scope, as the daemon and the studio-runtime entry use it.
  return new DaemonAppOAuthStore(keychain.backend, daemonAppOAuthAccount(studioRuntimeScope(settingsPath)))
}

function mcpRecord(tokens: ReturnType<RotatingAuthServer['issue']>): McpOAuthRecord {
  return {
    serverUrl: MCP_URL,
    tokens: { access_token: tokens.access_token, refresh_token: tokens.refresh_token, token_type: 'Bearer' },
    clientInformation: { client_id: 'client-1' },
    updatedAt: Date.now(),
  } as McpOAuthRecord
}

/** A Studio identity in the settings file, as Studio 0.8.x keeps it (secrets `safe:`). */
function writeStudioIdentity(extra: Record<string, unknown> = {}): { phrase: string; runtimeDid: string } {
  const phrase = generateMnemonic()
  const owner = deriveOwnerIdentity(phrase)
  const signing = generateEd25519KeyPair()
  const enc = generateX25519KeyPair()
  const runtimeDid = publicKeyToDid(extractRawPublicKey(signing.publicKey))
  writeSettings({
    ...readSettings(),
    ownerDid: owner.did,
    ownerMnemonic: studioCodec.encrypt(phrase),
    runtimeDid,
    runtimeDelegation: createAttestation({ issuer: owner.did, subject: runtimeDid, role: 'runtime', issued_at: new Date().toISOString() }, owner.privateKeyPkcs8),
    runtimePrivateKey: studioCodec.encrypt(signing.privateKey.toString('base64')),
    runtimeEncPrivateKey: studioCodec.encrypt(enc.privateKey.toString('base64')),
    runtimeEncPublicKey: extractRawX25519PublicKey(enc.publicKey).toString('base64'),
    ...extra,
  })
  return { phrase, runtimeDid }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'adf-handover-'))
  settingsPath = join(dir, 'adf-settings.json')
  // The daemon's credential key file and token files live in this userData dir.
  process.env.ADF_USER_DATA_DIR = dir
  resetCredentialKeyCache()
  keychain = fakeKeychain()
  auth = new RotatingAuthServer()
  writeSettings({ theme: 'dark', recentFiles: ['C:/agents/agent-1.adf'], providers: [{ id: 'p1' }] })
})

afterEach(() => {
  process.env.ADF_USER_DATA_DIR = previousUserData
  resetCredentialKeyCache()
})

/** Which side the handover record says holds the credentials. */
async function recordedHolder(): Promise<string> {
  const read = await readHandoverMarker(dir)
  return read.state === 'ok' ? read.marker.holder : read.state
}

// --- the move ---------------------------------------------------------------------

describe('handover into the daemon', () => {
  it('keeps ChatGPT, Grok and MCP OAuth sessions alive with rotating refresh tokens, and moves the client keys', async () => {
    const identity = writeStudioIdentity()
    // The older Studio signed in and refreshed once.
    for (const sub of SUBS) {
      const studio = studioTokens(sub)
      studio.write(auth.issue(sub.subject))
      studio.write(auth.refresh(sub.subject, studio.read().refresh_token))
    }
    studioMcp().write({ [MCP_NAME]: mcpRecord(auth.issue('mcp-user')) })

    const toLocal = await runHandover(deps())
    expect(toLocal.failed).toBe(false)
    expect(toLocal.changed).toBe(true)
    expect(await recordedHolder()).toBe('daemon')
    // Client keys moved, not copied.
    expect(JSON.parse(readFileSync(join(dir, 'studio-client-settings.json'), 'utf-8'))).toEqual({ theme: 'dark', recentFiles: ['C:/agents/agent-1.adf'] })
    expect(readSettings()).not.toHaveProperty('theme')
    expect(readSettings()).not.toHaveProperty('recentFiles')
    expect(readSettings().providers).toEqual([{ id: 'p1' }])
    // Exactly one copy of each session, on the daemon's side.
    for (const sub of SUBS) {
      expect(studioTokens(sub).exists()).toBe(false)
      expect(existsSync(daemonTokens(sub).path)).toBe(true)
    }
    expect(readSettings()).not.toHaveProperty(MCP_OAUTH_SETTINGS_KEY)
    // Runtime identity entry written, verifiable by the daemon.
    const account = studioRuntimeAccount(studioRuntimeScope(settingsPath))
    const entry = keychain.backend.get(account)!
    const s = readSettings()
    expect(verifyStudioRuntimeEntry(entry, { ownerDid: s.ownerDid, runtimeDid: identity.runtimeDid, runtimeEncPublicKey: s.runtimeEncPublicKey })).toMatchObject({ ok: true })
    // The owner phrase is mirrored.
    expect(keychain.backend.get(OWNER_MNEMONIC_ACCOUNT)).toBe(identity.phrase)

    // The daemon uses and refreshes them (rotating every refresh token).
    for (const sub of SUBS) {
      const daemon = daemonTokens(sub)
      daemon.write(auth.refresh(sub.subject, daemon.read()!.refresh_token))
      daemon.write(auth.refresh(sub.subject, daemon.read()!.refresh_token))
    }
    const mcp = daemonMcp()
    const before = (await mcp.forServer(MCP_NAME).get(MCP_URL))!
    await mcp.forServer(MCP_NAME).save(MCP_URL, mcpRecord(auth.refresh('mcp-user', before.tokens!.refresh_token!)))

    // A second boot moves nothing.
    expect((await runHandover(deps())).changed).toBe(false)

  })

  it('a copy left behind would have been signed out: the rotating fake rejects a reused refresh token', () => {
    const tokens = auth.issue('acct-1')
    auth.refresh('acct-1', tokens.refresh_token)
    expect(() => auth.refresh('acct-1', tokens.refresh_token)).toThrow(/invalid_grant/)
  })
})

// --- crash safety ---------------------------------------------------------------------

describe('crash mid-move', () => {
  it('a crash after the destination is written keeps both copies; the next start finishes the move (never zero copies)', async () => {
    const sub = SUBS[0]
    studioTokens(sub).write(auth.issue(sub.subject))
    const crashed = await runHandover(deps({ beforeSourceDelete: (id) => { if (id === 'chatgpt') throw new Error('simulated crash') } }))
    expect(crashed.items.find((i) => i.id === 'chatgpt')).toMatchObject({ outcome: 'failed' })
    expect(studioTokens(sub).exists()).toBe(true)
    expect(daemonTokens(sub).read()?.refresh_token).toBe(studioTokens(sub).read().refresh_token)

    const resumed = await runHandover(deps())
    expect(resumed.items.find((i) => i.id === 'chatgpt')).toMatchObject({ outcome: 'moved' })
    expect(studioTokens(sub).exists()).toBe(false)
    const daemon = daemonTokens(sub)
    expect(() => daemon.write(auth.refresh(sub.subject, daemon.read()!.refresh_token))).not.toThrow()
  })

  it('a crash before the client keys left adf-settings.json keeps them there, and the next start removes them', async () => {
    const crashed = await runHandover(deps({ beforeSourceDelete: (id) => { if (id === 'client-settings') throw new Error('simulated crash') } }))
    expect(crashed.items[0]).toMatchObject({ id: 'client-settings', outcome: 'failed' })
    expect(readSettings()).toHaveProperty('theme', 'dark')
    expect(JSON.parse(readFileSync(join(dir, 'studio-client-settings.json'), 'utf-8'))).toHaveProperty('theme', 'dark')
    await runHandover(deps())
    expect(readSettings()).not.toHaveProperty('theme')
  })

  it('a crash between the MCP write to the daemon and the removal from Studio keeps both; the resumed move keeps the newer record', async () => {
    const first = mcpRecord(auth.issue('mcp-user'))
    studioMcp().write({ [MCP_NAME]: first })
    await runHandover(deps({ beforeSourceDelete: (id) => { if (id === 'mcp-oauth') throw new Error('simulated crash') } }))
    expect(studioMcp().read()[MCP_NAME]).toBeDefined()
    // The daemon refreshed in between (its copy is now the only valid one).
    const refreshed = { ...mcpRecord(auth.refresh('mcp-user', first.tokens!.refresh_token!)), updatedAt: Date.now() + 1000 }
    await daemonMcp().forServer(MCP_NAME).save(MCP_URL, refreshed)
    await runHandover(deps())
    expect(readSettings()).not.toHaveProperty(MCP_OAUTH_SETTINGS_KEY)
    expect((await daemonMcp().forServer(MCP_NAME).get(MCP_URL))?.tokens?.refresh_token).toBe(refreshed.tokens!.refresh_token)
  })

  it('a corrupt adf-settings.json is never rewritten: the move fails and keeps it', async () => {
    writeFileSync(settingsPath, '{ not json')
    const report = await runHandover(deps())
    expect(report.failed).toBe(true)
    expect(readFileSync(settingsPath, 'utf-8')).toBe('{ not json')
  })
})

// --- conflicts, ownership, fallbacks -----------------------------------------------------

describe('accounts conflict and ownership', () => {
  it('both sides signed in with different accounts: the dialog names both, and the chosen one is kept', async () => {
    const sub = SUBS[0]
    studioTokens(sub).write(auth.issue('acct-studio'))
    const daemonOwn = auth.issue('acct-daemon')
    daemonTokens(sub).write(daemonOwn)
    const asked: SessionConflict[] = []
    const report = await runHandover(deps({ chooseSession: async (c) => { asked.push(c); return 'daemon' } }))
    expect(asked).toEqual([expect.objectContaining({ provider: 'chatgpt', studio: expect.objectContaining({ account: 'acct-studio' }), daemon: expect.objectContaining({ account: 'acct-daemon' }) })])
    expect(report.items.find((i) => i.id === 'chatgpt')?.detail).toMatch(/kept acct-daemon, signed out acct-studio/)
    expect(studioTokens(sub).exists()).toBe(false)
    expect(daemonTokens(sub).read()?.refresh_token).toBe(daemonOwn.refresh_token)
  })

  it('one email on both sides, two account ids: the dialog tells them apart by the id', () => {
    const jwt = (email: string): string => `h.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.s`
    const studio = { ...auth.issue('acct-personal'), access_token: jwt('owner@example.com') }
    const daemon = { ...auth.issue('acct-team'), access_token: jwt('owner@example.com') }
    expect(conflictAccountLabels(studio, daemon)).toEqual(['owner@example.com (account acct-personal)', 'owner@example.com (account acct-team)'])
    expect(conflictAccountLabels(studio, { ...daemon, account_id: '' })[1]).toBe('owner@example.com (no account id recorded)')
    expect(conflictAccountLabels(studio, { ...daemon, access_token: jwt('other@example.com') })).toEqual(['owner@example.com', 'other@example.com'])
  })

  it('probe H: the CLI daemon signed in to the same account on its own; both logins survive', async () => {
    const sub = SUBS[0]
    const studioLogin = auth.issue(sub.subject, 'studio')
    // The daemon's own login, more recently refreshed than Studio's.
    const cliLogin = { ...auth.issue(sub.subject, 'cli'), expires_at: studioLogin.expires_at + 60_000 }
    studioTokens(sub).write(studioLogin)
    daemonTokens(sub).write(cliLogin)
    const toLocal = await runHandover(deps({ chooseSession: async () => { throw new Error('must not ask') } }))
    expect(toLocal.failed).toBe(false)
    expect(toLocal.items.find((i) => i.id === 'chatgpt')).toMatchObject({ outcome: 'kept' })
    expect(studioTokens(sub).read().refresh_token).toBe(studioLogin.refresh_token)
    // The daemon refreshes its own login meanwhile.
    const daemon = daemonTokens(sub)
    daemon.write(auth.refresh(sub.subject, daemon.read()!.refresh_token, 'cli'))
    // Neither side was signed out.
    expect(() => studioTokens(sub).write(auth.refresh(sub.subject, studioTokens(sub).read().refresh_token, 'studio'))).not.toThrow()
    expect(() => daemon.write(auth.refresh(sub.subject, daemon.read()!.refresh_token, 'cli'))).not.toThrow()
  })

  it('one login on both sides after a resumed move: the more recently refreshed set is kept, the other saved', async () => {
    const sub = SUBS[1]
    studioTokens(sub).write(auth.issue(sub.subject))
    await runHandover(deps({ beforeSourceDelete: (id) => { if (id === 'grok') throw new Error('simulated crash') } }))
    // The daemon refreshed its copy before the move resumed: Studio's copy is the stale one of the same login.
    const daemon = daemonTokens(sub)
    const refreshed = { ...auth.refresh(sub.subject, daemon.read()!.refresh_token), expires_at: Date.now() + 7_200_000 }
    daemon.write(refreshed)
    const report = await runHandover(deps({ chooseSession: async () => { throw new Error('must not ask') } }))
    expect(report.failed).toBe(false)
    expect(studioTokens(sub).exists()).toBe(false)
    expect(daemon.read()?.refresh_token).toBe(refreshed.refresh_token)
    expect(replacedFiles(sub)).toHaveLength(1)
  })

})

describe('auth.replaced.*.json lifetime (W5-D1, W5-F)', () => {
  it(`each is deleted at the next handover once older than ${REPLACED_TOKEN_MAX_AGE_DAYS} days (logged); a newer one stays`, async () => {
    const [old, recent] = SUBS
    const write = (sub: (typeof SUBS)[number], name: string) => {
      mkdirSync(join(dir, sub.dir), { recursive: true })
      writeFileSync(join(dir, sub.dir, name), encryptCredential(JSON.stringify(auth.issue(sub.subject))))
      return join(dir, sub.dir, name)
    }
    // The single file of earlier builds and a timestamped one, both aged; a recent one beside them.
    const legacy = write(old, 'auth.replaced.json')
    const stamped = write(old, 'auth.replaced.2026-09-01T10-00-00-000Z.json')
    const fresh = write(old, 'auth.replaced.2026-10-14T10-00-00-000Z.json')
    const other = write(recent, 'auth.replaced.2026-09-01T10-00-00-000Z.json')
    const aged = (Date.now() - (REPLACED_TOKEN_MAX_AGE_DAYS * 24 + 1) * 3600_000) / 1000
    for (const path of [legacy, stamped]) utimesSync(path, aged, aged)
    const lines: string[] = []
    await runHandover(deps({ log: (line) => lines.push(line) }))
    expect(replacedFiles(old)).toEqual([fresh])
    expect(replacedFiles(recent)).toEqual([other])
    for (const path of [legacy, stamped]) {
      expect(lines.some((l) => l.includes(`Deleted ${path}`) && l.includes(`older than ${REPLACED_TOKEN_MAX_AGE_DAYS} days`))).toBe(true)
    }
  })

  it('every one of an account is deleted when that account signs in again; another account\'s sign-in leaves them', () => {
    const sub = SUBS[0]
    mkdirSync(join(dir, sub.dir), { recursive: true })
    const write = (name: string, account: string) => {
      writeFileSync(join(dir, sub.dir, name), encryptCredential(JSON.stringify({ ...auth.issue(sub.subject), account_id: account })))
      return join(dir, sub.dir, name)
    }
    write('auth.replaced.json', 'acct-set-aside')
    write('auth.replaced.2026-10-01T10-00-00-000Z.json', 'acct-set-aside')
    const kept = write('auth.replaced.2026-10-02T10-00-00-000Z.json', 'acct-kept')
    const store = createSubscriptionTokenStore(sub.dir)
    store.signedIn('acct-other')
    expect(replacedFiles(sub)).toHaveLength(3)
    store.signedIn('acct-set-aside')
    expect(replacedFiles(sub)).toEqual([kept])
  })
})

describe('without a keychain the daemon can read (§5.3.1 fallback)', () => {
  it('MCP sign-ins and the runtime identity stay with Studio', async () => {
    writeStudioIdentity()
    studioMcp().write({ [MCP_NAME]: mcpRecord(auth.issue('mcp-user')) })
    const noKeychain = deps({ daemonSecrets: null, daemonSecretsUnavailable: 'no OS keychain is usable on this machine' })
    const report = await runHandover(noKeychain)
    expect(report.failed).toBe(false)
    expect(report.items.find((i) => i.id === 'mcp-oauth')).toMatchObject({ outcome: 'kept' })
    expect(report.items.find((i) => i.id === 'runtime-identity')).toMatchObject({ outcome: 'kept' })
    expect(studioMcp().read()[MCP_NAME]).toBeDefined()
  })
})

describe('runtime identity entry', () => {
  it('is rewritten with a delegation re-signed by the new owner after an owner switch, and verifies', async () => {
    writeStudioIdentity()
    await runHandover(deps())
    // The owner switched (POST /identity/import): the settings name the new owner.
    const next = generateMnemonic()
    writeSettings({ ...readSettings(), ownerDid: deriveOwnerIdentity(next).did })
    const sync = await syncStudioRuntimeEntry(deps(), { ownerPhrase: next })
    expect(sync).toMatchObject({ outcome: 'written' })
    expect(sync.detail).toMatch(/re-signed/)
    const s = readSettings()
    const entry = keychain.backend.get(studioRuntimeAccount(studioRuntimeScope(settingsPath)))!
    expect(verifyStudioRuntimeEntry(entry, { ownerDid: s.ownerDid, runtimeDid: s.runtimeDid, runtimeEncPublicKey: s.runtimeEncPublicKey })).toMatchObject({ ok: true })
    // Unchanged values are not rewritten.
    expect(await syncStudioRuntimeEntry(deps(), { ownerPhrase: next })).toMatchObject({ outcome: 'unchanged' })
  })

  it('opens the keychain at boot only when something can go through it', async () => {
    expect(await handoverNeedsKeychain(dir)).toBe(false)
    writeStudioIdentity()
    expect(await handoverNeedsKeychain(dir)).toBe(true)
  })
})

describe('what the boot handover changes (REM-19)', () => {
  /** Studio holds an identity, a ChatGPT session and an MCP sign-in; the client keys are in adf-settings.json (beforeEach). */
  function studioHoldsEverything(): void {
    writeStudioIdentity()
    studioTokens(SUBS[0]).write(auth.issue(SUBS[0].subject))
    studioMcp().write({ [MCP_NAME]: mcpRecord(auth.issue('mcp-user')) })
  }
  /** What a boot handover actually changed. */
  const changed = (report: Awaited<ReturnType<typeof runHandover>>) => report.items.filter((i) => ['moved', 'written'].includes(i.outcome)).map((i) => i.id).sort()

  it('the client keys and everything Studio holds move to the daemon; the next boot changes nothing', async () => {
    studioHoldsEverything()
    expect(changed(await runHandover(deps()))).toEqual(['chatgpt', 'client-settings', 'mcp-oauth', 'owner-phrase', 'runtime-identity'])
    expect(changed(await runHandover(deps()))).toEqual([])
  })

  it('a record of a Studio 0.8.x that switched back to running agents itself (holder studio): everything moves again', async () => {
    studioHoldsEverything()
    writeFileSync(join(dir, 'studio-handover.json'), JSON.stringify({ v: 2, holder: 'studio', updatedAt: '2026-12-01T00:00:00.000Z', keychainUsed: false, moved: { sessions: {}, mcpServers: [] }, daemonOwn: { sessions: {}, mcpServers: [] } }))
    expect(changed(await runHandover(deps()))).toEqual(['chatgpt', 'client-settings', 'mcp-oauth', 'owner-phrase', 'runtime-identity'])
    expect(await recordedHolder()).toBe('daemon')
  })

  it('without a runtime identity in Studio: the runtime key is not written', async () => {
    studioTokens(SUBS[0]).write(auth.issue(SUBS[0].subject))
    expect(changed(await runHandover(deps()))).toEqual(['chatgpt', 'client-settings'])
  })
})

// --- the record, what was set aside, older builds ----------------------------------------

describe('the handover record and set-aside sessions (review fixes)', () => {
  it('a corrupt marker moves no credential, and says so', async () => {
    const sub = SUBS[0]
    studioTokens(sub).write(auth.issue(sub.subject))
    writeFileSync(join(dir, 'studio-handover.json'), '{ broken')
    const toLocal = await runHandover(deps())
    expect(toLocal.items.find((i) => i.id === 'handover-record')).toMatchObject({ outcome: 'kept', pending: true })
    expect(studioTokens(sub).exists()).toBe(true)
    expect(readFileSync(join(dir, 'studio-handover.json'), 'utf-8')).toBe('{ broken')
  })

  it("records what Studio moved apart from the daemon's own earlier sign-ins", async () => {
    // A CLI daemon had its own ChatGPT session and an MCP sign-in before the first switch.
    daemonTokens(SUBS[0]).write(auth.issue('acct-cli'))
    const cliUrl = 'https://cli-only.example.com/mcp'
    await daemonMcp().forServer('cli-only').save(cliUrl, { ...mcpRecord(auth.issue('cli-mcp')), serverUrl: cliUrl })
    // Studio had Grok and another MCP server.
    studioTokens(SUBS[1]).write(auth.issue(SUBS[1].subject))
    studioMcp().write({ [MCP_NAME]: mcpRecord(auth.issue('mcp-user')) })
    await runHandover(deps())
    expect(await readHandoverMarker(dir)).toMatchObject({ state: 'ok', marker: { daemonOwn: { sessions: { chatgpt: 'acct-cli' }, mcpServers: ['cli-only'] }, moved: { sessions: { grok: SUBS[1].subject }, mcpServers: [MCP_NAME] } } })

    expect(daemonTokens(SUBS[0]).read()?.account_id).toBe('acct-cli')
    expect(daemonMcp().listServers().sort()).toEqual(['cli-only', MCP_NAME].sort())
  })

  it("a move without the keychain records the daemon's own MCP sign-ins as unknown, also once the keychain is there (review 4300792066)", async () => {
    // A CLI daemon has its own MCP sign-in; Studio has a ChatGPT session and no MCP sign-ins.
    const cliUrl = 'https://cli-only.example.com/mcp'
    await daemonMcp().forServer('cli-only').save(cliUrl, { ...mcpRecord(auth.issue('cli-mcp')), serverUrl: cliUrl })
    // That daemon ran on these settings: it wrote its token beside them.
    writeFileSync(join(dir, 'daemon-token'), 't'.repeat(43))
    studioTokens(SUBS[0]).write(auth.issue(SUBS[0].subject))
    await runHandover(deps({ daemonSecrets: null, daemonSecretsUnavailable: 'no OS keychain is usable on this machine' }))
    expect(await readHandoverMarker(dir)).toMatchObject({ state: 'ok', marker: { keychainUsed: false, daemonOwnMcpUnknown: true } })
    await runHandover(deps())
    expect(await readHandoverMarker(dir)).toMatchObject({ state: 'ok', marker: { keychainUsed: true, daemonOwnMcpUnknown: true } })
  })

  it("a first move without the keychain on an install where no daemon has run: the daemon's own MCP sign-ins are known to be none (review follow-up to da7de175)", async () => {
    studioTokens(SUBS[0]).write(auth.issue(SUBS[0].subject))
    await runHandover(deps({ daemonSecrets: null, daemonSecretsUnavailable: 'Studio holds no runtime identity, owner phrase or MCP sign-in to share' }))
    const read = await readHandoverMarker(dir)
    expect(read.state === 'ok' && read.marker.daemonOwnMcpUnknown).toBeFalsy()
  })

  it('the session the conflict dialog did not keep is saved, encrypted, for one restore', async () => {
    const sub = SUBS[0]
    const studioSide = auth.issue('acct-studio')
    studioTokens(sub).write(studioSide)
    daemonTokens(sub).write(auth.issue('acct-daemon'))
    let shown: SessionConflict | null = null
    const report = await runHandover(deps({ chooseSession: async (c) => { shown = c; return 'daemon' } }))
    expect(shown!.replacedDir).toBe(join(dir, sub.dir))
    const [file] = replacedFiles(sub)
    expect(file).toMatch(/auth\.replaced\.\d{4}-\d\d-\d\dT[\d-]+Z\.json$/)
    expect(report.items.find((i) => i.id === 'chatgpt')?.detail).toContain(file)
    const saved = readFileSync(file, 'utf-8')
    expect(saved.startsWith('aesgcm:')).toBe(true)
    expect(JSON.parse(decryptCredential(saved)!).refresh_token).toBe(studioSide.refresh_token)
    // The daemon's own session won: it stays the daemon's, so it does not move to Studio later.
    const read = await readHandoverMarker(dir)
    expect(read.state === 'ok' && read.marker.moved.sessions).toEqual({})
  })

  it('a second conflict keeps the first set-aside session: each in its own file (W5-F)', async () => {
    const sub = SUBS[0]
    const first = auth.issue('acct-studio-1')
    studioTokens(sub).write(first)
    daemonTokens(sub).write(auth.issue('acct-daemon'))
    await runHandover(deps({ chooseSession: async () => 'daemon' }))
    const second = auth.issue('acct-studio-2')
    studioTokens(sub).write(second)
    await runHandover(deps({ chooseSession: async () => 'daemon' }))
    const saved = replacedFiles(sub).map((path) => JSON.parse(decryptCredential(readFileSync(path, 'utf-8'))!).refresh_token)
    expect(saved.sort()).toEqual([first.refresh_token, second.refresh_token].sort())
  })

  it('a handover re-run after a crash sets the same session aside in the same file, not a second one (W5-F)', async () => {
    const sub = SUBS[0]
    const studioSide = auth.issue('acct-studio')
    studioTokens(sub).write(studioSide)
    daemonTokens(sub).write(auth.issue('acct-daemon'))
    // The first run crashes after the set-aside write, before Studio's copy is deleted.
    await runHandover(deps({ chooseSession: async () => 'daemon', beforeSourceDelete: () => { throw new Error('simulated crash') } }))
    expect(replacedFiles(sub)).toHaveLength(1)
    const [first] = replacedFiles(sub)
    await runHandover(deps({ chooseSession: async () => 'daemon' }))
    expect(replacedFiles(sub)).toEqual([first])
    expect(JSON.parse(decryptCredential(readFileSync(first, 'utf-8'))!).account_id).toBe('acct-studio')
  })

  it('a stale client file from the old one-time seed never overwrites newer values', async () => {
    writeFileSync(join(dir, 'studio-client-settings.json'), JSON.stringify({ theme: 'light', uiScale: 1.5 }))
    const report = await runHandover(deps())
    expect(JSON.parse(readFileSync(join(dir, 'studio-client-settings.json'), 'utf-8'))).toMatchObject({ theme: 'dark', uiScale: 1.5 })
    expect(report.items[0].detail).toMatch(/older values of theme/)
  })

  it('MCP sign-ins under the uncanonicalized scope of an earlier build are adopted into the canonical account', async () => {
    const legacy = new DaemonAppOAuthStore(keychain.backend, daemonAppOAuthAccount(settingsScope(settingsPath)))
    await legacy.forServer(MCP_NAME).save(MCP_URL, mcpRecord(auth.issue('mcp-user')))
    await runHandover(deps())
    expect(daemonMcp().listServers()).toEqual([MCP_NAME])
    // On Linux a real, existing path is its own canonical form (no case
    // folding): both builds used one account and there was nothing to move.
    const oneAccount = settingsScope(settingsPath) === studioRuntimeScope(settingsPath)
    expect(oneAccount).toBe(process.platform === 'linux')
    expect(legacy.listServers()).toEqual(oneAccount ? [MCP_NAME] : [])
  })
})

// --- chunked secret store (W1-C follow-ups) ---------------------------------------------

describe('chunked secret store', () => {
  it('deletes the chunks before the head, so a crash in between strands nothing', () => {
    const { store, backend } = fakeKeychain()
    chunkedSecretWrite(backend, 'acct', 'x'.repeat(SECRET_CHUNK_CHARS * 3))
    const order: string[] = []
    const crashing = { ...backend, isUnlocked: () => true, get: (a: string) => backend.get(a), set: (a: string, v: string) => backend.set(a, v),
      delete: (a: string) => { order.push(a); if (a === 'acct') throw new Error('crash at the head') ; backend.delete(a) } }
    expect(() => chunkedSecretDelete(crashing, 'acct')).toThrow('crash at the head')
    expect(order.at(-1)).toBe('acct')
    // Only the head is left; it reads as absent, and the next delete cleans it.
    expect([...store.keys()]).toEqual(['ADF/acct'])
    expect(chunkedSecretRead(backend, 'acct')).toBeNull()
    chunkedSecretDelete(backend, 'acct')
    expect(store.size).toBe(0)
  })

  it('refuses to write a value of more chunks than a head can name, before writing anything', () => {
    const { store, backend } = fakeKeychain()
    expect(() => chunkedSecretWrite(backend, 'acct', 'y'.repeat(SECRET_CHUNK_CHARS * MAX_SECRET_CHUNKS + 1))).toThrow(/too large/)
    expect(store.size).toBe(0)
    chunkedSecretWrite(backend, 'acct', 'y'.repeat(SECRET_CHUNK_CHARS * MAX_SECRET_CHUNKS))
    expect(chunkedSecretRead(backend, 'acct')?.length).toBe(SECRET_CHUNK_CHARS * MAX_SECRET_CHUNKS)
  })

  it('rejects a chunk size that cannot hold a surrogate pair instead of looping', () => {
    expect(() => splitOnCodePoints('\u{1F600}', 1)).toThrow(RangeError)
    expect(splitOnCodePoints('a\u{1F600}b', 2)).toEqual(['a', '\u{1F600}', 'b'])
  })
})
