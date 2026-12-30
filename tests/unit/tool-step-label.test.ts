import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { hasStepLabel, toolStepLabel, writtenTarget } from '../../src/shared/utils/tool-step-label'

const tools = Object.keys(JSON.parse(readFileSync('tests/unit/__snapshots__/adf-tools.contract.json', 'utf8')) as object)

it('has words for every built-in tool', () => {
  expect(tools.length).toBeGreaterThan(40)
  expect(tools.filter((tool) => !hasStepLabel(tool))).toEqual([])
})

it.each([
  ['fs_write', { mode: 'write', path: 'docs/fox.md' }, 'Writing fox.md'],
  ['fs_write', { mode: 'edit', path: 'fox.md' }, 'Editing fox.md'],
  ['fs_write', undefined, 'Writing a file'],
  ['fs_read', { path: 'a/b/' }, 'Reading b'],
  ['compute_exec', { command: 'npm test\nnpm run build' }, 'Running npm test'],
  ['sys_fetch', { url: 'https://example.com/a?key=secret' }, 'Fetching example.com'],
  ['mcp_install', { url: 'https://example.com/mcp?key=secret' }, 'Installing example.com'],
  ['sys_fetch', { url: 'nonsense' }, 'Fetching a page'],
  ['msg_send', { recipient: 'agent-2', content: 'hi' }, 'Messaging agent-2'],
  ['mcp_github_create_issue', { title: 'x' }, 'mcp_github_create_issue'],
  ['constructor', {}, 'constructor'],
])('%s %j reads "%s"', (tool, input, text) => {
  expect(toolStepLabel(tool, input)).toBe(text)
})

it('never says a command or code runs while the model still writes it', () => {
  expect(toolStepLabel('compute_exec', { command: 'npm test' }, 'writing')).toBe('Writing a command')
  expect(toolStepLabel('sys_code', undefined, 'writing')).toBe('Writing code')
})

it.each([
  ['fs_write', { path: 'a/fox.md' }, 'Wrote fox.md'],
  ['fs_write', { mode: 'edit', path: 'fox.md' }, 'Edited fox.md'],
  ['compute_exec', { command: 'npm test' }, 'Ran npm test'],
  ['sys_code', {}, 'Ran code'],
  ['mcp_github_create_issue', {}, 'mcp_github_create_issue'],
])('%s %j is done as "%s"', (tool, input, text) => {
  expect(toolStepLabel(tool, input, 'done')).toBe(text)
})

it('says what failed, never that it was done', () => {
  expect(toolStepLabel('fs_write', { path: 'fox.md' }, 'failed')).toBe('Failed to write fox.md')
  expect(toolStepLabel('fs_write', { mode: 'edit', path: 'fox.md' }, 'failed')).toBe('Failed to edit fox.md')
  expect(toolStepLabel('sys_code', {}, 'failed')).toBe('Failed to run code')
  expect(toolStepLabel('mcp_github_create_issue', {}, 'failed')).toBe('mcp_github_create_issue failed')
})

it('has a past and a failed form for every built-in tool', () => {
  expect(tools.filter((tool) => toolStepLabel(tool, {}, 'done') === toolStepLabel(tool, {}))).toEqual([])
  expect(tools.filter((tool) => !/^Failed to [a-z]/.test(toolStepLabel(tool, {}, 'failed')) || /^Failed to \w+ing\b/.test(toolStepLabel(tool, {}, 'failed')))).toEqual([])
})

it('writes the target as given', () => {
  expect(toolStepLabel('fs_write', { path: 'a/fox.md' }, 'done', 'a/fox.md')).toBe('Wrote a/fox.md')
  expect(toolStepLabel('db_query', { sql: 'SELECT 1' }, 'done', 'SELECT 1')).toBe('Read the database')
})

it('cuts a long target', () => {
  expect(toolStepLabel('fs_read', { path: 'x'.repeat(200) }).length).toBeLessThan(60)
})

it('finds the target in an unfinished call, never inside its content', () => {
  expect(writtenTarget('fs_write', '{"mode":"write","path":"fo')).toBeNull()
  expect(writtenTarget('fs_write', '{"_reason":"a \\"b\\"","mode":"edit", "path": "fox.md"')).toEqual({ mode: 'edit', path: 'fox.md' })
  expect(writtenTarget('fs_write', '{"content":"{\\"path\\":\\"wrong.md\\"}","path":"right.md"')).toEqual({ path: 'right.md' })
  expect(writtenTarget('fs_write', '{"edits":[{"path":"wrong.md"}]')).toBeNull()
  expect(writtenTarget('msg_list', '{}')).toBeNull()
})
