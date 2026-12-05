import { createHash, randomBytes } from 'crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import {
  createKeySlotV2,
  createPasswordSlotV2,
  envelopeForPurpose,
  generateDek,
  kemKeyId,
  openKeySlotV2,
  openPasswordSlotV2,
  openRowV2,
  openWithDek,
  parseEnvelopeDescriptorV2,
  resealEnvelopeRows,
  sealRowV2,
  sealWithDek,
  type EnvelopeName,
  type KeySlotV2,
  type PasswordSlotV2
} from '../../../src/main/crypto/envelope-crypto'
import { xwingGenerateKeyPair } from '../../../src/main/crypto/xwing'
import { base58btcEncode } from '../../../src/main/crypto/identity-crypto'

const b64u = (b: Buffer): string => b.toString('base64url')
const fromB64u = (s: string): Buffer => Buffer.from(s, 'base64url')

/** A syntactically valid did:adf (annex A1.8): z + base58btc(0x20 0x30 || 48 bytes). */
function randomDid(): string {
  return 'did:adf:z' + base58btcEncode(Buffer.concat([Buffer.from([0x20, 0x30]), randomBytes(48)]))
}

/** Annex A9 DaemonLabel: daemon: + hex of first 8 bytes of SHA-256(raw pub). */
function daemonLabel(pub: Buffer): string {
  return 'daemon:' + createHash('sha256').update(pub).digest().subarray(0, 8).toString('hex')
}

/** Flip one bit of a base64url field, keeping it canonical and the same length. */
function flipField(value: string): string {
  const raw = fromB64u(value)
  raw[raw.length - 1] ^= 0x01
  return b64u(raw)
}

const KEY_SLOT_FIELDS = ['alg', 'ct', 'iv', 'kem_key_id', 'recipient', 'type', 'wrapped_dek']
const PASSWORD_SLOT_FIELDS = ['alg', 'iv', 'salt', 'type', 'wrapped_dek']

