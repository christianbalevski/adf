/**
 * Every way out of Config: a valid edit is saved to its agent, and one that
 * cannot be saved is said, or asked about first when its agent goes. The real
 * window layout with the real Config, and the real open and close.
 */
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// The dock loads it on demand: loaded here, outside a test's time.
import '../../../src/renderer/components/agent/AgentConfig'
import '../../../src/renderer/components/agent/AgentFiles'
import { AppShell } from '../../../src/renderer/components/layout/AppShell'
import { agentFileMoved } from '../../../src/renderer/utils/agent-file-moved'
import { useAdfFile } from '../../../src/renderer/hooks/useAdfFile'
import { letWindowUnload } from '../../../src/renderer/hooks/useDraft'
import { useAgentStore } from '../../../src/renderer/stores/agent.store'
import { useAppStore } from '../../../src/renderer/stores/app.store'
import { useDocumentStore } from '../../../src/renderer/stores/document.store'
import { useFailureNoticesStore } from '../../../src/renderer/stores/failure-notices.store'
import { DEFAULT_AGENT_CONFIG } from '../../../src/shared/constants/adf-defaults'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'
import { mount, type HostNode, type Mounted } from './support/host-render'
import { stubPanelWindow } from './support/panel-window'

vi.mock('../../../src/renderer/components/layout/TitleBar', () => ({ TitleBar: () => null }))
vi.mock('../../../src/renderer/components/layout/Sidebar', () => ({ Sidebar: () => null }))
vi.mock('../../../src/renderer/components/layout/StatusBar', () => ({ StatusBar: () => null }))
vi.mock('../../../src/renderer/components/editor/EditorPanel', () => ({ EditorPanel: () => null }))
vi.mock('../../../src/renderer/components/home/HomeScreen', () => ({ HomeScreen: () => null }))
vi.mock('../../../src/renderer/components/settings/SettingsPage', () => ({ SettingsPage: () => null }))
vi.mock('../../../src/renderer/components/mesh/MeshGraphView', () => ({ MeshGraphView: () => null }))

// Vitest compiles JSX with the classic runtime (the renderer build uses the automatic one).
;(globalThis as { React?: typeof React }).React = React

