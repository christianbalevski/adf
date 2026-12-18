import { describe, it, expect, afterAll } from 'vitest'
import { join } from 'path'
import { tmpdir } from 'os'
import { unlinkSync, existsSync } from 'fs'
import Database from 'better-sqlite3'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'

const testFile = join(tmpdir(), `adf-storage-queries-${Date.now()}.adf`)
const ws = AdfWorkspace.create(testFile, { name: 'agent-1' })
const db = ws.getDatabase()

afterAll(() => {
  try { ws.close() } catch { /* ignore */ }
  for (const suffix of ['', '-shm', '-wal']) {
    if (existsSync(testFile + suffix)) try { unlinkSync(testFile + suffix) } catch { /* ignore */ }
  }
})

const paths = () => ws.listFiles().map((f) => f.path).sort()

describe('renameFolder', () => {
  it('moves only that folder: LIKE wildcards and case no longer match others', () => {
    for (const p of ['a_b/1.md', 'aXb/2.md', 'Docs/3.md', 'docs/4.md', 'p%/5.md', 'pq/6.md', 'a_b.md']) ws.writeFile(p, 'x')
    expect(ws.renameFolder('a_b', 'moved')).toBe(1)
    expect(ws.renameFolder('Docs', 'Docs2/')).toBe(1)
    expect(ws.renameFolder('p%/', 'pct')).toBe(1)
    expect(paths()).toEqual(expect.arrayContaining(['moved/1.md', 'aXb/2.md', 'Docs2/3.md', 'docs/4.md', 'pct/5.md', 'pq/6.md', 'a_b.md']))
    expect(paths()).not.toEqual(expect.arrayContaining(['a_b/1.md']))
  })

  it('keeps the rest of a path whose folder name is outside the BMP', () => {
    ws.writeFile('😀 notes/deep/a.md', 'x')
    expect(ws.renameFolder('😀 notes', 'plain')).toBe(1)
    expect(ws.fileExists('plain/deep/a.md')).toBe(true)
  })
})

describe('querySQLPreview', () => {
  ws.executeSQL('CREATE TABLE local_rows (n INTEGER, body TEXT)')
  db.transaction(() => {
    for (let n = 0; n < 50; n++) ws.executeSQL('INSERT INTO local_rows VALUES (?, ?)', [n, 'x'.repeat(100)])
  })

  it('returns `limit` rows and the full count', () => {
    for (const sql of ['SELECT * FROM local_rows', 'SELECT * FROM local_rows;  ', 'SELECT * FROM local_rows -- c',
      'WITH r AS (SELECT * FROM local_rows) SELECT n FROM r']) {
      const { rows, total } = ws.querySQLPreview(sql, undefined, 10)
      expect(rows).toHaveLength(10)
      expect(total).toBe(50)
    }
  })

  it('binds the same params to the count', () => {
    const { rows, total } = ws.querySQLPreview('SELECT n FROM local_rows WHERE n >= ? ORDER BY n', [40], 3)
    expect(rows).toEqual([{ n: 40 }, { n: 41 }, { n: 42 }])
    expect(total).toBe(10)
  })

  it('counts a query that cannot be wrapped by reading it', () => {
    const plain = ws.querySQL('EXPLAIN SELECT * FROM local_rows')
    const { rows, total } = ws.querySQLPreview('EXPLAIN SELECT * FROM local_rows', undefined, 2)
    expect(rows).toHaveLength(2)
    expect(total).toBe(plain.length)
  })

  it('needs no count at or under the limit', () => {
    expect(ws.querySQLPreview('SELECT n FROM local_rows WHERE n < 5', undefined, 5).total).toBe(5)
  })
})

