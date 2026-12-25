/**
 * Decides from its bytecode whether a write statement is certain to be quick,
 * so db_execute can run it on the event loop. Anything not understood counts
 * as slow, which costs time (see db-trial.ts) and is never wrong.
 *
 * What makes the bound hold: only opcodes and functions listed here, and every
 * jump backwards is a loop over something countable. Triggers and foreign-key
 * actions are programs of their own. EXPLAIN lists each of them once, after
 * the first, so they are bounded in the same way, and counted as often as
 * they can be called.
 *
 * One kind of loop has no small bound: over all rows with the same key in an
 * index, such as the children of a parent. Where the statement changes each
 * row of it, running it elsewhere saves nothing, as writing those rows takes
 * about as long as the statement does. So such rows are not counted, as long
 * as there is little to do for each, and the table is not a very large one.
 *
 * Not covered: one stored value of many MB, in a table too large to look at.
 * The work on it is in proportion to its size.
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
  /** SQL of the triggers that can fire. */
  triggers: string[]
  virtualTables: string[]
  /** The table with this root page, or of this index. Null: unknown. */
  table: (rootPage: number) => Table | null
}

interface Table {
  name: string
  /** The page asked for is the table's own, not that of an index. */
  own: boolean
  columns: () => number
  /** Takes a query, so asked for only when it matters. */
  size: () => TableSize
}

/** Upper bounds. */
export interface TableSize {
  rows: number
  bytes: number
  /** Of one row. Null: not known. */
  largestRow: number | null
}

/** About 10 ms of opcodes. */
const MAX_STEPS = 300_000
/** About 15 ms of reading, or of work on strings. */
const MAX_BYTES = 32 * 1024 * 1024
/** One row into an FTS or vector index, in opcodes, */
const VTAB_WRITE_STEPS = 2000
/** and each byte of it, */
const VTAB_WRITE_WORK = 100
/** or a byte given to a function, compared to reading one. */
const FUNCTION_WORK = 4
/** For each row in a loop over one key: see above. The rows: the worst case, 100 000 children of one parent, takes 0.2 s. */
const SAME_KEY = { rows: 100_000, steps: 300, bytes: 64 * 1024 }
/** Starting a trigger or foreign-key action, in opcodes. */
const PROGRAM_STEPS = 20
/** SQLite takes no longer pattern for LIKE or GLOB. */
const MAX_PATTERN = 50_000
/** Insert: the row replaces one with the same key. */
const OPFLAG_ISUPDATE = 0x04

const words = (list: string): Set<string> => new Set(list.trim().split(/\s+/))

/** No loop inside, and P2 is not a jump. */
const PLAIN = words(`Add AddImm Affinity AggFinal AggStep And BeginSubrtn BitAnd BitNot BitOr Blob Cast Clear Close CollSeq
  Column Concat Copy Count CreateBtree DeferredSeek Delete Destroy Divide DropIndex DropTable DropTrigger EndCoroutine Expire
  FinishSeek FkCheck FkCounter Function Halt HaltIfNull IdxDelete IdxInsert IdxRowid Insert Int64 IntCopy Integer IsTrue
  JournalMode MakeRecord MemMax Move Multiply NewRowid Noop Not Null NullRow OpenAutoindex OpenEphemeral OpenPseudo OpenRead OpenWrite Or
  Param ParseSchema PureFunc ReadCookie Real RealAffinity Remainder ReopenIdx ResetCount ResultRow Return RowData RowSetAdd Rowid SCopy Sequence
  SetCookie ShiftLeft ShiftRight SoftNull SorterData SorterInsert SorterOpen String String8 Subtract Trace Transaction VBegin VColumn
  VCreate VDestroy VOpen VUpdate Variable ZeroOrNull`)

