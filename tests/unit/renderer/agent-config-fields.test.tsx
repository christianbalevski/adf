/**
 * A field of the agent's Config belongs to one agent file and one entry in
 * it. The real form, mounted, with the open agent switched the way openFile
 * does it: file and config in the same render.
 */
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentConfig } from '../../../src/renderer/components/agent/AgentConfig'
import { useAgentStore } from '../../../src/renderer/stores/agent.store'
import { useDocumentStore } from '../../../src/renderer/stores/document.store'
import { beginAgentSwitch, endAgentSwitch } from '../../../src/renderer/stores/editor-tabs.store'
import { DEFAULT_AGENT_CONFIG } from '../../../src/shared/constants/adf-defaults'
import type { AgentConfig as Config } from '../../../src/shared/types/adf-v02.types'
import { useFailureNoticesStore } from '../../../src/renderer/stores/failure-notices.store'
import { agentFileMoved } from '../../../src/renderer/utils/agent-file-moved'
import { mount, type HostNode, type Mounted } from './support/host-render'
import { stubPanelWindow } from './support/panel-window'

// Vitest compiles JSX with the classic runtime (the renderer build uses the automatic one).
;(globalThis as { React?: typeof React }).React = React

const binding = (id: string, port: number) => ({ id, a: { kind: 'ws', connection_id: id }, b: { kind: 'tcp', host: '127.0.0.1', port } })
function config(id: string, patch: Partial<Record<keyof Config, unknown>> = {}): Config {
  const base = JSON.parse(JSON.stringify(DEFAULT_AGENT_CONFIG)) as Config
  return { ...base, id, name: id, handle: id, metadata: { created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' }, ...patch } as Config
}

/** What was written, with the file that was open then. */
let writes: Array<{ file: string | null; config: Config }>
/** What a write answers. */
let answer: (sent: Config) => Promise<unknown>
let calls: string[]
let form: Mounted

beforeEach(() => {
  writes = []
  answer = async () => ({ success: true })
  calls = []
  useFailureNoticesStore.setState({ notices: [] })
  stubPanelWindow({
    setAgentConfig: async (next: Config) => {
      calls.push('write')
      writes.push({ file: useDocumentStore.getState().filePath, config: next })
      return answer(next)
    },
    renameFile: async (_path: string, name: string) => { calls.push('rename'); return { success: true, filePath: `/agents/${name}.adf` } },
  })
})
afterEach(() => {
  form?.unmount()
  useAgentStore.getState().reset()
  useDocumentStore.getState().reset()
  vi.unstubAllGlobals()
})

const settle = () => new Promise((r) => setTimeout(r, 20))
/** As openFile: the outgoing agent's pending edit, then the new file and its config in one stretch. */
async function open(file: string, next: Config) {
  beginAgentSwitch()
  useAgentStore.getState().reset()
  useDocumentStore.getState().setFilePath(file, 'local')
  useAgentStore.getState().setConfig(next)
  endAgentSwitch()
  await settle()
}
const fields = (match: (n: HostNode) => boolean) => form.find((n) => (n.type === 'input' || n.type === 'textarea') && match(n))
const side = (name: 'a' | 'b', index = 0) => fields((n) => n.props['aria-label'] === name)[index]
const allowlist = () => fields((n) => String(n.props.placeholder).startsWith('127.0.0.1:9000'))[0]
const tools = () => fields((n) => String(n.props.placeholder).startsWith('tool globs'))[0]
const number = () => fields((n) => n.type === 'input' && n.props.type === 'number' && n.props.placeholder === '0')[0]
/** What the field shows: an uncontrolled one keeps its first value, as in a browser. */
const shown = (n: HostNode) => String(n.props.value ?? (n as { typed?: unknown }).typed ?? n.initial?.defaultValue)
const call = (n: HostNode, handler: string, value = shown(n)) => { (n.props[handler] as ((e: unknown) => void) | undefined)?.({ target: { value } }) }
async function type(n: HostNode, value: string) {
  call(n, 'onFocus')
  await settle()
  call(n, 'onChange', value)
  ;(n as { typed?: unknown }).typed = value
  await settle()
}
async function leave(n: HostNode) {
  call(n, 'onBlur')
  await settle()
}
/** The debounced write. */
const written = () => new Promise((r) => setTimeout(r, 500))

const notices = () => useFailureNoticesStore.getState().notices.map((n) => n.text)
const press = async (label: string) => {
  ;(form.find((n) => n.type === 'button' && n.children.some((c) => c.text === label))[0].props.onClick as () => void)()
  await settle()
}

const A = '/agents/agent-1.adf'
const B = '/agents/agent-2.adf'
const agent = (id: string, port: number) => config(id, {
  stream_bindings: [binding(`${id}-pipe`, port)],
  stream_bind: { allow_tcp_bind: true, tcp_allowlist: [{ host: `${id}.example`, port }] },
  triggers: { on_tool_call: { enabled: true, targets: [{ scope: 'agent', filter: { tools: [`${id}_*`] } }] } },
})

/** Open a section that starts closed. */
async function showSection(title: string) {
  const header = form.find((n) => n.type === 'button' && n.props['aria-expanded'] !== undefined && n.children.some((c) => c.text === title))[0]
  if (header.props['aria-expanded']) return
  ;(header.props.onClick as () => void)()
  await settle()
}

async function start(next = agent('agent-1', 1111)) {
  useDocumentStore.getState().setFilePath(A, 'local')
  useAgentStore.getState().setConfig(next)
  form = mount(<AgentConfig />)
  await settle()
  for (const title of ['Stream Bindings', 'Triggers']) await showSection(title)
  expect(form.errors).toEqual([])
}

describe('a middleware reference', () => {
  const lambda = (text = 'lib/middleware.ts:onInbox') => fields((n) => n.props.placeholder === text)
  const add = async (index: number) => {
    const buttons = form.find((n) => n.type === 'button' && n.children.some((c) => c.text === '+ Add') && !!n.props.className)
    ;(buttons[index].props.onClick as () => void)()
    await settle()
  }
  const inbox = (c: Config) => c.security?.middleware?.inbox
  /** The "+ Add" of the inbox list: the one after which its field appears. */
  async function addInbox() {
    const count = form.find((n) => n.type === 'button' && n.children.some((c) => c.text === '+ Add') && !!n.props.className).length
    for (let i = 0; i < count && lambda().length === 0; i++) await add(i)
    expect(lambda()).toHaveLength(1)
  }

  it('is saved when it is complete, not while it is typed', async () => {
    await start()
    await showSection('Security')
    await addInbox()
    writes = []
    await type(lambda()[0], 'lib/mi')
    await leave(lambda()[0])
    await written()
    expect(writes.filter((w) => inbox(w.config))).toEqual([])
    expect(form.find((n) => n.props.role === 'alert')).toHaveLength(1)

    await type(lambda()[0], 'lib/mw.ts:check')
    await leave(lambda()[0])
    await written()
    expect(inbox(writes.at(-1)!.config)).toEqual([{ lambda: 'lib/mw.ts:check' }])
    expect(lambda().map(shown)).toEqual(['lib/mw.ts:check'])
    expect(form.find((n) => n.props.role === 'alert')).toHaveLength(0)
    expect(notices()).toEqual([])
  })

  it('can be removed, saved or not, without a notice', async () => {
    await start({ ...agent('agent-1', 1111), security: { middleware: { inbox: [{ lambda: 'lib/a.ts:one' }, { lambda: 'lib/b.ts:two' }] } } } as Config)
    await showSection('Security')
    const remove = async (index: number) => {
      ;(form.find((n) => n.props['aria-label'] === 'Remove middleware')[index].props.onClick as () => void)()
      await settle()
    }
    await type(lambda()[0], 'lib/a.ts:')
    await leave(lambda()[0])
    await remove(0)
    await written()
    expect(inbox(writes.at(-1)!.config)).toEqual([{ lambda: 'lib/b.ts:two' }])
    expect(lambda().map(shown)).toEqual(['lib/b.ts:two'])
    await remove(0)
    await written()
    expect(inbox(writes.at(-1)!.config)).toBeUndefined()
    expect(notices()).toEqual([])
  })
})

describe('another agent is opened while Config is open', () => {
  it('every field shows its own agent, and leaving one without an edit writes nothing', async () => {
    await start()
    await open(B, agent('agent-2', 2222))
    expect(shown(side('a'))).toContain('agent-2-pipe')
    expect(shown(side('b'))).toContain('2222')
    expect(shown(allowlist())).toBe('agent-2.example:2222')
    expect(shown(tools())).toBe('agent-2_*')
    for (const field of [side('a'), side('b'), allowlist(), tools()]) await leave(field)
    await written()
    expect(writes.map((w) => w.config)).toHaveLength(0)
    expect(JSON.stringify(useAgentStore.getState().config)).not.toContain('agent-1')
  })

  it('text that was not saved yet goes to the agent it was typed for, or nowhere', async () => {
    await start()
    await type(allowlist(), 'typed.example:1')
    // Switched from the keyboard: the field still has the focus.
    await open(B, agent('agent-2', 2222))
    expect(shown(allowlist())).toBe('agent-2.example:2222')
    await leave(allowlist())
    await written()
    expect(writes.map((w) => w.file)).toEqual([A])
    expect(writes[0].config).toMatchObject({ id: 'agent-1', stream_bind: { tcp_allowlist: [{ host: 'typed.example', port: 1 }] } })
  })

  it('text that cannot be saved is not in the form of the next agent', async () => {
    await start()
    await type(side('a'), '{ not JSON')
    await leave(side('a'))
    expect(form.text()).toContain('not valid JSON')
    // A copy of the same agent: nothing else tells the two fields apart.
    await open(B, agent('agent-1', 1111))
    expect(notices()).toEqual(['agent-1: stream binding agent-1-pipe, side a, not saved'])
    expect(shown(side('a'))).toContain('agent-1-pipe')
    expect(form.text()).not.toContain('not valid JSON')
    await written()
    expect(writes.map((w) => w.config)).toHaveLength(0)
  })
})

describe('the entries of the open agent change', () => {
  const three = () => config('agent-1', { stream_bindings: [binding('one', 1), binding('two', 2), binding('three', 3)] })
  /** The agent's own write, another window's, or a reload. */
  const outside = async (ids: Array<[string, number]>) => {
    useAgentStore.getState().setConfig(config('agent-1', { stream_bindings: ids.map(([id, port]) => binding(id, port)) }))
    await settle()
  }

  it('a changed, moved or removed entry is shown as it is now, and a blur writes nothing', async () => {
    await start(three())
    for (const ids of [[['one', 1], ['two', 9], ['three', 3]], [['three', 3], ['one', 1], ['two', 9]], [['three', 3], ['two', 9]]] as Array<Array<[string, number]>>) {
      await outside(ids)
      for (const [i, [id, port]] of ids.entries()) {
        expect(shown(side('a', i))).toContain(`"${id}"`)
        expect(shown(side('b', i))).toContain(`${port}`)
        await leave(side('b', i))
      }
    }
    await written()
    expect(writes.map((w) => w.config)).toHaveLength(0)
  })

  it('text for an entry follows it when it moves', async () => {
    await start(three())
    await type(side('b', 1), JSON.stringify({ kind: 'tcp', host: 'h', port: 22 }))
    await outside([['two', 2], ['one', 1], ['three', 3]])
    expect(shown(side('b', 0))).toContain('22')
    await leave(side('b', 0))
    await written()
    expect(writes).toHaveLength(1)
    expect(writes[0].config.stream_bindings).toEqual([{ ...binding('two', 2), b: { kind: 'tcp', host: 'h', port: 22 } }, binding('one', 1), binding('three', 3)])
  })

  it('text for an entry that is another one now is not saved, and says so', async () => {
    await start(three())
    const typed = JSON.stringify({ kind: 'tcp', host: 'h', port: 22 })
    await type(side('b', 1), typed)
    await outside([['one', 1], ['other', 7], ['three', 3]])
    await leave(side('b', 1))
    await written()
    expect(writes.map((w) => w.config)).toHaveLength(0)
    expect(form.text()).toContain('Not saved. The file changed while you edited this.')
    // The text is still there to copy; Discard shows what is in the file.
    expect(shown(side('b', 1))).toBe(typed)
    expect(form.find((n) => n.type === 'button' && n.children.some((c) => c.text === 'Overwrite'))).toEqual([])
    await press('Discard')
    expect(shown(side('b', 1))).toContain('7')
    expect(form.text()).not.toContain('Not saved')
  })

  it('removed in the form: the next entry keeps its own text', async () => {
    await start(three())
    ;(form.find((n) => n.type === 'button' && n.children.some((c) => c.text === '×'))[0].props.onClick as () => void)()
    await settle()
    expect(shown(side('a', 0))).toContain('"two"')
    await written()
    expect(writes.at(-1)?.config.stream_bindings).toEqual([binding('two', 2), binding('three', 3)])
  })
})

describe('the open agent is renamed', () => {
  const RENAMED = '/agents/renamed.adf'
  const description = () => fields((n) => n.type === 'input' && n.props.value === useAgentStore.getState().config?.description)[0]
  const nameField = () => fields((n) => n.type === 'input' && typeof n.props.onKeyDown === 'function' && typeof n.props.onFocus === 'function')[0]

  it('outside: the text being typed stays, and is written when the field is left', async () => {
    await start()
    await type(allowlist(), 'typed.example:1')
    agentFileMoved(A, RENAMED, 'local')
    await settle()
    expect(useDocumentStore.getState().filePath).toBe(RENAMED)
    expect(shown(allowlist())).toBe('typed.example:1')
    await leave(allowlist())
    await written()
    expect(writes).toMatchObject([{ file: RENAMED, config: { stream_bind: { tcp_allowlist: [{ host: 'typed.example', port: 1 }] } } }])
    expect(notices()).toEqual([])
  })

  it('outside, before an edit is written: the edit is written, over the new name', async () => {
    const before = agent('agent-1', 1111)
    before.description = 'old'
    await start(before)
    answer = async (sent) => sent.name === 'renamed' ? { success: true, revision: 9 }
      : { success: false, conflict: { config: { ...before, name: 'renamed' }, revision: 8, writer: null } }
    call(description(), 'onChange', 'typed')
    agentFileMoved(A, RENAMED, 'local')
    await written()
    expect(writes.map((w) => [w.file, w.config.name, w.config.description])).toEqual([[RENAMED, 'agent-1', 'typed'], [RENAMED, 'renamed', 'typed']])
    expect(useAgentStore.getState()).toMatchObject({ configConflict: null, config: { name: 'renamed', description: 'typed' } })
    expect(form.text()).not.toContain('changed by')
  })

  it('in the form: the last edit is written first, and text that is not saved stays', async () => {
    const before = agent('agent-1', 1111)
    before.description = 'old'
    await start(before)
    await type(side('a'), '{ not JSON')
    await leave(side('a'))
    call(description(), 'onChange', 'typed')
    await type(nameField(), 'renamed')
    await leave(nameField())
    expect(calls).toEqual(['write', 'rename'])
    expect(useDocumentStore.getState().filePath).toBe(RENAMED)
    expect(useAgentStore.getState().config).toMatchObject({ name: 'renamed', description: 'typed' })
    expect(shown(side('a'))).toBe('{ not JSON')
    expect(notices()).toEqual([])
  })
})

describe('Config is left with a field focused', () => {
  const close = async () => { form.rerender(null); await settle() }

  it('its text is written to the agent', async () => {
    await start()
    await type(allowlist(), 'typed.example:1')
    await close()
    expect(writes).toMatchObject([{ file: A, config: { stream_bind: { tcp_allowlist: [{ host: 'typed.example', port: 1 }] } } }])
    expect(notices()).toEqual([])
  })

  it.each([
    ['text that is not valid', () => type(side('a'), '{ not JSON'), 'agent-1: stream binding agent-1-pipe, side a, not saved'],
    ['a new name', () => type(fields((n) => typeof n.props.onKeyDown === 'function' && typeof n.props.onFocus === 'function')[0], 'other'), 'agent-1: name "other" not saved'],
  ])('%s is said not to be saved', async (_, edit, notice) => {
    await start()
    await edit()
    await close()
    await written()
    expect(writes).toEqual([])
    expect(notices()).toEqual([notice])
  })

  it('a write that fails afterwards is said', async () => {
    await start()
    answer = async () => ({ success: false, error: 'The disk is full' })
    await type(allowlist(), 'typed.example:1')
    await close()
    expect(notices()).toEqual(['agent-1: settings not saved: The disk is full'])
  })
})

describe('the value changed while a field was edited', () => {
  it('Overwrite saves the typed text over it', async () => {
    await start()
    await type(allowlist(), 'typed.example:1')
    useAgentStore.getState().setConfig(agent('agent-1', 3333))
    await settle()
    await leave(allowlist())
    expect(form.text()).toContain('Not saved. The file changed while you edited this.')
    expect(shown(allowlist())).toBe('typed.example:1')
    await press('Overwrite')
    await written()
    expect(writes).toHaveLength(1)
    // Only this field: the rest is what the file has now.
    expect(writes[0].config).toMatchObject({ stream_bind: { tcp_allowlist: [{ host: 'typed.example', port: 1 }] }, stream_bindings: [binding('agent-1-pipe', 3333)] })
    expect(form.text()).not.toContain('Not saved')
  })
})

describe('stream bindings that are damaged', () => {
  it('are shown with what is wrong, next to the others, and can be corrected or removed', async () => {
    await start(config('agent-1', { stream_bindings: [null, 'text', { id: 'bare' }, binding('one', 1), binding('one', 2)] }))
    for (const part of ['Not used: It is not an object.', 'Not used: Side a: It is missing.', 'Not used: An entry before it has the same id.']) expect(form.text()).toContain(part)
    expect(shown(side('b', 3))).toContain('127.0.0.1')
    await type(side('a', 2), '{"kind":"nonsense"}')
    await leave(side('a', 2))
    expect(form.text()).toContain('Not saved. Its kind is nonsense. It must be process, tcp, ws or umbilical.')
    await written()
    expect(writes).toHaveLength(0)
    await type(side('a', 2), '{"kind":"ws","connection_id":"c"}')
    await leave(side('a', 2))
    await written()
    expect(writes.at(-1)?.config.stream_bindings?.[2]).toEqual({ id: 'bare', a: { kind: 'ws', connection_id: 'c' } })
    expect(form.errors).toEqual([])
  })

  it.each([[{ a: 1 }, 'not a list'], [Array(1001).fill(null), '1001 stream bindings']])('are refused as a whole: %#', async (value, reason) => {
    await start(config('agent-1', { stream_bindings: value }))
    expect(form.text()).toContain(reason)
    expect(side('a')).toBeUndefined()
  })
})

describe('a number', () => {
  it('is written when it was edited, not when it was only visited', async () => {
    await start(config('agent-1', { autonomous: true, limits: { ...(DEFAULT_AGENT_CONFIG as unknown as Config).limits, max_active_turns: 7 } }))
    expect(shown(number())).toBe('7')
    call(number(), 'onFocus')
    await settle()
    await leave(number())
    await written()
    expect(writes.map((w) => w.config)).toHaveLength(0)
    const field = number()
    await type(field, '8')
    await leave(field)
    await written()
    expect(writes.at(-1)?.config.limits?.max_active_turns).toBe(8)
  })
})
