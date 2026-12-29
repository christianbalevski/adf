import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  findNewestEngine, installEngine, readCurrentEngine, recordLoaded, revertEngine, staysInside, type RunCommand,
} from '../../../src/main/local-models/engine-install'
import type { EngineAsset } from '../../../src/main/local-models/engine-manifest'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'adf-engine-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

const archive = Buffer.from('an archive')
const asset = (version: string): EngineAsset => ({
  version, name: `llama-${version}.zip`, url: `https://example.com/${version}`, sizeBytes: archive.length, sha256: createHash('sha256').update(archive).digest('hex'),
})
const serve = (body: Buffer = archive, status = 200): typeof fetch => async () => new Response(new Uint8Array(body), { status })
const ok = { code: 0, stdout: '', stderr: '' }

/** tar and llama-server as they answer for `version`. */
function runner(version: string, opts: { list?: string; versionCode?: number } = {}): RunCommand {
  return async (_file, args) => {
    if (args[0] === '-tf') return { ...ok, stdout: opts.list ?? 'llama-server.exe\nggml.dll\n' }
    if (args[0] === '-xf') {
      writeFileSync(join(args[3], 'llama-server.exe'), version)
      return ok
    }
    if (args[0] === '--version') return { code: opts.versionCode ?? 0, stdout: '', stderr: opts.versionCode ? 'cannot find a library.' : `version: 1.2.0-dev (build ${version.slice(1)}, commit 50f577f42)` }
    return ok
  }
}
const install = (version: string, more: Partial<Parameters<typeof installEngine>[0]> = {}) =>
  installEngine({ asset: asset(version), root, platform: 'win32', fetch: serve(), run: runner(version), ...more })

describe('engine install', () => {
  it('installs, keeps the engine before it until a model loaded, and goes back to it', async () => {
    const progress: number[] = []
    expect(await install('b100', { onProgress: (p) => progress.push(p.doneBytes) })).toEqual({ version: 'b100' })
    expect(progress.at(-1)).toBe(archive.length)
    const next = await install('b200')
    expect(next).toEqual({ version: 'b200', previous: 'b100' })
    expect(await readCurrentEngine(root, 'win32')).toEqual(next)
    expect(existsSync(join(root, 'b100'))).toBe(true)

    expect(await revertEngine(root, next)).toEqual({ version: 'b100' })
    expect(readdirSync(root).sort()).toEqual(['b100', 'current.json'])

    // b300 loaded nothing yet: b400 goes back to b100. A model that loads on the old engine meanwhile changes nothing.
    await recordLoaded(root, await install('b300'), 'b100', 'm', 's')
    const last = await install('b400')
    expect(last).toEqual({ version: 'b400', previous: 'b100', loaded: { m: 's' } })
    expect(await recordLoaded(root, last, 'b400', 'n', 's')).toEqual({ version: 'b400', loaded: { n: 's' } })
    expect(await readCurrentEngine(root, 'win32')).toEqual({ version: 'b400', loaded: { n: 's' } })
    expect(readdirSync(root).sort()).toEqual(['b400', 'current.json'])
  })

  it.each([
    ['another checksum', { fetch: serve(Buffer.from('AN ARCHIVE')) }, 'engine_failed', /checksum/],
    ['a larger file', { fetch: serve(Buffer.from('an archive and more')) }, 'network', /larger/],
    ['a missing asset', { fetch: serve(archive, 404) }, 'network', /404/],
    ['an entry outside the folder', { run: runner('b200', { list: 'a\n../../evil\n' }) }, 'engine_failed', /outside its own folder/],
    ['a build that does not run', { run: runner('b200', { versionCode: 1 }) }, 'engine_failed', /cannot find a library/],
    ['another version', { run: runner('b999') }, 'engine_failed', /another version/],
  ])('refuses %s and leaves the working engine', async (_name, more, code, message) => {
    await install('b100')
    await expect(install('b200', more)).rejects.toMatchObject({ code, message: expect.stringMatching(message) })
    expect(await readCurrentEngine(root, 'win32')).toEqual({ version: 'b100' })
    expect(readFileSync(join(root, 'b100', 'llama-server.exe'), 'utf-8')).toBe('b100')
    expect(readdirSync(root).sort()).toEqual(['b100', 'current.json'])
  })

  it('stops when aborted', async () => {
    const abort = new AbortController()
    abort.abort()
    await expect(install('b100', { signal: abort.signal, fetch: async (_url, init) => { init?.signal?.throwIfAborted(); return new Response() } })).rejects.toThrow(/abort/i)
    expect(readdirSync(root)).toEqual([])
  })

  it('clears the quarantine mark on macOS', async () => {
    const calls: string[] = []
    const run: RunCommand = async (file, args) => {
      calls.push(`${file} ${args[0]}`)
      if (args[0] !== '-xf') return runner('b100')(file, args)
      mkdirSync(join(args[3], 'llama-b100'))
      writeFileSync(join(args[3], 'llama-b100', 'llama-server'), '')
      return ok
    }
    expect(await install('b100', { platform: 'darwin', run })).toEqual({ version: 'b100' })
    expect(calls).toEqual(['/usr/bin/tar -tf', '/usr/bin/tar -xf', '/usr/bin/xattr -dr', expect.stringMatching(/llama-server --version$/)])
    expect(existsSync(join(root, 'b100', 'llama-server'))).toBe(true)
  })

  it('ignores a current.json it did not write', async () => {
    writeFileSync(join(root, 'current.json'), JSON.stringify({ version: '../../elsewhere' }))
    expect(await readCurrentEngine(root, 'win32')).toBeNull()
  })

  it.each([['a/b', true], ['./a', true], ['/a', false], ['a/../../b', false], ['..\\b', false], ['C:\\b', false], ['a..b', true]])('path %s stays inside: %s', (path, inside) => {
    expect(staysInside(path)).toBe(inside)
  })
})

describe('engine updates', () => {
  const digest = `sha256:${'1'.repeat(64)}`
  const release = (tag: string, more: object) => ({ tag_name: tag, assets: [{ name: `llama-${tag}-bin-macos-arm64.tar.gz`, size: 5, state: 'uploaded', digest, ...more }] })
  const check = (releases: unknown, status = 200) => findNewestEngine({ fetch: async () => Response.json(releases, { status }), platform: 'darwin', arch: 'arm64' })

  it('offers the newest release with a finished, checksummed file for this platform', async () => {
    expect(await check([
      { tag_name: 'b14003', assets: [] },
      release('b14002', { state: 'starter' }),
      release('b14001', { digest: null }),
      release('b13999', {}),
      release('b14000', {}),
      { ...release('b15000', {}), draft: true },
      release('nightly', {}),
    ])).toEqual({
      version: 'b14000', name: 'llama-b14000-bin-macos-arm64.tar.gz', sizeBytes: 5, sha256: '1'.repeat(64),
      url: 'https://github.com/ggml-org/llama.cpp/releases/download/b14000/llama-b14000-bin-macos-arm64.tar.gz',
    })
    expect(await check([])).toBeNull()
  })

  it('says when GitHub refuses', async () => {
    await expect(check({}, 403)).rejects.toMatchObject({ code: 'network', message: expect.stringMatching(/allows no more checks/) })
  })
})
