/**
 * RFC 8785 JSON Canonicalization Scheme (JCS), ADF 0.3 profile (annex A1.2).
 *
 * `jcs(value)` is the UTF-8 bytes of the canonical form, with no trailing
 * newline. Object names sort by UTF-16 code units; arrays keep their order;
 * numbers and strings serialize as ECMAScript does (RFC 8785 §3.2.2). Strings
 * are never Unicode-normalised.
 *
 * The profile is stricter than RFC 8785 and throws rather than serialize:
 *  - lone UTF-16 surrogates, in names or values;
 *  - non-finite numbers;
 *  - integers outside ±(2^53−1) (annex A1.3: exact larger integers are strings);
 *  - anything that is not JSON data: undefined, functions, symbols, bigints,
 *    class instances (Date, Buffer, Map, ...), sparse arrays, cycles.
 *
 * Duplicate names cannot exist in a JavaScript object; JSON text with
 * duplicates is rejected by the strict parser before it becomes one.
 */

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

export function hasLoneSurrogate(value: string): boolean {
  return LONE_SURROGATE_RE.test(value)
}

function fail(why: string): never {
  throw new Error(`JCS: ${why}`)
}

function serializeString(value: string): string {
  if (hasLoneSurrogate(value)) fail('lone surrogate in a string')
  // For well-formed strings JSON.stringify is the RFC 8785 §3.2.2.2 escaping.
  return JSON.stringify(value)
}

function serializeNumber(value: number): string {
  if (!Number.isFinite(value)) fail('non-finite number')
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) fail('integer outside ±(2^53-1)')
  // ECMAScript Number serialization is RFC 8785 §3.2.2.3; -0 becomes "0".
  return JSON.stringify(value)
}

/** UTF-16 code-unit order, independent of locale (RFC 8785 §3.2.3). */
function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function serialize(value: unknown, ancestors: Set<object>): string {
  if (value === null) return 'null'
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false'
    case 'number':
      return serializeNumber(value)
    case 'string':
      return serializeString(value)
    case 'object':
      break
    default:
      fail(`${typeof value} is not JSON`)
  }
  const obj = value as object
  if (ancestors.has(obj)) fail('cycle')
  ancestors.add(obj)
  let out: string
  if (Array.isArray(obj)) {
    const items: string[] = []
    for (let i = 0; i < obj.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(obj, i)) fail('sparse array')
      items.push(serialize(obj[i], ancestors))
    }
    out = `[${items.join(',')}]`
  } else {
    const proto = Object.getPrototypeOf(obj)
    if (proto !== Object.prototype && proto !== null) fail('not a plain object')
    if (Object.getOwnPropertySymbols(obj).length > 0) fail('symbol-keyed member')
    const record = obj as Record<string, unknown>
    const members = Object.keys(record)
      .sort(compareCodeUnits)
      .map((key) => `${serializeString(key)}:${serialize(record[key], ancestors)}`)
    out = `{${members.join(',')}}`
  }
  ancestors.delete(obj)
  return out
}

/** RFC 8785 canonical JSON text of `value` (profile rules above). */
export function jcsString(value: unknown): string {
  return serialize(value, new Set())
}

/** RFC 8785 canonical UTF-8 bytes of `value` (profile rules above). */
export function jcs(value: unknown): Buffer {
  return Buffer.from(jcsString(value), 'utf-8')
}
