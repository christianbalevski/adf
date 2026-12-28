import { describe, it, expect, afterEach, vi } from 'vitest'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import BetterSqlite3 from 'better-sqlite3'
import { AdfWorkspace, type EnvelopeRecipients } from '../../../src/main/adf/adf-workspace'
import { ADF_LATEST_SCHEMA_VERSION, AdfDatabase } from '../../../src/main/adf/adf-database'
import {
  applyCloneFixup,
  clearUnselectedTables,
  cloneAdfFile,
  isIdentityEnvelopeOurs,
  snapshotCloneSource
} from '../../../src/main/adf/clone-fixup'
import {
  appendAdfAttestation,
  createAttestation,
  issueOwnerAttestation,
  readAdfAttestations,
  verifyAttestation
} from '../../../src/main/services/attestation.service'
import { generateEd25519KeyPair, extractRawPublicKey, publicKeyToDid } from '../../../src/main/crypto/identity-crypto'
import { AgentNetworks } from '../../../src/main/services/agent-network'
import { NETWORK_FILE } from '../../../src/shared/utils/agent-network'
import { writeNetworkFile } from '../../../src/main/adf/network-file'
import { generateX25519KeyPair, extractRawX25519PublicKey } from '../../../src/main/crypto/envelope-crypto'

type ThreadWorker = import('node:worker_threads').Worker
/** Called with each worker the code under test starts. */
const onWorker = vi.hoisted(() => ({ fn: null as ((worker: ThreadWorker, data: Record<string, unknown>) => void) | null }))
vi.mock('node:worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:worker_threads')>()
  class Worker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      if (process.env.FULL_DISK_AT) args[1]!.workerData.driver = join(process.cwd(), 'tests/fixtures/full-disk-sqlite.cjs')
      super(...args)
      onWorker.fn?.(this, args[1]?.workerData as Record<string, unknown>)
    }
  }
  return { ...actual, Worker }
})

function makeIdentity() {
  const kp = generateEd25519KeyPair()
  return { ...kp, did: publicKeyToDid(extractRawPublicKey(kp.publicKey)) }
}

/** Envelope recipients for the real D6 sealing path (provisionEnvelopes + generateIdentityKeys). */
function makeRecipients(ownerDid: string, runtimeDid: string): EnvelopeRecipients {
  return {
    ownerDid,
    ownerEncPublicKey: extractRawX25519PublicKey(generateX25519KeyPair().publicKey),
    runtimeDid,
    runtimeEncPublicKey: extractRawX25519PublicKey(generateX25519KeyPair().publicKey)
  }
}

/** The local owner/runtime pair that clones under this app */
const owner = makeIdentity()
const runtime = makeIdentity()
const keys = {
  ownerDid: owner.did,
  ownerPrivateKey: owner.privateKey,
  runtimeDid: runtime.did,
  runtimePrivateKey: runtime.privateKey
}

/** Test stand-in for OwnerIdentityService.ensureWorkspaceIdentity (plain keys, no envelopes). */
function provisionFreshIdentity(ws: AdfWorkspace): void {
  ws.generateIdentityKeys(null)
  issueOwnerAttestation(ws, keys)
}

/** Every table a clone dialog would list, minus the ones the caller deselects. */
function allTablesExcept(ws: AdfWorkspace, deselected: string[]): string[] {
  const rows = ws.querySQL(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
  ) as Array<{ name: string }>
  return rows.map((r) => r.name).filter((n) => !deselected.includes(n))
}

/** clearUnselectedTables on an open workspace. */
function clear(ws: AdfWorkspace, selectedTables: string[]): void {
  const db = new BetterSqlite3(ws.getFilePath())
  try { clearUnselectedTables(db, selectedTables) } finally { db.close() }
}

