/**
 * The Share dialog's contents choice: "Agent only" on every open, passed to
 * save, drag and prepare, and a change drops a prepared or in-flight copy.
 *
 * No jsdom here: the shared test host (support/host-render) renders the dialog.
 */
import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../src/renderer/components/orbital/OrbitalAvatar', () => ({
  OrbitalAvatar: () => null,
  useAgentAvatarMode: () => 'emoji',
}))

import { ShareAgentDialog } from '../../../src/renderer/components/common/ShareAgentDialog'
import { useShareDrag } from '../../../src/renderer/hooks/useShareDrag'
import { useAppStore } from '../../../src/renderer/stores/app.store'
import { useTrackedDirsStore } from '../../../src/renderer/stores/tracked-dirs.store'
import { installBrowserSessionControls } from '../../../src/renderer/utils/browser-session'
import type { ShareContents, TrackedDirEntry } from '../../../src/shared/types/ipc.types'
import { mount as hostMount, type HostNode, type Mounted } from './support/host-render'

// Vitest compiles JSX with the classic runtime (the renderer build uses the automatic one).
;(globalThis as { React?: typeof React }).React = React
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const FILE_1 = '/agents/agent-1.adf'
const FILE_2 = '/agents/agent-2.adf'
const entry = (filePath: string) => ({ filePath, fileName: filePath.split('/').pop()!, isDirectory: false } as TrackedDirEntry)

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const api = {
  platform: 'linux',
  saveShareCopy: vi.fn(),
  prepareShareFile: vi.fn(),
  listTables: vi.fn(),
  startShareDrag: vi.fn(),
  discardShareFile: vi.fn(),
  getSettings: vi.fn(async () => ({ onboardingSharedAt: 1 })),
}
let view: Mounted
let release = () => {}

function open(file: string | null = FILE_1) {
  act(() => useAppStore.setState({ shareDialogFilePath: file }))
}
function mount(element = <ShareAgentDialog />) {
  act(() => { view = hostMount(element) })
}
const textOf = (node: HostNode): string => node.text ?? node.children.map(textOf).join('')
const button = (label: string) => {
  const found = view.find((n) => n.type === 'button' && textOf(n) === label)
  expect(found.map(textOf), label).toEqual([label])
  return found[0]
}
const click = (label: string) => act(async () => { await (button(label).props.onClick as () => unknown)() })
const checked = () => view.find((n) => n.props.role === 'radio' && n.props['aria-checked'] === true).map(textOf)
const column = (title: string) => {
  const heading = view.find((n) => n.type === 'div' && textOf(n) === title)[0]
  return heading.parent!.children.find((n) => n.type === 'ul')!.children.map((li) => textOf(li.children[1]))
}
const tiles = () => view.find((n) => n.props.draggable === true)
const dragStart = (node: HostNode) => act(async () => { (node.props.onDragStart as (e: unknown) => void)({ preventDefault() {} }) })

/** The installed browser client on a phone: a "Prepare to share" step. */
function phone(shareFile: (filePath: string, contents: ShareContents, lineage: boolean) => Promise<{ file: File; lineage: boolean }>) {
  api.platform = 'web'
  release = installBrowserSessionControls({ busy: false, signOut: async () => {}, shareFile })
  const share = vi.fn(async () => {})
  vi.stubGlobal('navigator', { share })
  return share
}
const file = (name: string, lineage = true) => ({ file: { name } as unknown as File, lineage })

