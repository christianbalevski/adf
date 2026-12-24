/** What fs_transfer writes into the agent's files: never through a link, never over a read-only file. */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { FsTransferTool } from '../../../src/main/tools/built-in/fs-transfer.tool'
import { SKILLS_REGISTRY_PATH } from '../../../src/main/adf/skill-indexer'
import type { PodmanService } from '../../../src/main/services/podman.service'

const caps = { agentName: 'agent', hasIsolated: false, hasShared: true, hasHost: false, isolatedContainerName: null, agentId: 'agent-1' }

let outside: string
let fileLinks = true
beforeAll(() => {
  outside = mkdtempSync(join(tmpdir(), 'adf-outside-'))
  writeFileSync(join(outside, 'secret.txt'), 'SECRET')
  // Windows allows file links only with a privilege; folder junctions always work.
  try { symlinkSync(join(outside, 'secret.txt'), join(outside, 'probe')) } catch { fileLinks = false }
})
afterAll(() => rmSync(outside, { recursive: true, force: true }))

/** `podman cp` out of the container leaves whatever `build` makes at the staging path. */
async function download(build: (staging: string) => void, opts: { protection?: Record<string, string>; input?: Record<string, unknown>; approve?: boolean } = {}) {
  const written: Record<string, string> = {}
  const service = { copyFromContainer: async (_from: string, staging: string) => build(staging) } as unknown as PodmanService
  const workspace = {
    writeFileBuffer: (path: string, data: Buffer) => { written[path] = data.toString() },
    getMimeType: () => 'text/plain',
    getFileProtection: (path: string) => opts.protection?.[path] ?? 'none',
    insertLog: vi.fn(),
  }
  const tool = new FsTransferTool(service, caps as never)
  const input = { from: 'shared', to: 'vfs', path: 'out', ...opts.input }
  let result = await tool.execute(input, workspace as never)
  if (opts.approve) result = await tool.execute({ ...input, _protection_override: result.protection?.request ?? true }, workspace as never)
  return { result, written, log: workspace.insertLog }
}

const tree = (files: Record<string, string>) => (staging: string) => {
  for (const [path, data] of Object.entries(files)) {
    mkdirSync(join(staging, path, '..'), { recursive: true })
    writeFileSync(join(staging, path), data)
  }
}

describe('fs_transfer into the agent files', () => {
  it('skips links inside a folder and says which', async () => {
    const { result, written } = await download((staging) => {
      tree({ 'a.txt': 'A' })(staging)
      symlinkSync(outside, join(staging, 'folder-link'), 'junction')
      if (fileLinks) symlinkSync(join(outside, 'secret.txt'), join(staging, 'file-link'))
    })
    expect(result.isError).toBe(false)
    expect(written).toEqual({ 'out/a.txt': 'A' })
    const report = JSON.parse(result.content) as { skipped_links: string[]; skipped_count: number }
    expect(report.skipped_links).toContain('out/folder-link')
    expect(report.skipped_count).toBe(fileLinks ? 2 : 1)
  })

  it('refuses when the path itself is a link', async () => {
    const { result, written } = await download((staging) => symlinkSync(outside, staging, 'junction'))
    expect(result.isError).toBe(true)
    expect(result.content).toContain('it is a link')
    expect(written).toEqual({})
  })

  it('does not overwrite a read-only file, and offers the approval fs_write offers', async () => {
    const one = (staging: string) => writeFileSync(staging, 'new')
    const refused = await download(one, { protection: { out: 'read_only' } })
    expect(refused.result.isError).toBe(true)
    expect(refused.result.protection).toMatchObject({ kind: 'file_protection', target: 'out', level: 'read_only' })
    expect(refused.written).toEqual({})
    const approved = await download(one, { protection: { out: 'read_only' }, approve: true })
    expect(approved.result.isError).toBe(false)
    expect(approved.written).toEqual({ out: 'new' })
    expect(approved.log).toHaveBeenCalledWith('warn', 'protection', 'bypass', 'out', expect.stringContaining('human-approved'))
  })

  it('writes nothing of a folder that holds a read-only file, and offers no approval', async () => {
    const { result, written } = await download(tree({ 'a.txt': 'A', 'z/b.txt': 'B' }), { protection: { 'out/z/b.txt': 'read_only' } })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('"out/z/b.txt"')
    expect(result.protection).toBeUndefined()
    expect(written).toEqual({})
  })

  it('does not stretch the approval of one file to a folder', async () => {
    const { result, written } = await download(tree({ 'locked.txt': 'new' }), { protection: { 'out/locked.txt': 'read_only' }, approve: true })
    expect(result.isError).toBe(true)
    expect(written).toEqual({})
  })

  it('stops at a file that became read-only during the transfer', async () => {
    const protection: Record<string, string> = {}
    const build = tree({ 'a.txt': 'A', 'b.txt': 'B' })
    const service = { copyFromContainer: async (_from: string, staging: string) => build(staging) } as unknown as PodmanService
    const written: string[] = []
    const result = await new FsTransferTool(service, caps as never).execute({ from: 'shared', to: 'vfs', path: 'out' }, {
      writeFileBuffer: (path: string) => { written.push(path); protection['out/b.txt'] = 'read_only' },
      getMimeType: () => 'text/plain',
      getFileProtection: (path: string) => protection[path] ?? 'none',
    } as never)
    expect(result.isError).toBe(true)
    expect(result.content).toContain('1 of 2 files were written')
    expect(written).toEqual(['out/a.txt'])
  })

  it('writes to the plain path for a trailing slash and for the root', async () => {
    const one = (staging: string) => writeFileSync(staging, 'new')
    expect((await download(one, { protection: { out: 'read_only' }, input: { save_as: 'out/' } })).result.isError).toBe(true)
    expect((await download(tree({ 'a.txt': 'A' }), { input: { save_as: '.' } })).written).toEqual({ 'a.txt': 'A' })
    expect((await download(one, { input: { save_as: '.' } })).result.isError).toBe(true)
  })

  it('never writes the skills registry, also with an override', async () => {
    const { result, written } = await download((staging) => writeFileSync(staging, '{}'), { input: { save_as: SKILLS_REGISTRY_PATH, _authorized: true } })
    expect(result.isError).toBe(true)
    expect(written).toEqual({})
  })
})

