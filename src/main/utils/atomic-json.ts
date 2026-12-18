import {
  closeSync,
  fsyncSync,
  openSync,
  writeSync,
  readFileSync,
  renameSync,
  existsSync,
  copyFileSync,
  unlinkSync,
  statSync,
  readdirSync,
  promises as fsp,
} from 'fs'
import { dirname, basename, join, resolve } from 'path'
import { randomBytes } from 'crypto'

/** Attempts before giving up on an atomic rename over an open destination. */
const RENAME_ATTEMPTS = 3
const RENAME_RETRY_DELAY_MS = 50
/** Temp files older than this are considered abandoned and are cleaned up. */
const STALE_TMP_AGE_MS = 60 * 60 * 1000

/**
 * Write `text` to `path` and fsync before closing. Without the fsync, NTFS
 * (and ext4 without data=ordered) can commit a later rename and the new file
 * size before the data blocks: a power loss or OS crash then leaves the
 * destination full of NUL bytes — a whole ledger lost to one bad shutdown.
 */
function writeFileDurableSync(path: string, text: string, mode?: number): void {
  const fd = openSync(path, 'w', mode)
  try {
    writeSync(fd, text, null, 'utf-8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** Async twin of `writeFileDurableSync`. */
async function writeFileDurable(path: string, text: string, mode?: number): Promise<void> {
  const fh = await fsp.open(path, 'w', mode)
  try {
    await fh.writeFile(text, 'utf-8')
    await fh.sync()
  } finally {
    await fh.close()
  }
}

/** Synchronous sleep without spinning (Node allows Atomics.wait on the main thread). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Windows returns these when the destination is held open by another process. */
function isDestinationLocked(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'
}

/** Permission bits of an existing file, or null when absent/unreadable. */
function existingFileMode(path: string): number | null {
  try {
    return statSync(path).mode & 0o777
  } catch {
    return null
  }
}

/**
 * Atomically persist JSON: write to a process-unique sibling temp file, then
 * rename. rename() on the same volume is atomic on both NTFS and POSIX, and the temp
 * file is fsynced first, so a crash or power loss mid-write can never leave a
 * truncated or zero-filled file at `path`.
 *
 * The temp name embeds pid + random bytes so concurrent writers (Studio and
 * the daemon share adf-settings.json) never interleave into one temp file.
 *
 * On Windows, MoveFileEx cannot replace a destination held open by another
 * process (EPERM/EACCES). We retry briefly, then fall back to a direct
 * write of the destination — non-atomic, but a settings write must never
 * fail outright just because another process has the file open.
 *
 * Settings hold secrets: a brand-new file is created with mode 0o600; an
 * existing file's mode is preserved (fresh-inode renames would otherwise
 * reset it on POSIX).
 */
export function writeJsonAtomic(path: string, data: unknown): void {
  const json = JSON.stringify(data, null, 2)
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileDurableSync(tmp, json, existingFileMode(path) ?? 0o600)
    for (let attempt = 1; ; attempt++) {
      try {
        renameSync(tmp, path)
        break
      } catch (err) {
        if (!isDestinationLocked(err)) throw err
        if (attempt >= RENAME_ATTEMPTS) {
          // Destination held open elsewhere — last resort: direct overwrite,
          // accepting non-atomicity over never persisting at all.
          writeFileDurableSync(path, json)
          try {
            unlinkSync(tmp)
          } catch {
            // best effort
          }
          break
        }
        sleepSync(RENAME_RETRY_DELAY_MS)
      }
    }
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch {
      // best effort
    }
    throw err
  }
  cleanStaleTmpFiles(path)
}

/** File operations replaceFileStrict uses; a seam for fault-injection tests. */
export interface StrictReplaceFs {
  writeTemp(path: string, text: string, mode: number): void
  read(path: string): string
  rename(from: string, to: string): void
  unlink(path: string): void
  syncDir(dir: string): void
}

const strictFs: StrictReplaceFs = {
  writeTemp(path, text, mode) {
    // 'wx': a fresh file of our own; fsync before the rename makes it durable.
    const fd = openSync(path, 'wx', mode)
    try {
      writeSync(fd, text, null, 'utf-8')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  },
  read: (path) => readFileSync(path, 'utf-8'),
  rename: (from, to) => renameSync(from, to),
  unlink: (path) => unlinkSync(path),
  syncDir(dir) {
    // Makes the rename durable on POSIX; directories cannot be opened this way on Windows.
    let fd: number | null = null
    try {
      fd = openSync(dir, 'r')
      fsyncSync(fd)
    } catch {
      // best effort
    } finally {
      if (fd !== null) closeSync(fd)
    }
  },
}

/** Why replaceFileStrict left `path` untouched. */
export class StrictReplaceError extends Error {
  constructor(readonly reason: 'temp-mismatch' | 'changed' | 'locked' | 'write', message: string) {
    super(message)
    this.name = 'StrictReplaceError'
  }
}

/**
 * Replace `path` with `text` for a change that must never leave a damaged or
 * truncated file: unlike writeJsonAtomic there is no direct-overwrite fallback.
 * The complete new content is written to a fresh temp file and synced, read
 * back and compared byte for byte, then `unchanged()` (when given) is asked
 * right before each rename attempt, so a write by another process since the
 * caller read the file aborts instead of being overwritten (a throwing check
 * counts as changed). Without an OS file lock a write landing between that
 * check and rename() itself can still be replaced; the window is the gap
 * between two syscalls, never a retry backoff. Only rename() ever
 * touches `path`; when it keeps failing (a destination held open on Windows)
 * the temp file is removed and `path` keeps its exact previous bytes.
 * Throws StrictReplaceError; `path` is unchanged whenever it throws.
 */
export function replaceFileStrict(path: string, text: string, opts: { unchanged?: () => boolean; fs?: Partial<StrictReplaceFs> } = {}): void {
  const fs: StrictReplaceFs = { ...strictFs, ...opts.fs }
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  const drop = (): void => {
    try { fs.unlink(tmp) } catch { /* best effort; cleanStaleTmpFiles removes leftovers */ }
  }
  try {
    fs.writeTemp(tmp, text, existingFileMode(path) ?? 0o600)
  } catch (err) {
    drop()
    throw new StrictReplaceError('write', `The new file could not be written (${(err as NodeJS.ErrnoException).code ?? 'write error'}).`)
  }
  let written: string
  try {
    written = fs.read(tmp)
  } catch {
    written = ''
  }
  if (written !== text) {
    drop()
    throw new StrictReplaceError('temp-mismatch', 'The new file did not read back as written.')
  }
  for (let attempt = 1; ; attempt++) {
    // Asked again before every rename: a retry backoff is long enough for
    // another writer to land, and that write must abort us, not be replaced.
    let unchanged: boolean
    try {
      unchanged = !opts.unchanged || opts.unchanged()
    } catch {
      unchanged = false
    }
    if (!unchanged) {
      drop()
      throw new StrictReplaceError('changed', 'The file was changed by another writer meanwhile.')
    }
    try {
      fs.rename(tmp, path)
      break
    } catch (err) {
      if (!isDestinationLocked(err) || attempt >= RENAME_ATTEMPTS) {
        drop()
        const code = (err as NodeJS.ErrnoException).code ?? 'rename error'
        throw new StrictReplaceError(isDestinationLocked(err) ? 'locked' : 'write', `The file could not be replaced (${code}); it was left as it was.`)
      }
      sleepSync(RENAME_RETRY_DELAY_MS)
    }
  }
  // Replaced: from here on nothing may report failure (the new file is in place).
  try { fs.syncDir(dirname(path)) } catch { /* best effort */ }
  cleanStaleTmpFiles(path)
}

/**
 * Async twin of `replaceFileStrict`, with the same guarantees: a synced,
 * read-back temp file, `unchanged()` asked right before each rename, and
 * `path` untouched whenever it throws (StrictReplaceError). Rename retries
 * wait on a timer instead of blocking the thread.
 */
export async function replaceFileStrictAsync(path: string, text: string, opts: { unchanged?: () => boolean } = {}): Promise<void> {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  const drop = (): Promise<void> => fsp.unlink(tmp).catch(() => {})
  try {
    const fh = await fsp.open(tmp, 'wx', (await existingFileModeAsync(path)) ?? 0o600)
    try {
      await fh.writeFile(text, 'utf-8')
      await fh.sync()
    } finally {
      await fh.close()
    }
  } catch (err) {
    await drop()
    throw new StrictReplaceError('write', `The new file could not be written (${(err as NodeJS.ErrnoException).code ?? 'write error'}).`)
  }
  if (await fsp.readFile(tmp, 'utf-8').catch(() => '') !== text) {
    await drop()
    throw new StrictReplaceError('temp-mismatch', 'The new file did not read back as written.')
  }
  for (let attempt = 1; ; attempt++) {
    let unchanged: boolean
    try {
      unchanged = !opts.unchanged || opts.unchanged()
    } catch {
      unchanged = false
    }
    if (!unchanged) {
      await drop()
      throw new StrictReplaceError('changed', 'The file was changed by another writer meanwhile.')
    }
    try {
      await fsp.rename(tmp, path)
      break
    } catch (err) {
      if (!isDestinationLocked(err) || attempt >= RENAME_ATTEMPTS) {
        await drop()
        const code = (err as NodeJS.ErrnoException).code ?? 'rename error'
        throw new StrictReplaceError(isDestinationLocked(err) ? 'locked' : 'write', `The file could not be replaced (${code}); it was left as it was.`)
      }
      await delay(RENAME_RETRY_DELAY_MS)
    }
  }
  // Makes the rename durable on POSIX; directories cannot be opened this way on Windows.
  await fsp.open(dirname(path), 'r')
    .then(async (dir) => { try { await dir.sync() } finally { await dir.close() } })
    .catch(() => {})
  await cleanStaleTmpFilesAsync(path)
}

/** Remove abandoned `${path}.*.tmp` files (crashed writers) older than ~1h. */
function cleanStaleTmpFiles(path: string): void {
  try {
    const dir = dirname(path)
    const prefix = `${basename(path)}.`
    const cutoff = Date.now() - STALE_TMP_AGE_MS
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue
      const full = join(dir, name)
      try {
        if (statSync(full).mtimeMs < cutoff) unlinkSync(full)
      } catch {
        // best effort — another process may have removed it already
      }
    }
  } catch {
    // best effort
  }
}

/** In-flight async write per resolved path — never rejects, used only to serialize. */
const asyncWriteQueue = new Map<string, Promise<void>>()

/**
 * Async twin of `writeJsonAtomic` — same temp-file + rename guarantees, but the
 * rename retry waits on a timer instead of blocking the thread with
 * `Atomics.wait`. Use this everywhere durability is not needed *right now*;
 * keep the sync version for identity-critical settings and shutdown flushes,
 * where the write has to be on disk before the caller returns.
 *
 * Writes to the same path are serialized so two overlapping calls can never
 * interleave (last call wins, and its bytes are what stays on disk).
 */
export function writeJsonAtomicAsync(path: string, data: unknown): Promise<void> {
  const key = resolve(path)
  const previous = asyncWriteQueue.get(key) ?? Promise.resolve()
  const run = previous.then(() => writeJsonAtomicOnce(path, data))
  // Queue entry must never reject, or a failed write would poison the chain.
  const settled = run.then(
    () => {},
    () => {}
  )
  asyncWriteQueue.set(key, settled)
  void settled.then(() => {
    if (asyncWriteQueue.get(key) === settled) asyncWriteQueue.delete(key)
  })
  return run
}

async function writeJsonAtomicOnce(path: string, data: unknown): Promise<void> {
  const json = JSON.stringify(data, null, 2)
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await writeFileDurable(tmp, json, (await existingFileModeAsync(path)) ?? 0o600)
    for (let attempt = 1; ; attempt++) {
      try {
        await fsp.rename(tmp, path)
        break
      } catch (err) {
        if (!isDestinationLocked(err)) throw err
        if (attempt >= RENAME_ATTEMPTS) {
          // Same last resort as the sync path: a direct, non-atomic overwrite
          // beats never persisting at all.
          await writeFileDurable(path, json)
          await fsp.unlink(tmp).catch(() => {})
          break
        }
        await delay(RENAME_RETRY_DELAY_MS)
      }
    }
  } catch (err) {
    await fsp.unlink(tmp).catch(() => {})
    throw err
  }
  await cleanStaleTmpFilesAsync(path)
}

/** Async twin of `existingFileMode`. */
async function existingFileModeAsync(path: string): Promise<number | null> {
  try {
    return (await fsp.stat(path)).mode & 0o777
  } catch {
    return null
  }
}

/** Async twin of `cleanStaleTmpFiles`. */
async function cleanStaleTmpFilesAsync(path: string): Promise<void> {
  try {
    const dir = dirname(path)
    const prefix = `${basename(path)}.`
    const cutoff = Date.now() - STALE_TMP_AGE_MS
    for (const name of await fsp.readdir(dir)) {
      if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue
      const full = join(dir, name)
      try {
        if ((await fsp.stat(full)).mtimeMs < cutoff) await fsp.unlink(full)
      } catch {
        // best effort — another process may have removed it already
      }
    }
  } catch {
    // best effort
  }
}

/** Retry wait that yields the thread instead of blocking it (the point of the async path). */
function delay(ms: number): Promise<void> {
  // Deliberately NOT unref'd: a 50ms retry window must not lose the write to
  // an early process exit.
  return new Promise((done) => setTimeout(done, ms))
}

export interface ReadJsonResult<T> {
  data: T | null
  /** Path the unparseable original was moved (or copied) to, if corruption was found. */
  quarantinedTo: string | null
  /**
   * True when the file was corrupt AND could be neither moved nor copied
   * aside. The corrupt bytes are the ONLY copy of the user's data —
   * callers MUST NOT write to this path until a later read succeeds
   * (or quarantines), or they would destroy recoverable data.
   */
  corruptUnpreserved: boolean
}

/**
 * Read + parse a JSON file. On parse failure the corrupt file is moved
 * aside (never silently discarded) so user data remains recoverable,
 * and { data: null, quarantinedTo } is returned for the caller to
 * surface loudly before falling back to defaults.
 *
 * If the rename fails (file held open by another process), the file is
 * copied to the quarantine name instead. If even that fails,
 * `corruptUnpreserved` is set and callers must refuse to overwrite.
 */
export function readJsonOrQuarantine<T = unknown>(path: string): ReadJsonResult<T> {
  if (!existsSync(path)) return { data: null, quarantinedTo: null, corruptUnpreserved: false }
  let raw: string
  try {
    raw = readFileSync(path, 'utf-8')
  } catch {
    return { data: null, quarantinedTo: null, corruptUnpreserved: false }
  }
  try {
    return { data: JSON.parse(raw) as T, quarantinedTo: null, corruptUnpreserved: false }
  } catch {
    const quarantine = `${path}.corrupt-${Date.now()}`
    try {
      renameSync(path, quarantine)
      return { data: null, quarantinedTo: quarantine, corruptUnpreserved: false }
    } catch {
      try {
        copyFileSync(path, quarantine)
        return { data: null, quarantinedTo: quarantine, corruptUnpreserved: false }
      } catch {
        return { data: null, quarantinedTo: null, corruptUnpreserved: true }
      }
    }
  }
}
