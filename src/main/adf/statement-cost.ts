/**
 * Estimates from its bytecode how long a write statement can take, so
 * db_execute runs it on the event loop unless it may hold that up. What gets
 * no estimate is tried out elsewhere first (see db-trial.ts), which costs time
 * and is never wrong.
 *
 * Bytecode without a loop is quick whatever the size of the tables: VALUES,
 * upserts, writes by primary key, and the triggers most files have. A loop
 * goes over a table, and takes as long as that has rows, or over something the
 * statement has put together before, in other loops. Anything else has no
 * bound: a recursion.
 *
 * Triggers and foreign-key actions are programs of their own. EXPLAIN lists
 * each of them once, after the first.
 *
 * Not covered, as limits for it would also hit ordinary statements: text made
 * to be slow to search, or that doubles itself again and again (SQLite stops
 * that at 1 GB), and long JSON taken apart by position.
 */

export interface Opcode {
  addr: number
  opcode: string
  p1: number
  p2: number
  p4: string | null
  p5: number
}

export interface TableSize { rows: number; bytes: number }

export interface CostInputs {
  /** The statement, and the SQL of the tables, views and triggers it involves. */
  text: string
  params: unknown[]
  /** The size of the table with this root page, or of this index. Null: unknown. */
  table: (rootPage: number) => TableSize | null
}

/** Milliseconds: some three times what a desktop takes with the file in memory. */
const PER_STEP = 20e-6
const PER_BYTE = 0.25e-6
/** In steps: one row written to a table or index, to an FTS or vector table, and starting a trigger. */
const STEPS: Record<string, number> = { Insert: 25, IdxInsert: 25, Delete: 25, IdxDelete: 25, VUpdate: 2000, Program: 20 }
/** How often each byte is gone through again, for each of these in the program. */
const WORK: Record<string, number> = { Insert: 1, VUpdate: 50, Function: 2, PureFunc: 2, AggStep: 2, Concat: 2 }
/** Rows with the same key in an index, such as the children of one parent: a guess, */
const SAME_KEY_ROWS = 1000
/** so not for a table that takes too long if they all have it. */
const GUESS_WITHIN_ROWS = 250_000
/** Rows a statement may add when its triggers go through a table: it can be the one that grows. */
const ADDED_ROWS = 1000

const words = (list: string): Set<string> => new Set(list.trim().split(/\s+/))
/** Advance a cursor and go back to the top of its loop. */
const ADVANCES = words('Next Prev SorterNext VNext')
/** P2 is where these go. */
const JUMPS = words(`DecrJumpZero ElseEq Eq Filter FkIfZero Found Ge Goto Gt IdxGE IdxGT IdxLE IdxLT If IfEmpty IfNoHope IfNot IfNotOpen
  IfNotZero IfNullRow IfPos IfSizeBetween Init InitCoroutine IsNull IsType Jump Last Le Lt MustBeInt Ne NoConflict NotExists NotFound NotNull
  Once Program Rewind RowSetRead RowSetTest SeekGE SeekGT SeekLE SeekLT SeekRowid Sort SorterCompare SorterSort VFilter VInitIn Yield`)
/** Commands to an FTS table that go through all of it. */
const FTS_COMMAND = /^(rebuild|optimize|integrity-check|delete-all|merge(=.*)?)$/i

/**
 * The longest `program` (the rows of EXPLAIN) is likely to take, in
 * milliseconds. With `rows`: only what its triggers and foreign-key actions
 * take, for that many changed rows. Infinity: there is no telling.
 */
