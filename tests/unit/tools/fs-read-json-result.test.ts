import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { join } from 'path'
import { tmpdir } from 'os'
import { unlinkSync, existsSync } from 'fs'

const events: Array<{ event_type: string; payload: Record<string, unknown> }> = []
vi.mock('../../../src/main/runtime/emit-umbilical', () => ({
  emitUmbilicalEvent: (event: { event_type: string; payload: Record<string, unknown> }) => { events.push(event) },
}))

import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { ToolRegistry } from '../../../src/main/tools/tool-registry'
import { FsReadTool } from '../../../src/main/tools/built-in/fs-read.tool'
import { jsonResultValue } from '../../../src/main/tools/json-result'
import { shellReadFile, shellReadFileRow } from '../../../src/main/tools/shell/commands/fs-read-helper'

/**
 * fs_read returns its row as a jsonResult: the shell takes the row without a
 * JSON round trip, everything else reads the same JSON as before, and the
 * tool.completed event carries the same truncated content.
 */

const testFile = join(tmpdir(), `adf-fs-read-json-${Date.now()}.adf`)
const ws = AdfWorkspace.create(testFile, { name: 'agent-1' })
const registry = new ToolRegistry()
registry.register(new FsReadTool())

afterAll(() => {
  try { ws.close() } catch { /* ignore */ }
  for (const suffix of ['', '-shm', '-wal']) {
    if (existsSync(testFile + suffix)) try { unlinkSync(testFile + suffix) } catch { /* ignore */ }
  }
})

beforeEach(() => { events.length = 0 })

/** The tool.completed content before jsonResult: the full JSON, cut. */
function truncatedJson(content: string): string {
  if (Buffer.byteLength(content, 'utf-8') <= 16_384) return content
  return `${content.slice(0, 16_384)}\n[truncated]`
}

function completedContent(): unknown {
  const done = events.find((e) => e.event_type === 'tool.completed')
  return (done?.payload.result as { content: string }).content
}

describe('fs_read line ranges', () => {
  const texts = ['', 'one', 'a\nb\nc', 'a\nb\nc\n', '\n\n\n', 'é\n😀x\ny', 'line\r\nnext\r\n']
  const ranges: Array<[number | undefined, number | undefined]> = [
    [1, 1], [2, undefined], [undefined, 2], [2, 3], [3, 1], [4, 9], [1, 100], [7, undefined],
  ]

  it('matches split/slice/join for every range', async () => {
    for (const [i, text] of texts.entries()) {
      ws.writeFile(`r${i}.txt`, text)
      for (const [start_line, end_line] of ranges) {
        const lines = text.split('\n')
        const expected = lines.slice((start_line ?? 1) - 1, Math.min(end_line ?? lines.length, lines.length)).join('\n')
        const input = { path: `r${i}.txt`, ...(start_line ? { start_line } : {}), ...(end_line ? { end_line } : {}) }
        const result = await registry.executeTool('fs_read', input, ws)
        expect(JSON.parse(result.content).content, JSON.stringify({ text, start_line, end_line })).toBe(expected)
      }
    }
  })

  it('applies to README.md', async () => {
    ws.writeDocument('# t\nsecond\nthird')
    const result = await registry.executeTool('fs_read', { path: 'README.md', start_line: 2, end_line: 2 }, ws)
    expect(JSON.parse(result.content)).toMatchObject({ path: 'README.md', content: 'second', mime_type: 'text/markdown' })
  })
})

describe('fs_read jsonResult', () => {
  it('serializes the row it carries, and the shell reads that row', async () => {
    ws.writeFile('notes/a.md', 'hello')
    const result = await registry.executeTool('fs_read', { path: 'notes/a.md' }, ws)
    const row = jsonResultValue(result) as Record<string, unknown>
    expect(row).toMatchObject({ path: 'notes/a.md', content: 'hello', mime_type: 'text/markdown', size: 5 })
    expect(JSON.parse(result.content)).toEqual(row)
    expect(JSON.parse(JSON.stringify(result))).toEqual({ content: JSON.stringify(row), isError: false })

    expect(await shellReadFile(registry, ws, 'notes/a.md')).toEqual(['hello', null])
    const [shellRow] = await shellReadFileRow(registry, ws, 'notes/a.md')
    expect(shellRow).toEqual({ content: 'hello', mime_type: 'text/markdown', size: 5, path: 'notes/a.md' })
  })

  it('drops the value once its content is replaced', async () => {
    ws.writeFile('notes/b.md', 'x')
    const result = await registry.executeTool('fs_read', { path: 'notes/b.md' }, ws)
    result.content = 'replaced'
    expect(result.content).toBe('replaced')
    expect(jsonResultValue(result)).toBeUndefined()
  })

  it('gives tool.completed the same content as the full JSON, cut', async () => {
    // Multi-byte text, and a surrogate pair split at the cut, near 16 KB.
    const cases = ['small', 'é'.repeat(9_000), `${'a'.repeat(16_383)}😀tail`, 'x'.repeat(40_000)]
    for (const [i, text] of cases.entries()) {
      ws.writeFile(`e${i}.txt`, text)
      events.length = 0
      const result = await registry.executeTool('fs_read', { path: `e${i}.txt` }, ws)
      expect(completedContent()).toBe(truncatedJson(result.content))
    }
  })

  it('emits file.read with the stored size', async () => {
    ws.writeFile('notes/c.md', 'ééé')
    await registry.executeTool('fs_read', { path: 'notes/c.md', end_line: 1 }, ws)
    expect(events.find((e) => e.event_type === 'file.read')?.payload).toEqual({ path: 'notes/c.md', bytes: 6 })
  })
})