describe('v2 key slots (spec §9.1, annex A9)', () => {
  const cases: Array<[string, 'owner' | 'runtime', EnvelopeName, (pub: Buffer) => string]> = [
    ['owner slot, identity envelope', 'owner', 'identity', () => randomDid()],
    ['owner slot, credentials envelope', 'owner', 'credentials', () => randomDid()],
    ['runtime slot (runtime DID), identity envelope', 'runtime', 'identity', () => randomDid()],
    ['runtime slot (daemon label), credentials envelope', 'runtime', 'credentials', daemonLabel]
  ]

  it.each(cases)('round-trips: %s', (_label, type, name, recipientFor) => {
    const kp = xwingGenerateKeyPair()
    const dek = generateDek()
    const recipient = recipientFor(kp.publicKey)
    const slot = createKeySlotV2(dek, name, type, recipient, kp.publicKey)

    expect(Object.keys(slot).sort()).toEqual(KEY_SLOT_FIELDS)
    expect(slot.type).toBe(type)
    expect(slot.alg).toBe('xwing-d11')
    expect(slot.recipient).toBe(recipient)
    expect(fromB64u(slot.kem_key_id).length).toBe(16)
    expect(fromB64u(slot.ct).length).toBe(1120)
    expect(fromB64u(slot.iv).length).toBe(12)
    expect(fromB64u(slot.wrapped_dek).length).toBe(48)

    const opened = openKeySlotV2(slot, name, kp.secretKey)
    expect(opened).not.toBeNull()
    expect(opened!.equals(dek)).toBe(true)
  })

  it('kem_key_id is the first 16 bytes of SHA-256(raw kem_pub)', () => {
    const kp = xwingGenerateKeyPair()
    const expected = createHash('sha256').update(kp.publicKey).digest().subarray(0, 16)
    expect(kemKeyId(kp.publicKey).equals(expected)).toBe(true)
    const slot = createKeySlotV2(generateDek(), 'identity', 'owner', randomDid(), kp.publicKey)
    expect(slot.kem_key_id).toBe(b64u(expected))
  })

  it('wraps with a fresh encapsulation and iv per call', () => {
    const kp = xwingGenerateKeyPair()
    const dek = generateDek()
    const did = randomDid()
    const a = createKeySlotV2(dek, 'identity', 'owner', did, kp.publicKey)
    const b = createKeySlotV2(dek, 'identity', 'owner', did, kp.publicKey)
    expect(a.ct).not.toBe(b.ct)
    expect(a.iv).not.toBe(b.iv)
    expect(a.wrapped_dek).not.toBe(b.wrapped_dek)
  })

  describe('authenticated header: changing any field fails', () => {
    let kp: ReturnType<typeof xwingGenerateKeyPair>
    let slot: KeySlotV2
    const dek = generateDek()
    beforeAll(() => {
      kp = xwingGenerateKeyPair()
      slot = createKeySlotV2(dek, 'credentials', 'owner', randomDid(), kp.publicKey)
    })

    it('baseline opens', () => {
      expect(openKeySlotV2(slot, 'credentials', kp.secretKey)!.equals(dek)).toBe(true)
    })
    it('type owner -> runtime', () => {
      expect(openKeySlotV2({ ...slot, type: 'runtime' }, 'credentials', kp.secretKey)).toBeNull()
    })
    it('alg', () => {
      expect(openKeySlotV2({ ...slot, alg: 'xwing-d10' }, 'credentials', kp.secretKey)).toBeNull()
    })
    it('recipient', () => {
      expect(openKeySlotV2({ ...slot, recipient: randomDid() }, 'credentials', kp.secretKey)).toBeNull()
    })
    it('kem_key_id', () => {
      expect(openKeySlotV2({ ...slot, kem_key_id: flipField(slot.kem_key_id) }, 'credentials', kp.secretKey)).toBeNull()
    })
    it('name (envelope context)', () => {
      expect(openKeySlotV2(slot, 'identity', kp.secretKey)).toBeNull()
    })
    it('ct, iv and wrapped_dek', () => {
      expect(openKeySlotV2({ ...slot, ct: flipField(slot.ct) }, 'credentials', kp.secretKey)).toBeNull()
      expect(openKeySlotV2({ ...slot, iv: flipField(slot.iv) }, 'credentials', kp.secretKey)).toBeNull()
      expect(openKeySlotV2({ ...slot, wrapped_dek: flipField(slot.wrapped_dek) }, 'credentials', kp.secretKey)).toBeNull()
      const lowOrderCt = fromB64u(slot.ct)
      lowOrderCt.fill(0, 1088)
      expect(openKeySlotV2({ ...slot, ct: b64u(lowOrderCt) }, 'credentials', kp.secretKey)).toBeNull()
    })
    it('runtime slot type -> owner (daemon label is not a valid owner recipient)', () => {
      const runtime = createKeySlotV2(dek, 'credentials', 'runtime', daemonLabel(kp.publicKey), kp.publicKey)
      expect(openKeySlotV2(runtime, 'credentials', kp.secretKey)!.equals(dek)).toBe(true)
      expect(openKeySlotV2({ ...runtime, type: 'owner' }, 'credentials', kp.secretKey)).toBeNull()
    })
    it('runtime DID slot type -> owner', () => {
      const runtime = createKeySlotV2(dek, 'credentials', 'runtime', randomDid(), kp.publicKey)
      expect(openKeySlotV2({ ...runtime, type: 'owner' }, 'credentials', kp.secretKey)).toBeNull()
    })
  })

  it('fails with the wrong recipient key', () => {
    const kp = xwingGenerateKeyPair()
    const other = xwingGenerateKeyPair()
    const slot = createKeySlotV2(generateDek(), 'identity', 'runtime', randomDid(), kp.publicKey)
    expect(openKeySlotV2(slot, 'identity', other.secretKey)).toBeNull()
  })

  it('fails with the wrong recipient key even when kem_key_id is rewritten to match it', () => {
    const kp = xwingGenerateKeyPair()
    const other = xwingGenerateKeyPair()
    const slot = createKeySlotV2(generateDek(), 'identity', 'runtime', randomDid(), kp.publicKey)
    const relabelled = { ...slot, kem_key_id: b64u(kemKeyId(other.publicKey)) }
    expect(openKeySlotV2(relabelled, 'identity', other.secretKey)).toBeNull()
  })

  describe('malformed slots are rejected', () => {
    let kp: ReturnType<typeof xwingGenerateKeyPair>
    let slot: KeySlotV2
    const dek = generateDek()
    beforeAll(() => {
      kp = xwingGenerateKeyPair()
      slot = createKeySlotV2(dek, 'identity', 'owner', randomDid(), kp.publicKey)
    })
    const open = (s: unknown): Buffer | null => openKeySlotV2(s, 'identity', kp.secretKey)
    const resized = (field: keyof KeySlotV2, delta: number): string => {
      const raw = fromB64u(slot[field])
      return b64u(delta > 0 ? Buffer.concat([raw, Buffer.alloc(delta)]) : raw.subarray(0, raw.length + delta))
    }

    it.each(['kem_key_id', 'ct', 'iv', 'wrapped_dek'] as const)('%s one byte short or long', (field) => {
      expect(open({ ...slot, [field]: resized(field, -1) })).toBeNull()
      expect(open({ ...slot, [field]: resized(field, 1) })).toBeNull()
    })

    it('non-canonical base64url (padding, standard alphabet, nonzero trailing bits)', () => {
      expect(open({ ...slot, iv: slot.iv + '=' })).toBeNull()
      expect(open({ ...slot, kem_key_id: fromB64u(slot.kem_key_id).toString('base64') })).toBeNull() // carries "=="
      const ivStd = fromB64u(slot.iv).toString('base64')
      if (/[+/]/.test(ivStd)) expect(open({ ...slot, iv: ivStd })).toBeNull()
      // kem_key_id: 16 bytes -> 22 chars, the last char carries 4 unused bits.
      const last = slot.kem_key_id.at(-1)!
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
      const dirty = slot.kem_key_id.slice(0, -1) + alphabet[alphabet.indexOf(last) | 1]
      expect(fromB64u(dirty).equals(fromB64u(slot.kem_key_id))).toBe(true) // Buffer would accept it
      expect(open({ ...slot, kem_key_id: dirty })).toBeNull()
      expect(open({ ...slot, iv: ' ' + slot.iv })).toBeNull()
    })

    it('extra, missing, null or wrongly typed fields', () => {
      expect(open({ ...slot, extra: 1 })).toBeNull()
      const missing: Partial<KeySlotV2> = { ...slot }
      delete missing.iv
      expect(open(missing)).toBeNull()
      expect(open({ ...slot, iv: null })).toBeNull()
      expect(open({ ...slot, type: 'password' })).toBeNull()
      expect(open({ ...slot, wrapped_dek: 42 })).toBeNull()
      expect(open(null)).toBeNull()
      expect(open('slot')).toBeNull()
      expect(open([slot])).toBeNull()
    })

    it('invalid recipients', () => {
      expect(open({ ...slot, recipient: 'did:key:z6Mkabc' })).toBeNull()
      expect(open({ ...slot, recipient: 'did:adf:z' })).toBeNull()
      expect(open({ ...slot, recipient: slot.recipient + '1' })).toBeNull()
      expect(open({ ...slot, recipient: daemonLabel(kp.publicKey) })).toBeNull() // owner needs a DID
    })

    it('wrong-length secret key', () => {
      expect(openKeySlotV2(slot, 'identity', kp.secretKey.subarray(0, 31))).toBeNull()
    })

    it('createKeySlotV2 refuses malformed inputs', () => {
      const did = randomDid()
      expect(() => createKeySlotV2(dek, 'identity', 'owner', did, kp.publicKey.subarray(0, 1215))).toThrow(/1216/)
      expect(() => createKeySlotV2(dek.subarray(0, 31), 'identity', 'owner', did, kp.publicKey)).toThrow(/32/)
      expect(() => createKeySlotV2(dek, 'identity', 'owner', daemonLabel(kp.publicKey), kp.publicKey)).toThrow(/recipient/)
      expect(() => createKeySlotV2(dek, 'identity', 'owner', 'did:key:z6Mkabc', kp.publicKey)).toThrow(/recipient/)
      expect(() => createKeySlotV2(dek, 'nope' as EnvelopeName, 'owner', did, kp.publicKey)).toThrow(/envelope/)
      expect(() => createKeySlotV2(dek, 'identity', 'password' as 'owner', did, kp.publicKey)).toThrow(/type/)
    })
  })
})

