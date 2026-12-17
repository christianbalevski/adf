import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type { AlfAttestation } from '../../../src/shared/types/adf-v02.types'
import {
  ROTATION_SUCCESSOR_CLAIM,
  createAttestation,
  createRotationAttestation,
  issueOwnerAttestation,
  readAdfAttestations,
  verifyRotationAttestation,
  verifyRotationChain,
} from '../../../src/main/services/attestation.service'
import { canonicalJsonStringify } from '../../../src/main/services/alf-pipeline'
import { extractRawPublicKey, generateEd25519KeyPair, publicKeyToDid, signEd25519 } from '../../../src/main/crypto/identity-crypto'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'

function makeIdentity() {
  const kp = generateEd25519KeyPair()
  return { ...kp, did: publicKeyToDid(extractRawPublicKey(kp.publicKey)) }
}

const ISSUED = '2026-01-01T00:00:00.000Z'

describe('rotation attestations', () => {
  it('links the old DID to the new one, signed by both keys', () => {
    const a = makeIdentity()
    const b = makeIdentity()
    const cert = createRotationAttestation(a.privateKey, b.privateKey, ISSUED)
    expect(cert).toMatchObject({ v: 2, issuer: a.did, subject: b.did, role: 'rotation', issued_at: ISSUED })
    expect(typeof cert.claims?.[ROTATION_SUCCESSOR_CLAIM]).toBe('string')
    expect(verifyRotationAttestation(cert)).toBe(true)
  })

  it('refuses to link a key to itself', () => {
    const a = makeIdentity()
    expect(() => createRotationAttestation(a.privateKey, a.privateKey)).toThrow(/same identity/)
  })

  it('fails when any signed field is changed', () => {
    const a = makeIdentity()
    const b = makeIdentity()
    const c = makeIdentity()
    const cert = createRotationAttestation(a.privateKey, b.privateKey, ISSUED)
    expect(verifyRotationAttestation({ ...cert, subject: c.did })).toBe(false)
    expect(verifyRotationAttestation({ ...cert, issued_at: '2026-01-02T00:00:00.000Z' })).toBe(false)
    expect(verifyRotationAttestation({ ...cert, role: 'clone' })).toBe(false)
  })

  it('fails without the successor key: the old key alone cannot name a successor', () => {
    const a = makeIdentity()
    const victim = makeIdentity()
    // The old key signs the whole cert, but the successor signature is
    // missing, made by the wrong key, or over a different link.
    const bare = createAttestation({ issuer: a.did, subject: victim.did, role: 'rotation', issued_at: ISSUED }, a.privateKey)
    expect(verifyRotationAttestation(bare)).toBe(false)

    const linkBytes = (predecessor: string, successor: string) =>
      Buffer.from(canonicalJsonStringify({ context: 'adf/did-rotation', predecessor, successor, issued_at: ISSUED }))
    const wrongKey = createAttestation({
      issuer: a.did, subject: victim.did, role: 'rotation', issued_at: ISSUED,
      claims: { [ROTATION_SUCCESSOR_CLAIM]: `ed25519:${signEd25519(linkBytes(a.did, victim.did), a.privateKey)}` },
    }, a.privateKey)
    expect(verifyRotationAttestation(wrongKey)).toBe(false)

    // A successor signature lifted from another link (victim continuing someone else).
    const other = makeIdentity()
    const lifted = createRotationAttestation(other.privateKey, victim.privateKey, ISSUED).claims![ROTATION_SUCCESSOR_CLAIM]
    const replayed = createAttestation({
      issuer: a.did, subject: victim.did, role: 'rotation', issued_at: ISSUED,
      claims: { [ROTATION_SUCCESSOR_CLAIM]: lifted },
    }, a.privateKey)
    expect(verifyRotationAttestation(replayed)).toBe(false)
  })

  it('fails without the old key: the new key alone cannot claim a past', () => {
    const a = makeIdentity()
    const b = makeIdentity()
    const genuine = createRotationAttestation(a.privateKey, b.privateKey, ISSUED)
    // Re-signed by b: the issuer (a) did not sign it.
    const forged = createAttestation({
      issuer: genuine.issuer, subject: genuine.subject, role: 'rotation', issued_at: genuine.issued_at, claims: genuine.claims,
    }, b.privateKey)
    expect(verifyRotationAttestation(forged)).toBe(false)
    // A v1 cert (no `v`) never counts as a rotation link.
    const v1: AlfAttestation = { ...genuine }
    delete v1.v
    expect(verifyRotationAttestation(v1)).toBe(false)
  })
})

