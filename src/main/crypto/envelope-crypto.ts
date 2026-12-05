/**
 * Envelope Encryption Primitives (ADF_IDENTITY_SPEC D5–D8)
 *
 * A random 32-byte DEK encrypts secret rows; the DEK is wrapped once per
 * keyslot. Any slot opens the envelope. Slot types:
 *
 *  - Key slots (`owner` / `runtime`): X25519 ECDH with an ephemeral sender key
 *    → HKDF-SHA256 → AES-256-GCM over the DEK. Wrapping needs only the
 *    recipient's *public* key, so encrypting-to-owner never touches the seed.
 *  - Password slots: scrypt (N=2^17, r=8, p=1) → AES-256-GCM over the DEK.
 *    Deliberately not the legacy PBKDF2/100k path (spec §8.3 amendment).
 *
 * The v1 code uses Node built-in `crypto` only (X25519 via diffieHellman).
 * The v2 section at the end (ADF 0.3) wraps to X-Wing keys via ./xwing.
 * This module is pure key-wrapping; envelope *storage* (adf_identity rows,
 * slot policies per envelope) is layered on top in phase 3.
 */

import {
  randomBytes,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  diffieHellman,
  hkdfSync,
  scryptSync,
  createHash,
  createCipheriv,
  createDecipheriv
} from 'crypto'
import { encrypt, decrypt, base58btcDecode, base58btcEncode } from './identity-crypto'
import {
  XWING_CIPHERTEXT_LENGTH,
  XWING_PUBLIC_KEY_LENGTH,
  XWING_SECRET_KEY_LENGTH,
  xwingDecapsulate,
  xwingEncapsulate,
  xwingKeyPairFromSeed
} from './xwing'

export const DEK_LENGTH = 32

/** Domain separation for the HKDF step; the envelope name is appended. */
export const ENVELOPE_HKDF_INFO_PREFIX = 'adf-envelope-v1:'

export type EnvelopeName = 'identity' | 'credentials'

export interface ScryptParams {
  N: number
  r: number
  p: number
}

/** N=2^17: ~134 MB, interactive-unlock grade. */
export const DEFAULT_SCRYPT_PARAMS: ScryptParams = { N: 131072, r: 8, p: 1 }
const SCRYPT_MAXMEM = 512 * 1024 * 1024
const PASSWORD_SALT_LENGTH = 32

/** DEK wrapped to an X25519 public key. All buffers base64. */
export interface KeySlotRecord {
  type: 'owner' | 'runtime'
  /** DID of the identity this slot belongs to — slot selection label, not used cryptographically */
  recipient_did: string
  /** Ephemeral sender X25519 public key, raw 32 bytes */
  ephemeral_pub: string
  iv: string
  /** ciphertext || 16-byte GCM auth tag */
  wrapped_dek: string
}

/** DEK wrapped to a password via scrypt. All buffers base64. */
export interface PasswordSlotRecord {
  type: 'password'
  kdf: 'scrypt'
  kdf_params: ScryptParams
  salt: string
  iv: string
  wrapped_dek: string
}

export type EnvelopeSlot = KeySlotRecord | PasswordSlotRecord

// ===========================================================================
// X25519 key handling
// ===========================================================================
// DER headers mirror the Ed25519 ones in identity-crypto.ts / mnemonic-identity.ts;
// X25519's OID is 1.3.101.110 (2b 65 6e) vs Ed25519's 1.3.101.112 (2b 65 70).

const X25519_PKCS8_HEADER = Buffer.from('302e020100300506032b656e04220420', 'hex')
const X25519_SPKI_HEADER = Buffer.from('302a300506032b656e032100', 'hex')

/** Generate an X25519 key pair (pkcs8/spki DER, matching the Ed25519 helpers). */
export function generateX25519KeyPair(): { privateKey: Buffer; publicKey: Buffer } {
  const { privateKey, publicKey } = generateKeyPairSync('x25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
    publicKeyEncoding: { type: 'spki', format: 'der' }
  })
  return { privateKey: Buffer.from(privateKey), publicKey: Buffer.from(publicKey) }
}

