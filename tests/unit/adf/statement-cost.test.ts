import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { AdfDatabase } from '../../../src/main/adf/adf-database'

/** Which writes db_execute runs on the event loop: only those certain to be quick. */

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
  db.executeSQL("CREATE TABLE local_ids (id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))), at TEXT DEFAULT (datetime('now')), v)")
  db.executeSQL('CREATE TABLE local_auto (id INTEGER PRIMARY KEY AUTOINCREMENT, v)')
  db.executeSQL('CREATE TABLE local_kv (k TEXT PRIMARY KEY, v) WITHOUT ROWID')
  db.executeSQL('CREATE TABLE local_parent (id INTEGER PRIMARY KEY)')
  db.executeSQL('CREATE TABLE local_child (id INTEGER PRIMARY KEY, p REFERENCES local_parent ON DELETE CASCADE)')
  db.executeSQL('CREATE TABLE local_watched (v)')
  db.executeSQL('CREATE TRIGGER local_tr AFTER INSERT ON local_watched BEGIN DELETE FROM local_small WHERE n = new.v; END')
  db.executeSQL('CREATE VIRTUAL TABLE local_fts USING fts5(body)')
  db.executeSQL('CREATE VIRTUAL TABLE local_vec USING vec0(embedding float[2])')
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
  trigger('local_scan', 'AFTER INSERT', 'UPDATE local_large SET n = 0 WHERE n = new.v')
  trigger('local_double', 'AFTER INSERT', 'UPDATE local_small SET body = body || body WHERE id = 1')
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
  db.executeSQL('INSERT INTO local_b2 (id) SELECT id FROM local_large')
  // Many rows with the same key
  db.executeSQL('CREATE TABLE local_c1 (id INTEGER PRIMARY KEY, n INTEGER, body, b INTEGER REFERENCES local_b1 ON DELETE CASCADE)')
  db.executeSQL('CREATE INDEX local_c1_b ON local_c1(b)')
  db.executeSQL('INSERT INTO local_c1 (id) SELECT id FROM local_large')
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
    ['INSERT INTO local_auto (v) SELECT value FROM json_each(?)', [JSON.stringify(Array.from({ length: 500 }, (_, i) => i))]],
    ["INSERT INTO local_large (n, body) SELECT value ->> '$.n', json_extract(value, '$.b') FROM json_each(?)", [JSON.stringify(Array.from({ length: 50 }, (_, i) => ({ n: i, b: `b${i}` })))]],
    ['INSERT INTO local_child (p) VALUES (1)'],
    ['UPDATE local_large SET body = body || ? WHERE id = ?', ['more', 7]],
    ['UPDATE local_large SET n = 1 WHERE body = ?', ['body 7']],
    ['UPDATE local_kv SET v = 1 WHERE k = ?', ['a']],
    ['UPDATE local_small SET n = 2 WHERE n = 1'],
    ['UPDATE local_small SET n = (SELECT max(n) + 1 FROM local_small) WHERE id = 4'],
    ['INSERT INTO local_large (id) VALUES ((SELECT coalesce(max(id), 0) + 1 FROM local_large))'],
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
    ['DELETE FROM local_a1 WHERE id = 1'],
    ['DELETE FROM local_b1 WHERE id = 1'],
    ['DELETE FROM local_owner WHERE id = 1'],
    ["UPDATE local_c1 SET body = datetime('now') WHERE b = 1"],
    ['DELETE FROM local_c1 WHERE b = ?', [1]],
    // Small scans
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

  it('many rows of values', () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => `(${i})`).join(', ')
    expect(quick(`INSERT INTO local_large (n) VALUES ${rows(2000)}`)).toBe(true)
  })
})

