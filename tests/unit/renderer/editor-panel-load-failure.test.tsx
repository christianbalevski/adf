/**
 * The rich-text editor's file cannot be fetched (a lost connection, or an
 * update that replaced it): only its panel says so, and Retry loads it again.
 */
import React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useAppStore } from '../../../src/renderer/stores/app.store'
import { useDocumentStore } from '../../../src/renderer/stores/document.store'
import { useEditorTabsStore } from '../../../src/renderer/stores/editor-tabs.store'
import { installBrowserSessionControls } from '../../../src/renderer/utils/browser-session'
import { flushEditorsBeforeNavigation } from '../../../src/renderer/utils/editor-save'
import { mount, type Mounted } from './support/host-render'
import { stubPanelWindow } from './support/panel-window'

;(globalThis as { React?: typeof React }).React = React

const editor = vi.hoisted(() => ({ asked: 0, fails: true }))
vi.mock('../../../src/renderer/components/agent/AgentLoop', () => ({ AgentLoop: () => 'the chat' }))
vi.mock('../../../src/renderer/components/editor/MarkdownEditor', () => {
  editor.asked++
  if (editor.fails) throw new Error('Failed to fetch dynamically imported module')
  return { MarkdownEditor: ({ content }: { content: string }) => `editor: ${content}` }
})

import { EditorPanel } from '../../../src/renderer/components/editor/EditorPanel'

const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms))
const FAILED = 'The editor could not load'
let writes: Array<[string, string]>
let panel: Mounted
const button = (label: string) => panel.find((n) => n.type === 'button' && n.children.some((c) => c.text === label))[0]
const press = (label: string) => (button(label).props.onClick as () => void)()

beforeEach(() => {
  writes = []
  stubPanelWindow({
    writeInternalFile: async (path: string, content: string) => { writes.push([path, content]); return { success: true, revision: writes.length + 1 } },
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  useAppStore.setState({ chatPlacement: 'center', centerChatTabActive: false, showMeshGraph: false })
  useDocumentStore.getState().setFilePath('/agents/agent-1.adf', 'local')
  useEditorTabsStore.getState().openTab('notes.md', 'one', false, undefined, 1)
})
afterEach(() => {
  panel.unmount()
  useEditorTabsStore.setState({ tabs: [], activeTabPath: null })
  useDocumentStore.getState().reset()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('shows the error in the panel only, keeps unsaved text and loads the editor on Retry', async () => {
  useEditorTabsStore.getState().updateTabContent('notes.md', 'unsaved')
  panel = mount(<EditorPanel />)
  await vi.waitFor(() => expect(panel.text()).toContain(FAILED))
  // A desktop window has no page to reload.
  expect(panel.text()).toContain('restart Studio')
  expect(button('Reload Studio')).toBeUndefined()
  // A browser has: only that finds the new files after an update.
  const reload = vi.fn(async () => {})
  const release = installBrowserSessionControls({ busy: false, signOut: async () => {}, reload })
  await settle()
  press('Reload Studio')
  expect(reload).toHaveBeenCalledTimes(1)
  release()

  // The tabs and the chat still work, and coming back shows the same error.
  expect(panel.text()).toContain('notes.md')
  useAppStore.setState({ centerChatTabActive: true })
  await settle()
  expect(panel.text()).toContain('the chat')
  useAppStore.setState({ centerChatTabActive: false })
  await settle()
  expect(panel.text()).toContain(FAILED)

  // Retry asks for the file again. It fails once more, then it is there.
  const asked = editor.asked
  press('Retry')
  await vi.waitFor(() => expect(editor.asked).toBe(asked + 1))
  await vi.waitFor(() => expect(panel.text()).toContain(FAILED))
  editor.fails = false
  press('Retry')
  await vi.waitFor(() => expect(panel.text()).toContain('editor: unsaved'))
  expect(panel.text()).not.toContain(FAILED)
  expect(await flushEditorsBeforeNavigation()).toBe(true)
  expect(writes).toEqual([['notes.md', 'unsaved']])
})
