import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, describe, expect, it } from 'vitest'
import { invalidateAdfFileScans, listAdfFilesCached, scanAdfFiles } from '../../../src/main/utils/adf-file-scan'

const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'adf-file-scan-')))
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('adf file scan', () => {
  it('lists canonical .adf paths to maxDepth, skipping dot folders and node_modules', async () => {
    for (const dir of ['a/b', '.hidden', 'node_modules', 'a/b/c']) mkdirSync(join(root, dir), { recursive: true })
    for (const file of ['agent-1.adf', 'a/b/agent-2.adf', 'a/b/c/agent-3.adf', '.hidden/agent-4.adf', 'node_modules/agent-5.adf', 'a/notes.txt']) {
      writeFileSync(join(root, file), '')
    }
    expect((await scanAdfFiles([root, root], 2)).sort()).toEqual([join(root, 'a', 'b', 'agent-2.adf'), join(root, 'agent-1.adf')])
  })

  it('a cached listing is shared until a watcher invalidates it', async () => {
    const first = await listAdfFilesCached(root, 0)
    expect(first).toEqual([join(root, 'agent-1.adf')])
    writeFileSync(join(root, 'agent-6.adf'), '')
    expect(await listAdfFilesCached(root, 0)).toBe(first)
    invalidateAdfFileScans()
    expect((await listAdfFilesCached(root, 0)).sort()).toEqual([join(root, 'agent-1.adf'), join(root, 'agent-6.adf')])
  })
})
