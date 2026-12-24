import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { COPY_LIMITS, isLocalName, listForCopy, packTar, unpackTar, type CopyReport } from '../../../src/main/services/copy-archive'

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
const unpack = (data: Buffer, stripRoot = false, platform = process.platform): Promise<CopyReport> => unpackTar(chunks(data), out(), stripRoot, { platform })
async function collect(stream: AsyncIterable<Buffer>): Promise<Buffer> {
  const parts: Buffer[] = []
  for await (const part of stream) parts.push(part)
  return Buffer.concat(parts)
}

const LONG = `${'long-directory-name/'.repeat(8)}${'f'.repeat(120)}.txt`

describe('copy archive round trip', () => {
  it('keeps names and bytes, and lists the folders', async () => {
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

    const { directory, files, folders } = await listForCopy(src, 'ignored')
    expect(directory).toBe(true)
    expect(folders).toHaveLength(11)
    expect(folders).toEqual(expect.arrayContaining(['empty', 'ünï 日本', 'ünï 日本/é', 'long-directory-name']))
    await unpackTar(packTar(files), out(), false)

    expect(readFileSync(join(out(), LONG), 'utf8')).toBe('long')
    expect(readFileSync(join(out(), 'ünï 日本/é/😀.txt'), 'utf8')).toBe('emoji')
    expect(readFileSync(join(out(), 'a'.repeat(100)), 'utf8')).toBe('exactly 100')
    expect(statSync(join(out(), 'zero')).size).toBe(0)
    expect(readFileSync(join(out(), 'binary')).equals(binary)).toBe(true)
    // Folders are never in the archive: tar would replace a file by one.
    expect(existsSync(join(out(), 'empty'))).toBe(false)
  })

  it('sends one file under the requested name', async () => {
    writeFileSync(join(dir, 'payload'), 'data')
    const { directory, files } = await listForCopy(join(dir, 'payload'), '-rf $(x).txt')
    expect(directory).toBe(false)
    await unpackTar(packTar(files), out(), true)
    expect(readFileSync(out(), 'utf8')).toBe('data')
    expect(files[0].name).toBe('-rf $(x).txt')
  })

  it.skipIf(process.platform === 'win32')('keeps the executable bit and drops setuid', async () => {
    writeFileSync(join(dir, 'tool'), '#!/bin/sh', { mode: 0o755 })
    const { files } = await listForCopy(join(dir, 'tool'), 'tool')
    await unpackTar(packTar(files), out(), true)
    expect(statSync(out()).mode & 0o7777).toBe(0o755 & ~process.umask())
  })

  it('leaves out and reports local links', async () => {
    const src = join(dir, 'src')
    mkdirSync(join(dir, 'secret'))
    writeFileSync(join(dir, 'secret/key'), 'secret')
    mkdirSync(src)
    writeFileSync(join(src, 'ok'), 'ok')
    // A junction needs no privilege on Windows; elsewhere the type is ignored.
    symlinkSync(join(dir, 'secret'), join(src, 'link'), 'junction')
    mkdirSync(join(src, 'only-links'))
    symlinkSync(join(dir, 'secret'), join(src, 'only-links/link'), 'junction')
    const { files, folders, report } = await listForCopy(src, '')
    expect(files.map((file) => file.name)).toEqual(['ok'])
    expect(folders).toEqual(['only-links'])
    expect(report).toEqual({ skipped: ['link', 'only-links/link'], skippedCount: 2 })
    await expect(listForCopy(join(src, 'link'), 'x')).rejects.toThrow('link or a special file')
  })

  it('notices a file that changes after it was listed', async () => {
    writeFileSync(join(dir, 'f'), 'before')
    const { files } = await listForCopy(join(dir, 'f'), 'f')
    writeFileSync(join(dir, 'f'), 'longer than before')
    await expect(collect(packTar(files))).rejects.toThrow('"f" changed while it was copied')
  })

  it('refuses a tree over a limit before it sends anything', async () => {
    const src = join(dir, 'src')
    mkdirSync(src)
    for (const name of ['a', 'b', 'c']) writeFileSync(join(src, name), '12345')
    await expect(listForCopy(src, '', { limits: { bytes: 1024, entries: 2 } })).rejects.toThrow('more than 2 files and folders')
    await expect(listForCopy(src, '', { limits: { bytes: 14, entries: 9 } })).rejects.toThrow('larger than the limit')
    await expect(listForCopy(src, '', { limits: { bytes: 15, entries: 3 } })).resolves.toMatchObject({ directory: true })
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
  const tar = spawnSync('tar', ['--version'], { windowsHide: true }).status === 0 && process.platform !== 'win32'
  it.skipIf(!tar)('exchanges archives with the installed tar', async () => {
    const src = join(dir, 'src')
    mkdirSync(join(src, 'ünï/empty'), { recursive: true })
    mkdirSync(join(src, 'long-directory-name/'.repeat(8)), { recursive: true })
    writeFileSync(join(src, LONG), 'long')
    const made = spawnSync('tar', ['-cf', '-', '-C', dir, './src'], { env: { ...process.env, COPYFILE_DISABLE: '1' }, windowsHide: true })
    await unpack(made.stdout, true)
    expect(readFileSync(join(out(), LONG), 'utf8')).toBe('long')
    expect(existsSync(join(out(), 'ünï/empty'))).toBe(true)

    mkdirSync(join(dir, 'theirs'))
    const input = await collect(packTar((await listForCopy(src, '')).files))
    expect(spawnSync('tar', ['-xf', '-', '-C', join(dir, 'theirs')], { input, windowsHide: true }).status).toBe(0)
    expect(readFileSync(join(dir, 'theirs', LONG), 'utf8')).toBe('long')
  })
})

describe('sparse files', () => {
  /** Pax sparse format 1.0, as bsdtar writes it. */
  function sparse(name: string, realSize: number, map: Array<[number, number]>, data: string, mapText?: string): Buffer {
    const lines = mapText ?? `${map.length}\n${map.map(([at, length]) => `${at}\n${length}\n`).join('')}`
    const padded = Buffer.alloc(Math.ceil(lines.length / 512) * 512)
    padded.write(lines)
    const records = [['major', '1'], ['minor', '0'], ['name', name], ['realsize', String(realSize)]]
      .map(([key, value]) => pax(`GNU.sparse.${key}`, value))
      .map((block) => block.subarray(512, 512 + parseInt(block.toString('latin1', 124, 135), 8)))
    return Buffer.concat([
      entry({ type: 'x', body: Buffer.concat(records) }),
      entry({ name: 'GNUSparseFile.0/x', body: Buffer.concat([padded, Buffer.from(data)]) }),
    ])
  }

  it('restores the holes', async () => {
    const report = await unpack(archive(
      sparse('d/holes', 3000, [[0, 3], [1000, 4], [3000, 0]], 'abcdefg'), sparse('empty', 0, [], ''), sparse('all-hole', 2_000_000, [], ''),
      entry({ name: 'after', body: 'ok' }),
    ))
    expect(report.skippedCount).toBe(0)
    const holes = Buffer.alloc(3000)
    holes.write('abc')
    holes.write('defg', 1000)
    expect(readFileSync(join(out(), 'd/holes')).equals(holes)).toBe(true)
    expect(statSync(join(out(), 'empty')).size).toBe(0)
    expect(readFileSync(join(out(), 'all-hole')).equals(Buffer.alloc(2_000_000))).toBe(true)
    expect(readFileSync(join(out(), 'after'), 'utf8')).toBe('ok')
  })

  it.each<[string, Buffer]>([
    ['overlapping parts', sparse('f', 100, [[0, 5], [4, 5]], '0123456789')],
    ['parts out of order', sparse('f', 100, [[50, 5], [0, 5]], '0123456789')],
    ['a part beyond the end', sparse('f', 100, [[98, 5]], '01234')],
    ['less data than the map says', sparse('f', 100, [[0, 5]], '012')],
    ['more data than the map says', sparse('f', 100, [[0, 5]], '01234567')],
    ['a map without an end', sparse('f', 100, [], '', '999999\n0\n0\n')],
    ['a map that is not a number', sparse('f', 100, [], '', '1\n-1\n5\n')],
    ['an empty number', sparse('f', 100, [], '', '1\n\n5\n')],
  ])('refuses %s', async (_, bad) => {
    await expect(unpack(archive(bad))).rejects.toThrow('bad sparse map')
    expect(existsSync(out())).toBe(false)
  })

  it('counts the real size against the limit before it writes', async () => {
    await expect(unpack(archive(sparse('f', COPY_LIMITS.bytes + 1, [[0, 1]], 'x')))).rejects.toThrow('limit of 256 MiB')
    await expect(unpack(archive(sparse('../f', 1, [[0, 1]], 'x')))).rejects.toThrow('cannot be stored safely')
    expect(existsSync(out())).toBe(false)
  })

  it('skips and reports the older formats', async () => {
    const longMap = entry({ name: 'long-map', type: 'S', body: 'data' })
    longMap[482] = 1
    longMap.write((longMap.subarray(0, 512).reduce((a, b, i) => a + (i >= 148 && i < 156 ? 32 : b), 0)).toString(8).padStart(6, '0'), 148)
    const more = Buffer.alloc(1024)
    more[504] = 1
    const report = await unpack(archive(
      entry({ name: 'old-gnu', type: 'S', body: 'd'.repeat(700) }), longMap.subarray(0, 512), more, longMap.subarray(512),
      pax('GNU.sparse.map', '0,3'), entry({ name: 'pax-0.1', body: 'abc' }), entry({ name: 'after', body: 'ok' }),
    ))
    expect(report).toEqual({ skipped: ['old-gnu', 'long-map', 'pax-0.1'], skippedCount: 3 })
    expect(readdirSync(out())).toEqual(['after'])
  })
})

describe('unpacking a hostile archive', () => {
  afterEach(() => { expect(readdirSync(dir).filter((n) => n !== 'out' && n !== 'host')).toEqual([]) })

  const refused = async (name: string, platform: NodeJS.Platform): Promise<void> => {
    for (const bad of [[entry({ name, body: 'bad' })], [pax('path', name), entry({ body: 'bad' })]]) {
      const error = String(await unpack(archive(entry({ name: 'ok', body: 'ok' }), ...bad), false, platform).catch((e: Error) => e))
      expect(error).toContain(`cannot be stored safely: ${JSON.stringify(name)}`)
      expect(existsSync(out())).toBe(false)
    }
  }

  it.each(['/etc/passwd', '../escape', 'a/../../escape', 'a/..'])('refuses the path %j on every system', async (name) => {
    for (const platform of ['linux', 'darwin', 'win32'] as const) await refused(name, platform)
    await expect(unpack(archive(entry({ name, type: '2' })), false, 'linux')).rejects.toThrow('cannot be stored safely')
  })

  it.each([
    '..\\escape', 'a\\b', 'C:\\escape', 'C:escape', 'file:stream', '10:30.log', 'CON', 'nul.txt', 'a/Com1.log', 'lpt¹', 'aux .txt',
    'conin$', 'trailing.', 'trailing ', 'a /b', 'what?', 'new\nline', '<x>',
  ])('refuses the name %j only on Windows', async (name) => {
    await refused(name, 'win32')
    expect(name.split('/').every((part) => isLocalName(part, 'win32'))).toBe(false)
    expect(name.split('/').every((part) => isLocalName(part, 'linux') && isLocalName(part, 'darwin'))).toBe(true)
    if (process.platform === 'win32') return
    await unpack(archive(entry({ name, body: 'normal' })))
    expect(readFileSync(`${out()}/${name}`, 'utf8')).toBe('normal')
    expect(readdirSync(out())).toEqual([name.split('/')[0]])
  })

  it('accepts names that only look like the refused ones', () => {
    for (const name of ['console', 'com10', '.env', 'a..b', 'nul-l', 'ünï 日本']) expect(isLocalName(name, 'win32')).toBe(true)
  })

  it('refuses a NUL or invalid UTF-8 in a name', async () => {
    for (const platform of ['linux', 'win32'] as const) await expect(unpack(archive(pax('path', 'a\0b'), entry({})), false, platform)).rejects.toThrow('cannot be stored safely')
    const latin1 = entry({ name: 'caf?' })
    latin1[3] = 0xe9
    latin1.write((latin1.subarray(0, 512).reduce((a, b, i) => a + (i >= 148 && i < 156 ? 32 : b), 0)).toString(8).padStart(6, '0'), 148)
    await expect(unpack(archive(latin1))).rejects.toThrow('not UTF-8')
  })

  it('skips and reports links and devices, and never writes or reads through them', async () => {
    const host = join(dir, 'host')
    mkdirSync(host)
    writeFileSync(join(host, 'secret'), 'secret')
    const report = await unpack(archive(
      entry({ name: 'link', type: '2', link: host }),
      entry({ name: 'link/planted', body: 'inside' }),
      entry({ name: 'hard', type: '1', link: join(host, 'secret') }),
      entry({ name: 'hard-up', type: '1', link: '../host/secret' }),
      entry({ name: 'null', type: '3' }), entry({ name: 'disk', type: '4' }), entry({ name: 'fifo', type: '6' }),
      entry({ name: 'ok', body: 'ok' }),
    ))
    expect(report).toEqual({ skipped: ['link', 'hard', 'hard-up', 'null', 'disk', 'fifo'], skippedCount: 6 })
    expect(readdirSync(host)).toEqual(['secret'])
    expect(readdirSync(out()).sort()).toEqual(['link', 'ok'])
    expect(readFileSync(join(out(), 'link/planted'), 'utf8')).toBe('inside')
  })

  it('copies a hard link only from a file it unpacked itself', async () => {
    const host = join(dir, 'host')
    mkdirSync(host)
    writeFileSync(join(host, 'secret'), 'secret')
    const long = `src/${'n'.repeat(150)}`
    const hard = (name: string, link: string): Buffer => entry({ name: `src/${name}`, type: '1', link })
    const report = await unpack(archive(
      entry({ name: 'src/', type: '5' }), entry({ name: 'src/d/a', body: 'shared' }), entry({ name: 'src/zero' }),
      pax('path', long), entry({ body: 'long' }),
      hard('new/second', 'src/d/a'), hard('third', './src/new/second'), hard('empty', 'src/zero'),
      pax('linkpath', long), hard('by-pax', 'cut'), entry({ type: 'K', body: `${long}\0` }), hard('by-gnu', 'cut'),
      entry({ name: 'src/sym', type: '2', link: join(host, 'secret') }),
      hard('x-outside', '../host/secret'), hard('x-inner-up', 'src/d/../d/a'), hard('x-absolute', join(host, 'secret').slice(0, 99)),
      hard('x-root', '/src/d/a'), hard('x-no-root', 'd/a'), hard('x-later', 'src/late'), hard('x-dir', 'src/d'), hard('x-top', 'src'),
      hard('x-sym', 'src/sym'), hard('x-self', 'src/x-self'), hard('d/a', 'src/d/a'), hard('x-none', ''),
      entry({ name: 'src/late', body: 'late' }),
    ), true)
    const read = (name: string): string => readFileSync(join(out(), name), 'utf8')
    expect(['new/second', 'third', 'empty', 'by-pax', 'by-gnu', 'd/a', 'late'].map(read)).toEqual(['shared', 'shared', '', 'long', 'long', 'shared', 'late'])
    const left = ['sym', 'x-outside', 'x-inner-up', 'x-absolute', 'x-root', 'x-no-root', 'x-later', 'x-dir', 'x-top', 'x-sym', 'x-self', 'd/a', 'x-none']
    expect(report).toEqual({ skipped: left, skippedCount: left.length })
    expect(readdirSync(out()).sort()).toEqual(['by-gnu', 'by-pax', 'd', 'empty', 'late', 'new', 'n'.repeat(150), 'third', 'zero'])
    // A copy, not a second name: writing to one leaves the other alone.
    writeFileSync(join(out(), 'third'), 'changed')
    expect(read('d/a')).toBe('shared')
  })

  it('counts copied hard links against both limits', async () => {
    const link = (name: string): Buffer => entry({ name, type: '1', link: 'a' })
    const file = entry({ name: 'a', body: '12345' })
    const two = archive(file, link('b'))
    await expect(unpackTar(chunks(two), out(), false, { limits: { bytes: 9, entries: 9 } })).rejects.toThrow('larger than the limit')
    await expect(unpackTar(chunks(two), out(), false, { limits: { bytes: 99, entries: 1 } })).rejects.toThrow('more than 1 files')
    expect(existsSync(out())).toBe(false)
    await unpackTar(chunks(two), out(), false, { limits: { bytes: 10, entries: 2 } })
    rmSync(out(), { recursive: true })
    await expect(unpack(archive(file, entry({ name: 'b', body: '1' }), link('b')))).rejects.toThrow('same path')
    expect(existsSync(out())).toBe(false)
  })

  it('reports 1000 skipped paths and the exact count', async () => {
    const many = Array.from({ length: 1500 }, (_, i) => entry({ name: `l${i}`, type: '2', link: 'x' }))
    const { skipped, skippedCount } = await unpack(archive(...many))
    expect([skipped.length, skipped.at(-1), skippedCount]).toEqual([1000, 'l999', 1500])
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
      archive(entry({ type: 'V' })),
      archive(entry({ type: '2', body: 'data' })), archive(entry({ name: 'd', type: '5', body: 'data' })),
      archive(pax('GNU.sparse.major', '1'), entry({ type: '5' })), archive(pax('GNU.sparse.major', '1', 'g'), entry({})), archive(pax('path', 'x', 'g'), entry({})),
      archive(entry({ type: 'x', body: '99 path=a\n' }), entry({})), archive(entry({ type: 'x', body: 'junk' }), entry({})),
      archive(pax('size', '-5'), entry({})), archive(entry({ type: 'L', size: 2 * 1024 * 1024 })),
      Buffer.concat([entry({}), Buffer.alloc(512), entry({}), END]),
    ]) {
      await expect(unpack(bad)).rejects.toThrow('did not send a valid tar archive')
      expect(existsSync(out())).toBe(false)
    }
  })

  it('refuses a path that is too long or too deep at once', { timeout: 15_000 }, async () => {
    for (const name of ['d/'.repeat(257), `${'d/'.repeat(9000)}f`, 'n'.repeat(5000), 'd/'.repeat(500_000)]) {
      await expect(unpack(archive(pax('path', name), entry({})))).rejects.toThrow('too long or too deep')
      await expect(unpack(archive(pax('path', name), entry({ type: '2' })))).rejects.toThrow('too long or too deep')
    }
    expect(existsSync(out())).toBe(false)
    await unpack(archive(pax('path', `${'d/'.repeat(255)}f`), entry({ body: 'deep' })))
    expect(readFileSync(join(out(), 'd/'.repeat(255), 'f'), 'utf8')).toBe('deep')
  })

  it('stops between entries and blocks when aborted, and cleans up', { timeout: 15_000 }, async () => {
    const stop = new AbortController()
    const endless = async function* (): AsyncGenerator<Buffer> {
      for (let i = 0; ; i++) {
        if (i === 20) stop.abort(new Error('stopped'))
        yield entry({ name: `d${i}/f`, body: 'x' })
      }
    }
    await expect(unpackTar(endless(), out(), false, { signal: stop.signal })).rejects.toThrow('stopped')
    expect(existsSync(out())).toBe(false)

    const block = new AbortController()
    const oneFile = async function* (): AsyncGenerator<Buffer> {
      yield entry({ name: 'big', size: 100 * 1024 * 1024 }).subarray(0, 512)
      for (let i = 0; ; i++) {
        if (i === 5) block.abort(new Error('stopped'))
        yield Buffer.alloc(64 * 1024)
      }
    }
    await expect(unpackTar(oneFile(), out(), false, { signal: block.signal })).rejects.toThrow('stopped')
    expect(existsSync(out())).toBe(false)

    mkdirSync(join(dir, 'host'))
    writeFileSync(join(dir, 'host/f'), Buffer.alloc(1024 * 1024))
    const { files } = await listForCopy(join(dir, 'host/f'), 'f')
    const send = new AbortController()
    const packing = packTar(files, send.signal)
    await packing.next()
    send.abort(new Error('stopped'))
    await expect(packing.next()).rejects.toThrow('stopped')
    await expect(listForCopy(join(dir, 'host'), '', { signal: send.signal })).rejects.toThrow('stopped')
  })

  it('shows disguising characters as escapes, and keeps the real name on disk', async () => {
    const name = 'a\u202egpj.exe'
    const { skipped } = await unpack(archive(
      entry({ name, body: 'x' }), entry({ name: `${name}\u009b1m\u2028`, type: '2' }), entry({ name: 'new\nline', type: '2' }),
    ))
    expect(readdirSync(out())).toEqual([name])
    expect(skipped).toEqual(['a\\u202egpj.exe\\u009b1m\\u2028', 'new\\u000aline'])
    rmSync(out(), { recursive: true })
    const error = String(await unpack(archive(entry({ name: `../${name}\u0085` }))).catch((e: Error) => e))
    expect(error).toContain('"../a\\u202egpj.exe\\u0085"')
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
    await expect(unpackTar(chunks(archive(entry({ name: 'a/b/c/d' }))), out(), false, { limits: small })).rejects.toThrow('more than 3')
    expect(existsSync(out())).toBe(false)
    await unpackTar(chunks(archive(entry({ name: 'a/b/c' }))), out(), false, { limits: small })
    expect(existsSync(join(out(), 'a/b/c'))).toBe(true)
  })
})
