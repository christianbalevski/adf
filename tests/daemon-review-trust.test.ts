/**
 * What a review covers: the agent that was accepted, not another file that
 * carries its id, and never keys or providers of a file nobody accepted.
 */
import { AgentNetworks } from '../src/main/services/agent-network'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const h = vi.hoisted(() => ({ userDataDir: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => h.userDataDir, on: () => {}, getName: () => 't', getVersion: () => '0' },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(s, 'utf-8'),
    decryptString: (b: Buffer) => b.toString('utf-8'),
  },
  shell: { openExternal: async () => {} },
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
  BrowserWindow: class {},
  dialog: {},
}))

import { FileSettingsStore } from '../src/main/daemon/file-settings-store'
import { ensureDaemonEncKey } from '../src/main/daemon/daemon-enc-key'
import { DaemonIdentity } from '../src/main/daemon/daemon-identity'
import { DaemonAgentFactory } from '../src/main/daemon/daemon-agent-factory'
import { createDaemonHttpApi } from '../src/main/daemon/http-api'
import { autostartTrackedFile, autostartWaitingAgents, clearPeekCache } from '../src/main/daemon/tracked-dirs'
import { AgentReviews } from '../src/main/services/agent-review'
import { RuntimeService } from '../src/main/runtime/runtime-service'
import { MockLLMProvider } from '../src/main/runtime/headless'
import { setWorkspaceIdentityHooks } from '../src/main/runtime/identity-provisioner'
import { RuntimeGate } from '../src/main/runtime/runtime-gate'
import { AdfDatabase } from '../src/main/adf/adf-database'
import { AdfWorkspace } from '../src/main/adf/adf-workspace'
import { templateFilePath } from '../src/main/adf/agent-templates'
import { generateEd25519KeyPair, extractRawPublicKey, publicKeyToDid } from '../src/main/crypto/identity-crypto'
import { generateX25519KeyPair, extractRawX25519PublicKey } from '../src/main/crypto/envelope-crypto'
import { FileSecretBackend, KeychainSecretBackend } from '../src/main/services/owner-secret-store'
import { issueOwnerAttestation, readAdfAttestations } from '../src/main/services/attestation.service'
import { generateMnemonic } from '../src/main/crypto/mnemonic-identity'
import { OWNER_LOCKED_TEXT } from '../src/shared/utils/review-text'
import type { AgentConfig } from '../src/shared/types/adf-v02.types'

const HOLDER = '00000000-0000-4000-8000-000000000001'
const LEGACY_OWNER = publicKeyToDid(extractRawPublicKey(generateEd25519KeyPair().publicKey))
const PROVIDER = { id: 'own', type: 'openai-compatible', name: 'Own', baseUrl: 'http://192.0.2.1/v1' }

function fakeKeychain() {
  const store = new Map<string, string>()
  class Entry {
    constructor(private service: string, private account: string) {}
    getPassword() { return store.get(`${this.service}/${this.account}`) ?? null }
    setPassword(p: string) { store.set(`${this.service}/${this.account}`, p) }
    deleteCredential() { return store.delete(`${this.service}/${this.account}`) }
  }
  return new KeychainSecretBackend(Entry)
}

let root: string
let dir: string
const closers: Array<() => Promise<unknown> | unknown> = []

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'adf-review-trust-')))
  h.userDataDir = join(root, 'userData')
  dir = join(root, 'agents')
  mkdirSync(h.userDataDir, { recursive: true })
  mkdirSync(dir)
  process.env.ADF_USER_DATA_DIR = h.userDataDir
})

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    try { await close() } catch { /* best effort */ }
  }
  setWorkspaceIdentityHooks({ ensureIdentity: () => {}, unlockEnvelopes: () => {} })
  RuntimeGate._resetForTests()
  clearPeekCache()
  delete process.env.ADF_USER_DATA_DIR
  rmSync(root, { recursive: true, force: true })
})

/** The response fields these tests read. */
interface Body {
  filePath: string
  did: string
  reviewed: boolean
  summary: { digest?: string; identity: Record<string, unknown>; provider: Record<string, unknown> }
  agents: Array<{ name: string; reviewed: boolean }>
  templates: Array<{ id: string; reviewed: boolean }>
}

const PASSPHRASE = 'correct horse battery'

async function makeDaemon(opts: { owner?: boolean; passphrase?: boolean } = {}) {
  const settingsPath = join(h.userDataDir, 'adf-settings.json')
  const settings = new FileSettingsStore(settingsPath)
  settings.set('providerChecksEnabled', false)
  settings.set('trackedDirectories', [dir])
  const identity = new DaemonIdentity({ settings, settingsPath, encKey: ensureDaemonEncKey(h.userDataDir), backend: opts.passphrase ? new FileSecretBackend(join(h.userDataDir, 'owner-secrets.json')) : fakeKeychain() })
  setWorkspaceIdentityHooks(identity.workspaceHooks())
  const runtime = new RuntimeService({ networks: new AgentNetworks(), settings, providerFactory: () => new MockLLMProvider() })
  const server = createDaemonHttpApi(runtime, { settingsStore: settings, identity, agentFactory: new DaemonAgentFactory({ settings, identity, runtime }) })
  closers.push(() => server.close())
  closers.push(async () => {
    for (const a of runtime.listAgents()) await runtime.unloadAgent(a.id, { mode: 'immediate' })
    for (const d of runtime.listOpenDocuments()) runtime.closeDocument(d.filePath, 'released')
  })
  const call = async (method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const res = await server.inject({ method, url, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) })
    return { status: res.statusCode, body: res.json() as Body }
  }
  if (opts.owner !== false) expect((await call('POST', '/identity/create', opts.passphrase ? { passphrase: PASSPHRASE } : {})).status).toBeLessThan(300)
  const review = async (filePath: string) => (await call('GET', `/agents/review?filePath=${encodeURIComponent(filePath)}`)).body
  /** Accept what the review shows now. */
  const accept = async (body: { filePath: string; claim?: boolean; model?: unknown }) =>
    call('POST', '/agents/review/accept', { digest: (await review(body.filePath)).summary.digest, ...body })
  return { settings, identity, runtime, call, review, accept }
}

