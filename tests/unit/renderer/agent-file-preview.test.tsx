import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentFiles } from '../../../src/renderer/components/agent/AgentFiles'
import { useDocumentStore } from '../../../src/renderer/stores/document.store'
import { mount, type Mounted } from './support/host-render'
import { stubPanelWindow } from './support/panel-window'

;(globalThis as { React?: typeof React }).React = React

// Supply the viewport that the in-memory renderer cannot measure.
vi.mock('@tanstack/react-virtual', async (importOriginal) => {
  const real = await importOriginal<typeof import('@tanstack/react-virtual')>()
  return {
    useVirtualizer: (options: Parameters<typeof real.useVirtualizer>[0]) => {
      const virtualizer = real.useVirtualizer({
        ...options,
        observeElementRect: (_, update) => update({ width: 320, height: 480 }),
        observeElementOffset: (_, update) => update(0, false),
      })
      virtualizer.measureElement = () => {}
      return virtualizer
    },
  }
})

let panel: Mounted
afterEach(() => {
  panel?.unmount()
  useDocumentStore.getState().reset()
  vi.unstubAllGlobals()
})

async function preview(path: string, success = true) {
  const setFileProtection = vi.fn(async () => ({ success }))
  const setFileAuthorized = vi.fn(async () => ({ success }))
  const now = new Date().toISOString()
  stubPanelWindow({
    getInternalFiles: async () => ({ files: [{ path, size: 42, protection: 'none', authorized: false, created_at: now, updated_at: now }] }),
    listLocalTables: async () => ({ tables: [] }),
    readInternalFile: async () => ({ content: 'File contents' }),
    setFileProtection, setFileAuthorized,
  })
  useDocumentStore.getState().setFilePath('/agents/agent-1.adf', 'local')
  panel = mount(<AgentFiles />)
  const row = () => panel.find((n) => n.type === 'button' && n.props['aria-haspopup'] === 'dialog')[0]
  await vi.waitFor(() => expect(row()).toBeDefined())
  ;(row().props.onClick as () => void)()
  await vi.waitFor(() => expect(panel.text()).toContain('File contents'))
  expect(panel.errors).toEqual([])
  return { setFileProtection, setFileAuthorized }
}

const button = (name: string) => panel.find((n) => n.type === 'button' && n.children.some((c) => c.text === name))[0]
const protection = (value: string) => panel.find((n) => n.type === 'input' && n.props.name === 'file-protection' && n.props.value === value)[0]
const authorization = () => panel.find((n) => n.type === 'input' && n.props.type === 'checkbox')[0]

it.each(['README.md', 'mind.md'])('shows access but no mutation controls for %s', async (path) => {
  await preview(path)
  expect(button('Open in editor')).toBeDefined()
  expect(button('Download')).toBeDefined()
  expect(button('Rename')).toBeUndefined()
  expect(button('Delete')).toBeUndefined()
  expect(authorization()).toBeUndefined()
  expect(protection('none')).toBeUndefined()
})

it('selects protection directly and leaves Delete unavailable for a protected file', async () => {
  const { setFileProtection, setFileAuthorized } = await preview('notes.md')
  expect(protection('none').props.checked).toBe(true)
  expect(protection('no_delete')).toBeDefined()
  ;(protection('read_only').props.onChange as () => void)()
  await vi.waitFor(() => expect(protection('read_only').props.checked).toBe(true))
  expect(button('Delete').props.disabled).toBe(true)
  expect(setFileProtection).toHaveBeenCalledWith('notes.md', 'read_only')
  ;(authorization().props.onChange as (e: unknown) => void)({ target: { checked: true } })
  await vi.waitFor(() => expect(authorization().props.checked).toBe(true))
  expect(setFileAuthorized).toHaveBeenCalledWith('notes.md', true)
})

it('leaves the controls enabled during a change, so the keyboard focus stays', async () => {
  const { setFileProtection } = await preview('notes.md')
  let finish = (): void => {}
  setFileProtection.mockImplementationOnce(() => new Promise(done => { finish = () => done({ success: true }) }))
  ;(protection('no_delete').props.onChange as () => void)()
  await vi.waitFor(() => expect(button('Rename').props.disabled).toBe(true))
  expect(panel.find((n) => n.type === 'fieldset' && n.props.disabled === true)).toEqual([])
  ;(protection('read_only').props.onChange as () => void)()
  expect(setFileProtection).toHaveBeenCalledTimes(1)
  finish()
  await vi.waitFor(() => expect(protection('no_delete').props.checked).toBe(true))
})

it('keeps the last confirmed choice after a refusal', async () => {
  await preview('notes.md', false)
  ;(protection('no_delete').props.onChange as () => void)()
  await vi.waitFor(() => expect(panel.text()).toContain('Access to notes.md was not changed'))
  expect(protection('none').props.checked).toBe(true)
})
