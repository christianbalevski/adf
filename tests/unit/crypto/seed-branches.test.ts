import { createHash, createHmac, randomBytes } from 'crypto'
import { describe, expect, it } from 'vitest'
import { deriveSigningSeeds, hkdfBranch } from '../../../src/main/crypto/seed-branches'

/**
 * Spec §8.2 / annex A8 seed branches. The known answers use an RFC 5869
 * HKDF-SHA256 built here from HMAC, with the salt written as HashLen zero
 * bytes (equivalent to the empty salt, RFC 5869 §2.2) and each info string
 * typed out.
 */
function hkdf(ikm: Buffer, info: Buffer, length: number): Buffer {
  const prk = createHmac('sha256', Buffer.alloc(32)).update(ikm).digest()
  const out: Buffer[] = []
  let t = Buffer.alloc(0)
  for (let i = 1; Buffer.concat(out).length < length; i++) {
    t = createHmac('sha256', prk).update(Buffer.concat([t, info, Buffer.from([i])])).digest()
    out.push(t)
  }
  return Buffer.concat(out).subarray(0, length)
}

const ROOTS = { owner: randomBytes(64), agent: randomBytes(32), runtime: randomBytes(32) }
const ROLES = ['owner', 'agent', 'runtime'] as const

describe('signing seed branches (known answers)', () => {
  it.each(ROLES)('%s: Ed25519 seed and ML-DSA-65 ξ', (role) => {
    const seeds = deriveSigningSeeds(ROOTS[role], role)
    expect(seeds.ed25519Seed.equals(hkdf(ROOTS[role], Buffer.from(`adf/0.3/${role}/ed25519`, 'ascii'), 32))).toBe(true)
    expect(seeds.mldsaSeed.equals(hkdf(ROOTS[role], Buffer.from(`adf/0.3/${role}/mldsa65`, 'ascii'), 32))).toBe(true)
  })

  it('a fixed root gives fixed bytes (agent root 0x00..0x1f)', () => {
    // Literal outputs, computed with Python's hmac/hashlib (a third implementation).
    const root = Buffer.from(Array.from({ length: 32 }, (_, i) => i))
    const seeds = deriveSigningSeeds(root, 'agent')
    expect(seeds.ed25519Seed.toString('hex')).toBe('c52c1cb1b42a32577b38c82155ffd6e75bc7fb5761a5cecd955c525e288ab563')
    expect(seeds.mldsaSeed.toString('hex')).toBe('f164d9716d21ae43dfeba6aa0df59d28c02094f1fbf8180983f3e93622417266')
    expect(hkdf(root, Buffer.from('adf/0.3/agent/ed25519'), 32).toString('hex')).toBe('c52c1cb1b42a32577b38c82155ffd6e75bc7fb5761a5cecd955c525e288ab563')
  })

  it('hkdfBranch: literal ASCII then the raw suffix bytes (owned-agent next key row)', () => {
    const pub = randomBytes(1984)
    const suffix = createHash('sha256').update(pub).digest()
    const info = Buffer.concat([Buffer.from('adf/0.3/agent-next/0', 'ascii'), suffix])
    expect(hkdfBranch(ROOTS.owner, 'adf/0.3/agent-next/0', suffix, 72).equals(hkdf(ROOTS.owner, info, 72))).toBe(true)
    // Not the hex or base64url text of the suffix.
    expect(hkdfBranch(ROOTS.owner, 'adf/0.3/agent-next/0', suffix, 72).equals(hkdf(ROOTS.owner, Buffer.from('adf/0.3/agent-next/0' + suffix.toString('hex')), 72))).toBe(false)
  })

  it('hkdfBranch with no suffix and an X-Wing epoch suffix', () => {
    expect(hkdfBranch(ROOTS.agent, 'adf/0.3/agent/next/0', Buffer.alloc(0), 72).equals(hkdf(ROOTS.agent, Buffer.from('adf/0.3/agent/next/0'), 72))).toBe(true)
    const epoch = Buffer.from([0, 0, 0, 7])
    expect(hkdfBranch(ROOTS.agent, 'adf/0.3/agent/xwing/', epoch, 32).equals(hkdf(ROOTS.agent, Buffer.concat([Buffer.from('adf/0.3/agent/xwing/'), epoch]), 32))).toBe(true)
  })
})

describe('determinism and separation', () => {
  it('is deterministic', () => {
    for (const role of ROLES) {
      const a = deriveSigningSeeds(ROOTS[role], role)
      const b = deriveSigningSeeds(Buffer.from(ROOTS[role]), role)
      expect(a.ed25519Seed.equals(b.ed25519Seed) && a.mldsaSeed.equals(b.mldsaSeed)).toBe(true)
    }
  })

  it('every role and output is distinct under one root', () => {
    const root = randomBytes(32)
    const outputs = (['agent', 'runtime'] as const).flatMap((role) => {
      const s = deriveSigningSeeds(root, role)
      return [s.ed25519Seed, s.mldsaSeed]
    })
    const owner = deriveSigningSeeds(Buffer.concat([root, root]), 'owner')
    outputs.push(owner.ed25519Seed, owner.mldsaSeed)
    expect(new Set(outputs.map((b) => b.toString('hex'))).size).toBe(6)
    for (const o of outputs) expect(o).toHaveLength(32)
  })

  it('different roots give different seeds', () => {
    expect(deriveSigningSeeds(randomBytes(32), 'agent').ed25519Seed.equals(deriveSigningSeeds(randomBytes(32), 'agent').ed25519Seed)).toBe(false)
  })
})

describe('input checks', () => {
  it('owner roots are 64 bytes, agent and runtime roots 32', () => {
    expect(() => deriveSigningSeeds(randomBytes(32), 'owner')).toThrow(/64/)
    expect(() => deriveSigningSeeds(randomBytes(64), 'agent')).toThrow(/32/)
    expect(() => deriveSigningSeeds(randomBytes(31), 'runtime')).toThrow(/32/)
  })

  it('refuses an unknown role', () => {
    expect(() => deriveSigningSeeds(randomBytes(32), 'Agent' as 'agent')).toThrow(/role/)
  })

  it('refuses a non-ASCII info prefix and a bad length', () => {
    expect(() => hkdfBranch(Buffer.alloc(0), 'adf/0.3/agent', Buffer.alloc(0), 32)).toThrow(/non-empty/)
    expect(() => hkdfBranch(ROOTS.agent, 'adf/0.3/agént', Buffer.alloc(0), 32)).toThrow(/ASCII/)
    expect(() => hkdfBranch(ROOTS.agent, 'adf/0.3/agent', Buffer.alloc(0), 0)).toThrow(/length/)
    expect(() => hkdfBranch(ROOTS.agent, 'adf/0.3/agent', Buffer.alloc(0), 255 * 32 + 1)).toThrow(/length/)
  })
})
