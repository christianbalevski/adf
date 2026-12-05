/**
 * Composite ML-DSA, RFC 10073 `id-MLDSA65-Ed25519-SHA512` (OID
 * 1.3.6.1.5.5.7.6.48), ADF 0.3 algorithm id `mldsa65-ed25519` (spec §2,
 * annex A3).
 *
 *   M' = Prefix ‖ Label ‖ uint8(len(ctx)) ‖ ctx ‖ SHA-512(M)
 *   signature = ML-DSA-65.Sign(M', context = Label) ‖ Ed25519.Sign(M')
 *
 * The ML-DSA part is pure ML-DSA-65 with Label as its FIPS 204 context; the
 * Ed25519 part is ordinary Ed25519 (not Ed25519ph or Ed25519ctx). A signature
 * is valid only if both parts verify.
 *
 * Keys and signatures are raw, in RFC 10073 §5 order, with no ASN.1:
 *   public key 1984 B = ML-DSA-65 public (1952) ‖ Ed25519 public (32)
 *   secret key   64 B = ML-DSA-65 seed ξ (32)  ‖ Ed25519 seed (32)
 *   signature  3373 B = ML-DSA-65 signature (3309) ‖ Ed25519 signature (64)
 *
 * Both primitives come from node:crypto (OpenSSL in Node, BoringSSL in
 * Electron). ML-DSA-65 signing is hedged, so signatures are not unique.
 */

import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'crypto'

export const MLDSA65_PUBLIC_KEY_LENGTH = 1952
export const MLDSA65_SIGNATURE_LENGTH = 3309
export const ED25519_PUBLIC_KEY_LENGTH = 32
export const ED25519_SIGNATURE_LENGTH = 64
const SEED_LENGTH = 32

export const COMPOSITE_PUBLIC_KEY_LENGTH = MLDSA65_PUBLIC_KEY_LENGTH + ED25519_PUBLIC_KEY_LENGTH
export const COMPOSITE_SIGNATURE_LENGTH = MLDSA65_SIGNATURE_LENGTH + ED25519_SIGNATURE_LENGTH
export const COMPOSITE_SECRET_KEY_LENGTH = SEED_LENGTH + SEED_LENGTH
export const COMPOSITE_MAX_CTX_LENGTH = 255

/** RFC 10073 Prefix, ASCII "CompositeAlgorithmSignatures2025" (32 bytes). */
const PREFIX = Buffer.from('CompositeAlgorithmSignatures2025', 'ascii')
/** RFC 10073 Label for id-MLDSA65-Ed25519-SHA512 (30 bytes). */
const LABEL = Buffer.from('COMPSIG-MLDSA65-Ed25519-SHA512', 'ascii')

// DER wrappers for node:crypto key import. ML-DSA-65 OID 2.16.840.1.101.3.4.3.18;
// its PKCS8 private key is the 32-byte seed form ([0] IMPLICIT OCTET STRING).
const MLDSA65_PKCS8_SEED_HEADER = Buffer.from('3034020100300b060960864801650304031204228020', 'hex')
const MLDSA65_SPKI_HEADER = Buffer.from('308207b2300b0609608648016503040312038207a100', 'hex')
const ED25519_PKCS8_HEADER = Buffer.from('302e020100300506032b657004220420', 'hex')
const ED25519_SPKI_HEADER = Buffer.from('302a300506032b6570032100', 'hex')

function requireBytes(value: Uint8Array, length: number, what: string): Buffer {
  if (!(value instanceof Uint8Array) || value.length !== length) {
    throw new Error(`Expected a ${length}-byte ${what}, got ${value instanceof Uint8Array ? value.length : typeof value}`)
  }
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
}

function requireCtx(ctx: Uint8Array): Buffer {
  if (!(ctx instanceof Uint8Array) || ctx.length > COMPOSITE_MAX_CTX_LENGTH) {
    throw new Error(`Composite signature ctx must be a Uint8Array of at most ${COMPOSITE_MAX_CTX_LENGTH} bytes`)
  }
  return Buffer.from(ctx.buffer, ctx.byteOffset, ctx.byteLength)
}

/** M' = Prefix ‖ Label ‖ uint8(len(ctx)) ‖ ctx ‖ SHA-512(M). */
export function compositeMessageRepresentative(message: Uint8Array, ctx: Uint8Array): Buffer {
  const c = requireCtx(ctx)
  return Buffer.concat([PREFIX, LABEL, Buffer.from([c.length]), c, createHash('sha512').update(message).digest()])
}

