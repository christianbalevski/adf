/**
 * ADF 0.3 seed branches (spec §8.2, annex A8): HKDF-SHA256, full Extract then
 * Expand, with an empty salt. `info` is a literal ASCII prefix with no
 * terminator, followed by the raw bytes of any binary suffix.
 *
 * Roots: the owner's is the 64-byte BIP-39 seed S_owner; an agent's S_agent
 * and a runtime's S_runtime are 32 bytes.
 */

import { hkdfSync } from 'crypto'

export type KeyRole = 'owner' | 'agent' | 'runtime'

const ROOT_LENGTHS: Readonly<Record<KeyRole, number>> = { owner: 64, agent: 32, runtime: 32 }
const SEED_LENGTH = 32
const MAX_HKDF_SHA256_LENGTH = 255 * 32
const PRINTABLE_ASCII_RE = /^[\x20-\x7e]*$/

/** HKDF-SHA256(ikm = root, salt = empty, info = ASCII(prefix) ‖ suffix, L = length). */
export function hkdfBranch(root: Uint8Array, prefix: string, suffix: Uint8Array, length: number): Buffer {
  if (!(root instanceof Uint8Array) || root.length === 0) throw new Error('HKDF root must be non-empty bytes')
  if (typeof prefix !== 'string' || !PRINTABLE_ASCII_RE.test(prefix)) throw new Error('HKDF info prefix must be printable ASCII')
  if (!(suffix instanceof Uint8Array)) throw new Error('HKDF info suffix must be bytes')
  if (!Number.isInteger(length) || length < 1 || length > MAX_HKDF_SHA256_LENGTH) throw new Error(`Bad HKDF output length: ${length}`)
  const info = Buffer.concat([Buffer.from(prefix, 'ascii'), suffix])
  return Buffer.from(hkdfSync('sha256', root, Buffer.alloc(0), info, length))
}

function requireRoot(root: Uint8Array, role: KeyRole): void {
  if (!Object.prototype.hasOwnProperty.call(ROOT_LENGTHS, role)) throw new Error(`Unknown key role: ${String(role)}`)
  if (!(root instanceof Uint8Array) || root.length !== ROOT_LENGTHS[role]) {
    throw new Error(`A ${role} root must be ${ROOT_LENGTHS[role]} bytes`)
  }
}

/**
 * The composite signing key's component seeds for `role`:
 * Ed25519 seed = HKDF(R, "adf/0.3/<role>/ed25519", 32) and
 * ML-DSA-65 ξ = HKDF(R, "adf/0.3/<role>/mldsa65", 32).
 */
export function deriveSigningSeeds(root: Uint8Array, role: KeyRole): { ed25519Seed: Buffer; mldsaSeed: Buffer } {
  requireRoot(root, role)
  return {
    ed25519Seed: hkdfBranch(root, `adf/0.3/${role}/ed25519`, Buffer.alloc(0), SEED_LENGTH),
    mldsaSeed: hkdfBranch(root, `adf/0.3/${role}/mldsa65`, Buffer.alloc(0), SEED_LENGTH)
  }
}