describe('v2 password slots (spec §9.1, annex A9)', () => {
  // One production-cost scrypt (N=2^17) per call; the format fixes the
  // parameters, so there is no fast mode. Build once, open a few times.
  const dek = generateDek()
  const slot = createPasswordSlotV2(dek, 'credentials', 'correct horse battery staple')

  it('has the closed v2 shape and sizes', () => {
    expect(Object.keys(slot).sort()).toEqual(PASSWORD_SLOT_FIELDS)
    expect(slot.type).toBe('password')
    expect(slot.alg).toBe('scrypt+aes256gcm')
    expect(fromB64u(slot.salt).length).toBe(32)
    expect(fromB64u(slot.iv).length).toBe(12)
    expect(fromB64u(slot.wrapped_dek).length).toBe(48)
  })

  it('round-trips at N=131072, r=8, p=1', () => {
    expect(openPasswordSlotV2(slot, 'credentials', 'correct horse battery staple')!.equals(dek)).toBe(true)
  })

  it('rejects a wrong password, and does not normalize or trim', () => {
    expect(openPasswordSlotV2(slot, 'credentials', 'correct horse battery staple ')).toBeNull()
  })

  it('header changes fail: name, type, alg', () => {
    expect(openPasswordSlotV2(slot, 'identity', 'correct horse battery staple')).toBeNull()
    expect(openPasswordSlotV2({ ...slot, type: 'owner' }, 'credentials', 'correct horse battery staple')).toBeNull()
    expect(openPasswordSlotV2({ ...slot, alg: 'scrypt' }, 'credentials', 'correct horse battery staple')).toBeNull()
  })

  it('tampered salt, iv or wrapped_dek fails', () => {
    for (const field of ['salt', 'iv', 'wrapped_dek'] as const) {
      expect(openPasswordSlotV2({ ...slot, [field]: flipField(slot[field]) }, 'credentials', 'correct horse battery staple')).toBeNull()
    }
  })

  it('malformed sizes and fields are rejected before scrypt', () => {
    const pw = 'correct horse battery staple'
    const short = (field: keyof PasswordSlotV2): string => b64u(fromB64u(slot[field]).subarray(1))
    expect(openPasswordSlotV2({ ...slot, salt: short('salt') }, 'credentials', pw)).toBeNull()
    expect(openPasswordSlotV2({ ...slot, iv: short('iv') }, 'credentials', pw)).toBeNull()
    expect(openPasswordSlotV2({ ...slot, wrapped_dek: short('wrapped_dek') }, 'credentials', pw)).toBeNull()
    expect(openPasswordSlotV2({ ...slot, kdf_params: { N: 1024, r: 8, p: 1 } }, 'credentials', pw)).toBeNull()
  })

  it('password slots are credentials-only', () => {
    expect(() => createPasswordSlotV2(dek, 'identity', 'pw')).toThrow(/credentials/)
  })
})

