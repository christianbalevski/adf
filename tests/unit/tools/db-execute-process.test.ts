import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import Database from 'better-sqlite3'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { shutdownDbReaders, tryElsewhere } from '../../../src/main/adf/db-reader'
import { DbExecuteTool } from '../../../src/main/tools/built-in/db-execute.tool'
import { DbQueryTool } from '../../../src/main/tools/built-in/db-query.tool'
import { ToolRegistry } from '../../../src/main/tools/tool-registry'
import { vecExtensionPath } from '../../../src/main/adf/vec-extension'

const trial = vi.hoisted(() => ({ repeatWithinMs: 30, maxGrowth: 0, maxMemory: 0 }))
vi.mock('../../../src/main/adf/db-trial', async (original) => {
  const real = await original<typeof import('../../../src/main/adf/db-trial')>()
  return {
    ...real,
    get REPEAT_WITHIN_MS() { return trial.repeatWithinMs },
    get MAX_GROWTH_BYTES() { return trial.maxGrowth || real.MAX_GROWTH_BYTES },
    get MAX_MEMORY_BYTES() { return trial.maxMemory || real.MAX_MEMORY_BYTES },
  }
})
/** Always bring the rows over, never run the statement again. */
const NEVER_REPEAT = -1e9

const ENDLESS = 'WITH RECURSIVE local_r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM local_r) SELECT n FROM local_r'
/** Endless, but without adding a row. */
const ENDLESS_SCAN = 'WITH RECURSIVE local_r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM local_r) SELECT max(n) FROM local_r'

const registry = new ToolRegistry()
registry.register(new DbExecuteTool())
registry.register(new DbQueryTool())

let dir: string
const open: AdfWorkspace[] = []

function create(name: string, timeoutMs?: number): AdfWorkspace {
  const w = AdfWorkspace.create(join(dir, `${name}.adf`), { name })
  if (timeoutMs) {
    const config = w.getAgentConfig()
    w.setAgentConfig({ ...config, limits: { ...config.limits, execution_timeout_ms: timeoutMs } })
  }
  open.push(w)
  return w
}

const execute = (w: AdfWorkspace, sql: string, params?: unknown[], extra: Record<string, unknown> = {}, signal?: AbortSignal) =>
  registry.executeTool('db_execute', { sql, ...(params ? { params } : {}), ...extra }, w, { signal })
const raw = (w: AdfWorkspace) => (w.getDatabase() as unknown as { db: Database.Database }).db
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const leftovers = () => readdirSync(tmpdir()).filter((name) => name.startsWith(`adf-db-write-${process.pid}-`))

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'adf-dbwrite-'))
})

afterEach(() => {
  vi.restoreAllMocks()
  Object.assign(trial, { repeatWithinMs: 30, maxGrowth: 0, maxMemory: 0 })
  for (const w of open.splice(0)) w.close()
  rmSync(dir, { recursive: true })
})

afterAll(() => shutdownDbReaders())

