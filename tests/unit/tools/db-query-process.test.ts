import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { copyFileSync, existsSync, mkdtempSync, renameSync, rmSync, unlinkSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import Database from 'better-sqlite3'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { shutdownDbReaders } from '../../../src/main/adf/db-reader'
import { DbQueryTool } from '../../../src/main/tools/built-in/db-query.tool'
import { DbExecuteTool } from '../../../src/main/tools/built-in/db-execute.tool'
import { ToolRegistry, stopToolCalls } from '../../../src/main/tools/tool-registry'

/** One aggregate over an endless recursion: a single native step that never returns. */
const ENDLESS = 'WITH RECURSIVE local_r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM local_r) SELECT count(*) FROM local_r'

const registry = new ToolRegistry()
registry.register(new DbQueryTool())
registry.register(new DbExecuteTool())

let dir: string
let ws: AdfWorkspace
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

const query = (sql: string, params?: unknown[], w = ws, extra: Record<string, unknown> = {}, signal?: AbortSignal) =>
  registry.executeTool('db_query', { sql, ...(params ? { params } : {}), ...extra }, w, { signal })
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** The longest the event loop was held while `run` was pending. */
async function longestStall(run: () => Promise<unknown>): Promise<number> {
  let last = performance.now()
  let worst = 0
  const timer = setInterval(() => {
    const now = performance.now()
    worst = Math.max(worst, now - last)
    last = now
  }, 10)
  try { await run() } finally { clearInterval(timer) }
  return Math.max(worst, performance.now() - last)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'adf-dbproc-'))
  ws = create('agent-1')
  ws.executeSQL('CREATE TABLE local_rows (n INTEGER, body TEXT)')
})

afterEach(() => {
  vi.restoreAllMocks()
  for (const w of open.splice(0)) w.close()
  // Fails on Windows if a reader still holds a file.
  rmSync(dir, { recursive: true })
})

afterAll(() => shutdownDbReaders())

describe('db_query can be stopped', () => {
  it('stops an endless query at execution_timeout_ms while the event loop stays free', async () => {
    const w = create('agent-2', 700)
    await query('SELECT 1', undefined, w)
    let result!: Awaited<ReturnType<typeof query>>
    const started = Date.now()
    const stall = await longestStall(async () => { result = await query(ENDLESS, undefined, w) })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('timed out after 700 ms')
    expect(Date.now() - started).toBeGreaterThanOrEqual(690)
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(stall).toBeLessThan(500)
    // The file is as usable as before.
    expect((await query('SELECT 2 AS n', undefined, w)).content).toBe(JSON.stringify([{ n: 2 }], null, 2))
  }, 30_000)

  it('stops on interrupt, and on Kill', async () => {
    const ac = new AbortController()
    const interrupted = query(ENDLESS, undefined, ws, {}, ac.signal)
    setTimeout(() => ac.abort(), 300)
    expect((await interrupted).content).toContain('the query was stopped')

    const killed = query(ENDLESS)
    await sleep(300)
    expect(await stopToolCalls()).toEqual([])
    expect((await killed).content).toContain('the query was stopped')
  }, 30_000)

  it("does not hold up another agent, whatever one agent runs", async () => {
    const other = create('agent-2')
    const ac = new AbortController()
    const runaways = Array.from({ length: 12 }, () => query(ENDLESS, undefined, ws, {}, ac.signal))
    expect((await query('SELECT 1 AS n', undefined, other)).isError).toBe(false)
    ac.abort()
    for (const r of await Promise.all(runaways)) expect(r.content).toContain('the query was stopped')
    expect((await query('SELECT 1 AS n')).isError).toBe(false)
  }, 30_000)

  it('serves more agents at once than there are readers', async () => {
    const all = Array.from({ length: 11 }, (_, i) => create(`agent-${i + 10}`))
    const results = await Promise.all(all.map((w, i) => query('SELECT ? AS n', [i], w)))
    expect(results.map((r) => JSON.parse(r.content)[0].n)).toEqual(all.map((_, i) => i))
  }, 60_000)
})

