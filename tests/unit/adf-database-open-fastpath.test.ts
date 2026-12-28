import { describe, it, expect, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, existsSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { createRequire } from 'module'
import { Worker } from 'worker_threads'
import Database from 'better-sqlite3'
import { AdfDatabase, ADF_LATEST_SCHEMA_VERSION, AgentFileBusyError } from '../../src/main/adf/adf-database'
import { AdfWorkspace } from '../../src/main/adf/adf-workspace'
import { writeV31Adf } from '../helpers/old-schema-adf'

const CLEAN_CLOSE_KEY = 'adf_clean_close'

function readMarker(adfPath: string): string | null {
  const raw = new Database(adfPath, { readonly: true })
  try {
    const row = raw.prepare('SELECT value FROM adf_meta WHERE key = ?').get(CLEAN_CLOSE_KEY) as
      | { value: string }
      | undefined
    return row?.value ?? null
  } finally {
    raw.close()
  }
}

describe('AdfDatabase open fast path + clean-close marker', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  function newAdf(name: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'adf-fastpath-'))
    dirs.push(dir)
    return join(dir, `${name}.adf`)
  }

  it('close() writes the clean-close marker; open() clears it', () => {
    const adfPath = newAdf('marker')
    const db = AdfDatabase.create(adfPath, { name: 'agent-1' })
    db.close()
    expect(readMarker(adfPath)).not.toBeNull()

    const reopened = AdfDatabase.open(adfPath)
    try {
      // While a session is live the marker must be absent so a crash is
      // detected as an unclean shutdown by the next open.
      expect(readMarker(adfPath)).toBeNull()
    } finally {
      reopened.close()
    }
    expect(readMarker(adfPath)).not.toBeNull()
  })

  it('writes the marker only when the last in-process connection closes', () => {
    const adfPath = newAdf('multi-conn')
    const a = AdfDatabase.create(adfPath, { name: 'agent-1' })
    const b = AdfDatabase.open(adfPath)

    // First close: another in-process connection is still writing this file,
    // so certifying it clean now would falsely cover a later crash of b.
    a.close()
    expect(readMarker(adfPath)).toBeNull()

    // Last in-process close writes the marker.
    b.close()
    expect(readMarker(adfPath)).not.toBeNull()
  })

  it('prepares queries on demand for matching files and rejects a changed schema before use', () => {
    const file = newAdf('lazy')
    AdfDatabase.create(file, { name: 'agent-1' }).close()
    const prepares = vi.spyOn(Database.prototype, 'prepare')
    const db = AdfDatabase.open(file)
    const logReads = () => prepares.mock.calls.filter(([sql]) => String(sql).includes('FROM adf_logs ORDER BY id DESC'))
    try {
      expect(logReads()).toHaveLength(0)
      db.getLogs()
      db.getLogs()
      expect(logReads()).toHaveLength(1)
    } finally {
      prepares.mockRestore()
      db.close()
    }

    const raw = new Database(file)
    raw.exec('DROP TABLE adf_logs')
    raw.close()
    expect(() => AdfDatabase.open(file)).toThrow(/adf_logs/)
  })

  it('reopens a current-version file (fast path) with working statements', () => {
    const adfPath = newAdf('fastpath')
    const created = AdfDatabase.create(adfPath, { name: 'agent-1' })
    created.setMeta('probe', 'value', 'none')
    created.close()

    const db = AdfDatabase.open(adfPath)
    try {
      expect(db.getMeta('adf_schema_version')).toBe(String(ADF_LATEST_SCHEMA_VERSION))
      expect(db.getMeta('probe')).toBe('value')
      expect(db.getConfig().name).toBe('agent-1')
    } finally {
      db.close()
    }
  })

  it('opens uncleanly-closed files (no marker) via the full integrity check path', () => {
    const adfPath = newAdf('unclean')
    const created = AdfDatabase.create(adfPath, { name: 'agent-1' })
    created.close()

    // Simulate an unclean shutdown: remove the marker outside AdfDatabase.
    const raw = new Database(adfPath)
    raw.prepare('DELETE FROM adf_meta WHERE key = ?').run(CLEAN_CLOSE_KEY)
    raw.close()

    const db = AdfDatabase.open(adfPath)
    try {
      expect(db.getMeta('adf_schema_version')).toBe(String(ADF_LATEST_SCHEMA_VERSION))
    } finally {
      db.close()
    }
  })

  it('skips the integrity check for a file this process already holds open, not for one it does not', () => {
    const adfPath = newAdf('second-open')
    const first = AdfDatabase.create(adfPath, { name: 'agent-1' })
    const pragma = vi.spyOn(Database.prototype, 'pragma')
    const checks = () => pragma.mock.calls.filter(([p]) => /integrity_check|quick_check/.test(String(p))).length
    try {
      // The first open deleted the clean-close marker; this open must not
      // read its absence as a crash.
      AdfDatabase.open(adfPath).close()
      expect(checks()).toBe(0)
      first.close()

      // Not open here and no marker (another process's live session, or a
      // crash): the full check runs.
      const raw = new Database(adfPath)
      raw.prepare('DELETE FROM adf_meta WHERE key = ?').run(CLEAN_CLOSE_KEY)
      raw.close()
      pragma.mockClear()
      AdfDatabase.open(adfPath).close()
      expect(checks()).toBe(1)
    } finally {
      pragma.mockRestore()
    }
  })

  it('supports forcing the full integrity check via open options', () => {
    const adfPath = newAdf('forced')
    const created = AdfDatabase.create(adfPath, { name: 'agent-1' })
    created.close()

    const db = AdfDatabase.open(adfPath, { forceIntegrityCheck: true })
    try {
      expect(db.getMeta('adf_schema_version')).toBe(String(ADF_LATEST_SCHEMA_VERSION))
    } finally {
      db.close()
    }
  })

  it('rethrows lock contention during open as a retryable locked error, not corruption', () => {
    const adfPath = newAdf('locked')
    AdfDatabase.create(adfPath, { name: 'agent-1' }).close()

    // Foreign holder with a retained EXCLUSIVE lock — the same primitive the
    // sidecar reap uses. open()'s first statement (the clean-close marker
    // SELECT) hits SQLITE_BUSY after OPEN_BUSY_TIMEOUT_MS; that must
    // surface as a retryable "locked" error, never enter the repair path.
    const holder = new Database(adfPath)
    holder.pragma('locking_mode = EXCLUSIVE')
    holder.exec('BEGIN IMMEDIATE; COMMIT')
    try {
      expect(() => AdfDatabase.open(adfPath)).toThrow(AgentFileBusyError)
      // No corruption/repair artifacts were produced.
      expect(existsSync(`${adfPath}.corrupt`)).toBe(false)
      expect(existsSync(`${adfPath}.repaired`)).toBe(false)
    } finally {
      holder.close()
    }

    // Once the holder releases, the same file opens normally — nothing was
    // touched while it was locked.
    const db = AdfDatabase.open(adfPath)
    try {
      expect(db.getConfig().name).toBe('agent-1')
    } finally {
      db.close()
    }
  }, 30_000)

  // One wait of 1.5 s in all. Two waits of the 5 s busy_timeout take 10 s.
  it.each([ADF_LATEST_SCHEMA_VERSION, 31])('gives up after one short wait, and changes nothing, while another program holds the write lock (v%s)', (version) => {
    const adfPath = newAdf('locked')
    if (version === 31) writeV31Adf(adfPath, { id: '00000000-0000-4000-8000-000000000001', name: 'agent-1' })
    else AdfDatabase.create(adfPath, { name: 'agent-1' }).close()
    const read = (sql: string) => {
      const raw = new Database(adfPath, { readonly: true })
      try { return raw.prepare(sql).all() } finally { raw.close() }
    }
    const meta = 'SELECT * FROM adf_meta ORDER BY key'
    const before = read(meta)

    const holder = new Database(adfPath)
    holder.exec('BEGIN IMMEDIATE')
    try {
      const start = Date.now()
      expect(() => AdfWorkspace.open(adfPath)).toThrow('locked.adf is busy (another program is writing it); try again.')
      expect(Date.now() - start).toBeLessThan(8_000)
      expect(read(meta)).toEqual(before)
      for (const suffix of ['.bak', '.corrupt', '.repaired']) expect(existsSync(adfPath + suffix)).toBe(false)
      expect(AdfDatabase.openFilePaths()).toEqual([])
    } finally {
      holder.exec('ROLLBACK')
      holder.close()
    }

    const db = AdfDatabase.open(adfPath)
    try {
      expect(db.getMeta('adf_schema_version')).toBe(String(ADF_LATEST_SCHEMA_VERSION))
      expect(db.getMeta(CLEAN_CLOSE_KEY)).toBeNull()
    } finally {
      db.close()
    }
  }, 60_000)

  it('waits for a short write of another program, and keeps the busy_timeout of 5 s afterwards', async () => {
    const adfPath = newAdf('contended')
    AdfDatabase.create(adfPath, { name: 'agent-1' }).close()
    // On its own thread: the open blocks this one.
    const writer = new Worker(`
      const { parentPort, workerData } = require('worker_threads')
      const db = new (require(workerData.sqlite))(workerData.adfPath)
      db.exec("BEGIN IMMEDIATE; INSERT INTO adf_meta (key, value) VALUES ('written', 'yes')")
      parentPort.postMessage('locked')
      setTimeout(() => { db.exec('COMMIT'); db.close() }, 200)`,
    { eval: true, workerData: { adfPath, sqlite: createRequire(import.meta.url).resolve('better-sqlite3') } })
    const exited = new Promise((resolve) => writer.once('exit', resolve))
    await new Promise((resolve, reject) => { writer.once('message', resolve); writer.once('error', reject) })

    const db = AdfDatabase.open(adfPath)
    try {
      expect(db.getMeta('written')).toBe('yes')
      expect(db.getMeta(CLEAN_CLOSE_KEY)).toBeNull()
      expect((db as unknown as { db: Database.Database }).db.pragma('busy_timeout', { simple: true })).toBe(5000)
    } finally {
      db.close()
      await exited
    }
  }, 30_000)

  it('peekBootStatusDetailed returns the parsed config and agent identity', () => {
    const adfPath = newAdf('peek')
    const created = AdfDatabase.create(adfPath, { name: 'agent-1', autostart: true })
    const agentId = created.getConfig().id
    created.close()

    const result = AdfDatabase.peekBootStatusDetailed(adfPath)
    expect(result.error).toBeUndefined()
    expect(result.status).toMatchObject({
      autostart: true,
      agentId,
      agentName: 'agent-1',
      hasEncryptedIdentity: false,
    })
    expect(result.config).toMatchObject({ id: agentId, name: 'agent-1', autostart: true })
  })
})