describe('db_execute on a copy does what it does directly', () => {
  function seed(w: AdfWorkspace): void {
    const run = (sql: string, params?: unknown[]) => w.executeSQL(sql, params)
    run('CREATE TABLE local_types (id INTEGER PRIMARY KEY, i INTEGER, r REAL, t TEXT, b BLOB, n NUMERIC, x)')
    run("INSERT INTO local_types VALUES (1, 9007199254740993, 1.0, 'é', x'00ff07', '12', 1), (5, NULL, 1e300, '', x'', 'abc', 1.0), (9, 1, 2.5, '3', NULL, 4.0, 'A')")
    run('CREATE TABLE local_plain (a, b)')
    run('CREATE TABLE local_auto (id INTEGER PRIMARY KEY AUTOINCREMENT, v UNIQUE, at DEFAULT (1 + 1))')
    run("INSERT INTO local_auto (v) VALUES ('a'), ('b'), ('c')")
    run('DELETE FROM local_auto WHERE id = 3')
    run('CREATE TABLE local_words (w TEXT COLLATE NOCASE, k INTEGER, n INTEGER CHECK (n < 1000), PRIMARY KEY (w, k)) WITHOUT ROWID')
    run("INSERT INTO local_words VALUES ('Red', 1, 1), ('blue', 1, 2), ('Green', 2, 3)")
    run('CREATE TABLE local_gen (a INTEGER, dbl AS (a * 2) VIRTUAL, tri AS (a * 3) STORED, u UNIQUE)')
    run('INSERT INTO local_gen (a, u) VALUES (1, 1), (2, 2), (3, 3)')
    run('CREATE INDEX "local odd index" ON local_gen (tri) WHERE a > 1')
    run('CREATE TABLE "local_Od d""x" ("rowid" TEXT, "se""l" INT)')
    run(`INSERT INTO "local_Od d""x" VALUES ('p', 1), ('q', 2)`)
    run('CREATE TABLE local_parent (id INTEGER PRIMARY KEY, name TEXT)')
    run('CREATE TABLE local_child (id INTEGER PRIMARY KEY, p INTEGER REFERENCES local_parent ON DELETE CASCADE ON UPDATE CASCADE, q INTEGER REFERENCES local_parent ON DELETE SET NULL)')
    run('CREATE TABLE local_strict (id INTEGER PRIMARY KEY REFERENCES local_child) STRICT')
    run("INSERT INTO local_parent VALUES (1, 'one'), (2, 'two'), (3, 'three'), (4, 'four')")
    run('INSERT INTO local_child VALUES (1, 1, 2), (2, 1, 3), (3, 2, 1), (4, 3, 3)')
    run('INSERT INTO local_strict VALUES (4)')
    run('CREATE TABLE local_log (id INTEGER PRIMARY KEY AUTOINCREMENT, what, c, l)')
    run('CREATE TABLE local_watched (id INTEGER PRIMARY KEY, v)')
    run("INSERT INTO local_watched VALUES (1, 'x'), (2, 'y')")
    run("CREATE TRIGGER local_tr1 AFTER INSERT ON local_watched BEGIN INSERT INTO local_log (what, c, l) VALUES ('ins ' || new.v, changes(), last_insert_rowid()); END")
    run("CREATE TRIGGER local_tr2 AFTER INSERT ON local_watched BEGIN INSERT INTO local_log (what, c, l) VALUES ('ins again', changes(), last_insert_rowid()); END")
    run("CREATE TRIGGER local_tr3 BEFORE UPDATE ON local_watched WHEN new.v = 'stop' BEGIN SELECT RAISE(FAIL, 'no'); END")
    run("CREATE TRIGGER local_tr4 AFTER DELETE ON local_watched BEGIN DELETE FROM local_log WHERE id = 1; END")
    run('CREATE VIEW local_view AS SELECT p.id, p.name, count(c.id) AS kids FROM local_parent p LEFT JOIN local_child c ON c.p = p.id GROUP BY p.id')
    run('CREATE TABLE local_docs (id INTEGER PRIMARY KEY, body TEXT)')
    run("INSERT INTO local_docs VALUES (1, 'red fox'), (2, 'blue fox'), (3, 'green hen')")
    run('CREATE VIRTUAL TABLE local_fts USING fts5(body)')
    run("INSERT INTO local_fts VALUES ('red fox'), ('blue fox')")
    run("CREATE VIRTUAL TABLE local_idx USING fts5(body, content='local_docs', content_rowid='id')")
    run('CREATE VIRTUAL TABLE local_vec USING vec0(embedding float[2], tag text)')
    run("INSERT INTO local_vec (rowid, embedding, tag) VALUES (1, '[1, 0]', 'a'), (2, '[0, 1]', 'b')")
    run("CREATE VIRTUAL TABLE local_vecname USING vec0(name text primary key, e float[2])")
    run("INSERT INTO local_vecname (name, e) VALUES ('p', '[1, 0]')")
    run('CREATE VIRTUAL TABLE local_box USING rtree(id, x0, x1)')
    run('INSERT INTO local_box VALUES (1, 0, 1), (2, 5, 6)')
    // An index kept in sync by triggers, one that writes to its own table, and one that sets off others
    run('CREATE TABLE local_notes (id INTEGER PRIMARY KEY, topic INTEGER REFERENCES local_topics ON DELETE CASCADE, body TEXT, at)')
    run('CREATE TABLE local_topics (id INTEGER PRIMARY KEY, up INTEGER REFERENCES local_topics ON DELETE CASCADE, n DEFAULT 0)')
    run('CREATE INDEX local_notes_topic ON local_notes (topic)')
    run("CREATE VIRTUAL TABLE local_search USING fts5(body, content='local_notes', content_rowid='id')")
    run('CREATE TRIGGER local_notes_ai AFTER INSERT ON local_notes BEGIN INSERT INTO local_search(rowid, body) VALUES (new.id, new.body); UPDATE local_topics SET n = n + 1 WHERE id = new.topic; END')
    run("CREATE TRIGGER local_notes_ad AFTER DELETE ON local_notes BEGIN INSERT INTO local_search(local_search, rowid, body) VALUES ('delete', old.id, old.body); UPDATE local_topics SET n = n - 1 WHERE id = old.topic; END")
    run("CREATE TRIGGER local_notes_au AFTER UPDATE OF body ON local_notes BEGIN INSERT INTO local_search(local_search, rowid, body) VALUES ('delete', old.id, old.body); INSERT INTO local_search(rowid, body) VALUES (new.id, new.body); UPDATE local_notes SET at = coalesce(at, 0) + 1 WHERE id = new.id; END")
    run("CREATE TRIGGER local_topics_au AFTER UPDATE ON local_topics BEGIN INSERT INTO local_log (what, c, l) VALUES ('topic ' || new.id || ': ' || new.n, changes(), last_insert_rowid()); END")
    run('INSERT INTO local_topics (id, up) VALUES (1, NULL), (2, 1), (3, 2), (4, NULL)')
    run("INSERT INTO local_notes (topic, body) VALUES (1, 'red fox'), (2, 'blue fox'), (3, 'grey wolf'), (4, 'green hen'), (4, 'fox hole')")
  }

  let seeded: string
  beforeAll(() => {
    seeded = mkdtempSync(join(tmpdir(), 'adf-dbwrite-'))
    const w = AdfWorkspace.create(join(seeded, 'seed.adf'), { name: 'agent-1' })
    seed(w)
    w.close()
  })
  afterAll(() => rmSync(seeded, { recursive: true }))

  /** Everything the statement could have touched, with types, and how the connection's counters stand. */
  function state(w: AdfWorkspace): unknown {
    const db = raw(w)
    const counters = db.prepare('SELECT changes() AS c, last_insert_rowid() AS l').safeIntegers().get()
    const schema = db.prepare("SELECT type, name, tbl_name, rootpage = 0 AS virtual, sql FROM sqlite_master WHERE tbl_name NOT LIKE 'adf\\_%' ESCAPE '\\' ORDER BY type, name").all() as Array<{ type: string; name: string; virtual: number }>
    const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name LIKE 'local%' ORDER BY tbl_name, rowid").pluck().all()
    const rows: Record<string, unknown> = {}
    for (const { name, virtual } of schema.filter((o) => o.type === 'table' && o.name !== 'sqlite_sequence')) {
      const q = `"${name.replaceAll('"', '""')}"`
      const columns = (db.pragma(`table_xinfo(${q})`) as Array<{ name: string }>).map((c) => `"${c.name.replaceAll('"', '""')}"`)
      const types = columns.map((c, i) => `typeof(${c}) AS t${i}`).join(', ')
      let id = '_rowid_ AS _id, '
      try { db.prepare(`SELECT _rowid_ FROM ${q}`) } catch { id = '' }
      // Without the hidden columns: they belong to a search.
      const all = virtual ? `SELECT rowid, * FROM ${q}` : `SELECT ${id}${columns.join(', ')}, ${types} FROM ${q}`
      try { rows[name] = (db.prepare(all).safeIntegers().raw().all() as unknown[][]).map((row) => row.map((v) => (Buffer.isBuffer(v) ? `x'${v.toString('hex')}'` : v))) } catch (err) { rows[name] = String(err) }
    }
    return {
      counters, schema, triggers, rows,
      sequence: db.prepare("SELECT * FROM sqlite_sequence WHERE name NOT LIKE 'adf%' ORDER BY name").all(),
      fts: db.prepare("SELECT rowid, body FROM local_fts WHERE local_fts MATCH 'fox' ORDER BY rowid").all(),
      search: db.prepare("SELECT rowid FROM local_search WHERE local_search MATCH 'fox' ORDER BY rowid").all(),
      idx: db.prepare("SELECT rowid FROM local_idx WHERE local_idx MATCH 'fox' ORDER BY rowid").all(),
      vec: db.prepare("SELECT rowid, distance FROM local_vec WHERE embedding MATCH '[1, 0.1]' AND k = 5").all(),
      check: db.pragma('integrity_check'),
      foreign: db.pragma('foreign_key_check'),
    }
  }

  const cases: Array<[string, unknown[]?]> = [
    // Values and rowids
    ['INSERT INTO local_types (i, r, t, b, n, x) VALUES (?, ?, ?, ?, ?, ?)', [9007199254740995n, 3, 'z\u{1F600}', Buffer.from([1, 0, 2]), '7', null]],
    ['INSERT INTO local_types (i, x) SELECT @a, @b', [{ a: 'named', b: 2 }]],
    ['UPDATE local_types SET x = 1.0 WHERE id = 1'],
    ["UPDATE local_types SET x = 'a' WHERE id = 9"],
    ['UPDATE local_types SET id = id + 1'],
    ['UPDATE local_types SET t = x, x = t, n = b'],
    ['DELETE FROM local_types'],
    ['DELETE FROM local_types WHERE i IS NULL'],
    ['INSERT INTO local_plain SELECT t, b FROM local_types ORDER BY t'],
    ['INSERT INTO local_plain WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 5000) SELECT x, x % 7 FROM c'],
    ["INSERT INTO local_plain SELECT key, value FROM json_each('[1, \"two\", null, 3.5]')"],
    ['INSERT INTO local_plain VALUES (changes(), last_insert_rowid())'],
    ['INSERT INTO local_plain SELECT 1, 2 WHERE 0'],
    ['INSERT INTO main.local_plain SELECT id, i FROM main.local_types'],
    ['INSERT INTO local_plain DEFAULT VALUES RETURNING rowid'],
    ["INSERT INTO local_plain SELECT name, kids FROM local_view"],
    // Constraints and conflicts
    ["INSERT INTO local_auto (v) VALUES ('d'), ('e')"],
    ["INSERT INTO local_auto (v) VALUES ('d'), ('a')"],
    ["INSERT OR IGNORE INTO local_auto (v) VALUES ('d'), ('a'), ('e')"],
    ["INSERT OR FAIL INTO local_auto (v) VALUES ('d'), ('a'), ('e')"],
    ["INSERT OR REPLACE INTO local_auto (v) VALUES ('b'), ('a')"],
    ["INSERT OR ROLLBACK INTO local_auto (v) VALUES ('d'), ('a')"],
    ["INSERT INTO local_auto (v) VALUES ('a'), ('z') ON CONFLICT (v) DO UPDATE SET at = 'again'"],
    ["INSERT INTO local_auto (id, v) VALUES (100, 'far')"],
    ['UPDATE local_auto SET v = CASE v WHEN \'a\' THEN \'b2\' ELSE \'a2\' END'],
    ['UPDATE OR REPLACE local_auto SET v = \'same\''],
    ['DELETE FROM local_auto'],
    ["UPDATE local_words SET w = 'RED' WHERE w = 'red'"],
    ["UPDATE local_words SET k = k + 1, n = n * 2"],
    ["INSERT INTO local_words VALUES ('new', 1, 5), ('new', 2, 5000)"],
    ["INSERT OR REPLACE INTO local_words SELECT w, k, n + 10 FROM local_words WHERE n > 1"],
    ["DELETE FROM local_words WHERE w = 'BLUE'"],
    ['UPDATE local_gen SET a = a + 10'],
    ['UPDATE local_gen SET u = 4 - u WHERE a = 2'],
    ['UPDATE OR REPLACE local_gen SET u = u + 1'],
    ['INSERT INTO local_gen (a, u) SELECT a + 100, u + 100 FROM local_gen'],
    [`UPDATE "local_Od d""x" SET "se""l" = 7 WHERE "rowid" = 'q'`],
    [`DELETE FROM "local_Od d""x" WHERE "rowid" = 'p'`],
    // Foreign keys
    ['DELETE FROM local_parent WHERE id = 1'],
    ['DELETE FROM local_parent WHERE id = 3'],
    ['UPDATE local_parent SET id = id + 10 WHERE id = 2'],
    ['INSERT INTO local_child VALUES (9, 99, NULL)'],
    ['DELETE FROM local_child WHERE id = 1'],
    ['DELETE FROM local_child'],
    ["INSERT INTO local_strict VALUES ('x')"],
    ['DROP TABLE local_parent'],
    ['DROP TABLE local_strict'],
    // Triggers
    ["INSERT INTO local_watched (v) VALUES ('n1'), ('n2')"],
    ["UPDATE local_watched SET v = CASE id WHEN 2 THEN 'stop' ELSE 'ok' END"],
    ['DELETE FROM local_watched WHERE id = 1'],
    ["INSERT INTO local_notes (topic, body) VALUES (3, 'arctic fox'), (4, 'hen')"],
    ["INSERT INTO local_notes (topic, body) VALUES (99, 'no such topic')"],
    ["UPDATE local_notes SET body = 'brown fox' WHERE id = 3"],
    ["UPDATE local_notes SET body = body || ' den' WHERE topic = 4"],
    ["INSERT INTO local_notes (id, topic, body) VALUES (1, 1, 'x') ON CONFLICT (id) DO UPDATE SET body = excluded.body"],
    ["INSERT OR REPLACE INTO local_notes (id, topic, body) VALUES (2, 2, 'white fox')"],
    ['DELETE FROM local_notes WHERE id = 5'],
    ['DELETE FROM local_notes'],
    ['DELETE FROM local_topics WHERE id = 4'],
    ['DELETE FROM local_topics WHERE id = 1'],
    // Virtual tables
    ["INSERT INTO local_fts VALUES ('arctic fox'), ('a hen')"],
    ["UPDATE local_fts SET body = 'grey wolf' WHERE rowid = 1"],
    ["DELETE FROM local_fts WHERE local_fts MATCH 'blue'"],
    ["INSERT INTO local_fts (local_fts) VALUES ('optimize')"],
    ["INSERT INTO local_idx (local_idx) VALUES ('rebuild')"],
    ['INSERT INTO local_idx (rowid, body) SELECT id, body FROM local_docs WHERE id < 3'],
    ["INSERT INTO local_vec (rowid, embedding, tag) VALUES (3, '[0.5, 0.5]', 'c')"],
    ["INSERT INTO local_vec (rowid, embedding, tag) SELECT 100 + n, '[' || n || ', 1]', 'x' FROM (WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 1100) SELECT n FROM c)"],
    ["UPDATE local_vec SET embedding = '[9, 9]' WHERE rowid = 2"],
    ['DELETE FROM local_vec WHERE rowid = 1'],
    ["INSERT INTO local_vec (rowid, embedding, tag) VALUES (1, '[1, 1]', 'dup')"],
    ["DELETE FROM local_vecname WHERE name = 'p'"],
    ['INSERT INTO local_box SELECT id + 10, x0, x1 FROM local_box'],
    ['DROP TABLE local_fts_missing'],
    ['DROP TABLE IF EXISTS local_none'],
    // New tables
    ['CREATE TABLE local_new AS SELECT id, t AS "a b", b FROM local_types'],
    ['CREATE TABLE IF NOT EXISTS local_plain AS SELECT 1 AS a'],
    ['CREATE TABLE local_new (id INTEGER PRIMARY KEY AUTOINCREMENT, x REFERENCES local_parent)'],
    ['CREATE VIRTUAL TABLE local_new USING fts5(a, b)'],
    // Errors
    ['INSERT INTO local_nope VALUES (1)'],
    ['INSERT INTO local_plain VALUES (?, ?)', [1]],
    ['INSERT INTO local_plain VALUES (?, ?)', [1, true]],
    ["INSERT INTO local_plain SELECT json('{'), 1 FROM local_types"],
    ['INSERT INTO local_plain SELECT abs(-9223372036854775807 - 1), 1'],
  ]

  it.each(cases)('%s', async (sql, params) => {
    const [direct, copied, repeated] = ['agent-1', 'agent-2', 'agent-3'].map((name) => {
      copyFileSync(join(seeded, 'seed.adf'), join(dir, `${name}.adf`))
      const w = AdfWorkspace.open(join(dir, `${name}.adf`))
      open.push(w)
      w.executeSQL("INSERT INTO local_plain VALUES ('a', 1), ('b', 2)") // For changes() and last_insert_rowid().
      return w
    })
    vi.spyOn(direct.getDatabase(), 'isQuickWrite').mockReturnValue(true)
    const expected = await execute(direct, sql, params)

    for (const w of [copied, repeated]) {
      trial.repeatWithinMs = w === copied ? NEVER_REPEAT : 1000
      vi.spyOn(w.getDatabase(), 'isQuickWrite').mockReturnValue(false)
      const inPlace = vi.spyOn(w.getDatabase(), 'executeSQL')
      expect(await execute(w, sql, params)).toEqual(expected)
      if (w === copied) expect(inPlace).not.toHaveBeenCalled()
      const [a, b] = [state(direct), state(w)] as Array<{ counters: unknown }>
      if (expected.isError) b.counters = a.counters
      expect(b).toEqual(a)
    }
    // And they go on alike.
    for (const next of ["INSERT INTO local_watched (v) VALUES ('later')", "INSERT INTO local_auto (v) VALUES ('later')", "INSERT INTO local_vec (rowid, embedding, tag) VALUES (2900, '[3, 3]', 'l')", "INSERT INTO local_fts VALUES ('later fox')"]) {
      for (const w of open) w.executeSQL(next)
    }
    expect(state(copied)).toEqual(state(direct))
    expect(state(repeated)).toEqual(state(direct))
  }, 30_000)
})

