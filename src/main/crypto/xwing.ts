/**
 * X-Wing KEM, draft-connolly-cfrg-xwing-kem-11 (ADF 0.3 algorithm id `xwing-d11`).
 *
 * ML-KEM-768 and X25519 come from node:crypto (OpenSSL >= 3.5 in Node 24,
 * BoringSSL in Electron). SHA3-256 and SHAKE256 come from @noble/hashes,
 * because BoringSSL has no SHA-3. There is one code path; no JS fallback.
 *
 * The decapsulation key is the 32-byte seed `sk`. It is expanded on every use
 * (draft-11 §5.2: expandDecapsulationKey), so the expanded ML-KEM key is never
 * stored or transmitted.
 *
 * Node exposes no derandomized ML-KEM encapsulation, so EncapsulateDerand is
 * not provided; the draft vectors are checked through key generation and
 * decapsulation, and encapsulation is cross-checked against a second
 * implementation in the tests.
 */

import * as nodeCrypto from 'crypto'
import { sha3_256, shake256 } from '@noble/hashes/sha3.js'

export const XWING_SECRET_KEY_LENGTH = 32
export const XWING_PUBLIC_KEY_LENGTH = 1216
export const XWING_CIPHERTEXT_LENGTH = 1120
export const XWING_SHARED_SECRET_LENGTH = 32

const MLKEM_PUBLIC_KEY_LENGTH = 1184
const MLKEM_CIPHERTEXT_LENGTH = 1088
const X25519_LENGTH = 32

/** XWingLabel, ASCII "\.//^\" (draft-11 §5.3). */
const XWING_LABEL = Buffer.from('5c2e2f2f5e5c', 'hex')

// DER wrappers for raw keys. ML-KEM-768 OID 2.16.840.1.101.3.4.4.2; the
// private key uses the PKCS8 seed form [0] OCTET STRING(64) = d || z.
const MLKEM768_SPKI_HEADER = Buffer.from('308204b2300b0609608648016503040402038204a100', 'hex')
const MLKEM768_PKCS8_SEED_HEADER = Buffer.from('3054020100300b06096086480165030404020442' + '8040', 'hex')
const X25519_PKCS8_HEADER = Buffer.from('302e020100300506032b656e04220420', 'hex')
const X25519_SPKI_HEADER = Buffer.from('302a300506032b656e032100', 'hex')

export interface XWingKeyPair {
  /** 32-byte decapsulation key (the seed). */
  secretKey: Buffer
  /** 1216-byte encapsulation key: ML-KEM-768 public (1184) || X25519 public (32). */
  publicKey: Buffer
}

interface ExpandedKey {
  kemPrivate: nodeCrypto.KeyObject
  x25519Private: nodeCrypto.KeyObject
  publicKey: Buffer
}

/** True when node:crypto offers ML-KEM-768 (Node >= 24.7; not Node 22). */
export function xwingSupported(): boolean {
  if (typeof nodeCrypto.encapsulate !== 'function' || typeof nodeCrypto.decapsulate !== 'function') return false
  try {
    nodeCrypto.generateKeyPairSync('ml-kem-768')
    return true
  } catch {
    return false
  }
}

function requireLength(value: Uint8Array, length: number, what: string): Buffer {
  if (!(value instanceof Uint8Array) || value.length !== length) {
    throw new Error(`X-Wing: expected ${length}-byte ${what}, got ${value instanceof Uint8Array ? value.length : typeof value}`)
  }
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
}

function requireNativeKem(): void {
  if (typeof nodeCrypto.encapsulate !== 'function' || typeof nodeCrypto.decapsulate !== 'function') {
    throw new Error(`X-Wing: this runtime has no native ML-KEM (Node ${process.versions.node}); Node >= 24.7 is required`)
  }
}

function spkiRaw(key: nodeCrypto.KeyObject, length: number): Buffer {
  const pub = key.type === 'public' ? key : nodeCrypto.createPublicKey(key)
  const der = pub.export({ format: 'der', type: 'spki' })
  return Buffer.from(der.subarray(der.length - length))
}

function x25519Public(raw: Buffer): nodeCrypto.KeyObject {
  return nodeCrypto.createPublicKey({ key: Buffer.concat([X25519_SPKI_HEADER, raw]), format: 'der', type: 'spki' })
}

