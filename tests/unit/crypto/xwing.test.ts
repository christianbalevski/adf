import { randomBytes } from 'crypto'
import { describe, expect, it } from 'vitest'
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js'
import {
  XWING_CIPHERTEXT_LENGTH,
  XWING_PUBLIC_KEY_LENGTH,
  XWING_SECRET_KEY_LENGTH,
  XWING_SHARED_SECRET_LENGTH,
  xwingDecapsulate,
  xwingEncapsulate,
  xwingGenerateKeyPair,
  xwingKeyPairFromSeed
} from '../../../src/main/crypto/xwing'
import fixture from './fixtures/xwing-draft11-vectors.json'

const hex = (s: string): Buffer => Buffer.from(s, 'hex')

describe('X-Wing draft-connolly-cfrg-xwing-kem-11', () => {
  it('fixture holds the three Appendix C vectors', () => {
    expect(fixture.source).toBe('https://www.ietf.org/archive/id/draft-connolly-cfrg-xwing-kem-11.txt')
    expect(fixture.vectors).toHaveLength(3)
  })

  describe.each(fixture.vectors.map((v, i) => [i, v] as const))('Appendix C vector %i', (_i, v) => {
    it('derives the published public key from the 32-byte seed', () => {
      const kp = xwingKeyPairFromSeed(hex(v.seed))
      expect(kp.secretKey.toString('hex')).toBe(v.sk)
      expect(kp.publicKey.toString('hex')).toBe(v.pk)
    })

    it('decapsulates the published ciphertext to the published shared secret', () => {
      expect(xwingDecapsulate(hex(v.ct), hex(v.sk)).toString('hex')).toBe(v.ss)
    })

    it('encapsulation output decapsulates under the vector key', () => {
      const { ciphertext, sharedSecret } = xwingEncapsulate(hex(v.pk))
      expect(ciphertext.length).toBe(XWING_CIPHERTEXT_LENGTH)
      expect(xwingDecapsulate(ciphertext, hex(v.sk)).equals(sharedSecret)).toBe(true)
    })
  })

  describe('cross-check against @noble/post-quantum ml_kem768_x25519', () => {
    const ROUNDS = 8

    // node:crypto has no derandomized ML-KEM encapsulation, so the vectors'
    // ct cannot be reproduced by our module. Check that the reference used
    // below reproduces them from eseed, so it is a valid draft-11 oracle.
    it.each(fixture.vectors.map((v, i) => [i, v] as const))('the reference reproduces vector %i from eseed', (_i, v) => {
      const { cipherText, sharedSecret } = ml_kem768_x25519.encapsulate(hex(v.pk), hex(v.eseed))
      expect(Buffer.from(cipherText).toString('hex')).toBe(v.ct)
      expect(Buffer.from(sharedSecret).toString('hex')).toBe(v.ss)
    })

    it('derives identical public keys from random seeds', () => {
      for (let i = 0; i < ROUNDS; i++) {
        const seed = randomBytes(32)
        const ours = xwingKeyPairFromSeed(seed)
        const theirs = ml_kem768_x25519.keygen(seed)
        expect(ours.publicKey.equals(Buffer.from(theirs.publicKey))).toBe(true)
        expect(ours.secretKey.equals(Buffer.from(theirs.secretKey))).toBe(true)
      }
    })

    it('noble encapsulates, we decapsulate', () => {
      for (let i = 0; i < ROUNDS; i++) {
        const seed = randomBytes(32)
        const pk = xwingKeyPairFromSeed(seed).publicKey
        const { cipherText, sharedSecret } = ml_kem768_x25519.encapsulate(pk)
        expect(xwingDecapsulate(Buffer.from(cipherText), seed).equals(Buffer.from(sharedSecret))).toBe(true)
      }
    })

    it('we encapsulate, noble decapsulates', () => {
      for (let i = 0; i < ROUNDS; i++) {
        const seed = randomBytes(32)
        const theirs = ml_kem768_x25519.keygen(seed)
        const { ciphertext, sharedSecret } = xwingEncapsulate(Buffer.from(theirs.publicKey))
        const ss = ml_kem768_x25519.decapsulate(ciphertext, theirs.secretKey)
        expect(Buffer.from(ss).equals(sharedSecret)).toBe(true)
      }
    })
  })

  describe('sizes and malformed input', () => {
    it('produces draft-11 sizes', () => {
      const kp = xwingGenerateKeyPair()
      expect(kp.secretKey.length).toBe(XWING_SECRET_KEY_LENGTH)
      expect(kp.publicKey.length).toBe(XWING_PUBLIC_KEY_LENGTH)
      const { ciphertext, sharedSecret } = xwingEncapsulate(kp.publicKey)
      expect(ciphertext.length).toBe(XWING_CIPHERTEXT_LENGTH)
      expect(sharedSecret.length).toBe(XWING_SHARED_SECRET_LENGTH)
      expect(XWING_PUBLIC_KEY_LENGTH).toBe(1216)
      expect(XWING_CIPHERTEXT_LENGTH).toBe(1120)
    })

    it('rejects wrong-length seeds', () => {
      expect(() => xwingKeyPairFromSeed(randomBytes(31))).toThrow(/32/)
      expect(() => xwingKeyPairFromSeed(randomBytes(33))).toThrow(/32/)
      expect(() => xwingDecapsulate(randomBytes(1120), randomBytes(64))).toThrow(/32/)
    })

    it('rejects wrong-length public keys', () => {
      const pk = xwingGenerateKeyPair().publicKey
      expect(() => xwingEncapsulate(pk.subarray(0, 1215))).toThrow(/1216/)
      expect(() => xwingEncapsulate(Buffer.concat([pk, Buffer.alloc(1)]))).toThrow(/1216/)
      expect(() => xwingEncapsulate(pk.subarray(0, 1184))).toThrow(/1216/)
    })

    it('rejects wrong-length ciphertexts', () => {
      const kp = xwingGenerateKeyPair()
      const { ciphertext } = xwingEncapsulate(kp.publicKey)
      expect(() => xwingDecapsulate(ciphertext.subarray(0, 1119), kp.secretKey)).toThrow(/1120/)
      expect(() => xwingDecapsulate(Buffer.concat([ciphertext, Buffer.alloc(1)]), kp.secretKey)).toThrow(/1120/)
      expect(() => xwingDecapsulate(ciphertext.subarray(0, 1088), kp.secretKey)).toThrow(/1120/)
    })

    it('rejects an ML-KEM encapsulation key that fails the FIPS 203 §7.2 modulus check', () => {
      const pk = Buffer.from(xwingGenerateKeyPair().publicKey)
      // First 12-bit coefficient := 0xFFF (>= q = 3329).
      pk[0] = 0xff
      pk[1] |= 0x0f
      expect(() => xwingEncapsulate(pk)).toThrow()
    })

    it('a modified ciphertext yields a different shared secret (ML-KEM implicit rejection)', () => {
      const kp = xwingGenerateKeyPair()
      const { ciphertext, sharedSecret } = xwingEncapsulate(kp.publicKey)
      const bad = Buffer.from(ciphertext)
      bad[0] ^= 0x01
      expect(xwingDecapsulate(bad, kp.secretKey).equals(sharedSecret)).toBe(false)
    })
  })
})

describe('low-order X25519 point (departs from draft-11: throws, fails closed)', () => {
  it('encapsulation to a public key whose X25519 half is all zero throws', () => {
    const pk = Buffer.from(xwingGenerateKeyPair().publicKey)
    pk.fill(0, 1184)
    expect(() => xwingEncapsulate(pk)).toThrow()
  })

  it('decapsulation of a ciphertext whose X25519 half is all zero throws', () => {
    const kp = xwingGenerateKeyPair()
    const ct = Buffer.from(xwingEncapsulate(kp.publicKey).ciphertext)
    ct.fill(0, 1088)
    expect(() => xwingDecapsulate(ct, kp.secretKey)).toThrow()
  })
})
