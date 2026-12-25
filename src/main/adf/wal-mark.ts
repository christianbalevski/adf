import { closeSync, openSync, readSync } from 'node:fs'
import type Database from 'better-sqlite3'

const WAL_HEADER = 32
const FRAME_HEADER = 24

/**
 * A position in the write-ahead log of a database, to tell later which of its
 * pages have been written since, by any connection. PRAGMA data_version only
 * says that something was, and a busy file is written all the time: a table's
 * rows are unchanged when none of its pages is among those.
 *
 * The log is a header and one frame for each page written, both with the same
 * salts (https://sqlite.org/fileformat2.html#walformat). New salts mean that
 * it has started over, and what was written meanwhile is not known.
 */
export class WalMark {
  private constructor(private readonly path: string, private readonly salts: string, private readonly frames: number) {}

  /** Now. Null when nothing is in the log yet. */
  static take(db: Database.Database, file: string): WalMark | null {
    const path = `${file}-wal`
    const [{ log }] = db.pragma('wal_checkpoint(NOOP)') as Array<{ log: number }>
    const header = readLog(path, (read) => read(0, WAL_HEADER))
    return header && log >= 0 ? new WalMark(path, header.toString('hex', 16, 24), log) : null
  }

  /** Whether one of `pages` was written since. True also when there is no telling. */
  wrote(pages: number[]): boolean {
    const ours = new Set(pages)
    return readLog(this.path, (read) => {
      const header = read(0, WAL_HEADER)
      if (header?.toString('hex', 16, 24) !== this.salts) return true
      const frameSize = FRAME_HEADER + header.readUInt32BE(8)
      for (let i = this.frames; ; i++) {
        const frame = read(WAL_HEADER + i * frameSize, FRAME_HEADER)
        if (frame?.toString('hex', 8, 16) !== this.salts) return false // The end, or left from before it started over.
        if (ours.has(frame.readUInt32BE(0))) return true
      }
    }) ?? true
  }
}

type Read = (position: number, length: number) => Buffer | null

/** Null when there is no log. SQLite takes no locks on this file, so closing it here gives none away. */
function readLog<T>(path: string, use: (read: Read) => T): T | null {
  let fd: number
  try {
    fd = openSync(path, 'r')
  } catch {
    return null
  }
  try {
    return use((position, length) => {
      const buffer = Buffer.alloc(length)
      return readSync(fd, buffer, 0, length, position) === length ? buffer : null
    })
  } finally {
    closeSync(fd)
  }
}