const A = '/agents/a.adf'
const B = '/agents/b.adf'
/** A and B are copies: only the file tells them apart. */
const config = {
  ...(JSON.parse(JSON.stringify(DEFAULT_AGENT_CONFIG)) as AgentConfig), id: 'same-id', name: 'copy', metadata: { created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
  stream_bind: { allow_tcp_bind: true, tcp_allowlist: [{ host: 'saved.example', port: 1 }] },
  stream_bindings: [{ id: 'pipe', a: { kind: 'ws', connection_id: 'c' }, b: { kind: 'tcp', host: 'h', port: 1 } }],
} as AgentConfig

let shell: Mounted
let file: ReturnType<typeof useAdfFile>
let fire: (event: string) => boolean
/** Main's answer to a save, when it refuses it. */
let refusal: string | null
/** Main's sentence when it saves, but the running agent keeps its old model. */
let notInEffect: string | undefined
/** Main answers a save made meanwhile only after this. */
let held: Promise<void> | undefined
/** Saves main was asked for, answered or not. */
let asked: number
let writes: Array<[string | null, AgentConfig]>
let uploads: Array<[string | null, string]>
/** New files that would replace one with the same name. */
let overwrites: string[]
/** A's config in main. */
let stored: AgentConfig
let revision: number
let confirm: ReturnType<typeof vi.fn<(message: string) => boolean>>

const settle = () => new Promise((r) => setTimeout(r, 20))
const notices = () => useFailureNoticesStore.getState().notices.map((n) => n.text)
const node = (match: (n: HostNode) => boolean): HostNode => shell.find(match)[0]
const allowlist = () => node((n) => n.type === 'textarea' && String(n.props.placeholder).startsWith('127.0.0.1:9000'))
const type = async (n: HostNode, value: string) => { (n.props.onChange as (e: unknown) => void)({ target: { value } }); await settle() }
const section = async (title: string) => {
  const header = node((n) => n.type === 'h4' && n.children.some((c) => c.text === title))
  if (header.parent!.children.length === 1) { (header.props.onClick as () => void)(); await settle() }
}

function Files() { file = useAdfFile(); return null }

beforeEach(async () => {
  writes = []
  uploads = []
  overwrites = []
  revision = 1
  stored = config
  refusal = null
  notInEffect = undefined
  held = undefined
  asked = 0
  /** What main has open: a write names no agent. */
  let open: string | null = A
  fire = stubPanelWindow({
    openFile: async (path: string) => { open = path; return { success: true, filePath: path } },
    closeFile: async () => { open = null; return { success: true } },
    getBatch: async () => ({ document: '', agentConfig: config, chatHistory: null, configRevision: 1 }),
    readInternalFile: async () => null,
    checkAgentReview: async () => ({ needsReview: false }),
    // As the daemon: a stopped agent's file is closed at once, and a save over an older revision is refused.
    setAgentConfig: async (next: AgentConfig, opts?: { baseRevision?: number }) => {
      const at = open
      const sentence = notInEffect
      asked++
      await Promise.all([held, new Promise((r) => setTimeout(r, 10))])
      if (!at || open !== at) return { success: false, error: 'No file open' }
      writes.push([at, next])
      if (refusal) return { success: false, error: refusal }
      if (opts?.baseRevision !== revision) {
        const now = revision
        await new Promise((r) => setTimeout(r, 10))
        return { success: false, conflict: { config: open === at ? stored : null, revision: now, writer: null } }
      }
      stored = next
      return { success: true, revision: ++revision, notInEffect: sentence }
    },
    uploadFile: async (path: string, data: Uint8Array, _type: unknown, options?: { unique?: boolean }) => { const at = open; await new Promise((r) => setTimeout(r, 10)); uploads.push([at, path]); if (data.length === 0 && !options?.unique) overwrites.push(path); return { success: true } },
    getInternalFiles: async () => ({ files: [] }), listLocalTables: async () => ({ tables: [] }), getTimers: async () => ({ timers: [] }),
    getAgentConfigWithRevision: async () => ({ config: stored, revision }),
  })
  confirm = vi.fn(() => true)
  Object.assign(window, { confirm })
  vi.stubGlobal('alert', vi.fn())
  useFailureNoticesStore.setState({ notices: [] })
  useAppStore.setState({ rightPanelCollapsed: false, showHome: false, showSettings: false, showMeshGraph: false })
  useAppStore.getState().setRightPanel('agent')
  useAppStore.getState().setAgentSubTab('config')
  useDocumentStore.getState().setFilePath(A, 'local')
  useAgentStore.getState().setConfigRevision(1)
  useAgentStore.getState().setConfig(config)
  shell = mount(<><AppShell /><Files /></>)
  await vi.waitFor(() => {
    if (shell.errors.length > 0 || shell.find((n) => n.type === 'h4').length === 0) throw new Error(`No Config: ${shell.errors.map((e) => (e as Error).stack ?? e)} ${shell.text()}`)
  }, 5000)
  for (const title of ['Stream Bindings', 'Hooks', 'Commands']) await section(title)
  expect(shell.errors).toEqual([])
}, 30_000)
afterEach(() => {
  shell?.unmount()
  useAgentStore.getState().reset()
  useDocumentStore.getState().reset()
  vi.unstubAllGlobals()
})

/** The three kinds of edit that are not saved when a field is left. */
async function typeUnsavable() {
  await type(node((n) => n.type === 'textarea' && n.props['aria-label'] === 'a'), '{ not JSON')
  await type(node((n) => n.props['data-testid'] === 'pre-llm-hook-source'), 'lib/a.ts')
  const add = node((n) => n.type === 'button' && n.children.some((c) => c.text === '+ Add command'))
  ;(add.props.onClick as () => void)()
  await settle()
  await type(node((n) => n.type === 'input' && String(n.props['aria-label']).startsWith('Command 1')), 'go')
}
/** A valid edit that main refused: the header says "Not saved" with Retry. */
async function refuseSave() {
  refusal = 'disk full'
  await type(allowlist(), 'typed.example:2')
  await (allowlist().props.onBlur as (e: unknown) => unknown)({ target: { value: 'typed.example:2' } })
  await vi.waitFor(() => expect(shell.text()).toContain('Not saved: disk full'), 3000)
  expect(writes).toHaveLength(1)
}
const UNSAVED = ['commands', 'pre-LLM hook', 'stream binding pipe, side a,']
const configIsShown = () => shell.find((n) => n.type === 'textarea' && n.props['aria-label'] === 'a').length > 0
const saved = [[A, expect.objectContaining({ stream_bind: { allow_tcp_bind: true, tcp_allowlist: [{ host: 'typed.example', port: 2 }] } })]]

describe.each<[string, () => void]>([
  ['Toggle Panel, Ctrl+J', () => useAppStore.getState().toggleRightPanel()],
  ['Settings', () => useAppStore.getState().setShowSettings(true)],
  ['Home', () => useAppStore.getState().setShowHome(true)],
  ['another panel', () => useAppStore.getState().setRightPanel('inbox')],
])('%s', (_, go) => {
  it('saves the text of the focused field', async () => {
    await type(allowlist(), 'typed.example:2')
    go()
    await settle()
    expect(configIsShown()).toBe(false)
    await vi.waitFor(() => expect(writes).toEqual(saved), 5000)
    expect(notices()).toEqual([])
  })

  it('says what is not saved', async () => {
    await typeUnsavable()
    go()
    await settle()
    expect(writes).toEqual([])
    expect(notices().sort()).toEqual(UNSAVED.map((what) => `a: ${what} not saved`))
  })
})

it('a refused save is said once when Config is left', async () => {
  await refuseSave()
  useAppStore.getState().toggleRightPanel()
  await settle()
  expect(notices()).toEqual(['a: settings not saved: disk full'])
})

describe.each<[string, () => Promise<unknown>]>([
  ['another agent', () => file.openFile(B)],
  ['Close Agent', () => file.closeFile()],
])('%s', (_, go) => {
  it('saves the text of the focused field to its agent', async () => {
    await type(allowlist(), 'typed.example:2')
    await go()
    await settle()
    expect(useDocumentStore.getState().filePath).not.toBe(A)
    await vi.waitFor(() => expect(writes).toEqual(saved), 5000)
    expect(confirm).not.toHaveBeenCalled()
    expect(notices()).toEqual([])
  })

  it('asks before what is not saved goes: Cancel keeps it, OK drops it', async () => {
    await typeUnsavable()
    confirm.mockReturnValue(false)
    await go()
    await settle()
    expect(confirm).toHaveBeenCalledTimes(1)
    for (const what of UNSAVED) expect(confirm.mock.calls[0][0]).toContain(what.replace(/,$/, ''))
    expect(useDocumentStore.getState().filePath).toBe(A)
    expect(node((n) => n.type === 'textarea' && n.props['aria-label'] === 'a').props.value).toBe('{ not JSON')
    expect(node((n) => n.props['data-testid'] === 'pre-llm-hook-source').props.value).toBe('lib/a.ts')
    confirm.mockReturnValue(true)
    await go()
    await settle()
    expect(useDocumentStore.getState().filePath).not.toBe(A)
    expect(shell.find((n) => n.props.value === '{ not JSON' || n.props.value === 'lib/a.ts')).toEqual([])
    expect(writes).toEqual([])
    // It was asked: no notice on top.
    expect(notices()).toEqual([])
  })
})

describe('a refused save', () => {
  it('is asked about before its agent goes', async () => {
    await refuseSave()
    confirm.mockReturnValue(false)
    await file.openFile(B)
    await settle()
    expect(confirm.mock.calls.map(([question]) => question.split('\n')[0])).toEqual(['Discard your unsaved changes to settings?'])
    expect(useDocumentStore.getState().filePath).toBe(A)
    expect(shell.text()).toContain('Not saved: disk full')
    confirm.mockReturnValue(true)
    await file.openFile(B)
    await settle()
    expect(useDocumentStore.getState().filePath).toBe(B)
    expect(notices()).toEqual([])
  })

  it('still counts when the owner gave it up but the other agent did not open', async () => {
    await refuseSave()
    Object.assign(window.adfApi, { openFile: async () => ({ success: false, error: 'locked' }) })
    await file.openFile(B)
    await settle()
    expect(useDocumentStore.getState().filePath).toBe(A)
    useFailureNoticesStore.setState({ notices: [] })
    useAppStore.getState().toggleRightPanel()
    await settle()
    expect(notices()).toEqual(['a: settings not saved: disk full'])
  })

  it('holds a closed window', async () => {
    await refuseSave()
    expect(fire('beforeunload')).toBe(false)
  })
})

describe('a save that is not in effect', () => {
  const SENTENCE = 'Saved, but requests still go to p/old, not p/new: no key.'
  beforeEach(async () => {
    useAgentStore.setState({ state: 'idle' })
    notInEffect = SENTENCE
    await settle()
    await type(allowlist(), 'typed.example:2')
  })
  const shown = async () => {
    await (allowlist().props.onBlur as (e: unknown) => unknown)({ target: { value: 'typed.example:2' } })
    await vi.waitFor(() => expect(shell.text()).toContain(SENTENCE), 3000)
  }

  it('is shown until the agent is turned off, and then not said', async () => {
    await shown()
    expect(shell.text()).not.toContain('Not saved')
    useAgentStore.setState({ state: 'off' })
    await settle()
    expect(shell.text()).not.toContain(SENTENCE)
    useAppStore.getState().toggleRightPanel()
    await settle()
    expect(notices()).toEqual([])
  })

  it('is said once when Config is left', async () => {
    await shown()
    useAppStore.getState().toggleRightPanel()
    await settle()
    expect(notices()).toEqual([`a: ${SENTENCE}`])
  })

  it('is not said when an edit made just before leaving puts it right', async () => {
    await shown()
    notInEffect = undefined
    await type(allowlist(), 'other.example:3')
    useAppStore.getState().toggleRightPanel()
    await vi.waitFor(() => expect(writes).toHaveLength(2), 3000)
    await settle()
    expect(notices()).toEqual([])
  })

  it.each(['before', 'after'])('is not said when Config is left %s the answer, with a newer save under way', async (when) => {
    let answerFirst = () => {}, answerSecond = () => {}
    held = new Promise((r) => { answerFirst = r })
    await (allowlist().props.onBlur as (e: unknown) => unknown)({ target: { value: 'typed.example:2' } })
    await vi.waitFor(() => expect(asked).toBe(1), 3000)
    held = new Promise((r) => { answerSecond = r })
    notInEffect = undefined
    await type(allowlist(), 'other.example:3')
    await (allowlist().props.onBlur as (e: unknown) => unknown)({ target: { value: 'other.example:3' } })
    await vi.waitFor(() => expect(asked).toBe(2), 3000)
    if (when === 'after') { answerFirst(); await vi.waitFor(() => expect(writes).toHaveLength(1), 3000); await settle() }
    useAppStore.getState().toggleRightPanel()
    answerFirst()
    answerSecond()
    await vi.waitFor(() => expect(stored.stream_bind?.tcp_allowlist).toEqual([{ host: 'other.example', port: 3 }]), 3000)
    await settle()
    expect(notices()).toEqual([])
  })

  it.each<[string, () => unknown]>([
    ['another panel', () => useAppStore.getState().setRightPanel('inbox')],
    ['another agent', () => file.openFile(B)],
    ['Close Agent', () => file.closeFile()],
  ])('is said, not asked about, when the answer comes while leaving for %s', async (_, go) => {
    await go()
    await vi.waitFor(() => expect(notices()).toEqual([`a: ${SENTENCE}`]), 3000)
    expect(writes).toEqual(saved)
    expect(confirm).not.toHaveBeenCalled()
  })
})

describe('the window is closed', () => {
  it('saves the text of the focused field and closes', async () => {
    await type(allowlist(), 'typed.example:2')
    expect(fire('beforeunload')).toBe(true)
    await settle()
    await vi.waitFor(() => expect(writes).toEqual(saved), 5000)
  })

  it('is held when something is not saved, for the owner to be asked', async () => {
    await typeUnsavable()
    expect(fire('beforeunload')).toBe(false)
    expect(writes).toEqual([])
  })

  it('is not asked about again by the window that Close Agent closes, and only that once', async () => {
    await typeUnsavable()
    letWindowUnload()
    expect(fire('beforeunload')).toBe(true)
    expect(fire('beforeunload')).toBe(false)
  })

  it('closes when nothing was edited', () => {
    expect(fire('beforeunload')).toBe(true)
  })
})

describe('the agent is renamed from outside', () => {
  const RENAMED = '/agents/renamed.adf'
  it.each<[string, () => Promise<unknown>]>([
    ['another agent', () => file.openFile(B)],
    ['Close Agent', () => file.closeFile()],
  ])('text typed after it is saved before %s', async (_, go) => {
    await type(allowlist(), 'typed.example:2')
    // The daemon's rename: the file and its name change, and so does the revision.
    stored = { ...stored, name: 'renamed' }
    revision++
    agentFileMoved(A, RENAMED, 'local')
    await type(allowlist(), 'more.example:3')
    await go()
    await settle()
    expect(useDocumentStore.getState().filePath).not.toBe(RENAMED)
    expect(stored).toMatchObject({ name: 'renamed', stream_bind: { tcp_allowlist: [{ host: 'more.example', port: 3 }] } })
    expect(confirm).not.toHaveBeenCalled()
    expect(notices()).toEqual([])
  })

  it('an edit over a real change by someone else is asked about, not dropped', async () => {
    await type(allowlist(), 'typed.example:2')
    stored = { ...stored, description: 'theirs' }
    revision++
    confirm.mockReturnValue(false)
    await file.openFile(B)
    await settle()
    expect(confirm.mock.calls[0]?.[0]).toMatch(/^Discard your unsaved changes to the config\?/)
    expect(useDocumentStore.getState().filePath).toBe(A)
  })
})

describe('a new file name', () => {
  const nameField = () => node((n) => n.type === 'input' && n.props.placeholder === 'path/to/file.txt')
  beforeEach(async () => {
    useAppStore.getState().setRightPanel('files')
    const button = () => shell.find((n) => n.type === 'button' && n.props.title === 'New file')[0]
    await vi.waitFor(() => { if (!button()) throw new Error('no Files') }, 5000)
    ;(button().props.onClick as () => void)()
    await settle()
    await type(nameField(), 'notes.md')
  }, 10_000)

  it('is created when a click on another agent leaves the field, and is not asked about', async () => {
    void (nameField().props.onBlur as () => unknown)()
    await file.openFile(B)
    await settle()
    expect(uploads).toEqual([[A, 'notes.md']])
    expect(overwrites).toEqual([])
    expect(confirm).not.toHaveBeenCalled()
    expect(useDocumentStore.getState().filePath).toBe(B)
    expect(notices()).toEqual([])
  })

  it('that was given up is not created when the question takes the focus', async () => {
    const field = nameField()
    let left: unknown
    confirm.mockImplementation(() => { queueMicrotask(() => { left = (field.props.onBlur as () => unknown)() }); return true })
    await file.openFile(B)
    await left
    await settle()
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(uploads).toEqual([])
    expect(notices()).toEqual([])
  })
})
