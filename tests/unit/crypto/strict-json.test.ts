import { describe, expect, it } from 'vitest'
import { parseStrictJson } from '../../../src/main/crypto/strict-json'
import { jcsString } from '../../../src/main/crypto/jcs'
import rfc from './fixtures/rfc8785-examples.json'

const bytes = (...b: number[]): Buffer => Buffer.from(b)
const utf8 = (s: string): Buffer => Buffer.from(s, 'utf-8')

describe('parseStrictJson (annex A1.1, A1.9)', () => {
  it('parses what JSON.parse parses, for valid input', () => {
    for (const doc of [
      '{"a":[1,-2.5e3,0,-0,true,false,null,"x"],"b":{"c":{}},"d":[]}',
      ' \t\r\n[ "\\u20ac\\ud83d\\ude00\\/\\b\\f\\n\\r\\t\\"\\\\" ] \n',
      '["a\\n", "x\\"y", "p\\\\q", "\\u0041b\\u0042"]',
      '"top-level string"', '42', 'null',
      rfc.sorting_input,
    ]) {
      expect(parseStrictJson(doc)).toEqual(JSON.parse(doc))
      expect(parseStrictJson(utf8(doc))).toEqual(JSON.parse(doc))
    }
  })

  it('feeds jcs the same value JSON.parse does (RFC 8785 sorting sample)', () => {
    expect(jcsString(parseStrictJson(rfc.sorting_input))).toBe(jcsString(JSON.parse(rfc.sorting_input)))
  })

  it.each([
    ['top level', '{"a":1,"a":1}'],
    ['depth 2', '{"x":{"a":1,"b":2,"a":3}}'],
    ['depth 3 inside an array', '[{"y":[{"a":1,"a":2}]}]'],
    ['the same name escaped differently', '{"a":1,"\\u0061":2}'],
    ['a duplicate after a nested object', '{"s":{"t":1},"u":0,"s":2}'],
    ['the same name, escaped after a plain character', '{"ab":1,"a\\u0062":2}'],
  ])('rejects duplicate names: %s', (_name, doc) => {
    expect(() => parseStrictJson(doc)).toThrow(/duplicate name/)
  })

  it('keeps composed and decomposed names as different names (no normalisation)', () => {
    const v = parseStrictJson('{"é":1,"é":2}') as Record<string, number>
    expect(Object.keys(v)).toEqual(['é', 'é'])
  })

  it('keeps the same name in sibling objects', () => {
    expect(parseStrictJson('[{"a":1},{"a":2}]')).toEqual([{ a: 1 }, { a: 2 }])
  })

  it.each([
    ['a truncated sequence', bytes(0x22, 0xc3, 0x22)],
    ['a bad continuation', bytes(0x22, 0xc3, 0x28, 0x22)],
    ['an overlong NUL', bytes(0x22, 0xc0, 0x80, 0x22)],
    ['an encoded surrogate', bytes(0x22, 0xed, 0xa0, 0x80, 0x22)],
    ['a byte that is never UTF-8', bytes(0x22, 0xff, 0x22)],
  ])('rejects invalid UTF-8: %s', (_name, input) => {
    expect(() => parseStrictJson(input)).toThrow(/UTF-8/)
  })

  it('rejects a byte order mark, as bytes or text', () => {
    expect(() => parseStrictJson(bytes(0xef, 0xbb, 0xbf, 0x31))).toThrow(/BOM/)
    expect(() => parseStrictJson('﻿1')).toThrow(/BOM/)
  })

  it.each([
    ['an escaped high surrogate alone', '"\\ud800"'],
    ['an escaped low surrogate alone', '"\\udc00"'],
    ['a reversed escaped pair', '"\\ude00\\ud83d"'],
    ['a lone surrogate in a name', '{"\\ud800":1}'],
    ['an escaped lone surrogate after a plain character', '"x\\ud800"'],
    ['a raw lone surrogate in text input', '"\ud800"'],
  ])('rejects unpaired surrogates: %s', (_name, doc) => {
    expect(() => parseStrictJson(doc)).toThrow(/surrogate/)
  })

  it.each([
    ['trailing data', '{} {}'],
    ['trailing garbage', '1 x'],
    ['a comment', '{/* c */}'],
    ['a line comment', '1 // c'],
    ['NaN', 'NaN'],
    ['Infinity', '[Infinity]'],
    ['-Infinity', '-Infinity'],
    ['a leading plus', '+1'],
    ['a leading zero', '01'],
    ['a bare dot', '1.'],
    ['a leading dot', '.5'],
    ['hex', '0x10'],
    ['single quotes', "{'a':1}"],
    ['a trailing comma in an object', '{"a":1,}'],
    ['a trailing comma in an array', '[1,]'],
    ['an unquoted name', '{a:1}'],
    ['a raw control character in a string', '"a\u0001b"'],
    ['a raw newline in a string', '"a\nb"'],
    ['an unknown escape', '"\\x41"'],
    ['a short unicode escape', '"\\u12"'],
    ['a short unicode escape before more text', '"\\u12zz"'],
    ['a non-hex unicode escape', '"\\uzzzz"'],
    ['a signed unicode escape', '"\\u+041"'],
    ['undefined', 'undefined'],
    ['empty input', ''],
    ['whitespace only', ' \n'],
    ['a non-JSON whitespace character', ' 1'],
    ['an unterminated string', '"abc'],
    ['an unterminated object', '{"a":1'],
  ])('rejects %s', (_name, doc) => {
    expect(() => parseStrictJson(doc)).toThrow()
  })

  it('rejects numbers that overflow, and integers outside ±(2^53-1)', () => {
    expect(() => parseStrictJson('1e400')).toThrow(/finite/)
    expect(() => parseStrictJson('-1e400')).toThrow(/finite/)
    expect(() => parseStrictJson('9007199254740992')).toThrow(/integer/)
    expect(() => parseStrictJson('-9007199254740993')).toThrow(/integer/)
    expect(() => parseStrictJson('1E30')).toThrow(/integer/)
    expect(parseStrictJson('9007199254740991')).toBe(9007199254740991)
    expect(parseStrictJson('-9007199254740991')).toBe(-9007199254740991)
    expect(parseStrictJson('333333333.33333329')).toBe(333333333.3333333)
  })

  it('bounds container depth at 64 (root = 1)', () => {
    expect(() => parseStrictJson('['.repeat(64) + ']'.repeat(64))).not.toThrow()
    expect(() => parseStrictJson('['.repeat(65) + ']'.repeat(65))).toThrow(/depth/)
    expect(() => parseStrictJson('{"a":'.repeat(65) + '1' + '}'.repeat(65))).toThrow(/depth/)
    expect(() => parseStrictJson('{"a":'.repeat(64) + '1' + '}'.repeat(64))).not.toThrow()
  })

  it('bounds arrays at 4096 entries', () => {
    expect(parseStrictJson(`[${Array(4096).fill(0).join(',')}]`)).toHaveLength(4096)
    expect(() => parseStrictJson(`[${Array(4097).fill(0).join(',')}]`)).toThrow(/4096/)
  })

  it('makes "__proto__" an own data member, never the prototype', () => {
    const v = parseStrictJson('{"__proto__":{"polluted":true},"a":1}') as Record<string, unknown>
    expect(Object.getPrototypeOf(v)).toBe(Object.prototype)
    expect(Object.keys(v)).toEqual(['__proto__', 'a'])
    expect((v as { polluted?: unknown }).polluted).toBeUndefined()
    expect(jcsString(v)).toBe('{"__proto__":{"polluted":true},"a":1}')
    expect(() => parseStrictJson('{"__proto__":1,"__proto__":2}')).toThrow(/duplicate name/)
  })
})
