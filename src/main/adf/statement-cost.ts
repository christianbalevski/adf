/**
 * Decides from its bytecode whether a write statement is certain to be quick,
 * so db_execute can run it on the event loop. Anything not understood counts
 * as slow, which costs time (see db-trial.ts) and is never wrong.
 *
 * What makes the bound hold: only opcodes and functions listed here, every
 * jump backwards is a loop over something countable, and no jump into another
 * part of the program (Gosub, trigger and foreign-key subprograms).
 */

export interface Opcode {
  addr: number
  opcode: string
  p1: number
  p2: number
  p4: string | null
  p5: number
}

export interface CostInputs {
  sql: string
  params: unknown[]
  /** SQL of the tables and views involved: defaults, checks and generated columns run with a write. */
  ddl: string
  virtualTables: string[]
  /** Upper bounds for one pass over the table with this root page (or the table of this index). Null: unknown. */
  scan: (rootPage: number) => { rows: number; bytes: number } | null
}

/** About 10 ms of opcodes. */
const MAX_STEPS = 300_000
/** About 15 ms of reading, or of work on strings. */
const MAX_BYTES = 32 * 1024 * 1024
/** One row into an FTS or vector index, in opcodes. */
const VTAB_WRITE_STEPS = 2000

const words = (list: string): Set<string> => new Set(list.trim().split(/\s+/))

/** No loop inside, and P2 is not a jump. */
const PLAIN = words(`Add AddImm Affinity AggFinal AggStep And BeginSubrtn BitAnd BitNot BitOr Blob Cast Clear Close CollSeq
  Column Concat Copy Count CreateBtree DeferredSeek Delete Destroy Divide DropIndex DropTable DropTrigger EndCoroutine Expire
  FinishSeek FkCheck FkCounter Function Halt HaltIfNull IdxDelete IdxInsert IdxRowid Insert Int64 IntCopy Integer IsTrue
  JournalMode MakeRecord MemMax Move Multiply NewRowid Noop Not Null NullRow OpenAutoindex OpenEphemeral OpenPseudo OpenRead OpenWrite Or
  ParseSchema PureFunc ReadCookie Real RealAffinity Remainder ReopenIdx ResultRow Return RowData RowSetAdd Rowid SCopy Sequence
  SetCookie ShiftLeft ShiftRight SoftNull SorterData SorterInsert SorterOpen String String8 Subtract Transaction VBegin VColumn
  VCreate VDestroy VOpen VUpdate Variable ZeroOrNull`)

/** P2 is where it goes. Forwards is fine; backwards only as below. */
const JUMPS = words(`DecrJumpZero ElseEq Eq FkIfZero Found Ge Goto Gt IdxGE IdxGT IdxLE IdxLT If IfNot IfNotOpen IfNotZero
  IfNullRow IfPos Init InitCoroutine IsNull IsType Last Le Lt MustBeInt Ne Next NoConflict NotExists NotFound NotNull Once Prev
  Rewind RowSetRead SeekGE SeekGT SeekLE SeekLT SeekRowid Sort SorterNext SorterSort VFilter VNext Yield`)

/** Advance a cursor and go back to the top of its loop. */
const ADVANCES = words('Next Prev SorterNext VNext')

/** Linear in their arguments, with a result no larger than those. */
const SHRINKING = words(`abs avg changes coalesce count date datetime ifnull iif json json_array_length json_extract json_type
  json_valid julianday last_insert_rowid length lower ltrim max min nullif octet_length random randomblob round rtrim sign
  substr substring sum time timediff total total_changes trim typeof unicode unixepoch upper vec_bit vec_f32 vec_int8 -> ->>`)

/** Linear, with a result up to this many times the size of all arguments together. */
const GROWING: Record<string, number> = {
  char: 4, concat: 1, concat_ws: 1, hex: 2, json_array: 8, json_insert: 8, json_object: 8, json_patch: 1, json_quote: 8,
  json_remove: 1, json_replace: 8, json_set: 8, quote: 2, strftime: 16, unhex: 1,
}