describe('v2 envelope descriptor', () => {
  const pw = createPasswordSlotV2(generateDek(), 'credentials', 'pw')

  it('accepts {v: 2, slots}', () => {
    const d = parseEnvelopeDescriptorV2({ v: 2, slots: [pw] }, 'credentials')
    expect(d).toEqual({ v: 2, slots: [pw] })
  })

  it('readers check v: v1, string, missing and unknown versions are not parsed as v2', () => {
    expect(parseEnvelopeDescriptorV2({ v: 1, slots: [pw] }, 'credentials')).toBeNull()
    expect(parseEnvelopeDescriptorV2({ v: '2', slots: [pw] }, 'credentials')).toBeNull()
    expect(parseEnvelopeDescriptorV2({ v: 3, slots: [pw] }, 'credentials')).toBeNull()
    expect(parseEnvelopeDescriptorV2({ slots: [pw] }, 'credentials')).toBeNull()
  })

  it('rejects extra fields, empty and oversized slot lists, invalid slots, password in identity', () => {
    expect(parseEnvelopeDescriptorV2({ v: 2, slots: [pw], extra: true }, 'credentials')).toBeNull()
    expect(parseEnvelopeDescriptorV2({ v: 2, slots: [] }, 'credentials')).toBeNull()
    expect(parseEnvelopeDescriptorV2({ v: 2, slots: [{ ...pw, iv: 'x' }] }, 'credentials')).toBeNull()
    expect(parseEnvelopeDescriptorV2({ v: 2, slots: [pw] }, 'identity')).toBeNull()
    expect(parseEnvelopeDescriptorV2({ v: 2, slots: Array(65).fill(pw) }, 'credentials')).toBeNull()
  })

  it('accepts up to 64 slots and rejects a duplicate type/recipient pair', () => {
    const kp = xwingGenerateKeyPair()
    const did = randomDid()
    const owner = createKeySlotV2(generateDek(), 'identity', 'owner', did, kp.publicKey)
    const runtimeSameDid = createKeySlotV2(generateDek(), 'identity', 'runtime', did, kp.publicKey)
    expect(parseEnvelopeDescriptorV2({ v: 2, slots: [owner, runtimeSameDid] }, 'identity')).not.toBeNull()
    expect(parseEnvelopeDescriptorV2({ v: 2, slots: [owner, { ...owner }] }, 'identity')).toBeNull()
    const many = Array.from({ length: 64 }, () => ({ ...owner, recipient: randomDid() }))
    expect(parseEnvelopeDescriptorV2({ v: 2, slots: many }, 'identity')).not.toBeNull()
  })
})

