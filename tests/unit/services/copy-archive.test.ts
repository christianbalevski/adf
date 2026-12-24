import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { COPY_LIMITS, listForCopy, packTar, unpackTar } from '../../../src/main/services/copy-archive'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'adf-copy-archive-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

interface Raw { name?: string; type?: string; body?: Buffer | string; size?: number; link?: string; prefix?: string; breakChecksum?: boolean }

/** One hand-made POSIX entry, so hostile archives do not depend on the writer under test. */
function entry({ name = 'x', type = '0', body = '', size, link = '', prefix = '', breakChecksum }: Raw): Buffer {
  const data = Buffer.from(body)
  const block = Buffer.alloc(512)
  block.write(name, 0, 100)
  block.write('0000644\0', 100)
  block.write((size ?? data.length).toString(8).padStart(11, '0'), 124)
  block.write(type, 156)
  block.write(link, 157)
  block.write('ustar\x0000', 257)
  block.write(prefix, 345)
  block.fill(' ', 148, 156)
  const sum = block.reduce((a, b) => a + b, breakChecksum ? 1 : 0)
  block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
  return Buffer.concat([block, data, Buffer.alloc((512 - data.length % 512) % 512)])
}
function pax(key: string, value: string, type = 'x'): Buffer {
  const rest = Buffer.byteLength(` ${key}=${value}\n`)
  let length = rest + 1
  while (String(length).length + rest !== length) length++
  return entry({ type, body: `${length} ${key}=${value}\n` })
}
const END = Buffer.alloc(1024)
const archive = (...entries: Buffer[]): Buffer => Buffer.concat([...entries, END])

/** Odd chunk sizes, so that no read lines up with a header. */
async function* chunks(data: Buffer, size = 700): AsyncGenerator<Buffer> {
  for (let i = 0; i < data.length; i += size) yield data.subarray(i, i + size)
}
const out = (): string => join(dir, 'out')
const unpack = (data: Buffer, stripRoot = false): Promise<void> => unpackTar(chunks(data), out(), stripRoot)
async function collect(stream: AsyncIterable<Buffer>): Promise<Buffer> {
  const parts: Buffer[] = []
  for await (const part of stream) parts.push(part)
  return Buffer.concat(parts)
}

const LONG = `${'long-directory-name/'.repeat(8)}${'f'.repeat(120)}.txt`

