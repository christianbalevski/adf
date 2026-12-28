/**
 * Claiming an agent that the owner accepted before and that still has the keys
 * of a previous owner. ADF 0.8 accepted such an agent without a claim.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'

const h = vi.hoisted(() => ({ userDataDir: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => h.userDataDir, on: () => {}, getName: () => 't', getVersion: () => '0' },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s, 'utf-8'), decryptString: (b: Buffer) => b.toString('utf-8') },
  shell: { openExternal: async () => {} },
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
  BrowserWindow: class {},
  dialog: {},
}))

import { AdfWorkspace } from '../src/main/adf/adf-workspace'
import { runCli, type CliIo } from '../src/main/cli'
import { extractRawX25519PublicKey, generateX25519KeyPair } from '../src/main/crypto/envelope-crypto'
import { extractRawPublicKey, generateEd25519KeyPair, publicKeyToDid } from '../src/main/crypto/identity-crypto'
import { generateMnemonic } from '../src/main/crypto/mnemonic-identity'
import { DaemonAgentFactory } from '../src/main/daemon/daemon-agent-factory'
import { ensureDaemonEncKey } from '../src/main/daemon/daemon-enc-key'
import { DaemonIdentity } from '../src/main/daemon/daemon-identity'
import { FileSettingsStore } from '../src/main/daemon/file-settings-store'
import { createDaemonHttpApi } from '../src/main/daemon/http-api'
import { claimAgent } from '../src/main/daemon/review-ops'
import { clearPeekCache } from '../src/main/daemon/tracked-dirs'
import { AgentLeaseRegistry, processAgentLeases } from '../src/main/runtime/agent-lease'
import { MockLLMProvider } from '../src/main/runtime/headless'
import { setWorkspaceIdentityHooks } from '../src/main/runtime/identity-provisioner'
import { RuntimeGate } from '../src/main/runtime/runtime-gate'
import { RuntimeService } from '../src/main/runtime/runtime-service'
import { AgentNetworks } from '../src/main/services/agent-network'
import { readAdfAttestations } from '../src/main/services/attestation.service'
import { KeychainSecretBackend } from '../src/main/services/owner-secret-store'
import { CLAIM_OLDER_RUNTIME_TEXT, claimOffer } from '../src/shared/utils/claim-agent'
import type { AgentConfigSummary } from '../src/shared/types/ipc.types'

const HOLDER = '00000000-0000-4000-8000-000000000001'
const OTHER_OWNER = publicKeyToDid(extractRawPublicKey(generateEd25519KeyPair().publicKey))
const KEY = 'provider:own:apiKey'
let root: string
let dir: string
const closers: Array<() => Promise<unknown> | unknown> = []

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'adf-claim-accepted-')))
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
  vi.restoreAllMocks()
  setWorkspaceIdentityHooks({ ensureIdentity: () => {}, unlockEnvelopes: () => {} })
  RuntimeGate._resetForTests()
  clearPeekCache()
  delete process.env.ADF_USER_DATA_DIR
  rmSync(root, { recursive: true, force: true })
})

interface Body { filePath: string; code?: string; error?: string; did: string; reviewed: boolean; changes: string[]; summary: AgentConfigSummary }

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

async function makeDaemon(opts: { owner?: boolean } = {}) {
  const settingsPath = join(h.userDataDir, 'adf-settings.json')
  const settings = new FileSettingsStore(settingsPath)
  settings.set('providerChecksEnabled', false)
  settings.set('trackedDirectories', [dir])
  const identity = new DaemonIdentity({ settings, settingsPath, encKey: ensureDaemonEncKey(h.userDataDir), backend: fakeKeychain() })
  setWorkspaceIdentityHooks(identity.workspaceHooks())
  const runtime = new RuntimeService({ networks: new AgentNetworks(), settings, providerFactory: () => new MockLLMProvider() })
  const server = createDaemonHttpApi(runtime, { settingsStore: settings, identity, agentFactory: new DaemonAgentFactory({ settings, identity, runtime }) })
  closers.push(() => server.close())
  closers.push(async () => {
    for (const a of runtime.listAgents()) await runtime.unloadAgent(a.id, { mode: 'immediate' })
    for (const d of runtime.listOpenDocuments()) runtime.closeDocument(d.filePath, 'released')
  })
  const call = async (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) => {
    const res = await server.inject({ method, url, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) })
    return { status: res.statusCode, body: res.json() as Body }
  }
  if (opts.owner !== false) expect((await call('POST', '/identity/create', {})).status).toBeLessThan(300)
  const review = async (filePath: string) => (await call('GET', `/agents/review?filePath=${encodeURIComponent(filePath)}`)).body
  const claim = (filePath: string) => call('POST', '/agents/claim', { filePath })
  /** Records the agents as ADF 0.8 did: by id, with nothing of the file changed. */
  const accepted = (...files: string[]) => settings.set('reviewedAgents', Object.fromEntries(files.map(f => [state(f).id, 'accepted'])))
  const cli = async (...args: string[]) => {
    let out = ''
    const io: CliIo = {
      stdout: (t) => { out += t }, stderr: (t) => { out += t }, env: {},
      fetch: (async (url: string | URL, init?: RequestInit) => {
        const { pathname, search } = new URL(String(url))
        const res = await server.inject({ method: (init?.method ?? 'GET') as 'GET', url: pathname + search, headers: init?.headers as Record<string, string>, ...(init?.body ? { payload: String(init.body) } : {}) })
        return new Response(res.body, { status: res.statusCode, headers: { 'content-type': 'application/json' } })
      }) as typeof fetch,
    } as CliIo
    const code = await runCli(['--url', 'http://127.0.0.1:7999', ...args], io)
    return { code, out }
  }
  return { settings, identity, runtime, call, review, claim, accepted, cli }
}