interface FileOptions { id?: string; config?: Partial<AgentConfig>; keys?: boolean; meta?: Record<string, string>; path?: string }

/** An agent file made elsewhere: plain signing keys its maker holds too. */
function file(name: string, opts: FileOptions = {}): string {
  const filePath = opts.path ?? join(dir, `${name}.adf`)
  const ws = AdfWorkspace.create(filePath, { name })
  try {
    ws.setAgentConfig({ ...ws.getAgentConfig(), autostart: true, ...opts.config, ...(opts.id ? { id: opts.id } : {}) })
    if (opts.keys !== false) ws.generateIdentityKeys(null)
    for (const [key, value] of Object.entries(opts.meta ?? {})) ws.setMeta(key, value, 'readonly')
  } finally {
    ws.close()
  }
  return filePath
}

function read<T>(filePath: string, fn: (ws: AdfWorkspace) => T): T {
  const ws = AdfWorkspace.open(filePath)
  try { return fn(ws) } finally { ws.close() }
}
const idOf = (filePath: string) => read(filePath, ws => ws.getAgentConfig().id)
const ownerCerts = (filePath: string) => read(filePath, ws => readAdfAttestations(ws).filter(a => a.role === 'owner').map(a => a.issuer))

describe('a review covers the agent that was accepted', () => {
  it('a shared copy sent back is not the reviewed agent; the agent and its plain copies are', async () => {
    const { call, review } = await makeDaemon()
    const made = (await call('POST', '/agents/create', { name: 'agent-1', directory: dir, load: false })).body
    const copy = join(dir, 'copy.adf')
    await AdfDatabase.snapshotForSend(made.filePath, copy, 'full')
    copyFileSync(made.filePath, join(dir, 'backup.adf'))
    expect((await review(made.filePath)).reviewed).toBe(true)
    expect((await review(join(dir, 'backup.adf'))).reviewed).toBe(true)
    expect(await review(copy)).toMatchObject({ reviewed: false, needsReview: true })
  })

  it('a second file with the id of a claimed agent needs its own review, everywhere it is asked', async () => {
    const { runtime, call, review, accept } = await makeDaemon()
    const received = file('agent-1')
    const id = idOf(received)
    const resent = file('resent', { id })
    expect((await accept({ filePath: received, claim: true })).status).toBe(200)

    expect((await review(received)).reviewed).toBe(true)
    expect((await review(resent)).reviewed).toBe(false)
    expect(await autostartTrackedFile(runtime, resent)).toMatchObject({ outcome: 'skipped', reason: 'unreviewed' })
    expect((await runtime.autostartFromDirectories([dir])).skipped).toContainEqual(expect.objectContaining({ filePath: resent, reason: 'unreviewed' }))
    expect((await call('POST', '/agents/load', { filePath: resent, requireReview: true })).status).toBe(403)
    const listed = (await call('GET', `/tracked-dirs/agents?path=${encodeURIComponent(dir)}`)).body.agents
    expect(Object.fromEntries(listed.map(a => [a.name, a.reviewed]))).toEqual({ 'agent-1': true, resent: false })
  })

  it('a claimed agent stays reviewed when it is copied, renamed, re-keyed or wiped', async () => {
    const { runtime, review, accept } = await makeDaemon()
    const filePath = file('agent-1')
    const { did } = (await accept({ filePath, claim: true })).body
    expect(did).toMatch(/^did:key:z/)
    const backup = join(root, 'backup.adf')
    copyFileSync(filePath, backup)
    expect((await review(backup)).reviewed).toBe(true)

    const { agentId } = await runtime.openDocument(filePath, { holder: HOLDER })
    runtime.generateAgentIdentityKeys(agentId)
    expect((await review(filePath)).reviewed).toBe(true)
    runtime.wipeAgentIdentity(agentId)
    expect((await review(filePath)).reviewed).toBe(true)
  })

  it('wiping the identity of another file with that id leaves the review with the claimed agent', async () => {
    const { runtime, call, review, accept } = await makeDaemon()
    const received = file('agent-1')
    const resent = file('resent', { id: idOf(received) })
    expect((await accept({ filePath: received, claim: true })).status).toBe(200)
    const { agentId } = await runtime.openDocument(resent, { holder: HOLDER })
    runtime.wipeAgentIdentity(agentId)
    expect((await review(resent)).reviewed).toBe(false)
    expect((await review(received)).reviewed).toBe(true)
  })

  it('reviews recorded in the older forms still count', async () => {
    const { settings, review } = await makeDaemon()
    const filePath = file('agent-1')
    const id = idOf(filePath)
    for (const stored of [[id], { [id]: 'accepted' }, { [id]: 'a1b2c3' }]) {
      settings.set('reviewedAgents', stored)
      expect((await review(filePath)).reviewed).toBe(true)
    }
  })
})

