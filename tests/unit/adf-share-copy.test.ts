import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import BetterSqlite3 from 'better-sqlite3'
import { AdfDatabase } from '../../src/main/adf/adf-database'
import { AdfWorkspace, CONTEXT_BASELINE_META_KEY } from '../../src/main/adf/adf-workspace'
import { HISTORY_TABLES, stripHistory } from '../../src/main/adf/agent-history'
import { EFFECTIVE_RUNTIME_META_KEY } from '../../src/main/runtime/effective-runtime'
import type { ShareLineage, SignShareLineage } from '../../src/main/adf/share-lineage'
import { omitShareTables, ShareOmitError } from '../../src/main/adf/share-tables'
import type { ShareContents } from '../../src/shared/types/ipc.types'

type ThreadWorker = import('node:worker_threads').Worker
/** Called with each worker the code under test starts. */
const onWorker = vi.hoisted(() => ({ fn: null as ((worker: ThreadWorker, options: { workerData: { state: Int32Array } }) => void) | null }))
vi.mock('node:worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:worker_threads')>()
  class Worker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      if (process.env.FULL_DISK_AT) args[1]!.workerData.driver = join(process.cwd(), 'tests/fixtures/full-disk-sqlite.cjs')
      super(...args)
      onWorker.fn?.(this, args[1] as { workerData: { state: Int32Array } })
    }
  }
  return { ...actual, Worker }
})

/**
 * What a shared copy carries (AdfDatabase.snapshotForSend). The marker checks
 * read the bytes of the copy, not only its rows.
 */

const HOUR = 60 * 60 * 1000
/** Several pages long, so a deleted row frees whole pages as well as slack. */
const long = (marker: string): string => `${marker} `.repeat(1200)

const KEY = 'MARK-PRIVATE-KEY'
const CLEARED = 'MARK-CLEARED-CHAT'
const OLD_KEY = 'MARK-REPLACED-CREDENTIAL'
const HISTORY = {
  loop: 'MARK-MAIN-LOOP', innerLoop: 'MARK-INNER-LOOP', inbox: 'MARK-INBOX', outbox: 'MARK-OUTBOX',
  task: 'MARK-TASK', log: 'MARK-LOG', audit: 'MARK-AUDIT', checkpoint: 'MARK-CHECKPOINT', status: 'MARK-STATUS',
}