describe('clone fixup (FILE_CLONE post-copy)', () => {
  const dirs: string[] = []
  const open: AdfWorkspace[] = []

  afterEach(() => {
    for (const ws of open.splice(0)) {
      try { ws.close() } catch { /* already closed */ }
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  /**
   * Source agent with a DID that has rotated once (so history is non-empty),
   * owner/operator certs from a DIFFERENT owner, a peer cert about itself,
   * and its own parent reference — everything a clone could wrongly inherit.
   */
  function makeSource(opts: { sealed?: boolean; sealedFor?: EnvelopeRecipients } = {}): { path: string; did: string; oldDid: string; sourceOwner: ReturnType<typeof makeIdentity> } {
    const dir = mkdtempSync(join(tmpdir(), 'adf-clone-fixup-'))
    dirs.push(dir)
    const path = join(dir, 'source.adf')
    const ws = AdfWorkspace.create(path, { name: 'source' })
    // sealed: production D6 layout — private key under the identity envelope, public key plain
    if (opts.sealedFor) ws.provisionEnvelopes(opts.sealedFor)
    else if (opts.sealed) ws.provisionEnvelopes(makeRecipients(owner.did, runtime.did))
    const oldDid = ws.generateIdentityKeys(null).did
    // Rotate: previous DID lands in adf_did_history
    ws.getDatabase().deleteIdentity('crypto:signing:private_key')
    ws.getDatabase().deleteIdentity('crypto:signing:public_key')
    const did = ws.generateIdentityKeys(null).did
    expect(ws.getDidHistory()).toEqual([oldDid])

    const sourceOwner = makeIdentity()
    issueOwnerAttestation(ws, { ownerDid: sourceOwner.did, ownerPrivateKey: sourceOwner.privateKey })
    const peer = makeIdentity()
    appendAdfAttestation(ws, createAttestation(
      { issuer: peer.did, subject: did, role: 'colleague', issued_at: new Date().toISOString() },
      peer.privateKey
    ))
    ws.setMeta('adf_parent_did', 'did:key:zGrandparent', 'readonly')
    ws.close()
    return { path, did, oldDid, sourceOwner }
  }

  function cloneOf(sourcePath: string, deselected: string[]) {
    const clonePath = sourcePath.replace(/source\.adf$/, 'source_clone.adf')
    copyFileSync(sourcePath, clonePath)
    const ws = AdfWorkspace.open(clonePath)
    open.push(ws)
    const source = snapshotCloneSource(ws)
    const selectedTables = allTablesExcept(ws, deselected)
    clear(ws, selectedTables)
    const result = applyCloneFixup(ws, { selectedTables, source, keys, provisionFreshIdentity })
    return { ws, source, result }
  }

  it.each([[['adf_files']], [[]]])('a clone keeps the limit in force, with %j deselected', async (deselected: string[]) => {
    const { path } = makeSource()
    const source = AdfWorkspace.open(path)
    const { id } = source.getAgentConfig()
    const offline = { mode: 'offline' } as const
    const saved = (rule: unknown) => ({ network: (id: string, file: string | null) => new AgentNetworks(() => ({ networks: { [id]: rule } })).peek(id, file).active })
    const limitOf = async (overrides = {}) => {
      const { ws, result } = await cloneVia(path, deselected, overrides)
      expect(result.config.id).not.toBe(id)
      const file = ws.readFile(NETWORK_FILE)
      if (file) expect(ws.getFileProtection(NETWORK_FILE)).toBe('read_only')
      return file && JSON.parse(file)
    }
    source.close()
    expect(await limitOf()).toBeNull()
    // From Settings, which know only the source's id.
    expect(await limitOf(saved(offline))).toEqual(offline)
    const again = AdfWorkspace.open(path)
    writeNetworkFile(again.getDatabase(), offline)
    again.close()
    expect(await limitOf()).toEqual(offline)
    expect(await limitOf(saved({ mode: 'unlimited' }))).toBeNull()
  })

  /** The real FILE_CLONE body (temp copy → … → rename into place). */
  async function cloneVia(sourcePath: string, deselected: string[], overrides: Partial<Parameters<typeof cloneAdfFile>[2]> = {}) {
    const probe = AdfWorkspace.open(sourcePath)
    const selectedTables = allTablesExcept(probe, deselected)
    probe.close()
    const created: string[] = []
    const result = await cloneAdfFile(sourcePath, selectedTables, {
      keys,
      provisionFreshIdentity,
      isTrusted: () => false,
      onCreated: (p) => created.push(p),
      network: (id, file) => new AgentNetworks().peek(id, file).active,
      ...overrides
    })
    // Directory contents as the handler leaves them (before this test reopens the clone)
    const listing = readdirSync(join(sourcePath, '..')).sort()
    const ws = AdfWorkspace.open(result.filePath)
    open.push(ws)
    return { ws, result, created, listing }
  }

  /** What a file can hold that acts on the built-in tables: it notes each write to them. */
  const FOREIGN = `CREATE TABLE local_seen (v);
    CREATE VIEW v_keys AS SELECT value FROM adf_identity;
    CREATE TRIGGER t_config AFTER UPDATE ON adf_config BEGIN INSERT INTO local_seen VALUES ('config'); END;
    CREATE TRIGGER t_keys BEFORE DELETE ON adf_identity BEGIN INSERT INTO local_seen VALUES (old.value); END;
    CREATE TRIGGER t_loop AFTER DELETE ON adf_loop BEGIN INSERT INTO local_seen VALUES ('loop'); END;`
  function editRaw(path: string, sql: string): void {
    const db = new BetterSqlite3(path)
    try { db.exec(sql) } finally { db.close() }
  }

  it('a clone holds no trigger or view on built-in tables, and none has run in it', async () => {
    const { path } = makeSource()
    const probe = AdfWorkspace.open(path)
    probe.getDatabase().appendLoopEntry('main', 'user', [{ type: 'text', text: 'hello' }])
    const selectedTables = [...allTablesExcept(probe, ['adf_loop']), 'local_seen']
    probe.close()
    editRaw(path, FOREIGN)
    const { filePath } = await cloneAdfFile(path, selectedTables, {
      keys, provisionFreshIdentity, isTrusted: () => false, network: () => undefined, onCreated: () => {}
    })
    const db = new BetterSqlite3(filePath, { readonly: true })
    try {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type IN ('trigger', 'view')").all()).toEqual([])
      expect(db.prepare('SELECT * FROM local_seen').all()).toEqual([])
      expect(db.prepare('SELECT count(*) FROM adf_loop').pluck().get()).toBe(0)
    } finally { db.close() }
  })

  it('a file that ADF refuses is not cloned: refused under its own name, with nothing left behind', async () => {
    const { path } = makeSource()
    editRaw(path, 'CREATE UNIQUE INDEX local_one ON adf_files (path, size)')
    await expect(cloneAdfFile(path, ['adf_config'], {
      keys, provisionFreshIdentity, isTrusted: () => true, network: () => undefined, onCreated: () => {}
    })).rejects.toThrow(/source\.adf cannot be opened\. Its built-in table adf_files has rules/)
    expect(readdirSync(join(path, '..'))).toEqual(['source.adf'])
  })

  it('whether a clone is trusted is judged on the copy itself, before anything is changed or left out', async () => {
    const { path, did } = makeSource()
    const sourceId = (() => { const ws = AdfWorkspace.open(path); try { return ws.getAgentConfig().id } finally { ws.close() } })()
    const asked: unknown[] = []
    const { result } = await cloneVia(path, ['adf_identity'], {
      isTrusted: (config, copy) => {
        const db = new BetterSqlite3(copy, { readonly: true })
        try {
          asked.push([config.id, copy === path, db.prepare("SELECT value FROM adf_meta WHERE key = 'adf_did'").pluck().get(), db.prepare("SELECT count(*) FROM adf_identity WHERE purpose LIKE 'crypto:signing:%'").pluck().get()])
        } finally { db.close() }
        return true
      }
    })
    expect(asked).toEqual([[sourceId, false, did, 2]])
    expect(result.trusted).toBe(true)
  })

  it('snapshots the source DID off the untouched copy (null without one)', () => {
    const src = makeSource()
    const copy = AdfWorkspace.open(src.path)
    open.push(copy)
    expect(snapshotCloneSource(copy)).toEqual({ did: src.did, didVerified: true })

    const dir = mkdtempSync(join(tmpdir(), 'adf-clone-fixup-nodid-'))
    dirs.push(dir)
    const noDid = AdfWorkspace.create(join(dir, 'source.adf'), { name: 'legacy' })
    open.push(noDid)
    expect(snapshotCloneSource(noDid)).toEqual({ did: null, didVerified: false })
  })

  it('verifies the source DID against its public key (sealed keys included)', () => {
    const sealed = makeSource({ sealed: true })
    const copy = AdfWorkspace.open(sealed.path)
    open.push(copy)
    // Envelope locked in this process: getSigningKeys is null, the public row is still plain
    expect(copy.getSigningKeys(null)).toBeNull()
    expect(snapshotCloneSource(copy)).toEqual({ did: sealed.did, didVerified: true })

    // Crafted adf_meta: a victim's well-formed DID over someone else's keys
    const victim = makeIdentity()
    const tampered = makeSource()
    const t = AdfWorkspace.open(tampered.path)
    t.getDatabase().setMeta('adf_did', victim.did, 'readonly')
    t.close()
    const tc = AdfWorkspace.open(tampered.path)
    open.push(tc)
    expect(snapshotCloneSource(tc)).toEqual({ did: victim.did, didVerified: false })

    // Malformed DID is ignored entirely
    const junk = makeSource()
    const j = AdfWorkspace.open(junk.path)
    j.getDatabase().setMeta('adf_did', 'did:key:not-a-key', 'readonly')
    j.close()
    const jc = AdfWorkspace.open(junk.path)
    open.push(jc)
    expect(snapshotCloneSource(jc)).toEqual({ did: null, didVerified: false })
  })

  describe('fresh identity (adf_identity deselected)', () => {
    it('is a child of the source, with a clean history and a signed clone cert', () => {
      const src = makeSource()
      const { ws, result } = cloneOf(src.path, ['adf_identity'])

      expect(result.identity).toBe('fresh')
      const newDid = ws.getDid()!
      expect(newDid).toBeTruthy()
      expect(newDid).not.toBe(src.did)

      // 1. parent = source DID (the inherited grandparent reference is gone)
      expect(ws.getMeta('adf_parent_did')).toBe(src.did)
      expect(ws.getMetaProtection('adf_parent_did')).toBe('readonly')

      // 2. history holds neither the source's live DID nor its rotated-away one
      expect(ws.getDidHistory()).not.toContain(src.did)
      expect(ws.getDidHistory()).not.toContain(src.oldDid)
      expect(ws.getDidHistory()).toEqual([])

      // 3. clone provenance, scoped to the source DID, signed by the local owner
      const certs = readAdfAttestations(ws)
      const clone = certs.filter((a) => a.role === 'clone')
      expect(clone).toHaveLength(1)
      expect(clone[0]).toMatchObject({ issuer: owner.did, subject: newDid, scope: src.did })
      expect(verifyAttestation(clone[0], { expectedSubject: newDid })).toBe(true)
      expect(result.cloneAttested).toBe(true)

      // 5. inherited foreign-subject certs (source owner's + peer's) are purged
      expect(certs.every((a) => a.subject === newDid)).toBe(true)
      expect(certs.some((a) => a.issuer === src.sourceOwner.did)).toBe(false)
      expect(certs.some((a) => a.role === 'colleague')).toBe(false)
      // The source owner's cert was already replaced by issueOwnerAttestation
      // (replaceable role); the purge catches the append-only peer cert.
      expect(result.purgedAttestations).toBe(1)

      // and the fresh owner/operator certs are for the new DID, with meta to match
      expect(certs.filter((a) => a.role === 'owner').map((a) => a.issuer)).toEqual([owner.did])
      expect(certs.filter((a) => a.role === 'operator').map((a) => a.issuer)).toEqual([runtime.did])
      expect(ws.getMeta('adf_owner_did')).toBe(owner.did)
      expect(ws.getMeta('adf_runtime_did')).toBe(runtime.did)
      expect(result.warnings).toEqual([])
    })

    it('never signs a clone cert scoped to an unverified source DID', () => {
      const victim = makeIdentity()
      const src = makeSource()
      const t = AdfWorkspace.open(src.path)
      t.getDatabase().setMeta('adf_did', victim.did, 'readonly')
      t.close()

      const { ws, result } = cloneOf(src.path, ['adf_identity'])
      expect(result.cloneAttested).toBe(false)
      expect(readAdfAttestations(ws).some((a) => a.role === 'clone')).toBe(false)
      expect(result.warnings).toEqual([expect.stringContaining('does not match its signing key')])
      // The unsigned index still points at the claimed parent
      expect(ws.getMeta('adf_parent_did')).toBe(victim.did)
    })

    it('warns instead of silently skipping the clone cert when the owner key is missing', () => {
      const src = makeSource()
      const clonePath = src.path.replace(/source\.adf$/, 'source_clone.adf')
      copyFileSync(src.path, clonePath)
      const ws = AdfWorkspace.open(clonePath)
      open.push(ws)
      const source = snapshotCloneSource(ws)
      const selectedTables = allTablesExcept(ws, ['adf_identity'])
      clear(ws, selectedTables)
      const result = applyCloneFixup(ws, {
        selectedTables,
        source,
        keys: { ...keys, ownerPrivateKey: null },
        provisionFreshIdentity: (w) => { w.generateIdentityKeys(null) }
      })
      expect(result.cloneAttested).toBe(false)
      expect(result.warnings).toEqual([expect.stringContaining('Owner key unavailable')])
    })

    it('throws when provisioning mints no new DID', () => {
      const src = makeSource()
      const clonePath = src.path.replace(/source\.adf$/, 'source_clone.adf')
      copyFileSync(src.path, clonePath)
      const ws = AdfWorkspace.open(clonePath)
      open.push(ws)
      const source = snapshotCloneSource(ws)
      const selectedTables = allTablesExcept(ws, ['adf_identity'])
      clear(ws, selectedTables)
      expect(() => applyCloneFixup(ws, { selectedTables, source, keys, provisionFreshIdentity: () => {} }))
        .toThrow(/did not mint a new DID/)
    })

    it('keeps the parent reference when adf_meta was also deselected', () => {
      const src = makeSource()
      const { ws } = cloneOf(src.path, ['adf_identity', 'adf_meta'])
      expect(ws.getMeta('adf_parent_did')).toBe(src.did)
      expect(ws.getMetaProtection('adf_parent_did')).toBe('readonly')
      expect(ws.getDidHistory()).toEqual([])
      expect(readAdfAttestations(ws).filter((a) => a.role === 'clone')[0]?.scope).toBe(src.did)
    })

    it('records no clone cert and no parent when the source had no DID', () => {
      const dir = mkdtempSync(join(tmpdir(), 'adf-clone-fixup-legacy-'))
      dirs.push(dir)
      const path = join(dir, 'source.adf')
      const legacy = AdfWorkspace.create(path, { name: 'legacy' })
      // The parent of the source must not remain as the parent of the copy.
      legacy.setMeta('adf_parent_did', makeIdentity().did, 'readonly')
      legacy.close()

      const { ws, result } = cloneOf(path, ['adf_identity'])
      expect(result.cloneAttested).toBe(false)
      expect(readAdfAttestations(ws).some((a) => a.role === 'clone')).toBe(false)
      expect(ws.getMeta('adf_parent_did')).toBe('')
      expect(ws.getDid()).toBeTruthy()
    })
  })

  describe('kept identity (adf_identity selected)', () => {
    it('reissues owner/operator certs when adf_attestations was deselected', () => {
      const src = makeSource()
      const { ws, result } = cloneOf(src.path, ['adf_attestations'])

      expect(result.identity).toBe('kept')
      expect(ws.getDid()).toBe(src.did)
      const certs = readAdfAttestations(ws)
      expect(certs.map((a) => a.role).sort()).toEqual(['operator', 'owner'])
      expect(certs.every((a) => a.subject === src.did && verifyAttestation(a, { expectedSubject: src.did }))).toBe(true)
      expect(certs.find((a) => a.role === 'owner')!.issuer).toBe(owner.did)
      expect(ws.getMeta('adf_parent_did')).toBe(src.did)
    })

    it('leaves kept attestations alone and still re-parents to the source', () => {
      const src = makeSource()
      const { ws, result } = cloneOf(src.path, [])
      expect(result.identity).toBe('kept')
      expect(result.cloneAttested).toBe(false)
      const certs = readAdfAttestations(ws)
      // Untouched: source owner's cert and the peer cert are still about this (same) DID
      expect(certs.find((a) => a.role === 'owner')!.issuer).toBe(src.sourceOwner.did)
      expect(certs.some((a) => a.role === 'colleague')).toBe(true)
      expect(ws.getDidHistory()).toEqual([src.oldDid])
      // The inherited grandparent reference is replaced — the copy is a child of the source
      expect(ws.getMeta('adf_parent_did')).toBe(src.did)
    })

    it('recomputes adf_did from the kept keys when adf_meta was deselected', () => {
      const src = makeSource()
      const { ws, result } = cloneOf(src.path, ['adf_meta', 'adf_attestations'])
      expect(ws.getDid()).toBe(src.did)
      expect(ws.getMeta('adf_owner_did')).toBe(owner.did)
      expect(ws.getMeta('adf_runtime_did')).toBe(runtime.did)
      expect(readAdfAttestations(ws).map((a) => a.role).sort()).toEqual(['operator', 'owner'])
      expect(ws.getMeta('adf_parent_did')).toBe(src.did)
      expect(result.warnings).toEqual([])
    })

    it('recomputes adf_did from envelope-sealed keys (D6: public key row is plain)', () => {
      const src = makeSource({ sealed: true })
      const { ws, result } = cloneOf(src.path, ['adf_meta', 'adf_attestations'])
      // The identity envelope is locked in this process — only the plain public row is readable
      expect(ws.getSigningKeys(null)).toBeNull()
      expect(ws.getDid()).toBe(src.did)
      expect(result.did).toBe(src.did)
      expect(result.warnings).toEqual([])
      const certs = readAdfAttestations(ws)
      expect(certs.map((a) => a.role).sort()).toEqual(['operator', 'owner'])
      expect(certs.every((a) => verifyAttestation(a, { expectedSubject: src.did }))).toBe(true)
    })

    it('leaves another owner\'s sealed identity unstamped and points at Claim', () => {
      const other = makeIdentity()
      const otherRuntime = makeIdentity()
      const src = makeSource({ sealedFor: makeRecipients(other.did, otherRuntime.did) })
      const stamped = AdfWorkspace.open(src.path)
      stamped.getDatabase().setMeta('adf_owner_did', other.did, 'readonly')
      stamped.getDatabase().setMeta('adf_runtime_did', otherRuntime.did, 'readonly')
      stamped.close()

      const { ws, result } = cloneOf(src.path, ['adf_attestations'])
      expect(ws.getEnvelopeState('identity')).toBe('foreign')
      expect(isIdentityEnvelopeOurs(ws, keys)).toBe(false)
      expect(result.identity).toBe('kept')
      // Source stamps untouched, no certs issued in our name
      expect(ws.getMeta('adf_owner_did')).toBe(other.did)
      expect(ws.getMeta('adf_runtime_did')).toBe(otherRuntime.did)
      expect(readAdfAttestations(ws)).toEqual([])
      expect(result.warnings).toEqual([expect.stringContaining('use Claim')])
      // Still a child of the source
      expect(ws.getMeta('adf_parent_did')).toBe(src.did)

      // Our own sealed file reads 'foreign' on a fresh open too — slot DIDs tell them apart
      const ours = makeSource({ sealed: true })
      const probe = AdfWorkspace.open(ours.path)
      open.push(probe)
      expect(probe.getEnvelopeState('identity')).toBe('foreign')
      expect(isIdentityEnvelopeOurs(probe, keys)).toBe(true)
      expect(isIdentityEnvelopeOurs(probe, { ...keys, runtimeDid: undefined })).toBe(true)
      expect(isIdentityEnvelopeOurs(probe, { ownerDid: other.did, ownerPrivateKey: null })).toBe(false)
    })

    it('overwrites the inherited owner stamps when it reissues certs', () => {
      const src = makeSource()
      const stamped = AdfWorkspace.open(src.path)
      stamped.getDatabase().setMeta('adf_owner_did', src.sourceOwner.did, 'readonly')
      stamped.getDatabase().setMeta('adf_runtime_did', 'did:key:zSourceRuntime', 'readonly')
      stamped.close()

      const { ws } = cloneOf(src.path, ['adf_attestations'])
      expect(ws.getMeta('adf_owner_did')).toBe(owner.did)
      expect(ws.getMeta('adf_runtime_did')).toBe(runtime.did)
      expect(readAdfAttestations(ws).find((a) => a.role === 'owner')!.issuer).toBe(owner.did)
    })

    it('warns when certs cannot be reissued for lack of an owner key', () => {
      const src = makeSource()
      const clonePath = src.path.replace(/source\.adf$/, 'source_clone.adf')
      copyFileSync(src.path, clonePath)
      const ws = AdfWorkspace.open(clonePath)
      open.push(ws)
      const source = snapshotCloneSource(ws)
      const selectedTables = allTablesExcept(ws, ['adf_attestations'])
      clear(ws, selectedTables)
      const result = applyCloneFixup(ws, { selectedTables, source, keys: { ...keys, ownerPrivateKey: null }, provisionFreshIdentity })
      expect(readAdfAttestations(ws)).toEqual([])
      expect(result.warnings).toEqual([expect.stringContaining('Owner key unavailable')])
    })
  })

  describe('cloneAdfFile (the FILE_CLONE handler body)', () => {
    function dirListing(sourcePath: string): string[] {
      return readdirSync(join(sourcePath, '..')).sort()
    }

    it('snapshots the source before clearing: adf_meta deselected still parents to the source DID', async () => {
      const src = makeSource()
      const { ws, result, created, listing } = await cloneVia(src.path, ['adf_meta', 'adf_attestations'])
      expect(result.filePath).toBe(join(src.path, '..', 'source_clone.adf'))
      expect(result.name).toBe('source_clone')
      expect(created).toEqual([result.filePath])
      expect(ws.getMeta('adf_parent_did')).toBe(src.did)
      expect(ws.getDid()).toBe(src.did)
      expect(ws.getAgentConfig().name).toBe('source_clone')
      // Nothing but the two agents remains — no .partial, no -wal/-shm
      expect(listing).toEqual(['source.adf', 'source_clone.adf'])
    })

    it('restamps the schema version when adf_meta was deselected, so later opens do not migrate (W5-H)', async () => {
      const src = makeSource()
      const { ws, result } = await cloneVia(src.path, ['adf_meta'])
      expect(ws.getMeta('adf_schema_version')).toBe(String(ADF_LATEST_SCHEMA_VERSION))
      ws.close()
      const log = vi.spyOn(console, 'log')
      try {
        AdfWorkspace.open(result.filePath).close()
        expect(log.mock.calls.some(([line]) => String(line).includes('before migration'))).toBe(false)
      } finally {
        log.mockRestore()
      }
    })

    it('gives every clone a new config.id — kept identity included (review gate keys on id)', async () => {
      const src = makeSource()
      const probe = AdfWorkspace.open(src.path)
      const srcId = probe.getAgentConfig().id
      probe.close()
      const fresh = await cloneVia(src.path, ['adf_identity'])
      expect(fresh.result.fixup.identity).toBe('fresh')
      expect(fresh.ws.getAgentConfig().id).not.toBe(srcId)
      expect(fresh.ws.getAgentConfig().id).toHaveLength(srcId.length)
      expect(fresh.result.config.id).toBe(fresh.ws.getAgentConfig().id)
      expect(fresh.ws.getMeta('adf_parent_did')).toBe(src.did)
      expect(readAdfAttestations(fresh.ws).find((a) => a.role === 'clone')?.scope).toBe(src.did)

      const kept = await cloneVia(src.path, [])
      expect(kept.result.filePath).toMatch(/source_clone_2\.adf$/)
      expect(kept.result.fixup.identity).toBe('kept')
      expect(kept.ws.getAgentConfig().id).not.toBe(srcId)
      expect(kept.ws.getAgentConfig().id).not.toBe(fresh.ws.getAgentConfig().id)
      expect(kept.ws.getAgentConfig().id).toHaveLength(srcId.length)
      expect(kept.result.config).toMatchObject({ id: kept.ws.getAgentConfig().id, name: 'source_clone_2' })
      expect(kept.ws.getDid()).toBe(src.did)
    })

    it('leaves nothing behind when a step throws', async () => {
      const src = makeSource()
      await expect(cloneVia(src.path, ['adf_identity'], {
        provisionFreshIdentity: () => { throw new Error('boom') }
      })).rejects.toThrow('boom')
      expect(dirListing(src.path)).toEqual(['source.adf'])
      expect(existsSync(join(src.path, '..', 'source_clone.adf'))).toBe(false)

      // A provisioner that mints nothing is a failure too (self-scoped clone)
      await expect(cloneVia(src.path, ['adf_identity'], { provisionFreshIdentity: () => {} }))
        .rejects.toThrow(/did not mint a new DID/)
      expect(dirListing(src.path)).toEqual(['source.adf'])

      // A migration backup written beside the partial goes with it
      const partial = join(src.path, '..', 'source_clone.adf.partial')
      await expect(cloneVia(src.path, ['adf_identity'], {
        provisionFreshIdentity: () => {
          writeFileSync(`${partial}.bak`, 'backup')
          throw new Error('boom')
        }
      })).rejects.toThrow('boom')
      expect(dirListing(src.path)).toEqual(['source.adf'])
    })

    it('replaces a stale partial from a crashed run instead of copying over it', async () => {
      const src = makeSource()
      const partial = join(src.path, '..', 'source_clone.adf.partial')
      writeFileSync(partial, 'garbage')
      writeFileSync(`${partial}-wal`, 'garbage')
      writeFileSync(`${partial}.bak`, 'garbage')
      const { ws, listing } = await cloneVia(src.path, [])
      expect(listing).toEqual(['source.adf', 'source_clone.adf'])
      expect(ws.getDid()).toBe(src.did)
    })

    it('holds no bytes of what was left out, whatever kind of table it was in', async () => {
      const MARK = 'leftoutterm'
      const large = `${MARK} `.repeat(5000)
      const vector = Buffer.from(new Float32Array([0.123, 4.567, 8.901, 2.345]).buffer)
      const src = makeSource()
      const source = AdfWorkspace.open(src.path)
      // adf_ tables, emptied by a DELETE without WHERE: small rows, and rows over many overflow pages.
      for (let i = 0; i < 500; i++) source.appendToLoop('user', [{ type: 'text', text: `${MARK} ${i}` }])
      source.appendToLoop('user', [{ type: 'text', text: large }])
      source.writeFile('notes.md', large)
      source.setIdentity('app:token', `${MARK} credential`)
      // Dropped tables: ordinary with an index, full-text, vector.
      source.executeSQL('CREATE TABLE local_facts (fact TEXT)')
      source.executeSQL('CREATE INDEX local_facts_fact ON local_facts (fact)')
      source.executeSQL('CREATE VIRTUAL TABLE local_search USING fts5(body)')
      source.executeSQL('CREATE VIRTUAL TABLE local_vectors USING vec0(embedding float[4], +note text)')
      for (const text of [MARK, large]) {
        source.executeSQL('INSERT INTO local_facts VALUES (?)', [text])
        source.executeSQL('INSERT INTO local_search VALUES (?)', [text])
        source.executeSQL('INSERT INTO local_vectors (embedding, note) VALUES (?, ?)', [vector, text])
      }
      source.setMeta('keepsake', 'KEPT-VALUE', 'none')
      source.close()
      const found = (path: string) => {
        const bytes = readFileSync(path)
        return { text: bytes.includes(MARK), vector: bytes.includes(vector) }
      }
      expect(found(src.path)).toEqual({ text: true, vector: true })

      // The -wal as the clone's last connection leaves it, before the close removes it.
      const wal: number[] = []
      const close = AdfWorkspace.prototype.close
      const spy = vi.spyOn(AdfWorkspace.prototype, 'close').mockImplementation(function (this: AdfWorkspace) {
        const path = this.getFilePath()
        if (path.endsWith('.partial')) wal.push(statSync(`${path}-wal`).size)
        close.call(this)
      })
      const { ws, result, listing } = await cloneVia(src.path, ['adf_loop', 'adf_files', 'adf_identity', 'local_facts', 'local_search', 'local_vectors'])
      spy.mockRestore()
      expect(wal.at(-1)).toBe(0)
      expect(listing).toEqual(['source.adf', 'source_clone.adf'])
      expect(ws.querySQL("SELECT name FROM sqlite_master WHERE name LIKE 'local_%'")).toEqual([])
      expect(ws.querySQL('PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }])
      expect(ws.getMeta('keepsake')).toBe('KEPT-VALUE')
      open.pop()!.close()
      expect(found(result.filePath)).toEqual({ text: false, vector: false })
    })

    it('keeps a completed clone when the created-notifier throws', async () => {
      const src = makeSource()
      const { ws, result, listing } = await cloneVia(src.path, [], {
        onCreated: () => { throw new Error('watcher down') }
      })
      expect(listing).toEqual(['source.adf', 'source_clone.adf'])
      expect(ws.getMeta('adf_parent_did')).toBe(src.did)
      expect(result.fixup.warnings).toEqual([expect.stringContaining('watcher down')])
    })

    it('recomputes the DID of a sealed-key kept-identity clone through the real path', async () => {
      const src = makeSource({ sealed: true })
      const { ws, result } = await cloneVia(src.path, ['adf_meta', 'adf_attestations'])
      expect(ws.getDid()).toBe(src.did)
      expect(result.fixup.warnings).toEqual([])
      expect(readAdfAttestations(ws).map((a) => a.role).sort()).toEqual(['operator', 'owner'])
    })

    it('empties or drops exactly the deselected tables, vector tables included, and keeps rowids', async () => {
      const src = makeSource()
      const seed = AdfWorkspace.open(src.path)
      seed.executeSQL('CREATE TABLE local_facts (fact TEXT)')
      seed.executeSQL('CREATE VIRTUAL TABLE local_vec USING vec0(embedding float[2])')
      seed.executeSQL('CREATE VIRTUAL TABLE local_kept USING vec0(embedding float[2])')
      for (const i of [1, 2, 3]) {
        seed.executeSQL('INSERT INTO local_facts (rowid, fact) VALUES (?, ?)', [i, `fact ${i}`])
        for (const table of ['local_vec', 'local_kept']) seed.executeSQL(`INSERT INTO ${table} (rowid, embedding) VALUES (?, ?)`, [BigInt(i), `[${i}, 0]`])
      }
      // A gap in the rowids: a copy that renumbers them points the index at the wrong rows.
      seed.executeSQL('DELETE FROM local_facts WHERE rowid = 1')
      seed.close()

      let files: unknown
      const { ws, listing } = await cloneVia(src.path, ['local_vec', 'adf_files', 'adf_logs'], {
        onCreated: (path) => {
          // As it lands: the first open of an agent writes its skill catalog.
          const db = new BetterSqlite3(path)
          try { files = db.prepare('SELECT COUNT(*) FROM adf_files').pluck().get() } finally { db.close() }
        }
      })
      expect(files).toBe(0)
      expect(listing).toEqual(['source.adf', 'source_clone.adf'])
      const tables = (ws.querySQL("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'local_%'") as Array<{ name: string }>).map((t) => t.name)
      expect(tables.filter((t) => t.startsWith('local_vec'))).toEqual([])
      expect(ws.querySQL('SELECT rowid, fact FROM local_facts ORDER BY rowid')).toEqual([{ rowid: 2, fact: 'fact 2' }, { rowid: 3, fact: 'fact 3' }])
      expect(ws.querySQL("SELECT rowid FROM local_kept WHERE embedding MATCH '[3, 0]' ORDER BY distance LIMIT 1")).toEqual([{ rowid: 3 }])
      expect(ws.querySQL('PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }])
    })
  })

  describe('cloneAdfFile: off the calling thread', () => {
    const ROWS = 400
    afterEach(() => { onWorker.fn = null })

    /** A source of a few thousand pages, so the copy takes many steps; `pair` and `other` always change together. */
    function makeLargeSource(): string {
      const { path } = makeSource()
      const ws = AdfWorkspace.open(path)
      ws.executeSQL('CREATE TABLE local_pair (n INTEGER)')
      ws.executeSQL('CREATE TABLE local_blob (data BLOB)')
      ws.executeSQL('CREATE TABLE local_other (n INTEGER)')
      ws.transaction(() => { for (let i = 0; i < ROWS; i++) ws.executeSQL('INSERT INTO local_blob VALUES (?)', [Buffer.alloc(100_000, i % 251)]) })
      ws.close()
      return path
    }
    const writePair = (ws: AdfWorkspace, n: number): void => ws.transaction(() => {
      ws.executeSQL('INSERT INTO local_pair VALUES (?)', [n])
      ws.executeSQL('INSERT INTO local_other VALUES (?)', [n])
    })
    const count = (ws: AdfWorkspace, table: string): number => (ws.querySQL(`SELECT COUNT(*) AS n FROM ${table}`) as Array<{ n: number }>)[0].n
    const folder = (path: string): string[] => readdirSync(join(path, '..')).sort()
    const tablesOf = (path: string, deselected: string[] = []): string[] => {
      const ws = AdfWorkspace.open(path)
      try { return allTablesExcept(ws, deselected) } finally { ws.close() }
    }
    const deps = { keys, provisionFreshIdentity, network: () => undefined, isTrusted: () => false }

    it('copies one consistent moment of a source that is written all the while, its WAL included', async () => {
      const path = makeLargeSource()
      const tables = tablesOf(path)
      const live = AdfWorkspace.open(path)
      open.push(live)
      writePair(live, 0)
      let n = 0
      const writer = setInterval(() => writePair(live, ++n), 1)
      const result = await cloneAdfFile(path, tables, deps).finally(() => clearInterval(writer))
      expect(n).toBeGreaterThan(5)
      expect(count(live, 'local_pair')).toBe(n + 1)

      const clone = AdfWorkspace.open(result.filePath)
      open.push(clone)
      const copied = count(clone, 'local_pair')
      expect(copied).toBeGreaterThanOrEqual(1)
      expect(copied).toBeLessThan(n + 1)
      expect(count(clone, 'local_other')).toBe(copied)
      expect(count(clone, 'local_blob')).toBe(ROWS)
      expect(clone.querySQL('PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }])
    }, 30_000)

    it('a source saved or closed during the copy does not wait for it, and keeps no sidecars', async () => {
      const path = makeLargeSource()
      const tables = tablesOf(path)
      for (const act of ['checkpoint', 'close'] as const) {
        const live = AdfWorkspace.open(path)
        writePair(live, 1)
        let took = Infinity
        onWorker.fn = (_worker, { source, state }) => {
          if (!source) return
          onWorker.fn = null
          const during = setInterval(() => {
            if (Atomics.load(state as Int32Array, 3) !== 1) return
            clearInterval(during)
            const started = performance.now()
            live[act]()
            took = performance.now() - started
            if (act === 'close') expect(folder(path)).not.toContain('source.adf-wal')
          }, 1)
        }
        const result = await cloneAdfFile(path, tables, deps)
        // A checkpoint that waits for readers waits up to busy_timeout, 5 s.
        expect(took, act).toBeLessThan(2000)
        live.close()
        expect(folder(path).filter((name) => /-(wal|shm|journal)$|partial/.test(name)), act).toEqual([])
        const clone = AdfWorkspace.open(result.filePath)
        expect(count(clone, 'local_blob')).toBe(ROWS)
        clone.close()
      }
    }, 30_000)

    it('clones of one source at once take different names and share nothing', async () => {
      const { path } = makeSource()
      const tables = tablesOf(path)
      const results = await Promise.all([1, 2, 3].map(() => cloneAdfFile(path, tables, deps)))
      expect(results.map((r) => r.name)).toEqual(['source_clone', 'source_clone_2', 'source_clone_3'])
      expect(new Set(results.map((r) => r.config.id)).size).toBe(3)
      expect(folder(path)).toEqual(['source.adf', 'source_clone.adf', 'source_clone_2.adf', 'source_clone_3.adf'])
      for (const { filePath, name } of results) {
        const ws = AdfWorkspace.open(filePath)
        open.push(ws)
        expect(ws.getAgentConfig().name).toBe(name)
      }
    })

    it('hands the workers SQL and paths, never a key', async () => {
      const { path } = makeSource()
      const handed: unknown[] = []
      onWorker.fn = (_worker, data) => { handed.push(data) }
      const { ws } = await cloneVia(path, ['adf_identity', 'adf_loop'])
      expect(handed).toHaveLength(3)
      const source = AdfWorkspace.open(path)
      open.push(source)
      const secrets = [keys.ownerPrivateKey, keys.runtimePrivateKey, ...[source, ws].map((w) => w.getDatabase().getIdentityRaw('crypto:signing:private_key')!.value)]
      const text = JSON.stringify(handed, (_key, value) => value?.type === 'Buffer' ? Buffer.from(value.data).toString('base64') : value)
      for (const secret of secrets) for (const form of [secret.toString('utf-8'), secret.toString('base64'), secret.toString('hex')]) expect(text).not.toContain(form)
    })

    it.each([1, 2, 3])('a worker that dies (number %i) fails the clone, leaves nothing and gives the name back', async (nth) => {
      const { path } = makeSource()
      let started = 0
      onWorker.fn = (worker) => { if (++started === nth) void worker.terminate() }
      await expect(cloneVia(path, ['adf_loop'])).rejects.toThrow('its worker stopped')
      expect(folder(path)).toEqual(['source.adf'])
      onWorker.fn = null
      expect((await cloneVia(path, ['adf_loop'])).result.name).toBe('source_clone')
    })

    it('reports what SQLite says when a table cannot be cleared, and leaves nothing', async () => {
      const { path } = makeSource()
      const db = AdfDatabase.open(path)
      db.executeSQL('CREATE TABLE local_parent (id INTEGER PRIMARY KEY)')
      db.executeSQL('CREATE TABLE local_child (parent INTEGER REFERENCES local_parent(id))')
      db.executeSQL('INSERT INTO local_parent VALUES (1)')
      db.executeSQL('INSERT INTO local_child VALUES (1)')
      db.close()
      await expect(cloneVia(path, ['local_parent'])).rejects.toMatchObject({ message: 'FOREIGN KEY constraint failed', code: 'SQLITE_CONSTRAINT_FOREIGNKEY' })
      expect(folder(path)).toEqual(['source.adf'])
    })

    it('holds nothing of what was left out, in any byte of the file', async () => {
      const { path } = makeSource()
      const long = (marker: string): string => `${marker} `.repeat(1200)
      const db = AdfDatabase.open(path)
      db.setIdentity('provider:p1:apiKey', long('MARK-OLDER-KEY'))
      db.setIdentity('provider:p1:apiKey', 'MARK-KEY')
      db.appendLoopEntry('main', 'user', [{ type: 'text', text: long('MARK-CHAT') }])
      db.executeSQL('CREATE TABLE local_out (fact TEXT)')
      db.executeSQL('INSERT INTO local_out VALUES (?)', [long('MARK-TABLE')])
      db.executeSQL('CREATE VIRTUAL TABLE local_out_fts USING fts5(fact)')
      db.executeSQL('INSERT INTO local_out_fts VALUES (?)', [long('MARK-SEARCH')])
      db.executeSQL('CREATE VIRTUAL TABLE local_out_vec USING vec0(embedding float[2], +note TEXT)')
      db.executeSQL("INSERT INTO local_out_vec (rowid, embedding, note) VALUES (?, '[1, 2]', ?)", [1n, long('MARK-VECTOR')])
      db.executeSQL('CREATE TABLE local_in (fact TEXT)')
      db.executeSQL('INSERT INTO local_in VALUES (?)', ['MARK-KEPT'])
      // Last, so nothing written later reuses the pages it frees.
      db.appendLoopEntry('main', 'user', [{ type: 'text', text: long('MARK-CLEARED-CHAT') }])
      db.executeSQL("DELETE FROM adf_loop WHERE content_json LIKE '%MARK-CLEARED%'")
      db.close()
      const marks = ['OLDER-KEY', 'KEY', 'CLEARED-CHAT', 'CHAT', 'TABLE', 'SEARCH', 'VECTOR', 'KEPT']
      const found = (file: string): string[] => { const bytes = readFileSync(file); return marks.filter((mark) => bytes.includes(`MARK-${mark}`)) }
      expect(found(path)).toEqual(marks)
      const tables = tablesOf(path, ['adf_identity', 'adf_loop', 'local_out', 'local_out_fts', 'local_out_vec'])
      const { filePath } = await cloneAdfFile(path, tables, deps)
      expect(found(filePath)).toEqual(['KEPT'])
      expect(folder(path)).toEqual(['source.adf', 'source_clone.adf'])
    })

    it('says so when the source is closed and moved meanwhile, and leaves nothing', async () => {
      const { path } = makeSource()
      const tables = tablesOf(path)
      const live = AdfWorkspace.open(path)
      onWorker.fn = () => {
        onWorker.fn = null
        live.close()
        renameSync(path, join(path, '..', 'moved.adf'))
      }
      await expect(cloneAdfFile(path, tables, deps)).rejects.toThrow("the agent's file was moved or deleted in the meantime")
      expect(folder(path)).toEqual(['moved.adf'])
    })

    it('leaves out tables that refer to each other', async () => {
      const { path } = makeSource()
      const ws = AdfWorkspace.open(path)
      ws.executeSQL('CREATE TABLE local_parent (id INTEGER PRIMARY KEY)')
      ws.executeSQL('CREATE TABLE local_child (parent INTEGER REFERENCES local_parent(id))')
      ws.executeSQL('INSERT INTO local_parent VALUES (1)')
      ws.executeSQL('INSERT INTO local_child VALUES (1)')
      ws.close()
      const { filePath } = await cloneAdfFile(path, tablesOf(path, ['local_parent', 'local_child']), deps)
      expect(tablesOf(filePath).filter((name) => name.startsWith('local_'))).toEqual([])
    })

    it.each(['copy', 'remove', 'write'])('a disk that is full (%s) is said in plain words, and nothing is left behind', async (step) => {
      const { path } = makeSource()
      const tables = tablesOf(path, ['adf_loop'])
      const before = readFileSync(path)
      vi.stubEnv('FULL_DISK_AT', step)
      try {
        await expect(cloneAdfFile(path, tables, deps)).rejects.toMatchObject({ message: 'There is not enough free disk space to make the copy', code: 'SQLITE_FULL' })
      } finally { vi.unstubAllEnvs() }
      expect(folder(path)).toEqual(['source.adf'])
      expect(readFileSync(path).equals(before)).toBe(true)
    })

    it('a password-protected source: a clone with its identity opens with the password, one without gets its own', async () => {
      const { path, did } = makeSource()
      const ws = AdfWorkspace.open(path)
      ws.setPassword('correct horse')
      ws.close()
      const [all, without] = [tablesOf(path), tablesOf(path, ['adf_identity'])]
      const before = readFileSync(path)
      const kept = AdfWorkspace.open((await cloneAdfFile(path, all, deps)).filePath)
      const fresh = AdfWorkspace.open((await cloneAdfFile(path, without, deps)).filePath)
      open.push(kept, fresh)
      expect(kept.isPasswordProtected()).toBe(true)
      expect(() => kept.unlockWithPassword('wrong')).toThrow()
      expect(kept.getSigningKeys(kept.unlockWithPassword('correct horse'))).not.toBeNull()
      expect(kept.getDid()).toBe(did)
      expect(fresh.isPasswordProtected()).toBe(false)
      expect(fresh.getSigningKeys(null)).not.toBeNull()
      expect(fresh.getDid()).not.toBe(did)
      expect(readFileSync(path).equals(before)).toBe(true)
    })

    it('never replaces a file that takes the name meanwhile', async () => {
      const { path } = makeSource()
      const mine = join(path, '..', 'source_clone.adf')
      onWorker.fn = () => writeFileSync(mine, 'mine')
      await expect(cloneVia(path, [])).rejects.toThrow('A file named "source_clone.adf" already exists.')
      expect(readFileSync(mine, 'utf-8')).toBe('mine')
      expect(folder(path)).toEqual(['source.adf', 'source_clone.adf'])
    })

    it('a damaged source is reported as an open reports it, and leaves nothing', async () => {
      const { path } = makeSource()
      writeFileSync(path, 'not a database '.repeat(1000))
      await expect(cloneAdfFile(path, [], deps)).rejects.toThrow('ADF file is corrupt and could not be repaired')
      expect(folder(path)).toEqual(['source.adf'])
    })

    it('a process that exits meanwhile stops the copy and removes it', async () => {
      const path = makeLargeSource()
      const tables = tablesOf(path)
      const listening = process.listeners('exit')
      onWorker.fn = (_worker, data) => {
        onWorker.fn = null
        const state = data.state as Int32Array
        setImmediate(() => {
          // Slot 3 is 1 while the worker reads the source.
          for (let ms = 0; ms < 20_000 && Atomics.load(state, 3) !== 1; ms++) Atomics.wait(state, 3, Atomics.load(state, 3), 1)
          const added = process.listeners('exit').filter((fn) => !listening.includes(fn))
          expect(added).toHaveLength(1)
          added[0].call(process, 0)
          expect(folder(path).filter((name) => name.includes('clone'))).toEqual([])
        })
      }
      await expect(cloneAdfFile(path, tables, deps)).rejects.toThrow('The copy was stopped')
      expect(process.listeners('exit')).toEqual(listening)
    }, 30_000)

    it('migrates an older source without a backup beside the clone, and leaves the source as it is', async () => {
      const { path } = makeSource()
      const tables = tablesOf(path)
      const old = new BetterSqlite3(path)
      old.prepare("UPDATE adf_meta SET value = '31' WHERE key = 'adf_schema_version'").run()
      old.close()
      const log = vi.spyOn(console, 'log')
      try {
        const result = await cloneAdfFile(path, tables, deps)
        expect(log.mock.calls.some(([line]) => String(line).includes('Backup'))).toBe(false)
        const read = (file: string) => {
          const db = new BetterSqlite3(file)
          try { return db.prepare("SELECT value FROM adf_meta WHERE key = 'adf_schema_version'").pluck().get() } finally { db.close() }
        }
        expect([read(path), read(result.filePath)]).toEqual(['31', String(ADF_LATEST_SCHEMA_VERSION)])
        expect(folder(path)).toEqual(['source.adf', 'source_clone.adf'])
      } finally { log.mockRestore() }
    })
  })
})