/** An agent of another owner: identity and credentials sealed to keys that only they hold. */
function foreign(name: string, opts: { sharePassword?: string; filePassword?: string } = {}): string {
  const filePath = join(dir, `${name}.adf`)
  const ws = AdfWorkspace.create(filePath, { name })
  try {
    ws.setAgentConfig({ ...ws.getAgentConfig(), mcp: { servers: [] }, compute: undefined })
    if (!opts.filePassword) {
      const pub = extractRawX25519PublicKey(generateX25519KeyPair().publicKey)
      ws.provisionEnvelopes({ ownerDid: OTHER_OWNER, ownerEncPublicKey: pub, runtimeDid: OTHER_OWNER, runtimeEncPublicKey: pub })
    }
    ws.generateIdentityKeys(null)
    ws.setIdentity(KEY, 'secret-1')
    if (opts.sharePassword) ws.replaceSharePassword(opts.sharePassword)
    if (opts.filePassword) ws.setPassword(opts.filePassword)
    ws.setMeta('adf_owner_did', OTHER_OWNER, 'readonly')
    ws.writeFile('lib/job.ts', 'export {}')
    ws.setFileAuthorized('lib/job.ts', true)
  } finally {
    ws.close()
  }
  return filePath
}
function read<T>(filePath: string, fn: (ws: AdfWorkspace) => T): T {
  const ws = AdfWorkspace.open(filePath)
  try { return fn(ws) } finally { ws.close() }
}
const state = (filePath: string) => read(filePath, ws => ({
  id: ws.getAgentConfig().id, config: ws.getAgentConfig(), did: ws.getDid(), owner: ws.getMeta('adf_owner_did'),
  authorized: ws.listFiles().filter(f => f.authorized).map(f => f.path),
  identity: ws.getDatabase().getAllIdentityRaw().map(row => [row.purpose, row.encryption_algo, row.value.toString('base64')]),
}))

