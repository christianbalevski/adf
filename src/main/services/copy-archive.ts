/**
 * Tar streams for copies in and out of external compute targets.
 *
 * Reading treats the archive as hostile: only regular files and directories are
 * created, each one exclusively, so nothing can be written through a link, an
 * existing file or a name that this filesystem folds onto another one.
 */
import { constants, type BigIntStats } from 'node:fs'
import { copyFile, lstat, mkdir, open, readdir, rm, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { CopyError, IncompleteArchiveError, visible } from './copy-errors'

export interface CopyLimits { bytes: number; entries: number }
export const COPY_LIMITS: CopyLimits = { bytes: 256 * 1024 * 1024, entries: 10_000 }
/** `signal` stops the work between two entries or blocks. */
interface ArchiveOptions { limits?: CopyLimits; signal?: AbortSignal }

/** What a copy left out: links and special files, as paths below the copied root. */
export interface CopyReport {
  /** The first MAX_SKIPPED paths, with control characters escaped. */
  skipped: string[]
  skippedCount: number
}
const MAX_SKIPPED = 1000
/** Longest path Linux accepts, and more folders inside each other than real trees have. */
const MAX_PATH = 4096
const MAX_DEPTH = 256

export function addSkipped(report: CopyReport, path: string): void {
  report.skippedCount++
  if (report.skipped.length < MAX_SKIPPED) report.skipped.push(visible(path.slice(0, MAX_PATH)))
}

const BLOCK = 512
const CHUNK = 64 * 1024
/** Longest accepted pax or GNU long name record. */
const MAX_RECORD = 1024 * 1024
/** Headers, padding and records allowed on top of the file bytes. */
const MAX_OVERHEAD = 64 * 1024 * 1024

const show = (name: string): string => visible(JSON.stringify(name.length > 200 ? `${name.slice(0, 200)}…` : name))
const malformed = (what: string): CopyError => new CopyError(`The target did not send a valid tar archive: ${what}.`)
const cutOff = (): CopyError => new IncompleteArchiveError('The copy ended before the archive was complete.')
const errorCode = (err: unknown): string => (err as NodeJS.ErrnoException | null)?.code ?? 'unknown error'

function checkLimits(bytes: number, entries: number, limits: CopyLimits): void {
  if (bytes > limits.bytes) throw new CopyError(`The copy is larger than the limit of ${limits.bytes / 1024 / 1024} MiB.`)
  if (entries > limits.entries) throw new CopyError(`The copy has more than ${limits.entries} files and folders.`)
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

export interface PackItem {
  /** Slash-separated path in the archive. */
  name: string
  path: string
  directory: boolean
  stat: BigIntStats
}

/**
 * What a copy of `hostPath` sends. Links and special files are left out and
 * reported. A file is sent as `fileName`, a directory as its contents. Only
 * directories from which nothing else is sent are listed: tar creates the
 * parents it needs, and an entry for a directory that already exists on the
 * target would change its mode.
 */
export async function listForCopy(
  hostPath: string, fileName: string, { limits = COPY_LIMITS, signal }: ArchiveOptions = {},
): Promise<{ directory: boolean; items: PackItem[]; report: CopyReport }> {
  const report: CopyReport = { skipped: [], skippedCount: 0 }
  try {
    const root = await lstat(hostPath, { bigint: true })
    if (root.isFile()) {
      checkLimits(Number(root.size), 1, limits)
      return { directory: false, items: [{ name: fileName, path: hostPath, directory: false, stat: root }], report }
    }
    if (!root.isDirectory()) throw new CopyError('The source is a link or a special file.')

    const items: PackItem[] = []
    const pending = [{ name: '', path: hostPath, stat: root }]
    let bytes = 0
    let entries = 0
    for (let dir = pending.pop(); dir; dir = pending.pop()) {
      let bare = true
      for (const child of (await readdir(dir.path)).sort()) {
        signal?.throwIfAborted()
        const path = join(dir.path, child)
        const name = dir.name ? `${dir.name}/${child}` : child
        const stat = await lstat(path, { bigint: true })
        if (!stat.isFile() && !stat.isDirectory()) {
          addSkipped(report, name)
          continue
        }
        bare = false
        if (stat.isFile()) bytes += Number(stat.size)
        checkLimits(bytes, ++entries, limits)
        if (stat.isFile()) items.push({ name, path, directory: false, stat })
        else pending.push({ name, path, stat })
      }
      if (bare && dir.name) items.push({ ...dir, directory: true })
    }
    return { directory: true, items, report }
  } catch (err) {
    signal?.throwIfAborted()
    if (err instanceof CopyError) throw err
    throw new CopyError(`Could not read the local copy (${errorCode(err)}).`)
  }
}

/**
 * GNU format: BusyBox tar ignores pax names but knows the GNU long name record,
 * as do GNU tar, bsdtar, Docker and Podman.
 */
export async function* packTar(items: PackItem[], signal?: AbortSignal): AsyncGenerator<Buffer> {
  for (const item of items) {
    signal?.throwIfAborted()
    const name = Buffer.from(item.directory ? `${item.name}/` : item.name)
    if (name.length >= 100) {
      yield header(Buffer.from('././@LongLink'), 'L', name.length + 1, 0o644, 0)
      yield Buffer.concat([name, Buffer.alloc(1 + padding(name.length + 1))])
    }
    const mtime = Math.max(0, Number(item.stat.mtimeMs / 1000n))
    if (item.directory) {
      yield header(name, '5', 0, 0o755, mtime)
      continue
    }
    const size = Number(item.stat.size)
    // Windows has no permission bits; it reports 0666 for every writable file.
    const mode = process.platform === 'win32' ? 0o644 : Number(item.stat.mode) & 0o777
    yield header(name, '0', size, mode, mtime)
    for await (const chunk of fileBytes(item, size)) {
      signal?.throwIfAborted()
      yield chunk
    }
    if (padding(size)) yield Buffer.alloc(padding(size))
  }
  yield Buffer.alloc(2 * BLOCK)
}

/** Exactly `size` bytes of the file that was listed, never of one that took its place. */
async function* fileBytes(item: PackItem, size: number): AsyncGenerator<Buffer> {
  const changed = (): CopyError => new CopyError(`${show(item.name)} changed while it was copied.`)
  let file: FileHandle | undefined
  try {
    file = await open(item.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const now = await file.stat({ bigint: true })
    if (!now.isFile() || now.ino !== item.stat.ino || now.size !== item.stat.size) throw changed()
    for (let left = size; left > 0;) {
      const { bytesRead, buffer } = await file.read(Buffer.allocUnsafe(Math.min(left, CHUNK)))
      if (bytesRead === 0) throw changed()
      left -= bytesRead
      yield buffer.subarray(0, bytesRead)
    }
  } catch (err) {
    if (err instanceof CopyError) throw err
    throw new CopyError(`Could not read ${show(item.name)} (${errorCode(err)}).`)
  } finally {
    await file?.close()
  }
}

function header(name: Buffer, type: string, size: number, mode: number, mtime: number): Buffer {
  const block = Buffer.alloc(BLOCK)
  const octal = (value: number, at: number, length: number): void => {
    block.write(value.toString(8).padStart(length - 1, '0'), at, 'latin1')
  }
  name.copy(block, 0, 0, 100)
  octal(mode, 100, 8)
  octal(0, 108, 8)
  octal(0, 116, 8)
  octal(size, 124, 12)
  octal(mtime, 136, 12)
  block.write(type, 156, 'latin1')
  block.write('ustar  ', 257, 'latin1')
  block.write(`${checksum(block).toString(8).padStart(6, '0')}\0 `, 148, 'latin1')
  return block
}

const padding = (size: number): number => (BLOCK - size % BLOCK) % BLOCK

/** Sum of the header bytes, with the checksum field itself counted as spaces. */
function checksum(block: Buffer): number {
  let sum = 8 * 32
  for (let i = 0; i < BLOCK; i++) if (i < 148 || i >= 156) sum += block[i]
  return sum
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/**
 * Unpacks the stream to `hostPath`, which must not exist, and removes what it
 * made when it fails. With `stripRoot` the archive holds one file or directory
 * and that becomes `hostPath`; without it, the entries are the contents of
 * directory `hostPath`. Links and devices are skipped and reported, except a
 * hard link to a file unpacked earlier, which becomes a copy of that file.
 * Sparse files are read in pax format 1.0, which bsdtar writes by default; the
 * formats only `tar -S` makes are skipped and reported.
 */
export async function unpackTar(
  stream: AsyncIterable<Buffer>, hostPath: string, stripRoot: boolean,
  { limits = COPY_LIMITS, platform = process.platform, signal }: ArchiveOptions & { platform?: NodeJS.Platform } = {},
): Promise<CopyReport> {
  const iterator = stream[Symbol.asyncIterator]()
  const tree = new NewTree(hostPath, limits, signal)
  const report: CopyReport = { skipped: [], skippedCount: 0 }
  try {
    const source = new ByteSource(iterator, limits.bytes + MAX_OVERHEAD, signal)
    let root: string | undefined
    let bytes = 0
    if (!stripRoot) await tree.directory([])

    for (let entry = await nextEntry(source); entry; entry = await nextEntry(source)) {
      const path = segmentsOf(entry.name)
      if (stripRoot) {
        const first = path.shift()
        root ??= first
        if (first === undefined || first !== root) throw malformed('it holds more than the requested path')
      }
      const original = entry.linkTarget === undefined ? undefined : linkedFile(tree, entry.linkTarget, stripRoot ? root : undefined, path)
      if (entry.kind === 'skip' && !original) {
        if (path.length === 0) throw new CopyError(entry.size ? 'The source is a sparse file in a format that is not supported.' : 'The source is a link or a special file.')
        addSkipped(report, path.join('/'))
        checkLimits(bytes, tree.entries + report.skippedCount, limits)
        await source.discard(entry.size + padding(entry.size))
        continue
      }
      // After the root is gone: its name is the target's own and is not used here.
      if (path.some((segment) => !isLocalName(segment, platform))) throw unsafe(entry.name)
      const size = original?.size ?? entry.realSize ?? entry.size
      bytes += size
      checkLimits(bytes, tree.entries + report.skippedCount, limits)
      if (original) await tree.duplicate(original.path, path, size)
      else if (entry.kind === 'directory') await tree.directory(path)
      else await tree.file(path, entry.mode, size, entry.realSize === undefined ? inOrder(source.body(size)) : sparseParts(source, entry.size, size))
      await source.discard(padding(entry.size))
    }
    if (stripRoot && root === undefined) throw new IncompleteArchiveError('The target sent an empty archive.')
    return report
  } catch (err) {
    await tree.remove()
    throw err
  } finally {
    await iterator.return?.()
  }
}

/**
 * The file a hard link names, only if this unpack made it. The target is looked
 * up in the list of made files and never resolved, so it cannot lead elsewhere.
 */
function linkedFile(tree: NewTree, target: string, root: string | undefined, link: string[]): { path: string[]; size: number } | undefined {
  if (target.length > MAX_PATH || !isInside(target)) return undefined
  const path = target.split('/').filter(isSegment)
  if (root !== undefined && path.shift() !== root) return undefined
  const size = tree.fileSize(path)
  return size === undefined || path.join('/') === link.join('/') ? undefined : { path, size }
}

/** Creates files and directories below a path that did not exist before. */
class NewTree {
  /** The size of each file; directories have none. */
  private readonly made = new Map<string, number | 'directory'>()

  constructor(private readonly root: string, private readonly limits: CopyLimits, private readonly signal?: AbortSignal) {}

  /** Everything below the root, parents without an entry of their own included. */
  get entries(): number { return Math.max(0, this.made.size - 1) }

  async directory(path: string[]): Promise<void> {
    // From the leaf up: a parent that was made has all of its own parents.
    let depth = path.length
    for (; depth >= 0; depth--) {
      const existing = this.made.get(path.slice(0, depth).join('/'))
      if (existing === 'directory') break
      if (existing !== undefined) throw this.collision(path.slice(0, depth))
    }
    while (++depth <= path.length) {
      const part = path.slice(0, depth)
      await this.create(part, 'directory', () => mkdir(join(this.root, ...part)))
    }
  }

  fileSize(path: string[]): number | undefined {
    const existing = this.made.get(path.join('/'))
    return existing === 'directory' ? undefined : existing
  }

  /** Both paths lie in directories made here, which hold no links, and the new file is created exclusively. */
  async duplicate(from: string[], path: string[], size: number): Promise<void> {
    await this.directory(path.slice(0, -1))
    await this.create(path, size, () => copyFile(join(this.root, ...from), join(this.root, ...path), constants.COPYFILE_EXCL))
  }

  async file(path: string[], mode: number, size: number, parts: AsyncIterable<FilePart>): Promise<void> {
    if (path.length > 0) await this.directory(path.slice(0, -1))
    // Owner access stays on, so the copy can be read and removed again.
    const file = await this.create(path, size, () => open(join(this.root, ...path), 'wx', (mode & 0o777) | 0o600))
    try {
      let end = 0
      for await (const { at, data } of parts) {
        for (let done = 0; done < data.length;) {
          done += (await this.attempt(path, () => file.write(data, done, data.length - done, at + done))).bytesWritten
        }
        end = at + data.length
      }
      if (end < size) await this.attempt(path, () => file.truncate(size))
    } finally {
      await file.close()
    }
  }

  async remove(): Promise<void> {
    if (this.made.has('')) await rm(this.root, { recursive: true, force: true, maxRetries: 5 })
  }

  /** Creation is exclusive, so the filesystem itself reports duplicates, case folding and short names. */
  private async create<T>(path: string[], kind: number | 'directory', make: () => Promise<T>): Promise<T> {
    this.signal?.throwIfAborted()
    checkLimits(0, this.made.size, this.limits)
    const result = await this.attempt(path, make)
    this.made.set(path.join('/'), kind)
    return result
  }

  private async attempt<T>(path: string[], action: () => Promise<T>): Promise<T> {
    try {
      return await action()
    } catch (err) {
      if (errorCode(err) === 'EEXIST') throw this.collision(path)
      throw new CopyError(`Could not write ${path.length ? show(path.join('/')) : 'the local copy'} (${errorCode(err)}).`)
    }
  }

  private collision(path: string[]): CopyError {
    return new CopyError(path.length
      ? `The copy has two entries that would land on the same path: ${show(path.join('/'))}.`
      : 'The local destination already exists.')
  }
}

const unsafe = (name: string): CopyError => new CopyError(`The copy contains a path that cannot be stored safely: ${show(name)}.`)
const isSegment = (part: string): boolean => part !== '' && part !== '.'
const isInside = (name: string): boolean => !name.startsWith('/') && !name.includes('\0') && !name.split('/').includes('..')

function segmentsOf(name: string): string[] {
  const segments = name.length > MAX_PATH ? [] : name.split('/').filter(isSegment)
  if (name.length > MAX_PATH || segments.length > MAX_DEPTH) throw new CopyError(`The copy contains a path that is too long or too deep: ${show(name)}.`)
  if (!isInside(name)) throw unsafe(name)
  return segments
}

/** Whether a name means just itself here. Windows gives some names, characters and endings another meaning. */
export function isLocalName(name: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'win32') return true
  return !/[<>:"|?*\\]|\p{Cc}|[. ]$/u.test(name)
    && !/^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[0-9¹²³]) *(\.|$)/iu.test(name)
}

interface TarEntry {
  kind: 'file' | 'directory' | 'skip'
  name: string
  /** Bytes in the archive, which differ from the size of a sparse file. */
  size: number
  mode: number
  /** Sparse files only. */
  realSize?: number
  /** Hard links only. */
  linkTarget?: string
}

interface FilePart { at: number; data: Buffer }

async function* inOrder(body: AsyncIterable<Buffer>): AsyncGenerator<FilePart> {
  let at = 0
  for await (const data of body) {
    yield { at, data }
    at += data.length
  }
}

/**
 * Pax sparse format 1.0: the data starts with a map of decimal lines, a count
 * and then an offset and a length for each part, padded to a full block.
 */
async function* sparseParts(source: ByteSource, stored: number, realSize: number): AsyncGenerator<FilePart> {
  const bad = (): CopyError => malformed('bad sparse map')
  const numbers: number[] = []
  let wanted = 1
  let digits = ''
  let left = stored
  while (numbers.length < wanted) {
    if (left < BLOCK || stored - left >= MAX_RECORD) throw bad()
    left -= BLOCK
    for (const byte of await source.exactly(BLOCK)) {
      if (byte >= 0x30 && byte <= 0x39 && digits.length < 15) digits += String.fromCharCode(byte)
      else if (byte === 0x0a && digits) {
        numbers.push(Number(digits))
        digits = ''
        wanted = 1 + 2 * numbers[0]
        if (numbers.length >= wanted) break
      } else throw bad()
    }
  }
  let end = 0
  let total = 0
  for (let i = 1; i < numbers.length; i += 2) {
    if (numbers[i] < end) throw bad()
    end = numbers[i] + numbers[i + 1]
    total += numbers[i + 1]
  }
  if (end > realSize || total !== left) throw bad()
  for (let i = 1; i < numbers.length; i += 2) {
    let at = numbers[i]
    for await (const data of source.body(numbers[i + 1])) {
      yield { at, data }
      at += data.length
    }
  }
}

/** The next entry, or null once the end marker was read and the stream is drained. */
async function nextEntry(source: ByteSource): Promise<TarEntry | null> {
  let longName: string | undefined
  let longLink: string | undefined
  let pax: Map<string, string> | undefined
  for (;;) {
    const block = await source.exactly(BLOCK)
    if (block.every((b) => b === 0)) {
      if (longName !== undefined || longLink !== undefined || pax || !(await source.exactly(BLOCK)).every((b) => b === 0)) throw malformed('bad end marker')
      await source.drain()
      return null
    }
    if (number(block, 148, 8) !== checksum(block)) throw malformed('bad header checksum')
    const type = String.fromCharCode(block[156])
    const size = number(block, 124, 12)

    if ('LKxg'.includes(type)) {
      if (size > MAX_RECORD) throw malformed('oversized name record')
      const record = await source.exactly(size)
      await source.exactly(padding(size))
      if (type === 'L') longName = text(untilNul(record))
      else if (type === 'K') longLink = untilNul(record).toString('utf8')
      else if (type === 'x') pax = paxRecords(record)
      else if (type === 'g' && paxRecords(record).size > 0) throw malformed('unsupported global record')
      continue
    }

    const mode = number(block, 100, 8)
    // Only the POSIX header has a name prefix; GNU keeps timestamps there.
    const prefix = block.toString('latin1', 257, 263) === 'ustar\0' ? text(untilNul(block.subarray(345, 500))) : ''
    const short = (): string => (prefix ? `${prefix}/` : '') + text(untilNul(block.subarray(0, 100)))
    const name = pax?.get('GNU.sparse.name') ?? pax?.get('path') ?? longName ?? short()
    const paxSize = pax?.get('size')
    if (paxSize !== undefined && !/^\d{1,15}$/.test(paxSize)) throw malformed('bad size')
    const bytes = paxSize === undefined ? size : Number(paxSize)
    const sparse = pax?.has('GNU.sparse') ?? false
    if (sparse && !'0\x007'.includes(type)) throw malformed('a sparse entry that is not a file')
    if (type === 'S') {
      // The rest of an old GNU sparse map follows in blocks that say whether another one comes.
      for (let more = block[482]; more !== 0;) more = (await source.exactly(BLOCK))[504]
      return { kind: 'skip', name, size: bytes, mode }
    }
    if ('12346'.includes(type)) {
      if (bytes !== 0) throw malformed('a link or device with data')
      const linkTarget = type === '1' ? pax?.get('linkpath') ?? longLink ?? untilNul(block.subarray(157, 257)).toString('utf8') : undefined
      return { kind: 'skip', name, size: 0, mode, linkTarget }
    }
    if (type === '5') {
      if (bytes !== 0) throw malformed('a directory with data')
      return { kind: 'directory', name, size: 0, mode }
    }
    if (type !== '0' && type !== '\0' && type !== '7') throw malformed('unsupported entry type')
    // Before POSIX, a directory was a file whose name ends in a slash.
    if (name.endsWith('/')) {
      if (bytes !== 0) throw malformed('a directory with data')
      return { kind: 'directory', name, size: 0, mode }
    }
    if (!sparse) return { kind: 'file', name, size: bytes, mode }
    if (pax?.get('GNU.sparse.major') !== '1' || pax.get('GNU.sparse.minor') !== '0') return { kind: 'skip', name, size: bytes, mode }
    const realSize = pax.get('GNU.sparse.realsize') ?? ''
    if (!/^\d{1,15}$/.test(realSize)) throw malformed('bad size')
    return { kind: 'file', name, size: bytes, mode, realSize: Number(realSize) }
  }
}

function untilNul(field: Buffer): Buffer {
  const end = field.indexOf(0)
  return end < 0 ? field : field.subarray(0, end)
}

function text(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw malformed('a name that is not UTF-8')
  }
}

/** A numeric header field: octal text, or GNU base-256 for large values. */
function number(block: Buffer, at: number, length: number): number {
  const field = block.subarray(at, at + length)
  if (field[0] === 0x80) {
    const value = BigInt(`0x${field.subarray(1).toString('hex')}`)
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw malformed('bad number')
    return Number(value)
  }
  const match = /^ *([0-7]*)[ \0]*$/.exec(field.toString('latin1'))
  if (!match) throw malformed('bad number')
  return match[1] ? parseInt(match[1], 8) : 0
}

const PAX_KEYS = ['path', 'linkpath', 'size', 'GNU.sparse.major', 'GNU.sparse.minor', 'GNU.sparse.name', 'GNU.sparse.realsize']

/**
 * `<length> <key>=<value>\n` records; the length counts bytes of the whole
 * record. Returns the keys that matter here, and `GNU.sparse` for any sparse one.
 */
function paxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>()
  for (let at = 0; at < data.length;) {
    const space = data.indexOf(0x20, at)
    const digits = space < 0 ? '' : data.toString('latin1', at, space)
    const end = at + Number(digits)
    const equals = data.indexOf(0x3d, space)
    if (!/^[1-9]\d{0,7}$/.test(digits) || end > data.length || equals < 0 || equals >= end || data[end - 1] !== 0x0a) {
      throw malformed('bad pax record')
    }
    const key = data.toString('latin1', space + 1, equals)
    // Other values, such as extended attributes, may be binary and are not used.
    if (key.startsWith('GNU.sparse.')) records.set('GNU.sparse', '')
    if (PAX_KEYS.includes(key)) {
      const bytes = data.subarray(equals + 1, end - 1)
      // A link target is only compared with paths made here, so it may be anything.
      const value = key === 'linkpath' ? bytes.toString('utf8') : text(bytes)
      if (value) records.set(key, value)
      else records.delete(key)
    }
    at = end
  }
  return records
}

class ByteSource {
  private rest: Buffer = Buffer.alloc(0)
  private received = 0

  constructor(private readonly iterator: AsyncIterator<Buffer>, private readonly maxBytes: number, private readonly signal?: AbortSignal) {}

  async exactly(length: number): Promise<Buffer> {
    const parts: Buffer[] = []
    for await (const part of this.body(length)) parts.push(part)
    return parts.length === 1 ? parts[0] : Buffer.concat(parts)
  }

  async *body(length: number): AsyncGenerator<Buffer> {
    for (let left = length; left > 0;) {
      const part = await this.some(left)
      if (!part) throw cutOff()
      left -= part.length
      yield part
    }
  }

  async discard(length: number): Promise<void> {
    for (let left = length; left > 0;) {
      const part = await this.some(left)
      if (!part) throw cutOff()
      left -= part.length
    }
  }

  async drain(): Promise<void> {
    while (await this.some(Infinity)) { /* padding after the end marker */ }
  }

  /** At least one and at most `max` bytes; null at the end of the stream. */
  private async some(max: number): Promise<Buffer | null> {
    this.signal?.throwIfAborted()
    while (this.rest.length === 0) {
      const next = await this.iterator.next()
      if (next.done) return null
      this.rest = next.value
      this.received += this.rest.length
      if (this.received > this.maxBytes) throw new CopyError('The target sent more data than a copy may hold.')
    }
    const part = this.rest.subarray(0, max)
    this.rest = this.rest.subarray(part.length)
    return part
  }
}