beforeEach(() => {
  vi.clearAllMocks()
  api.platform = 'linux'
  api.saveShareCopy.mockResolvedValue({ success: true, filePath: '/copies/agent-1.adf', lineage: true })
  api.prepareShareFile.mockResolvedValue({ success: true, token: 'token', lineage: true })
  api.discardShareFile.mockResolvedValue(undefined)
  api.listTables.mockResolvedValue({ tables: ['adf_audit', 'adf_config', 'adf_identity', 'adf_inbox', 'adf_loop', 'adf_meta', 'local_notes'].map((name) => ({ name, row_count: 3 })) })
  vi.stubGlobal('window', {
    adfApi: api, dispatchEvent: () => true, addEventListener() {}, removeEventListener() {},
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
  })
  useTrackedDirsStore.setState({ filesByDir: { '/agents': [entry(FILE_1), entry(FILE_2)] } })
  useAppStore.setState({ shareDialogFilePath: FILE_1 })
})
afterEach(() => {
  act(() => view.unmount())
  expect(view.errors).toEqual([])
  release()
  release = () => {}
  vi.unstubAllGlobals()
})

describe('the contents choice', () => {
  it('is Agent only on every open', async () => {
    mount()
    expect(checked()).toEqual(['Agent only'])
    await click('With history')
    expect(checked()).toEqual(['With history'])
    open(null)
    open()
    expect(checked()).toEqual(['Agent only'])
  })

  it('is a labelled radio group the arrow keys move', () => {
    mount()
    expect(view.find((n) => n.props.role === 'radiogroup').map((n) => n.props['aria-label'])).toEqual(['Copy contents'])
    act(() => (button('Agent only').props.onKeyDown as (e: unknown) => void)({ key: 'ArrowRight', preventDefault() {} }))
    expect(checked()).toEqual(['With history'])
  })

  it('reaches Save copy, for the agent and the other agents', async () => {
    mount()
    await click('Save copy…')
    await click('Save…')
    await click('With history')
    await click('Save copy…')
    await click('Save…')
    expect(api.saveShareCopy.mock.calls).toEqual([[FILE_1, 'agent', true, []], [FILE_2, 'agent', true, []], [FILE_1, 'full', true, []], [FILE_2, 'full', true, []]])
  })

  it('cannot change while a save runs', async () => {
    const save = deferred<{ success: boolean; filePath: string }>()
    api.saveShareCopy.mockReturnValue(save.promise)
    mount()
    act(() => { void (button('Save copy…').props.onClick as () => unknown)() })
    expect(view.find((n) => n.props.role === 'radio').map((n) => n.props.disabled)).toEqual([true, true])
    await act(async () => { save.resolve({ success: true, filePath: '/copies/agent-1.adf' }) })
    expect(view.find((n) => n.props.role === 'radio').map((n) => n.props.disabled)).toEqual([false, false])
    expect(view.text()).toContain('Saved to /copies/agent-1.adf')
  })

  it('states what each copy carries', async () => {
    const history = ['Chats, including cleared chats kept in the archive', 'Inbox and outbox messages', 'Tasks and logs']
    mount()
    expect(column('Included').some((item) => item.startsWith('README, memory (mind.md) and files'))).toBe(true)
    expect(column('Included')).not.toEqual(expect.arrayContaining([history[0]]))
    expect(column('Left out')).toEqual(expect.arrayContaining(history))
    await click('With history')
    expect(column('Included')).toContain('The tables ticked above')
    for (const item of history) expect(column('Left out')).not.toContain(item)
  })
})

