/**
 * The rich-text editor loads on demand (EditorPanel). Until it has, the chat
 * and the tabs are there, and nothing unsaved is lost.
 */
import React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { MutableRefObject } from 'react'
import { useAppStore } from '../../../src/renderer/stores/app.store'
import { useDocumentStore } from '../../../src/renderer/stores/document.store'
import { useEditorTabsStore } from '../../../src/renderer/stores/editor-tabs.store'
import { flushEditorsBeforeNavigation, saveActiveEditorTab, saveFileNow } from '../../../src/renderer/utils/editor-save'
import { mount, type Mounted } from './support/host-render'
import { stubPanelWindow } from './support/panel-window'

;(globalThis as { React?: typeof React }).React = React

interface EditorProps { filePath: string; content: string; onChange: (content: string) => void; flushRef: MutableRefObject<(() => void) | null> }
const editor = vi.hoisted(() => {
  let arrive!: () => void
  const loaded = new Promise<void>((resolve) => { arrive = resolve })
  return { loaded, arrive, asked: 0, typed: null as string | null }
})
vi.mock('../../../src/renderer/components/agent/AgentLoop', () => ({ AgentLoop: () => 'the chat' }))
// The real editor's contract: typing waits in a debounce that a flush or a teardown delivers.
vi.mock('../../../src/renderer/components/editor/MarkdownEditor', async () => {
  editor.asked++
  await editor.loaded
  return {
    MarkdownEditor: ({ content, onChange, flushRef }: EditorProps) => {
      const change = React.useRef(onChange)
      change.current = onChange
      React.useEffect(() => {
        const flush = () => { const text = editor.typed; editor.typed = null; if (text !== null) change.current(text) }
        flushRef.current = flush
        return () => { flushRef.current = null; flush() }
      }, [flushRef])
      return `editor: ${content}`
    },
  }
})

import { EditorPanel } from '../../../src/renderer/components/editor/EditorPanel'

const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms))
let writes: Array<[string, string]>
let panel: Mounted

beforeEach(() => {
  writes = []
  stubPanelWindow({
    writeInternalFile: async (path: string, content: string) => { writes.push([path, content]); return { success: true, revision: writes.length + 1 } },
  })
  useAppStore.setState({ chatPlacement: 'center', centerChatTabActive: true, showMeshGraph: false })
  useDocumentStore.getState().setFilePath('/agents/agent-1.adf', 'local')
  useEditorTabsStore.getState().openTab('notes.md', 'one', false, undefined, 1)
})
afterEach(() => {
  expect(panel.errors).toEqual([])
  panel.unmount()
  useEditorTabsStore.setState({ tabs: [], activeTabPath: null })
  useDocumentStore.getState().reset()
  vi.unstubAllGlobals()
})

it('shows the chat without loading the editor, and keeps every unsaved edit while and after it loads', async () => {
  panel = mount(<EditorPanel />)
  await settle()
  expect(panel.text()).toContain('the chat')
  expect(editor.asked).toBe(0)

  useAppStore.setState({ centerChatTabActive: false })
  await vi.waitFor(() => expect(editor.asked).toBe(1))
  expect(panel.text()).toContain('notes.md')
  expect(panel.text()).not.toContain('editor:')

  // Unsaved text of a tab whose editor is not there yet: Ctrl+S, a file action and an agent switch still write it.
  const store = useEditorTabsStore.getState()
  store.updateTabContent('notes.md', 'two')
  saveActiveEditorTab()
  await settle()
  expect(writes).toEqual([['notes.md', 'two']])
  store.updateTabContent('notes.md', 'three')
  expect(await saveFileNow('notes.md')).toBe(true)
  store.updateTabContent('notes.md', 'four')
  expect(await flushEditorsBeforeNavigation()).toBe(true)
  expect(writes.map(([, text]) => text)).toEqual(['two', 'three', 'four'])

  // It opens on the text of now, not of when it was asked for.
  editor.arrive()
  await vi.waitFor(() => expect(panel.text()).toContain('editor: four'))

  editor.typed = 'five'
  expect(await flushEditorsBeforeNavigation()).toBe(true)
  expect(writes.at(-1)).toEqual(['notes.md', 'five'])

  // Another tab: the editor's own teardown still delivers what was typed, and autosave writes it.
  editor.typed = 'six'
  store.openTab('other.md', 'other', false, undefined, 1)
  await vi.waitFor(() => expect(panel.text()).toContain('editor: other'))
  await settle(350)
  expect(writes.at(-1)).toEqual(['notes.md', 'six'])
})
