/**
 * Decides from its bytecode whether db_execute runs a write statement right
 * here, on the event loop. When in doubt it does not: the statement is then
 * tried out in another process (db-trial.ts), which takes some 20 ms and the
 * time to copy its tables, and measures instead of guessing. The rules:
 *
 * 1. Without a loop a statement is quick, however large its tables: VALUES,
 *    upserts, and writes by primary key.
 * 2. What its loops go over must be small. A loop inside others counts as often
 *    as they can repeat it at most. A recursion, or what this cannot tell, is not
 *    small. The same holds for the triggers and foreign-key actions it sets off.
 * 3. A loop by itself over the rows with one key of an index, or a range of
 *    keys, counts as a tenth of the table, and in a trigger or foreign-key
 *    action, where it finds the children of one parent, as nothing.
 *
 * Not covered: text that is slow to search or doubles itself, a very long JSON
 * column, a parent with very many children.
 */

export interface Opcode { addr: number; opcode: string; p1: number; p2: number; p4: string | null; p5: number }
export interface Size { rows: number; bytes: number }
export interface StatementInputs {
  /** The statement, and the SQL of the tables, views and triggers it involves. */
  text: string
  params: unknown[]
  /** Size of the table with this root page, or with this index: an upper bound. */
  table: (rootPage: number) => Size & { ofSqlite: boolean }
  /** Size of the FTS, vector and other virtual tables it names. A search in them cannot find more. */
  virtualTables: () => Size
}
export const UNKNOWN: Size = { rows: 1e15, bytes: 1e15 } // Infinity times 0 would not be 0.
const NOTHING: Size = { rows: 0, bytes: 0 }

/** What a statement may go over: some 100 ms. */
export const MAX_ROWS = 100_000
export const MAX_BYTES = 64 * 1024 * 1024
/** Rows, if each of them sets off triggers or changes an FTS or vector table. */
const MAX_ROWS_WITH_TRIGGERS = 2000
const MAX_JSON_BYTES = 256 * 1024
/** A guess: indexes are made for keys with few rows, and even 400,000 with one key took no more than 0.2 s. */
const ONE_KEY_PART = 0.1
/** Fetching the row of a hit takes longer than going on to the next row of a table. */
const ROWS_PER_HIT = 2

/** They make a value of any size out of a number, or check the whole file. */
const SLOW_FUNCTION = /\b(randomblob|zeroblob)\b(?!\s*\(\s*\d{1,5}\s*\))|\b(printf|format)\b[^]*%[^a-z%]*(\*|\d{5})|pragma_\w+_check/i
/** Commands to an FTS table that go through all of it. */
const FTS_COMMAND = /^(rebuild|optimize|integrity-check|delete-all|merge(=.*)?)$/i

export function runsInPlace(program: Opcode[], { text, params, table, virtualTables }: StatementInputs): boolean {
  const values = params.flatMap((p) => (p && typeof p === 'object' && !ArrayBuffer.isView(p) ? Object.values(p) : [p]))
  for (const op of program) if (op.opcode === 'String8') values.push(op.p4)
  const given = values.reduce<number>((n, v) => n + (typeof v === 'string' ? v.length : ArrayBuffer.isView(v) ? v.byteLength : 0), 0)
  const isCommand = program.some((op) => op.opcode === 'VUpdate') && values.some((v) => typeof v === 'string' && FTS_COMMAND.test(v))
  const readsJson = /\bjson_(each|tree)\b/i.test(text) && !/\busing\s+(fts[34]|rtree)\b/i.test(text) // These have no plan either.
  if (isCommand || SLOW_FUNCTION.test(text) || (readsJson && given > MAX_JSON_BYTES)) return false
  const virtualTable = (plan: string | null): Size => (readsJson && plan === null ? UNKNOWN : virtualTables())
  // EXPLAIN lists the statement, then each trigger and foreign-key action, each from address 0.
  const starts = program.flatMap((op, i) => (op.addr === 0 ? [i] : []))
  const parts = starts.map((start, i) => addUp(program.slice(start, starts[i + 1]), i > 0, table, virtualTable))
  const calls = parts.reduce((n, part) => n * part.calls, 1)
  const [rows, bytes] = (['rows', 'bytes'] as const).map((of) => parts.reduce((sum, part, i) => sum + part[of] * (i > 0 ? calls : 1), 0))
  return rows <= (calls > 1 ? MAX_ROWS_WITH_TRIGGERS : MAX_ROWS) && bytes <= MAX_BYTES && rows * given <= MAX_BYTES
}

interface Range { from: number; to: number }
/** `size` is an upper bound, null for rows put together before; `alone` is what the loop counts as by itself. */
interface Loop extends Range { size: Size | null; alone: Size }