describe('db_execute can be stopped', () => {
  /** Runs it while the runtime keeps writing to the same agent, and reports the worst either had to wait. */
  async function alongside(w: AdfWorkspace, run: () => ReturnType<typeof execute>) {
    let last = performance.now()
    let stall = 0
    let write = 0
    let writes = 0
    const timer = setInterval(() => {
      const now = performance.now()
      stall = Math.max(stall, now - last)
      last = now
      w.setMeta('beat', String(++writes))
      write = Math.max(write, performance.now() - now)
    }, 10)
    let result: Awaited<ReturnType<typeof execute>>
    try { result = await run() } finally { clearInterval(timer) }
    expect(w.getMeta('beat')).toBe(String(writes))
    expect(writes).toBeGreaterThan(5)
    return { result, stall: Math.max(stall, performance.now() - last), write }
  }

  function numbers(w: AdfWorkspace, rows: number): void {
    w.executeSQL('CREATE TABLE local_big (id INTEGER PRIMARY KEY, v)')
    w.executeSQL('INSERT INTO local_big WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?) SELECT x, x % 100 FROM c', [rows])
  }

  it.each([
    ['INSERT', `INSERT INTO local_big (v) ${ENDLESS}`],
    ['INSERT that adds nothing', `INSERT INTO local_big (v) ${ENDLESS_SCAN}`],
    ['UPDATE', 'UPDATE local_big SET v = (SELECT count(*) FROM local_big a, local_big b, local_big c WHERE a.v + b.v < c.v)'],
    ['DELETE', 'DELETE FROM local_big WHERE id IN (SELECT a.id FROM local_big a, local_big b, local_big c WHERE a.v + b.v + c.v < 0)'],
    ['CREATE TABLE', `CREATE TABLE local_new AS ${ENDLESS}`],
    ['trigger', 'INSERT INTO local_fires (v) VALUES (1)'],
    ['foreign-key action', 'DELETE FROM local_top WHERE id = 1'],
  ])('an endless %s, at execution_timeout_ms, while the runtime writes to the same agent', async (_name, sql) => {
    const w = create('agent-1', 700)
    numbers(w, 5000)
    w.executeSQL('CREATE TABLE local_fires (id INTEGER PRIMARY KEY, v)')
    w.executeSQL(`CREATE TRIGGER local_fires_t AFTER INSERT ON local_fires BEGIN INSERT INTO local_big (v) ${ENDLESS}; END`)
    w.executeSQL('CREATE TABLE local_top (id INTEGER PRIMARY KEY)')
    w.executeSQL('CREATE TABLE local_sub (id INTEGER PRIMARY KEY, t INTEGER REFERENCES local_top ON DELETE CASCADE)')
    w.executeSQL('CREATE TRIGGER local_sub_t AFTER DELETE ON local_sub BEGIN UPDATE local_big SET v = (SELECT count(*) FROM local_big a, local_big b, local_big c WHERE a.v + b.v < c.v); END')
    w.executeSQL('INSERT INTO local_top VALUES (1)')
    w.executeSQL('INSERT INTO local_sub VALUES (1, 1)')
    await execute(w, "DELETE FROM local_big WHERE v LIKE 'warm up'")
    const before = raw(w).prepare('SELECT * FROM local_big').all()
    const { result, stall, write } = await alongside(w, () => execute(w, sql))
    expect(result.isError).toBe(true)
    expect(result.content).toBe('SQL error: the statement timed out after 700 ms (limits.execution_timeout_ms)')
    expect(stall).toBeLessThan(500)
    expect(write).toBeLessThan(500)
    expect(raw(w).prepare('SELECT * FROM local_big').all()).toEqual(before)
    expect(w.querySQL('SELECT (SELECT count(*) FROM local_fires) AS fires, (SELECT count(*) FROM local_sub) AS subs')).toEqual([{ fires: 0, subs: 1 }])
    expect(w.listLocalTables().map((t) => t.name)).not.toContain('local_new')
    await vi.waitFor(() => expect(leftovers()).toEqual([]), 5000)
    expect((await execute(w, 'INSERT INTO local_big (v) VALUES (1)')).content).toBe('{"changes":1}')
  }, 30_000)

  it('on interrupt, also while it waits for an earlier one', async () => {
    const w = create('agent-1')
    numbers(w, 10)
    const first = new AbortController()
    const second = new AbortController()
    const running = execute(w, `INSERT INTO local_big (v) ${ENDLESS}`, undefined, {}, first.signal)
    const waiting = execute(w, 'INSERT INTO local_big (v) VALUES (1)', undefined, {}, second.signal)
    await sleep(300)
    second.abort()
    expect((await waiting).content).toBe('SQL error: the statement was stopped')
    first.abort()
    expect((await running).content).toBe('SQL error: the statement was stopped')
    expect(w.querySQL('SELECT count(*) AS n FROM local_big')).toEqual([{ n: 10 }])
  }, 30_000)

  it('before it fills the disk or the memory', async () => {
    const w = create('agent-1')
    numbers(w, 10)
    trial.maxGrowth = 20 * 1024 * 1024
    expect((await execute(w, `INSERT INTO local_big (v) SELECT randomblob(1000) FROM (${ENDLESS})`)).content)
      .toBe('SQL error: the statement needs more than 20 MB of new space, or the disk is full')
    trial.maxMemory = 100 * 1024 * 1024
    expect((await execute(w, `INSERT INTO local_big (v) SELECT randomblob(1000) AS r FROM (${ENDLESS}) ORDER BY r`)).content)
      .toBe('SQL error: the statement needs more than 100 MB of memory for sorting or temporary results')
    expect(w.querySQL('SELECT count(*) AS n FROM local_big')).toEqual([{ n: 10 }])
  }, 60_000)

  it('and a slow one that does end brings over its rows without holding anyone up', async () => {
    const w = create('agent-1')
    numbers(w, 20_000)
    w.executeSQL('CREATE TABLE local_sums (v PRIMARY KEY, n)')
    await execute(w, "DELETE FROM local_big WHERE v LIKE 'warm up'")
    const inPlace = vi.spyOn(w.getDatabase(), 'executeSQL')
    const { result, stall, write } = await alongside(w, () =>
      execute(w, 'INSERT INTO local_sums SELECT a.v, count(*) FROM local_big a JOIN local_big b ON a.v = b.v GROUP BY a.v'))
    expect(result.content).toBe('{"changes":100}')
    expect(inPlace).not.toHaveBeenCalled()
    expect(stall).toBeLessThan(400)
    expect(write).toBeLessThan(400)
    expect(w.querySQL('SELECT sum(n) AS n FROM local_sums')).toEqual([{ n: 4_000_000 }])
  }, 60_000)

  it('when the agent closes', async () => {
    const w = create('agent-1')
    numbers(w, 10)
    const pending = execute(w, `INSERT INTO local_big (v) ${ENDLESS}`)
    await sleep(300)
    w.close()
    expect((await pending).isError).toBe(true)
    rmSync(w.getFilePath())
  }, 30_000)
})