describe('copy archive round trip', () => {
  it('keeps names, bytes and empty directories', async () => {
    const src = join(dir, 'src')
    const binary = Buffer.alloc(3 * 1024 * 1024, 0).map((_, i) => (i * 31) % 251)
    mkdirSync(join(src, 'empty'), { recursive: true })
    mkdirSync(join(src, 'ünï 日本/é'), { recursive: true })
    mkdirSync(join(src, 'long-directory-name/'.repeat(8)), { recursive: true })
    writeFileSync(join(src, LONG), 'long')
    writeFileSync(join(src, 'ünï 日本/é/😀.txt'), 'emoji')
    writeFileSync(join(src, 'a'.repeat(100)), 'exactly 100')
    writeFileSync(join(src, 'zero'), '')
    writeFileSync(join(src, 'binary'), binary)

    const { directory, items } = await listForCopy(src, 'ignored')
    expect(directory).toBe(true)
    await unpackTar(packTar(items), out(), false)

    expect(readFileSync(join(out(), LONG), 'utf8')).toBe('long')
    expect(readFileSync(join(out(), 'ünï 日本/é/😀.txt'), 'utf8')).toBe('emoji')
    expect(readFileSync(join(out(), 'a'.repeat(100)), 'utf8')).toBe('exactly 100')
    expect(statSync(join(out(), 'zero')).size).toBe(0)
    expect(readFileSync(join(out(), 'binary')).equals(binary)).toBe(true)
    expect(readdirSync(join(out(), 'empty'))).toEqual([])
    expect(readdirSync(out()).sort()).toEqual(readdirSync(src).sort())
  })

  it('sends one file under the requested name', async () => {
    writeFileSync(join(dir, 'payload'), 'data')
    const { directory, items } = await listForCopy(join(dir, 'payload'), '-rf $(x).txt')
    expect(directory).toBe(false)
    await unpackTar(packTar(items), out(), true)
    expect(readFileSync(out(), 'utf8')).toBe('data')
    expect(items[0].name).toBe('-rf $(x).txt')
  })

  it.skipIf(process.platform === 'win32')('keeps the executable bit and drops setuid', async () => {
    writeFileSync(join(dir, 'tool'), '#!/bin/sh', { mode: 0o755 })
    const { items } = await listForCopy(join(dir, 'tool'), 'tool')
    await unpackTar(packTar(items), out(), true)
    expect(statSync(out()).mode & 0o7777).toBe(0o755 & ~process.umask())
  })

  it('leaves out local links', async () => {
    const src = join(dir, 'src')
    mkdirSync(join(dir, 'secret'))
    writeFileSync(join(dir, 'secret/key'), 'secret')
    mkdirSync(src)
    writeFileSync(join(src, 'ok'), 'ok')
    // A junction needs no privilege on Windows; elsewhere the type is ignored.
    symlinkSync(join(dir, 'secret'), join(src, 'link'), 'junction')
    const { items } = await listForCopy(src, '')
    expect(items.map((i) => i.name)).toEqual(['ok'])
    await expect(listForCopy(join(src, 'link'), 'x')).rejects.toThrow('link or a special file')
  })

  it('notices a file that changes after it was listed', async () => {
    writeFileSync(join(dir, 'f'), 'before')
    const { items } = await listForCopy(join(dir, 'f'), 'f')
    writeFileSync(join(dir, 'f'), 'longer than before')
    await expect(collect(packTar(items))).rejects.toThrow('"f" changed while it was copied')
  })

  it('refuses a tree over a limit before it sends anything', async () => {
    const src = join(dir, 'src')
    mkdirSync(src)
    for (const name of ['a', 'b', 'c']) writeFileSync(join(src, name), '12345')
    await expect(listForCopy(src, '', { bytes: 1024, entries: 2 })).rejects.toThrow('more than 2 files and folders')
    await expect(listForCopy(src, '', { bytes: 14, entries: 9 })).rejects.toThrow('larger than the limit')
    await expect(listForCopy(src, '', { bytes: 15, entries: 3 })).resolves.toMatchObject({ directory: true })
    expect(COPY_LIMITS).toEqual({ bytes: 268_435_456, entries: 10_000 })
  })

  it('reports a missing local source without its path', async () => {
    const error = await listForCopy(join(dir, 'missing'), 'x').catch((e: Error) => e)
    expect(String(error)).toContain('ENOENT')
    expect(String(error)).not.toContain('missing')
  })
})