function seed(path: string): void {
  const db = AdfDatabase.create(path, { name: 'agent-1', start_in_state: 'hibernate' })
  try {
    db.setIdentity('crypto:signing:private_key', KEY)
    db.setIdentity('provider:p1:apiKey', long(OLD_KEY))
    db.setIdentity('provider:p1:apiKey', 'short')
    db.setMeta('adf_did', 'did:key:zAgent1', 'readonly')
    db.setMeta('keepsake', 'stays', 'none')

    // --- the agent ---
    db.writeFile('mind.md', Buffer.from('# Mind'), 'text/markdown')
    db.writeFile('skills/notes/SKILL.md', Buffer.from('skill body'), 'text/markdown')
    db.executeSQL('CREATE TABLE local_facts (fact TEXT)')
    db.executeSQL("CREATE VIRTUAL TABLE local_facts_fts USING fts5(fact, content='local_facts', content_rowid='rowid')")
    db.executeSQL('CREATE VIRTUAL TABLE local_facts_vec USING vec0(embedding float[2])')
    for (const [i, fact] of ['one', 'two', 'three'].entries()) {
      db.executeSQL('INSERT INTO local_facts (rowid, fact) VALUES (?, ?)', [i + 1, fact])
      db.executeSQL('INSERT INTO local_facts_fts (rowid, fact) VALUES (?, ?)', [i + 1, fact])
      db.executeSQL('INSERT INTO local_facts_vec (rowid, embedding) VALUES (?, ?)', [BigInt(i + 1), `[${i}, 0]`])
    }
    // A gap in the rowids: a copy that renumbers them points the index at the wrong rows.
    db.executeSQL('DELETE FROM local_facts WHERE rowid = 1')
    const timer = db.addTimer({ mode: 'interval', every_ms: HOUR }, Date.now() - 5 * HOUR, 'wake up', ['agent'])
    db.executeSQL('UPDATE adf_timers SET run_count = 7, last_fired_at = ? WHERE id = ?', [Date.now() - HOUR, timer])
    const spent = db.addTimer({ mode: 'once', at: Date.now() - HOUR }, Date.now() - HOUR)
    db.executeSQL('UPDATE adf_timers SET expired = 1 WHERE id = ?', [spent])

    // --- its history, and a chat cleared before sharing ---
    db.appendLoopEntry('main', 'user', [{ type: 'text', text: long(HISTORY.loop) }])
    db.appendLoopEntry('critic', 'assistant', [{ type: 'text', text: long(HISTORY.innerLoop) }])
    const now = Date.now()
    db.executeSQL('INSERT INTO adf_inbox (id, "from", content, received_at) VALUES (?, ?, ?, ?)', ['i1', 'agent-2', long(HISTORY.inbox), now])
    db.executeSQL('INSERT INTO adf_outbox (id, "from", "to", content, created_at) VALUES (?, ?, ?, ?, ?)', ['o1', 'agent-1', 'agent-2', long(HISTORY.outbox), now])
    db.executeSQL('INSERT INTO adf_tasks (id, tool, args, created_at) VALUES (?, ?, ?, ?)', ['t1', 'fs_read', long(HISTORY.task), now])
    db.insertLog('info', 'test', 'event', null, long(HISTORY.log))
    db.executeSQL('INSERT INTO adf_audit (source, entry_count, size_bytes, data, created_at) VALUES (?, 1, 3, ?, ?)', ['loop', Buffer.from(long(HISTORY.audit)), now])
    for (const key of [CONTEXT_BASELINE_META_KEY, 'adf_runtime_turn_checkpoint', EFFECTIVE_RUNTIME_META_KEY]) {
      db.setMeta(key, HISTORY.checkpoint, 'readonly')
      db.setMeta(`${key}:critic`, HISTORY.checkpoint, 'readonly')
    }
    db.setMeta('status', HISTORY.status, 'none')
    const config = db.getConfig()
    config.state = 'off'
    db.setConfig(config)
    // Last, so nothing written later reuses the pages it frees.
    db.appendLoopEntry('main', 'user', [{ type: 'text', text: long(CLEARED) }])
    db.executeSQL("DELETE FROM adf_loop WHERE content_json LIKE '%MARK-CLEARED%'")
  } finally {
    db.close()
  }
}

const sha = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex')

