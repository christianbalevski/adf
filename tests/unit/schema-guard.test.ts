import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import Database from 'better-sqlite3'
import { AdfDatabase } from '../../src/main/adf/adf-database'
import { readTemplateFile } from '../../src/main/adf/adf-template'
import { actsOnSystemTables, enforceAdfSchema, openAdfForWrite } from '../../src/main/adf/schema-guard'
import { stripPlainSecrets } from '../../src/main/daemon/file-ops'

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
      CREATE VIRTUAL TABLE local_fts_short USING fts5(value, conten="adf_identity");
      CREATE VIRTUAL TABLE adf_extra USING fts5(a);`)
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

  it('stripIdentity, stripPlainSecrets and snapshotForSend remove them before they delete rows', async () => {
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

    expect(stripPlainSecrets(filePath)).toBe(2)
    expect(copied(filePath)).toBe(0)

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
    expect(() => stripPlainSecrets(filePath)).toThrow(refusal)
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

  it('only AdfDatabase and openAdfForWrite open files for writing', () => {
    const src = join(__dirname, '../../src/main')
    const found = (readdirSync(src, { recursive: true }) as string[])
      .map((name) => name.replace(/\\/g, '/'))
      .filter((name) => /\.tsx?$/.test(name) && !['adf/adf-database.ts', 'adf/schema-guard.ts'].includes(name))
      .filter((name) => (readFileSync(join(src, name), 'utf-8').match(/new Database\([^\n]*/g) ?? []).some((call) => !call.includes('readonly: true')))
    expect(found).toEqual([])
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
