import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import {
  compileEventExpression,
  MAX_EVALUATION_COST,
  MAX_EXPRESSION_DEPTH,
  MAX_EXPRESSION_LENGTH,
} from '../../../src/main/runtime/event-expression'

const EVENT = {
  seq: 7,
  event_type: 'tool.completed',
  timestamp: 1000,
  source: 'agent:turn-1',
  payload: {
    name: 'ws_send', sql: 'INSERT INTO local_orders VALUES (1)', ok: true, none: null, zero: 0, empty: '',
    'odd key': 'x', list: ['a', 'b', 3, null], rows: [{ id: 1 }, { id: 2 }], padded: '  Text ', two: '2',
  },
}
const matches = (expression: string, event: unknown = EVENT) => compileEventExpression(expression)(event)

/** What JavaScript gives for the same expression; a throw is no match. */
function javascript(expression: string): boolean {
  try {
    return runInNewContext(`Boolean(${expression})`, { event: structuredClone(EVENT) }) as boolean
  } catch {
    return false
  }
}

describe('event expression', () => {
  // [expression, result]; the result is also compared with JavaScript.
  it.each<[string, boolean]>([
    // The expressions of the guides, Studio and the tests.
    ["event.payload.sql.includes('local_orders')", true],
    ["!event.event_type.startsWith('lambda.')", true],
    ["event.payload.name === 'ws_send'", true],
    ['event.payload.missing.deep', false],
    // Literals and names
    ['event', true], ['undefined', false], ['null', false], ['true', true], ['0', false], ['1.5', true], ["''", false], ['"a"', true], ['[]', true],
    // Reading
    ["event['payload']['odd key'] === 'x'", true],
    ['event.payload.rows[1].id === 2', true],
    ['event.payload.list.length === 4', true],
    ['event.payload.name.length === 7', true],
    ["event.payload.name[0] === 'w'", true],
    ['event.payload.list[-1] === undefined', true],
    ['event.payload.missing === undefined', true],
    ['event.payload.none.deep === undefined', false],
    ['event.payload.none?.deep === undefined', true],
    ['event.payload.missing?.deep.deeper[0] === undefined', true],
    ['(event.payload.missing?.deep).deeper === undefined', false],
    ['event.payload.missing?.[event.payload.none.deep] === undefined', true],
    ["event.payload.missing?.startsWith('a') === undefined", true],
    ["event.payload.missing?.name.startsWith('a') === undefined", true],
    ["event.payload.missing.startsWith('a')", false],
    ["event.payload?.name?.startsWith('ws')", true],
    ['event.payload.zero.anything === undefined', true],
    // Unary
    ['!event.payload.ok', false], ['!!event.payload.name', true],
    ["typeof event.payload.sql === 'string'", true],
    ["typeof event.payload.missing === 'undefined'", true],
    ["typeof event.payload.none === 'object'", true],
    ['-event.seq === -7', true], ["-event.payload.two === -2", true], ['-event.payload.name === 0', false],
    // Comparison
    ["event.payload.two === 2", false], ["event.payload.two == 2", true], ["event.payload.two !== 2", true], ["event.payload.two != 2", false],
    ['event.payload.none == undefined', true], ['event.payload.none === undefined', false], ['event.payload.zero == null', false],
    ['event.payload.zero == event.payload.empty', true], ['event.payload.list == event.payload.list', true], ['[] == []', false],
    ['event.payload.list == null', false], ['event.payload.list != undefined', true], ['event.payload.rows[0] != event.payload.rows[1]', true],
    ['event.payload.list === 3', false], ["event.payload.list !== 'a'", true], ['null == event.payload.rows', false],
    ['event.seq > 6', true], ['event.seq >= 7', true], ['event.seq < 7', false], ['event.seq <= 7', true],
    ["event.payload.two < '10'", false], ['event.payload.two < 10', true], ['event.payload.missing < 1', false], ['event.payload.none <= 0', true],
    // Logic, order of evaluation, precedence
    ['event.payload.missing && event.payload.missing.deep', false],
    ['event.payload.ok || event.payload.missing.deep', true],
    ["(event.payload.none ?? 'x') === 'x'", true], ['(event.payload.zero ?? 1) === 0', true],
    ["event.payload.ok ? event.seq === 7 : event.payload.none.deep", true],
    ['event.payload.zero ? 1 : 0', false],
    ['true || false && false', true], ['(true || false) && false', false], ['!false === true', true], ['1 < 2 === true', true],
    // Methods
    ["event.source.endsWith('turn-1')", true], ["event.source.startsWith('turn', 6)", true], ["event.source.endsWith('agent', 5)", true],
    ["event.source.indexOf('turn') === 6", true], ["event.source.indexOf('x') === -1", true], ["event.source.includes('agent', 1)", false],
    ["event.payload.name.toUpperCase() === 'WS_SEND'", true], ["event.payload.padded.trim().toLowerCase() === 'text'", true],
    ["['tool.completed', 'tool.failed'].includes(event.event_type)", true], ["event.payload.list.includes('c')", false],
    ['event.payload.list.includes(null)', true], ["event.payload.list.indexOf('b') === 1", true], ["event.payload.list.indexOf('a', 1) === -1", true],
    ["event.payload.list.startsWith('a')", false], ['event.payload.seq.trim()', false],
  ])('%s is %s, as in JavaScript', (expression, expected) => {
    expect(matches(expression)).toBe(expected)
    expect(javascript(expression)).toBe(expected)
  })

  it.each([
    'constructor', '__proto__', 'prototype', 'toString', 'valueOf', 'hasOwnProperty',
  ])('reads %s only as data of the event', (name) => {
    for (const target of ['event', 'event.payload', 'event.payload.list', 'event.payload.name', 'event.seq', '[]', "''", 'true']) {
      expect(matches(`${target}.${name} === undefined`)).toBe(true)
      expect(matches(`${target}['${name}'] === undefined`)).toBe(true)
    }
    expect(matches(`event.${name} === 'data'`, JSON.parse(`{"${name}":"data"}`))).toBe(true)
  })

  it.each<[string, string]>([
    ['process', 'Unknown name "process" (only "event" is available) at position 1'],
    ['event.seq === globalThis', 'Unknown name "globalThis" (only "event" is available) at position 15'],
    ['this', 'Unsupported this expression at position 1'],
    ['event.payload.sql.match(/a/)', 'Unsupported method "match" at position 19'],
    ['/a/', 'Unsupported regular expression at position 1'],
    ['event.payload.list.map(1)', 'Unsupported method "map" at position 20'],
    ['event.constructor("x")', 'Unsupported method "constructor" at position 7'],
    ["event.payload['trim']()", 'Unsupported call at position 1'],
    ['event()', 'Unsupported call at position 1'],
    ["event.payload.name.trim?.()", 'Unsupported call at position 1'],
    ["event.payload.name.trim(1)", 'Wrong number of arguments for "trim" at position 20'],
    ["event.payload.name.includes()", 'Wrong number of arguments for "includes" at position 20'],
    ['event.payload.name.includes(...event.payload.list)', 'Unsupported spread element at position 29'],
    ['[...event.payload.list]', 'Unsupported spread element at position 2'],
    ['[1,,2]', 'Unsupported empty list entry at position 1'],
    ['event.seq + 1', 'Unsupported operator "+" at position 1'],
    ['+event.seq', 'Unsupported operator "+" at position 1'],
    ["'seq' in event", 'Unsupported operator "in" at position 1'],
    ['event.a instanceof event', 'Unsupported operator "instanceof" at position 1'],
    ['void 0', 'Unsupported operator "void" at position 1'],
    ['delete event.seq', 'Unsupported operator "delete" at position 1'],
    ['1n', 'Unsupported BigInt at position 1'],
    ['`a`', 'Unsupported template literal at position 1'],
    ['event.seq = 1', 'Unsupported assignment expression at position 1'],
    ['event.seq++', 'Unsupported update expression at position 1'],
    ['() => 1', 'Unsupported arrow function expression at position 1'],
    ['(function () {})()', 'Unsupported call at position 1'],
    ['new event.x()', 'Unsupported new expression at position 1'],
    ['import("node:fs")', 'Unsupported import expression at position 1'],
    ['({})', 'Unsupported object expression at position 2'],
    ['1, 2', 'Unsupported sequence expression at position 1'],
    ['event.seq) || (1', 'Unexpected text after the expression at position 10'],
    ['event.seq; 1', 'Unexpected text after the expression at position 10'],
    ['event.seq ===', 'Unexpected token at position 14'],
    ['', 'Unexpected token at position 1'],
  ])('refuses %s', (expression, message) => {
    expect(() => compileEventExpression(expression)).toThrow(message)
  })

  it.each([
    '[1] == 1', "[1] != 'x'", '1 == [1]', '[1] < 2', '2 > [1]', '[1] <= [1]', '-[1] === -1', "event.payload.rows[0] != 'x'",
    "'abc1'.includes(1)", "'abc'.includes('b', '0')", "event.payload.list['1'] === 'b' && event.payload.list[[1]] === 'b'",
  ])('does not match %s, where JavaScript converts a value', (expression) => {
    expect(matches(expression)).toBe(false)
    expect(javascript(expression)).toBe(true)
  })

  it('is fast on deeply nested data', () => {
    const nested = JSON.parse(`${'['.repeat(1000)}"${'a'.repeat(1_000_000)}"${']'.repeat(1000)}`)
    const expression = Array(18).fill('event.d == 1').join('||')
    const started = performance.now()
    expect(matches(expression, { d: nested })).toBe(false)
    expect(performance.now() - started).toBeLessThan(400)
  })

  it('does not match an event without a JSON form', () => {
    expect(matches('true', { get broken() { throw new Error('x') } })).toBe(false)
    expect(matches('true', () => {})).toBe(false)
  })

  it('has a limit for the length', () => {
    expect(matches('1'.padEnd(MAX_EXPRESSION_LENGTH))).toBe(true)
    expect(() => compileEventExpression('1'.padEnd(MAX_EXPRESSION_LENGTH + 1))).toThrow(`Longer than ${MAX_EXPRESSION_LENGTH} characters`)
  })

  it.each<[string, (n: number) => string]>([
    ['!', n => `${'!'.repeat(n)}1`],
    ['( )', n => `${'('.repeat(n)}1${')'.repeat(n)}`],
    ['[ ]', n => `${'['.repeat(n)}${']'.repeat(n)}`],
    ['||', n => Array(n).fill('0').join('||')],
    ['.', n => `event${'.a'.repeat(n)}`],
    ['? :', n => `${'0?0:'.repeat(n)}1`],
  ])('has a limit for the nesting of %s', (_name, nested) => {
    expect(() => compileEventExpression(nested(MAX_EXPRESSION_DEPTH - 2))).not.toThrow()
    expect(() => compileEventExpression(nested(MAX_EXPRESSION_DEPTH + 1))).toThrow(/at position \d+$/)
    expect(() => compileEventExpression(nested(990))).toThrow(/at position \d+$/)
  })

  it('does not match when it would read too much data', () => {
    const text = 'a'.repeat(1_000_000)
    expect(matches("event.text.includes('b') === false", { text })).toBe(true)
    // A long search text, a long text converted many times, a long text searched many times.
    expect(matches('event.text.includes(event.part) === false', { text, part: `${'a'.repeat(5_000)}b${'a'.repeat(5_000)}` })).toBe(false)
    expect(matches(`${Array(MAX_EVALUATION_COST / 1_000_000 + 1).fill('event.text == 1').join('||')} || true`, { text })).toBe(false)
    expect(matches(`event.text.length === 1000000 && (${Array(MAX_EVALUATION_COST / 1_000_000 + 1).fill("event.text.includes('b')").join('||')} || true)`, { text })).toBe(false)
  })
})