/** Wrap a raw 32-byte X25519 scalar in PKCS8 DER (clamping happens inside the DH op). */
export function rawX25519PrivateToPkcs8(seed32: Buffer): Buffer {
  if (seed32.length !== 32) throw new Error(`Expected 32-byte X25519 private key, got ${seed32.length}`)
  return Buffer.concat([X25519_PKCS8_HEADER, seed32])
}

/** Reconstruct SPKI DER from a raw 32-byte X25519 public key. */
export function rawX25519PublicToSpki(raw32: Buffer): Buffer {
  if (raw32.length !== 32) throw new Error(`Expected 32-byte X25519 public key, got ${raw32.length}`)
  return Buffer.concat([X25519_SPKI_HEADER, raw32])
}

/** Extract the raw 32-byte public key from X25519 SPKI DER. */
export function extractRawX25519PublicKey(spkiDer: Buffer): Buffer {
  return spkiDer.subarray(spkiDer.length - 32)
}

function deriveWrapKey(sharedSecret: Buffer, ephemeralPubRaw: Buffer, envelope: EnvelopeName): Buffer {
  return Buffer.from(
    hkdfSync('sha256', sharedSecret, ephemeralPubRaw, ENVELOPE_HKDF_INFO_PREFIX + envelope, 32)
  )
}

// ===========================================================================
// Slot creation / opening
// ===========================================================================

export function generateDek(): Buffer {
  return randomBytes(DEK_LENGTH)
}

/**
 * Wrap a DEK to a recipient's X25519 public key (raw 32 bytes).
 * Only the public key is needed — the owner slot is written without the seed.
 */
export function createKeySlot(
  dek: Buffer,
  envelope: EnvelopeName,
  type: 'owner' | 'runtime',
  recipientDid: string,
  recipientPublicRaw: Buffer
): KeySlotRecord {
  const ephemeral = generateX25519KeyPair()
  const ephemeralPubRaw = extractRawX25519PublicKey(ephemeral.publicKey)
  const sharedSecret = diffieHellman({
    privateKey: createPrivateKey({ key: ephemeral.privateKey, format: 'der', type: 'pkcs8' }),
    publicKey: createPublicKey({ key: rawX25519PublicToSpki(recipientPublicRaw), format: 'der', type: 'spki' })
  })
  const wrapKey = deriveWrapKey(sharedSecret, ephemeralPubRaw, envelope)
  const { ciphertext, iv } = encrypt(dek, wrapKey)
  return {
    type,
    recipient_did: recipientDid,
    ephemeral_pub: ephemeralPubRaw.toString('base64'),
    iv: iv.toString('base64'),
    wrapped_dek: ciphertext.toString('base64')
  }
}

/**
 * Unwrap a key slot with the recipient's X25519 private key (PKCS8 DER).
 * Returns null on any failure (wrong key, tampered slot, malformed record).
 */
export function openKeySlot(
  slot: KeySlotRecord,
  envelope: EnvelopeName,
  recipientPrivatePkcs8: Buffer
): Buffer | null {
  try {
    const ephemeralPubRaw = Buffer.from(slot.ephemeral_pub, 'base64')
    const sharedSecret = diffieHellman({
      privateKey: createPrivateKey({ key: recipientPrivatePkcs8, format: 'der', type: 'pkcs8' }),
      publicKey: createPublicKey({ key: rawX25519PublicToSpki(ephemeralPubRaw), format: 'der', type: 'spki' })
    })
    const wrapKey = deriveWrapKey(sharedSecret, ephemeralPubRaw, envelope)
    const dek = decrypt(Buffer.from(slot.wrapped_dek, 'base64'), wrapKey, Buffer.from(slot.iv, 'base64'))
    return dek.length === DEK_LENGTH ? dek : null
  } catch {
    return null
  }
}