/** P2 is where it goes. Forwards is fine; backwards only as below. */
const JUMPS = words(`DecrJumpZero ElseEq Eq FkIfZero Found Ge Goto Gt IdxGE IdxGT IdxLE IdxLT If IfNot IfNotOpen IfNotZero
  IfNullRow IfPos Init InitCoroutine IsNull IsType Last Le Lt MustBeInt Ne Next NoConflict NotExists NotFound NotNull Once Prev
  Program Rewind RowSetRead SeekGE SeekGT SeekLE SeekLT SeekRowid Sort SorterNext SorterSort VFilter VNext Yield`)

/** Advance a cursor and go back to the top of its loop. */
const ADVANCES = words('Next Prev SorterNext VNext')

/** Linear in their arguments, with a result no larger than those. */
const SHRINKING = words(`abs avg changes coalesce count date datetime ifnull iif json json_array_length json_type
  json_valid julianday last_insert_rowid length lower ltrim max min nullif octet_length random randomblob round rtrim sign
  substr substring sum time timediff total total_changes trim typeof unicode unixepoch upper vec_bit vec_f32 vec_int8 -> ->>`)

/** Linear, with a result up to this many times the size of all arguments together. */
const GROWING: Record<string, number> = {
  char: 4, concat: 1, concat_ws: 2, hex: 2, json_array: 8, json_insert: 8, json_extract: 8, json_object: 8, json_patch: 1, json_quote: 8,
  json_remove: 1, json_replace: 8, json_set: 8, quote: 2, strftime: 16, unhex: 1,
}

/**
 * These try the second argument at each place in the first. No worse: LIKE and
 * GLOB give up as soon as what follows a wildcard is nowhere in the rest.
 */
const MATCHING = words('like(2) like(3) glob(2) trim(2) ltrim(2) rtrim(2) unhex(2)')