describe('db_query gives the answer the own connection gives', () => {
  beforeEach(() => {
    ws.executeSQL('CREATE TABLE local_types (id INTEGER PRIMARY KEY, i, r, t, b, z)')
    ws.executeSQL('INSERT INTO local_types (i, r, t, b, z) VALUES (?, ?, ?, ?, ?)', [9007199254740993n, 1.5, 'é\u{1F600}', Buffer.from([0, 255, 7]), null])
    ws.executeSQL("INSERT INTO local_types (i, r, t, b, z) VALUES (9e999, -0.0, '', x'', NULL)")
    ws.transaction(() => { for (let n = 0; n < 1203; n++) ws.executeSQL('INSERT INTO local_rows VALUES (?, ?)', [n, `b${n % 7}`]) })
    ws.executeSQL('CREATE VIRTUAL TABLE local_vec USING vec0(embedding float[2])')
    ws.executeSQL("INSERT INTO local_vec (rowid, embedding) VALUES (1, '[1, 0]'), (2, '[0, 1]')")
    ws.executeSQL('CREATE VIRTUAL TABLE local_fts USING fts5(body)')
    ws.executeSQL("INSERT INTO local_fts VALUES ('red fox'), ('blue fox')")
    ws.executeSQL('CREATE VIEW local_view AS SELECT n, last_insert_rowid() AS last FROM local_rows WHERE n < 3')
  })

  const cases: Array<[string, unknown[]?]> = [
    ['SELECT * FROM local_types'],
    ['SELECT z, b, t, r, i, i AS i, typeof(i) FROM local_types'],
    ['SELECT ?, ?, ?, ?, typeof(?)', [Buffer.from([1, 2]), 9007199254740993n, null, 'x', 1]],
    ['SELECT @a AS a', [{ a: 'named' }]],
    ['SELECT * FROM local_rows'],
    ['SELECT * FROM local_rows -- c'],
    ['SELECT * FROM local_rows ORDER BY body, n DESC'],
    ['SELECT DISTINCT body FROM local_rows'],
    ['SELECT * FROM local_rows WHERE n < ?;  ', [500]],
    ['SELECT * FROM local_rows WHERE n < ?', [501]],
    ['SELECT * FROM local_rows WHERE n < 0'],
    ['EXPLAIN SELECT * FROM local_rows'],
    ['EXPLAIN QUERY PLAN SELECT * FROM local_rows WHERE n = 1'],
    ["SELECT rowid, distance FROM local_vec WHERE embedding MATCH '[1, 0.1]' AND k = 2"],
    ["SELECT vec_length('[1, 2]') AS n"],
    ["SELECT rowid, body FROM local_fts WHERE local_fts MATCH 'fox' ORDER BY rank"],
    ['SELECT changes() AS c, total_changes() AS t, last_insert_rowid() AS l, typeof(last_insert_rowid()) AS ty'],
    ['SELECT * FROM local_view'],
    ["SELECT datetime(0, 'unixepoch', 'localtime') AS d"],
    // Errors
    ['SELECT * FROM local_missing'],
    ['SELECT nope FROM local_rows'],
    ['SELECT ?', []],
    ['SELECT ?', [1, 2]],
    ['SELECT ?', [true]],
    ["SELECT json('{') FROM local_rows"],
    ['SELECT abs(-9223372036854775807 - 1)'],
    ["SELECT vec_length('nope')"],
  ]

  it('rows, types, order, counts and errors alike', async () => {
    const db = ws.getDatabase()
    const elsewhere = vi.spyOn(db, 'readElsewhere')
    const allowed = vi.spyOn(db, 'canReadElsewhere')
    for (const [sql, params] of cases) {
      for (const extra of [{}, { _full: true }]) {
        const separate = await query(sql, params, ws, extra)
        const sent = elsewhere.mock.calls.length
        allowed.mockReturnValueOnce(false)
        expect(separate, sql).toEqual(await query(sql, params, ws, extra))
        expect(elsewhere).toHaveBeenCalledTimes(sent)
      }
    }
    // All but the errors the check itself already finds.
    expect(elsewhere.mock.calls.length).toBeGreaterThan(40)
  }, 30_000)

  it('sees every write committed before the call', async () => {
    for (let n = 5000; n < 5030; n++) {
      ws.executeSQL('INSERT INTO local_rows VALUES (?, ?)', [n, 'new'])
      expect(JSON.parse((await query('SELECT max(n) AS n FROM local_rows')).content)).toEqual([{ n }])
    }
  }, 30_000)

  it('uses the own connection where another one cannot see the same data', async () => {
    const elsewhere = vi.spyOn(ws.getDatabase(), 'readElsewhere')
    let pending!: ReturnType<typeof query>
    ws.transaction(() => {
      ws.executeSQL("INSERT INTO local_rows VALUES (-1, 'uncommitted')")
      pending = query('SELECT body FROM local_rows WHERE n = -1')
    })
    expect(JSON.parse((await pending).content)).toEqual([{ body: 'uncommitted' }])

    const raw = (ws.getDatabase() as unknown as { db: { pragma(s: string): unknown } }).db
    raw.pragma('journal_mode = DELETE')
    expect((await query('SELECT count(*) AS n FROM local_rows')).isError).toBe(false)
    raw.pragma('journal_mode = WAL')
    expect(elsewhere).not.toHaveBeenCalled()
  })
})