describe('an accepted agent with the keys of a previous owner', () => {
  it.each([false, true])('is claimed afterwards (open document: %s)', async (open) => {
    const { settings, identity, runtime, review, claim, accepted } = await makeDaemon()
    const filePath = foreign('agent-1')
    accepted(filePath)
    const before = state(filePath)
    const opened = open ? await runtime.openDocument(filePath, { holder: HOLDER }) : null
    const shown = await review(filePath)
    expect(shown).toMatchObject({ reviewed: true, summary: { identity: { scenario: 'foreign', needsClaim: true } } })
    expect(shown.summary.claim!.changes).toEqual([
      expect.stringMatching(/^Claiming gives this agent a fresh identity under your ownership\./),
      'Code no longer authorized: lib/job.ts',
      `Credentials deleted, because only the previous owner can open them: ${KEY}`,
    ])
    const { status, body } = await claim(filePath)
    expect(status).toBe(200)
    expect(body.changes).toEqual(shown.summary.claim!.changes)

    const after = state(filePath)
    expect(after).toMatchObject({ id: before.id, config: before.config, did: body.did, owner: identity.service.getOwnerDid(), authorized: [] })
    expect(after.did).not.toBe(before.did)
    expect(after.identity.map(([purpose]) => purpose)).not.toContain(KEY)
    expect(identity.service.ownershipOf(filePath)).toBe('held')
    expect(read(filePath, ws => ({ history: ws.getDidHistory(), clone: readAdfAttestations(ws).find(a => a.role === 'clone')?.scope }))).toEqual({ history: [before.did], clone: before.did })
    expect(settings.get('reviewedAgents')).toEqual({ [before.id]: after.did })
    const now = await review(filePath)
    expect(now).toMatchObject({ reviewed: true, summary: { identity: { scenario: 'mine', needsClaim: false } } })
    expect(now.summary.claim).toEqual({ changes: [] })
    if (opened) {
      const { workspace } = runtime.getAgentWorkspace(opened.agentId)!
      workspace.setIdentity(KEY, 'secret-2')
      expect(read(filePath, ws => ws.getIdentityRow(KEY)?.encryption_algo)).toBe('env:credentials')
    }
    const { id } = await runtime.loadAgent(filePath, { enforceReviewGate: true })
    expect(runtime.getAgentWorkspace(id)!.workspace.getDid()).toBe(after.did)
  })

  it('changes nothing, and says why, when it runs, runs elsewhere, is written by another program, or was not accepted', async () => {
    const { runtime, claim, accepted, cli } = await makeDaemon()
    const filePath = foreign('agent-1')
    const before = state(filePath)
    expect(await claim(filePath)).toMatchObject({ status: 409, body: { code: 'review_required', error: expect.stringContaining('Its review offers the claim') } })
    accepted(filePath)

    const { id } = await runtime.loadAgent(filePath, { enforceReviewGate: true })
    expect(await claim(filePath)).toMatchObject({ status: 409, body: { code: 'agent_running', error: expect.stringContaining('Stop the agent') } })
    await runtime.unloadAgent(id, { mode: 'immediate' })

    const other = new AgentLeaseRegistry({ dir: processAgentLeases().dir, kind: 'studio-embedded', settingsPath: join(dir, 'other-settings.json') })
    closers.push(() => other.close())
    expect((await other.acquire(filePath, { agentId: before.id })).ok).toBe(true)
    expect(await claim(filePath)).toMatchObject({ status: 409, body: { code: 'agent_leased' } })
    await other.close()

    for (const open of [false, true]) {
      if (open) await runtime.openDocument(filePath, { holder: HOLDER })
      const holder = new Database(filePath)
      holder.exec('BEGIN IMMEDIATE')
      try {
        expect(await claim(filePath)).toMatchObject({ status: 409, body: { code: 'agent_file_busy' } })
        if (!open) expect(await cli('claim', filePath, '--yes')).toMatchObject({ code: 1, out: expect.stringContaining('agent-1.adf is busy (another program is writing it); try again.') })
      } finally {
        holder.exec('ROLLBACK')
        holder.close()
      }
    }
    expect(state(filePath)).toMatchObject({ did: before.did, owner: before.owner, authorized: before.authorized, identity: before.identity })
    expect((await claim(filePath)).status).toBe(200)
  }, 30_000)

  it('changes nothing of a read-only file', async () => {
    const { settings, claim, accepted } = await makeDaemon()
    const filePath = foreign('agent-1')
    accepted(filePath)
    const before = state(filePath)
    const records = settings.get('reviewedAgents')
    chmodSync(filePath, 0o444)
    const refused = await claim(filePath)
    chmodSync(filePath, 0o644)
    expect(refused).toMatchObject({ status: 409, body: { code: 'agent_file_read_only', error: expect.stringContaining('read-only') } })
    expect(state(filePath)).toEqual(before)
    expect(settings.get('reviewedAgents')).toEqual(records)
  })

  it.each([
    ['claim', false], ['claim', true], ['authorization', false], ['authorization', true], ['commit', false], ['commit', true],
  ])('changes nothing when the %s fails (open document: %s)', async (step, open) => {
    const { settings, identity, runtime, review, claim, accepted } = await makeDaemon()
    const filePath = foreign('agent-1')
    accepted(filePath)
    const before = state(filePath)
    const records = settings.get('reviewedAgents')
    if (open) await runtime.openDocument(filePath, { holder: HOLDER })
    const fail = () => { throw new Error('disk full') }
    const transaction = AdfWorkspace.prototype.immediateTransaction
    const failing = step === 'claim'
      ? vi.spyOn(identity.service as unknown as { adoptCredentialsEnvelope: () => void }, 'adoptCredentialsEnvelope').mockImplementationOnce(fail)
      : step === 'commit'
        ? vi.spyOn(AdfWorkspace.prototype, 'immediateTransaction').mockImplementationOnce(function (this: AdfWorkspace, fn, busyTimeoutMs) {
          return transaction.call(this, () => { fn(); return fail() }, busyTimeoutMs) as never
        })
        : vi.spyOn(AdfWorkspace.prototype, 'setFileAuthorized').mockImplementationOnce(fail)
    expect((await claim(filePath)).status).toBe(500)
    expect(failing).toHaveBeenCalled()
    failing.mockRestore()
    expect(state(filePath)).toEqual(before)
    expect(settings.get('reviewedAgents')).toEqual(records)
    expect((await review(filePath)).summary.claim!.changes).toHaveLength(3)
    expect((await claim(filePath)).status).toBe(200)
  })

  it('records the review of the new identity before the file has it', async () => {
    const { settings, claim, accepted } = await makeDaemon()
    const filePath = foreign('agent-1')
    accepted(filePath)
    const { id, did } = state(filePath)
    const inFile: unknown[] = []
    const set = settings.set.bind(settings)
    vi.spyOn(settings, 'set').mockImplementation((key, value) => {
      if (key === 'reviewedAgents') {
        const db = new Database(filePath, { readonly: true })
        inFile.push((db.prepare("SELECT value FROM adf_meta WHERE key = 'adf_did'").get() as { value: string }).value)
        db.close()
      }
      set(key, value)
    })
    const { body } = await claim(filePath)
    expect(inFile).toEqual([did])
    expect(settings.get('reviewedAgents')).toEqual({ [id]: body.did })
  })

  it('keeps the review of the new identity when an error follows the commit', async () => {
    const { settings, claim, accepted } = await makeDaemon()
    const filePath = foreign('agent-1')
    accepted(filePath)
    const transaction = AdfWorkspace.prototype.immediateTransaction
    vi.spyOn(AdfWorkspace.prototype, 'immediateTransaction').mockImplementationOnce(function (this: AdfWorkspace, fn, busyTimeoutMs) {
      transaction.call(this, fn, busyTimeoutMs)
      throw new Error('disk full')
    })
    expect((await claim(filePath)).status).toBe(500)
    const { id, did, owner } = state(filePath)
    expect(owner).not.toBe(OTHER_OWNER)
    expect(settings.get('reviewedAgents')).toEqual({ [id]: did })
  })

  it('changes nothing when the settings store cannot record it', async () => {
    const { settings, identity, runtime, accepted } = await makeDaemon()
    const filePath = foreign('agent-1')
    accepted(filePath)
    const before = state(filePath)
    await expect(claimAgent(runtime, filePath, { networks: new AgentNetworks(), identity, settings: { get: key => settings.get(key) } })).rejects.toMatchObject({ statusCode: 409, code: 'read_only' })
    expect(state(filePath)).toEqual(before)
  })

  it('has nothing to claim on an own agent, and writes nothing', async () => {
    const { call, review, claim, cli } = await makeDaemon()
    const { filePath } = (await call('POST', '/agents/create', { name: 'agent-1', directory: dir, load: false })).body
    read(filePath, ws => { ws.writeFile('lib/job.ts', 'export {}'); ws.setFileAuthorized('lib/job.ts', true) })
    const before = state(filePath)
    expect((await review(filePath)).summary.claim).toEqual({ changes: [] })
    expect(await claim(filePath)).toMatchObject({ status: 200, body: { changes: [], did: before.did } })
    expect(state(filePath)).toEqual(before)
    expect(before.authorized).toEqual(['lib/job.ts'])
    expect(await cli('claim', filePath, '--yes')).toMatchObject({ code: 0, out: expect.stringContaining('Nothing to claim: this agent is yours.') })
  })

  /** The same agent as a closed file, and as a document that is open. */
  const closedAndOpen = async (daemon: Awaited<ReturnType<typeof makeDaemon>>, filePath: string) => {
    const closed = await daemon.review(filePath)
    await daemon.runtime.openDocument(filePath, { holder: HOLDER })
    const open = await daemon.review(filePath)
    daemon.runtime.closeDocument(filePath, 'released')
    return [closed, open]
  }

  it.each(['the owner had another seed phrase', 'no owner is recorded', 'the owner deleted its identity', 'the previous identity was deleted', 'it never had an identity'])('offers no claim when %s, closed or open', async (what) => {
    const daemon = await makeDaemon()
    const { settings, identity, runtime, call, claim, accepted, cli } = daemon
    const own = async () => (await call('POST', '/agents/create', { name: 'agent-1', directory: dir, load: false })).body.filePath
    let filePath: string
    if (what === 'the owner had another seed phrase') {
      filePath = await own()
      settings.set('trackedDirectories', [])
      identity.importOwner({ mnemonic: generateMnemonic(), switchOwner: true, previousOwnerBackupConfirmed: true })
      expect(state(filePath).owner).not.toBe(identity.service.getOwnerDid())
    } else if (what === 'the owner deleted its identity') {
      filePath = await own()
      const { agentId } = await runtime.openDocument(filePath, { holder: HOLDER })
      runtime.wipeAgentIdentity(agentId)
      runtime.closeDocument(filePath, 'released')
    } else {
      filePath = what === 'it never had an identity' ? join(dir, 'agent-1.adf') : foreign('agent-1')
      if (what === 'it never had an identity') AdfWorkspace.create(filePath, { name: 'agent-1' }).close()
      read(filePath, (ws) => {
        if (what === 'no owner is recorded') ws.getDatabase().deleteMeta('adf_owner_did')
        if (what === 'the previous identity was deleted') ws.wipeAllIdentity()
      })
      accepted(filePath)
    }
    read(filePath, ws => { ws.writeFile('lib/job.ts', 'export {}'); ws.setFileAuthorized('lib/job.ts', true) })
    const before = state(filePath)
    const owner = what === 'the owner had another seed phrase' ? 'another DID than your current one' : what === 'no owner is recorded' ? 'not recorded in the file' : 'no owner (unclaimed)'
    expect((await cli('review', filePath)).out).toContain(`Owner: ${owner}\n`)
    expect(await claim(filePath)).toMatchObject({ status: 200, body: { changes: [], did: before.did } })
    expect(state(filePath)).toEqual(before)
    for (const shown of await closedAndOpen(daemon, filePath)) expect(shown).toMatchObject({ reviewed: true, summary: { claim: { changes: [] } } })
    expect((await claim(filePath)).body.changes).toEqual([])
    expect(state(filePath).authorized).toEqual(['lib/job.ts'])
  })

  it.each([
    ['plain keys', (ws: AdfWorkspace) => { ws.generateIdentityKeys(null) }],
    ['sealed keys and a stamp that names this owner', (ws: AdfWorkspace, owner: string) => { ws.setMeta('adf_owner_did', owner, 'readonly') }],
  ])('offers it for %s, closed or open', async (what, change) => {
    const daemon = await makeDaemon()
    const filePath = what === 'plain keys' ? join(dir, 'agent-1.adf') : foreign('agent-1')
    if (what === 'plain keys') {
      const ws = AdfWorkspace.create(filePath, { name: 'agent-1' })
      ws.setMeta('adf_owner_did', OTHER_OWNER, 'readonly')
      ws.close()
    }
    read(filePath, ws => change(ws, daemon.identity.service.getOwnerDid()))
    daemon.accepted(filePath)
    const [closed, open] = await closedAndOpen(daemon, filePath)
    expect(closed.summary.claim!.changes.length).toBeGreaterThan(0)
    expect(open.summary.claim).toEqual(closed.summary.claim)
    expect((await daemon.claim(filePath)).body.changes).toEqual(closed.summary.claim!.changes)
  })

  it('needs an owner identity on this computer first', async () => {
    const { call, review, claim, accepted } = await makeDaemon({ owner: false })
    const filePath = foreign('agent-1')
    accepted(filePath)
    const before = state(filePath)
    expect((await review(filePath)).summary.claim!.refusal).toContain('Set up or unlock your owner identity')
    expect(await claim(filePath)).toMatchObject({ status: 409, body: { code: 'identity_not_ready', error: expect.stringContaining('Set up or unlock your owner identity') } })
    expect(state(filePath)).toEqual(before)
    await call('POST', '/identity/create', {})
    expect((await review(filePath)).summary.claim).not.toHaveProperty('refusal')
    expect((await claim(filePath)).status).toBe(200)
  })

  it('keeps credentials with a share password, which it still opens', async () => {
    const { review, claim, accepted } = await makeDaemon()
    const filePath = foreign('agent-1', { sharePassword: 'share-password' })
    accepted(filePath)
    const { changes } = (await review(filePath)).summary.claim!
    expect(changes).toContainEqual(expect.stringContaining('stay locked until you enter the sender\'s password'))
    expect(changes.join()).not.toContain('Credentials deleted')
    expect((await claim(filePath)).status).toBe(200)
    read(filePath, (ws) => {
      expect(ws.unlockEnvelopeWithPassword('credentials', 'share-password')).toBe(true)
      expect(ws.getIdentity(KEY)).toBe('secret-1')
    })
  })

  it('takes a file password only from the open document, and removes it: a later write survives a restart', async () => {
    const { identity, runtime, call, review, claim, accepted, cli } = await makeDaemon()
    const filePath = foreign('agent-1', { filePassword: 'file-password' })
    accepted(filePath)
    const before = state(filePath)
    const refused = { changes: expect.arrayContaining(['The file password is removed.']), refusal: expect.stringContaining('enter its password') }
    expect((await review(filePath)).summary.claim).toEqual(refused)
    for (const args of [[], ['--yes']]) expect(await cli('claim', filePath, ...args)).toMatchObject({ code: 1, out: expect.stringContaining('enter its password') })
    const { agentId } = await runtime.openDocument(filePath, { holder: HOLDER })
    expect((await review(filePath)).summary.claim).toEqual(refused)
    expect(await claim(filePath)).toMatchObject({ status: 409, body: { code: 'password_required', error: expect.stringContaining('enter its password') } })
    expect(state(filePath)).toEqual(before)
    expect((await call('POST', `/agents/${agentId}/identity/password/unlock`, { password: 'file-password' })).status).toBe(200)
    expect((await review(filePath)).summary.claim).not.toHaveProperty('refusal')
    expect((await claim(filePath)).status).toBe(200)
    expect((await call('PUT', `/agents/${agentId}/identity/app:new`, { value: 'secret-2' })).status).toBe(200)
    runtime.closeDocument(filePath, 'released')
    read(filePath, (ws) => {
      identity.service.unlockWorkspaceEnvelopes(ws)
      expect(ws.isPasswordProtected()).toBe(false)
      expect([KEY, 'app:new'].map(purpose => ws.getIdentityDecrypted(purpose, null))).toEqual(['secret-1', 'secret-2'])
    })
  })

  it('asks for the file password in advance when the stop would drop its key', async () => {
    const { runtime, call, review, claim, accepted } = await makeDaemon()
    const filePath = foreign('agent-1', { filePassword: 'file-password' })
    accepted(filePath)
    const { agentId } = await runtime.openDocument(filePath, { holder: HOLDER })
    await call('POST', `/agents/${agentId}/identity/password/unlock`, { password: 'file-password' })
    await runtime.startOrLoadAgent(filePath)
    expect((await review(filePath)).summary.claim).not.toHaveProperty('refusal')
    await runtime.releaseDocument(agentId, HOLDER)
    expect(runtime.getAgentWorkspaceByPath(filePath)).toMatchObject({ running: true })
    expect((await review(filePath)).summary.claim).toMatchObject({ refusal: expect.stringContaining('enter its password') })
    await runtime.stopAgent(agentId)
    expect(await claim(filePath)).toMatchObject({ status: 409, body: { code: 'password_required' } })
  })

  it('claims one copy: another with the same agent id then needs its own review', async () => {
    const { review, claim, accepted } = await makeDaemon()
    const filePath = foreign('agent-1')
    const copy = join(dir, 'agent-1-copy.adf')
    copyFileSync(filePath, copy)
    accepted(filePath)
    const before = state(copy)
    expect((await claim(filePath)).status).toBe(200)
    expect(state(copy)).toEqual(before)
    expect((await review(copy)).reviewed).toBe(false)
    expect((await review(filePath)).reviewed).toBe(true)
  })

  it('goes with limited access, before and after', async () => {
    const { call, review, claim, accepted } = await makeDaemon()
    const [first, second] = [foreign('agent-1'), foreign('agent-2')]
    accepted(first, second)
    expect((await call('POST', '/agents/limit-access', { filePath: first })).status).toBe(200)
    const limited = state(first)
    const shown = (await review(first)).summary.claim!.changes
    expect(shown.join()).not.toContain('Code no longer authorized')
    expect((await claim(first)).body.changes).toEqual(shown)
    expect(state(first).config).toEqual(limited.config)

    expect((await claim(second)).status).toBe(200)
    expect((await call('POST', '/agents/limit-access', { filePath: second })).status).toBe(200)
    expect(state(second).config.tools).toEqual(limited.config.tools)
    for (const filePath of [first, second]) expect(await review(filePath)).toMatchObject({ reviewed: true, summary: { limitedAccess: { changes: [] }, identity: { scenario: 'mine' } } })
  })

  it('the review of an agent that is not accepted offers no second claim', async () => {
    const { review } = await makeDaemon()
    const shown = await review(foreign('agent-1'))
    expect(shown).toMatchObject({ reviewed: false, summary: { identity: { needsClaim: true } } })
    expect(shown.summary).not.toHaveProperty('claim')
  })
})