describe('the id of a reviewed agent counts only in a file with its identity', () => {
  /** Every way to run or list a file. */
  async function reviewedEverywhere({ runtime, call, review }: Awaited<ReturnType<typeof makeDaemon>>, filePath: string): Promise<boolean[]> {
    const folder = (await call('GET', `/tracked-dirs/agents?path=${encodeURIComponent(dir)}`)).body.agents.find(a => (a as unknown as { filePath: string }).filePath === filePath)!
    const tree = (await call('GET', `/tracked-dirs/tree?path=${encodeURIComponent(dir)}`)).body as unknown as { files: Array<{ filePath: string; reviewed: boolean }> }
    const report = await runtime.autostartFromDirectories([dir])
    const skipped = report.skipped.some(s => s.filePath === filePath && s.reason === 'unreviewed')
    for (const a of runtime.listAgents()) await runtime.unloadAgent(a.id, { mode: 'immediate' })
    const loaded = await call('POST', '/agents/load', { filePath, requireReview: true })
    for (const a of runtime.listAgents()) await runtime.unloadAgent(a.id, { mode: 'immediate' })
    const started = await call('POST', `/agents/${encodeURIComponent(filePath)}/start`)
    for (const a of runtime.listAgents()) await runtime.unloadAgent(a.id, { mode: 'immediate' })
    return [(await review(filePath)).reviewed, folder.reviewed, tree.files.find(f => f.filePath === filePath)!.reviewed, !skipped, loaded.status === 200, started.status === 200]
  }
  const YES = Array(6).fill(true)
  const NO = Array(6).fill(false)

  it('an agent made here', async () => {
    const daemon = await makeDaemon()
    const { filePath } = (await daemon.call('POST', '/agents/create', { name: 'agent-1', directory: dir, load: false })).body
    const other = file('other', { id: idOf(filePath), keys: false })
    expect((await daemon.review(other)).reviewed).toBe(false)
    expect(await reviewedEverywhere(daemon, other)).toEqual(NO)
    rmSync(other)
    read(filePath, ws => ws.setAgentConfig({ ...ws.getAgentConfig(), autostart: true }))
    expect(await reviewedEverywhere(daemon, filePath)).toEqual(YES)
  }, 60_000)

  it('an agent reviewed before it had an owner, and its copies, once the daemon sealed them', async () => {
    const daemon = await makeDaemon()
    const mine = file('mine', { keys: false })
    const copy = join(dir, 'copy.adf')
    copyFileSync(mine, copy)
    daemon.settings.set('reviewedAgents', [idOf(mine)])
    expect((await daemon.review(copy)).reviewed).toBe(true)
    expect((await daemon.identity.service.sweepEnvelopeMigration()).needUpgradeOrReview).toEqual([])
    const other = file('other', { id: idOf(mine), keys: false })
    expect((await daemon.review(other)).reviewed).toBe(false)
    expect(await reviewedEverywhere(daemon, other)).toEqual(NO)
    rmSync(other)
    expect((await daemon.review(copy)).reviewed).toBe(true)
    rmSync(copy)
    expect(await reviewedEverywhere(daemon, mine)).toEqual(YES)
  }, 60_000)

  it('a template', async () => {
    const { call } = await makeDaemon()
    expect((await call('POST', '/templates', { name: 'Mine' })).status).toBeLessThan(300)
    file('other', { path: templateFilePath('other'), id: idOf(templateFilePath('mine')), keys: false })
    const listed = Object.fromEntries((await call('GET', '/templates')).body.templates.map(t => [t.id, t.reviewed]))
    expect(listed).toMatchObject({ mine: true, other: false })
  })
})

