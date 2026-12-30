import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { hasStepLabel, ranOn, toolStepLabel, writtenTarget } from '../../src/shared/utils/tool-step-label'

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
  ['compute_exec', { command: 'npm test\nnpm run build' }, 'Running in compute: npm test'],
  ['compute_exec', { command: 'npm test', target: 'host' }, 'Running on host: npm test'],
  ['compute_exec', { command: 'npm test', target: 'isolated' }, 'Running in isolated container: npm test'],
  ['compute_exec', { command: 'npm test', target: 'build-box' }, 'Running on build-box: npm test'],
  ['adf_shell', { command: 'ls' }, 'Running in ADF shell: ls'],
  ['sys_code', { code: '1' }, 'Running code in sandbox'],
  ['sys_lambda', { source: 'lib/utils.ts:parse' }, 'Calling utils.ts:parse'],
  ['fs_transfer', { from: 'vfs', to: 'host', path: 'a/fox.md' }, 'Transferring from ADF to host: fox.md'],
  ['fs_write', { mode: 'append', path: 'fox.md' }, 'Appending to fox.md'],
  ['sys_set_state', { state: 'idle' }, 'Setting state to idle'],
  ['db_query', { sql: 'SELECT 1' }, 'Querying the db'],
  ['loop_manage', { action: 'create', config: { name: 'scout' } }, 'Creating loop scout'],
  ['loop_manage', { action: 'delete', name: 'scout' }, 'Deleting loop scout'],
  ['msg_update', { message_ids: 'm', status: 'archived' }, 'Archiving messages'],
  ['sys_fetch', { url: 'https://example.com/a?key=secret' }, 'Fetching example.com'],
  ['mcp_install', { url: 'https://example.com/mcp?key=secret' }, 'Installing example.com'],
  ['sys_fetch', { url: 'nonsense' }, 'Fetching a page'],
  ['msg_send', { recipient: 'agent-2', content: 'hi' }, 'Sending message to agent-2'],
  ['msg_send', { parent_id: 'm', content: 'hi' }, 'Sending message'],
  ['mcp_github_create_issue', { title: 'x' }, 'mcp_github_create_issue'],
  ['constructor', {}, 'constructor'],
])('%s %j reads "%s"', (tool, input, text) => {
  expect(toolStepLabel(tool, input)).toBe(text)
})

it('never says a command or code runs while the model still writes it', () => {
  expect(toolStepLabel('compute_exec', { command: 'npm test' }, 'writing')).toBe('Writing a compute command')
  expect(toolStepLabel('sys_code', undefined, 'writing')).toBe('Writing code')
  expect(toolStepLabel('msg_send', { recipient: 'agent-2' }, 'writing')).toBe('Writing a message')
})

it.each([
  ['fs_write', { path: 'a/fox.md' }, 'Wrote fox.md'],
  ['fs_write', { mode: 'edit', path: 'fox.md' }, 'Edited fox.md'],
  ['compute_exec', { command: 'npm test' }, 'Ran in compute: npm test'],
  ['sys_code', {}, 'Ran code in sandbox'],
  ['sys_set_state', { state: 'idle' }, 'Set state to idle'],
  ['fs_transfer', { from: 'shared', to: 'vfs', path: 'fox.md' }, 'Transferred from shared container to ADF: fox.md'],
  ['msg_send', { recipient: 'agent-2', content: 'hi' }, 'Sent message to agent-2'],
  ['msg_send', { parent_id: 'm', content: 'hi' }, 'Sent message'],
  ['mcp_github_create_issue', {}, 'mcp_github_create_issue'],
])('%s %j is done as "%s"', (tool, input, text) => {
  expect(toolStepLabel(tool, input, 'done')).toBe(text)
})

it('says what failed, never that it was done', () => {
  expect(toolStepLabel('fs_write', { path: 'fox.md' }, 'failed')).toBe('Failed to write fox.md')
  expect(toolStepLabel('fs_write', { mode: 'edit', path: 'fox.md' }, 'failed')).toBe('Failed to edit fox.md')
  expect(toolStepLabel('sys_code', {}, 'failed')).toBe('Failed to run code in sandbox')
  expect(toolStepLabel('mcp_github_create_issue', {}, 'failed')).toBe('mcp_github_create_issue failed')
})