describe('unpacking other writers', () => {
  it('reads pax names, name prefixes and implied parents', async () => {
    await unpack(archive(
      pax('path', LONG), entry({ name: 'short', body: 'pax' }),
      entry({ name: 'leaf', prefix: 'some/prefix', body: 'prefix' }),
      pax('SCHILY.xattr.user.x', 'ignored'), entry({ name: './dot/./file', body: 'dot' }),
      entry({ name: 'old-style-dir/', type: '0' }),
    ))
    expect(readFileSync(join(out(), LONG), 'utf8')).toBe('pax')
    expect(readFileSync(join(out(), 'some/prefix/leaf'), 'utf8')).toBe('prefix')
    expect(readFileSync(join(out(), 'dot/file'), 'utf8')).toBe('dot')
    expect(statSync(join(out(), 'old-style-dir')).isDirectory()).toBe(true)
  })

  it('takes one directory or file as the root', async () => {
    await unpack(archive(entry({ name: 'src/', type: '5' }), entry({ name: 'src/a', body: 'a' })), true)
    expect(readFileSync(join(out(), 'a'), 'utf8')).toBe('a')
    rmSync(out(), { recursive: true })
    await unpack(archive(entry({ name: './src', body: 'file' })), true)
    expect(readFileSync(out(), 'utf8')).toBe('file')
  })

  // bsdtar on Windows writes and reads names in the console code page.
  const tar = spawnSync('tar', ['--version']).status === 0 && process.platform !== 'win32'
  it.skipIf(!tar)('exchanges archives with the installed tar', async () => {
    const src = join(dir, 'src')
    mkdirSync(join(src, 'ünï/empty'), { recursive: true })
    mkdirSync(join(src, 'long-directory-name/'.repeat(8)), { recursive: true })
    writeFileSync(join(src, LONG), 'long')
    const made = spawnSync('tar', ['-cf', '-', '-C', dir, './src'], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
    await unpack(made.stdout, true)
    expect(readFileSync(join(out(), LONG), 'utf8')).toBe('long')
    expect(existsSync(join(out(), 'ünï/empty'))).toBe(true)

    mkdirSync(join(dir, 'theirs'))
    const input = await collect(packTar((await listForCopy(src, '')).items))
    expect(spawnSync('tar', ['-xf', '-', '-C', join(dir, 'theirs')], { input }).status).toBe(0)
    expect(readFileSync(join(dir, 'theirs', LONG), 'utf8')).toBe('long')
    expect(existsSync(join(dir, 'theirs/ünï/empty'))).toBe(true)
  })
})

describe('unpacking a hostile archive', () => {
  afterEach(() => { expect(readdirSync(dir).filter((n) => n !== 'out' && n !== 'host')).toEqual([]) })

  it.each([
    '/etc/passwd', '../escape', 'a/../../escape', 'a/..', '..\\escape', 'a\\b', 'C:\\escape', 'C:escape', 'file:stream',
    'CON', 'nul.txt', 'a/Com1.log', 'lpt¹', 'aux .txt', 'conin$', 'trailing.', 'trailing ', 'a /b', 'what?', 'new\nline', '<x>',
  ])('refuses the name %j', async (name) => {
    await expect(unpack(archive(entry({ name: 'ok', body: 'ok' }), entry({ name, body: 'bad' })))).rejects.toThrow('cannot be stored safely')
    expect(existsSync(out())).toBe(false)
    await expect(unpack(archive(pax('path', name), entry({ body: 'bad' })))).rejects.toThrow('cannot be stored safely')
    expect(existsSync(out())).toBe(false)
  })

  it('refuses a NUL or invalid UTF-8 in a name', async () => {
    await expect(unpack(archive(pax('path', 'a\0b'), entry({})))).rejects.toThrow('cannot be stored safely')
    const latin1 = entry({ name: 'caf?' })
    latin1[3] = 0xe9
    latin1.write((latin1.subarray(0, 512).reduce((a, b, i) => a + (i >= 148 && i < 156 ? 32 : b), 0)).toString(8).padStart(6, '0'), 148)
    await expect(unpack(archive(latin1))).rejects.toThrow('not UTF-8')
  })

  it('skips links and devices, and never writes or reads through them', async () => {
    const host = join(dir, 'host')
    mkdirSync(host)
    writeFileSync(join(host, 'secret'), 'secret')
    await unpack(archive(
      entry({ name: 'link', type: '2', link: host }),
      entry({ name: 'link/planted', body: 'inside' }),
      entry({ name: 'hard', type: '1', link: join(host, 'secret') }),
      entry({ name: 'hard-up', type: '1', link: '../host/secret' }),
      entry({ name: 'null', type: '3' }), entry({ name: 'disk', type: '4' }), entry({ name: 'fifo', type: '6' }),
      entry({ name: 'ok', body: 'ok' }),
    ))
    expect(readdirSync(host)).toEqual(['secret'])
    expect(readdirSync(out()).sort()).toEqual(['link', 'ok'])
    expect(readFileSync(join(out(), 'link/planted'), 'utf8')).toBe('inside')
  })

  it('refuses a link as the requested path', async () => {
    await expect(unpack(archive(entry({ name: 'x', type: '2', link: '/etc' })), true)).rejects.toThrow('link or a special file')
    expect(existsSync(out())).toBe(false)
  })

  it.each([
    ['a file twice', [entry({ name: 'a', body: '1' }), entry({ name: './a', body: '2' })]],
    ['a file below a file', [entry({ name: 'a', body: '1' }), entry({ name: 'a/b', body: '2' })]],
    ['a file over a directory', [entry({ name: 'a/b', body: '1' }), entry({ name: 'a', body: '2' })]],
    ['a directory over a file', [entry({ name: 'a', body: '1' }), entry({ name: 'a/', type: '5' })]],
  ])('refuses %s', async (_, entries) => {
    await expect(unpack(archive(...entries))).rejects.toThrow('two entries that would land on the same path')
    expect(existsSync(out())).toBe(false)
  })

  it('never merges names that the filesystem folds together', async () => {
    writeFileSync(join(dir, 'host'), '')
    const folds = existsSync(join(dir, 'HOST'))
    for (const entries of [
      [entry({ name: 'Name', body: '1' }), entry({ name: 'name', body: '2' })],
      [entry({ name: 'Dir/a', body: '1' }), entry({ name: 'dir/b', body: '2' })],
    ]) {
      if (folds) await expect(unpack(archive(...entries))).rejects.toThrow('same path')
      else await unpack(archive(...entries))
      expect(existsSync(out())).toBe(!folds)
      rmSync(out(), { recursive: true, force: true })
    }
  })

  it('refuses anything beside the requested path', async () => {
    await expect(unpack(archive(entry({ name: 'src/a' }), entry({ name: 'other' })), true)).rejects.toThrow('more than the requested path')
    await expect(unpack(archive(), true)).rejects.toThrow('empty archive')
    expect(existsSync(out())).toBe(false)
  })

  it('leaves an existing destination alone', async () => {
    mkdirSync(out())
    writeFileSync(join(out(), 'mine'), 'mine')
    await expect(unpack(archive(entry({ name: 'a' })))).rejects.toThrow('already exists')
    expect(readFileSync(join(out(), 'mine'), 'utf8')).toBe('mine')
  })

  it('refuses damaged and unsupported entries', async () => {
    for (const bad of [
      archive(entry({ breakChecksum: true })),
      Buffer.from('Welcome to the server!\n'.repeat(60)),
      archive(entry({ type: 'S' })), archive(entry({ type: 'V' })),
      archive(entry({ type: '2', body: 'data' })), archive(entry({ name: 'd', type: '5', body: 'data' })),
      archive(pax('GNU.sparse.major', '1'), entry({})), archive(pax('path', 'x', 'g'), entry({})),
      archive(entry({ type: 'x', body: '99 path=a\n' }), entry({})), archive(entry({ type: 'x', body: 'junk' }), entry({})),
      archive(pax('size', '-5'), entry({})), archive(entry({ type: 'L', size: 2 * 1024 * 1024 })),
      Buffer.concat([entry({}), Buffer.alloc(512), entry({}), END]),
    ]) {
      await expect(unpack(bad)).rejects.toThrow('did not send a valid tar archive')
      expect(existsSync(out())).toBe(false)
    }
  })

  it('refuses a stream that stops early at any point', async () => {
    const whole = archive(entry({ name: 'd/', type: '5' }), entry({ name: 'd/a', body: 'x'.repeat(1000) }))
    for (const length of [0, 100, 512, 1024, 1500, 2048, whole.length - 512]) {
      await expect(unpack(whole.subarray(0, length))).rejects.toThrow('ended before the archive was complete')
      expect(existsSync(out())).toBe(false)
    }
  })

  it('enforces the limits while it reads', async () => {
    await expect(unpack(archive(entry({ name: 'ok', body: 'ok' }), entry({ name: 'big', size: COPY_LIMITS.bytes })))).rejects.toThrow('limit of 256 MiB')
    const skipped = entry({ name: 'l', type: '2', link: 'x' })
    await expect(unpack(archive(...Array<Buffer>(COPY_LIMITS.entries + 1).fill(skipped)))).rejects.toThrow('more than 10000')
    const small = { bytes: 100, entries: 3 }
    await expect(unpackTar(chunks(archive(entry({ name: 'a/b/c/d' }))), out(), false, small)).rejects.toThrow('more than 3')
    expect(existsSync(out())).toBe(false)
    await unpackTar(chunks(archive(entry({ name: 'a/b/c' }))), out(), false, small)
    expect(existsSync(join(out(), 'a/b/c'))).toBe(true)
  })
})
