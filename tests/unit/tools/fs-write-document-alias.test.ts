import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { FsWriteTool } from '../../../src/main/tools/built-in/fs-write.tool'
import { FsDeleteTool } from '../../../src/main/tools/built-in/fs-delete.tool'

describe('fs_write through the document alias', () => {
  const tool = new FsWriteTool()
  let dir: string
  let ws: AdfWorkspace
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'adf-alias-'))
    ws = AdfWorkspace.create(join(dir, 'agent-1.adf'), { name: 'agent-1' })
    ws.writeDocument('original')
  })
  afterEach(() => { ws.close(); rmSync(dir, { recursive: true, force: true }) })

  const WRITES = [
    { mode: 'write', content: 'new' },
    { mode: 'append', content: 'new' },
    { mode: 'edit', old_text: 'original', new_text: 'new' },
  ]

  it.each(WRITES)('$mode honours the stored file\'s protection', async (input) => {
    ws.getDatabase().setFileProtection('README.md', 'read_only')
    const denied = await tool.execute({ ...input, path: 'document.md' }, ws)
    expect(denied).toMatchObject({ isError: true, protection: { kind: 'file_protection', target: 'README.md', level: 'read_only' } })
    expect(ws.readDocument()).toBe('original')

    const approved = await tool.execute({ ...input, path: 'document.md', _protection_override: true }, ws)
    expect(approved.isError).toBe(false)
    expect(ws.readDocument()).toContain('new')
  })

  it.each(WRITES)('$mode still works on an unprotected document', async (input) => {
    expect((await tool.execute({ ...input, path: 'document.md' }, ws)).isError).toBe(false)
    expect(ws.readDocument()).toContain('new')
  })

  it('fs_delete does not follow the alias', async () => {
    expect((await new FsDeleteTool().execute({ path: 'document.md' }, ws)).isError).toBe(true)
    expect(ws.readDocument()).toBe('original')
  })
})
