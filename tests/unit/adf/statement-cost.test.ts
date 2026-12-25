import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { AdfDatabase } from '../../../src/main/adf/adf-database'

/** Which writes db_execute runs on the event loop: those that cannot hold it up for long. */

let dir: string
let db: AdfDatabase

const quick = (sql: string, params?: unknown[]): boolean => db.isQuickWrite(sql, params, db.analyzeStatement(sql, params))

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'adf-cost-'))
  db = AdfDatabase.create(join(dir, 'agent-1.adf'), { name: 'agent-1' })
  const fill = (table: string, rows: number) =>
    db.executeSQL(`INSERT INTO ${table} WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${rows}) SELECT x, x % 7, 'body ' || x FROM c`)
  const fillDocs = (table: string, rows: number) =>
    db.executeSQL(`INSERT INTO ${table} (id, body) WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${rows}) SELECT x, 'body ' || x FROM c`)
  db.executeSQL('CREATE TABLE local_small (id INTEGER PRIMARY KEY, n, body TEXT)')
  fill('local_small', 500)
  db.executeSQL('CREATE TABLE local_large (id INTEGER PRIMARY KEY, n, body TEXT UNIQUE)')
  fill('local_large', 60_000)
  db.executeSQL('CREATE TABLE local_huge (id INTEGER PRIMARY KEY, n, body TEXT)')
  fill('local_huge', 400_000)
  db.executeSQL("CREATE TABLE local_ids (id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))), at TEXT DEFAULT (datetime('now')), v)")
  db.executeSQL('CREATE TABLE local_auto (id INTEGER PRIMARY KEY AUTOINCREMENT, v)')
  db.executeSQL('CREATE TABLE local_stamped (id INTEGER PRIMARY KEY AUTOINCREMENT, v, at DEFAULT CURRENT_TIMESTAMP, day DEFAULT CURRENT_DATE, hour DEFAULT CURRENT_TIME)')
  fill('local_stamped (id, v, day)', 400_000)
  db.executeSQL('CREATE TABLE local_kv (k TEXT PRIMARY KEY, v) WITHOUT ROWID')
  db.executeSQL('CREATE TABLE local_parent (id INTEGER PRIMARY KEY)')
  db.executeSQL('CREATE TABLE local_child (id INTEGER PRIMARY KEY, p REFERENCES local_parent ON DELETE CASCADE)')
  db.executeSQL('CREATE TABLE local_watched (v)')
  db.executeSQL('CREATE TRIGGER local_tr AFTER INSERT ON local_watched BEGIN DELETE FROM local_small WHERE n = new.v; END')
  db.executeSQL('CREATE VIRTUAL TABLE local_fts USING fts5(body)')
  db.executeSQL('CREATE VIRTUAL TABLE local_vec USING vec0(embedding float[2])')
  // Larger ones: 6,000 rows, and 60,000 of local_docs_fts below
  const six = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 6000)'
  db.executeSQL('CREATE VIRTUAL TABLE local_fts6 USING fts5(body)')
  db.executeSQL(`INSERT INTO local_fts6 (body) ${six} SELECT 'fox ' || x FROM c`)
  db.executeSQL('CREATE VIRTUAL TABLE local_old6 USING fts4(body)')
  db.executeSQL(`INSERT INTO local_old6 (body) ${six} SELECT 'fox ' || x FROM c`)
  db.executeSQL('CREATE VIRTUAL TABLE local_vec6 USING vec0(embedding float[2])')
  db.executeSQL(`INSERT INTO local_vec6 (rowid, embedding) ${six} SELECT x, '[1, 2]' FROM c`)
  // Triggers and foreign keys
  db.executeSQL('CREATE TABLE local_docs (id INTEGER PRIMARY KEY, body TEXT, at)')
  fillDocs('local_docs', 60_000)
  db.executeSQL("CREATE VIRTUAL TABLE local_docs_fts USING fts5(body, content='local_docs', content_rowid='id')")
  db.executeSQL('CREATE TRIGGER local_docs_ai AFTER INSERT ON local_docs BEGIN INSERT INTO local_docs_fts(rowid, body) VALUES (new.id, new.body); END')
  db.executeSQL("CREATE TRIGGER local_docs_ad AFTER DELETE ON local_docs BEGIN INSERT INTO local_docs_fts(local_docs_fts, rowid, body) VALUES('delete', old.id, old.body); END")
  db.executeSQL(`CREATE TRIGGER local_docs_au AFTER UPDATE ON local_docs BEGIN
    INSERT INTO "local_docs_fts"("local_docs_fts", rowid, body) VALUES ('delete', old.id, coalesce(old.body, ''));
    INSERT INTO local_docs_fts(rowid, body) VALUES (new.id, new.body);
  END`)
  const trigger = (table: string, event: string, body: string) => {
    db.executeSQL(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, v, at)`)
    db.executeSQL(`CREATE TRIGGER ${table}_tr ${event} ON ${table} BEGIN ${body}; END`)
  }
  trigger('local_touch', 'AFTER UPDATE', "UPDATE local_touch SET at = datetime('now') WHERE id = new.id")
  trigger('local_chain3', 'AFTER INSERT', 'INSERT INTO local_auto (v) VALUES (new.v)')
  trigger('local_chain2', 'AFTER INSERT', "INSERT INTO local_chain3 (v) VALUES ('2: ' || new.v)")
  trigger('local_chain1', 'AFTER INSERT', "INSERT INTO local_chain2 (v) VALUES ('1: ' || new.v)")
  trigger('local_counts', 'AFTER INSERT', 'INSERT INTO local_kv VALUES (new.v, 1) ON CONFLICT (k) DO UPDATE SET v = v + 1')
  trigger('local_rebuild', 'AFTER INSERT', "INSERT INTO local_docs_fts(local_docs_fts) VALUES ('rebuild')")
  trigger('local_rebuild2', 'AFTER INSERT', "INSERT INTO local_docs_fts(local_docs_fts, rowid, body) VALUES ('delete', 1, 'x'), ('rebuild', NULL, NULL)")
  trigger('local_rebuild3', 'AFTER INSERT', 'INSERT INTO local_docs_fts(local_docs_fts) VALUES (new.v)')
  trigger('local_rebuild4', 'AFTER INSERT', "INSERT INTO local_docs_fts(rowid, -- into\n local_docs_fts) VALUES (NULL, 'rebuild')")
  trigger('local_endless', 'AFTER INSERT', 'INSERT INTO local_auto (v) WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT x FROM c')
  trigger('local_scan', 'AFTER INSERT', 'UPDATE local_huge SET n = 0 WHERE n = new.v')
  trigger('local_own', 'AFTER INSERT', 'INSERT INTO local_auto (v) SELECT v FROM local_own')
  trigger('local_ping', 'AFTER INSERT', 'INSERT INTO local_auto (v) VALUES (1)')
  db.executeSQL('CREATE TRIGGER local_ping2 AFTER INSERT ON local_ping BEGIN INSERT INTO local_ping (v) SELECT 1 FROM local_small; END')
  db.executeSQL('CREATE TABLE local_tree (id INTEGER PRIMARY KEY, up INTEGER REFERENCES local_tree ON DELETE CASCADE)')
  db.executeSQL('CREATE TABLE local_a1 (id INTEGER PRIMARY KEY)')
  db.executeSQL('CREATE TABLE local_a2 (id INTEGER PRIMARY KEY, a INTEGER REFERENCES local_a1 ON DELETE CASCADE)')
  db.executeSQL('CREATE TABLE local_a3 (id INTEGER PRIMARY KEY, a INTEGER REFERENCES local_a2 ON DELETE SET NULL)')
  db.executeSQL('CREATE TABLE local_b1 (id INTEGER PRIMARY KEY)')
  db.executeSQL('CREATE TABLE local_b0 (id INTEGER PRIMARY KEY)')
  db.executeSQL('CREATE TABLE local_b2 (id INTEGER PRIMARY KEY, n, body, b INTEGER REFERENCES local_b0 ON DELETE CASCADE)')
  db.executeSQL('INSERT INTO local_b2 (id) SELECT id FROM local_huge')
  // Many rows can have the same key, and in local_d1 they are too many
  db.executeSQL('CREATE TABLE local_c1 (id INTEGER PRIMARY KEY, n INTEGER, body, b INTEGER REFERENCES local_b1 ON DELETE CASCADE)')
  db.executeSQL('CREATE INDEX local_c1_b ON local_c1(b)')
  db.executeSQL('INSERT INTO local_c1 (id) SELECT id FROM local_large')
  db.executeSQL('CREATE TABLE local_d1 (id INTEGER PRIMARY KEY, n INTEGER, b INTEGER)')
  db.executeSQL('CREATE INDEX local_d1_b ON local_d1(b)')
  db.executeSQL('INSERT INTO local_d1 (id) SELECT id FROM local_huge')
  trigger('local_owner', 'AFTER DELETE', 'DELETE FROM local_c1 WHERE b = old.id')
  trigger('local_owner2', 'AFTER DELETE', 'DELETE FROM local_c1 WHERE b = old.id AND n % 2')
  db.executeSQL('CREATE TABLE local_huge_default (a, b DEFAULT (hex(zeroblob(400000000))))')
  db.executeSQL('CREATE TABLE local_huge_check (a CHECK (length(randomblob(400000000)) > 0))')
})

afterAll(() => {
  db.close()
  rmSync(dir, { recursive: true })
})

describe('quick', () => {
  it.each<[string, unknown[]?]>([
    ['INSERT INTO local_large (n, body) VALUES (?, ?)', [1, 'x']],
    ['INSERT INTO local_large (n, body) VALUES (?, ?)', [Buffer.alloc(5_000_000), 'x']],
    ['INSERT INTO local_large (n, body) VALUES (1, ?), (2, ?), (3, ?)', ['x', 'y', 'z']],
    ["INSERT INTO local_large (id, body) VALUES (7, 'x') ON CONFLICT (id) DO UPDATE SET body = excluded.body, n = n + 1"],
    ["INSERT OR REPLACE INTO local_large VALUES (7, 1, 'x')"],
    ['INSERT INTO local_ids (v) VALUES (?)', ['x']],
    ["INSERT INTO local_ids (v) VALUES (json_object('a', ?, 'b', ?))", ['x', 1]],
    ['INSERT INTO local_auto (v) VALUES (1) RETURNING id'],
    ['INSERT INTO local_stamped (v) VALUES (1)'],
    ['INSERT INTO local_auto (v) SELECT value FROM json_each(?)', [JSON.stringify(Array.from({ length: 500 }, (_, i) => i))]],
    ["INSERT INTO local_large (n, body) SELECT value ->> '$.n', json_extract(value, '$.b') FROM json_each(?)", [JSON.stringify(Array.from({ length: 50 }, (_, i) => ({ n: i, b: `b${i}` })))]],
    ['INSERT INTO local_child (p) VALUES (1)'],
    ['UPDATE local_large SET body = body || ? WHERE id = ?', ['more', 7]],
    ['UPDATE local_large SET n = 1 WHERE body = ?', ['body 7']],
    ['UPDATE local_kv SET v = 1 WHERE k = ?', ['a']],
    ['UPDATE local_small SET n = 2 WHERE n = 1'],
    ['UPDATE local_small SET n = (SELECT max(n) + 1 FROM local_small) WHERE id = 4'],
    ['INSERT INTO local_huge (id) VALUES ((SELECT coalesce(max(id), 0) + 1 FROM local_huge))'],
    ['DELETE FROM local_large WHERE id = ?', [7]],
    ['DELETE FROM local_large WHERE id IN (1, 2, 3)'],
    ['DELETE FROM local_child WHERE id = 1'],
    ['DELETE FROM local_large'],
    ["INSERT INTO local_fts (body) VALUES ('red fox')"],
    ["UPDATE local_fts SET body = 'blue' WHERE rowid = 1"],
    ['DELETE FROM local_fts WHERE rowid = 1'],
    ["INSERT INTO local_vec (rowid, embedding) VALUES (1, '[1, 2]')"],
    ['INSERT INTO local_vec (rowid, embedding) VALUES (1, vec_f32(?))', [Buffer.alloc(8)]],
    ["UPDATE local_vec SET embedding = '[1, 2]' WHERE rowid = 1"],
    ['DELETE FROM local_vec WHERE rowid = 1'],
    // Triggers and foreign-key actions
    ["INSERT INTO local_docs (body) VALUES ('red fox')"],
    ['UPDATE local_docs SET body = ? WHERE id = ?', ['red hen', 7]],
    ['DELETE FROM local_docs WHERE id = 7'],
    ["INSERT INTO local_docs_fts(local_docs_fts, rowid, body) VALUES ('delete', ?, ?)", [7, 'body 7']],
    ['UPDATE local_touch SET v = 1 WHERE id = 1'],
    ["INSERT INTO local_chain1 (v) VALUES ('x')"],
    ["INSERT INTO local_counts (v) VALUES ('x'), ('y')"],
    ['INSERT INTO local_watched VALUES (1)'],
    ['DELETE FROM local_parent WHERE id = 1'],
    ['DELETE FROM local_b1 WHERE id = 1'],
    ['DELETE FROM local_owner WHERE id = 1'],
    ["UPDATE local_c1 SET body = datetime('now') WHERE b = 1"],
    ['DELETE FROM local_c1 WHERE b = ?', [1]],
    ['DELETE FROM local_owner2 WHERE id = 1'],
    ['DELETE FROM local_c1 WHERE b = 1 AND n % 2'],
    ['UPDATE local_d1 SET n = 1 WHERE b = 1'],
    ['INSERT INTO local_b0 VALUES (1), (2)'], // Its children, without an index, only matter when a foreign key is violated.
    ["INSERT INTO local_chain1 (v) VALUES ('x'), ('y')"], // Ends in a table with AUTOINCREMENT.
    ['DELETE FROM local_fts WHERE rowid IN (SELECT value FROM json_each(?))', ['[1, 2]']],
    // Small tables, in any shape
    ['DELETE FROM local_a1 WHERE id = 1'],
    ['DELETE FROM local_tree WHERE id = 1'],
    ['DROP TABLE local_parent'],
    ['INSERT INTO local_small (n) SELECT count(*) FROM local_small GROUP BY n'],
    ['DELETE FROM local_small WHERE id NOT IN (SELECT id FROM local_small ORDER BY id DESC LIMIT 100)'],
    ['INSERT INTO local_small (n) SELECT DISTINCT n FROM local_large ORDER BY n DESC LIMIT 5'],
    ['INSERT INTO local_auto (v) SELECT n FROM local_small WHERE n > 1 GROUP BY n HAVING count(*) > (SELECT count(*) FROM local_kv)'],
    ['DELETE FROM local_large WHERE n NOT IN (SELECT n FROM local_small)'],
    ['UPDATE local_small SET n = (SELECT count(*) FROM local_a1 WHERE id < local_small.n)'],
    // Scans
    ['UPDATE local_large SET n = 2 WHERE n = 1'],
    ['INSERT INTO local_small (n) SELECT n FROM local_large'],
    ['INSERT INTO local_small (n) SELECT json FROM json_each(?)', ['[1,2,3]']],
    ["UPDATE local_small SET n = 1 WHERE body LIKE 'body 1%'"],
    ["UPDATE local_small SET n = 1 WHERE body LIKE '%' || ? || '%' AND n > 2", ['1']],
    ["DELETE FROM local_small WHERE body GLOB '*[a-z]*1'"],
    ["UPDATE local_small SET body = trim(body) || '.' WHERE body NOT LIKE ?", ['%.']],
    ["DELETE FROM local_kv WHERE v = 'x'"],
    ['CREATE TABLE local_new (id INTEGER PRIMARY KEY, a UNIQUE)'],
    ['CREATE TABLE IF NOT EXISTS local_small (id)'],
    ['CREATE TABLE local_new AS SELECT * FROM local_small'],
    ['CREATE VIRTUAL TABLE local_new USING fts5(a)'],
    ['CREATE VIRTUAL TABLE local_new USING vec0(e float[384])'],
    ['DROP TABLE local_large'],
    ['DROP TABLE local_fts'],
    ['DROP TABLE IF EXISTS local_none'],
  ])('%s', (sql, params) => expect(quick(sql, params)).toBe(true))

  it('a search in a small FTS or vector table, whatever the size of the file', () => {
    const big = AdfDatabase.create(join(dir, 'agent-2.adf'), { name: 'agent-2' })
    big.executeSQL('CREATE TABLE local_small (n)')
    big.executeSQL('CREATE TABLE local_blob AS SELECT zeroblob(80000000) AS b')
    big.executeSQL('CREATE VIRTUAL TABLE local_fts USING fts5(body)')
    big.executeSQL("INSERT INTO local_fts VALUES ('red fox')")
    big.executeSQL('CREATE VIRTUAL TABLE local_vec USING vec0(embedding float[2])')
    // The text of this one is in local_texts.
    big.executeSQL('CREATE TABLE local_texts AS SELECT zeroblob(80000000) AS body')
    big.executeSQL("CREATE VIRTUAL TABLE local_ext USING fts5(body, content='local_texts')")
    const isQuick = (sql: string) => big.isQuickWrite(sql, undefined, big.analyzeStatement(sql))
    expect(isQuick("INSERT INTO local_small (n) SELECT rowid FROM local_fts WHERE local_fts MATCH 'fox'")).toBe(true)
    expect(isQuick("INSERT INTO local_small (n) SELECT rowid FROM local_vec WHERE embedding MATCH '[1, 2]' AND k = 3")).toBe(true)
    expect(isQuick("INSERT INTO local_small (n) SELECT body FROM local_ext WHERE local_ext MATCH 'fox'")).toBe(false)
    big.close()
  })

  it('looks at each table once, and at its rows only if that can make a difference', () => {
    const small = AdfDatabase.create(join(dir, 'agent-3.adf'), { name: 'agent-3' })
    small.executeSQL('CREATE TABLE local_a (v)')
    small.executeSQL('CREATE TABLE local_b (n)')
    small.executeSQL('CREATE TRIGGER local_t AFTER INSERT ON local_a BEGIN UPDATE local_b SET n = 1 WHERE n = 2; UPDATE local_b SET n = 2 WHERE n = 3; DELETE FROM local_b WHERE n = 4; END')
    const looks = small as unknown as { maxRows: () => number; tableBytes: () => number }
    const [rows, bytes] = [vi.spyOn(looks, 'maxRows'), vi.spyOn(looks, 'tableBytes')]
    const sql = 'INSERT INTO local_a VALUES (1)'
    expect(small.isQuickWrite(sql, undefined, small.analyzeStatement(sql))).toBe(true)
    expect(rows).toHaveBeenCalledTimes(1)
    expect(bytes).not.toHaveBeenCalled()
    small.close()
  })

  it('many rows of values', () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => `(${i})`).join(', ')
    expect(quick(`INSERT INTO local_large (n) VALUES ${rows(2000)}`)).toBe(true)
    // More of them than a function can have arguments.
    const literals = Array.from({ length: 12_000 }, (_, i) => `(${i}, 1, 2, 3, 4, 5, 6, 7, 8, 9)`).join(', ')
    db.executeSQL('CREATE TABLE local_ten (a, b, c, d, e, f, g, h, i, j)')
    expect(quick(`INSERT INTO local_ten VALUES ${literals}`)).toBe(true)
    expect(quick(`INSERT INTO local_small (body) VALUES ${Array.from({ length: 1500 }, () => `('${'x'.repeat(500)}')`).join(', ')}`)).toBe(true)
  })
})

describe('possibly slow', () => {
  const ENDLESS = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT x FROM c'
  it.each<[string, unknown[]?]>([
    // Endless, or as good as
    [`INSERT INTO local_small (n) ${ENDLESS}`],
    [`INSERT INTO local_small (n) SELECT x FROM (${ENDLESS}) LIMIT 5`],
    [`INSERT INTO local_small (n) VALUES ((SELECT max(x) FROM (${ENDLESS})))`],
    [`UPDATE local_small SET n = (SELECT count(*) FROM (${ENDLESS})) WHERE id = 1`],
    [`DELETE FROM local_small WHERE id = 1 AND EXISTS (SELECT 1 FROM (${ENDLESS}) WHERE x < 0)`],
    [`CREATE TABLE local_new AS ${ENDLESS}`],
    ['INSERT INTO local_small (n) SELECT 1 FROM local_small a, local_small b, local_small c'],
    ['UPDATE local_small SET n = (SELECT count(*) FROM local_small a, local_large b WHERE a.n < b.n) WHERE id = 1'],
    ['WITH m AS MATERIALIZED (SELECT * FROM local_small) INSERT INTO local_small (n) SELECT a.n FROM m a, m b, m c'],
    ['INSERT INTO local_small (n) SELECT a.value FROM json_each(@j) a, json_each(@j) b, json_each(@j) c', [{ j: JSON.stringify(Array.from({ length: 300 }, () => 1)) }]],
    // Small tables, but each row of one goes through another
    ['UPDATE local_small SET n = (SELECT count(*) FROM local_small b WHERE b.n < local_small.n)'],
    ['INSERT INTO local_auto (v) SELECT n FROM local_small a GROUP BY id HAVING count(*) > (SELECT count(*) FROM local_small b WHERE b.n < a.n)'],
    ['INSERT INTO local_auto (v) SELECT (SELECT count(*) FROM local_small b WHERE b.n < q.c) FROM (SELECT count(*) AS c FROM local_small GROUP BY id) q'],
    ['INSERT INTO local_auto (v) SELECT a.n FROM (SELECT DISTINCT n, id FROM local_small) a, (SELECT DISTINCT n, id FROM local_small) b'],
    ['INSERT INTO local_small (n) SELECT a.name FROM sqlite_master a, sqlite_master b, sqlite_master c, sqlite_master d'],
    ['INSERT INTO local_small (n) SELECT count(*) FROM local_huge GROUP BY n % 3'],
    ['INSERT INTO local_watched SELECT 1 FROM local_small'],
    ['INSERT INTO local_small (n) SELECT * FROM pragma_integrity_check'],
    ['INSERT INTO local_auto (v) SELECT count(*) FROM local_small a LEFT JOIN local_d1 d ON 1 WHERE d.b < 48 OR d.id = a.id'], // One index for each side of the OR.
    // Many rows, each with a trigger or a change to an index
    ["DELETE FROM local_docs WHERE body LIKE '%7'"],
    ['INSERT INTO local_fts (body) SELECT body FROM local_large'],
    // Much to read
    [`UPDATE local_small SET n = 1 WHERE n > (SELECT count(*) FROM local_huge)`],
    [`INSERT INTO local_small (n) VALUES (${Array.from({ length: 10 }, (_, i) => `(SELECT sum(n) FROM local_large WHERE id > ${i})`).join(' + ')})`],
    ['UPDATE local_huge SET n = 2 WHERE n = 1'],
    ['INSERT INTO local_small (n) SELECT n FROM local_huge'],
    ['INSERT INTO local_small (n) SELECT count(*) FROM local_huge GROUP BY n'],
    // Large results from small arguments
    ['INSERT INTO local_small (n) VALUES (randomblob(400000000))'],
    ['INSERT INTO local_small (n) VALUES (randomblob(?))', [400_000_000]],
    ['INSERT INTO local_small (n) VALUES ("randomblob"(400000000))'],
    ['INSERT INTO local_small (n) VALUES (zeroblob(400000000))'],
    ["INSERT INTO local_small (n) VALUES (printf('%400000000d', 1))"],
    ['INSERT INTO local_huge_default (a) VALUES (1)'],
    ['INSERT INTO local_huge_check (a) VALUES (1)'],
    // Work done out of sight
    ['INSERT INTO local_endless (v) VALUES (1)'],
    ['INSERT INTO local_scan (v) VALUES (1)'],
    ['INSERT INTO local_own (v) SELECT 1 FROM local_small a, local_small b'],
    ['INSERT INTO local_ping (v) SELECT 1 FROM local_small'],
    ['DELETE FROM local_b0 WHERE id = 1'], // No index: reads all of local_b2.
    ['UPDATE local_c1 SET n = (SELECT count(*) FROM local_large WHERE n = local_c1.n) WHERE b = 1'],
    ['UPDATE local_c1 SET body = ? WHERE b = 1', ['x'.repeat(1_000_000)]],
    ['UPDATE local_small SET body = ? WHERE id > 2', ['x'.repeat(1_000_000)]],
    ['INSERT INTO local_rebuild (v) VALUES (1)'],
    ['INSERT INTO local_rebuild2 (v) VALUES (1)'],
    ["INSERT INTO local_rebuild3 (v) VALUES ('rebuild')"],
    ['INSERT INTO local_rebuild4 (v) VALUES (1)'],
    ["INSERT INTO local_docs_fts(local_docs_fts, rowid, body) VALUES (?, 1, 'x')", ['rebuild']],
    ["INSERT INTO local_fts (local_fts) VALUES ('rebuild')"],
    [`INSERT INTO local_fts ("local_fts") VALUES ('optimize')`],
    ["DELETE FROM local_fts6 WHERE local_fts6 MATCH 'fox'"],
    ["DELETE FROM local_fts6 WHERE body = 'fox'"],
    ['DELETE FROM local_fts6 WHERE rowid NOT IN (SELECT value FROM json_each(?))', ['[1, 2]']],
    ['DELETE FROM local_old6 WHERE rowid NOT IN (SELECT value FROM json_each(?))', ['[1, 2]']],
    ["INSERT INTO local_small (n) SELECT rowid FROM local_docs_fts WHERE local_docs_fts MATCH 'body'"],
    ['DELETE FROM local_vec6'],
    ['DELETE FROM local_vec6 WHERE rowid IN (1, 2, 3)'], // vec0 goes through all of it for this.
  ])('%s', (sql, params) => {
    if (sql.startsWith('WITH')) sql = sql.replace(/^(WITH .*\)) (INSERT INTO local_small \(n\)) /, '$2 $1 ')
    expect(quick(sql, params)).toBe(false)
  })
})
