import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import BetterSqlite3 from 'better-sqlite3'
import { AdfDatabase } from '../../src/main/adf/adf-database'
import { AdfWorkspace, CONTEXT_BASELINE_META_KEY } from '../../src/main/adf/adf-workspace'
import { HISTORY_TABLES } from '../../src/main/adf/agent-history'
import { EFFECTIVE_RUNTIME_META_KEY } from '../../src/main/runtime/effective-runtime'
import { ShareOmitError } from '../../src/main/adf/share-tables'
import type { ShareContents } from '../../src/shared/types/ipc.types'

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
