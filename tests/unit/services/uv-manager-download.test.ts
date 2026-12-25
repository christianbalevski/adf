import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'

const h = vi.hoisted(() => ({
  urls: [] as string[],
  body: '',
  /** Answers one execFile call: stdout, or a throw. */
  exec: (() => '') as (bin: string, args: string[]) => string,
}))
vi.mock('https', async (importOriginal) => ({
  ...(await importOriginal<typeof import('https')>()),
  get: (url: string, cb: (res: unknown) => void) => {
    h.urls.push(url)
    cb(Object.assign(Readable.from([Buffer.from(h.body)]), { statusCode: 200, headers: {} }))
    return { on: () => {} }
  },
}))
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execFile: (bin: string, args: string[], _opts: unknown, cb: (e: Error | null, out?: unknown) => void) => {
    try { cb(null, { stdout: h.exec(bin, args), stderr: '' }) } catch (e) { cb(e as Error) }
  },
}))

import { UvManager, UV_ARCHIVE_SHA256 } from '../../../src/main/services/uv-manager'

const BIN = process.platform === 'win32' ? 'uv.exe' : 'uv'

describe('UvManager download', () => {
  let dataDir: string
  let previousDataDir: string | undefined
  const pins = { ...UV_ARCHIVE_SHA256 }
  const managed = () => join(dataDir, 'mcp-bin', BIN)

  /** No uv on this computer; the extract command drops a binary beside the archive. */
  const extractions: string[] = []
  const noUv = (bin: string, args: string[]): string => {
    if (args[0] === '--version') throw new Error('ENOENT')
    if (/powershell(\.exe)?$/i.test(bin) || bin === 'tar') {
      const archive = bin === 'tar' ? args[1] : /-Path '([^']+)'/.exec(args[2])![1]
      extractions.push(archive)
      writeFileSync(join(dirname(archive), BIN), 'binary')
    }
    return ''
  }

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'adf-uvm-'))
    previousDataDir = process.env.ADF_USER_DATA_DIR
    process.env.ADF_USER_DATA_DIR = dataDir
    h.urls = []
    h.body = 'archive bytes'
    h.exec = noUv
    extractions.length = 0
  })

  afterEach(() => {
    Object.assign(UV_ARCHIVE_SHA256, pins)
    if (previousDataDir === undefined) delete process.env.ADF_USER_DATA_DIR
    else process.env.ADF_USER_DATA_DIR = previousDataDir
    rmSync(dataDir, { recursive: true, force: true })
  })

  it('refuses an archive whose checksum differs, before extracting it', async () => {
    await expect(new UvManager().ensureUv()).rejects.toThrow(/Checksum mismatch/)
    expect(extractions).toEqual([])
    expect(existsSync(managed())).toBe(false)
  })

  it('installs an archive that matches, from a fixed release', async () => {
    const digest = createHash('sha256').update(h.body).digest('hex')
    for (const name of Object.keys(UV_ARCHIVE_SHA256)) UV_ARCHIVE_SHA256[name] = digest
    expect(await new UvManager().ensureUv()).toBe(managed())
    expect(readFileSync(managed(), 'utf-8')).toBe('binary')
    expect(h.urls).toHaveLength(1)
    expect(h.urls[0]).toMatch(/^https:\/\/github\.com\/astral-sh\/uv\/releases\/download\/\d+\.\d+\.\d+\/uv-/)
    expect(Object.keys(pins)).toContain(basename(h.urls[0]))
    // The extraction folder is gone afterwards.
    expect(existsSync(dirname(extractions[0]))).toBe(false)
  })

  it('pins a full SHA-256 for every archive', () => {
    expect(Object.keys(pins)).toHaveLength(4)
    for (const digest of Object.values(pins)) expect(digest).toMatch(/^[0-9a-f]{64}$/)
  })

  it('keeps using an installed uv without downloading', async () => {
    mkdirSync(dirname(managed()), { recursive: true })
    writeFileSync(managed(), 'old')
    h.exec = () => 'uv 0.5.1'
    expect(await new UvManager().ensureUv()).toBe(managed())
    expect(h.urls).toEqual([])
  })

  it('toolInstall never hands uv an option or a path', async () => {
    const calls: string[][] = []
    h.exec = (_bin, args) => { calls.push(args); return 'uv 0.5.1' }
    const uv = new UvManager()
    await expect(uv.toolInstall('--with')).rejects.toThrow('Invalid Python package name')
    await expect(uv.toolInstall('pkg', '--with')).rejects.toThrow('Invalid Python package version')
    expect(calls).toEqual([])
    await uv.toolInstall('mcp-server-x', '1.0.0')
    expect(calls.at(-1)).toEqual(['tool', 'install', 'mcp-server-x@1.0.0'])
  })
})