describe('accepting a review accepts what it showed', () => {
  /** What decides whether a file was left as it was. */
  const state = (filePath: string) => read(filePath, ws => ({ did: ws.getDid(), config: ws.getAgentConfig(), identity: ws.getDatabase().getAllIdentityRaw() }))

  it('refuses another file at the path, and accepts it after its own review', async () => {
    const { settings, call, review } = await makeDaemon()
    const filePath = file('agent-1')
    const { digest } = (await review(filePath)).summary
    copyFileSync(file('agent-2', { config: { description: 'Another agent' } }), filePath)
    const before = state(filePath)
    for (const body of [{ filePath, digest, claim: true }, { filePath, claim: true }]) {
      expect(await call('POST', '/agents/review/accept', body)).toMatchObject({
        status: 409, body: { code: 'review_changed', error: 'The file changed after this review was shown, so it was not accepted. Review it again.' },
      })
    }
    expect(state(filePath)).toEqual(before)
    expect(settings.get('reviewedAgents') ?? []).toEqual([])
    const now = await review(filePath)
    expect(now).toMatchObject({ reviewed: false, summary: { description: 'Another agent' } })
    expect((await call('POST', '/agents/review/accept', { filePath, digest: now.summary.digest, claim: true })).status).toBe(200)
    expect((await review(filePath)).summary.digest).toBeUndefined()
  })

  it.each<[string, (ws: AdfWorkspace) => void]>([
    ['the config', ws => ws.setAgentConfig({ ...ws.getAgentConfig(), instructions: 'Something else' })],
    ['a file of the agent', ws => ws.writeFile('lib/tool.ts', 'export {}')],
    ['a timer', ws => { ws.getDatabase().executeSQL("INSERT INTO adf_timers (schedule_json, next_wake_at, scope, created_at) VALUES ('{}', 1, '[]', 1)") }],
    ['a meta value', ws => ws.setMeta('note', 'x')],
    ['an identity entry', ws => ws.setIdentity('custom:key', 'x')],
    ['a row of a local table', ws => { ws.getDatabase().executeSQL("INSERT INTO local_notes VALUES ('two')") }],
    ['a local trigger', ws => { ws.getDatabase().executeSQL('CREATE TRIGGER local_t AFTER INSERT ON local_notes BEGIN SELECT 1; END') }],
  ])('refuses when %s changed', async (_what, change) => {
    const { call, review, accept } = await makeDaemon()
    const filePath = file('agent-1')
    read(filePath, ws => ws.getDatabase().executeSQL('CREATE TABLE local_notes (a)'))
    const { digest } = (await review(filePath)).summary
    expect((await review(filePath)).summary.digest).toBe(digest)
    read(filePath, change)
    expect(await call('POST', '/agents/review/accept', { filePath, digest, claim: true })).toMatchObject({ status: 409, body: { code: 'review_changed' } })
    expect((await accept({ filePath, claim: true })).status).toBe(200)
  })

  it('refuses when the owner\'s settings make the same file do something else', async () => {
    const { settings, call, review } = await makeDaemon()
    const filePath = file('agent-1', { config: { mcp: { servers: [{ name: 'gh', transport: 'stdio', command: 'node' }] } } as never })
    const { digest } = (await review(filePath)).summary
    settings.set('mcpServers', [{ id: 'gh', name: 'gh', type: 'custom', command: 'other', args: [] }])
    expect(await call('POST', '/agents/review/accept', { filePath, digest, claim: true })).toMatchObject({ status: 409, body: { code: 'review_changed' } })
  })

  it('holds when the owner enters the share password', async () => {
    const { runtime, call, review } = await makeDaemon()
    const filePath = file('agent-1')
    const key = () => ({ ownerDid: LEGACY_OWNER, ownerEncPublicKey: extractRawX25519PublicKey(generateX25519KeyPair().publicKey), runtimeDid: LEGACY_OWNER, runtimeEncPublicKey: extractRawX25519PublicKey(generateX25519KeyPair().publicKey) })
    read(filePath, (ws) => { ws.provisionEnvelopes(key()); ws.addEnvelopePasswordSlot('credentials', 'pw-1') })
    const { agentId } = await runtime.openDocument(filePath, { holder: HOLDER })
    const shown = (await review(filePath)).summary
    expect(shown.identity).toMatchObject({ credentialsLocked: true, sharePasswordSet: true })
    expect((await call('POST', `/agents/${agentId}/envelope/unlock-password`, { password: 'pw-1', adopt: false })).status).toBe(200)
    const unlocked = (await review(filePath)).summary
    expect(unlocked.identity).toMatchObject({ credentialsLocked: false })
    expect(unlocked.digest).toBe(shown.digest)
  })

  it('holds for a file that is opened after its review, and for a running agent until its config changes', async () => {
    const { identity, runtime, call, review } = await makeDaemon()
    const filePath = file('agent-1')
    const { digest } = (await review(filePath)).summary
    const { agentId } = await runtime.openDocument(filePath, { holder: HOLDER })
    expect((await review(filePath)).summary.digest).toBe(digest)
    expect((await call('POST', '/agents/review/accept', { filePath, digest, claim: true })).status).toBe(200)
    runtime.closeDocument(filePath, 'released')

    const running = file('agent-2', { config: { autostart: false }, meta: { adf_owner_did: identity.service.getOwnerDid() } })
    const { id } = await runtime.loadAgent(running, { enforceReviewGate: false })
    const shown = (await review(running)).summary.digest
    runtime.getAgentWorkspace(id)!.workspace.writeFile('notes.md', 'written while it runs')
    expect((await review(running)).summary.digest).toBe(shown)
    const { config } = runtime.getAgentConfig(id)
    await runtime.setAgentConfig(id, { ...config, instructions: 'Something else' })
    expect(await call('POST', '/agents/review/accept', { filePath: running, digest: shown })).toMatchObject({ status: 409, body: { code: 'review_changed' } })
    expect(agentId).not.toBe(id)
  })

  it('changes nothing when the claim fails', async () => {
    const { settings, identity, review, accept, runtime } = await makeDaemon()
    const filePath = file('agent-1')
    const before = state(filePath)
    const { agentId } = await runtime.openDocument(filePath, { holder: HOLDER })
    // The last step of a claim, after it made new keys.
    const failing = vi.spyOn(identity.service as unknown as { adoptCredentialsEnvelope: () => void }, 'adoptCredentialsEnvelope').mockImplementationOnce(() => { throw new Error('disk full') })
    expect((await accept({ filePath, claim: true })).status).toBe(500)
    failing.mockRestore()
    expect(state(filePath)).toEqual(before)
    expect(settings.get('reviewedAgents') ?? []).toEqual([])
    // Nor does the open file keep keys of the failed claim.
    runtime.getAgentWorkspace(agentId)!.workspace.setIdentity('custom:key', 'secret')
    expect(read(filePath, ws => ws.getIdentity('custom:key'))).toBe('secret')
    expect((await accept({ filePath, claim: true })).status).toBe(200)
    expect((await review(filePath)).reviewed).toBe(true)
  })

  it('shows no review of a damaged file, also when it says that it was closed well', async () => {
    const { call } = await makeDaemon()
    const filePath = file('agent-1')
    const db = new Database(filePath)
    db.unsafeMode(true)
    db.exec("CREATE TABLE local_big (a); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400) INSERT INTO local_big SELECT hex(randomblob(200)) FROM n; CREATE TABLE local_part (a)")
    const inner = db.prepare("SELECT max(pageno) FROM dbstat WHERE name = 'local_big'").pluck().get() as number
    db.pragma('writable_schema = ON')
    db.prepare("UPDATE sqlite_master SET rootpage = ? WHERE name = 'local_part'").run(inner)
    db.exec("INSERT OR REPLACE INTO adf_meta (key, value, protection) VALUES ('adf_clean_close', '1', 'readonly')")
    db.close()
    expect(await call('GET', `/agents/review?filePath=${encodeURIComponent(filePath)}`)).toMatchObject({ status: 409, body: { code: 'file_damaged' } })
  })
})