/** Wrap a DEK to a password via scrypt (D8 — never the legacy PBKDF2 path). */
export function createPasswordSlot(
  dek: Buffer,
  password: string,
  params: ScryptParams = DEFAULT_SCRYPT_PARAMS
): PasswordSlotRecord {
  const salt = randomBytes(PASSWORD_SALT_LENGTH)
  const wrapKey = scryptSync(password, salt, DEK_LENGTH, { ...params, maxmem: SCRYPT_MAXMEM })
  const { ciphertext, iv } = encrypt(dek, wrapKey)
  return {
    type: 'password',
    kdf: 'scrypt',
    kdf_params: { ...params },
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    wrapped_dek: ciphertext.toString('base64')
  }
}

/** Unwrap a password slot. Returns null on wrong password or malformed record. */
export function openPasswordSlot(slot: PasswordSlotRecord, password: string): Buffer | null {
  try {
    if (slot.kdf !== 'scrypt') return null
    const wrapKey = scryptSync(password, Buffer.from(slot.salt, 'base64'), DEK_LENGTH, {
      ...slot.kdf_params,
      maxmem: SCRYPT_MAXMEM
    })
    const dek = decrypt(Buffer.from(slot.wrapped_dek, 'base64'), wrapKey, Buffer.from(slot.iv, 'base64'))
    return dek.length === DEK_LENGTH ? dek : null
  } catch {
    return null
  }
}

// ===========================================================================
// Row sealing + purpose classification (D6/D9)
// ===========================================================================

const IV_LENGTH = 12

/** Encrypt a secret row value under an envelope DEK. Layout: iv || ciphertext || tag. */
export function sealWithDek(plaintext: Buffer, dek: Buffer): Buffer {
  const { ciphertext, iv } = encrypt(plaintext, dek)
  return Buffer.concat([iv, ciphertext])
}

/** Decrypt an `env:*` row value. Returns null on tamper/wrong DEK. */
export function openWithDek(sealed: Buffer, dek: Buffer): Buffer | null {
  try {
    return decrypt(sealed.subarray(IV_LENGTH), dek, sealed.subarray(0, IV_LENGTH))
  } catch {
    return null
  }
}

/**
 * Which envelope covers an adf_identity purpose (D6).
 * `null` = stays plain: public keys, KDF material, and the envelope
 * descriptors themselves (wrapped material, public by design).
 */
export function envelopeForPurpose(purpose: string): EnvelopeName | null {
  if (purpose === 'crypto:signing:private_key') return 'identity'
  if (purpose.startsWith('crypto:')) return null
  return 'credentials'
}

export function envelopeAlgo(envelope: EnvelopeName): string {
  return `env:${envelope}`
}

/** Inverse of envelopeAlgo. Returns null for non-envelope algos. */
export function envelopeFromAlgo(algo: string): EnvelopeName | null {
  if (algo === 'env:identity') return 'identity'
  if (algo === 'env:credentials') return 'credentials'
  return null
}

// ===========================================================================
// v2 envelopes (ADF 0.3: spec §9.1, byte annex A9)
// ===========================================================================
// Key slots wrap the DEK to an X-Wing (draft-11) public key; password slots
// use scrypt at fixed parameters. Every slot header field that selects
// behaviour is authenticated as AES-GCM AAD, and sealed rows are bound to
// their envelope and purpose. The v1 code above is unchanged and stays the
// reader for v1 descriptors and empty-AAD rows.

export const ENVELOPE_DESCRIPTOR_V2 = 2
export const KEY_SLOT_ALG_V2 = 'xwing-d11'
export const PASSWORD_SLOT_ALG_V2 = 'scrypt+aes256gcm'
/** Fixed by the v2 format; a slot carries no parameters. */
export const PASSWORD_SLOT_V2_SCRYPT: Readonly<ScryptParams> = Object.freeze({ N: 131072, r: 8, p: 1 })