describe('the tables of a With history copy', () => {
  const boxes = () => view.find((n) => n.type === 'input' && n.props.type === 'checkbox')
  const labels = () => boxes().map((n) => textOf(n.parent!))
  const flip = (index: number) => act(() => (boxes()[index].props.onChange as () => void)())

  it('are listed under With history only, never config, meta or identity', async () => {
    mount()
    expect(boxes()).toHaveLength(0)
    expect(api.listTables).not.toHaveBeenCalled()
    await click('With history')
    expect(labels().map((l) => l.replace(/3$/, ''))).toEqual(['Chats', 'ArchiveCleared chats, old messages and deleted files', 'Inbox', 'local_notes'])
    expect(boxes().every((n) => n.props.checked === true)).toBe(true)
  })

  it('reach save and drag; another agent gets the built-in ones; Agent only sends none', async () => {
    mount()
    await click('With history')
    flip(2)
    flip(3)
    expect(view.text()).toContain('Copy contents · 2 left out')
    await click('Save copy…')
    await click('Save…')
    await dragStart(tiles()[0])
    const all = ['adf_inbox', 'local_notes']
    expect(api.saveShareCopy.mock.calls).toEqual([[FILE_1, 'full', true, all], [FILE_2, 'full', true, ['adf_inbox']]])
    expect(api.prepareShareFile).toHaveBeenCalledWith(FILE_1, 'full', true, all)
    await click('Agent only')
    await click('Save copy…')
    expect(api.saveShareCopy).toHaveBeenLastCalledWith(FILE_1, 'agent', true, [])
    await click('With history')
    expect(boxes().map((n) => n.props.checked)).toEqual([true, true, false, false])
  })

  it('drop a prepared copy when they change', async () => {
    const shareFile = vi.fn(async (_path: string, contents: ShareContents) => file(contents))
    phone(shareFile)
    mount()
    await click('With history')
    await click('Prepare to share')
    button('Share copy…')
    flip(0)
    await click('Prepare to share')
    expect(shareFile).toHaveBeenLastCalledWith(FILE_1, 'full', true, ['adf_loop'])
  })

  it('say so when they cannot be listed', async () => {
    api.listTables.mockResolvedValue({ tables: [], error: 'locked' })
    mount()
    await click('With history')
    expect(view.text()).toContain('Could not list the tables, so the copy has all of them. locked')
  })
})

describe('the lineage choice', () => {
  const toggle = () => view.find((n) => n.props.role === 'switch')[0]
  const flip = () => act(() => (toggle().props.onClick as () => void)())
  const LINEAGE = 'The DID and signature of the agent it came from'
  const NOTE = 'The last copy has no lineage.'

  it('is on at every open, and reaches save and drag', async () => {
    mount()
    expect([toggle().props['aria-label'], toggle().props['aria-checked']]).toEqual(['Lineage', true])
    expect(column('Included')).toContain(LINEAGE)
    flip()
    expect(column('Left out')).toContain(LINEAGE)
    api.saveShareCopy.mockResolvedValue({ success: true, filePath: '/copies/agent-1.adf', lineage: false })
    await click('Save copy…')
    await dragStart(tiles()[0])
    expect(api.saveShareCopy).toHaveBeenCalledWith(FILE_1, 'agent', false, [])
    expect(api.prepareShareFile).toHaveBeenCalledWith(FILE_1, 'agent', false, [])
    expect(view.text()).not.toContain(NOTE)
    open(null)
    open()
    expect(toggle().props['aria-checked']).toBe(true)
  })

  it('says when a copy could not be signed: saved, dragged or prepared', async () => {
    api.saveShareCopy.mockResolvedValue({ success: true, filePath: '/copies/agent-1.adf', lineage: false })
    api.prepareShareFile.mockResolvedValue({ success: true, token: 'token', lineage: false })
    mount()
    await click('Save copy…')
    expect(view.text()).toContain('Saved to /copies/agent-1.adf')
    expect(view.text()).toContain(NOTE)
    flip()
    expect(view.text()).not.toContain(NOTE)
    flip()
    await dragStart(tiles()[0])
    expect(view.text()).toContain(NOTE)
    act(() => view.unmount())
    phone(async () => file('agent', false))
    mount()
    await click('Prepare to share')
    expect(view.text()).toContain(NOTE)
  })

  it('drops a copy still being prepared when it changes', async () => {
    const pending = deferred<{ success: boolean; token: string; lineage: boolean }>()
    api.prepareShareFile.mockReturnValue(pending.promise)
    mount()
    await dragStart(tiles()[0])
    flip()
    await act(async () => { pending.resolve({ success: true, token: 'signed', lineage: true }) })
    expect(api.startShareDrag).not.toHaveBeenCalled()
    expect(api.discardShareFile).toHaveBeenCalledWith('signed')
  })
})

