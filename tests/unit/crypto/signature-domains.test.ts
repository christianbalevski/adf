import { createHash, createPublicKey, generateKeyPairSync, randomBytes, verify } from 'crypto'
import { describe, expect, it } from 'vitest'
import { compositeKeyPairFromSeeds } from '../../../src/main/crypto/composite-sig'
import {
  SIGNATURE_DOMAINS,
  signDomain,
  successorLegacySigningInput,
  verifyDomain,
  type SignatureDomain
} from '../../../src/main/crypto/signature-domains'

/**
 * ADF 0.3 signature domains (spec §3, annex A3). The known-answer tests type
 * each ctx and each JCS projection out by hand and verify with code
 * independent of the modules under test.
 */

// Spec §3 table, typed out.
const SPEC_CTX: Record<string, string> = {
  card: 'adf/0.3/card',
  message: 'adf/0.3/message',
  attestation: 'adf/0.3/attestation',
  delegation: 'adf/0.3/delegation',
  'ws-client': 'adf/0.3/ws-client',
  'ws-server': 'adf/0.3/ws-server',
  successor: 'adf/0.3/successor',
  rotation: 'adf/0.3/rotation'
}
const COMPOSITE_DOMAINS = ['card', 'message', 'attestation', 'delegation', 'ws-client', 'ws-server', 'successor'] as const

const PREFIX = Buffer.from('CompositeAlgorithmSignatures2025', 'ascii')
const LABEL = Buffer.from('COMPSIG-MLDSA65-Ed25519-SHA512', 'ascii')
const spkiTemplate = generateKeyPairSync('ml-dsa-65').publicKey.export({ type: 'spki', format: 'der' })

/** Independent RFC 10073 verify of `sig` over the literal bytes `m` under the literal ctx. */
function refVerify(pub: Buffer, m: Buffer, sig: Buffer, ctx: string): boolean {
  const c = Buffer.from(ctx, 'ascii')
  const mp = Buffer.concat([PREFIX, LABEL, Buffer.from([c.length]), c, createHash('sha512').update(m).digest()])
  const mldsa = createPublicKey({ key: Buffer.concat([spkiTemplate.subarray(0, spkiTemplate.length - 1952), pub.subarray(0, 1952)]), format: 'der', type: 'spki' })
  const ed = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), pub.subarray(1952)]), format: 'der', type: 'spki' })
  return verify(null, mp, { key: mldsa, context: LABEL }, sig.subarray(0, 3309)) && verify(null, mp, ed, sig.subarray(3309))
}

const kp = compositeKeyPairFromSeeds(randomBytes(32), randomBytes(32))
const other = compositeKeyPairFromSeeds(randomBytes(32), randomBytes(32))

// A projection whose JCS needs sorting, nesting, escaping and a non-ASCII name.
const projection = { z: [2, 1, { y: 'é"' }], a: 'did:adf:zX', 'é': -0.5, n: null, t: true }
const projectionJcs = '{"a":"did:adf:zX","n":null,"t":true,"z":[2,1,{"y":"é\\""}],"é":-0.5}'

describe('domain table (known answers)', () => {
  it('is the spec §3 table, exactly', () => {
    expect({ ...SIGNATURE_DOMAINS }).toEqual(SPEC_CTX)
    expect(Object.isFrozen(SIGNATURE_DOMAINS)).toBe(true)
  })

  it.each(COMPOSITE_DOMAINS)('%s: the signature is RFC 10073 over the literal JCS bytes with the literal ctx', (domain) => {
    const sig = signDomain(domain, projection, kp.secretKey)
    expect(sig).toHaveLength(3373)
    expect(refVerify(kp.publicKey, Buffer.from(projectionJcs, 'utf-8'), sig, SPEC_CTX[domain])).toBe(true)
    expect(refVerify(kp.publicKey, Buffer.from(projectionJcs, 'utf-8'), sig, '')).toBe(false)
  })

  it("successor legacy Ed25519 input is \"adf/0.3/successor\" ‖ 0x00 ‖ JCS(projection)", () => {
    const succ = { v: 1, old: 'did:key:z6Mk', new: 'did:adf:z', new_inception: { v: 1 }, issued_at: 1764900000000 }
    const expected = Buffer.concat([
      Buffer.from('adf/0.3/successor', 'ascii'),
      Buffer.from([0]),
      Buffer.from('{"issued_at":1764900000000,"new":"did:adf:z","new_inception":{"v":1},"old":"did:key:z6Mk","v":1}', 'utf-8')
    ])
    expect(successorLegacySigningInput(succ).equals(expected)).toBe(true)
  })
})