const ENVELOPE_V2_HKDF_INFO_PREFIX = 'adf/0.3/envelope/'
const KEM_KEY_ID_LENGTH = 16
const GCM_TAG_LENGTH = 16
const WRAPPED_DEK_LENGTH = DEK_LENGTH + GCM_TAG_LENGTH
const MIN_SEALED_ROW_LENGTH = IV_LENGTH + GCM_TAG_LENGTH
const MAX_SLOTS_V2 = 64
const DID_ADF_PREFIX = 'did:adf:z'
const DID_ADF_MULTIHASH_PREFIX = Buffer.from([0x20, 0x30])
const DID_ADF_DECODED_LENGTH = 2 + 48
const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{1,80}$/
const DAEMON_LABEL_RE = /^daemon:[0-9a-f]{16}$/
const BASE64URL_RE = /^[A-Za-z0-9_-]*$/
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

/** DEK wrapped to an X-Wing public key. Binary fields are unpadded base64url. */
export interface KeySlotV2 {
  type: 'owner' | 'runtime'
  alg: typeof KEY_SLOT_ALG_V2
  /** did:adf of the recipient, or `daemon:<16 hex>` for a trusted daemon (runtime only). */
  recipient: string
  /** First 16 bytes of SHA-256(raw 1216-byte kem_pub). A lookup hint, not authentication. */
  kem_key_id: string
  /** X-Wing ciphertext, 1120 bytes. */
  ct: string
  iv: string
  /** AES-256-GCM ciphertext (32) || tag (16). */
  wrapped_dek: string
}

/** DEK wrapped to a password (credentials envelope only). */
export interface PasswordSlotV2 {
  type: 'password'
  alg: typeof PASSWORD_SLOT_ALG_V2
  salt: string
  iv: string
  wrapped_dek: string
}

export type EnvelopeSlotV2 = KeySlotV2 | PasswordSlotV2

export interface EnvelopeDescriptorV2 {
  v: typeof ENVELOPE_DESCRIPTOR_V2
  slots: EnvelopeSlotV2[]
}

/** One adf_identity row's value bytes, keyed by its exact purpose string. */
export interface IdentityRowBytes {
  purpose: string
  value: Buffer
}

function isEnvelopeName(name: unknown): name is EnvelopeName {
  return name === 'identity' || name === 'credentials'
}

function isWellFormedString(value: unknown): value is string {
  return typeof value === 'string' && !LONE_SURROGATE_RE.test(value)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value)
  return actual.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(value, k))
}

/**
 * RFC 8785 (JCS) bytes for a flat object of strings and safe integers, which
 * is every AAD object in A9. Names sort by UTF-16 code units (the default
 * Array sort); for well-formed strings and integers JSON.stringify emits the
 * JCS form.
 */
function jcsFlat(obj: Record<string, string | number>): Buffer {
  const members = Object.keys(obj)
    .sort()
    .map((key) => {
      const value = obj[key]
      if (typeof value === 'number' ? !Number.isSafeInteger(value) : !isWellFormedString(value)) {
        throw new Error(`JCS: unsupported value for "${key}"`)
      }
      return `${JSON.stringify(key)}:${JSON.stringify(value)}`
    })
  return Buffer.from(`{${members.join(',')}}`, 'utf-8')
}

/** Canonical unpadded base64url of exactly `length` bytes (annex A1.6), else null. */
function decodeB64uExact(value: unknown, length: number): Buffer | null {
  if (typeof value !== 'string' || value.length !== Math.ceil((length * 4) / 3) || !BASE64URL_RE.test(value)) return null
  const raw = Buffer.from(value, 'base64url')
  if (raw.length !== length || raw.toString('base64url') !== value) return null
  return raw
}

function isDidAdf(value: string): boolean {
  if (!value.startsWith(DID_ADF_PREFIX)) return false
  const encoded = value.slice(DID_ADF_PREFIX.length)
  if (!BASE58_RE.test(encoded)) return false
  const raw = base58btcDecode(encoded)
  return (
    raw.length === DID_ADF_DECODED_LENGTH &&
    raw.subarray(0, 2).equals(DID_ADF_MULTIHASH_PREFIX) &&
    base58btcEncode(raw) === encoded
  )
}