describe('not certain to be quick', () => {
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
    ['UPDATE local_small SET n = (SELECT count(*) FROM local_small a, local_small b WHERE a.n < b.n) WHERE id = 1'],
    ['WITH m AS MATERIALIZED (SELECT * FROM local_small) INSERT INTO local_small (n) SELECT a.n FROM m a, m b, m c'],
    ['INSERT INTO local_small (n) SELECT a.value FROM json_each(@j) a, json_each(@j) b, json_each(@j) c', [{ j: JSON.stringify(Array.from({ length: 300 }, () => 1)) }]],
    // Much to read
    ['UPDATE local_large SET n = 2 WHERE n = 1'],
    ['INSERT INTO local_small (n) SELECT n FROM local_large'],
    ['INSERT INTO local_small (n) SELECT count(*) FROM local_large GROUP BY n'],
    // Large results from small arguments
    ['INSERT INTO local_small (n) VALUES (randomblob(400000000))'],
    ['INSERT INTO local_small (n) VALUES (randomblob(?))', [400_000_000]],
    ['INSERT INTO local_small (n) VALUES ("randomblob"(400000000))'],
    ['INSERT INTO local_small (n) VALUES (zeroblob(400000000))'],
    ["INSERT INTO local_small (n) VALUES (printf('%400000000d', 1))"],
    ["INSERT INTO local_small (n) VALUES (replace(?, 'a', ?))", ['a'.repeat(1000), 'b'.repeat(1000)]],
    [`INSERT INTO local_small (n) SELECT ${Array(30).fill('v').reduce((v) => `(${v}||${v})`.length > 5000 ? v : `(${v}||${v})`)} FROM (SELECT ? AS v)`, ['x'.repeat(100)]],
    ['INSERT INTO local_huge_default (a) VALUES (1)'],
    ['INSERT INTO local_huge_check (a) VALUES (1)'],
    ['UPDATE local_small SET n = 1 WHERE ? LIKE ?', ['a'.repeat(9000), `%${'a'.repeat(4000)}b%`]],
    ['UPDATE local_small SET n = 1 WHERE trim(?, ?) = n', ['a'.repeat(9000), `${'b'.repeat(9000)}a`]],
    ["INSERT INTO local_large (id, body) VALUES " + Array(40).fill("(7, 'x')").join(', ') + ' ON CONFLICT (id) DO UPDATE SET body = body || body'],
    ['INSERT INTO local_small (n) SELECT json FROM json_each(?)', ['[1,2,3]']],
    ["INSERT INTO local_small (n) SELECT json_extract(@j, '$[' || key || ']') FROM json_each(@j)", [{ j: JSON.stringify(Array.from({ length: 5000 }, () => 1)) }]],
    // Work done out of sight
    ['INSERT INTO local_endless (v) VALUES (1)'],
    ['INSERT INTO local_scan (v) VALUES (1)'],
    ['INSERT INTO local_double (v) SELECT 1 FROM local_small LIMIT 40'],
    ['INSERT INTO local_own (v) SELECT 1 FROM local_small a, local_a1'],
    ['INSERT INTO local_ping (v) SELECT 1 FROM local_small'],
    ['DELETE FROM local_tree WHERE id = 1'],
    ['DELETE FROM local_b0 WHERE id = 1'], // No index: reads all of local_b2.
    ['DROP TABLE local_parent'],
    ['DELETE FROM local_owner2 WHERE id = 1'],
    ['DELETE FROM local_c1 WHERE b = 1 AND n % 2'],
    ['UPDATE local_c1 SET n = (SELECT count(*) FROM local_small WHERE n = local_c1.n) WHERE b = 1'],
    ['UPDATE local_c1 SET body = ? WHERE b = 1', ['x'.repeat(100_000)]],
    ['UPDATE local_small SET body = ? WHERE id > 2', ['x'.repeat(1_000_000)]],
    ['INSERT INTO local_rebuild (v) VALUES (1)'],
    ['INSERT INTO local_rebuild2 (v) VALUES (1)'],
    ["INSERT INTO local_rebuild3 (v) VALUES ('rebuild')"],
    ['INSERT INTO local_rebuild4 (v) VALUES (1)'],
    ["INSERT INTO local_docs (body) VALUES (?)", ['word '.repeat(200_000)]],
    ["INSERT INTO local_docs_fts(local_docs_fts, rowid, body) VALUES (?, 1, 'x')", ['rebuild']],
    ["INSERT INTO local_fts (local_fts) VALUES ('rebuild')"],
    [`INSERT INTO local_fts ("local_fts") VALUES ('optimize')`],
    ["DELETE FROM local_fts WHERE local_fts MATCH 'fox'"],
    ["DELETE FROM local_fts WHERE body = 'fox'"],
    ["INSERT INTO local_small (n) SELECT rowid FROM local_vec WHERE embedding MATCH '[1, 2]' AND k = 3"],
    ['DELETE FROM local_vec'],
    ['INSERT INTO local_small (n) SELECT name FROM dbstat'],
    ['INSERT INTO local_small (n) SELECT * FROM pragma_integrity_check'],
  ])('%s', (sql, params) => {
    if (sql.startsWith('WITH')) sql = sql.replace(/^(WITH .*\)) (INSERT INTO local_small \(n\)) /, '$2 $1 ')
    expect(quick(sql, params)).toBe(false)
  })
})