describe('AdfDatabase.snapshotForSend: contents', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  async function share(contents: ShareContents, omit?: string[]): Promise<{ dest: string; bytes: Buffer }> {
    const dir = mkdtempSync(join(tmpdir(), 'adf-share-copy-'))
    dirs.push(dir)
    const source = join(dir, 'agent-1.adf')
    const dest = join(dir, 'copy.adf')
    seed(source)
    const before = sha(source)
    await AdfDatabase.snapshotForSend(source, dest, contents, undefined, omit)
    expect(sha(source)).toBe(before)
    // One file: no sidecar, journal or half-stripped working copy beside it.
    expect(readdirSync(dir).sort()).toEqual(['agent-1.adf', 'copy.adf'])
    return { dest, bytes: readFileSync(dest) }
  }

  it.each(['agent', 'full'] as const)('%s: the copy holds live rows only, without identity', async (contents) => {
    const { bytes } = await share(contents)
    const found = [KEY, OLD_KEY, CLEARED].filter((marker) => bytes.includes(marker))
    expect(found).toEqual([])
  })

  it('leaves out single tables, in rows and in bytes, and keeps the rest', async () => {
    const { dest, bytes } = await share('full', ['adf_loop', 'adf_inbox', 'adf_files', 'local_facts_vec', 'local_facts_fts'])
    const has = (marker: string) => bytes.includes(marker)
    expect([HISTORY.loop, HISTORY.innerLoop, HISTORY.inbox, HISTORY.checkpoint, HISTORY.status, 'skill body'].filter(has)).toEqual([])
    expect([HISTORY.outbox, HISTORY.task, HISTORY.log].filter((m) => !has(m))).toEqual([])
    const db = new BetterSqlite3(dest, { readonly: true })
    try {
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok')
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name)
      expect(tables.filter((t) => t.startsWith('local_'))).toEqual(['local_facts'])
      expect(tables).toContain('adf_loop')
      expect(db.prepare('SELECT COUNT(*) AS n FROM local_facts').get()).toEqual({ n: 2 })
      expect(db.prepare('SELECT COUNT(*) AS n FROM adf_audit').get()).toEqual({ n: 1 })
    } finally { db.close() }
    AdfDatabase.open(dest).close()
  })

  it.each(['adf_config', 'adf_meta', 'adf_identity', 'adf_attestations', 'sqlite_sequence', 'local_missing', 'local_facts_fts_data'])('refuses to leave out %s, and writes no copy', async (table) => {
    await expect(share('full', [table])).rejects.toThrow(ShareOmitError)
    expect(readdirSync(dirs.at(-1)!)).toEqual(['agent-1.adf'])
  })

  it.each(['agent', 'full'] as const)('%s: a sound database with the agent intact, its local indexes included', async (contents) => {
    const { dest } = await share(contents)
    const db = AdfDatabase.open(dest)
    try {
      expect(db.querySQL('PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }])
      expect(db.getMeta('keepsake')).toBe('stays')
      expect(db.getConfig().name).toBe('agent-1')
      expect(db.readFile('mind.md')?.content.toString()).toBe('# Mind')
      expect(db.readFile('skills/notes/SKILL.md')?.content.toString()).toBe('skill body')
      expect(db.querySQL('SELECT rowid, fact FROM local_facts ORDER BY rowid')).toEqual([{ rowid: 2, fact: 'two' }, { rowid: 3, fact: 'three' }])
      expect(db.querySQL("SELECT l.fact FROM local_facts_fts f JOIN local_facts l ON l.rowid = f.rowid WHERE local_facts_fts MATCH 'three'")).toEqual([{ fact: 'three' }])
      expect(db.querySQL("SELECT rowid FROM local_facts_vec WHERE embedding MATCH '[2, 0]' ORDER BY distance LIMIT 1")).toEqual([{ rowid: 3 }])
    } finally {
      db.close()
    }
  })

  it.each(['agent', 'full'] as const)('%s: the copy is another agent: it has its own config id', async (contents) => {
    const { dest, bytes } = await share(contents)
    const idOf = (path: string) => {
      const db = AdfDatabase.open(path)
      try { return db.getConfig().id } finally { db.close() }
    }
    const source = idOf(join(dirs.at(-1)!, 'agent-1.adf'))
    expect(idOf(dest)).toMatch(/^[\w-]{12}$/)
    expect(idOf(dest)).not.toBe(source)
    expect(bytes.includes(source)).toBe(false)
  })

  it('agent: drops the history of every loop, from the rows and from the raw bytes', async () => {
    const { dest, bytes } = await share('agent')
    expect(Object.values(HISTORY).filter((marker) => bytes.includes(marker))).toEqual([])
    const copy = new BetterSqlite3(dest, { readonly: true })
    try {
      for (const table of HISTORY_TABLES) {
        expect(copy.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get(), table).toEqual({ n: 0 })
      }
      // The recurring timer stays, not yet run and not past due; the spent one-shot is history.
      const timers = copy.prepare('SELECT payload, run_count, last_fired_at, next_wake_at FROM adf_timers').all() as Array<{ next_wake_at: number }>
      expect(timers).toEqual([{ payload: 'wake up', run_count: 0, last_fired_at: null, next_wake_at: expect.any(Number) }])
      expect(timers[0].next_wake_at).toBeGreaterThan(Date.now())
      const { config_json } = copy.prepare('SELECT config_json FROM adf_config').get() as { config_json: string }
      expect(JSON.parse(config_json)).toMatchObject({ state: 'hibernate', start_in_state: 'hibernate' })
    } finally {
      copy.close()
    }
  })

  it('full: keeps the history', async () => {
    const { dest, bytes } = await share('full')
    expect(Object.values(HISTORY).filter((marker) => !bytes.includes(marker))).toEqual([])
    const copy = new BetterSqlite3(dest, { readonly: true })
    try {
      expect(copy.prepare('SELECT loop FROM adf_loop ORDER BY seq').all()).toEqual([{ loop: 'main' }, { loop: 'critic' }])
      expect(copy.prepare('SELECT COUNT(*) AS n FROM adf_timers').get()).toEqual({ n: 2 })
    } finally {
      copy.close()
    }
  })

  it('agent: a file from an earlier schema, missing a table and a timer column, is shared without history too', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-share-copy-'))
    dirs.push(dir)
    const source = join(dir, 'agent-1.adf')
    seed(source)
    const old = new BetterSqlite3(source)
    old.exec('DELETE FROM adf_timers WHERE expired = 1; ALTER TABLE adf_timers DROP COLUMN expired; DROP TABLE adf_tasks')
    old.close()
    await AdfDatabase.snapshotForSend(source, join(dir, 'copy.adf'), 'agent')
    const bytes = readFileSync(join(dir, 'copy.adf'))
    expect([KEY, CLEARED, ...Object.values(HISTORY)].filter((marker) => bytes.includes(marker))).toEqual([])
  })

  it('agent: the copy opens as an unclaimed agent with an empty conversation and takes a new identity', async () => {
    const { dest } = await share('agent')
    const ws = AdfWorkspace.open(dest)
    try {
      expect(ws.getDid()).toBeFalsy()
      expect(ws.getLoop()).toHaveLength(0)
      ws.generateIdentityKeys(null)
      expect(ws.getDid()).toMatch(/^did:key:/)
    } finally {
      ws.close()
    }
  })
})