describe('adf claim', () => {
  it('shows the changes first and makes them with --yes', async () => {
    const { cli, accepted } = await makeDaemon()
    const filePath = foreign('agent-1')
    expect(await cli('claim', filePath)).toMatchObject({ code: 1, out: expect.stringContaining('Its review offers the claim. See: adf review') })
    accepted(filePath)
    const before = state(filePath)
    const reviewed = (await cli('review', 'agent-1')).out
    expect(reviewed).toContain('Reviewed already. To claim it: adf claim')
    expect(reviewed).not.toContain('accepting claims it for you')
    const shown = await cli('claim', 'agent-1')
    expect(shown.code).toBe(1)
    for (const text of ['Code no longer authorized: lib/job.ts', `only the previous owner can open them: ${KEY}`, 'Run it again with --yes']) expect(shown.out).toContain(text)
    expect(state(filePath)).toEqual(before)
    expect(await cli('claim', 'agent-1', '--yes')).toMatchObject({ code: 0, out: expect.stringContaining('done.') })
    expect(state(filePath)).toMatchObject({ authorized: [] })
    expect((await cli('review', 'agent-1')).out).toContain('Owner: yours')
  })

  it('--yes does not stop an agent that runs', async () => {
    const { runtime, cli, accepted } = await makeDaemon()
    const filePath = foreign('agent-1')
    accepted(filePath)
    const { id } = await runtime.loadAgent(filePath, { enforceReviewGate: true })
    const { did } = state(filePath)
    expect(await cli('claim', filePath, '--yes')).toMatchObject({ code: 1, out: expect.stringContaining('Stop the agent before claiming it') })
    expect(runtime.getAgentWorkspace(id)!.running).toBe(true)
    expect(state(filePath)).toMatchObject({ did, authorized: ['lib/job.ts'] })
  })

  it('says what an older daemon does not offer', () => {
    const summary = { identity: { needsClaim: true } } as AgentConfigSummary
    expect(claimOffer({ reviewed: true, summary })).toEqual({ changes: [], refusal: CLAIM_OLDER_RUNTIME_TEXT })
  })
})