/** draft-11 §5.2 expandDecapsulationKey. */
function expandDecapsulationKey(sk: Buffer): ExpandedKey {
  requireNativeKem()
  const expanded = Buffer.from(shake256(sk, { dkLen: 96 }))
  const kemPrivate = nodeCrypto.createPrivateKey({
    key: Buffer.concat([MLKEM768_PKCS8_SEED_HEADER, expanded.subarray(0, 64)]),
    format: 'der',
    type: 'pkcs8'
  })
  const x25519Private = nodeCrypto.createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_HEADER, expanded.subarray(64, 96)]),
    format: 'der',
    type: 'pkcs8'
  })
  expanded.fill(0)
  const publicKey = Buffer.concat([spkiRaw(kemPrivate, MLKEM_PUBLIC_KEY_LENGTH), spkiRaw(x25519Private, X25519_LENGTH)])
  return { kemPrivate, x25519Private, publicKey }
}

/** draft-11 §5.3 Combiner. */
function combiner(ssM: Buffer, ssX: Buffer, ctX: Buffer, pkX: Buffer): Buffer {
  return Buffer.from(sha3_256(Buffer.concat([ssM, ssX, ctX, pkX, XWING_LABEL])))
}

/** GenerateKeyPairDerand(sk): deterministic key pair from a 32-byte seed. */
export function xwingKeyPairFromSeed(seed: Uint8Array): XWingKeyPair {
  const sk = Buffer.from(requireLength(seed, XWING_SECRET_KEY_LENGTH, 'seed'))
  return { secretKey: sk, publicKey: expandDecapsulationKey(sk).publicKey }
}

/** GenerateKeyPair(): GenerateKeyPairDerand(random(32)). */
export function xwingGenerateKeyPair(): XWingKeyPair {
  return xwingKeyPairFromSeed(nodeCrypto.randomBytes(XWING_SECRET_KEY_LENGTH))
}

/**
 * Encapsulate(pk) (draft-11 §5.4). Throws on a wrong-length key or an ML-KEM
 * key that fails the FIPS 203 §7.2 check (node:crypto refuses to import it).
 */
export function xwingEncapsulate(publicKey: Uint8Array): { sharedSecret: Buffer; ciphertext: Buffer } {
  const pk = requireLength(publicKey, XWING_PUBLIC_KEY_LENGTH, 'public key')
  requireNativeKem()
  const pkM = pk.subarray(0, MLKEM_PUBLIC_KEY_LENGTH)
  const pkX = pk.subarray(MLKEM_PUBLIC_KEY_LENGTH)
  const kemPublic = nodeCrypto.createPublicKey({ key: Buffer.concat([MLKEM768_SPKI_HEADER, pkM]), format: 'der', type: 'spki' })
  const ephemeral = nodeCrypto.generateKeyPairSync('x25519')
  const ctX = spkiRaw(ephemeral.publicKey, X25519_LENGTH)
  const ssX = nodeCrypto.diffieHellman({ privateKey: ephemeral.privateKey, publicKey: x25519Public(Buffer.from(pkX)) })
  const { sharedKey: ssM, ciphertext: ctM } = nodeCrypto.encapsulate(kemPublic)
  if (ctM.length !== MLKEM_CIPHERTEXT_LENGTH || ssM.length !== XWING_SHARED_SECRET_LENGTH) {
    throw new Error('X-Wing: unexpected ML-KEM-768 output size')
  }
  return { sharedSecret: combiner(ssM, ssX, ctX, Buffer.from(pkX)), ciphertext: Buffer.concat([ctM, ctX]) }
}

/**
 * Decapsulate(ct, sk) (draft-11 §5.5). Throws on wrong-length input. Also
 * throws when the X25519 part is a low-order point: both native backends
 * refuse an all-zero X25519 result, where the draft would return a value.
 */
export function xwingDecapsulate(ciphertext: Uint8Array, secretKey: Uint8Array): Buffer {
  const ct = requireLength(ciphertext, XWING_CIPHERTEXT_LENGTH, 'ciphertext')
  const sk = requireLength(secretKey, XWING_SECRET_KEY_LENGTH, 'secret key')
  const { kemPrivate, x25519Private, publicKey } = expandDecapsulationKey(sk)
  const ctM = ct.subarray(0, MLKEM_CIPHERTEXT_LENGTH)
  const ctX = Buffer.from(ct.subarray(MLKEM_CIPHERTEXT_LENGTH))
  const ssM = nodeCrypto.decapsulate(kemPrivate, ctM)
  const ssX = nodeCrypto.diffieHellman({ privateKey: x25519Private, publicKey: x25519Public(ctX) })
  return combiner(ssM, ssX, ctX, publicKey.subarray(MLKEM_PUBLIC_KEY_LENGTH))
}
