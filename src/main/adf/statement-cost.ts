/**
 * Decides from its bytecode whether db_execute runs a write statement right
 * here, on the event loop. When in doubt it does not: the statement is then
 * tried out in another process (db-trial.ts), which takes some 20 ms and the
 * time to copy its tables, and measures instead of guessing. The rules:
 *
 * 1. Without a loop a statement is quick, however large its tables: VALUES,
 *    upserts, and writes by primary key.
 * 2. No loop may be inside another, and what they all go over must be small.
 *    The rows with one key of an index, or a range of keys, count as a tenth
 *    of the table.
 * 3. The same holds for the triggers and foreign-key actions it sets off, where
 *    one key counts as nothing: the children of one parent. If they are set off
 *    in a loop, they must have no other loop.
 *
 * Not covered, and as slow as SQLite is: text made to be slow to search or that
 * doubles itself, a very long JSON column, a parent with very many children.
 */

export interface Opcode { addr: number; opcode: string; p1: number; p2: number; p4: string | null; p5: number }
export interface TableSize { rows: number; bytes: number }
export interface StatementInputs {
  /** The statement, and the SQL of the tables, views and triggers it involves. */
  text: string
  params: unknown[]
  /** Size of the table with this root page, or with this index. Null for the tables of SQLite itself. */
  table: (rootPage: number) => TableSize | null
  fileBytes: number
}

/** What a statement may go over: some 100 ms. */
export const MAX_ROWS = 100_000
export const MAX_BYTES = 64 * 1024 * 1024
/** Rows, if each of them sets off triggers or changes an FTS or vector table. */
const MAX_ROWS_WITH_TRIGGERS = 2000
const MAX_JSON_BYTES = 256 * 1024

/** Functions that make a value of any size out of a number, and those that check the whole file. */
const SLOW_FUNCTION = /\b(randomblob|zeroblob)\b(?!\s*\(\s*\d{1,5}\s*\))|\b(printf|format)\b[^]*%[^a-z%]*(\*|\d{5})|pragma_\w+_check/i
/** Commands to an FTS table that go through all of it. */
const FTS_COMMAND = /^(rebuild|optimize|integrity-check|delete-all|merge(=.*)?)$/i

export function runsInPlace(program: Opcode[], { text, params, table, fileBytes }: StatementInputs): boolean {
  const values = params.flatMap((p) => (p && typeof p === 'object' && !ArrayBuffer.isView(p) ? Object.values(p) : [p]))
  for (const op of program) if (op.opcode === 'String8') values.push(op.p4)
  let given = 0
  for (const v of values) given += typeof v === 'string' ? v.length : ArrayBuffer.isView(v) ? v.byteLength : 0
  const isCommand = program.some((op) => op.opcode === 'VUpdate') && values.some((v) => typeof v === 'string' && FTS_COMMAND.test(v))
  if (isCommand || SLOW_FUNCTION.test(text)) return false

  const readsJson = /\bjson_(each|tree)\b/i.test(text)
  // How many rows a search in an FTS or vector table finds is not known.
  const virtualTable = (plan: string | null): TableSize =>
    readsJson && !plan ? { rows: 0, bytes: given <= MAX_JSON_BYTES ? 0 : Infinity } : { rows: MAX_ROWS / 2, bytes: 2 * fileBytes }
  const loops: Loop[] = []
  for (const [i, ops] of programs(program).entries()) {
    const found = findLoops(ops, table, virtualTable)
    if (!found || found.some((a) => found.some((b) => a !== b && a.from <= b.from && a.to >= b.to))) return false
    for (const loop of found) loops.push(i > 0 && loop.oneKey ? { ...loop, over: NOTHING } : { ...loop, scansInTrigger: i > 0 })
  }
  const setsOffOthers = loops.some((loop) => loop.body.includes('Program'))
  if (setsOffOthers && loops.some((loop) => loop.scansInTrigger)) return false
  const maxRows = setsOffOthers || loops.some((loop) => loop.body.includes('VUpdate')) ? MAX_ROWS_WITH_TRIGGERS : MAX_ROWS
  const total = (of: keyof TableSize): number => loops.reduce((sum, loop) => sum + loop.over[of] / (loop.oneKey ? 10 : 1), 0)
  const rows = total('rows')
  return rows <= maxRows && total('bytes') <= MAX_BYTES && (rows === 0 || rows * given <= MAX_BYTES)
}

/** The statement, then each trigger and foreign-key action: EXPLAIN lists them one after the other, each from address 0. */
function programs(program: Opcode[]): Opcode[][] {
  const parts: Opcode[][] = []
  for (const op of program) {
    if (op.addr === 0) parts.push([])
    parts[parts.length - 1].push(op)
  }
  return parts
}

/** `over`: what it goes through. `oneKey`: only the rows with one key of an index. */
interface Loop { from: number; to: number; body: string[]; over: TableSize; oneKey: boolean; scansInTrigger?: boolean }
const NOTHING: TableSize = { rows: 0, bytes: 0 }

/** The loops of one program, which are where its code goes back. Null when this cannot tell. */
function findLoops(ops: Opcode[], table: StatementInputs['table'], virtualTable: (plan: string | null) => TableSize): Loop[] | null {
  const loops: Loop[] = []
  const add = (from: number, to: number, over: TableSize | null, oneKey = false): void => {
    if (over) loops.push({ from, to, body: ops.slice(from, to).map((op) => op.opcode), over, oneKey })
  }
  for (const { opcode, addr, p1, p2 } of ops) {
    if (opcode === 'Gosub') return null
    if (opcode === 'Count') add(addr, addr, table(ops.find((op) => op.opcode === 'OpenRead' && op.p1 === p1)!.p2))
    if (opcode === 'Goto' && p2 < addr) {
      // Over rows put together before. The last instruction goes back to the first, once. Anything else is a recursion.
      if (/^(Yield|RowSetRead)$/.test(ops[p2].opcode)) add(p2, addr, NOTHING)
      else if (addr !== ops.length - 1 || p2 !== 1) return null
    }
    if (!/^(Next|Prev|SorterNext|VNext)$/.test(opcode) || neverRepeats(ops, p2, addr)) continue
    const uses = ops.filter((op) => op.p1 === p1 && /^(Open|SorterOpen|VFilter|IdxG[TE]$)/.test(op.opcode))
    if (opcode === 'VNext') {
      const plan = uses.find((op) => op.opcode === 'VFilter')!.p4
      if (plan !== '=' && !plan?.startsWith('2!')) add(p2, addr, virtualTable(plan)) // These look for one row, in FTS5 and vec0.
      continue
    }
    // Numbers of cursors are used again: it is the one opened last before the loop, or at the end, where Init goes first.
    const opens = uses.filter((op) => op.opcode.includes('Open'))
    const open = opens.filter((op) => op.addr < p2).pop() ?? opens.pop()
    const isTable = open?.opcode === 'OpenRead' || open?.opcode === 'OpenWrite'
    add(p2, addr, isTable ? table(open.p2) : NOTHING, uses.some((op) => op.opcode.startsWith('IdxG') && op.addr >= p2 && op.addr < addr))
  }
  return loops
}

/** max(id) leaves at the first row, and the children of a new parent are only looked at while a foreign key is violated. */
function neverRepeats(ops: Opcode[], from: number, to: number): boolean {
  const leaves = ops[to - 1].opcode === 'Goto' && !ops.slice(from, to).some((op) => op.p2 === to && !/^(Rowid|Column|AggStep)$/.test(op.opcode))
  return leaves || ops.some((op) => op.opcode === 'FkIfZero' && op.addr < from && op.p2 > to)
}
