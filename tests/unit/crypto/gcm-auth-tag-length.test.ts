import { randomBytes } from 'crypto'
import { describe, expect, it } from 'vitest'
import { decrypt, encrypt } from '../../../src/main/crypto/identity-crypto'

describe('AES-256-GCM decrypt requires the full 16-byte tag', () => {
  const key = randomBytes(32)

  it('opens a normal ciphertext, short or long', () => {
    for (const plaintext of [Buffer.alloc(0), Buffer.from('8 bytes!'), randomBytes(1000)]) {
      const { ciphertext, iv } = encrypt(plaintext, key)
      expect(decrypt(ciphertext, key, iv).equals(plaintext)).toBe(true)
    }
  })

  it('refuses a ciphertext whose tag was cut to its first 4 bytes', () => {
    const plaintext = Buffer.from('8 bytes!')
    const { ciphertext, iv } = encrypt(plaintext, key)
    const truncated = ciphertext.subarray(0, plaintext.length + 4)
    expect(() => decrypt(truncated, key, iv)).toThrow()
  })

  it('refuses every ciphertext shorter than the tag', () => {
    const { ciphertext, iv } = encrypt(Buffer.alloc(0), key)
    for (let n = 0; n < 16; n++) expect(() => decrypt(ciphertext.subarray(0, n), key, iv)).toThrow()
  })
})