describe('accepting a review never vouches for keys the sender holds', () => {
  it('refuses to accept somebody else\'s agent without a claim and leaves it as it was', async () => {
    const { settings, call, review, accept } = await makeDaemon()
    const filePath = file('agent-1')
    const did = read(filePath, ws => ws.getDid())
    const refused = await accept({ filePath })
    expect(refused).toMatchObject({ status: 409, body: { code: 'claim_required' } })
    expect(read(filePath, ws => ws.getDid())).toBe(did)
    expect(ownerCerts(filePath)).toEqual([])
    expect(settings.get('reviewedAgents') ?? []).toEqual([])
    expect((await review(filePath)).reviewed).toBe(false)
    const claimed = await accept({ filePath, claim: true })
    expect(claimed).toMatchObject({ status: 200, body: { claimed: true } })
    expect(claimed.body.did).not.toBe(did)
  })

  it('accepts nothing while a claim is not possible, and says what to do', async () => {
    const { settings, call, review, accept } = await makeDaemon({ owner: false })
    const filePath = file('agent-1')
    const did = read(filePath, ws => ws.getDid())
    expect(await accept({ filePath })).toMatchObject({ status: 409, body: { code: 'claim_required' } })
    expect(await accept({ filePath, claim: true })).toMatchObject({
      status: 409, body: { code: 'identity_not_ready', error: expect.stringContaining('Set up or unlock your owner identity') },
    })
    await call('POST', '/identity/create', {})
    vi.spyOn(AdfWorkspace.prototype, 'isPasswordProtected').mockReturnValue(true)
    expect(await accept({ filePath })).toMatchObject({ status: 409, body: { code: 'claim_required' } })
    expect(await accept({ filePath, claim: true })).toMatchObject({
      status: 409, body: { code: 'password_required', error: expect.stringContaining('enter its password') },
    })
    vi.restoreAllMocks()
    expect(settings.get('reviewedAgents') ?? []).toEqual([])
    expect((await review(filePath)).reviewed).toBe(false)
    expect(read(filePath, ws => ws.getDid())).toBe(did)
    expect((await accept({ filePath, claim: true })).status).toBe(200)
    expect(ownerCerts(filePath)).toHaveLength(1)
  })

  it('counts no claimed agent as reviewed while nothing can check its identity', async () => {
    const { call, review, accept } = await makeDaemon()
    const filePath = file('agent-1')
    expect((await accept({ filePath, claim: true })).status).toBe(200)
    clearPeekCache()
    setWorkspaceIdentityHooks({ ensureIdentity: () => {}, unlockEnvelopes: () => {} })
    expect((await review(filePath)).reviewed).toBe(false)
  })

  it('a file that names this owner, with an identity the owner key does not open or a key of another DID, is not the owner\'s', async () => {
    const { identity, review } = await makeDaemon()
    const owner = identity.service.getOwnerDid()
    const x = generateX25519KeyPair()
    const pub = extractRawX25519PublicKey(x.publicKey)
    const sealed = file('sealed', { keys: false })
    read(sealed, (ws) => {
      ws.provisionEnvelopes({ ownerDid: owner, ownerEncPublicKey: pub, runtimeDid: owner, runtimeEncPublicKey: pub })
      ws.generateIdentityKeys(null)
      ws.setMeta('adf_owner_did', owner, 'readonly')
    })
    const mismatch = file('mismatch', { meta: { adf_owner_did: owner, adf_did: LEGACY_OWNER } })
    expect((await review(sealed)).summary.identity).toMatchObject({ scenario: 'foreign', needsClaim: true, ownerIsYou: false })
    expect((await review(mismatch)).summary.identity).toMatchObject({ scenario: 'foreign', needsClaim: true, ownerIsYou: false })
  })

  it('an own agent from another install is still the owner\'s and needs no claim', async () => {
    const { settings, call, review, accept } = await makeDaemon()
    const { filePath } = (await call('POST', '/agents/create', { name: 'agent-1', directory: dir, load: false })).body
    read(filePath, ws => ws.setMeta('adf_runtime_did', LEGACY_OWNER, 'readonly'))
    settings.set('reviewedAgents', [])
    expect((await review(filePath)).summary.identity).toMatchObject({ scenario: 'recognized', needsClaim: false, ownerIsYou: true })
    expect((await accept({ filePath })).status).toBe(200)
  })
})

