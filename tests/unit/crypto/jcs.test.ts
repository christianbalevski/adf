import { describe, expect, it } from 'vitest'
import { jcs } from '../../../src/main/crypto/jcs'
import rfc from './fixtures/rfc8785-examples.json'

const text = (value: unknown): string => jcs(value).toString('utf-8')
const MAX = Number.MAX_SAFE_INTEGER

describe('RFC 8785 examples (fixture extracted from the RFC text)', () => {
  it('fixture cites the RFC and holds the Appendix B table', () => {
    expect(rfc._source).toContain('https://www.rfc-editor.org/rfc/rfc8785.txt')
    expect(rfc.number_samples).toHaveLength(26)
    expect(Buffer.from(rfc.sample_canonical, 'utf-8').toString('hex')).toBe(rfc.sample_utf8_hex)
  })

  it('3.2.2 sample: rejected as a whole, because 1E30 is an integer beyond 2^53-1', () => {
    expect(() => jcs(JSON.parse(rfc.sample_input))).toThrow(/integer/)
  })

  it('3.2.2-3.2.4 sample without its 1E30 element: the RFC bytes, less that element', () => {
    // The only edit: drop "1E30, " from the input, "1e+30," from the
    // canonical form and its six bytes from the 3.2.4 hex.
    const input = rfc.sample_input.replace('1E30, ', '')
    expect(input).not.toBe(rfc.sample_input)
    const canonical = rfc.sample_canonical.replace('1e+30,', '')
    const hex = rfc.sample_utf8_hex.replace('31652b33302c', '')
    expect(Buffer.from(canonical, 'utf-8').toString('hex')).toBe(hex)

    const out = jcs(JSON.parse(input))
    expect(out.toString('utf-8')).toBe(canonical)
    expect(out.toString('hex')).toBe(hex)
  })

  it('3.2.3 sorts names by UTF-16 code units', () => {
    const out = text(JSON.parse(rfc.sorting_input))
    const values = [...out.matchAll(/:"([^"]*)"/g)].map((m) => m[1])
    expect(values).toEqual(rfc.sorting_expected_value_order)
  })

  describe('Appendix B number samples', () => {
    const rows = rfc.number_samples.map((r) => ({ ...r, value: Buffer.from(r.ieee754, 'hex').readDoubleBE(0) }))
    const nonFinite = rows.filter((r) => r.json === '')
    const bigIntegers = rows.filter((r) => r.json !== '' && Number.isInteger(r.value) && Math.abs(r.value) > MAX)
    const serialized = rows.filter((r) => !nonFinite.includes(r) && !bigIntegers.includes(r))

    it('splits as expected (2 non-finite, 11 integers beyond 2^53-1, 13 serialized)', () => {
      expect([nonFinite.length, bigIntegers.length, serialized.length]).toEqual([2, 11, 13])
    })

    it.each(serialized.map((r) => [r.ieee754, r.json, r.value] as const))('%s serializes as %s', (_hex, json, value) => {
      expect(text(value)).toBe(json)
      expect(text([value])).toBe(`[${json}]`)
    })

    it.each(bigIntegers.map((r) => [r.ieee754, r.json, r.value] as const))('%s (%s) is rejected as an integer beyond 2^53-1', (_hex, _json, value) => {
      expect(() => jcs(value)).toThrow(/integer/)
      expect(() => jcs({ n: value })).toThrow(/integer/)
    })

    it.each(nonFinite.map((r) => [r.ieee754, r.comment, r.value] as const))('%s (%s) is rejected as non-finite', (_hex, _c, value) => {
      expect(() => jcs(value)).toThrow(/finite/)
    })
  })
})

describe('JCS profile rules', () => {
  it('integer bounds are ±(2^53-1) inclusive', () => {
    expect(text(MAX)).toBe('9007199254740991')
    expect(text(-MAX)).toBe('-9007199254740991')
    expect(() => jcs(MAX + 1)).toThrow(/integer/)
    expect(() => jcs(-MAX - 1)).toThrow(/integer/)
    expect(() => jcs(1e21)).toThrow(/integer/)
    expect(text(0.5)).toBe('0.5')
    expect(text(-0)).toBe('0')
  })

  it('rejects non-finite numbers', () => {
    for (const n of [NaN, Infinity, -Infinity]) expect(() => jcs({ a: [n] })).toThrow(/finite/)
  })

  it('rejects lone surrogates in values and names, and keeps valid pairs as UTF-8', () => {
    for (const s of ['\uD800', '\uDC00', 'a\uD83Db', '\uDE00\uD83D']) {
      expect(() => jcs(s)).toThrow(/surrogate/)
      expect(() => jcs({ [s]: 1 })).toThrow(/surrogate/)
      expect(() => jcs([{ k: s }])).toThrow(/surrogate/)
    }
    expect(jcs('😀').toString('hex')).toBe('22f09f988022')
  })

  it('escapes exactly ", \\ and C0 controls, with short forms where JSON has them', () => {
    expect(text('"\\/\b\f\n\r\t\u0000\u001f\u007f é€')).toBe('"\\"\\\\/\\b\\f\\n\\r\\t\\u0000\\u001f\u007f é€"')
  })

  it('does not normalise Unicode', () => {
    expect(text('é')).not.toBe(text('é'))
    expect(jcs({ 'é': 1 }).toString('hex')).toBe('7b2265cc81223a317d')
  })

  it('emits no whitespace and no trailing newline, and keeps array order', () => {
    expect(text({ b: [3, 1, 2], a: { d: null, c: true } })).toBe('{"a":{"c":true,"d":null},"b":[3,1,2]}')
  })

  it('keeps an own "__proto__" member as data', () => {
    expect(text(JSON.parse('{"z":1,"__proto__":{"x":2}}'))).toBe('{"__proto__":{"x":2},"z":1}')
  })

  it.each([
    ['undefined', undefined],
    ['a function', () => 1],
    ['a symbol', Symbol('s')],
    ['a bigint', 1n],
    ['a Date', new Date(0)],
    ['a Buffer', Buffer.from('a')],
    ['a Map', new Map()],
    ['a class instance', new (class X { a = 1 })()],
    ['an undefined member', { a: undefined }],
    ['a toJSON method', { toJSON: () => 'x' }],
    ['a sparse array', [1, , 3]],
    ['a symbol-keyed member', { [Symbol('k')]: 1 }],
  ])('rejects %s', (_name, value) => {
    expect(() => jcs(value)).toThrow(/JCS/)
  })

  it('rejects a cycle', () => {
    const a: Record<string, unknown> = {}
    a.self = a
    expect(() => jcs(a)).toThrow(/cycle/)
    const arr: unknown[] = []
    arr.push(arr)
    expect(() => jcs(arr)).toThrow(/cycle/)
  })

  it('accepts the same object twice when it is not a cycle', () => {
    const shared = { x: 1 }
    expect(text({ a: shared, b: shared })).toBe('{"a":{"x":1},"b":{"x":1}}')
  })

  it('accepts null-prototype objects', () => {
    const o = Object.create(null) as Record<string, unknown>
    o.b = 1
    o.a = 2
    expect(text(o)).toBe('{"a":2,"b":1}')
  })
})