describe('db_query access checks hold for the reader', () => {
  it('checks again when the schema changes between the check and the run', async () => {
    ws.setIdentity('crypto:signing:private_key', 'TOP-SECRET')
    ws.executeSQL('CREATE TABLE local_swap (value TEXT)')
    // A reader that already runs could answer before the change, with the empty table.
    // A new one is sent the query in a later tick: after the change.
    shutdownDbReaders()
    const pending = query('SELECT value FROM local_swap')
    ws.executeSQL('DROP TABLE local_swap')
    ws.executeSQL('CREATE VIEW local_swap AS SELECT value FROM adf_identity')
    const result = await pending
    expect(result.isError).toBe(true)
    expect(result.content).toContain('is not allowed')
    expect(result.content).not.toContain('TOP-SECRET')
  }, 30_000)

  it('never sends a refused statement', async () => {
    const elsewhere = vi.spyOn(ws.getDatabase(), 'readElsewhere')
    for (const sql of ["SELECT * FROM 'adf_identity'", 'SELECT * FROM adf_identity AS local_x', "SELECT * FROM 'dbstat'", 'DELETE FROM local_rows']) {
      expect((await query(sql)).isError).toBe(true)
    }
    expect(elsewhere).not.toHaveBeenCalled()
  })
})

describe('db_query leaves the file alone', () => {
  const sidecars = (file: string) => ['-wal', '-shm'].filter((ext) => existsSync(file + ext))

  it('lets go of it when the agent closes: right after a query, and during one', async () => {
    for (const running of [false, true]) {
      const w = create(`agent-${running ? 3 : 2}`)
      const file = w.getFilePath()
      w.executeSQL('CREATE TABLE local_keep (n INTEGER)')
      await query('SELECT 1', undefined, w)
      const pending = running ? query(ENDLESS, undefined, w) : null
      if (pending) await sleep(200)
      w.close()
      expect(sidecars(file)).toEqual([])
      renameSync(file, `${file}.moved`)
      unlinkSync(`${file}.moved`)
      expect((await pending)?.isError ?? true).toBe(true)
    }
  }, 30_000)

  it('does not keep a checkpoint from finishing; the query starts over', async () => {
    await query('SELECT 1')
    const runs = vi.spyOn(ws.getDatabase(), 'readElsewhere')
    const ac = new AbortController()
    const slow = query(ENDLESS, undefined, ws, {}, ac.signal)
    await sleep(300)
    // In the WAL only, and newer than what the running query reads.
    ws.executeSQL("INSERT INTO local_rows VALUES (1, 'later')")
    const started = Date.now()
    ws.checkpoint()
    // Not busy_timeout, 5 s.
    expect(Date.now() - started).toBeLessThan(3000)
    const alone = join(dir, 'copy.adf')
    copyFileSync(ws.getFilePath(), alone)
    const copy = new Database(alone, { readonly: true })
    try { expect(copy.prepare('SELECT * FROM local_rows').all()).toEqual([{ n: 1, body: 'later' }]) } finally { copy.close() }
    await vi.waitFor(() => expect(runs).toHaveBeenCalledTimes(2), 5000)
    ac.abort()
    expect((await slow).content).toContain('the query was stopped')
  }, 30_000)

  it('starts no waiting query once the agent has closed', async () => {
    const w = create('agent-2')
    const file = w.getFilePath()
    // As many as run at once for one file, and those after them wait.
    const pending = Array.from({ length: 6 }, () => query(ENDLESS, undefined, w))
    await sleep(300)
    w.close()
    // Time for one to start.
    await sleep(1000)
    expect(sidecars(file)).toEqual([])
    unlinkSync(file)
    for (const result of await Promise.all(pending)) expect(result.isError).toBe(true)
  }, 30_000)
})