it('has a past and a failed form for every built-in tool', () => {
  expect(tools.filter((tool) => toolStepLabel(tool, {}, 'done') === toolStepLabel(tool, {}))).toEqual([])
  expect(tools.filter((tool) => !/^Failed to [a-z]/.test(toolStepLabel(tool, {}, 'failed')) || /^Failed to \w+ing\b/.test(toolStepLabel(tool, {}, 'failed')))).toEqual([])
})

it('never says the same for two tools', () => {
  const x = { path: 'x', prefix: 'x', command: 'x', name: 'x', to_loop: 'x', recipient: 'x', url: 'https://x', key: 'x', source: 'x', id: 'x', state: 'x', package: 'x' }
  // What installs or removes a package and an MCP server is clear from its name.
  const others = tools.filter((tool) => !/^npm_/.test(tool))
  for (const input of [{}, x]) {
    for (const phase of ['writing', 'running', 'done', 'failed'] as const) {
      const texts = others.map((tool) => toolStepLabel(tool, input, phase))
      expect(texts.filter((text, i) => texts.indexOf(text) !== i)).toEqual([])
    }
  }
})

it('says where a command ran when the agent left it out', () => {
  const result = '{"target":"shared","exit_code":0,"stdout":"cut'
  expect(ranOn('compute_exec', { command: 'ls' }, result)).toBe('shared')
  expect(ranOn('compute_exec', { command: 'ls' }, 'compute_exec error: gone')).toBeUndefined()
  expect(ranOn('compute_exec', { command: 'ls', target: 'host' }, result)).toBeUndefined()
  expect(ranOn('sys_code', {}, result)).toBeUndefined()
})

it('stands any input a model can write', () => {
  for (const odd of ['constructor', '__proto__', 'valueOf', { toString: null }, null, 7, ['x']]) {
    const input = Object.fromEntries(['mode', 'status', 'action', 'target', 'from', 'to', 'path', 'name', 'command', 'config', 'key'].map((key) => [key, odd]))
    for (const tool of tools) {
      for (const phase of ['writing', 'running', 'done', 'failed'] as const) {
        const text = toolStepLabel(tool, input, phase)
        expect(typeof text).toBe('string')
        expect(text).not.toContain('native code')
      }
    }
  }
  expect(toolStepLabel('msg_update', { status: 'constructor' })).toBe('Updating messages')
})

it('writes the target as given', () => {
  expect(toolStepLabel('fs_write', { path: 'a/fox.md' }, 'done', 'a/fox.md')).toBe('Wrote a/fox.md')
  expect(toolStepLabel('db_query', { sql: 'SELECT 1' }, 'done', 'SELECT 1')).toBe('Queried the db')
})

it('cuts a long target', () => {
  expect(toolStepLabel('fs_read', { path: 'x'.repeat(200) }).length).toBeLessThan(60)
})

it('finds the target in an unfinished call, never inside its content', () => {
  expect(writtenTarget('fs_write', '{"mode":"write","path":"fo')).toBeNull()
  expect(writtenTarget('fs_write', '{"_reason":"a \\"b\\"","mode":"edit", "path": "fox.md"')).toEqual({ mode: 'edit', path: 'fox.md' })
  expect(writtenTarget('fs_write', '{"content":"{\\"path\\":\\"wrong.md\\"}","path":"right.md"')).toEqual({ path: 'right.md' })
  expect(writtenTarget('fs_transfer', '{"from":"vfs","to":"host","path":"fox.md"')).toEqual({ from: 'vfs', to: 'host', path: 'fox.md' })
  expect(writtenTarget('fs_write', '{"edits":[{"path":"wrong.md"}]')).toBeNull()
  expect(writtenTarget('msg_list', '{}')).toBeNull()
})