/** What the loops of one program go over, and how often they set off others or change an FTS or vector table, at most. */
function addUp(ops: Opcode[], isTrigger: boolean, table: StatementInputs['table'], virtualTable: (plan: string | null) => Size): Size & { calls: number } {
  const loops = findLoops(ops, isTrigger, table, virtualTable)
  if (!loops) return { ...UNKNOWN, calls: 1 }
  const onces = ops.filter((op) => op.opcode === 'Once').map((op) => ({ from: op.addr, to: op.p2 }))
  const subroutines = ops.filter((op) => op.opcode === 'Gosub').map(({ addr, p1, p2 }) =>
    ({ call: { from: addr, to: addr }, from: p2, to: ops.filter((op) => op.opcode === 'Return' && op.p1 === p1).pop()!.addr }))
  const holds = (a: Range, b: Range): boolean => a.from <= b.from && a.to >= b.to
  /** The loops that repeat this, or can call a subroutine it is in. */
  const around = (it: Range): Loop[] => loops.filter((loop) => (loop.from !== it.from || loop.to !== it.to)
    && (holds(loop, it) || (subroutines.some((s) => holds(s, it)) && subroutines.some((s) => holds(loop, s.call))))
    && onces.every((once) => !holds(once, it) || holds(once, loop)))
  const runs = (list: Loop[]): number => list.reduce((n, loop) => n * ((loop.size ?? UNKNOWN).rows + 1), 1)

  let sum = NOTHING
  let before = { rows: 1, bytes: 0 } // What one instruction can have put together in the loops so far.
  for (const loop of loops.sort((a, b) => a.from - b.from)) {
    const adds = ops.filter((op) => op.addr < loop.from && /^(Yield|RowSetAdd|(Idx|Sorter)?Insert)$/.test(op.opcode)).length
    loop.size ??= adds > 0 ? { rows: adds * before.rows, bytes: adds * before.bytes } : UNKNOWN
    const chain = [loop, ...around(loop)]
    const rows = runs(chain)
    const bytes = chain.reduce((n, { size }) => n + (size ?? UNKNOWN).bytes * (rows / ((size ?? UNKNOWN).rows + 1)), 0)
    before = { rows: before.rows + rows, bytes: before.bytes + bytes }
    const counted = chain.length > 1 ? { rows, bytes } : loop.alone
    sum = { rows: sum.rows + counted.rows, bytes: sum.bytes + counted.bytes }
  }
  const changes = ops.filter((op) => op.opcode === 'Program' || op.opcode === 'VUpdate').map((op) => around({ from: op.addr, to: op.addr }))
  return { ...sum, calls: Math.max(1, ...changes.map((list) => (list.length > 0 ? 1 + runs(list) : 1))) }
}

/** The loops of one program, which are where its code goes back. Null when this cannot tell. */
function findLoops(ops: Opcode[], isTrigger: boolean, table: StatementInputs['table'], virtualTable: (plan: string | null) => Size): Loop[] | null {
  const loops: Loop[] = []
  for (const { opcode, addr, p1, p2 } of ops) {
    const from = opcode === 'Count' ? addr - 1 : p2
    // The last instruction goes back to the first, once. And a jump to a Return leaves a subroutine.
    if (from >= addr || (opcode === 'Goto' && p2 === 1 && addr === ops.length - 1) || ops[from]?.opcode === 'Return') continue
    const overGathered = opcode === 'Goto' && /^(Yield|RowSetRead)$/.test(ops[p2].opcode)
    if (!overGathered && /^(Goto|If|IsNull$|NotNull$|Eq$|Ne$|L[te]$|G[te]$|Jump$)/.test(opcode)) return null // A recursion, for one.
    if (!overGathered && (!/^(Next|Prev|SorterNext|VNext|Count)$/.test(opcode) || neverRepeats(ops, from, addr))) continue
    const loop: Loop = { from, to: addr, size: null, alone: NOTHING }
    const uses = ops.filter((op) => !overGathered && op.p1 === p1 && /open|^VFilter$|^IdxG[TE]$/i.test(op.opcode))
    // Numbers of cursors are used again: it is the one opened last before the loop, or at the end, where Init goes first.
    const opens = uses.filter((op) => /open/i.test(op.opcode))
    const open = opens.filter((op) => op.addr <= from).pop() ?? opens.pop()
    if (opcode === 'VNext') {
      const plan = uses.find((op) => op.opcode === 'VFilter')!.p4
      if (plan === '=' || plan?.startsWith('2!')) continue // For one row, in FTS5 and vec0.
      const { rows, bytes } = virtualTable(plan)
      loop.size = { rows: rows * ROWS_PER_HIT, bytes }
      if (rows < UNKNOWN.rows) loop.alone = loop.size // Not JSON.
    } else if (open && /^(OpenRead|OpenWrite|ReopenIdx)$/.test(open.opcode)) {
      const { ofSqlite, rows, bytes } = table(open.p2)
      const oneKey = uses.some((op) => op.opcode.startsWith('IdxG') && op.addr >= from && op.addr < addr)
      const part = ofSqlite || (oneKey && isTrigger) ? 0 : oneKey ? ONE_KEY_PART : 1
      Object.assign(loop, { size: { rows, bytes }, alone: { rows: rows * part, bytes: bytes * part } })
    }
    loops.push(loop)
  }
  return loops
}

/** max(id) leaves at the first row, and the children of a new parent are only looked at while a foreign key is violated. */
function neverRepeats(ops: Opcode[], from: number, to: number): boolean {
  const leaves = ops[to - 1].opcode === 'Goto' && !ops.slice(from, to).some((op) => op.p2 === to && !/^(Rowid|Column|AggStep)$/.test(op.opcode))
  return leaves || ops.some((op) => op.opcode === 'FkIfZero' && op.addr < from && op.p2 > to)
}