/** Whether `program` (the rows of EXPLAIN) is certain to finish within a few tens of milliseconds. */
export function isQuick(program: Opcode[], input: CostInputs): boolean {
  const parts: Opcode[][] = []
  for (const op of program) {
    if (!(PLAIN.has(op.opcode) || JUMPS.has(op.opcode))) return false
    if (op.addr === 0) parts.push([])
    if (op.addr !== parts.at(-1)?.length) return false
    parts.at(-1)!.push(op)
  }

  const text = [input.sql, input.ddl, ...input.triggers].join('\n').toLowerCase()
  // Its argument is the size. Fine as a small constant, as in the usual hex(randomblob(16)) id.
  if (count(text, /randomblob/g) !== count(text, /\brandomblob\s*\(\s*\d{1,4}\s*\)/g)) return false
  if (program.some((op) => op.opcode === 'VUpdate') && !onlyRows(input)) return false

  const frames: Frame[] = []
  for (const part of parts) {
    const frame = readFrame(part)
    if (!frame) return false
    frames.push(frame)
  }
  const calls = readCalls(parts)
  if (!calls) return false

  // With more, it returns an array of them all.
  const onePath = count(text, /json_extract/g) === count(text, /json_extract\s*\([^(),]*,\s*(?:'[^']*'|[?@:$]\w*)\s*\)/g)
  /** `factor`: how much larger its result can be than its largest argument. */
  const functions: Array<{ op: Opcode; name: string; args: number; factor: number; matches: boolean }> = []
  for (const op of program) {
    if (op.opcode === 'Concat') functions.push({ op, name: '||', args: 2, factor: 2, matches: false })
    if (!['Function', 'PureFunc', 'AggStep'].includes(op.opcode)) continue
    const [, name, n] = op.p4?.match(/^(.*)\((-?\d+)\)$/) ?? []
    const args = Number(n) < 0 ? count(text, /,/g) + 1 : Math.max(1, Number(n))
    const matches = MATCHING.has(`${name}(${n})`)
    if (matches || SHRINKING.has(name) || (name === 'json_extract' && onePath)) functions.push({ op, name, args, factor: 1, matches })
    else if (Object.hasOwn(GROWING, name)) functions.push({ op, name, args, factor: GROWING[name] * args, matches })
    else return false
  }
  const searches = program.filter((op) => op.opcode === 'VFilter' && !isPointLookup(op))

  // The largest value there is to work with: given, or in a table that is read.
  let largest = Math.max(largestIn(input.params), ...program.map(literalBytes))
  const readsFrom = new Set<string>()
  if (functions.length > 0 || searches.length > 0 || program.some((op) => op.opcode === 'VUpdate')) {
    const strict = searches.length > 0 || functions.some((f) => f.matches)
    for (const { cursors, part } of frames) {
      if (strict && !searches.length && part.some((op) => op.opcode === 'VColumn')) return false
      for (const op of part) {
        if (op.opcode !== 'Column') continue
        for (const root of cursors.get(op.p1) ?? []) {
          const table = input.table(root)
          if (!table || (strict && table.size().largestRow === null)) return false
          readsFrom.add(table.name)
          largest = Math.max(largest, table.size().largestRow ?? 0)
        }
      }
    }
  }

  // A search in a virtual table: only a row by its id (above), or json_each over a value.
  if (searches.length > 0) {
    if (program.filter((op) => op.opcode === 'VFilter').length !== count(text, /\bjson_each\s*\(/g)) return false
    // From column 8 on, each row returns the whole input again.
    if (program.some((op) => op.opcode === 'VColumn' && op.p2 >= 8)) return false
  }

  /** Bounds with `added` rows more in the tables, by the statement itself. Returns how many it adds, or false when it is too much. */
  const measure = (added: Map<string, number>, sameKey: boolean): Map<string, number> | false => {
    const rowsOf = (root: number): number => {
      const table = input.table(root)
      return table ? table.size().rows + (added.get(table.name) ?? 0) : Infinity
    }
    const changesAll = (frame: Frame, loop: Loop): boolean => sameKey && isSameKeyChange(frame, loop)
      && frame.cursors.get(loop.top.p1)!.every((root) => input.table(root)?.own === false && rowsOf(root) <= SAME_KEY.rows)
    const loops = (valueBytes: number) => frames.map((frame) => counter(frame, rowsOf, valueBytes, changesAll))

    // What a function makes larger, another can make larger still. Once each, unless
    // a trigger or upsert writes it to where the next round reads it.
    const growth = (times: (op: Opcode) => number): number => functions.reduce((n, { op, factor }) => (factor > 1 ? n * factor ** times(op) : n), 1)
    let valueBytes = (largest + 64) * growth(() => 1)
    let runs = loops(valueBytes)
    let entered = calledAtMost(calls, runs)
    const total = (op: Opcode): number => {
      const i = parts.findIndex((part) => part[op.addr] === op)
      return entered[i] * runs[i].runs(op.addr)
    }
    const feedsBack = functions.length > 0 && frames.some(({ part, cursors }, i) => (i > 0 || /\bdo\s+update\b/i.test(input.sql)) && part.some((op) =>
      (op.opcode === 'VUpdate' && program.some((o) => o.opcode === 'VColumn'))
      || (['Insert', 'IdxInsert'].includes(op.opcode) && (cursors.get(op.p1) ?? []).some((root) => readsFrom.has(input.table(root)?.name ?? '')))))
    if (feedsBack) {
      valueBytes = (largest + 64) * growth((op) => Math.max(1, total(op)))
      if (!(valueBytes <= MAX_BYTES)) return false
      runs = loops(valueBytes)
      entered = calledAtMost(calls, runs)
    }

    let steps = 0
    let bytes = 0
    const adds = new Map<string, number>()
    const written = new Map<string, number>()
    frames.forEach(({ part, cursors }, i) => {
      for (const op of part) {
        const n = entered[i] * runs[i].runs(op.addr)
        steps += n * (op.opcode === 'VUpdate' ? VTAB_WRITE_STEPS : op.opcode === 'Program' ? PROGRAM_STEPS : 1)
        if (op.opcode === 'VUpdate') bytes += n * Math.max(1, op.p2 - 4) * valueBytes * VTAB_WRITE_WORK // Two rowids and two hidden columns.
        if (op.opcode === 'VFilter') bytes += n * valueBytes * FUNCTION_WORK
        if (!['Insert', 'IdxInsert'].includes(op.opcode) || (parts.length === 1 && n === 1 && !sameKey)) continue
        for (const root of cursors.get(op.p1) ?? []) {
          const table = input.table(root)
          if (!table?.own) continue
          // Once, a large value has to be written in any case.
          if (n > 1 || sameKey) bytes += n * valueBytes * table.columns()
          // Alone, a statement never reads the rows it adds: SQLite sets them aside first.
          if (parts.length === 1) continue
          written.set(table.name, (written.get(table.name) ?? 0) + n)
          if (!(op.p5 & OPFLAG_ISUPDATE)) adds.set(table.name, (adds.get(table.name) ?? 0) + n)
        }
      }
    })
    const pattern = patternBytes(text, input.params, valueBytes)
    for (const f of functions) {
      bytes += total(f.op) * f.args * valueBytes * FUNCTION_WORK
      if (f.matches) bytes += total(f.op) * valueBytes * (/^(like|glob)$/.test(f.name) ? pattern : valueBytes)
    }
    frames.forEach(({ part }, i) => {
      for (const op of part) {
        if (op.opcode !== 'OpenRead' && op.opcode !== 'OpenWrite') continue
        const passes = entered[i] * runs[i].passes(op.p1)
        if (passes === 0) continue
        const table = input.table(op.p2)
        if (!table) return void (bytes = Infinity)
        bytes += passes * (table.size().bytes + (written.get(table.name) ?? 0) * table.columns() * valueBytes)
      }
    })
    return steps <= (sameKey ? SAME_KEY.steps : MAX_STEPS) && bytes <= (sameKey ? SAME_KEY.bytes : MAX_BYTES) && adds
  }

  // The rows it adds make the loops of its triggers longer, which can add more.
  return [false, true].some((sameKey) => {
    let added = new Map<string, number>()
    for (let round = 0; round < 4; round++) {
      const adds = measure(added, sameKey)
      if (!adds) return false
      if ([...adds].every(([name, n]) => n <= (added.get(name) ?? 0))) return true
      added = adds
    }
    return false
  })
}

/** One program: its own instructions, loops and cursors. */
interface Frame {
  part: Opcode[]
  loops: Loop[]
  /** Rows of a coroutine, by its register. */
  bodies: Map<number, { from: number; to: number }>
  /** Root pages a cursor is opened on. */
  cursors: Map<number, number[]>
}

interface Loop { from: number; to: number; top: Opcode }

function readFrame(part: Opcode[]): Frame | null {
  const loops: Loop[] = []
  const targets = new Set(part.filter((op) => JUMPS.has(op.opcode)).map((op) => op.p2))
  const bodies: Frame['bodies'] = new Map()
  const cursors: Frame['cursors'] = new Map()
  for (const op of part) {
    if (['OpenRead', 'OpenWrite', 'ReopenIdx'].includes(op.opcode)) cursors.set(op.p1, [...(cursors.get(op.p1) ?? []), op.p2])
    if (op.opcode === 'InitCoroutine') {
      if (op.p2 <= op.addr || bodies.has(op.p1)) return null
      bodies.set(op.p1, { from: op.addr + 1, to: op.p2 - 1 })
    }
    if (!JUMPS.has(op.opcode) || op.p2 === 0 || op.p2 > op.addr) continue
    // max(rowid) looks at one row: it leaves its loop before the end of it.
    if (ADVANCES.has(op.opcode) && part[op.addr - 1].opcode === 'Goto' && !targets.has(op.addr)) continue
    if (ADVANCES.has(op.opcode)) loops.push({ from: op.p2, to: op.addr, top: op })
    else if (op.opcode !== 'Goto') return null
    else if (['Yield', 'RowSetRead'].includes(part[op.p2].opcode)) loops.push({ from: op.p2, to: op.addr, top: part[op.p2] })
    // The last instruction goes back to the first, once.
    else if (op.addr !== part.length - 1 || op.p2 !== 1) return null
  }
  return { part, loops, bodies, cursors }
}

/** Over the rows with one key in an index, changing or counting each: nothing in it jumps past that to the next row. */
function isSameKeyChange({ part, cursors }: Frame, { from, to, top }: Loop): boolean {
  const body = part.slice(from, to)
  const change = body.find((op) => ['Delete', 'Insert', 'RowSetAdd', 'FkCounter'].includes(op.opcode))
  return change !== undefined && top.opcode === 'Next' && cursors.has(top.p1)
    && body.some((op) => (op.opcode === 'IdxGT' || op.opcode === 'IdxGE') && op.p1 === top.p1)
    && body.every((op) => !JUMPS.has(op.opcode) || op.p2 > to || op.p2 <= change.addr)
}

/** How often each instruction of a program runs at most, for one run of the program. */
function counter(frame: Frame, rowsOf: (root: number) => number, valueBytes: number, uncounted: (frame: Frame, loop: Loop) => boolean) {
  const { part, loops, bodies } = frame
  const known = new Map<Loop, number>()
  /** The product of the loops around it. */
  const runs = (addr: number): number => loops.reduce((n, l) => (addr >= l.from && addr <= l.to ? n * rounds(l) : n), 1)
  const runsOf = (names: string[], cursor: number, from = 0, to = Infinity): number =>
    part.reduce((n, op) => (names.includes(op.opcode) && op.p1 === cursor && op.addr >= from && op.addr <= to ? n + runs(op.addr) : n), 0)
  const rounds = (loop: Loop): number => {
    if (!known.has(loop)) {
      known.set(loop, Infinity) // While it is worked out: a loop that feeds itself is a recursion.
      known.set(loop, uncounted(frame, loop) ? 1 : 1 + items(loop.top))
    }
    return known.get(loop)!
  }
  const items = ({ opcode, p1 }: Opcode): number => {
    if (opcode === 'RowSetRead') return runsOf(['RowSetAdd'], p1)
    if (opcode === 'Yield') {
      const body = bodies.get(p1)
      return body ? runsOf(['Yield'], p1, body.from, body.to) : Infinity
    }
    if (opcode === 'VNext') {
      const filters = part.filter((op) => op.opcode === 'VFilter' && op.p1 === p1)
      return filters.every(isPointLookup) ? 1 : valueBytes / 2
    }
    let rows = 0
    for (const op of part) {
      if (op.p1 !== p1) continue
      if (op.opcode === 'OpenRead' || op.opcode === 'OpenWrite') rows += rowsOf(op.p2)
      else if (op.opcode === 'ReopenIdx' || op.opcode === 'OpenPseudo') return Infinity
      else if (['OpenEphemeral', 'OpenAutoindex', 'SorterOpen'].includes(op.opcode)) rows += runsOf(['Insert', 'IdxInsert', 'SorterInsert'], p1)
    }
    return rows
  }
  /** Passes over all of what this cursor is on: as often as its loops start, or it is counted. */
  const passes = (cursor: number): number => part.reduce((sum, op) => (op.p1 !== cursor ? sum
    : op.opcode === 'Count' ? sum + runs(op.addr)
    : sum + loops.filter((l) => l.top === op && l.to === op.addr && !uncounted(frame, l)).reduce((s, l) => s + runs(op.addr) / rounds(l), 0)), 0)
  return { runs, passes }
}

interface Call { from: number; op: Opcode; to: number[] }

/**
 * Which program calls which. The listing has every program once, in the order
 * of the first call to it. So with as many calls as programs, the first call
 * is to the first, and so on. With more, some program is called from several
 * places, maybe from itself, and which one is not said. For named triggers
 * (P5) that is still bounded: none runs again inside itself.
 */
function readCalls(parts: Opcode[][]): Call[] | null {
  const calls = parts.flatMap((part, from) => part.filter((op) => op.opcode === 'Program').map((op): Call => ({ from, op, to: [] })))
  const programs = parts.map((_, i) => i).slice(1)
  if (calls.length === programs.length) {
    calls.forEach((call, i) => { call.to = [programs[i]] })
    return calls
  }
  const actions = programs.filter((i) => !parts[i][0].p4) // Foreign-key actions have no name.
  const triggers = programs.filter((i) => parts[i][0].p4)
  let next = 0
  for (const call of calls) call.to = call.op.p5 ? triggers : [actions[next++]]
  return next === actions.length ? calls : null
}

/** How often each program runs at most. None is inside itself, so calls are never nested deeper than there are programs. */
function calledAtMost(calls: Call[], frames: Array<{ runs: (addr: number) => number }>): number[] {
  const total = frames.map((_, i) => Number(i === 0))
  let level = [...total]
  for (let depth = 1; depth < frames.length; depth++) {
    const next = frames.map(() => 0)
    for (const { from, op, to } of calls) {
      if (level[from] > 0) for (const i of to) next[i] += level[from] * frames[from].runs(op.addr)
    }
    next.forEach((n, i) => { total[i] += n })
    level = next
  }
  return total
}

/**
 * Whether the writes to FTS tables add, change and delete rows only. Naming
 * the table as a column gives it a command, such as 'rebuild' or 'optimize'.
 * 'delete' takes one row out of the index: what sync triggers use.
 */
function onlyRows({ sql, triggers, virtualTables }: CostInputs): boolean {
  const text = [sql, ...triggers].join('\n;\n')
  return virtualTables.every((name) => {
    // One that has to be quoted: not looked at any closer.
    if (!/^\w+$/.test(name)) return name.split(/\W+/).some((word) => !text.toLowerCase().includes(word.toLowerCase()))
    const table = `["'\`[]?${name}["'\`\\]]?`
    const simple = `[^()';/-]|'[^']*'`
    // Blanks and no line end after the keyword: a comment could end there.
    const rest = text
      .replace(new RegExp(`\\binto[ \\t]+${table}\\s*\\(\\s*${table}\\s*,[^()';/-]*\\)\\s*values\\s*\\(\\s*'delete'\\s*,(?:${simple}|\\((?:${simple})*\\))*\\)\\s*(?=;|$)`, 'gi'), ' ')
      .replace(new RegExp(`\\b(into|from|update)[ \\t]+${table}`, 'gi'), ' ')
    return !new RegExp(`\\b${name}\\b`, 'i').test(rest)
  })
}

/** By rowid or primary key: what FTS5 and vec0 call that plan. */
function isPointLookup(op: Opcode): boolean {
  return op.p4 === '=' || /^2!/.test(op.p4 ?? '')
}

/** Length of the longest pattern for LIKE and GLOB: written there or given. Unknown: the length of the largest value. */
function patternBytes(text: string, params: unknown[], valueBytes: number): number {
  const term = `((?:'[^']*')+|[?@:$]\\w*)`
  const written = [...text.matchAll(new RegExp(`\\b(?:like|glob)\\s*(${term}(?:\\s*\\|\\|\\s*${term})*)\\s*(?=$|[);,]|(?:and|or|escape|then|when|else|end|begin|returning|order|group|limit)\\b)`, 'g'))]
  if (written.length !== count(text, /like|glob/g)) return Math.min(valueBytes, MAX_PATTERN)
  return Math.max(1, ...written.map(([, pattern]) => Math.min(MAX_PATTERN, pattern.length + count(pattern, /[?@:$]/g) * largestIn(params))))
}

function count(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0
}

/** Of the values of one kind in the program itself. */
function literalBytes(op: Opcode): number {
  return op.opcode === 'String8' ? op.p4?.length ?? 0 : ['String', 'Blob'].includes(op.opcode) ? op.p1 : 0
}

function largestIn(value: unknown): number {
  if (typeof value === 'string') return value.length
  if (ArrayBuffer.isView(value)) return value.byteLength
  if (value && typeof value === 'object') return Object.values(value).reduce<number>((max, v) => Math.max(max, largestIn(v)), 0)
  return 8
}
