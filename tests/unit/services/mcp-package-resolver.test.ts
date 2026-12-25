import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const npm = vi.hoisted(() => ({ run: (() => {}) as (cwd: string, spec: string) => void }))
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execFile: (_bin: string, args: string[], opts: { cwd: string }, cb: (e: Error | null, out?: unknown) => void) => {
    try { npm.run(opts.cwd, args[args.length - 1]); cb(null, { stdout: '', stderr: '' }) } catch (e) { cb(e as Error) }
  },
}))

import { PackageResolver } from '../../../src/main/services/mcp-package-resolver'

describe('PackageResolver directories', () => {
  let dataDir: string
  let previousDataDir: string | undefined
  const base = () => join(dataDir, 'mcp-servers')

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'adf-pkg-'))
    previousDataDir = process.env.ADF_USER_DATA_DIR
    process.env.ADF_USER_DATA_DIR = dataDir
    mkdirSync(base())
    writeFileSync(join(dataDir, 'keep.txt'), 'x')
    writeFileSync(join(base(), 'keep.txt'), 'x')
  })

  afterEach(() => {
    if (previousDataDir === undefined) delete process.env.ADF_USER_DATA_DIR
    else process.env.ADF_USER_DATA_DIR = previousDataDir
    rmSync(dataDir, { recursive: true, force: true })
  })

  const writeManifest = (installPath: string) =>
    writeFileSync(join(base(), 'mcp-servers-manifest.json'), JSON.stringify({
      packages: { x: { package: 'x', version: '1.0.0', command: 'x', installPath, installedAt: 1 } },
    }))

  it('a failed install of a dot name removes nothing', async () => {
    npm.run = () => { throw new Error('npm failed') }
    for (const name of ['.', '..', '@scope/..']) {
      await expect(new PackageResolver().install(name), name).rejects.toThrow('Invalid npm package name')
    }
    expect(existsSync(join(dataDir, 'keep.txt'))).toBe(true)
    expect(existsSync(join(base(), 'keep.txt'))).toBe(true)
  })

  it('installs into its own folder, and a failed install removes only that folder', async () => {
    npm.run = (cwd, spec) => {
      const dir = join(cwd, 'node_modules', spec)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '1.0.0', bin: 'cli.js' }))
    }
    const installed = await new PackageResolver().install('@scope/pkg')
    expect(installed.installPath).toBe(join(base(), '_scope_pkg'))
    expect(installed.command).toBe(join(base(), '_scope_pkg', 'node_modules', '@scope', 'pkg', 'cli.js'))

    npm.run = () => { throw new Error('npm failed') }
    await expect(new PackageResolver().install('other')).rejects.toThrow('Failed to install other')
    expect(existsSync(join(base(), 'other'))).toBe(false)
    expect(existsSync(installed.installPath)).toBe(true)

    await new PackageResolver().uninstall('@scope/pkg')
    expect(existsSync(installed.installPath)).toBe(false)
    expect(existsSync(join(base(), 'keep.txt'))).toBe(true)
  })

  it('refuses an entry point in a sibling folder that shares the install folder\'s prefix', async () => {
    npm.run = (cwd, spec) => {
      const dir = join(cwd, 'node_modules', spec)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '1.0.0', bin: '../../../pkg-other/cli.js' }))
    }
    await expect(new PackageResolver().install('pkg')).rejects.toThrow('escapes install directory')
  })

  it('uninstall removes neither the base folder nor anything beside it', async () => {
    const sibling = join(dataDir, 'mcp-servers-other')
    mkdirSync(sibling)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    for (const target of [base(), dataDir, sibling, join(base(), '..', 'mcp-servers-other')]) {
      writeManifest(target)
      await new PackageResolver().uninstall('x')
      expect(existsSync(target), target).toBe(true)
      expect(JSON.parse(readFileSync(join(base(), 'mcp-servers-manifest.json'), 'utf-8')).packages.x).toBeUndefined()
    }
    expect(existsSync(join(base(), 'keep.txt'))).toBe(true)
  })
})
