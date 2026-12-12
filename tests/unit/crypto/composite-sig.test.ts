import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from 'crypto'
import { describe, expect, it } from 'vitest'
import {
  COMPOSITE_PUBLIC_KEY_LENGTH,
  COMPOSITE_SECRET_KEY_LENGTH,
  COMPOSITE_SIGNATURE_LENGTH,
  compositeKeyPairFromSeeds,
  compositeMessageRepresentative,
  compositePublicKey,
  compositeSign,
  compositeVerify
} from '../../../src/main/crypto/composite-sig'
import rfc from './fixtures/rfc10073-mldsa65-ed25519.json'

/**
 * id-MLDSA65-Ed25519-SHA512 (RFC 10073). The known-answer tests rebuild every
 * byte from the RFC text with code independent of composite-sig.ts: Prefix,
 * Label and M' typed out here, ML-DSA-65 and Ed25519 keys imported here, and
 * the RFC's own Appendix E vector. They come before the round-trip tests.
 */

const b64 = (s: string): Buffer => Buffer.from(s, 'base64')
const m = b64(rfc.m)
const ctx = b64(rfc.ctx)
const pk = b64(rfc.pk)
const sk = b64(rfc.sk)
const s = b64(rfc.s)
const sWithContext = b64(rfc.sWithContext)
const EMPTY = Buffer.alloc(0)

// RFC 10073 §2.2 and §7 (id-MLDSA65-Ed25519-SHA512), typed out from the RFC.
const PREFIX = Buffer.from('CompositeAlgorithmSignatures2025', 'ascii')
const LABEL = Buffer.from('COMPSIG-MLDSA65-Ed25519-SHA512', 'ascii')
const mPrime = (msg: Buffer, c: Buffer): Buffer =>
  Buffer.concat([PREFIX, LABEL, Buffer.from([c.length]), c, createHash('sha512').update(msg).digest()])

// Independent key handling: PKCS8 seed form and SPKI rebuilt from a generated key's DER.
const mldsaSeedPkcs8 = (seed: Buffer): Buffer =>
  Buffer.concat([Buffer.from('3034020100300b0609608648016503040312' + '0422' + '8020', 'hex'), seed])
const mldsaPriv = (seed: Buffer): KeyObject => createPrivateKey({ key: mldsaSeedPkcs8(seed), format: 'der', type: 'pkcs8' })
const edPriv = (seed: Buffer): KeyObject =>
  createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' })
const spkiTemplate = generateKeyPairSync('ml-dsa-65').publicKey.export({ type: 'spki', format: 'der' })
const mldsaPub = (raw: Buffer): KeyObject =>
  createPublicKey({ key: Buffer.concat([spkiTemplate.subarray(0, spkiTemplate.length - 1952), raw]), format: 'der', type: 'spki' })
const edPub = (raw: Buffer): KeyObject =>
  createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]), format: 'der', type: 'spki' })

/** Independent composite verify over a hand-built M'. */
function refVerify(pub: Buffer, msg: Buffer, sig: Buffer, c: Buffer): boolean {
  const mp = mPrime(msg, c)
  return (
    verify(null, mp, { key: mldsaPub(pub.subarray(0, 1952)), context: LABEL }, sig.subarray(0, 3309)) &&
    verify(null, mp, edPub(pub.subarray(1952)), sig.subarray(3309))
  )
}