/** Owner slots name a did:adf; runtime slots a did:adf or a daemon label (annex A9). */
function isValidRecipient(type: 'owner' | 'runtime', recipient: unknown): recipient is string {
  if (typeof recipient !== 'string') return false
  if (isDidAdf(recipient)) return true
  return type === 'runtime' && DAEMON_LABEL_RE.test(recipient)
}

function isValidPurpose(purpose: unknown): purpose is string {
  return isWellFormedString(purpose) && purpose.length > 0
}

function gcmSeal(key: Buffer, plaintext: Buffer, aad: Buffer): { iv: Buffer; sealed: Buffer } {
  const iv = randomBytes(IV_LENGTH)
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_LENGTH })
  cipher.setAAD(aad)
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return { iv, sealed: Buffer.concat([ct, cipher.getAuthTag()]) }
}

/** ciphertext || tag(16) → plaintext, or null on any failure. */
function gcmOpen(key: Buffer, iv: Buffer, sealed: Buffer, aad: Buffer): Buffer | null {
  if (key.length !== DEK_LENGTH || iv.length !== IV_LENGTH || sealed.length < GCM_TAG_LENGTH) return null
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_LENGTH })
    decipher.setAAD(aad)
    decipher.setAuthTag(sealed.subarray(sealed.length - GCM_TAG_LENGTH))
    return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - GCM_TAG_LENGTH)), decipher.final()])
  } catch {
    return null
  }
}

function requireDek(dek: Buffer, what = 'DEK'): void {
  if (!Buffer.isBuffer(dek) || dek.length !== DEK_LENGTH) {
    throw new Error(`Expected ${DEK_LENGTH}-byte ${what}, got ${Buffer.isBuffer(dek) ? dek.length : typeof dek}`)
  }
}

function requireEnvelopeName(name: unknown): asserts name is EnvelopeName {
  if (!isEnvelopeName(name)) throw new Error(`Unknown envelope: ${String(name)}`)
}

/** kem_key_id = first 16 bytes of SHA-256(raw kem_pub). */
export function kemKeyId(kemPublicKey: Buffer): Buffer {
  return createHash('sha256').update(kemPublicKey).digest().subarray(0, KEM_KEY_ID_LENGTH)
}

function keySlotWrapKey(sharedSecret: Buffer, ct: Buffer, name: EnvelopeName, keyId: Buffer): Buffer {
  const info = Buffer.concat([Buffer.from(`${ENVELOPE_V2_HKDF_INFO_PREFIX}${name}/`, 'ascii'), keyId])
  return Buffer.from(hkdfSync('sha256', sharedSecret, ct, info, DEK_LENGTH))
}

function keySlotAad(name: EnvelopeName, slot: Pick<KeySlotV2, 'type' | 'alg' | 'recipient' | 'kem_key_id'>): Buffer {
  return jcsFlat({ v: ENVELOPE_DESCRIPTOR_V2, name, type: slot.type, alg: slot.alg, recipient: slot.recipient, kem_key_id: slot.kem_key_id })
}

function passwordSlotAad(name: EnvelopeName): Buffer {
  return jcsFlat({ v: ENVELOPE_DESCRIPTOR_V2, name, type: 'password', alg: PASSWORD_SLOT_ALG_V2 })
}

function passwordWrapKey(password: string, salt: Buffer): Buffer {
  return scryptSync(Buffer.from(password, 'utf-8'), salt, DEK_LENGTH, { ...PASSWORD_SLOT_V2_SCRYPT, maxmem: SCRYPT_MAXMEM })
}

const KEY_SLOT_V2_FIELDS = ['type', 'alg', 'recipient', 'kem_key_id', 'ct', 'iv', 'wrapped_dek'] as const
const PASSWORD_SLOT_V2_FIELDS = ['type', 'alg', 'salt', 'iv', 'wrapped_dek'] as const

interface ParsedKeySlotV2 {
  slot: KeySlotV2
  keyId: Buffer
  ct: Buffer
  iv: Buffer
  wrappedDek: Buffer
}