describe('fs_transfer and the runtime computer', () => {
  let userData: string
  const hostCaps = { ...caps, hasHost: true }
  beforeAll(() => {
    userData = mkdtempSync(join(tmpdir(), 'adf-user-data-'))
    vi.stubEnv('ADF_USER_DATA_DIR', userData)
  })
  afterEach(() => rmSync(join(userData, 'workspaces'), { recursive: true, force: true }))
  afterAll(() => { vi.unstubAllEnvs(); rmSync(userData, { recursive: true, force: true }) })
  const hostRoot = () => join(userData, 'workspaces', 'agent-1')

  it.each(['x/../../../adf-escape-probe.txt', ...(process.platform === 'win32' ? ['x/..\\..\\..\\adf-escape-probe.txt'] : [])])('does not write outside the staging folder for a file named %s', async (name) => {
    let staging = ''
    const copyToContainer = vi.fn(async (source: string) => { staging = source })
    const files: Record<string, string> = { [name]: 'evil', 'x/ok.txt': 'ok' }
    const result = await new FsTransferTool({ copyToContainer } as unknown as PodmanService, caps as never).execute(
      { from: 'vfs', to: 'shared', path: 'x' },
      { readFileBuffer: (path: string) => files[path] ? Buffer.from(files[path]) : null, listFilePage: () => ({ files: Object.keys(files).map((path) => ({ path })) }) } as never,
    )
    expect(result.isError).toBe(true)
    expect(result.content).toContain('escapes')
    expect(staging).toBe('')
    // payload/../../x lands beside the staging folder, in the temp folder or its parent.
    expect(existsSync(join(tmpdir(), 'adf-escape-probe.txt'))).toBe(false)
    expect(existsSync(join(dirname(tmpdir()), 'adf-escape-probe.txt'))).toBe(false)
  })

  it('leaves links out of the host workspace', async () => {
    const service = { copyFromContainer: async (_from: string, staging: string) => { tree({ 'a.txt': 'A' })(staging); symlinkSync(outside, join(staging, 'k'), 'junction') } } as unknown as PodmanService
    const result = await new FsTransferTool(service, hostCaps as never).execute({ from: 'shared', to: 'host', path: 'out' }, {} as never)
    expect(result.isError).toBe(false)
    expect(readFileSync(join(hostRoot(), 'out', 'a.txt'), 'utf8')).toBe('A')
    expect(() => lstatSync(join(hostRoot(), 'out', 'k'))).toThrow()
    expect((JSON.parse(result.content) as { skipped_links: string[] }).skipped_links).toEqual(['out/k'])
  })

  it('does not follow a link in the host workspace, in either direction', async () => {
    mkdirSync(hostRoot(), { recursive: true })
    symlinkSync(outside, join(hostRoot(), 'k'), 'junction')
    const service = { copyFromContainer: async (_from: string, staging: string) => writeFileSync(staging, 'evil') } as unknown as PodmanService
    const tool = new FsTransferTool(service, hostCaps as never)
    const into = await tool.execute({ from: 'shared', to: 'host', path: 'f', save_as: 'k/f' }, {} as never)
    expect(into.content).toContain('through a link')
    expect(existsSync(join(outside, 'f'))).toBe(false)
    const out = await tool.execute({ from: 'host', to: 'shared', path: 'k/secret.txt' }, {} as never)
    expect(out.content).toContain('through a link')
  })
})