describe('dragging', () => {
  it('prepares the chosen copy for the tile and the other agents', async () => {
    mount()
    for (const tile of tiles()) await dragStart(tile)
    await click('With history')
    for (const tile of tiles()) await dragStart(tile)
    expect(api.prepareShareFile.mock.calls).toEqual([[FILE_1, 'agent', true, []], [FILE_2, 'agent', true, []], [FILE_1, 'full', true, []], [FILE_2, 'full', true, []]])
    expect(api.startShareDrag).toHaveBeenCalledTimes(4)
  })

  it('drops a copy still being prepared when the choice changes', async () => {
    const pending = deferred<{ success: boolean; token: string }>()
    api.prepareShareFile.mockReturnValue(pending.promise)
    mount()
    await click('With history')
    await dragStart(tiles()[0])
    await click('Agent only')
    await act(async () => { pending.resolve({ success: true, token: 'with-history' }) })
    expect(api.startShareDrag).not.toHaveBeenCalled()
    expect(api.discardShareFile).toHaveBeenCalledWith('with-history')
  })

  it('leaves history out of a drag from outside the dialog', async () => {
    const Row = () => <div {...useShareDrag(FILE_1)} />
    mount(<Row />)
    await dragStart(tiles()[0])
    expect(api.prepareShareFile).toHaveBeenCalledWith(FILE_1, 'agent', true, [])
  })
})

describe('Prepare to share on a phone', () => {
  it('prepares and shares the chosen copy', async () => {
    const shareFile = vi.fn(async (_path: string, contents: ShareContents) => file(contents))
    const share = phone(shareFile)
    mount()
    expect(view.text()).toContain('Prepare a copy to send with another app, or download it to Files.')
    expect(view.text()).not.toContain('The copy includes agent files and history')
    await click('Prepare to share')
    expect(shareFile).toHaveBeenCalledWith(FILE_1, 'agent', true, [])
    await click('Share copy…')
    expect(share).toHaveBeenCalledWith({ files: [{ name: 'agent' }] })
  })

  it('discards a prepared copy when the choice changes', async () => {
    const shareFile = vi.fn(async (_path: string, contents: ShareContents) => file(contents))
    const share = phone(shareFile)
    mount()
    await click('With history')
    await click('Prepare to share')
    button('Share copy…')
    await click('Agent only')
    await click('Prepare to share')
    expect(share).not.toHaveBeenCalled()
    await click('Share copy…')
    expect(share.mock.calls).toEqual([[{ files: [{ name: 'agent' }] }]])
  })

  it('discards a copy still being prepared when the choice changes', async () => {
    const full = deferred<ReturnType<typeof file>>()
    const agent = deferred<ReturnType<typeof file>>()
    const share = phone((_path, contents) => (contents === 'full' ? full : agent).promise)
    mount()
    const start = () => act(() => { void (button('Prepare to share').props.onClick as () => unknown)() })
    await click('With history')
    start()
    await click('Agent only')
    expect(button('Prepare to share').props.disabled).toBe(false)
    start()
    // The dropped copy lands first: it is not offered, and the new one is still pending.
    await act(async () => { full.resolve(file('full')) })
    expect(button('Prepare to share').props.disabled).toBe(true)
    await act(async () => { agent.resolve(file('agent')) })
    await click('Share copy…')
    expect(share.mock.calls).toEqual([[{ files: [{ name: 'agent' }] }]])
  })

  it('ignores the failure of a dropped copy', async () => {
    const full = deferred<ReturnType<typeof file>>()
    phone(() => full.promise)
    mount()
    await click('With history')
    act(() => { void (button('Prepare to share').props.onClick as () => unknown)() })
    await click('Agent only')
    await act(async () => { full.reject(new Error('late failure')) })
    expect(view.text()).not.toContain('late failure')
  })

  it('shows why a copy was refused', async () => {
    phone(async () => { throw new Error('This server cannot leave history out of a copy.') })
    mount()
    await click('Prepare to share')
    expect(view.find((n) => n.props.role === 'alert').map(textOf)).toEqual(['This server cannot leave history out of a copy.'])
    button('Prepare to share')
  })
})