function parseKeySlotV2(value: unknown): ParsedKeySlotV2 | null {
  if (!isPlainObject(value) || !hasExactKeys(value, KEY_SLOT_V2_FIELDS)) return null
  const { type, alg, recipient } = value
  if ((type !== 'owner' && type !== 'runtime') || alg !== KEY_SLOT_ALG_V2 || !isValidRecipient(type, recipient)) return null
  const keyId = decodeB64uExact(value.kem_key_id, KEM_KEY_ID_LENGTH)
  const ct = decodeB64uExact(value.ct, XWING_CIPHERTEXT_LENGTH)
  const iv = decodeB64uExact(value.iv, IV_LENGTH)
  const wrappedDek = decodeB64uExact(value.wrapped_dek, WRAPPED_DEK_LENGTH)
  if (!keyId || !ct || !iv || !wrappedDek) return null
  const slot: KeySlotV2 = {
    type,
    alg,
    recipient,
    kem_key_id: value.kem_key_id as string,
    ct: value.ct as string,
    iv: value.iv as string,
    wrapped_dek: value.wrapped_dek as string
  }
  return { slot, keyId, ct, iv, wrappedDek }
}

interface ParsedPasswordSlotV2 {
  slot: PasswordSlotV2
  salt: Buffer
  iv: Buffer
  wrappedDek: Buffer
}

function parsePasswordSlotV2(value: unknown): ParsedPasswordSlotV2 | null {
  if (!isPlainObject(value) || !hasExactKeys(value, PASSWORD_SLOT_V2_FIELDS)) return null
  if (value.type !== 'password' || value.alg !== PASSWORD_SLOT_ALG_V2) return null
  const salt = decodeB64uExact(value.salt, PASSWORD_SALT_LENGTH)
  const iv = decodeB64uExact(value.iv, IV_LENGTH)
  const wrappedDek = decodeB64uExact(value.wrapped_dek, WRAPPED_DEK_LENGTH)
  if (!salt || !iv || !wrappedDek) return null
  const slot: PasswordSlotV2 = {
    type: 'password',
    alg: PASSWORD_SLOT_ALG_V2,
    salt: value.salt as string,
    iv: value.iv as string,
    wrapped_dek: value.wrapped_dek as string
  }
  return { slot, salt, iv, wrappedDek }
}

/**
 * Wrap a DEK to a recipient's X-Wing public key (raw 1216 bytes). Wrapping
 * key = HKDF-SHA256(ikm=ss, salt=raw ct, info="adf/0.3/envelope/" ‖ name ‖ "/"
 * ‖ raw kem_key_id, L=32); AAD = JCS({v:2, name, type, alg, recipient, kem_key_id}).
 */
export function createKeySlotV2(
  dek: Buffer,
  name: EnvelopeName,
  type: 'owner' | 'runtime',
  recipient: string,
  recipientKemPublic: Buffer
): KeySlotV2 {
  requireDek(dek)
  requireEnvelopeName(name)
  if (type !== 'owner' && type !== 'runtime') throw new Error(`Unknown key slot type: ${String(type)}`)
  if (!isValidRecipient(type, recipient)) throw new Error(`Invalid ${type} slot recipient: ${String(recipient)}`)
  if (!Buffer.isBuffer(recipientKemPublic) || recipientKemPublic.length !== XWING_PUBLIC_KEY_LENGTH) {
    throw new Error(`Expected ${XWING_PUBLIC_KEY_LENGTH}-byte X-Wing public key`)
  }
  const keyId = kemKeyId(recipientKemPublic)
  const { sharedSecret, ciphertext } = xwingEncapsulate(recipientKemPublic)
  const header = { type, alg: KEY_SLOT_ALG_V2, recipient, kem_key_id: keyId.toString('base64url') } as const
  const wrapKey = keySlotWrapKey(sharedSecret, ciphertext, name, keyId)
  const { iv, sealed } = gcmSeal(wrapKey, dek, keySlotAad(name, header))
  return { ...header, ct: ciphertext.toString('base64url'), iv: iv.toString('base64url'), wrapped_dek: sealed.toString('base64url') }
}