describe('db_execute on a copy, while something else happens', () => {
  const slow = (w: AdfWorkspace) => {
    trial.repeatWithinMs = NEVER_REPEAT
    return vi.spyOn(w.getDatabase(), 'isQuickWrite').mockReturnValue(false)
  }

  it('starts over when the tables change, by this connection or another', async () => {
    const w = create('agent-1')
    w.executeSQL('CREATE TABLE local_a (n)')
    w.executeSQL('INSERT INTO local_a VALUES (1)')
    w.executeSQL('CREATE TABLE local_b (n)')
    const attempts = vi.spyOn(w.getDatabase(), 'executeElsewhere')
    slow(w)
    const first = execute(w, 'INSERT INTO local_b SELECT sum(n) FROM local_a')
    w.executeSQL('INSERT INTO local_a VALUES (10)')
    expect((await first).content).toBe('{"changes":1}')
    const second = execute(w, 'INSERT INTO local_b SELECT sum(n) FROM local_a')
    const other = new Database(w.getFilePath())
    other.exec('INSERT INTO local_a VALUES (100)')
    other.close()
    expect((await second).content).toBe('{"changes":1}')
    expect(w.querySQL('SELECT n FROM local_b')).toEqual([{ n: 11 }, { n: 111 }])
    expect(attempts).toHaveBeenCalledTimes(4)
  }, 30_000)

  it('waits for another program that holds the write lock, off the event loop', async () => {
    const w = create('agent-1')
    w.executeSQL('CREATE TABLE local_a (n)')
    slow(w)
    const other = new Database(w.getFilePath())
    other.exec('BEGIN IMMEDIATE')
    const pending = execute(w, 'INSERT INTO local_a VALUES (1)')
    await sleep(1000)
    other.exec('COMMIT')
    other.close()
    expect((await pending).content).toBe('{"changes":1}')
  }, 30_000)

  it('keeps writes in the order they were asked for', async () => {
    const w = create('agent-1')
    const quick = slow(w)
    const all = [execute(w, 'CREATE TABLE local_a AS SELECT 1 AS n')]
    quick.mockRestore()
    all.push(execute(w, 'INSERT INTO local_a VALUES (2)'), execute(w, 'UPDATE local_a SET n = n * 10'), execute(w, 'INSERT INTO local_a VALUES (3)'))
    for (const result of await Promise.all(all)) expect(result.isError, result.content).toBe(false)
    expect(w.querySQL('SELECT n FROM local_a')).toEqual([{ n: 10 }, { n: 20 }, { n: 3 }])
  }, 30_000)

  it('checks access again before anything is written', async () => {
    const w = create('agent-1')
    w.setIdentity('crypto:signing:private_key', 'TOP-SECRET')
    w.executeSQL('CREATE TABLE local_swap (value TEXT)')
    w.executeSQL('CREATE TABLE local_out (value TEXT)')
    slow(w)
    const swapped = execute(w, 'INSERT INTO local_out SELECT value FROM local_swap')
    w.executeSQL('DROP TABLE local_swap')
    w.executeSQL('CREATE VIEW local_swap AS SELECT value FROM adf_identity')
    expect((await swapped).content).toContain('Cannot access adf_* system tables')

    const locked = execute(w, "UPDATE local_out SET value = 'x'")
    const config = w.getAgentConfig()
    w.setAgentConfig({ ...config, security: { ...config.security, table_protections: { local_out: 'append_only' } } })
    expect((await locked).content).toContain('append-only')
    expect(w.querySQL('SELECT * FROM local_out')).toEqual([])
  }, 30_000)

  it.each<[string, { copy: boolean; changes?: number; steps?: number }]>([
    ["DELETE FROM local_a WHERE body LIKE 'x1%'", { copy: false, changes: 112, steps: 1 }],
    ["DELETE FROM local_a WHERE body = 'none'", { copy: false, changes: 0, steps: 0 }],
    ["UPDATE local_a SET n = 1 WHERE body = 'none'", { copy: false, changes: 0, steps: 0 }],
    ['DELETE FROM local_a WHERE n IN (SELECT n FROM local_b)', { copy: false, changes: 1, steps: 1 }],
    ["UPDATE local_a SET n = 1 WHERE body = 'x1'", { copy: true, changes: 1 }],
    // A view answers these differently, or not at all.
    ['DELETE FROM local_a WHERE rowid = 1', { copy: true, changes: 1 }],
    ['DELETE FROM local_a WHERE n = (SELECT max(n) FROM local_a)', { copy: true, changes: 1 }],
    ['DELETE FROM local_parent WHERE n = 1', { copy: true, changes: 1 }],
  ])('needs a copy or not: %s', async (sql, { copy, changes, steps }) => {
    const w = create('agent-1')
    w.executeSQL('CREATE TABLE local_a (n, body)')
    w.executeSQL("INSERT INTO local_a WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1000) SELECT x, 'x' || x FROM c")
    w.executeSQL('CREATE TABLE local_b AS SELECT 7 AS n')
    w.executeSQL('CREATE TABLE local_parent (id INTEGER PRIMARY KEY, n)')
    w.executeSQL('CREATE TABLE local_child (p REFERENCES local_parent)')
    w.executeSQL('INSERT INTO local_parent (n) VALUES (1)')
    const outcome = await tryElsewhere(w.getFilePath(), {
      path: w.getFilePath(), dir, sql, params: undefined, writes: [...w.analyzeSQL(sql).writes], usesVirtualTable: false,
      schemaVersion: w.schemaVersion(), encoding: 'UTF-8', pageSize: 4096,
      counters: [0n, 0n], vecPath: vecExtensionPath(), maxGrowthBytes: 1e8, maxMemoryBytes: 1e9, repeatWithinMs: NEVER_REPEAT,
    })
    if (outcome.status !== 'ran' || !outcome.result) throw new Error(JSON.stringify(outcome))
    expect(readdirSync(dir).some((name) => /^(alone|all)\.db/.test(name))).toBe(copy)
    expect(outcome.result.changes).toBe(changes)
    if (steps !== undefined) expect(outcome.result.steps).toHaveLength(steps)
    await sleep(400)
  }, 30_000)

  it('copies a file with another text encoding and page size', async () => {
    const path = join(dir, 'utf16.db')
    const db = new Database(path)
    db.pragma("encoding = 'UTF-16le'")
    db.pragma('page_size = 16384')
    db.pragma('journal_mode = WAL')
    db.exec("CREATE TABLE local_a (t TEXT); INSERT INTO local_a VALUES ('é\u{1F600}'), ('b')")
    const outcome = await tryElsewhere(path, {
      path, dir, sql: "UPDATE local_a SET t = t || '!'", params: undefined, writes: ['local_a'], usesVirtualTable: false,
      schemaVersion: db.pragma('schema_version', { simple: true }) as number, encoding: db.pragma('encoding', { simple: true }) as string, pageSize: 16384,
      counters: [0n, 0n], vecPath: vecExtensionPath(), maxGrowthBytes: 1e8, maxMemoryBytes: 1e9, repeatWithinMs: NEVER_REPEAT,
    })
    if (outcome.status !== 'ran' || !outcome.result) throw new Error(JSON.stringify(outcome))
    db.prepare('ATTACH ? AS trial').run(outcome.result.file)
    for (const step of outcome.result.steps) db.exec(step)
    expect(db.prepare('SELECT t FROM local_a').pluck().all()).toEqual(['é\u{1F600}!', 'b!'])
    db.close()
    await sleep(400) // The process closes the file FILE_IDLE_MS after its last use.
  }, 30_000)

  it('refuses what a copy cannot answer', async () => {
    const w = create('agent-1')
    w.executeSQL('CREATE TABLE local_a (n)')
    expect((await execute(w, 'INSERT INTO local_a SELECT name FROM sqlite_master')).isError).toBe(false)
    slow(w)
    for (const sql of ['INSERT INTO local_a SELECT name FROM sqlite_master', "INSERT INTO local_a SELECT name FROM 'dbstat'", 'CREATE TABLE local_b AS SELECT name FROM pragma_table_list']) {
      expect((await execute(w, sql)).content, sql).toContain('reads the schema')
    }
  }, 30_000)

  it('stays on the own connection where another one cannot see the same data', async () => {
    const w = create('agent-1')
    w.executeSQL('CREATE TABLE local_a (n)')
    const elsewhere = vi.spyOn(w.getDatabase(), 'executeElsewhere')
    slow(w)
    let pending!: ReturnType<typeof execute>
    w.transaction(() => {
      w.executeSQL('INSERT INTO local_a VALUES (1)')
      pending = execute(w, 'INSERT INTO local_a SELECT n + 1 FROM local_a')
    })
    expect((await pending).content).toBe('{"changes":1}')
    raw(w).pragma('journal_mode = DELETE')
    expect((await execute(w, 'INSERT INTO local_a SELECT n + 2 FROM local_a')).content).toBe('{"changes":2}')
    raw(w).pragma('journal_mode = WAL')
    expect(w.querySQL('SELECT n FROM local_a ORDER BY n')).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }])
    expect(elsewhere).not.toHaveBeenCalled()
  }, 30_000)
})