describe('findOutboxByPlatformMessageId', () => {
  const add = (meta: Record<string, unknown>, createdAt: number) => {
    const id = ws.addToOutbox({ from: 'agent-1', to: 'telegram:U1', content: 'c', created_at: createdAt, status: 'delivered' } as never)
    ws.updateOutboxMeta(id, meta)
    return id
  }
  const one = add({ message_id: 101 }, 1)
  const form = add({ message_ids: [201, 202] }, 2)
  const quoted = add({ message_id: 'a"b\\c' }, 3)
  add({ message_id: 9101 }, 4)
  const newer = add({ message_id: 101 }, 5)

  it('finds message_id and any of message_ids, newest first', () => {
    expect(ws.findOutboxByPlatformMessageId(101)).toBe(newer)
    expect(ws.findOutboxByPlatformMessageId(202)).toBe(form)
    expect(ws.findOutboxByPlatformMessageId('a"b\\c')).toBe(quoted)
    expect(one).not.toBe(newer)
  })

  it('needs the exact value and type', () => {
    expect(ws.findOutboxByPlatformMessageId(10)).toBeNull()
    expect(ws.findOutboxByPlatformMessageId('101')).toBeNull()
    expect(ws.findOutboxByPlatformMessageId(999)).toBeNull()
  })
})

describe('listFiles reuse', () => {
  it('sees writes through generic SQL, other connections, and rollbacks', () => {
    ws.writeFile('cache/a.md', 'x')
    expect(paths()).toContain('cache/a.md')

    db.executeSQL("UPDATE adf_files SET path = 'cache/b.md' WHERE path = 'cache/a.md'")
    expect(paths()).toContain('cache/b.md')

    const other = new Database(testFile)
    other.prepare("UPDATE adf_files SET path = 'cache/c.md' WHERE path = 'cache/b.md'").run()
    other.close()
    expect(paths()).toContain('cache/c.md')

    expect(() => db.transaction(() => {
      ws.writeFile('cache/rolled-back.md', 'x')
      expect(paths()).toContain('cache/rolled-back.md')
      throw new Error('roll back')
    })).toThrow('roll back')
    expect(paths()).not.toContain('cache/rolled-back.md')
  })

  it('hands out fresh entries', () => {
    ws.listFiles()[0].path = 'mutated'
    expect(paths()).not.toContain('mutated')
  })
})

describe('writeFiles', () => {
  it('writes every file in one transaction and announces each after the commit', () => {
    const seen: Array<{ path: string; operation: string; previous?: string }> = []
    ws.writeFile('batch/old.md', 'before')
    ws.setOnFileChangeCallback((c) => {
      expect(db.transaction(() => ws.fileExists('batch/new.bin'))).toBe(true)
      seen.push({ path: c.path, operation: c.operation, previous: c.previousContent })
    })
    try {
      ws.writeFiles([
        { path: 'batch/old.md', content: Buffer.from('after') },
        { path: 'batch/new.bin', content: Buffer.from([1, 2]), mimeType: 'application/octet-stream' },
      ])
    } finally {
      ws.setOnFileChangeCallback(null)
    }
    expect(seen).toEqual([
      { path: 'batch/old.md', operation: 'modified', previous: 'before' },
      { path: 'batch/new.bin', operation: 'created', previous: undefined },
    ])
    expect(ws.readFile('batch/old.md')).toBe('after')
  })

  it('writes nothing when one file fails', () => {
    expect(() => ws.writeFiles([
      { path: 'batch/x.md', content: Buffer.from('x') },
      { path: 'batch/y.md', content: null as unknown as Buffer },
    ])).toThrow()
    expect(ws.fileExists('batch/x.md')).toBe(false)
  })
})

describe('id lists bound as JSON', () => {
  it('deleteLoopBySeqs and deleteTimers take more ids than SQLite binds', () => {
    const seqs = Array.from({ length: 1200 }, () => ws.appendToLoop('user', [{ type: 'text', text: 't' }]))
    expect(db.deleteLoopBySeqs('main', [...seqs.slice(0, 1100), 999_999])).toBe(1100)
    expect(ws.listLoopSeqs().sort((a, b) => a - b)).toEqual(seqs.slice(1100))

    const ids = Array.from({ length: 1200 }, () => ws.addTimer({ mode: 'once', at: 1 } as never, 1))
    expect(ws.deleteTimers(ids.slice(0, 1150))).toBe(1150)
    expect(ws.getTimers().map((t) => t.id).sort((a, b) => a - b)).toEqual(ids.slice(1150))
  })
})
