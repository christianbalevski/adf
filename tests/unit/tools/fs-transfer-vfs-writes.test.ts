/** What fs_transfer writes into the agent's files: never through a link, never over a read-only file. */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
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
async function download(build: (staging: string) => void, opts: { protection?: Record<string, string>; input?: Record<string, unknown> } = {}) {
  const written: Record<string, string> = {}
  const copyToContainer = vi.fn(async () => {})
  const service = { copyFromContainer: async (_from: string, staging: string) => build(staging), copyToContainer } as unknown as PodmanService
  const workspace = {
    writeFileBuffer: (path: string, data: Buffer) => { written[path] = data.toString() },
    getMimeType: () => 'text/plain',
    getFileProtection: (path: string) => opts.protection?.[path] ?? 'none',
  }
  const result = await new FsTransferTool(service, caps as never)
    .execute({ from: 'shared', to: 'vfs', path: 'out', ...opts.input }, workspace as never)
  return { result, written, copyToContainer }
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
    const approved = await download(one, { protection: { out: 'read_only' }, input: { _protection_override: true } })
    expect(approved.result.isError).toBe(false)
    expect(approved.written).toEqual({ out: 'new' })
  })

  it('writes nothing of a folder that holds a read-only file, and offers no approval', async () => {
    const { result, written } = await download(tree({ 'a.txt': 'A', 'z/b.txt': 'B' }), { protection: { 'out/z/b.txt': 'read_only' } })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('"out/z/b.txt"')
    expect(result.protection).toBeUndefined()
    expect(written).toEqual({})
  })

  it('never writes the skills registry, also with an override', async () => {
    const { result, written } = await download((staging) => writeFileSync(staging, '{}'), { input: { save_as: SKILLS_REGISTRY_PATH, _authorized: true } })
    expect(result.isError).toBe(true)
    expect(written).toEqual({})
  })
})
