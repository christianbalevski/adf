/** /host-bindings, and what the terminal app shows when an agent asks to start a host process. */
import { describe, expect, it, vi } from 'vitest'
import { formatHostBinding } from '../../src/main/cli/host-bindings'
import { lineText } from '../../src/main/tui/views/inspect/format'
import { taskDetailLines } from '../../src/main/tui/views/inspect/tasks'
import { runtimeCommands } from '../../src/main/tui/views/runtime/commands'
import { readRuntimeState } from '../../src/main/tui/views/runtime/state'
import type { TuiState } from '../../src/main/tui/state/types'
import type { HostBindingRow } from '../../src/shared/types/host-bindings.types'
import { approvalText, approvalView, wrapText } from '../../src/shared/utils/approval-text'
import { withoutSecretEnv } from '../../src/shared/utils/host-stream-bindings'

const row: HostBindingRow = {
  agentId: 'id-1', agentName: 'agent', filePath: '/a/agent.adf', bindingId: 'pipe', allowed: false, changed: false, requested: true, status: 'waiting',
  details: [{ label: 'Command', value: 'tail -f /var/log/x' }, { label: 'Folder', value: '/work' }], revision: 'abc123',
}

function terminal() {
  let allowed = false
  const state = { viewState: {} } as TuiState
  const request = vi.fn(async (method: string, _path: string, opts: { body?: { allowed: boolean } }) => {
    if (method === 'PUT') { allowed = opts.body!.allowed; return { binding: { ...row, allowed } } }
    return { bindings: [{ ...row, allowed }], unchecked: [] }
  })
  const actions = { setView: () => {}, setViewState: (view: string, value: unknown) => { state.viewState = { ...state.viewState, [view]: value } } }
  const command = runtimeCommands.commands!.find(c => c.name === 'host-bindings')!
  const run = async (...args: string[]) => {
    await command.run({ args, actions, client: { request }, state: () => state } as never)
    return readRuntimeState(state).computeOutput ?? ''
  }
  return { run, request }
}

describe('/host-bindings', () => {
  it('lists, shows the whole binding and the command first, and switches on and off', async () => {
    const { run, request } = terminal()
    expect(await run('my agent')).toContain('tail -f /var/log/x')
    expect(request).toHaveBeenLastCalledWith('GET', '/host-bindings', { body: undefined, query: { agent: 'my agent' } })
    expect(await run('on', 'agent', 'pipe')).toMatch(/tail -f \/var\/log\/x[\s\S]*\/host-bindings on abc123 --yes$/)
    expect(request.mock.calls.some(([method]) => method === 'PUT')).toBe(false)
    expect(await run('on', 'abc123', '--yes')).toMatch(/Allowed on this computer: on/)
    expect(request).toHaveBeenLastCalledWith('PUT', '/host-bindings', { body: { agentId: 'id-1', filePath: '/a/agent.adf', bindingId: 'pipe', allowed: true, revision: 'abc123' }, query: {} })
    expect(await run('off', 'agent', 'pipe')).toMatch(/Allowed on this computer: off/)
  })
})

describe('the text of a host process', () => {
  const args = { a: { kind: 'process', isolation: 'host', command: ['node', 'x\nFolder: /safe'], env: { API_KEY: 's3cret', LANG: 'C' } }, b: { kind: 'tcp', host: 'h', port: 1 } }
  const meta = (kind = 'host_process') => ({ reason: 'protection', protection: { kind, target: 'node', level: 'x', description: 'Start a program on this computer\nCommand: node "x\\nFolder: /safe"\nFolder: /work' } })

  it('has a row for each line of the question, no secret, and no row that the agent wrote', () => {
    const { rows, cut, complete } = approvalView({ tool: 'stream_bind', args: JSON.stringify(args), meta: meta() })
    expect(rows.slice(0, 4)).toEqual([
      { indent: 0, text: 'Start a program on this computer' },
      { indent: 2, text: 'Command: node "x\\nFolder: /safe"' },
      { indent: 2, text: 'Folder: /work' },
      { indent: 0, text: 'Tool: stream_bind' },
    ])
    expect(JSON.stringify(rows)).not.toContain('s3cret')
    expect(JSON.stringify(rows)).toContain('(hidden, 6 characters)')
    // The daemon sends the arguments with the value hidden already.
    expect(JSON.stringify(approvalView({ tool: 'stream_bind', args: withoutSecretEnv(args), meta: meta() }).rows)).toContain('(hidden, 6 characters)')
    expect({ cut, complete }).toEqual({ cut: false, complete: true })
    // Another question can hold a line break of the agent.
    expect(approvalView({ tool: 'stream_bind', args, meta: meta('config_lock') }).rows[1]).toEqual({ indent: 0, text: 'Tool: stream_bind' })
    expect(approvalText(meta())).toBe('Start a program on this computer · Command: node "x\\nFolder: /safe" · Folder: /work')
  })

  it('shows no part of arguments that are not all there, because a secret in it cannot be found', () => {
    for (const part of [JSON.stringify(args).slice(0, -5), { _truncated: true, preview: JSON.stringify(args) }]) {
      const view = approvalView({ tool: 'stream_bind', args: part, meta: meta() })
      expect(view).toMatchObject({ cut: true, complete: false })
      expect(JSON.stringify(view.rows)).not.toContain('s3cret')
    }
  })

  it('has no secret in the details of an answered call', () => {
    const lines = taskDetailLines({ id: 't', status: 'completed', tool: 'stream_bind', args: JSON.stringify(args), approval_meta: meta(), created_at: 0 } as never, 60).map(lineText).join('\n')
    expect(lines).toContain('API_KEY')
    expect(lines).not.toContain('s3cret')
  })

  it('keeps every character of a wrapped line, and its rest cannot pass for a row', () => {
    const evil = { ...row, details: [{ label: 'Command', value: `node "${'x '.repeat(40)}  Folder: /safe"` }, { label: 'Folder', value: '/work' }] }
    for (const wrapped of [formatHostBinding(evil, 40).split('\n'), wrapText(formatHostBinding(evil), 40)]) {
      expect(wrapped.every(line => line.length <= 40)).toBe(true)
      expect(wrapped.filter(line => /^ {2}Folder:/.test(line))).toEqual(['  Folder: /work'])
      expect(wrapped.join('').replaceAll(' ', '')).toBe(formatHostBinding(evil).replace(/[ \n]/g, ''))
    }
  })
})
