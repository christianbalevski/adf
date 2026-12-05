/**
 * Strict JSON parse for ADF 0.3 security objects (annex A1.1, A1.9): the entry
 * point for envelope descriptors, cards and signed objects, before any schema
 * check. JSON.parse is not enough: it keeps the last of two duplicate names,
 * accepts lone surrogates and rounds out-of-range integers.
 *
 * Rejects, with an Error:
 *  - invalid UTF-8 (byte input) and a leading BOM;
 *  - duplicate names in any object at any depth, compared after unescaping;
 *  - unpaired UTF-16 surrogates, raw or escaped, in names and values;
 *  - anything outside RFC 8259 (comments, NaN, trailing commas, ...) and
 *    non-whitespace after the value;
 *  - numbers that are not finite, and integers outside ±(2^53−1);
 *  - container depth over 64 (root = 1) and arrays over 4096 entries.
 *
 * Objects are plain objects whose members are own data properties, so a
 * "__proto__" name is data and never a prototype. Strings are not normalised.
 */

import { hasLoneSurrogate } from './jcs'

export const STRICT_JSON_MAX_DEPTH = 64
export const STRICT_JSON_MAX_ARRAY = 4096

const NUMBER_RE = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y
const SHORT_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t'
}

function fail(why: string, at: number): never {
  throw new Error(`Strict JSON: ${why} at offset ${at}`)
}

class Parser {
  private pos = 0
  constructor(private readonly src: string) {}

  parse(): unknown {
    const value = this.value(1)
    this.ws()
    if (this.pos !== this.src.length) fail('trailing data', this.pos)
    return value
  }

  private ws(): void {
    while (this.pos < this.src.length) {
      const c = this.src.charCodeAt(this.pos)
      if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) return
      this.pos++
    }
  }

  private value(depth: number): unknown {
    this.ws()
    const c = this.src[this.pos]
    if (c === '{') return this.object(depth)
    if (c === '[') return this.array(depth)
    if (c === '"') return this.string()
    if (c === '-' || (c !== undefined && c >= '0' && c <= '9')) return this.number()
    for (const [word, v] of [['true', true], ['false', false], ['null', null]] as const) {
      if (this.src.startsWith(word, this.pos)) {
        this.pos += word.length
        return v
      }
    }
    fail(c === undefined ? 'unexpected end of input' : 'unexpected character', this.pos)
  }

  private expect(ch: string): void {
    this.ws()
    if (this.src[this.pos] !== ch) fail(`expected "${ch}"`, this.pos)
    this.pos++
  }

  private object(depth: number): Record<string, unknown> {
    if (depth > STRICT_JSON_MAX_DEPTH) fail(`container depth over ${STRICT_JSON_MAX_DEPTH}`, this.pos)
    this.pos++
    const out: Record<string, unknown> = {}
    const names = new Set<string>()
    this.ws()
    if (this.src[this.pos] === '}') {
      this.pos++
      return out
    }
    for (;;) {
      this.ws()
      if (this.src[this.pos] !== '"') fail('expected a name', this.pos)
      const at = this.pos
      const name = this.string()
      if (names.has(name)) fail(`duplicate name ${JSON.stringify(name)}`, at)
      names.add(name)
      this.expect(':')
      Object.defineProperty(out, name, { value: this.value(depth + 1), enumerable: true, writable: true, configurable: true })
      this.ws()
      const c = this.src[this.pos++]
      if (c === '}') return out
      if (c !== ',') fail('expected "," or "}"', this.pos - 1)
    }
  }

  private array(depth: number): unknown[] {
    if (depth > STRICT_JSON_MAX_DEPTH) fail(`container depth over ${STRICT_JSON_MAX_DEPTH}`, this.pos)
    this.pos++
    const out: unknown[] = []
    this.ws()
    if (this.src[this.pos] === ']') {
      this.pos++
      return out
    }
    for (;;) {
      if (out.length === STRICT_JSON_MAX_ARRAY) fail(`array over ${STRICT_JSON_MAX_ARRAY} entries`, this.pos)
      out.push(this.value(depth + 1))
      this.ws()
      const c = this.src[this.pos++]
      if (c === ']') return out
      if (c !== ',') fail('expected "," or "]"', this.pos - 1)
    }
  }

  private string(): string {
    const start = this.pos++
    let out = ''
    for (;;) {
      if (this.pos >= this.src.length) fail('unterminated string', start)
      const c = this.src.charCodeAt(this.pos)
      if (c === 0x22) {
        this.pos++
        break
      }
      if (c < 0x20) fail('control character in a string', this.pos)
      if (c !== 0x5c) {
        let end = this.pos + 1
        while (end < this.src.length) {
          const d = this.src.charCodeAt(end)
          if (d === 0x22 || d === 0x5c || d < 0x20) break
          end++
        }
        out += this.src.slice(this.pos, end)
        this.pos = end
        continue
      }
      const e = this.src[this.pos + 1]
      if (e === 'u') {
        const hex = this.src.slice(this.pos + 2, this.pos + 6)
        if (!/^[0-9A-Fa-f]{4}$/.test(hex)) fail('bad \\u escape', this.pos)
        out += String.fromCharCode(parseInt(hex, 16))
        this.pos += 6
      } else if (e !== undefined && Object.prototype.hasOwnProperty.call(SHORT_ESCAPES, e)) {
        out += SHORT_ESCAPES[e]
        this.pos += 2
      } else {
        fail('bad escape', this.pos)
      }
    }
    if (hasLoneSurrogate(out)) fail('unpaired surrogate', start)
    return out
  }

  private number(): number {
    NUMBER_RE.lastIndex = this.pos
    const m = NUMBER_RE.exec(this.src)
    if (!m) fail('bad number', this.pos)
    const at = this.pos
    this.pos += m[0].length
    const n = Number(m[0])
    if (!Number.isFinite(n)) fail('number is not finite', at)
    if (Number.isInteger(n) && !Number.isSafeInteger(n)) fail('integer outside ±(2^53-1)', at)
    return n
  }
}

/** Parse JSON text or UTF-8 bytes under the rules above; throws on any violation. */
export function parseStrictJson(input: string | Uint8Array): unknown {
  let text: string
  if (typeof input === 'string') {
    text = input
  } else {
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input)
    } catch {
      fail('invalid UTF-8', 0)
    }
  }
  if (text.charCodeAt(0) === 0xfeff) fail('BOM', 0)
  return new Parser(text).parse()
}