export function estimateMs(program: Opcode[], { text, params, table }: CostInputs, rows?: number): number {
  // These make a value of any size out of a number, so that has to be a small one.
  if (/\b(randomblob|zeroblob)\b(?!\s*\(\s*\d{1,5}\s*\))/i.test(text)) return Infinity
  const given = params.flatMap((p) => (p && typeof p === 'object' && !ArrayBuffer.isView(p) ? Object.values(p) : [p]))
  const strings = [...given, ...program.map((op) => (op.opcode === 'String8' ? op.p4 : null))].filter((v) => typeof v === 'string')
  if (/\b(printf|format)\b/i.test(text) && [text, ...strings].some((s) => /%[^a-z%]*(\*|\d{5})/i.test(s))) return Infinity
  if (program.some((op) => op.opcode === 'VUpdate') && strings.some((s) => FTS_COMMAND.test(s))) return Infinity
  // A search in a virtual table: only for a row by its id, or json_each over a value.
  const searches = program.filter((op) => op.opcode === 'VFilter' && !isPointLookup(op)).length
  if (searches > (text.match(/\bjson_(each|tree)\b/gi)?.length ?? 0)) return Infinity

  const isJson = (s: string): boolean => searches > 0 && /^\s*[[{]/.test(s)
  const json = strings.filter(isJson).reduce((sum, s) => ({ rows: sum.rows + s.split(',').length, bytes: sum.bytes + s.length }), { rows: 1, bytes: 0 })
  const blobs = given.filter((v) => ArrayBuffer.isView(v))
  const value = (program.filter((op) => op.opcode === 'Concat').length + 1)
    * (strings.reduce((sum, s) => sum + (isJson(s) ? 0 : s.length), 0) + blobs.reduce((sum, v) => sum + v.byteLength, 0))

  const parts: Opcode[][] = []
  for (const op of program) {
    if (op.addr === 0) parts.push([])
    parts.at(-1)!.push(op)
  }
  const size = (root: number): TableSize => table(root) ?? { rows: Infinity, bytes: Infinity }
  const frames = parts.map((part) => readFrame(part, size, json))
  if (frames.includes(null)) return Infinity

  // How often a part can run: as often as all others call one. None runs again
  // inside itself, but for a foreign-key action: once for each row at most.
  const calls = frames.map((frame, i) => (i === 0 && rows !== undefined ? rows : Math.max(1, frame!.count('Program'))))
  const actions = parts.slice(1).filter((part) => !part[0].p4).length
  if (program.filter((op) => op.opcode === 'Program' && !op.p5).length > actions) {
    calls.push(Math.max(...program.filter((op) => op.opcode === 'OpenWrite').map((op) => size(op.p2).rows)))
  }
  const work = program.reduce((sum, op) => sum + (WORK[op.opcode] ?? 0), 1)

  let steps = 0
  let bytes = 0
  let inserts = 0
  frames.forEach((frame, i) => {
    if (i === 0 && rows !== undefined) return
    const entered = i === 0 ? 1 : calls.reduce((n, c, j) => (i === j ? n : n * c), 1)
    const most = Math.max(...parts[i].map((op) => frame!.runs(op.addr)))
    steps += entered * parts[i].reduce((sum, op) => sum + frame!.runs(op.addr) * (STEPS[op.opcode] ?? 1), 0)
    bytes += entered * (frame!.read() + most * value) * work
    inserts += entered * frame!.count('Insert')
  })
  if (inserts > ADDED_ROWS && frames.some((frame, i) => i > 0 && frame!.read() > 0)) return Infinity
  return steps * PER_STEP + bytes * PER_BYTE
}

interface Loop { from: number; to: number; top: Opcode }

/** One program: how often its instructions run at most, for one run of it. Null: that is not known. */
function readFrame(part: Opcode[], size: (rootPage: number) => TableSize, json: TableSize) {
  const loops: Loop[] = []
  for (const op of part) {
    if (op.p2 > op.addr || !(op.opcode === 'Goto' || ADVANCES.has(op.opcode))) continue
    if (op.opcode === 'Goto') {
      const top = part[op.p2]
      if (['Yield', 'RowSetRead'].includes(top.opcode)) loops.push({ from: op.p2, to: op.addr, top })
      // The last instruction goes back to the first, once.
      else if (op.addr !== part.length - 1 || op.p2 !== 1) return null
      // max(rowid) looks at one row: it leaves its loop before the end of it.
    } else if (part[op.addr - 1].opcode !== 'Goto' || part.some((o) => o.p2 === op.addr && JUMPS.has(o.opcode))) {
      loops.push({ from: op.p2, to: op.addr, top: op })
    }
  }
  const onces = part.filter((op) => op.opcode === 'Once')
  const around = (addr: number): Loop[] => loops.filter((l) => addr >= l.from && addr <= l.to
    && !onces.some((once) => once.addr >= l.from && once.addr <= l.to && addr > once.addr && addr < once.p2))

  const known = new Map<Loop, TableSize>()
  /** What a loop goes over. */
  const source = (loop: Loop): TableSize => {
    if (!known.has(loop)) {
      known.set(loop, { rows: Infinity, bytes: Infinity }) // While it is worked out: a loop that feeds itself is a recursion.
      known.set(loop, find(loop))
    }
    return known.get(loop)!
  }
  const subroutines = part.filter((op) => op.opcode === 'Gosub')
    .map((op) => ({ at: op.addr, from: op.p2, to: part.filter((o) => o.addr > op.p2 && o.opcode === 'Return' && o.p1 === op.p1).at(-1)?.addr ?? Infinity }))
  if (subroutines.some((s) => s.at >= s.from && s.at <= s.to)) return null
  const runs = (addr: number): number => around(addr).reduce((n, loop) => n * (1 + source(loop).rows), 1)
    * subroutines.reduce((n, s) => (addr >= s.from && addr <= s.to ? Math.max(n, runs(s.at)) : n), 1)
  const total = (opcodes: string[], p1?: number, from = 0, to = Infinity): number => part.reduce((n, op) =>
    (opcodes.includes(op.opcode) && (p1 === undefined || op.p1 === p1) && op.addr >= from && op.addr <= to ? n + runs(op.addr) : n), 0)
  const find = ({ from, to, top }: Loop): TableSize => {
    if (top.opcode === 'RowSetRead') return { rows: total(['RowSetAdd'], top.p1), bytes: 0 }
    if (top.opcode === 'Yield') {
      const body = part.find((op) => op.opcode === 'InitCoroutine' && op.p1 === top.p1)
      return { rows: body ? total(['Yield'], top.p1, body.addr, body.p2 - 1) : Infinity, bytes: 0 }
    }
    if (top.opcode === 'VNext') {
      return part.some((op) => op.opcode === 'VFilter' && op.p1 === top.p1 && !isPointLookup(op)) ? json : { rows: 1, bytes: 0 }
    }
    // A cursor can be opened again on another table: the last before the loop
    // counts, and before all of those what comes after it, where Init goes first.
    const opens = part.filter((op) => op.p1 === top.p1 && /^(Open|Reopen|SorterOpen)/.test(op.opcode))
    const open = opens.filter((op) => op.addr < from).at(-1) ?? opens.at(-1)
    if (/^(OpenEphemeral|OpenAutoindex|SorterOpen)$/.test(open?.opcode ?? '')) {
      return { rows: total(['Insert', 'IdxInsert', 'SorterInsert'], top.p1), bytes: 0 }
    }
    if (open?.opcode !== 'OpenRead' && open?.opcode !== 'OpenWrite') return { rows: Infinity, bytes: Infinity }
    const all = size(open.p2)
    const oneKey = part.slice(from, to).some((op) => (op.opcode === 'IdxGT' || op.opcode === 'IdxGE') && op.p1 === top.p1)
    return oneKey && all.rows > SAME_KEY_ROWS && all.rows <= GUESS_WITHIN_ROWS ? { rows: SAME_KEY_ROWS, bytes: (all.bytes / all.rows) * SAME_KEY_ROWS } : all
  }
  /** Bytes its loops go through. */
  const read = (): number => loops.reduce((sum, loop) => sum + (source(loop).bytes && (runs(loop.to) / (1 + source(loop).rows)) * source(loop).bytes), 0)
    + part.filter((op) => op.opcode === 'Count').reduce((sum, op) => sum + countedBytes(op), 0)
  const countedBytes = (op: Opcode): number => {
    const open = part.filter((o) => o.addr < op.addr && o.p1 === op.p1 && o.opcode === 'OpenRead').at(-1)
    return open ? runs(op.addr) * size(open.p2).bytes : Infinity
  }
  return { runs, read, count: (opcode: string) => total([opcode]) }
}

/** By rowid or primary key: what FTS5 and vec0 call that plan. */
function isPointLookup(op: Opcode): boolean {
  return op.p4 === '=' || /^2!/.test(op.p4 ?? '')
}
