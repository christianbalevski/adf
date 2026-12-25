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
    ["DELETE FROM local_kv WHERE v = 'x'"],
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
    ["UPDATE local_small SET n = 1 WHERE id = 1 AND body LIKE '%a%b%c%d%e%f%g%'"],
    ['INSERT INTO local_small (n) SELECT json FROM json_each(?)', ['[1,2,3]']],
    ["INSERT INTO local_small (n) SELECT json_extract(@j, '$[' || key || ']') FROM json_each(@j)", [{ j: JSON.stringify(Array.from({ length: 5000 }, () => 1)) }]],
    // Work done out of sight
    ['INSERT INTO local_watched VALUES (1)'],
    ['DELETE FROM local_parent WHERE id = 1'],
    ['DROP TABLE local_parent'],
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