/** Every table's rows with their rowids, shadow tables included, and the schema. */
function dump(path: string): Record<string, unknown[]> {
  const db = new BetterSqlite3(path, { readonly: true })
  try {
    const schema = db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all() as Array<{ type: string; name: string; sql: string | null }>
    const out: Record<string, unknown[]> = { schema }
    for (const { type, name, sql } of schema) {
      if (type !== 'table' || /^CREATE VIRTUAL TABLE/i.test(sql ?? '')) continue
      const rowid = /WITHOUT ROWID/i.test(sql ?? '') ? '' : 'rowid AS _rowid, '
      out[name] = db.prepare(`SELECT ${rowid}* FROM "${name}"`).all()
    }
    return out
  } finally { db.close() }
}

/** The copy as it was made on the main thread, on one writable connection. */
async function shareInline(source: string, dest: string, id: string, contents: ShareContents, signLineage: SignShareLineage | undefined, omit: string[]): Promise<void> {
  const own = AdfDatabase as unknown as { stripIdentityRows(db: BetterSqlite3.Database): void; hasSharePasswordSlot(db: BetterSqlite3.Database): boolean }
  const working = `${dest}.working`
  await AdfDatabase.copyTo(source, working, () => {})
  const db = new BetterSqlite3(working)
  try {
    const lineage = signLineage?.(db) ?? null
    own.stripIdentityRows(db)
    db.prepare("UPDATE adf_config SET config_json = json_set(config_json, '$.id', ?) WHERE id = 1").run(id)
    db.prepare("DELETE FROM adf_meta WHERE key = 'adf_parent_did'").run()
    if (lineage) {
      const setMeta = db.prepare("INSERT OR REPLACE INTO adf_meta (key, value, protection) VALUES (?, ?, 'readonly')")
      setMeta.run('adf_did', lineage.copyDid)
      setMeta.run('adf_parent_did', lineage.sourceDid)
      const att = lineage.attestation
      db.prepare('INSERT INTO adf_attestations (issuer, subject, role, issued_at, scope, signature, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(att.issuer, att.subject, att.role, att.issued_at, att.scope, att.signature, JSON.stringify(att))
    }
    if (!own.hasSharePasswordSlot(db)) db.prepare('DELETE FROM adf_identity').run()
    else db.prepare("DELETE FROM adf_identity WHERE encryption_algo = 'plain' AND purpose NOT LIKE 'crypto:%'").run()
    if (contents === 'agent') stripHistory(db)
    omitShareTables(db, omit)
    db.prepare('VACUUM INTO ?').run(dest)
  } finally { db.close() }
}

describe('AdfDatabase.snapshotForSend: written by a worker', () => {
  let dir: string
  let source: string
  let dest: string
  const lineage: ShareLineage = {
    copyDid: 'did:key:zCopy', sourceDid: 'did:key:zAgent1',
    attestation: { issuer: 'did:key:zAgent1', subject: 'did:key:zCopy', role: 'clone', issued_at: '2026-01-01T00:00:00.000Z', scope: 'did:key:zAgent1', signature: 'sig' },
  }
  /** The temp folder of the code under test: other runs on this machine do not show in it. */
  let temp: string
  const workFolders = () => readdirSync(temp)
  const setup = (edit?: (db: AdfDatabase) => void) => {
    temp = mkdtempSync(join(tmpdir(), 'adf-share-temp-'))
    dir = mkdtempSync(join(tmpdir(), 'adf-share-worker-'))
    source = join(dir, 'agent-1.adf')
    dest = join(dir, 'copy.adf')
    seed(source)
    for (const name of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(name, temp)
    if (!edit) return
    const db = AdfDatabase.open(source)
    try { edit(db) } finally { db.close() }
  }
  afterEach(() => {
    onWorker.fn = null
    vi.useRealTimers()
    vi.unstubAllEnvs()
    for (const path of [dir, temp]) rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const omits: string[][] = [
    [],
    ['adf_loop', 'adf_audit', 'adf_inbox', 'adf_outbox', 'adf_tasks', 'adf_logs', 'adf_files', 'adf_timers', 'adf_peers'],
    ['local_facts_vec', 'local_facts_fts', 'local_facts', 'adf_loop'],
  ]
  const cases = (['agent', 'full'] as const).flatMap((contents) => omits.flatMap((omit) =>
    [false, true].map((signed) => ({ contents, omit, signed }))))

  it.each([false, true])('holds what the main thread wrote, for every choice of contents, tables and lineage; share password: %s', async (password) => {
    setup((db) => {
      db.setMeta('adf_parent_did', 'did:key:zGrandparent', 'readonly')
      db.setIdentity('crypto:envelope:identity', JSON.stringify({ slots: [{ type: 'password' }] }))
      db.setIdentity('crypto:envelope:credentials', JSON.stringify({ slots: [{ type: password ? 'password' : 'owner' }] }))
    })
    // Timers are reset to the time of the copy.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
    for (const [i, { contents, omit, signed }] of cases.entries()) {
      const label = JSON.stringify(cases[i])
      const inline = join(dir, `inline-${i}.adf`)
      const written = join(dir, `written-${i}.adf`)
      const sign = signed ? () => lineage : undefined
      expect(await AdfDatabase.snapshotForSend(source, written, contents, sign, omit), label).toEqual({ lineage: signed })
      const copy = dump(written)
      const { id } = JSON.parse((copy.adf_config[0] as { config_json: string }).config_json) as { id: string }
      await shareInline(source, inline, id, contents, sign, omit)
      expect(copy, label).toEqual(dump(inline))
      expect(copy.adf_identity.length > 0, label).toBe(password)
      expect(JSON.stringify(copy.adf_identity), label).not.toContain('crypto:signing')
    }
  }, 60_000)

  it('changes and writes nothing on the calling thread, and hands the worker no key', async () => {
    setup()
    const handed: unknown[] = []
    onWorker.fn = (_worker, options) => { handed.push(options) }
    const prepare = vi.spyOn(BetterSqlite3.prototype, 'prepare')
    try {
      await AdfDatabase.snapshotForSend(source, dest, 'agent', () => lineage)
      expect(prepare.mock.calls.filter(([sql]) => /VACUUM/i.test(sql))).toEqual([])
      const written = prepare.mock.contexts.map((db, i) => ({ db: db as BetterSqlite3.Database, sql: prepare.mock.calls[i][0] })).filter(({ sql }) => /^\s*(DELETE|UPDATE|INSERT|DROP)/i.test(sql))
      expect(written.length).toBeGreaterThan(0)
      expect(written.every(({ db }) => db.readonly)).toBe(true)
    } finally { prepare.mockRestore() }
    expect(handed).toHaveLength(3)
    expect(JSON.stringify(handed)).toContain('did:key:zCopy')
    expect(JSON.stringify(handed)).not.toContain(KEY)
  })

  it('reports an error with its message and code, and leaves neither a copy nor its work folder', async () => {
    setup((db) => {
      db.executeSQL('CREATE TABLE local_seen (log INTEGER REFERENCES adf_logs(id))')
      db.executeSQL('INSERT INTO local_seen SELECT id FROM adf_logs')
    })
    const err = await AdfDatabase.snapshotForSend(source, dest, 'agent').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(BetterSqlite3.SqliteError)
    expect(err).toMatchObject({ message: 'FOREIGN KEY constraint failed', code: 'SQLITE_CONSTRAINT_FOREIGNKEY' })
    expect(readdirSync(dir)).toEqual(['agent-1.adf'])
    expect(workFolders()).toEqual([])
  })

  it('never replaces or removes a file already at the destination', async () => {
    setup()
    const other = new BetterSqlite3(dest)
    other.exec('CREATE TABLE mine (x)')
    other.close()
    const before = sha(dest)
    await expect(AdfDatabase.snapshotForSend(source, dest, 'full')).rejects.toThrow('output file already exists')
    expect(sha(dest)).toBe(before)
  })

  it.each([1, 2, 3])('a worker that dies (number %i) fails the copy and leaves nothing behind', async (nth) => {
    setup()
    let started = 0
    onWorker.fn = (worker) => {
      if (++started !== nth) return
      if (nth === 3) writeFileSync(dest, 'half a copy')
      void worker.terminate()
    }
    await expect(AdfDatabase.snapshotForSend(source, dest, 'full')).rejects.toThrow('its worker stopped')
    expect(existsSync(dest)).toBe(false)
    expect(workFolders()).toEqual([])
  })

  it.each([1, 2, 3])('a process that exits while worker %i runs stops it and removes the copy and the work folder', async (nth) => {
    setup()
    const listening = process.listeners('exit')
    let started = 0
    let atExit: unknown
    onWorker.fn = () => {
      if (++started !== nth) return
      queueMicrotask(() => {
        const added = process.listeners('exit').filter((fn) => !listening.includes(fn))
        for (const listener of added) listener.call(process, 0)
        atExit = { listeners: added.length, copy: existsSync(dest), work: workFolders() }
      })
    }
    await expect(AdfDatabase.snapshotForSend(source, dest, 'full')).rejects.toThrow('The copy was stopped')
    expect(atExit).toEqual({ listeners: 1, copy: false, work: [] })
    expect(process.listeners('exit')).toEqual(listening)
  })

  it('copies an agent that is written all the while', async () => {
    setup((db) => {
      db.executeSQL('CREATE TABLE local_blob (data BLOB)')
      db.transaction(() => { for (let i = 0; i < 400; i++) db.executeSQL('INSERT INTO local_blob VALUES (?)', [Buffer.alloc(100_000, i % 251)]) })
    })
    const live = AdfDatabase.open(source)
    let n = 0
    const writer = setInterval(() => live.setMeta('beat', String(++n)), 5)
    try {
      await AdfDatabase.snapshotForSend(source, dest, 'full')
      expect(n).toBeGreaterThan(5)
    } finally {
      clearInterval(writer)
      live.close()
    }
    const copy = new BetterSqlite3(dest, { readonly: true })
    try {
      expect(copy.pragma('integrity_check', { simple: true })).toBe('ok')
      expect(copy.prepare('SELECT COUNT(*) FROM local_blob').pluck().get()).toBe(400)
    } finally { copy.close() }
  }, 15_000)

  it('a secret replaced during the copy leaves the write-ahead log at the next write after it', async () => {
    setup()
    const live = AdfDatabase.open(source)
    const inLog = (text: string) => existsSync(`${source}-wal`) && readFileSync(`${source}-wal`).includes(text)
    try {
      live.setIdentity('provider:p2:apiKey', 'MARK-FIRST-KEY')
      let during = false
      onWorker.fn = () => {
        onWorker.fn = null
        queueMicrotask(() => {
          live.setIdentity('provider:p2:apiKey', 'MARK-SECOND-KEY')
          live.deleteIdentity('provider:p2:apiKey')
          during = inLog('MARK-SECOND-KEY')
        })
      }
      await AdfDatabase.snapshotForSend(source, dest, 'full')
      expect(during).toBe(true)
      live.transaction(() => live.setMeta('beat', '1'))
      for (const key of ['MARK-FIRST-KEY', 'MARK-SECOND-KEY']) expect(inLog(key), key).toBe(false)
    } finally { live.close() }
    for (const key of ['MARK-FIRST-KEY', 'MARK-SECOND-KEY']) expect(readFileSync(source).includes(key), key).toBe(false)
  })

  it('says so when the agent is closed and moved meanwhile', async () => {
    setup()
    const live = AdfDatabase.open(source)
    onWorker.fn = () => {
      onWorker.fn = null
      live.close()
      renameSync(source, join(dir, 'moved.adf'))
    }
    await expect(AdfDatabase.snapshotForSend(source, dest, 'full')).rejects.toThrow("the agent's file was moved or deleted in the meantime")
    expect(readdirSync(dir)).toEqual(['moved.adf'])
    expect(workFolders()).toEqual([])
  })

  it('leaves out tables that refer to each other, in any order', async () => {
    setup((db) => {
      db.executeSQL('CREATE TABLE local_parent (id INTEGER PRIMARY KEY)')
      db.executeSQL('CREATE TABLE local_child (parent INTEGER REFERENCES local_parent(id))')
      db.executeSQL('INSERT INTO local_parent VALUES (1)')
      db.executeSQL('INSERT INTO local_child VALUES (1)')
    })
    for (const [i, omit] of [['local_parent', 'local_child'], ['local_child', 'local_parent']].entries()) {
      const copy = join(dir, `copy-${i}.adf`)
      await AdfDatabase.snapshotForSend(source, copy, 'full', undefined, omit)
      expect(Object.keys(dump(copy)).filter((name) => omit.includes(name))).toEqual([])
    }
  })

  it.each(['copy', 'remove', 'write'])('a disk that is full (%s) is said in plain words, and nothing is left behind', async (step) => {
    setup()
    const before = sha(source)
    vi.stubEnv('FULL_DISK_AT', step)
    await expect(AdfDatabase.snapshotForSend(source, dest, 'agent')).rejects.toMatchObject({ message: 'There is not enough free disk space to make the copy', code: 'SQLITE_FULL' })
    expect(readdirSync(dir)).toEqual(['agent-1.adf'])
    expect(workFolders()).toEqual([])
    expect(sha(source)).toBe(before)
  })

  it('a password-protected agent is shared without any key, its own file unchanged', async () => {
    setup()
    const ws = AdfWorkspace.open(source)
    ws.setPassword('correct horse')
    const sealed = ws.getDatabase().getIdentityRaw('crypto:signing:private_key')!.value
    ws.close()
    const before = sha(source)
    await AdfDatabase.snapshotForSend(source, dest, 'full')
    expect(dump(dest).adf_identity).toEqual([])
    const bytes = readFileSync(dest)
    expect([Buffer.from(KEY), Buffer.from(OLD_KEY), sealed].filter((value) => bytes.includes(value))).toEqual([])
    expect(workFolders()).toEqual([])
    expect(sha(source)).toBe(before)
  })
})
