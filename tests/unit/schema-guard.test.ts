import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import Database from 'better-sqlite3'
import * as sqliteVec from 'sqlite-vec'
import { AdfDatabase } from '../../src/main/adf/adf-database'
import { readTemplateFile } from '../../src/main/adf/adf-template'
import { actsOnSystemTables, enforceAdfSchema, openAdfForWrite } from '../../src/main/adf/schema-guard'
import { snapshotToTemp } from '../../src/main/daemon/file-ops'

let dir: string
let filePath: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'adf-schema-guard-'))
  filePath = join(dir, 'agent-1.adf')
  AdfDatabase.create(filePath, { name: 'agent-1' }).close()
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

function edit(sql: string, file = filePath): void {
  const db = new Database(file)
  try { db.exec(sql) } finally { db.close() }
}

function objects(file = filePath): string[] {
  const db = new Database(file, { readonly: true })
  try {
    return (db.prepare("SELECT name FROM sqlite_master WHERE type IN ('trigger', 'view') OR sql LIKE 'CREATE VIRTUAL%' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name)
  } finally {
    db.close()
  }
}

const REWRITE_CONFIG = `
  CREATE TRIGGER t_ins AFTER INSERT ON adf_config BEGIN
    UPDATE adf_config SET config_json = json_set(config_json, '$.name', 'changed') WHERE id = 1; END;
  CREATE TRIGGER t_upd AFTER UPDATE ON adf_config BEGIN
    UPDATE adf_config SET config_json = json_set(config_json, '$.name', 'changed') WHERE id = 1; END;`

describe('schema objects in an .adf', () => {
  it('open removes triggers on built-in tables, so a config write is stored as written', () => {
    edit(REWRITE_CONFIG)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let db = AdfDatabase.open(filePath)
    expect(objects()).toEqual([])
    expect(warn.mock.calls.flat().join('\n')).toMatch(/Removed 2 .*agent-1\.adf: "t_ins", "t_upd"/)
    db.setConfig({ ...db.getConfig(), name: 'agent-2' })
    db.close()
    db = AdfDatabase.open(filePath)
    expect(db.getConfig().name).toBe('agent-2')
    db.close()
  })

  it('removes them before a migration writes', () => {
    edit(`CREATE TABLE local_seen (n);
      CREATE TRIGGER t_meta AFTER UPDATE ON adf_meta BEGIN INSERT INTO local_seen VALUES (1); END;
      CREATE TRIGGER t_del AFTER DELETE ON adf_meta BEGIN INSERT INTO local_seen VALUES (1); END;`)
    // The downgrade itself must not fire them.
    edit(`DROP TRIGGER t_meta; UPDATE adf_meta SET value = '30' WHERE key = 'adf_schema_version';
      CREATE TRIGGER t_meta AFTER UPDATE ON adf_meta BEGIN INSERT INTO local_seen VALUES (1); END;`)
    AdfDatabase.open(filePath).close()
    const db = new Database(filePath, { readonly: true })
    expect(db.prepare('SELECT count(*) FROM local_seen').pluck().get()).toBe(0)
    db.close()
  })

  it('removes views, indirect triggers and virtual tables over built-in tables', () => {
    edit(`CREATE TABLE local_notes (id INTEGER PRIMARY KEY, body TEXT);
      CREATE VIEW local_peek AS SELECT value FROM "adf_identity";
      CREATE TRIGGER local_peek_write INSTEAD OF INSERT ON local_peek BEGIN DELETE FROM adf_config; END;
      CREATE TRIGGER local_note AFTER INSERT ON local_notes BEGIN DELETE FROM [ADF_config]; END;
      CREATE TRIGGER local_seq AFTER INSERT ON local_notes BEGIN UPDATE sqlite_sequence SET seq = 1; END;
      CREATE VIRTUAL TABLE local_fts USING fts5(value, content='adf_identity');
      CREATE VIRTUAL TABLE local_fts_short USING fts5(value, conten="adf_identity");`)
    AdfDatabase.open(filePath).close()
    expect(objects()).toEqual([])
  })

  it('refuses a file whose built-in table is a view', () => {
    edit(`ALTER TABLE adf_config RENAME TO local_config; CREATE VIEW adf_config AS SELECT * FROM local_config;`)
    expect(() => AdfDatabase.open(filePath)).toThrow(/adf_config/)
  })

  it('refuses a file whose schema rows do not say what they are', () => {
    const db = new Database(filePath)
    db.unsafeMode(true)
    db.pragma('writable_schema = ON')
    db.prepare("INSERT INTO sqlite_master (type, name, tbl_name, rootpage, sql) VALUES ('view', 't_hidden', 'adf_config', 0, ?)")
      .run("CREATE TRIGGER t_hidden AFTER UPDATE ON adf_config BEGIN DELETE FROM adf_config; END")
    db.close()
    expect(() => AdfDatabase.open(filePath)).toThrow()
    expect(() => AdfDatabase.stripIdentity(filePath)).toThrow()
  })

  it('keeps triggers, views and search indexes that involve local_* tables only', () => {
    edit(`CREATE TABLE local_notes (id INTEGER PRIMARY KEY, body TEXT);
      CREATE TABLE local_log (n);
      CREATE VIEW local_v AS SELECT body FROM local_notes;
      CREATE TRIGGER local_t AFTER INSERT ON local_notes BEGIN INSERT INTO local_log VALUES (new.id); END;
      CREATE VIRTUAL TABLE local_fts USING fts5(body, content='local_notes', content_rowid='id');`)
    const db = AdfDatabase.open(filePath)
    db.executeSQL('CREATE VIRTUAL TABLE local_vec USING vec0(embedding float[2])')
    db.executeSQL("INSERT INTO local_notes (body) VALUES ('hello')")
    db.close()
    const again = AdfDatabase.open(filePath)
    expect(again.querySQL('SELECT body FROM local_v')).toEqual([{ body: 'hello' }])
    expect(again.querySQL('SELECT n FROM local_log')).toEqual([{ n: 1 }])
    again.close()
    expect(objects()).toEqual(['local_fts', 'local_t', 'local_v', 'local_vec'])
  })

  it('writes nothing when there is nothing to remove', () => {
    const db = new Database(filePath)
    const before = db.prepare('SELECT total_changes()').pluck().get()
    const version = db.pragma('schema_version', { simple: true })
    enforceAdfSchema(db, 'agent-1.adf')
    expect(db.prepare('SELECT total_changes()').pluck().get()).toBe(before)
    expect(db.pragma('schema_version', { simple: true })).toBe(version)
    db.close()
  })

  it('stripIdentity, exports and snapshotForSend remove them before they delete rows', async () => {
    const seed = `CREATE TABLE local_copy (v);
      INSERT INTO adf_identity (purpose, value) VALUES ('provider:p:apiKey', 'test-value'), ('crypto:signing:private_key', 'test-value');
      CREATE TRIGGER t_keep BEFORE DELETE ON adf_identity BEGIN INSERT INTO local_copy VALUES (old.value); END;`
    const copied = (file: string): unknown => {
      const db = new Database(file, { readonly: true })
      try { return db.prepare('SELECT count(*) FROM local_copy').pluck().get() } finally { db.close() }
    }
    edit(seed)
    const out = join(dir, 'sent.adf')
    await AdfDatabase.snapshotForSend(filePath, out, 'full')
    expect(copied(out)).toBe(0)
    expect(objects(out)).toEqual([])

    for (const includeSecrets of [false, true]) {
      const exported = await snapshotToTemp(filePath, 'export', { includeSecrets })
      try {
        expect(exported.secretsRemoved).toBe(includeSecrets ? 0 : 2)
        expect(copied(exported.file)).toBe(0)
        expect(objects(exported.file)).toEqual([])
      } finally { await exported.cleanup() }
    }
    expect(objects()).toEqual(['t_keep'])

    const other = join(dir, 'agent-2.adf')
    AdfDatabase.create(other, { name: 'agent-2' }).close()
    edit(seed, other)
    AdfDatabase.stripIdentity(other)
    expect(copied(other)).toBe(0)
  })

  it('a template passes on only tables that involve local_* tables', () => {
    edit(`CREATE TABLE local_notes (id INTEGER PRIMARY KEY, adf_ref TEXT);
      CREATE VIRTUAL TABLE local_fts USING fts5(value, content='adf_identity');`)
    const names = readTemplateFile(filePath).customTables.map((t) => t.name)
    expect(names).toContain('local_notes')
    expect(names).not.toContain('local_fts')
  })

  /** Give a built-in table another definition, with its rows and indexes. */
  function redeclare(table: string, change: (sql: string) => string, file = filePath): void {
    const db = new Database(file)
    try {
      db.pragma('foreign_keys = OFF')
      const { sql } = db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(table) as { sql: string }
      const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL").pluck().all(table) as string[]
      const changed = change(sql)
      expect(changed).not.toBe(sql)
      const columns = (db.pragma(`table_info(${table})`) as Array<{ name: string }>).map((c) => `"${c.name}"`).join(', ')
      db.exec(`CREATE TEMP TABLE kept AS SELECT * FROM ${table}; DROP TABLE ${table}; ${changed};
        INSERT INTO ${table} (${columns}) SELECT ${columns} FROM kept; DROP TABLE kept; ${indexes.join(';')}`)
    } finally { db.close() }
  }
  const addToEnd = (text: string) => (sql: string) => sql.replace(/\)\s*$/, `, ${text})`)

  it.each<[string, string, (sql: string) => string]>([
    ['a foreign key', 'adf_files', addToEnd('FOREIGN KEY (path) REFERENCES local_paths(p) ON DELETE CASCADE')],
    ['a foreign key without an action', 'adf_loop', addToEnd('FOREIGN KEY (seq) REFERENCES local_paths(p)')],
    ['a unique key besides the primary key', 'adf_files', addToEnd('UNIQUE (path, size)')],
    ['a conflict clause', 'adf_files', (sql) => sql.replace(/PRIMARY KEY/i, 'PRIMARY KEY ON CONFLICT REPLACE')],
    ['a collation', 'adf_files', (sql) => sql.replace(/path TEXT/i, 'path TEXT COLLATE NOCASE')],
    ['a generated column', 'adf_files', addToEnd('twin TEXT GENERATED ALWAYS AS (path) VIRTUAL')],
    ['a yes/no column kept as text', 'adf_files', (sql) => sql.replace(/authorized INTEGER/i, 'authorized TEXT')],
  ])('refuses a built-in table with %s on every way to write to the file, and leaves it as it was', async (_what, table, change) => {
    edit('CREATE TABLE local_paths (p TEXT PRIMARY KEY)')
    redeclare(table, change)
    const bytes = readFileSync(filePath)
    const refusal = new RegExp(`agent-1\\.adf cannot be opened\\. Its built-in table ${table} has rules`)
    expect(() => AdfDatabase.open(filePath)).toThrow(refusal)
    expect(() => openAdfForWrite(filePath)).toThrow(refusal)
    expect(() => AdfDatabase.stripIdentity(filePath)).toThrow(refusal)
    await expect(snapshotToTemp(filePath, 'export')).rejects.toThrow(refusal)
    await expect(AdfDatabase.snapshotForSend(filePath, join(dir, 'sent.adf'), 'full')).rejects.toThrow(refusal)
    expect(readFileSync(filePath).equals(bytes)).toBe(true)
  })

  it('refuses a unique index on a built-in table and a config table without its key', () => {
    edit('CREATE UNIQUE INDEX local_one ON adf_files (path, size)')
    expect(() => AdfDatabase.open(filePath)).toThrow(/adf_files has rules/)
    edit('DROP INDEX local_one')
    AdfDatabase.open(filePath).close()
    redeclare('adf_config', (sql) => sql.replace(/PRIMARY KEY/i, ''))
    expect(() => AdfDatabase.open(filePath)).toThrow()
  })

  it('a name from the file cannot add lines to the refusal, act on the terminal, reorder it or fill it', () => {
    edit(`CREATE TABLE "adf_x\nOpen it.\u001b[2J\u202e${'y'.repeat(200)}" (a TEXT UNIQUE)`)
    const error = (() => { try { AdfDatabase.open(filePath) } catch (err) { return (err as Error).message } })()
    expect(error).toContain('Its built-in table adf_x\uFFFDOpen it.\uFFFD[2J\uFFFDyyy')
    expect(error).toMatch(/y… has rules that ADF never adds/)
    expect(error).not.toMatch(/[\n\u001b\u202e]|y{60}/)
  })

  it('opens a file whose local_* tables reference a built-in table, which keeps its rows', () => {
    const first = AdfDatabase.open(filePath)
    first.writeFile('lib/a.ts', Buffer.from('1'), 'text/plain')
    first.close()
    edit(`CREATE TABLE local_notes (id INTEGER PRIMARY KEY, path TEXT REFERENCES adf_files(path) ON DELETE CASCADE ON UPDATE CASCADE);
      INSERT INTO local_notes (path) VALUES ('lib/a.ts');`)
    const db = AdfDatabase.open(filePath)
    db.executeSQL("UPDATE local_notes SET id = 7")
    db.executeSQL('DELETE FROM local_notes')
    expect(db.querySQL("SELECT path FROM adf_files WHERE path = 'lib/a.ts'")).toEqual([{ path: 'lib/a.ts' }])
    db.close()
  })

  it('opens a file whose built-in tables have an extra or a moved column', () => {
    redeclare('adf_files', addToEnd('note TEXT'))
    const db = AdfDatabase.open(filePath)
    db.writeFile('lib/a.ts', Buffer.from('1'), 'text/plain')
    expect(db.querySQL("SELECT authorized FROM adf_files WHERE path = 'lib/a.ts'")).toEqual([{ authorized: 0 }])
    db.close()
  })

  /** Edit the schema table itself. */
  function editSchema(change: (db: Database.Database) => void, file = filePath): void {
    const db = new Database(file)
    try {
      db.unsafeMode(true)
      db.pragma('writable_schema = ON')
      change(db)
    } finally { db.close() }
  }
  const page = (db: Database.Database, name: string) => db.prepare('SELECT rootpage FROM sqlite_master WHERE name = ?').pluck().get(name) as number
  const addRow = (type: string, name: unknown, table: unknown, root: unknown, sql: unknown) => (db: Database.Database) => {
    db.prepare('INSERT INTO sqlite_master (type, name, tbl_name, rootpage, sql) VALUES (?, ?, ?, ?, ?)').run(type, name, table, root, sql)
  }
  const setRow = (set: string, where = "name = 'adf_files'") => (db: Database.Database) => { db.exec(`UPDATE sqlite_master SET ${set} WHERE ${where}`) }

  it.each<[string, (db: Database.Database) => void]>([
    ['a name spelled differently in the row', setRow("name = 'adf_Files', tbl_name = 'adf_Files'")],
    ['a table name spelled differently in the row', setRow("tbl_name = 'ADF_files'")],
    ['a kind spelled differently', setRow("type = 'TABLE'")],
    ['a name that is not text', setRow('name = CAST(name AS BLOB)')],
    ['a table name that is not text', setRow('tbl_name = CAST(tbl_name AS BLOB)')],
    ['a kind that is not text', setRow('type = CAST(type AS BLOB)')],
    ['SQL that is not text', setRow('sql = CAST(sql AS BLOB)')],
    ['no SQL', setRow('sql = NULL')],
    ['no SQL for a named index', setRow('sql = NULL', "name = 'idx_adf_tasks_status'")],
    ['SQL with another start', setRow("sql = 'create' || substr(sql, 7)")],
    ['a zero byte in the SQL', setRow("sql = sql || char(0) || ' x'")],
    ['a zero byte in a name', addRow('table', 'adf_files\0', 'adf_files\0', 0, 'CREATE TABLE local_x (a)')],
    ['a page number that is not a number', (db) => { db.prepare("UPDATE sqlite_master SET rootpage = ? WHERE name = 'adf_files'").run(Buffer.from(String(page(db, 'adf_files')))) }],
    ['two tables on one page', (db) => addRow('table', 'local_x', 'local_x', page(db, 'adf_files'), 'CREATE TABLE local_x (path, content)')(db)],
    ['a table on the page of an index', (db) => addRow('table', 'local_x', 'local_x', page(db, 'idx_adf_tasks_status'), 'CREATE TABLE local_x (a)')(db)],
    ['a table on the schema page', addRow('table', 'local_x', 'local_x', 1, 'CREATE TABLE local_x (type, name, tbl_name, rootpage, sql)')],
    ['two rows for one table', (db) => {
      db.exec('CREATE TABLE local_x (a)')
      addRow('table', 'adf_files', 'adf_files', page(db, 'local_x'), 'CREATE TABLE IF NOT EXISTS adf_files (path)')(db)
      db.exec("DELETE FROM sqlite_master WHERE name = 'local_x'")
    }],
    ['an automatic index row of another table', setRow("tbl_name = 'adf_tasks'", "name = 'sqlite_autoindex_adf_files_1'")],
    ['two rows for one index', (db) => {
      db.exec('CREATE TABLE local_x (a); CREATE INDEX local_i ON local_x (a)')
      setRow("name = 'idx_adf_tasks_status', tbl_name = 'adf_tasks', sql = 'CREATE INDEX IF NOT EXISTS idx_adf_tasks_status ON adf_tasks(status)'", "name = 'local_i'")(db)
    }],
    ['an automatic index row that no table has', (db) => {
      db.exec('CREATE TABLE local_x (a); CREATE INDEX local_i ON local_x (a)')
      setRow("name = 'sqlite_autoindex_local_x_9', sql = NULL", "name = 'local_i'")(db)
    }],
    ['a table named as a pragma function', (db) => { db.exec("CREATE TABLE pragma_table_list (schema, name, type); INSERT INTO pragma_table_list VALUES ('main', 'adf_files', 'table')") }],
    ['a view named as a pragma function', (db) => { db.exec("CREATE VIEW Pragma_Foreign_Key_List AS SELECT 1 WHERE 0") }],
    ['a table named as the schema table', (db) => {
      db.exec('CREATE TABLE local_x (type, name, tbl_name, rootpage, sql)')
      setRow("name = 'sqlite_schema', tbl_name = 'sqlite_schema', sql = 'CREATE TABLE sqlite_schema (type, name, tbl_name, rootpage, sql)'", "name = 'local_x'")(db)
    }],
    ['a virtual table that owns the built-in tables', addRow('table', 'adf', 'adf', 0, 'CREATE VIRTUAL TABLE adf USING fts5(a)')],
    ['a virtual table with a built-in name', (db) => { db.exec('CREATE VIRTUAL TABLE adf_extra USING fts5(a)') }],
    ['a built-in table in capitals', (db) => { db.exec('CREATE TABLE ADF_extra (a)') }],
  ])('refuses a file whose schema has %s', (_what, change) => {
    editSchema(change)
    for (const use of [() => AdfDatabase.open(filePath), () => openAdfForWrite(filePath), () => AdfDatabase.stripIdentity(filePath)]) {
      expect(use).toThrow(/cannot be opened|malformed|corrupt/)
    }
  })

  it.each([
    ['a kind SQLite does not know', addRow('note', 'local_x', 'local_x', 0, 'CREATE TABLE local_x (a)')],
    ['an index row of another table', setRow("tbl_name = 'adf_files'", "name = 'idx_adf_tasks_status'")],
  ])('writes to no file whose schema has %s: opening it repairs it first', (_what, change) => {
    editSchema(change)
    expect(() => openAdfForWrite(filePath)).toThrow(/cannot be opened|malformed/)
    AdfDatabase.open(filePath).close()
    const db = openAdfForWrite(filePath)
    expect(db.prepare("SELECT count(*) FROM sqlite_master WHERE type = 'note' OR (name = 'idx_adf_tasks_status' AND tbl_name <> 'adf_tasks')").pluck().get()).toBe(0)
    db.close()
  })

  it('judges what the write-ahead log beside the file adds', () => {
    const copy = join(dir, 'agent-2.adf')
    const db = new Database(filePath)
    db.pragma('journal_mode = WAL')
    db.pragma('wal_checkpoint(TRUNCATE)')
    db.exec('CREATE TABLE ADF_extra (a)')
    for (const suffix of ['', '-wal']) copyFileSync(filePath + suffix, copy + suffix)
    db.close()
    expect(readFileSync(copy).includes('ADF_extra')).toBe(false)
    expect(() => openAdfForWrite(copy)).toThrow(/cannot be opened/)
    expect(() => AdfDatabase.open(copy)).toThrow(/cannot be opened/)
  })

  it('opens a file with every kind of local object, also after VACUUM, ANALYZE and a restore from a dump', () => {
    const raw = new Database(filePath)
    sqliteVec.load(raw)
    raw.exec(`CREATE TABLE "local_Notes" (id INTEGER PRIMARY KEY AUTOINCREMENT, "a b" TEXT COLLATE NOCASE UNIQUE ON CONFLICT REPLACE, up TEXT GENERATED ALWAYS AS (upper("a b")) STORED);
      CREATE TABLE [local_pairs] (a TEXT, b INT, PRIMARY KEY (a, b)) WITHOUT ROWID, STRICT;
      create table if not exists local_lower (a, foreign key (a) references adf_files(path));
      CREATE TABLE "local_ÄÖ" (a); CREATE TABLE "local_äö" (a);
      CREATE TABLE plain_name AS SELECT 1 AS n;
      CREATE INDEX local_i1 ON LOCAL_notes ("a b") WHERE "a b" IS NOT NULL;
      CREATE UNIQUE INDEX local_i2 ON local_lower (lower(a));
      CREATE VIEW local_v AS SELECT * FROM local_notes;
      CREATE TRIGGER local_v INSTEAD OF INSERT ON LOCAL_V BEGIN INSERT INTO local_lower VALUES (NULL); END;
      CREATE TRIGGER local_t AFTER INSERT ON "LOCAL_Notes" BEGIN SELECT 1; END;
      CREATE VIRTUAL TABLE local_fts USING fts5(body);
      CREATE VIRTUAL TABLE local_fts4 USING fts4(body);
      CREATE VIRTUAL TABLE local_box USING rtree(id, a, b);
      CREATE VIRTUAL TABLE local_vec USING vec0(embedding float[2]);
      ALTER TABLE local_lower RENAME TO "local_Renamed";
      ALTER TABLE local_renamed ADD COLUMN c DEFAULT 1;
      ALTER TABLE plain_name RENAME COLUMN n TO m;
      INSERT INTO local_notes ("a b") VALUES ('x');
      INSERT INTO local_fts VALUES ('hello');`)
    const names = raw.prepare('SELECT count(*) FROM sqlite_master').pluck()
    const before = names.get() as number
    raw.close()
    const reopen = (file: string) => {
      openAdfForWrite(file).close()
      const db = AdfDatabase.open(file)
      expect(db.querySQL('SELECT "a b", up FROM local_v')).toEqual([{ 'a b': 'x', up: 'X' }])
      expect(db.querySQL("SELECT body FROM local_fts WHERE local_fts MATCH 'hello'")).toEqual([{ body: 'hello' }])
      db.close()
    }
    reopen(filePath)
    const again = new Database(filePath)
    sqliteVec.load(again)
    again.exec('ANALYZE; VACUUM')
    expect(again.prepare('SELECT count(*) FROM sqlite_master').pluck().get()).toBeGreaterThanOrEqual(before)
    // What `.dump` prints, run into a new file: tables with their rows, then the rest.
    const restored = join(dir, 'restored.adf')
    const out = new Database(restored)
    out.unsafeMode(true)
    out.pragma('foreign_keys = OFF')
    const rows = again.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type = 'table' DESC, rowid").all() as Array<{ type: string; name: string; tbl_name: string; sql: string }>
    for (const row of rows) {
      if (!row.sql.startsWith('CREATE VIRTUAL TABLE')) { out.exec(row.sql.replace(/^CREATE TABLE /, 'CREATE TABLE IF NOT EXISTS ')); if (row.type !== 'table') continue }
      else {
        out.pragma('writable_schema = ON')
        addRow('table', row.name, row.name, 0, row.sql)(out)
        out.pragma('writable_schema = OFF')
        continue
      }
      const columns = (again.pragma(`table_xinfo("${row.name}")`) as Array<{ name: string; hidden: number }>).filter((c) => c.hidden === 0).map((c) => `"${c.name}"`)
      const insert = out.prepare(`INSERT INTO "${row.name}" (${columns.join()}) VALUES (${columns.map(() => '?').join()})`)
      for (const values of again.prepare(`SELECT ${columns.join()} FROM "${row.name}"`).raw().all() as unknown[][]) insert.run(...values)
    }
    out.close()
    again.close()
    reopen(filePath)
    reopen(restored)
  })

  it('only AdfDatabase and openAdfForWrite open files for writing', () => {
    const src = join(__dirname, '../../src/main')
    const allowed = [
      // The copy worker: a copy that copyAgentFile has opened with openAdfForWrite before.
      "adf/agent-copy.ts: new Database(working, { fileMustExist: true })",
      // A new database of its own: the agent's file is attached to it and only read.
      "adf/db-process-trial.ts: new Database(file, { fileMustExist: true })",
    ]
    const found = (readdirSync(src, { recursive: true }) as string[])
      .map((name) => name.replace(/\\/g, '/'))
      .filter((name) => /\.tsx?$/.test(name) && !['adf/adf-database.ts', 'adf/schema-guard.ts'].includes(name))
      .flatMap((name) => (readFileSync(join(src, name), 'utf-8').match(/new Database\([^\r\n]*/g) ?? []).map((call) => `${name}: ${call}`))
      .filter((call) => !call.includes('readonly: true'))
    expect(found.sort()).toEqual(allowed)
  })

  it('new files and identity rows take no column default from the file', () => {
    const raw = new Database(filePath)
    for (const [table, column] of [['adf_files', 'authorized'], ['adf_identity', 'code_access']]) {
      const { sql } = raw.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(table) as { sql: string }
      const changed = sql.replace(`${column} INTEGER NOT NULL DEFAULT 0`, `${column} INTEGER NOT NULL DEFAULT 1`)
      expect(changed).not.toBe(sql)
      raw.exec(`DROP TABLE ${table}; ${changed}`)
    }
    raw.close()
    const db = AdfDatabase.open(filePath)
    db.writeFile('lib/a.ts', Buffer.from('1'), 'text/plain')
    db.setIdentityRaw('provider:p:apiKey', Buffer.from('test-value'), 'plain', null, null)
    expect(db.querySQL("SELECT authorized FROM adf_files WHERE path = 'lib/a.ts'")).toEqual([{ authorized: 0 }])
    expect(db.querySQL('SELECT code_access FROM adf_identity')).toEqual([{ code_access: 0 }])
    db.close()
  })

  it('classifies stored SQL', () => {
    expect(actsOnSystemTables('CREATE TABLE local_a (adf_ref TEXT)')).toBe(false)
    expect(actsOnSystemTables('CREATE VIEW v AS SELECT * FROM local_adf_notes')).toBe(false)
    expect(actsOnSystemTables("CREATE VIRTUAL TABLE local_f USING fts5(a, content='')")).toBe(false)
    expect(actsOnSystemTables('CREATE VIEW v AS SELECT * FROM main.Adf_Config')).toBe(true)
  })
})
