/** /mcp-access in the terminal app: the CLI's runner over the TUI's client. */
import { expect, it, vi } from 'vitest'
import { runtimeCommands } from '../../src/main/tui/views/runtime/commands'
import { readRuntimeState } from '../../src/main/tui/views/runtime/state'
import type { TuiState } from '../../src/main/tui/state/types'
import type { McpAccessRow } from '../../src/shared/types/mcp-access.types'

it('lists, shows before it allows, allows by revision, revokes and rejects', async () => {
  const row: McpAccessRow = {
    agentId: 'id-1', agentName: 'agent', filePath: '/a/agent.adf', serverName: 'tracker', state: 'off', hasVariables: true,
    details: [{ label: 'Server', value: 'tracker' }, { label: 'The agent sets', value: 'TRACKER_API_URL=https://a.example' }], revision: 'abc123',
  }
  let state: McpAccessRow['state'] = 'off'
  const tui = { viewState: {} } as TuiState
  const request = vi.fn(async (method: string, _path: string, opts: { body?: { allowed: boolean } }) => {
    if (method === 'PUT') { state = opts.body!.allowed ? 'allowed' : 'revoked'; return { server: { ...row, state } } }
    return { servers: [{ ...row, state }], unchecked: [] }
  })
  const actions = { setView: () => {}, setViewState: (view: string, value: unknown) => { tui.viewState = { ...tui.viewState, [view]: value } } }
  const command = runtimeCommands.commands!.find(c => c.name === 'mcp-access')!
  const print = vi.fn()
  const run = async (...args: string[]) => {
    await command.run({ args, actions, client: { request }, state: () => tui, print } as never)
    return readRuntimeState(tui).computeOutput ?? ''
  }
  expect(await run('my agent')).toContain('TRACKER_API_URL=https://a.example')
  expect(request).toHaveBeenLastCalledWith('GET', '/mcp-access', { body: undefined, query: { agent: 'my agent' } })
  expect(await run('allow', 'agent', 'tracker')).toMatch(/\/mcp-access allow abc123 --yes$/)
  expect(request.mock.calls.some(([method]) => method === 'PUT')).toBe(false)
  expect(await run('allow', 'abc123', '--yes')).toContain('Allowed: yes')
  expect(request).toHaveBeenLastCalledWith('PUT', '/mcp-access', { body: { agentId: 'id-1', filePath: '/a/agent.adf', serverName: 'tracker', allowed: true, revision: 'abc123' }, query: {} })
  expect(await run('revoke', 'agent', 'tracker')).toContain('Allowed: no')
  state = 'off'
  expect(await run('reject', 'agent', 'tracker')).toContain('you rejected or revoked it')
  expect(request).toHaveBeenLastCalledWith('PUT', '/mcp-access', { body: { agentId: 'id-1', filePath: '/a/agent.adf', serverName: 'tracker', allowed: false }, query: {} })
  expect(print.mock.calls.map(([text]) => text)).toEqual(['"tracker" is allowed for agent.', '"tracker" is off for agent.', '"tracker" is off for agent.'])
  expect(command.complete!('re', {} as never)).toEqual(['reject ', 'revoke '])
  expect(await run('help')).not.toContain('adf ')
  expect(await run('help')).toContain('/mcp-access reject AGENT SERVER')
  await expect(run('allow', 'agent', 'none')).rejects.toThrow(/List them with: \/mcp-access$/)
})
