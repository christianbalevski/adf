import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { AdfDatabase } from '../../src/main/adf/adf-database'
import { AdfWorkspace } from '../../src/main/adf/adf-workspace'
import { shareLineageSigner, type ShareLineageKeys } from '../../src/main/adf/share-lineage'
import { readAdfAttestations, verifyAttestation } from '../../src/main/services/attestation.service'
import { OwnerIdentityService } from '../../src/main/services/owner-identity.service'

/** Lineage of a shared copy (share-lineage.ts), from the sender's agent to the receiver's claimed one. */

const PARENT = 'did:key:zGrandparent'
let dir: string
let source: string
let copy: string
let sender: OwnerIdentityService

/** A separate install, with its own owner and runtime. */
function install(): OwnerIdentityService {
  const values = new Map<string, unknown>()
  const secrets = new Map<string, string>()
  const service = new OwnerIdentityService({
    get: (key) => values.get(key),
    set: (key, value) => { values.set(key, value) },
    getSecret: (key) => secrets.get(key) ?? null,
    setSecret: (key, value) => { secrets.set(key, value) },
    secretStatus: (key) => (secrets.has(key) ? 'ok' : 'absent'),
    isSafeStorageAvailable: () => true,
  })
  service.ensureIdentity()
  return service
}

function edit<T>(path: string, fn: (ws: AdfWorkspace) => T): T {
  const ws = AdfWorkspace.open(path)
  try { return fn(ws) } finally { ws.close() }
}
const lineageOf = (path: string) => edit(path, (ws) => ({ did: ws.getDid(), parent: ws.getMeta('adf_parent_did'), certs: readAdfAttestations(ws) }))
const share = (keys?: ShareLineageKeys | null) =>
  AdfDatabase.snapshotForSend(source, copy, 'agent', keys === undefined ? undefined : shareLineageSigner(keys))

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'adf-share-lineage-'))
  source = join(dir, 'agent-1.adf')
  copy = join(dir, 'copy.adf')
  sender = install()
  const ws = AdfWorkspace.create(source, { name: 'agent-1' })
  sender.ensureWorkspaceIdentity(ws)
  ws.setMeta('adf_parent_did', PARENT, 'readonly')
  ws.close()
})
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))

describe('lineage of a shared copy', () => {
  it('is signed by the source agent, about a DID only the copy has, and names no owner or runtime', async () => {
    const did = lineageOf(source).did!
    expect(await share(sender)).toEqual({ lineage: true })
    const { did: copyDid, parent, certs } = lineageOf(copy)
    expect(copyDid).toMatch(/^did:key:z/)
    expect(copyDid).not.toBe(did)
    expect(parent).toBe(did)
    expect(certs).toMatchObject([{ issuer: did, subject: copyDid, role: 'clone', scope: did }])
    expect(verifyAttestation(certs[0], { expectedSubject: copyDid! })).toBe(true)
    edit(copy, (ws) => {
      expect(ws.getIdentityRow('crypto:signing:private_key')).toBeNull()
      expect(ws.getMeta('adf_did_history')).toBeNull()
    })
    const bytes = readFileSync(copy)
    for (const secret of [sender.getOwnerDid(), sender.getRuntimeDid(), PARENT]) expect(bytes.includes(secret)).toBe(false)

    rmSync(copy)
    await share(sender)
    expect(lineageOf(copy).did).not.toBe(copyDid)
  })

  it('links the agent the receiver claims to the source', async () => {
    const did = lineageOf(source).did!
    await share(sender)
    const copyDid = lineageOf(copy).did!
    const receiver = install()
    expect(receiver.getOwnerDid()).not.toBe(sender.getOwnerDid())
    const claimed = edit(copy, (ws) => {
      receiver.claimWorkspace(ws)
      expect(ws.getSigningKeys(null)).not.toBeNull()
      expect(ws.getDidHistory()).toEqual([copyDid])
      return ws.getDid()!
    })
    const { parent, certs } = lineageOf(copy)
    expect(parent).toBe(did)
    const clone = (subject: string) => certs.find((c) => c.role === 'clone' && c.subject === subject && verifyAttestation(c))!
    expect(clone(claimed)).toMatchObject({ issuer: receiver.getOwnerDid(), scope: copyDid })
    expect(clone(copyDid)).toMatchObject({ issuer: did, scope: did })
  })

  it('opens the key with the owner key when the runtime key cannot', async () => {
    const owner = { getRuntimeEncPrivateKey: () => null, getOwnerEncPrivateKey: () => sender.getOwnerEncPrivateKey() }
    expect(await share(owner)).toEqual({ lineage: true })
  })

  it('off, or with a key it cannot open: no DID, parent or attestation', async () => {
    const other = install()
    for (const keys of [undefined, null, other]) {
      expect(await share(keys)).toEqual({ lineage: false })
      expect(lineageOf(copy)).toEqual({ did: null, parent: null, certs: [] })
      rmSync(copy)
    }
  })

  it('never signs as a DID the key does not prove', async () => {
    const forged = lineageOf(source).did!.slice(0, -4) + 'aaaa'
    edit(source, (ws) => ws.setMeta('adf_did', forged, 'readonly'))
    expect(await share(sender)).toEqual({ lineage: false })
    expect(lineageOf(copy)).toEqual({ did: null, parent: null, certs: [] })
  })
})