describe('while the owner key is locked, or after another owner was imported', () => {
  /** An agent made here and set to autostart. */
  async function made({ call }: Pick<Awaited<ReturnType<typeof makeDaemon>>, 'call'>, name: string): Promise<string> {
    const { filePath } = (await call('POST', '/agents/create', { name, directory: dir, load: false })).body
    read(filePath, ws => ws.setAgentConfig({ ...ws.getAgentConfig(), autostart: true }))
    return filePath
  }
  /** Its identity then opens only with an owner key. */
  const ownerSlotOnly = (filePath: string) => read(filePath, (ws) => {
    for (const slot of ws.readEnvelopeSlots('identity') ?? []) if (slot.type === 'runtime') ws.removeEnvelopeKeySlot('identity', slot.recipient_did)
  })
  /** A file with this id, sealed to somebody else. */
  function sealedElsewhere(name: string, id: string): string {
    const filePath = file(name, { id, keys: false })
    const pub = extractRawX25519PublicKey(generateX25519KeyPair().publicKey)
    read(filePath, (ws) => {
      ws.provisionEnvelopes({ ownerDid: LEGACY_OWNER, ownerEncPublicKey: pub, runtimeDid: LEGACY_OWNER, runtimeEncPublicKey: pub })
      ws.generateIdentityKeys(null)
    })
    return filePath
  }
  const unloadAll = async (runtime: RuntimeService) => { for (const a of runtime.listAgents()) await runtime.unloadAgent(a.id, { mode: 'immediate' }) }

  it('runs what this machine\'s key can check, lists the rest as waiting, and starts it after the unlock', async () => {
    const daemon = await makeDaemon({ passphrase: true })
    const { settings, identity, runtime, call } = daemon
    const mine = await made(daemon, 'mine')
    const waiting = await made(daemon, 'waiting')
    ownerSlotOnly(waiting)
    const other = sealedElsewhere('other', idOf(mine))
    const plain = file('plain', { id: idOf(mine) })
    identity.lock()

    const report = await runtime.autostartFromDirectories([dir])
    expect(report.started.map(s => s.filePath)).toEqual([mine])
    const reasons = () => Object.fromEntries(report.skipped.map(s => [s.name, s.reason]))
    expect(reasons()).toEqual({ waiting: 'owner_locked', other: 'owner_locked', plain: 'unreviewed' })

    const message = `waiting.adf does not run yet. ${OWNER_LOCKED_TEXT}`
    const refusal = { status: 409, body: { code: 'owner_locked', error: message } }
    expect(await call('POST', '/agents/load', { filePath: waiting })).toMatchObject(refusal)
    expect(await call('POST', `/agents/${encodeURIComponent(waiting)}/start`)).toMatchObject(refusal)
    const shown = { status: 409, body: { code: 'owner_locked', error: OWNER_LOCKED_TEXT } }
    expect(await call('GET', `/agents/review?filePath=${encodeURIComponent(waiting)}`)).toMatchObject(shown)
    expect(await call('POST', '/agents/review/accept', { filePath: waiting, digest: 'x' })).toMatchObject(shown)
    expect(await call('POST', '/agents/limit-access', { filePath: waiting })).toMatchObject(shown)

    const listed = (await call('GET', `/tracked-dirs/agents?path=${encodeURIComponent(dir)}`)).body.agents
    expect(listed).toEqual(expect.arrayContaining([
      expect.objectContaining({ filePath: mine, status: 'loaded' }),
      expect.objectContaining({ filePath: waiting, status: 'owner_locked', error: OWNER_LOCKED_TEXT }),
      expect.objectContaining({ filePath: plain, status: 'needs_review' }),
    ]))
    const { files } = (await call('GET', `/tracked-dirs/tree?path=${encodeURIComponent(dir)}`)).body as unknown as { files: Array<{ filePath: string }> }
    const entry = files.find(f => f.filePath === waiting)!
    expect(entry).toMatchObject({ problem: OWNER_LOCKED_TEXT })
    expect(entry).not.toHaveProperty('reviewed')
    const info = (await call('GET', `/files/agent?path=${encodeURIComponent(waiting)}`)).body
    expect(info).toMatchObject({ error: OWNER_LOCKED_TEXT })
    expect(info).not.toHaveProperty('reviewed')

    await unloadAll(runtime)
    expect((await call('POST', '/identity/unlock', { passphrase: PASSPHRASE })).status).toBe(200)
    await autostartWaitingAgents(runtime, settings)
    // Only what waited, and only the agent that the owner reviewed.
    expect(runtime.listAgents().map(a => a.filePath)).toEqual([waiting])
    expect(runtime.hasWaitingAgents()).toBe(false)
    expect((await daemon.review(other)).reviewed).toBe(false)
  }, 60_000)

  it('keeps running what it ran before: an agent recorded by id alone, and one that opens with the daemon\'s own key', async () => {
    const daemon = await makeDaemon({ passphrase: true })
    const { settings, identity, runtime } = daemon
    const byId = await made(daemon, 'by-id')
    ownerSlotOnly(byId)
    settings.set('reviewedAgents', { ...settings.get('reviewedAgents') as object, [idOf(byId)]: 'accepted' })
    // A check that only the owner key can repeat does not settle the record.
    expect(new AgentReviews(settings).stateOf({ id: idOf(byId) }, byId)).toBe('reviewed')
    const ownKey = await made(daemon, 'own-key')
    identity.lock()
    clearPeekCache()
    // As while Studio's runtime identity is in use: its key is another one.
    const adopted = identity as unknown as { adoptedRuntime: object | null }
    adopted.adoptedRuntime = {}
    const other = vi.spyOn(identity.service, 'getRuntimeEncPrivateKey').mockReturnValue(generateX25519KeyPair().privateKey)
    try {
      for (const filePath of [byId, ownKey]) expect(new AgentReviews(settings).stateOf({ id: idOf(filePath) }, filePath)).toBe('reviewed')
    } finally {
      adopted.adoptedRuntime = null
      other.mockRestore()
    }
    expect((await runtime.autostartFromDirectories([dir])).started.map(s => s.name).sort()).toEqual(['by-id', 'own-key'])
  }, 60_000)

  it('starts nothing that a Kill stopped since, or whose folder is no longer tracked', async () => {
    const daemon = await makeDaemon({ passphrase: true })
    const { settings, identity, runtime, call } = daemon
    ownerSlotOnly(await made(daemon, 'waiting'))
    for (const change of [() => RuntimeGate.beginKill()(), () => settings.set('trackedDirectories', [])]) {
      identity.lock()
      clearPeekCache()
      await runtime.autostartFromDirectories([dir])
      expect(runtime.hasWaitingAgents()).toBe(true)
      change()
      expect((await call('POST', '/identity/unlock', { passphrase: PASSPHRASE })).status).toBe(200)
      await autostartWaitingAgents(runtime, settings)
      expect(runtime.listAgents()).toEqual([])
    }
  }, 60_000)

  it('counts an agent as before under a new owner, also one whose file was elsewhere, and no other file with its id', async () => {
    const daemon = await makeDaemon()
    const { identity, review } = daemon
    const filePath = await made(daemon, 'agent-1')
    const elsewhere = join(root, 'elsewhere.adf')
    copyFileSync(filePath, elsewhere)
    identity.importOwner({ mnemonic: generateMnemonic(), switchOwner: true, previousOwnerBackupConfirmed: true })
    clearPeekCache()
    expect((await review(filePath)).reviewed).toBe(true)
    expect((await review(elsewhere)).reviewed).toBe(true)
    expect((await review(sealedElsewhere('other', idOf(filePath)))).reviewed).toBe(false)
  })

  it('counts a backup from before the agent was sealed: it holds the same private key', async () => {
    const daemon = await makeDaemon()
    const { settings, identity, runtime, review } = daemon
    const mine = file('agent-1')
    const backup = join(root, 'backup.adf')
    copyFileSync(mine, backup)
    settings.set('reviewedAgents', [idOf(mine)])
    await identity.service.sweepEnvelopeMigration()
    const did = read(mine, ws => ws.getDid())
    expect(settings.get('reviewedAgents')).toEqual({ [idOf(mine)]: did })
    // Also one from a release that had no table for certificates.
    const older = join(root, 'older.adf')
    copyFileSync(backup, older)
    const db = new Database(older)
    db.exec('DROP TABLE adf_attestations')
    db.close()
    expect(identity.service.fileIdentity(older)).toMatchObject({ did })
    rmSync(mine)
    copyFileSync(backup, mine)
    clearPeekCache()
    expect((await review(mine)).reviewed).toBe(true)
    expect((await runtime.autostartFromDirectories([dir])).started.map(s => s.filePath)).toEqual([mine])
    await unloadAll(runtime)
    expect(read(mine, ws => ws.getDid())).toBe(did)
    // Another agent's key, or this DID without its key, is not that agent.
    expect((await review(file('other', { id: idOf(mine) }))).reviewed).toBe(false)
    expect((await review(file('named', { id: idOf(mine), keys: false, meta: { adf_did: did! } }))).reviewed).toBe(false)
  })

  it('a reviewed agent without an owner stays reviewed when the owner gives it new keys', async () => {
    const { settings, runtime, review } = await makeDaemon({ owner: false })
    const filePath = file('agent-1')
    settings.set('reviewedAgents', { [idOf(filePath)]: read(filePath, ws => ws.getDid()) })
    expect((await review(filePath)).reviewed).toBe(true)
    const { agentId } = await runtime.openDocument(filePath, { holder: HOLDER })
    const { did } = runtime.generateAgentIdentityKeys(agentId)
    expect(settings.get('reviewedAgents')).toEqual({ [agentId]: did })
    clearPeekCache()
    expect((await review(filePath)).reviewed).toBe(true)
  })

  it('autostart runs only the file it checked: the load asks again', async () => {
    const { runtime, settings } = await makeDaemon()
    const filePath = file('agent-1')
    settings.set('reviewedAgents', [idOf(filePath)])
    const load = runtime.loadAgent.bind(runtime)
    vi.spyOn(runtime, 'loadAgent').mockImplementation((path, opts) => {
      rmSync(path)
      copyFileSync(file('swapped', { path: join(root, 'swapped.adf') }), path)
      return load(path, opts)
    })
    expect(await autostartTrackedFile(runtime, filePath)).toMatchObject({ outcome: 'skipped', reason: 'unreviewed' })
    expect(runtime.listAgents()).toEqual([])
  })

  it('POST /agents/load loads an unreviewed file only when the caller says so', async () => {
    const { runtime, call } = await makeDaemon()
    const filePath = file('agent-1')
    expect(await call('POST', '/agents/load', { filePath })).toMatchObject({ status: 403, body: { code: 'AGENT_REVIEW_REQUIRED' } })
    expect((await call('POST', '/agents/load', { filePath, requireReview: false })).status).toBe(200)
    expect(runtime.listAgents()).toHaveLength(1)
  })
})