/** Whether `program` (the rows of EXPLAIN) is certain to finish within a few tens of milliseconds. */
export function isQuick(program: Opcode[], input: CostInputs): boolean {
  // Every part after the first is a subprogram, and starts over at address 0.
  if (program.some((op, i) => op.addr !== i || !(PLAIN.has(op.opcode) || JUMPS.has(op.opcode)))) return false

  const sql = input.sql.toLowerCase()
  const text = `${sql}\n${input.ddl.toLowerCase()}`
  // Its argument is the size. Fine as a small constant, as in the usual hex(randomblob(16)) id.
  if (count(text, /randomblob/g) !== count(text, /\brandomblob\s*\(\s*\d{1,4}\s*\)/g)) return false
  // An FTS table named a second time is a command: 'rebuild', 'optimize'.
  if (program.some((op) => op.opcode === 'VUpdate')) {
    const named = input.virtualTables.map((name) => sql.split(name.toLowerCase()).length - 1)
    if (!named.includes(1) || named.some((n) => n > 1)) return false
  }

  const inputBytes = sql.length + bytesOf(input.params)
  const maxArgs = count(text, /,/g) + 1
  let growth = 1
  for (const op of program) {
    if (op.opcode === 'Concat') growth *= 2
    if (!['Function', 'PureFunc', 'AggStep'].includes(op.opcode)) continue
    const [, name, args] = op.p4?.match(/^(.*)\((-?\d+)\)$/) ?? []
    if (SHRINKING.has(name)) continue
    if (!Object.hasOwn(GROWING, name)) return false
    growth *= GROWING[name] * (Number(args) < 0 ? maxArgs : Math.max(1, Number(args)))
  }
  const valueBytes = (inputBytes + 64) * growth

  const loops: Array<{ from: number; to: number; top: Opcode; rounds?: number }> = []
  const targets = new Set(program.filter((op) => JUMPS.has(op.opcode)).map((op) => op.p2))
  const bodies = new Map<number, { from: number; to: number }>()
  for (const op of program) {
    if (op.opcode === 'InitCoroutine') {
      if (op.p2 <= op.addr || bodies.has(op.p1)) return false
      bodies.set(op.p1, { from: op.addr + 1, to: op.p2 - 1 })
    }
    if (!JUMPS.has(op.opcode) || op.p2 === 0 || op.p2 > op.addr) continue
    // max(rowid) looks at one row: it leaves its loop before the end of it.
    if (ADVANCES.has(op.opcode) && program[op.addr - 1].opcode === 'Goto' && !targets.has(op.addr)) continue
    if (ADVANCES.has(op.opcode)) loops.push({ from: op.p2, to: op.addr, top: op })
    else if (op.opcode !== 'Goto') return false
    else if (['Yield', 'RowSetRead'].includes(program[op.p2].opcode)) loops.push({ from: op.p2, to: op.addr, top: program[op.p2] })
    // The last instruction goes back to the first, once.
    else if (op.addr !== program.length - 1 || op.p2 !== 1) return false
  }

  /** How often the instruction runs at most: the product of the loops around it. */
  const runs = (addr: number): number => loops.reduce((n, l) => (addr >= l.from && addr <= l.to ? n * rounds(l) : n), 1)
  const runsOf = (names: string[], cursor: number, from = 0, to = Infinity): number =>
    program.reduce((n, op) => (names.includes(op.opcode) && op.p1 === cursor && op.addr >= from && op.addr <= to ? n + runs(op.addr) : n), 0)
  const rounds = (loop: (typeof loops)[number]): number => {
    if (loop.rounds !== undefined) return loop.rounds
    loop.rounds = Infinity // While it is worked out: a loop that feeds itself is a recursion.
    return (loop.rounds = 1 + items(loop.top))
  }
  const items = ({ opcode, p1 }: Opcode): number => {
    if (opcode === 'RowSetRead') return runsOf(['RowSetAdd'], p1)
    if (opcode === 'Yield') {
      const body = bodies.get(p1)
      return body ? runsOf(['Yield'], p1, body.from, body.to) : Infinity
    }
    if (opcode === 'VNext') {
      const filters = program.filter((op) => op.opcode === 'VFilter' && op.p1 === p1)
      return filters.every(isPointLookup) ? 1 : inputBytes / 2
    }
    let rows = 0
    for (const op of program) {
      if (op.p1 !== p1) continue
      if (op.opcode === 'OpenRead' || op.opcode === 'OpenWrite') rows += input.scan(op.p2)?.rows ?? Infinity
      else if (op.opcode === 'ReopenIdx' || op.opcode === 'OpenPseudo') return Infinity
      else if (['OpenEphemeral', 'OpenAutoindex', 'SorterOpen'].includes(op.opcode)) rows += runsOf(['Insert', 'IdxInsert', 'SorterInsert'], p1)
    }
    return rows
  }

  // A search in a virtual table: only a row by its id, or json_each over what the statement was given.
  if (program.some((op) => op.opcode === 'VFilter' && !isPointLookup(op))) {
    const scans = program.filter((op) => op.opcode === 'VFilter')
    if (scans.length !== count(sql, /\bjson_each\s*\(/g)) return false
    if (program.some((op) => op.opcode === 'OpenRead' && input.scan(op.p2)?.bytes !== 0)) return false
    // From column 8 on, each row returns the whole input again.
    if (program.some((op) => op.opcode === 'VColumn' && op.p2 >= 8)) return false
  }

  let steps = 0
  let bytes = 0
  for (const op of program) {
    const n = runs(op.addr)
    steps += n * (op.opcode === 'VUpdate' ? VTAB_WRITE_STEPS : 1)
    if (['Function', 'PureFunc', 'AggStep', 'Concat', 'VFilter'].includes(op.opcode)) bytes += n * valueBytes
    if (op.opcode === 'OpenRead' || op.opcode === 'OpenWrite') {
      // Passes over this table: as often as its loops start, or it is counted.
      const passes = program.reduce((sum, o) => (o.p1 !== op.p1 ? sum
        : o.opcode === 'Count' ? sum + runs(o.addr)
        : sum + loops.filter((l) => l.top === o && l.to === o.addr).reduce((s, l) => s + runs(o.addr) / rounds(l), 0)), 0)
      if (passes > 0) bytes += passes * (input.scan(op.p2)?.bytes ?? Infinity)
    }
  }
  return steps <= MAX_STEPS && bytes <= MAX_BYTES
}

/** By rowid or primary key: what FTS5 and vec0 call that plan. */
function isPointLookup(op: Opcode): boolean {
  return op.p4 === '=' || /^2!/.test(op.p4 ?? '')
}

function count(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0
}

function bytesOf(value: unknown): number {
  if (typeof value === 'string') return value.length
  if (ArrayBuffer.isView(value)) return value.byteLength
  if (value && typeof value === 'object') return Object.values(value).reduce<number>((sum, v) => sum + bytesOf(v), 0)
  return 8
}
