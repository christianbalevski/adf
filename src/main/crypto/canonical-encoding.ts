/**
 * Canonical binary and identifier checks for ADF 0.3 objects (annex A1.6, A1.8),
 * shared by every 0.3 parser.
 */

import { base58btcDecode, base58btcEncode } from './identity-crypto'

const BASE64URL_RE = /^[A-Za-z0-9_-]*$/
const DID_ADF_PREFIX = 'did:adf:z'
const DID_ADF_MULTIHASH_PREFIX = Buffer.from([0x20, 0x30])
const DID_ADF_DECODED_LENGTH = 2 + 48
const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{1,80}$/

/**
 * Canonical unpadded base64url of exactly `length` bytes (annex A1.6), else
 * null. Node's Buffer decoder is permissive, so the text must round-trip.
 */
export function decodeB64uExact(value: unknown, length: number): Buffer | null {
  if (typeof value !== 'string' || value.length !== Math.ceil((length * 4) / 3) || !BASE64URL_RE.test(value)) return null
  const raw = Buffer.from(value, 'base64url')
  if (raw.length !== length || raw.toString('base64url') !== value) return null
  return raw
}

/** `did:adf:z` + canonical base58btc of 0x20 0x30 ‖ 48-byte digest (annex A1.8). */
export function isDidAdf(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith(DID_ADF_PREFIX)) return false
  const encoded = value.slice(DID_ADF_PREFIX.length)
  if (!BASE58_RE.test(encoded)) return false
  const raw = base58btcDecode(encoded)
  return (
    raw.length === DID_ADF_DECODED_LENGTH &&
    raw.subarray(0, 2).equals(DID_ADF_MULTIHASH_PREFIX) &&
    base58btcEncode(raw) === encoded
  )
}