describe('an agent file that ADF refuses', () => {
  it('answers 422 schema_altered with the reason and one log line; lists say that it cannot be used', async () => {
    const daemon = await makeDaemon()
    const { runtime, call } = daemon
    const filePath = file('agent-1')
    const listing = async () => ({
      folder: (await call('GET', `/tracked-dirs/agents?path=${encodeURIComponent(dir)}`)).body.agents[0],
      tree: (await call('GET', `/tracked-dirs/tree?path=${encodeURIComponent(dir)}`) as unknown as { body: { files: unknown[] } }).body.files[0],
      info: (await call('GET', `/files/agent?path=${encodeURIComponent(filePath)}`)).body,
    })
    expect(await listing()).toMatchObject({ folder: { status: 'needs_review' }, tree: { reviewed: false }, info: { reviewed: false } })
    const db = new Database(filePath)
    db.exec('CREATE UNIQUE INDEX local_one ON adf_files (path, size)')
    db.close()

    const error = 'agent-1.adf cannot be opened. Its built-in table adf_files has rules that ADF never adds, which could change the agent after you review it. Ask whoever gave you the file for a copy made with ADF.'
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const answers = [
        () => call('GET', `/agents/review?filePath=${encodeURIComponent(filePath)}`),
        () => call('POST', '/agents/review/accept', { filePath, digest: 'x', claim: true }),
        () => call('POST', '/agents/load', { filePath }),
        () => call('POST', '/agents/load', { filePath, requireReview: true }),
        () => call('POST', `/agents/${encodeURIComponent(filePath)}/start`),
        () => call('GET', `/files/agent/config?path=${encodeURIComponent(filePath)}`),
        () => call('POST', '/files/clone', { path: filePath, selectedTables: ['adf_config'] }),
      ]
      for (const [i, ask] of answers.entries()) {
        warn.mockClear()
        expect(await ask(), String(i)).toEqual({ status: 422, body: { error, code: 'schema_altered' } })
        expect(warn.mock.calls, String(i)).toEqual([[`[ADF Daemon] ${error}`]])
      }
      expect(logged).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
      logged.mockRestore()
    }

    const { folder, tree, info } = await listing()
    expect(folder).toMatchObject({ status: 'unreadable', error })
    expect(tree).toMatchObject({ problem: error })
    expect(tree).not.toHaveProperty('reviewed')
    expect(info).toMatchObject({ error, agentId: null })
    expect(info).not.toHaveProperty('reviewed')
    expect((await runtime.autostartFromDirectories([dir])).failed).toEqual([{ filePath, name: 'agent-1', error: `Unable to read ADF boot status: ${error}` }])
  })

  it('an unreviewed agent is refused with where and how to review it', async () => {
    const { call } = await makeDaemon()
    const filePath = file('agent-1')
    expect(await call('POST', `/agents/${encodeURIComponent(filePath)}/start`)).toMatchObject({
      status: 403,
      body: { code: 'AGENT_REVIEW_REQUIRED', error: `agent-1.adf has not been reviewed here yet, so it does not run. Review it in ADF Studio (open the file), in the terminal app (run adf, then /load ${filePath}), or with: adf review` },
    })
  })
})

describe('restamping a former owner DID', () => {
  it('skips an unreviewed file that only names it, on open and in tracked folders', async () => {
    const { settings, identity, runtime } = await makeDaemon()
    settings.set('legacyOwnerDids', [LEGACY_OWNER])
    const stranger = file('stranger', { meta: { adf_owner_did: LEGACY_OWNER } })
    const reviewed = file('reviewed', { meta: { adf_owner_did: LEGACY_OWNER } })
    settings.set('reviewedAgents', [idOf(reviewed)])

    await runtime.openDocument(stranger, { holder: HOLDER })
    runtime.closeDocument(stranger, 'released')
    expect(identity.service.restampLocalAdfs()).toMatchObject({ restamped: 1, attested: 1, failures: [] })
    expect(read(stranger, ws => ws.getMeta('adf_owner_did'))).toBe(LEGACY_OWNER)
    expect(ownerCerts(stranger)).toEqual([])
    expect(read(reviewed, ws => ws.getMeta('adf_owner_did'))).toBe(identity.service.getOwnerDid())
    expect(ownerCerts(reviewed)).toEqual([identity.service.getOwnerDid()])
  })

  it('restamps an unreviewed file the former owner attested', async () => {
    const { settings, identity, runtime } = await makeDaemon()
    const former = generateEd25519KeyPair()
    const formerDid = publicKeyToDid(extractRawPublicKey(former.publicKey))
    settings.set('legacyOwnerDids', [formerDid])
    const filePath = file('agent-1', { meta: { adf_owner_did: formerDid } })
    read(filePath, ws => issueOwnerAttestation(ws, { ownerDid: formerDid, ownerPrivateKey: former.privateKey }))
    await runtime.openDocument(filePath, { holder: HOLDER })
    runtime.closeDocument(filePath, 'released')
    expect(read(filePath, ws => ws.getMeta('adf_owner_did'))).toBe(identity.service.getOwnerDid())
    expect(ownerCerts(filePath)).toEqual([identity.service.getOwnerDid()])
  })
})