describe('verifyRotationChain', () => {
  const a = makeIdentity()
  const b = makeIdentity()
  const c = makeIdentity()
  const ab = createRotationAttestation(a.privateKey, b.privateKey, ISSUED)
  const bc = createRotationAttestation(b.privateKey, c.privateKey, ISSUED)

  it('walks back to the oldest DID, in any stored order', () => {
    expect(verifyRotationChain(c.did, [bc, ab])).toEqual([a.did, b.did, c.did])
    expect(verifyRotationChain(c.did, [ab, bc])).toEqual([a.did, b.did, c.did])
    expect(verifyRotationChain(b.did, [ab, bc])).toEqual([a.did, b.did])
  })

  it('is the DID alone when nothing links to it', () => {
    expect(verifyRotationChain(a.did, [ab, bc])).toEqual([a.did])
    expect(verifyRotationChain(c.did, [])).toEqual([c.did])
    expect(verifyRotationChain(c.did, [ab])).toEqual([c.did])
  })

  it('breaks at a bad link: nothing before it counts', () => {
    const tampered = { ...ab, issued_at: '2026-02-01T00:00:00.000Z' }
    expect(verifyRotationChain(c.did, [tampered, bc])).toEqual([b.did, c.did])
    const unsigned = { ...ab, claims: {} }
    expect(verifyRotationChain(c.did, [unsigned, bc])).toEqual([b.did, c.did])
  })

  it('ignores other roles and certs about other DIDs', () => {
    const owner = makeIdentity()
    const ownerCert = createAttestation({ issuer: owner.did, subject: c.did, role: 'owner', issued_at: ISSUED }, owner.privateKey)
    const cloneCert = createAttestation({ issuer: owner.did, subject: c.did, role: 'clone', issued_at: ISSUED, scope: a.did }, owner.privateKey)
    expect(verifyRotationChain(c.did, [ownerCert, cloneCert, bc])).toEqual([b.did, c.did])
  })

  it('stops where two predecessors claim the same DID', () => {
    const x = makeIdentity()
    const xb = createRotationAttestation(x.privateKey, b.privateKey, ISSUED)
    expect(verifyRotationChain(c.did, [ab, xb, bc])).toEqual([b.did, c.did])
  })

  it('stops on a cycle', () => {
    const ba = createRotationAttestation(b.privateKey, a.privateKey, ISSUED)
    expect(verifyRotationChain(b.did, [ab, ba])).toEqual([a.did, b.did])
  })
})

describe('generateIdentityKeys records the signed link', () => {
  let rootDir: string
  beforeEach(() => { rootDir = mkdtempSync(join(tmpdir(), 'adf-rotation-chain-')) })
  afterEach(() => { rmSync(rootDir, { recursive: true, force: true }) })

  it('signs each rotation, so the chain matches the DID history', () => {
    const ws = AdfWorkspace.create(join(rootDir, 'rotate.adf'), { name: 'rotate' })
    try {
      ws.generateIdentityKeys(null)
      expect(readAdfAttestations(ws).filter((a) => a.role === 'rotation')).toEqual([])
      ws.generateIdentityKeys(null)
      const current = ws.generateIdentityKeys(null).did
      expect(verifyRotationChain(current, readAdfAttestations(ws))).toEqual([...ws.getDidHistory(), current])

      // Re-attestation replaces owner/operator certs only; the links stay.
      const owner = makeIdentity()
      issueOwnerAttestation(ws, { ownerDid: owner.did, ownerPrivateKey: owner.privateKey })
      expect(verifyRotationChain(current, readAdfAttestations(ws))).toEqual([...ws.getDidHistory(), current])
    } finally {
      ws.close()
    }
  })

  it('rotates without a link when the old key row is corrupt', () => {
    const ws = AdfWorkspace.create(join(rootDir, 'corrupt.adf'), { name: 'corrupt' })
    try {
      const first = ws.generateIdentityKeys(null).did
      ws.getDatabase().setIdentityRaw('crypto:signing:private_key', Buffer.from('not a key'), 'plain', null, null)
      const fresh = ws.generateIdentityKeys(null).did
      expect(ws.getDid()).toBe(fresh)
      expect(ws.getDidHistory()).toEqual([first])
      expect(readAdfAttestations(ws).filter((a) => a.role === 'rotation')).toEqual([])
    } finally {
      ws.close()
    }
  })

  it('links nothing across a wipe: the old key is gone', () => {
    const ws = AdfWorkspace.create(join(rootDir, 'wipe.adf'), { name: 'wipe' })
    try {
      const first = ws.generateIdentityKeys(null).did
      ws.wipeAllIdentity()
      const fresh = ws.generateIdentityKeys(null).did
      expect(ws.getDidHistory()).toEqual([first])
      expect(readAdfAttestations(ws).filter((a) => a.role === 'rotation')).toEqual([])
      expect(verifyRotationChain(fresh, readAdfAttestations(ws))).toEqual([fresh])
    } finally {
      ws.close()
    }
  })
})
