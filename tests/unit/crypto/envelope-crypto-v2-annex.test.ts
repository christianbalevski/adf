import { createDecipheriv, createHash, createHmac, randomBytes, scryptSync } from 'crypto'
import { describe, expect, it } from 'vitest'
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js'
import {
  createKeySlotV2,
  createPasswordSlotV2,
  generateDek,
  sealRowV2
} from '../../../src/main/crypto/envelope-crypto'
import { xwingGenerateKeyPair } from '../../../src/main/crypto/xwing'
import { base58btcEncode } from '../../../src/main/crypto/identity-crypto'

/**
 * Pins the v2 envelope bytes to the annex (A8 slot key, A9 slot, password
 * and row AAD). Every value is rebuilt here from the annex text with code
 * independent of envelope-crypto.ts: noble X-Wing, HKDF from HMAC (RFC 5869),
 * scrypt with literal parameters, and each AAD typed out as its JCS string.
 * The round-trip tests show the module agrees with itself; these show it
 * agrees with the annex.
 */

const fromB64u = (s: string): Buffer => Buffer.from(s, 'base64url')

/** RFC 5869 HKDF-SHA256, built from HMAC. */
function hkdf(ikm: Buffer, salt: Buffer, info: Buffer, length: number): Buffer {
  const prk = createHmac('sha256', salt).update(ikm).digest()
  const blocks: Buffer[] = []
  let t = Buffer.alloc(0)
  for (let i = 1; Buffer.concat(blocks).length < length; i++) {
    t = createHmac('sha256', prk).update(Buffer.concat([t, info, Buffer.from([i])])).digest()
    blocks.push(t)
  }
  return Buffer.concat(blocks).subarray(0, length)
}

/** AES-256-GCM open of ciphertext || tag16 under a literal AAD string. */
function gcmOpen(key: Buffer, iv: Buffer, sealed: Buffer, aad: string): Buffer {
  const d = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 })
  d.setAAD(Buffer.from(aad, 'utf-8'))
  d.setAuthTag(sealed.subarray(sealed.length - 16))
  return Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()])
}

const did = 'did:adf:z' + base58btcEncode(Buffer.concat([Buffer.from([0x20, 0x30]), randomBytes(48)]))

describe('v2 envelope bytes match the annex', () => {
  it.each(['identity', 'credentials'] as const)('key slot, %s envelope (A8 wrap key, A9 AAD)', (name) => {
    const dek = generateDek()
    const kp = xwingGenerateKeyPair()
    const slot = createKeySlotV2(dek, name, 'owner', did, kp.publicKey)

    const kid = createHash('sha256').update(kp.publicKey).digest().subarray(0, 16)
    expect(slot.kem_key_id).toBe(kid.toString('base64url'))
    const ct = fromB64u(slot.ct)
    const ss = Buffer.from(ml_kem768_x25519.decapsulate(ct, kp.secretKey))
    const key = hkdf(ss, ct, Buffer.concat([Buffer.from(`adf/0.3/envelope/${name}/`, 'ascii'), kid]), 32)
    const aad = `{"alg":"xwing-d11","kem_key_id":"${slot.kem_key_id}","name":"${name}","recipient":"${did}","type":"owner","v":2}`

    expect(gcmOpen(key, fromB64u(slot.iv), fromB64u(slot.wrapped_dek), aad)).toEqual(dek)
  })

  it.each(['identity', 'credentials'] as const)('runtime key slot to a trusted daemon label, %s envelope (A9)', (name) => {
    const dek = generateDek()
    const kp = xwingGenerateKeyPair()
    // DaemonLabel: "daemon:" + 16 lowercase hex of the first 8 bytes of SHA-256(raw daemon pub).
    const label = 'daemon:' + createHash('sha256').update(kp.publicKey).digest().subarray(0, 8).toString('hex')
    const slot = createKeySlotV2(dek, name, 'runtime', label, kp.publicKey)

    const kid = createHash('sha256').update(kp.publicKey).digest().subarray(0, 16)
    expect(slot).toMatchObject({ type: 'runtime', alg: 'xwing-d11', recipient: label, kem_key_id: kid.toString('base64url') })
    const ct = fromB64u(slot.ct)
    const ss = Buffer.from(ml_kem768_x25519.decapsulate(ct, kp.secretKey))
    const key = hkdf(ss, ct, Buffer.concat([Buffer.from(`adf/0.3/envelope/${name}/`, 'ascii'), kid]), 32)
    const aad = `{"alg":"xwing-d11","kem_key_id":"${slot.kem_key_id}","name":"${name}","recipient":"${label}","type":"runtime","v":2}`

    expect(gcmOpen(key, fromB64u(slot.iv), fromB64u(slot.wrapped_dek), aad)).toEqual(dek)
  })

  it('password slot (A9: scrypt N=131072, r=8, p=1, L=32 and its AAD)', () => {
    const dek = generateDek()
    const password = 'pässword '
    const slot = createPasswordSlotV2(dek, 'credentials', password)

    const key = scryptSync(Buffer.from(password, 'utf-8'), fromB64u(slot.salt), 32, { N: 131072, r: 8, p: 1, maxmem: 512 * 1024 * 1024 })
    const aad = '{"alg":"scrypt+aes256gcm","name":"credentials","type":"password","v":2}'

    expect(gcmOpen(key, fromB64u(slot.iv), fromB64u(slot.wrapped_dek), aad)).toEqual(dek)
  })

  it('row (A9: iv12 || ciphertext || tag16, AAD = JCS({v:2, envelope, purpose}))', () => {
    const dek = generateDek()
    const plaintext = Buffer.from('secret value')
    // JCS escapes " and \ and control characters; other characters, é here, stay as they are.
    const purpose = 'mcp:a"b\\c\u0001é'
    const row = sealRowV2(plaintext, dek, 'credentials', purpose)

    const aad = '{"envelope":"credentials","purpose":"mcp:a\\"b\\\\c\\u0001é","v":2}'

    expect(gcmOpen(dek, row.subarray(0, 12), row.subarray(12), aad)).toEqual(plaintext)
  })

  it('identity row: the raw 32-byte S_agent under crypto:signing:private_key (A9)', () => {
    const dek = generateDek()
    const seed = randomBytes(32)
    const row = sealRowV2(seed, dek, 'identity', 'crypto:signing:private_key')

    expect(row).toHaveLength(12 + 32 + 16)
    const aad = '{"envelope":"identity","purpose":"crypto:signing:private_key","v":2}'

    expect(gcmOpen(dek, row.subarray(0, 12), row.subarray(12), aad)).toEqual(seed)
  })
})