describe('domain separation', () => {
  const sigs = Object.fromEntries(COMPOSITE_DOMAINS.map((d) => [d, signDomain(d, projection, kp.secretKey)])) as Record<SignatureDomain, Buffer>

  it.each(COMPOSITE_DOMAINS)('a %s signature verifies only in its own domain', (domain) => {
    for (const d of COMPOSITE_DOMAINS) {
      expect(verifyDomain(d, projection, kp.publicKey, sigs[domain]), `${domain} in ${d}`).toBe(d === domain)
    }
  })

  it('the rotation domain is reserved: no composite signing or verifying', () => {
    expect(() => signDomain('rotation' as SignatureDomain, projection, kp.secretKey)).toThrow(/rotation/)
    expect(() => verifyDomain('rotation' as SignatureDomain, projection, kp.publicKey, sigs.card)).toThrow(/rotation/)
  })

  it('an unknown domain throws', () => {
    expect(() => signDomain('adf/0.3/card' as SignatureDomain, projection, kp.secretKey)).toThrow(/domain/)
    expect(() => verifyDomain('toString' as SignatureDomain, projection, kp.publicKey, sigs.card)).toThrow(/domain/)
  })
})

describe('signing projections', () => {
  it.each([
    ['card', { signature: {} }],
    ['message', { sig: {} }],
    ['attestation', { sig: {} }],
    ['delegation', { sig: {} }],
    ['successor', { sig_old: 'x' }],
    ['successor', { sig_new: {} }]
  ] as const)('a %s projection that still carries its signature field %o is refused', (domain, extra) => {
    const p = { a: 1, ...extra }
    expect(() => signDomain(domain, p, kp.secretKey)).toThrow(/projection/)
    expect(() => verifyDomain(domain, p, kp.publicKey, Buffer.alloc(3373))).toThrow(/projection/)
  })

  it('the successor legacy input refuses sig_old / sig_new too', () => {
    expect(() => successorLegacySigningInput({ v: 1, sig_old: 'x' })).toThrow(/projection/)
    expect(() => successorLegacySigningInput({ v: 1, sig_new: {} })).toThrow(/projection/)
  })

  it('a field named sig is ordinary content where the domain does not name it (card, ws)', () => {
    const p = { sig: 'content', a: 1 }
    for (const d of ['card', 'ws-client', 'ws-server'] as const) {
      expect(verifyDomain(d, p, kp.publicKey, signDomain(d, p, kp.secretKey))).toBe(true)
    }
  })

  it('refuses a projection that is not a JSON object', () => {
    for (const p of [[], 'x', null, 1, new Date(0)]) {
      expect(() => signDomain('card', p as unknown as Record<string, unknown>, kp.secretKey)).toThrow()
    }
    expect(() => signDomain('card', { a: 2 ** 53 }, kp.secretKey)).toThrow(/integer/)
    expect(() => signDomain('card', { a: '\ud800' }, kp.secretKey)).toThrow(/surrogate/)
  })
})

describe('round trip', () => {
  it('verifies with the signer key and the same content, in any member order', () => {
    const sig = signDomain('message', { b: 1, a: 2 }, kp.secretKey)
    expect(verifyDomain('message', { a: 2, b: 1 }, kp.publicKey, sig)).toBe(true)
    expect(verifyDomain('message', { a: 2, b: 2 }, kp.publicKey, sig)).toBe(false)
    expect(verifyDomain('message', { a: 2, b: 1 }, other.publicKey, sig)).toBe(false)
    expect(verifyDomain('message', { a: 2, b: 1 }, kp.publicKey, sig.subarray(1))).toBe(false)
  })
})