function rawFromSpki(key: KeyObject, header: Buffer, length: number): Buffer {
  const der = key.export({ type: 'spki', format: 'der' })
  if (der.length !== header.length + length || !der.subarray(0, header.length).equals(header)) {
    throw new Error('Unexpected SPKI encoding from node:crypto')
  }
  return Buffer.from(der.subarray(header.length))
}

function privateKeys(secretKey: Uint8Array): { mldsa: KeyObject; ed25519: KeyObject } {
  const sk = requireBytes(secretKey, COMPOSITE_SECRET_KEY_LENGTH, 'composite secret key')
  return {
    mldsa: createPrivateKey({ key: Buffer.concat([MLDSA65_PKCS8_SEED_HEADER, sk.subarray(0, SEED_LENGTH)]), format: 'der', type: 'pkcs8' }),
    ed25519: createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_HEADER, sk.subarray(SEED_LENGTH)]), format: 'der', type: 'pkcs8' })
  }
}

/** The 1984-byte public key of a 64-byte secret key (ξ ‖ Ed25519 seed). */
export function compositePublicKey(secretKey: Uint8Array): Buffer {
  const { mldsa, ed25519 } = privateKeys(secretKey)
  return Buffer.concat([
    rawFromSpki(createPublicKey(mldsa), MLDSA65_SPKI_HEADER, MLDSA65_PUBLIC_KEY_LENGTH),
    rawFromSpki(createPublicKey(ed25519), ED25519_SPKI_HEADER, ED25519_PUBLIC_KEY_LENGTH)
  ])
}

/** Key pair from an ML-DSA-65 seed ξ and an Ed25519 seed, 32 bytes each. */
export function compositeKeyPairFromSeeds(mldsaSeed: Uint8Array, ed25519Seed: Uint8Array): { publicKey: Buffer; secretKey: Buffer } {
  const secretKey = Buffer.concat([
    requireBytes(mldsaSeed, SEED_LENGTH, 'ML-DSA-65 seed'),
    requireBytes(ed25519Seed, SEED_LENGTH, 'Ed25519 seed')
  ])
  return { publicKey: compositePublicKey(secretKey), secretKey }
}

/** Sign `message` under `ctx` (≤ 255 bytes; empty by default). Returns 3373 bytes. */
export function compositeSign(secretKey: Uint8Array, message: Uint8Array, ctx: Uint8Array = Buffer.alloc(0)): Buffer {
  const mPrime = compositeMessageRepresentative(message, ctx)
  const { mldsa, ed25519 } = privateKeys(secretKey)
  const sig = Buffer.concat([sign(null, mPrime, { key: mldsa, context: LABEL }), sign(null, mPrime, ed25519)])
  if (sig.length !== COMPOSITE_SIGNATURE_LENGTH) throw new Error('Unexpected composite signature length')
  return sig
}

/**
 * True only if both the ML-DSA-65 and the Ed25519 parts verify. False for a
 * public key or signature of the wrong length or a key node:crypto refuses.
 * Throws for caller errors: a ctx that is not a Uint8Array or is over 255
 * bytes, or a message node:crypto cannot hash.
 */
export function compositeVerify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array, ctx: Uint8Array = Buffer.alloc(0)): boolean {
  const mPrime = compositeMessageRepresentative(message, ctx)
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== COMPOSITE_PUBLIC_KEY_LENGTH) return false
  if (!(signature instanceof Uint8Array) || signature.length !== COMPOSITE_SIGNATURE_LENGTH) return false
  const pk = Buffer.from(publicKey.buffer, publicKey.byteOffset, publicKey.byteLength)
  const sig = Buffer.from(signature.buffer, signature.byteOffset, signature.byteLength)
  let mldsaOk = false
  let edOk = false
  try {
    const mldsa = createPublicKey({ key: Buffer.concat([MLDSA65_SPKI_HEADER, pk.subarray(0, MLDSA65_PUBLIC_KEY_LENGTH)]), format: 'der', type: 'spki' })
    mldsaOk = verify(null, mPrime, { key: mldsa, context: LABEL }, sig.subarray(0, MLDSA65_SIGNATURE_LENGTH))
  } catch {
    mldsaOk = false
  }
  try {
    const ed25519 = createPublicKey({ key: Buffer.concat([ED25519_SPKI_HEADER, pk.subarray(MLDSA65_PUBLIC_KEY_LENGTH)]), format: 'der', type: 'spki' })
    edOk = verify(null, mPrime, ed25519, sig.subarray(MLDSA65_SIGNATURE_LENGTH))
  } catch {
    edOk = false
  }
  return mldsaOk && edOk
}