/**
 * Open a v2 key slot with the recipient's 32-byte X-Wing secret key (seed).
 * The slot's kem_key_id must match the key's own public key before any
 * decapsulation. Returns null on any failure, including a malformed slot.
 */
export function openKeySlotV2(slot: unknown, name: EnvelopeName, recipientSecretKey: Buffer): Buffer | null {
  if (!isEnvelopeName(name)) return null
  const parsed = parseKeySlotV2(slot)
  if (!parsed || !Buffer.isBuffer(recipientSecretKey) || recipientSecretKey.length !== XWING_SECRET_KEY_LENGTH) return null
  try {
    const { publicKey } = xwingKeyPairFromSeed(recipientSecretKey)
    if (!kemKeyId(publicKey).equals(parsed.keyId)) return null
    const sharedSecret = xwingDecapsulate(parsed.ct, recipientSecretKey)
    const wrapKey = keySlotWrapKey(sharedSecret, parsed.ct, name, parsed.keyId)
    const dek = gcmOpen(wrapKey, parsed.iv, parsed.wrappedDek, keySlotAad(name, parsed.slot))
    return dek && dek.length === DEK_LENGTH ? dek : null
  } catch {
    return null
  }
}

/**
 * Wrap a DEK to a password: scrypt(UTF-8(password), salt32, N=131072, r=8,
 * p=1, L=32), AAD = JCS({v:2, name, type:"password", alg}). Credentials only.
 */
export function createPasswordSlotV2(dek: Buffer, name: EnvelopeName, password: string): PasswordSlotV2 {
  requireDek(dek)
  if (name !== 'credentials') throw new Error('Password slots are allowed in the credentials envelope only')
  if (!isWellFormedString(password)) throw new Error('Password must be a well-formed Unicode string')
  const salt = randomBytes(PASSWORD_SALT_LENGTH)
  const { iv, sealed } = gcmSeal(passwordWrapKey(password, salt), dek, passwordSlotAad(name))
  return {
    type: 'password',
    alg: PASSWORD_SLOT_ALG_V2,
    salt: salt.toString('base64url'),
    iv: iv.toString('base64url'),
    wrapped_dek: sealed.toString('base64url')
  }
}

/** Open a v2 password slot. Returns null on a wrong password or malformed slot. */
export function openPasswordSlotV2(slot: unknown, name: EnvelopeName, password: string): Buffer | null {
  if (name !== 'credentials' || !isWellFormedString(password)) return null
  const parsed = parsePasswordSlotV2(slot)
  if (!parsed) return null
  try {
    const dek = gcmOpen(passwordWrapKey(password, parsed.salt), parsed.iv, parsed.wrappedDek, passwordSlotAad(name))
    return dek && dek.length === DEK_LENGTH ? dek : null
  } catch {
    return null
  }
}

/**
 * Validate a parsed `{v: 2, slots}` descriptor for envelope `name`. Returns
 * null for any other version (never a fallback), extra fields, 0 or > 64
 * slots, a malformed slot, a password slot outside credentials, or a
 * repeated type/recipient pair.
 */
export function parseEnvelopeDescriptorV2(value: unknown, name: EnvelopeName): EnvelopeDescriptorV2 | null {
  if (!isEnvelopeName(name) || !isPlainObject(value) || !hasExactKeys(value, ['v', 'slots'])) return null
  if (value.v !== ENVELOPE_DESCRIPTOR_V2 || !Array.isArray(value.slots)) return null
  if (value.slots.length < 1 || value.slots.length > MAX_SLOTS_V2) return null
  const slots: EnvelopeSlotV2[] = []
  const seen = new Set<string>()
  for (const raw of value.slots) {
    if (isPlainObject(raw) && raw.type === 'password') {
      const parsed = name === 'credentials' ? parsePasswordSlotV2(raw) : null
      if (!parsed) return null
      slots.push(parsed.slot)
      continue
    }
    const parsed = parseKeySlotV2(raw)
    if (!parsed) return null
    const pair = JSON.stringify([parsed.slot.type, parsed.slot.recipient])
    if (seen.has(pair)) return null
    seen.add(pair)
    slots.push(parsed.slot)
  }
  return { v: ENVELOPE_DESCRIPTOR_V2, slots }
}

