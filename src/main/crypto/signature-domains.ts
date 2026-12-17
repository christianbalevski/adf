/**
 * ADF 0.3 signature domains (spec §3, annex A3). Every composite signature is
 * made over M = JCS(signing projection) with the domain's ctx, so a signature
 * made for one purpose never verifies for another.
 *
 * The caller builds the signing projection (each schema's explicit allow-list
 * or field removal, annex A4-A7); these helpers only canonicalize and sign.
 * As a guard they refuse a projection that still carries the top-level
 * signature fields the domain names, and they never delete anything.
 *
 * `rotation` is in the table because the spec reserves it, but it is not a
 * composite domain: a rotation event would be signed by the committed SLH-DSA
 * next key, and 0.3 rejects every rotation (spec §4.3, annex A3).
 */

import { compositeSign, compositeVerify } from './composite-sig'
import { jcs } from './jcs'

/** Spec §3: domain → ctx (ASCII). */
export const SIGNATURE_DOMAINS = Object.freeze({
  card: 'adf/0.3/card',
  message: 'adf/0.3/message',
  attestation: 'adf/0.3/attestation',
  delegation: 'adf/0.3/delegation',
  'ws-client': 'adf/0.3/ws-client',
  'ws-server': 'adf/0.3/ws-server',
  successor: 'adf/0.3/successor',
  rotation: 'adf/0.3/rotation'
} as const)

/** Domains signed with the composite signature (all but the reserved rotation). */
export type SignatureDomain = Exclude<keyof typeof SIGNATURE_DOMAINS, 'rotation'>

/** Top-level signature fields each domain's projection removes (spec §3). */
const SIGNATURE_FIELDS: Readonly<Record<SignatureDomain, readonly string[]>> = {
  card: ['signature'],
  message: ['sig'],
  attestation: ['sig'],
  delegation: ['sig'],
  'ws-client': [],
  'ws-server': [],
  successor: ['sig_old', 'sig_new']
}

function domainCtx(domain: SignatureDomain): Buffer {
  if (domain === ('rotation' as string)) throw new Error('The rotation domain is reserved; 0.3 does not sign or verify rotations')
  if (!Object.prototype.hasOwnProperty.call(SIGNATURE_FIELDS, domain)) throw new Error(`Unknown signature domain: ${String(domain)}`)
  return Buffer.from(SIGNATURE_DOMAINS[domain], 'ascii')
}

/** JCS bytes of a projection, refusing one that still carries a signature field. */
function projectionBytes(domain: SignatureDomain, projection: Record<string, unknown>): Buffer {
  if (typeof projection !== 'object' || projection === null || Array.isArray(projection)) {
    throw new Error(`A ${domain} signing projection must be a JSON object`)
  }
  for (const field of SIGNATURE_FIELDS[domain]) {
    if (Object.prototype.hasOwnProperty.call(projection, field)) {
      throw new Error(`A ${domain} signing projection must not contain "${field}"`)
    }
  }
  return jcs(projection)
}

/** Composite signature (3373 bytes) over JCS(projection) in `domain`. */
export function signDomain(domain: SignatureDomain, projection: Record<string, unknown>, secretKey: Uint8Array): Buffer {
  const ctx = domainCtx(domain)
  return compositeSign(secretKey, projectionBytes(domain, projection), ctx)
}

/**
 * True only if `signature` is a valid composite signature over
 * JCS(projection) in `domain` under `publicKey` (1984 bytes). Throws for an
 * unknown or reserved domain or a projection that cannot be signed.
 */
export function verifyDomain(domain: SignatureDomain, projection: Record<string, unknown>, publicKey: Uint8Array, signature: Uint8Array): boolean {
  const ctx = domainCtx(domain)
  return compositeVerify(publicKey, projectionBytes(domain, projection), signature, ctx)
}

/**
 * The bytes the old did:key Ed25519 key signs for a successor record (spec
 * §3, annex A3): ASCII "adf/0.3/successor" ‖ 0x00 ‖ JCS(projection), where
 * the projection is the record without sig_old and sig_new. Plain Ed25519
 * has no ctx; this is not an RFC 10073 operation.
 */
export function successorLegacySigningInput(projection: Record<string, unknown>): Buffer {
  return Buffer.concat([domainCtx('successor'), Buffer.from([0x00]), projectionBytes('successor', projection)])
}