describe('RFC 10073 Appendix E, id-MLDSA65-Ed25519-SHA512 (known answers)', () => {
  it('fixture is the RFC vector, with its source', () => {
    expect(rfc._source).toContain('https://www.rfc-editor.org/rfc/rfc10073.txt')
    expect(rfc.tcId).toBe('id-MLDSA65-Ed25519-SHA512')
    expect(m.toString('ascii')).toBe('The quick brown fox jumps over the lazy dog.')
    expect([pk.length, sk.length, s.length, sWithContext.length]).toEqual([1984, 64, 3373, 3373])
    // The independent reference agrees with the RFC, so it can judge the module.
    expect(refVerify(pk, m, s, EMPTY)).toBe(true)
    expect(refVerify(pk, m, sWithContext, ctx)).toBe(true)
  })

  it('s verifies with the empty ctx, and not with the RFC ctx', () => {
    expect(compositeVerify(pk, m, s, EMPTY)).toBe(true)
    expect(compositeVerify(pk, m, s)).toBe(true)
    expect(compositeVerify(pk, m, s, ctx)).toBe(false)
  })

  it('sWithContext verifies with the RFC ctx, and not without it', () => {
    expect(compositeVerify(pk, m, sWithContext, ctx)).toBe(true)
    expect(compositeVerify(pk, m, sWithContext, EMPTY)).toBe(false)
    expect(compositeVerify(pk, m, sWithContext, ctx.subarray(1))).toBe(false)
  })

  it('the 64-byte sk (ML-DSA seed ξ ‖ Ed25519 seed) reproduces the vector pk byte for byte', () => {
    expect(compositePublicKey(sk).equals(pk)).toBe(true)
    const kp = compositeKeyPairFromSeeds(sk.subarray(0, 32), sk.subarray(32))
    expect(kp.publicKey.equals(pk)).toBe(true)
    expect(kp.secretKey.equals(sk)).toBe(true)
  })

  it("M' is Prefix ‖ Label ‖ len(ctx) ‖ ctx ‖ SHA-512(M)", () => {
    expect(compositeMessageRepresentative(m, ctx).equals(mPrime(m, ctx))).toBe(true)
    expect(compositeMessageRepresentative(m, EMPTY).equals(mPrime(m, EMPTY))).toBe(true)
    expect(mPrime(m, ctx)).toHaveLength(32 + 30 + 1 + 71 + 64)
  })

  it('a new signature with the vector key verifies under the independent reference', () => {
    for (const c of [EMPTY, ctx]) {
      const sig = compositeSign(sk, m, c)
      expect(sig).toHaveLength(3373)
      expect(refVerify(pk, m, sig, c)).toBe(true)
      // Ed25519 is deterministic: its 64 bytes are known exactly.
      expect(sig.subarray(3309).equals(sign(null, mPrime(m, c), edPriv(sk.subarray(32))))).toBe(true)
      // ML-DSA-65 is hedged; its part must verify with Label as the FIPS 204 context.
      expect(verify(null, mPrime(m, c), { key: mldsaPub(pk.subarray(0, 1952)), context: LABEL }, sig.subarray(0, 3309))).toBe(true)
    }
  })

  it('the sizes are the RFC 10073 table row (1984, 64, 3373)', () => {
    expect([COMPOSITE_PUBLIC_KEY_LENGTH, COMPOSITE_SECRET_KEY_LENGTH, COMPOSITE_SIGNATURE_LENGTH]).toEqual([1984, 64, 3373])
  })
})

describe('both components are required', () => {
  const sig = compositeSign(sk, m, ctx)

  it.each([
    ['the ML-DSA part (first byte)', 0],
    ['the ML-DSA part (middle)', 1700],
    ['the ML-DSA part (last byte)', 3308],
    ['the Ed25519 part (first byte)', 3309],
    ['the Ed25519 part (last byte)', 3372],
  ])('flipping a byte in %s fails', (_name, i) => {
    const bad = Buffer.from(sig)
    bad[i] ^= 0x01
    expect(compositeVerify(pk, m, bad, ctx)).toBe(false)
  })

  it.each([
    ['the ML-DSA public key', 10],
    ['the Ed25519 public key', 1960],
  ])('flipping a byte in %s fails', (_name, i) => {
    const bad = Buffer.from(pk)
    bad[i] ^= 0x01
    expect(compositeVerify(bad, m, sig, ctx)).toBe(false)
  })

  it('a valid ML-DSA part with a zero Ed25519 part fails, and the reverse', () => {
    expect(compositeVerify(pk, m, Buffer.concat([sig.subarray(0, 3309), Buffer.alloc(64)]), ctx)).toBe(false)
    expect(compositeVerify(pk, m, Buffer.concat([Buffer.alloc(3309), sig.subarray(3309)]), ctx)).toBe(false)
  })

  it('ML-DSA signed over M\' without Label as its context fails', () => {
    const mp = mPrime(m, ctx)
    const noLabel = Buffer.concat([sign(null, mp, mldsaPriv(sk.subarray(0, 32))), sign(null, mp, edPriv(sk.subarray(32)))])
    expect(compositeVerify(pk, m, noLabel, ctx)).toBe(false)
    const withLabel = Buffer.concat([sign(null, mp, { key: mldsaPriv(sk.subarray(0, 32)), context: LABEL }), sign(null, mp, edPriv(sk.subarray(32)))])
    expect(compositeVerify(pk, m, withLabel, ctx)).toBe(true)
  })

  it('two signatures over the plain message (not M\') fail', () => {
    const plain = Buffer.concat([sign(null, m, { key: mldsaPriv(sk.subarray(0, 32)), context: LABEL }), sign(null, m, edPriv(sk.subarray(32)))])
    expect(compositeVerify(pk, m, plain, EMPTY)).toBe(false)
  })

  it('the components in the other order fail', () => {
    const swapped = Buffer.concat([sig.subarray(3309), sig.subarray(0, 3309)])
    expect(compositeVerify(pk, m, swapped, ctx)).toBe(false)
    const swappedPk = Buffer.concat([pk.subarray(1952), pk.subarray(0, 1952)])
    expect(compositeVerify(swappedPk, m, sig, ctx)).toBe(false)
  })
})

