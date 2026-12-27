/**
 * The `when` expression of an umbilical filter: a subset of JavaScript with
 * JavaScript's meaning, over one name, `event`.
 *
 * The expression comes from an agent file and is checked in the main process,
 * so no JavaScript engine runs it. acorn parses it, every node type outside the
 * list below is refused, and the functions built from the tree read a JSON copy
 * of the event. A value of the expression is therefore always JSON data or
 * undefined, never a function or an object of the runtime.
 */

import { parseExpressionAt, type CallExpression, type Expression, type Literal, type MemberExpression, type PrivateIdentifier, type SpreadElement, type Super } from 'acorn'

/** Longest expression, in characters. */
export const MAX_EXPRESSION_LENGTH = 4_000
/** Deepest nesting. A chain of `||` or `&&` nests one level per operator. */
export const MAX_EXPRESSION_DEPTH = 250
/** Characters and list entries one evaluation may read. */
export const MAX_EVALUATION_COST = 20_000_000

type Node = Expression | SpreadElement | PrivateIdentifier | Super

/** The event copy and what the evaluation has read so far. */
interface Run { event: unknown; cost: number }
type Eval = (run: Run) => unknown

/** The value of `a?.b` inside its chain when `a` is null or undefined. */
const SKIPPED = Symbol('skipped')

function fail(problem: string, position: number): never {
  throw new Error(`${problem} at position ${position + 1}`)
}

function spend(run: Run, cost: number): void {
  run.cost += cost
  if (run.cost > MAX_EVALUATION_COST) throw new Error('The expression reads too much data')
}

function isObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null
}

/**
 * Before an operator reads all of `value` or converts it. The text of a list or object is never
 * built: its cost grows with the nesting, not only with the size.
 */
function spendOnConversion(run: Run, value: unknown): void {
  if (isObject(value)) throw new Error('A list or object cannot be converted')
  spend(run, typeof value === 'string' ? value.length : 1)
}

/** An own property of JSON data; nothing is read from a prototype. */
function read(object: unknown, key: unknown): unknown {
  if (object === null || object === undefined) throw new Error('Cannot read a property of null or undefined')
  if (typeof key !== 'string' && typeof key !== 'number') throw new Error('A property name must be a string or a number')
  return Object.hasOwn(Object(object), key) ? (object as Record<string | number, unknown>)[key] : undefined
}

const UNARY = new Map<string, (value: unknown) => unknown>([
  ['!', v => !v],
  ['-', v => -(v as number)],
  ['typeof', v => typeof v],
])

/** Any value: JavaScript converts the operands, TypeScript allows that for `==` and `<` only on one type. */
type Comparable = string
const BINARY = new Map<string, (left: Comparable, right: Comparable) => boolean>([
  ['===', (l, r) => l === r],
  ['!==', (l, r) => l !== r],
  ['==', (l, r) => l == r],
  ['!=', (l, r) => l != r],
  ['<', (l, r) => l < r],
  ['<=', (l, r) => l <= r],
  ['>', (l, r) => l > r],
  ['>=', (l, r) => l >= r],
])

/** These compare two objects, or an object with null or undefined, without a conversion. */
const LOOSE_EQUALITY = new Set(['==', '!='])
const STRICT_EQUALITY = new Set(['===', '!=='])

/** Before `operator` compares `left` and `right`. */
function spendOnComparison(run: Run, operator: string, left: unknown, right: unknown): void {
  const byIdentity = STRICT_EQUALITY.has(operator)
    ? isObject(left) || isObject(right)
    : LOOSE_EQUALITY.has(operator) && (isObject(left) ? isObject(right) || right == null : left == null)
  if (byIdentity) return
  spendOnConversion(run, left)
  spendOnConversion(run, right)
}

const LOGICAL = new Map<string, (left: Eval, right: Eval) => Eval>([
  ['&&', (l, r) => run => l(run) && r(run)],
  ['||', (l, r) => run => l(run) || r(run)],
  ['??', (l, r) => run => l(run) ?? r(run)],
])

type Search = (text: string, part: string, position?: number) => unknown
const STRING_SEARCH = new Map<string, Search>([
  ['startsWith', (s, part, at) => s.startsWith(part, at)],
  ['endsWith', (s, part, at) => s.endsWith(part, at)],
  ['includes', (s, part, at) => s.includes(part, at)],
  ['indexOf', (s, part, at) => s.indexOf(part, at)],
])
const STRING_FORM = new Map<string, (text: string) => string>([
  ['toLowerCase', s => s.toLowerCase()],
  ['toUpperCase', s => s.toUpperCase()],
  ['trim', s => s.trim()],
])
const LIST_SEARCH = new Map<string, (list: unknown[], entry: unknown, position?: number) => unknown>([
  ['includes', (list, entry, at) => list.includes(entry, at)],
  ['indexOf', (list, entry, at) => at === undefined ? list.indexOf(entry) : list.indexOf(entry, at)],
])

/** `name` on `target`, a string or an array, with checked arguments. */
function call(run: Run, name: string, target: unknown, args: unknown[]): unknown {
  const [first, position] = args
  if (position !== undefined && typeof position !== 'number') throw new Error(`The position of ${name} must be a number`)
  if (typeof target === 'string') {
    const form = STRING_FORM.get(name)
    if (form) {
      spend(run, target.length)
      return form(target)
    }
    const search = STRING_SEARCH.get(name)
    if (search && typeof first === 'string') {
      // V8 compares a search text of more than 250 characters many times over.
      spend(run, target.length * (first.length > 250 ? first.length / 25 : 1))
      return search(target, first, position)
    }
  }
  const search = LIST_SEARCH.get(name)
  if (search && Array.isArray(target)) {
    spend(run, target.length * (typeof first === 'string' ? 1 + first.length : 1))
    return search(target, first, position)
  }
  throw new Error(`${name} cannot be called here`)
}