describe('clones and templates carry the review of their source', () => {
  const tables = ['adf_config', 'adf_meta', 'adf_files']

  it('clone: reviewed only when the source is reviewed or the owner\'s', async () => {
    const { settings, call, review } = await makeDaemon()
    const clone = async (path: string) => (await call('POST', '/files/clone', { path, selectedTables: tables })).body.filePath
    const stranger = file('stranger')
    expect((await review(await clone(stranger))).reviewed).toBe(false)
    const { filePath } = (await call('POST', '/agents/create', { name: 'agent-1', directory: dir, load: false })).body
    expect((await review(await clone(filePath))).reviewed).toBe(true)
    settings.set('reviewedAgents', [])
    expect((await review(await clone(filePath))).reviewed).toBe(true)
  })

  it('clone: the review is recorded for the agent in the clone, not for another file with its id', async () => {
    const { settings, call, review, accept } = await makeDaemon()
    const { filePath } = (await call('POST', '/agents/create', { name: 'agent-1', directory: dir, load: false })).body
    const made = (await call('POST', '/files/clone', { path: filePath, selectedTables: tables })).body.filePath
    const cloneId = idOf(made)
    expect(cloneId).not.toBe(idOf(filePath))
    const record = (settings.get('reviewedAgents') as Record<string, string>)[cloneId]
    expect([read(made, ws => ws.getDid()), 'accepted']).toContain(record)
    expect((await review(file('stranger', { id: cloneId }))).reviewed).toBe(false)
    // A reviewed agent of somebody else: its clone is this owner's, with a DID of its own.
    const foreign = file('foreign')
    expect((await accept({ filePath: foreign, claim: true })).status).toBe(200)
    const copy = (await call('POST', '/files/clone', { path: foreign, selectedTables: tables })).body.filePath
    expect((await review(copy)).reviewed).toBe(true)
    expect(read(copy, ws => ws.getDid())).not.toBe(read(foreign, ws => ws.getDid()))
  })

  it('template: naming the owner is not enough, and a duplicate needs the review its source needs', async () => {
    const { settings, identity, call } = await makeDaemon()
    const listed = async () => Object.fromEntries((await call('GET', '/templates')).body.templates.map(t => [t.id, t.reviewed]))
    expect((await call('POST', '/templates', { name: 'Mine' })).status).toBeLessThan(300)
    expect((await call('POST', '/templates', { name: 'Mine too', fromId: 'mine' })).status).toBeLessThan(300)
    file('stranger', { path: templateFilePath('stranger'), meta: { adf_owner_did: identity.service.getOwnerDid() } })
    expect((await call('POST', '/templates', { name: 'Stranger copy', fromId: 'stranger' })).status).toBeLessThan(300)
    expect(await listed()).toMatchObject({ standard: true, mine: true, 'mine-too': true, stranger: false, 'stranger-copy': false })
    // The owner's templates need no record of a review: their identity is the owner's.
    settings.set('reviewedAgents', [])
    expect(await listed()).toMatchObject({ standard: true, mine: true, 'mine-too': true, stranger: false, 'stranger-copy': false })
    const acceptCopy = async (body: object) => call('POST', '/templates/stranger-copy/review/accept', body)
    const { digest } = (await call('GET', '/templates/stranger-copy/review')).body.summary
    read(templateFilePath('stranger-copy'), ws => ws.writeFile('lib/tool.ts', 'export {}'))
    for (const body of [{}, { digest }]) expect(await acceptCopy(body)).toMatchObject({ status: 409, body: { code: 'review_changed' } })
    expect(await listed()).toMatchObject({ 'stranger-copy': false })
    expect((await acceptCopy({ digest: (await call('GET', '/templates/stranger-copy/review')).body.summary.digest })).status).toBe(200)
    expect(await listed()).toMatchObject({ 'stranger-copy': true })
  }, 60_000)
})

describe('an agent file\'s own providers', () => {
  it('reach app settings when its review is accepted, and the review offers them before', async () => {
    const { settings, runtime, call, review, accept } = await makeDaemon()
    const config = { providers: [PROVIDER as never], model: { provider: 'own', model_id: 'model-1' } as AgentConfig['model'] }
    const filePath = file('agent-1', { config })
    await runtime.openDocument(filePath, { holder: HOLDER })
    expect(settings.get('providers')).toMatchObject([{ id: 'local' }])
    expect((await review(filePath)).summary.provider).toMatchObject({
      status: 'unchecked', resolvedLocalId: 'own', fromFile: [{ id: 'own', name: 'Own', baseUrl: PROVIDER.baseUrl }],
    })
    const accepted = await accept({ filePath, claim: true, model: { provider: 'own', model_id: 'model-2' } })
    expect(accepted.status).toBe(200)
    expect(accepted.body.summary.provider.fromFile).toBeUndefined()
    expect(settings.get('providers')).toEqual([{ ...PROVIDER, apiKey: '', credentialStorage: 'agent' }, expect.objectContaining({ id: 'local' })])
  })

  it('of a reviewed agent reach app settings on open', async () => {
    const { settings, runtime } = await makeDaemon()
    const filePath = file('agent-1', { config: { providers: [PROVIDER as never] } })
    settings.set('reviewedAgents', [idOf(filePath)])
    await runtime.openDocument(filePath, { holder: HOLDER })
    expect(settings.get('providers')).toMatchObject([{ id: 'own', apiKey: '', credentialStorage: 'agent' }, { id: 'local' }])
  })
})