describe('v2 sealed rows (spec §9.1 row binding, annex A9)', () => {
  it('round-trips with layout iv(12) || ciphertext || tag(16)', () => {
    const dek = generateDek()
    const pt = Buffer.from('sk-secret-value')
    const sealed = sealRowV2(pt, dek, 'credentials', 'mcp:github:token')
    expect(sealed.length).toBe(12 + pt.length + 16)
    expect(openRowV2(sealed, dek, 'credentials', 'mcp:github:token')!.equals(pt)).toBe(true)
    const empty = sealRowV2(Buffer.alloc(0), dek, 'credentials', 'x')
    expect(empty.length).toBe(28)
    expect(openRowV2(empty, dek, 'credentials', 'x')!.length).toBe(0)
  })

  it('a row moved to another purpose fails to open', () => {
    const dek = generateDek()
    const sealed = sealRowV2(Buffer.from('token-for-server-a'), dek, 'credentials', 'mcp:server-a:token')
    expect(openRowV2(sealed, dek, 'credentials', 'mcp:server-b:token')).toBeNull()
    expect(openRowV2(sealed, dek, 'credentials', 'mcp:server-a:token ')).toBeNull()
    expect(openRowV2(sealed, dek, 'credentials', 'MCP:server-a:token')).toBeNull()
  })

  it('a row moved to the other envelope fails to open, even under a shared DEK', () => {
    const dek = generateDek()
    const sealed = sealRowV2(randomBytes(32), dek, 'identity', 'crypto:signing:private_key')
    expect(openRowV2(sealed, dek, 'credentials', 'crypto:signing:private_key')).toBeNull()
  })

  it('never falls back to empty AAD in either direction', () => {
    const dek = generateDek()
    const v2 = sealRowV2(Buffer.from('v2'), dek, 'credentials', 'p')
    expect(openWithDek(v2, dek)).toBeNull()
    const v1 = sealWithDek(Buffer.from('v1'), dek)
    expect(openRowV2(v1, dek, 'credentials', 'p')).toBeNull()
  })

  it('rejects short rows, wrong-size DEKs, empty or ill-formed purposes', () => {
    const dek = generateDek()
    expect(openRowV2(Buffer.alloc(27), dek, 'credentials', 'p')).toBeNull()
    expect(openRowV2(sealRowV2(Buffer.from('a'), dek, 'credentials', 'p'), dek.subarray(0, 16), 'credentials', 'p')).toBeNull()
    expect(() => sealRowV2(Buffer.from('a'), dek.subarray(0, 16), 'credentials', 'p')).toThrow(/32/)
    expect(() => sealRowV2(Buffer.from('a'), dek, 'credentials', '')).toThrow(/purpose/)
    expect(() => sealRowV2(Buffer.from('a'), dek, 'credentials', 'bad\uD800')).toThrow(/purpose/)
  })
})