describe('lengths and ctx', () => {
  const sig = compositeSign(sk, m, EMPTY)

  it('rejects signatures and public keys of the wrong length', () => {
    expect(compositeVerify(pk, m, sig.subarray(0, 3372), EMPTY)).toBe(false)
    expect(compositeVerify(pk, m, Buffer.concat([sig, Buffer.alloc(1)]), EMPTY)).toBe(false)
    expect(compositeVerify(pk.subarray(0, 1983), m, sig, EMPTY)).toBe(false)
    expect(compositeVerify(Buffer.concat([pk, Buffer.alloc(1)]), m, sig, EMPTY)).toBe(false)
    expect(compositeVerify(Buffer.alloc(1984), m, sig, EMPTY)).toBe(false)
  })

  it('accepts a 255-byte ctx and refuses 256', () => {
    const c255 = randomBytes(255)
    expect(compositeVerify(pk, m, compositeSign(sk, m, c255), c255)).toBe(true)
    expect(() => compositeSign(sk, m, randomBytes(256))).toThrow(/255/)
    expect(() => compositeVerify(pk, m, sig, randomBytes(256))).toThrow(/255/)
    expect(() => compositeMessageRepresentative(m, randomBytes(256))).toThrow(/255/)
  })

  it('refuses seeds and secret keys of the wrong length', () => {
    expect(() => compositeKeyPairFromSeeds(randomBytes(31), randomBytes(32))).toThrow(/32/)
    expect(() => compositeKeyPairFromSeeds(randomBytes(32), randomBytes(33))).toThrow(/32/)
    expect(() => compositeSign(sk.subarray(0, 63), m, EMPTY)).toThrow(/64/)
    expect(() => compositePublicKey(Buffer.concat([sk, Buffer.alloc(1)]))).toThrow(/64/)
  })
})

describe('round trip', () => {
  it('fresh seeds sign and verify; another key does not verify', () => {
    const a = compositeKeyPairFromSeeds(randomBytes(32), randomBytes(32))
    const b = compositeKeyPairFromSeeds(randomBytes(32), randomBytes(32))
    const msg = randomBytes(100)
    const sig = compositeSign(a.secretKey, msg, Buffer.from('adf/0.3/card'))
    expect(compositeVerify(a.publicKey, msg, sig, Buffer.from('adf/0.3/card'))).toBe(true)
    expect(compositeVerify(b.publicKey, msg, sig, Buffer.from('adf/0.3/card'))).toBe(false)
    expect(compositeVerify(a.publicKey, Buffer.concat([msg, Buffer.alloc(1)]), sig, Buffer.from('adf/0.3/card'))).toBe(false)
  })

  it('the same seeds give the same public key', () => {
    const x = randomBytes(32)
    const e = randomBytes(32)
    expect(compositeKeyPairFromSeeds(x, e).publicKey.equals(compositeKeyPairFromSeeds(x, e).publicKey)).toBe(true)
  })
})