function buildCall(node: CallExpression, depth: number): Eval {
  const { callee } = node
  if (node.optional || callee.type !== 'MemberExpression' || callee.computed || callee.property.type !== 'Identifier') {
    return fail('Unsupported call', node.start)
  }
  const { name } = callee.property
  const isForm = STRING_FORM.has(name)
  if (!isForm && !STRING_SEARCH.has(name)) fail(`Unsupported method "${name}"`, callee.property.start)
  const [least, most] = isForm ? [0, 0] : [1, 2]
  if (node.arguments.length < least || node.arguments.length > most) fail(`Wrong number of arguments for "${name}"`, callee.property.start)
  const target = build(callee.object, depth)
  const args: Eval[] = node.arguments.map(arg => build(arg, depth))
  return run => {
    const value = target(run)
    if (value === SKIPPED || (callee.optional && (value === null || value === undefined))) return SKIPPED
    return call(run, name, value, args.map(arg => arg(run)))
  }
}

function buildMember(node: MemberExpression, depth: number): Eval {
  const object = build(node.object, depth)
  const { property } = node
  const key: Eval = !node.computed && property.type === 'Identifier' ? () => property.name : build(property, depth)
  return run => {
    const value = object(run)
    if (value === SKIPPED || (node.optional && (value === null || value === undefined))) return SKIPPED
    return read(value, key(run))
  }
}

function buildLiteral(node: Literal): Eval {
  const { value } = node
  if (node.regex) fail('Unsupported regular expression', node.start)
  if (node.bigint) fail('Unsupported BigInt', node.start)
  return () => value
}

function build(node: Node, parentDepth: number): Eval {
  const depth = parentDepth + 1
  if (depth > MAX_EXPRESSION_DEPTH) fail(`Nested more than ${MAX_EXPRESSION_DEPTH} levels deep`, node.start)
  switch (node.type) {
    case 'Literal': return buildLiteral(node)
    case 'MemberExpression': return buildMember(node, depth)
    case 'CallExpression': return buildCall(node, depth)
    case 'ParenthesizedExpression': return build(node.expression, depth)
    case 'Identifier':
      if (node.name === 'event') return run => run.event
      if (node.name === 'undefined') return () => undefined
      return fail(`Unknown name "${node.name}" (only "event" is available)`, node.start)
    case 'ChainExpression': {
      const chain = build(node.expression, depth)
      return run => {
        const value = chain(run)
        return value === SKIPPED ? undefined : value
      }
    }
    case 'ArrayExpression': {
      const entries: Eval[] = node.elements.map(entry => entry ? build(entry, depth) : fail('Unsupported empty list entry', node.start))
      return run => entries.map(entry => entry(run))
    }
    case 'UnaryExpression': {
      const apply = UNARY.get(node.operator) ?? fail(`Unsupported operator "${node.operator}"`, node.start)
      const argument = build(node.argument, depth)
      return run => {
        const value = argument(run)
        if (node.operator === '-') spendOnConversion(run, value)
        return apply(value)
      }
    }
    case 'BinaryExpression': {
      const apply = BINARY.get(node.operator) ?? fail(`Unsupported operator "${node.operator}"`, node.start)
      const left = build(node.left, depth)
      const right = build(node.right, depth)
      return run => {
        const l = left(run), r = right(run)
        spendOnComparison(run, node.operator, l, r)
        return apply(l as Comparable, r as Comparable)
      }
    }
    case 'LogicalExpression':
      return LOGICAL.get(node.operator)!(build(node.left, depth), build(node.right, depth))
    case 'ConditionalExpression': {
      const test = build(node.test, depth)
      const yes = build(node.consequent, depth)
      const no = build(node.alternate, depth)
      return run => test(run) ? yes(run) : no(run)
    }
    default:
      return fail(`Unsupported ${node.type.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()}`, node.start)
  }
}

function parse(source: string): Expression {
  if (source.length > MAX_EXPRESSION_LENGTH) throw new Error(`Longer than ${MAX_EXPRESSION_LENGTH} characters`)
  let node: Expression
  try {
    node = parseExpressionAt(source, 0, { ecmaVersion: 'latest', preserveParens: true })
  } catch (error) {
    const { message, pos } = error as Error & { pos?: number }
    if (pos === undefined) throw error
    fail(message.replace(/ \(\d+:\d+\)$/, ''), pos)
  }
  const rest = source.slice(node.end).search(/\S/)
  if (rest !== -1) fail('Unexpected text after the expression', node.end + rest)
  return node
}

/**
 * Compile `source` into a predicate over an event. Throws an error that names
 * the position and what is not supported there. The predicate never throws: an
 * error during evaluation means no match.
 */
export function compileEventExpression(source: string): (event: unknown) => boolean {
  const evaluate = build(parse(source), 0)
  return event => {
    try {
      return Boolean(evaluate({ event: JSON.parse(JSON.stringify(event)), cost: 0 }))
    } catch {
      return false
    }
  }
}