describe('resealEnvelopeRows (spec §9.1: fresh DEK, every row re-sealed)', () => {
  const oldDek = generateDek()
  const sealedPurposes = ['mcp:a:token', 'mcp:b:token', 'oauth:refresh', 'ünïcödé:key']
  const sealedRows = sealedPurposes.map((purpose, i) => ({
    purpose,
    value: sealWithDek(Buffer.from(`secret-${i}`), oldDek)
  }))
  const plainRows = [
    { purpose: 'written:while:locked', value: Buffer.from('plain-secret') },
    { purpose: 'empty:value', value: Buffer.alloc(0) }
  ]
  const result = resealEnvelopeRows({ name: 'credentials', oldDek, sealedRows, plainRows })
  const expectedPlain = new Map<string, Buffer>([
    ...sealedPurposes.map((p, i) => [p, Buffer.from(`secret-${i}`)] as [string, Buffer]),
    ...plainRows.map((r) => [r.purpose, r.value] as [string, Buffer])
  ])

  it('returns a fresh 32-byte DEK and one row per input', () => {
    expect(result.dek.length).toBe(32)
    expect(result.dek.equals(oldDek)).toBe(false)
    expect(result.rows.map((r) => r.purpose).sort()).toEqual([...expectedPlain.keys()].sort())
  })

  it('every row opens under the new DEK with its v2 row AAD', () => {
    for (const row of result.rows) {
      const pt = openRowV2(row.value, result.dek, 'credentials', row.purpose)
      expect(pt, row.purpose).not.toBeNull()
      expect(pt!.equals(expectedPlain.get(row.purpose)!)).toBe(true)
    }
  })

  it('no row opens under the old DEK (v1 empty AAD or v2 AAD)', () => {
    for (const row of result.rows) {
      expect(openWithDek(row.value, oldDek)).toBeNull()
      expect(openRowV2(row.value, oldDek, 'credentials', row.purpose)).toBeNull()
      expect(openWithDek(row.value, result.dek)).toBeNull()
    }
  })

  it('re-seals with fresh IVs, never copying old ciphertext', () => {
    for (const old of sealedRows) {
      const fresh = result.rows.find((r) => r.purpose === old.purpose)!
      expect(fresh.value.subarray(0, 12).equals(old.value.subarray(0, 12))).toBe(false)
    }
  })

  it('a re-sealed row moved to another purpose fails to open', () => {
    const [a, b] = result.rows
    expect(openRowV2(a.value, result.dek, 'credentials', b.purpose)).toBeNull()
  })

  it('does not mutate its inputs', () => {
    expect(openWithDek(sealedRows[0].value, oldDek)!.toString()).toBe('secret-0')
    expect(plainRows[0].value.toString()).toBe('plain-secret')
  })

  it('two calls (two envelopes) get distinct DEKs', () => {
    const idOld = generateDek()
    const identity = resealEnvelopeRows({
      name: 'identity',
      oldDek: idOld,
      sealedRows: [{ purpose: 'crypto:signing:private_key', value: sealWithDek(randomBytes(32), idOld) }],
      plainRows: []
    })
    expect(identity.dek.equals(result.dek)).toBe(false)
    expect(openRowV2(identity.rows[0].value, identity.dek, 'identity', 'crypto:signing:private_key')).not.toBeNull()
  })

  it('throws (never drops a row) when an old row does not open', () => {
    const bad = Buffer.from(sealedRows[0].value)
    bad[bad.length - 1] ^= 0x01
    expect(() =>
      resealEnvelopeRows({ name: 'credentials', oldDek, sealedRows: [{ purpose: 'mcp:a:token', value: bad }], plainRows: [] })
    ).toThrow(/mcp:a:token/)
    expect(() =>
      resealEnvelopeRows({ name: 'credentials', oldDek: generateDek(), sealedRows, plainRows: [] })
    ).toThrow(/does not open/)
  })

  it('throws on a v1 row shorter than iv (12) + tag (16), even when its truncated tag verifies', () => {
    // v1 decrypt() takes the last 16 bytes as the tag. For a 24-byte row
    // that is ciphertext[0:8] and a 4-byte tag, and a decipher without a
    // fixed tag length accepts a 4-byte prefix of the real tag. So an 8-byte
    // secret sealed as iv || ct(8) || tag(16), cut to iv || ct(8) || tag[0:4],
    // still "opens" unless the 28-byte minimum is checked first.
    const secret = Buffer.from('8 bytes!')
    const full = sealWithDek(secret, oldDek)
    expect(full).toHaveLength(36)
    const truncated = Buffer.concat([full.subarray(0, 20), full.subarray(20, 24)])
    expect(truncated).toHaveLength(24)
    expect(() =>
      resealEnvelopeRows({ name: 'credentials', oldDek, sealedRows: [{ purpose: 'mcp:a:token', value: truncated }], plainRows: [] })
    ).toThrow(/mcp:a:token/)
    // An empty plaintext seals to exactly 28 bytes and still re-seals.
    const empty = sealWithDek(Buffer.alloc(0), oldDek)
    expect(empty).toHaveLength(28)
    const ok = resealEnvelopeRows({ name: 'credentials', oldDek, sealedRows: [{ purpose: 'mcp:a:token', value: empty }], plainRows: [] })
    expect(openRowV2(ok.rows[0].value, ok.dek, 'credentials', 'mcp:a:token')).toEqual(Buffer.alloc(0))
  })

  it('refuses purposes outside the envelope, duplicates and bad DEKs', () => {
    expect(envelopeForPurpose('crypto:signing:public_key')).toBeNull()
    expect(() =>
      resealEnvelopeRows({ name: 'credentials', oldDek, sealedRows: [], plainRows: [{ purpose: 'crypto:signing:public_key', value: Buffer.from('x') }] })
    ).toThrow(/envelope/)
    expect(() =>
      resealEnvelopeRows({ name: 'identity', oldDek, sealedRows: [], plainRows: [{ purpose: 'mcp:a:token', value: Buffer.from('x') }] })
    ).toThrow(/envelope/)
    expect(() =>
      resealEnvelopeRows({ name: 'credentials', oldDek, sealedRows: [sealedRows[0]], plainRows: [{ purpose: 'mcp:a:token', value: Buffer.from('x') }] })
    ).toThrow(/duplicate/)
    expect(() => resealEnvelopeRows({ name: 'credentials', oldDek: oldDek.subarray(0, 16), sealedRows, plainRows: [] })).toThrow(/32/)
  })
})