function rowAadV2(name: EnvelopeName, purpose: string): Buffer {
  return jcsFlat({ v: ENVELOPE_DESCRIPTOR_V2, envelope: name, purpose })
}

/**
 * Seal a row value under an envelope DEK: iv(12) || ciphertext || tag(16),
 * AAD = JCS({v:2, envelope:name, purpose}) with the exact purpose string.
 */
export function sealRowV2(plaintext: Buffer, dek: Buffer, name: EnvelopeName, purpose: string): Buffer {
  requireDek(dek)
  requireEnvelopeName(name)
  if (!isValidPurpose(purpose)) throw new Error('Row purpose must be a non-empty, well-formed Unicode string')
  const { iv, sealed } = gcmSeal(dek, plaintext, rowAadV2(name, purpose))
  return Buffer.concat([iv, sealed])
}

/**
 * Open a v2 row. The caller passes the envelope and purpose its lookup
 * selected; there is no retry with empty AAD or another purpose.
 */
export function openRowV2(sealed: Buffer, dek: Buffer, name: EnvelopeName, purpose: string): Buffer | null {
  if (!Buffer.isBuffer(sealed) || sealed.length < MIN_SEALED_ROW_LENGTH) return null
  if (!isEnvelopeName(name) || !isValidPurpose(purpose)) return null
  return gcmOpen(dek, sealed.subarray(0, IV_LENGTH), sealed.subarray(IV_LENGTH), rowAadV2(name, purpose))
}

/**
 * Move one envelope's rows to a fresh DEK (spec §9.1). `sealedRows` are v1
 * rows (iv || ciphertext || tag, empty AAD) under `oldDek`; `plainRows` were
 * written plain while the envelope was locked. Every row comes back sealed
 * with v2 row AAD under the returned new DEK. Pure: no database access.
 *
 * Throws, rather than dropping a row, if an old row does not open, a purpose
 * does not belong to this envelope, or a purpose appears twice.
 */
export function resealEnvelopeRows(input: {
  name: EnvelopeName
  oldDek?: Buffer
  sealedRows: readonly IdentityRowBytes[]
  plainRows: readonly IdentityRowBytes[]
}): { dek: Buffer; rows: IdentityRowBytes[] } {
  const { name, oldDek, sealedRows, plainRows } = input
  requireEnvelopeName(name)
  if (oldDek !== undefined || sealedRows.length > 0) requireDek(oldDek as Buffer, 'old DEK')

  const seen = new Set<string>()
  for (const { purpose } of [...sealedRows, ...plainRows]) {
    if (!isValidPurpose(purpose)) throw new Error('resealEnvelopeRows: invalid purpose')
    if (envelopeForPurpose(purpose) !== name) {
      throw new Error(`resealEnvelopeRows: purpose "${purpose}" is not in the ${name} envelope`)
    }
    if (seen.has(purpose)) throw new Error(`resealEnvelopeRows: duplicate purpose "${purpose}"`)
    seen.add(purpose)
  }

  const opened: IdentityRowBytes[] = sealedRows.map(({ purpose, value }) => {
    const plain =
      Buffer.isBuffer(value) && value.length >= MIN_SEALED_ROW_LENGTH
        ? gcmOpen(oldDek as Buffer, value.subarray(0, IV_LENGTH), value.subarray(IV_LENGTH), Buffer.alloc(0))
        : null
    if (!plain) throw new Error(`resealEnvelopeRows: row "${purpose}" does not open under the old DEK`)
    return { purpose, value: plain }
  })

  const dek = generateDek()
  const rows = [
    ...opened.map(({ purpose, value }) => {
      const sealed = sealRowV2(value, dek, name, purpose)
      value.fill(0)
      return { purpose, value: sealed }
    }),
    ...plainRows.map(({ purpose, value }) => ({ purpose, value: sealRowV2(value, dek, name, purpose) }))
  ]
  return { dek, rows }
}
