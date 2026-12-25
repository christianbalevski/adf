/**
 * Lineage of a shared copy: proof, signed by the agent it was made from, of
 * where the copy came from.
 *
 * A copy carries no identity, and a cert needs a subject. So each copy gets a
 * DID of its own, whose private key is dropped as soon as it is minted, and
 * the source agent signs a `clone` cert about that DID. Claiming the copy
 * replaces the DID and signs a second `clone` cert over it (claimWorkspace),
 * which joins the claimed agent to the source:
 *
 *   claimed agent --(receiver's owner)--> copy --(source agent)--> source agent
 *
 * The cert names the source agent only, never its owner or runtime.
 */

import { createPrivateKey, createPublicKey } from 'crypto'
import type Database from 'better-sqlite3'
import type { AlfAttestation } from '../../shared/types/adf-v02.types'
import { envelopeFromAlgo, openKeySlot, openWithDek, type EnvelopeSlot } from '../crypto/envelope-crypto'
import { extractRawPublicKey, generateEd25519KeyPair, publicKeyToDid } from '../crypto/identity-crypto'
import { createAttestation } from '../services/attestation.service'

/** This install's envelope keys (OwnerIdentityService). The owner key is costly to derive: read last. */
export interface ShareLineageKeys {
  getRuntimeEncPrivateKey(): Buffer | null
  getOwnerEncPrivateKey(): Buffer | null
}

/** What a copy records about its source: its own DID, its parent's, and the parent's signature. */
export interface ShareLineage {
  copyDid: string
  sourceDid: string
  attestation: AlfAttestation
}

/** Signs a copy's lineage from the source's rows, before they are removed. Null when they cannot sign. */
export type SignShareLineage = (db: Database.Database) => ShareLineage | null

export function shareLineageSigner(keys: ShareLineageKeys | null | undefined): SignShareLineage {
  return (db) => {
    const source = readSigningIdentity(db, keys ?? null)
    // A file from before the attestations table has nowhere to keep the proof.
    if (!source || !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'adf_attestations'").get()) return null
    const copyDid = publicKeyToDid(extractRawPublicKey(generateEd25519KeyPair().publicKey))
    return {
      copyDid,
      sourceDid: source.did,
      attestation: createAttestation(
        { issuer: source.did, subject: copyDid, role: 'clone', issued_at: new Date().toISOString(), scope: source.did },
        source.privateKey,
      ),
    }
  }
}

/** The file's DID and private key, or null when the key is missing, locked or not the DID's. */
export function readSigningIdentity(db: Database.Database, keys: ShareLineageKeys | null): { did: string; privateKey: Buffer } | null {
  try {
    const row = db.prepare("SELECT value, encryption_algo FROM adf_identity WHERE purpose = 'crypto:signing:private_key'")
      .get() as { value: Buffer; encryption_algo: string } | undefined
    const did = (db.prepare("SELECT value FROM adf_meta WHERE key = 'adf_did'").get() as { value: string } | undefined)?.value
    if (!row || !did) return null
    let privateKey: Buffer | null = null
    if (row.encryption_algo === 'plain') privateKey = row.value
    else if (envelopeFromAlgo(row.encryption_algo) === 'identity') {
      const dek = openIdentityDek(db, keys)
      privateKey = dek && openWithDek(row.value, dek)
    }
    if (!privateKey) return null
    // adf_did is an unsigned row: never sign as a DID this key does not prove.
    const publicKey = createPublicKey(createPrivateKey({ key: privateKey, format: 'der', type: 'pkcs8' })).export({ format: 'der', type: 'spki' })
    return publicKeyToDid(extractRawPublicKey(publicKey)) === did ? { did, privateKey } : null
  } catch {
    return null
  }
}

/** The key slots of the file's identity envelope, none without one. */
export function identitySlots(db: Database.Database): EnvelopeSlot[] {
  const row = db.prepare("SELECT value FROM adf_identity WHERE purpose = 'crypto:envelope:identity'").get() as { value: Buffer | string } | undefined
  if (!row) return []
  return (JSON.parse(row.value.toString('utf-8')) as { slots?: EnvelopeSlot[] }).slots ?? []
}

/** The key of the file's identity envelope, when one of `keys` opens it. */
export function openIdentityDek(db: Database.Database, keys: ShareLineageKeys | null): Buffer | null {
  if (!keys) return null
  const slots = identitySlots(db)
  for (const [type, read] of [['runtime', () => keys.getRuntimeEncPrivateKey()], ['owner', () => keys.getOwnerEncPrivateKey()]] as const) {
    const candidates = slots.filter((slot) => slot.type === type)
    const key = candidates.length > 0 ? read() : null
    if (!key) continue
    for (const slot of candidates) {
      const dek = slot.type === 'password' ? null : openKeySlot(slot, 'identity', key)
      if (dek) return dek
    }
  }
  return null
}
