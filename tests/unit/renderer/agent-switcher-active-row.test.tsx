/**
 * Go to agent (Cmd/Ctrl+K): which row is highlighted as you type, move and
 * reopen. No jsdom: the shared test host (support/host-render) mounts it.
 */
import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../src/renderer/hooks/useAdfFile', () => ({ useAdfFile: () => ({ openFile: vi.fn() }) }))

import { AgentSwitcher } from '../../../src/renderer/components/common/AgentSwitcher'
import { useKeyboardStore } from '../../../src/renderer/stores/keyboard.store'
import { useTrackedDirsStore } from '../../../src/renderer/stores/tracked-dirs.store'
import { mount, type Mounted } from './support/host-render'

// Vitest compiles JSX with the classic runtime (the renderer build uses the automatic one).
;(globalThis as { React?: typeof React }).React = React
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let ui: Mounted
const input = () => ui.find((n) => n.props.role === 'combobox')[0].props as Record<'onChange' | 'onKeyDown', (e: unknown) => void> & { value: string }
const rows = () => ui.find((n) => n.props.role === 'option').map((n) => n.props as { 'aria-selected': boolean; onMouseMove: () => void })
const active = () => rows().findIndex((r) => r['aria-selected'])
const type = (value: string) => act(() => input().onChange({ target: { value } }))
const hover = (i: number) => act(() => rows()[i].onMouseMove())
const setOpen = (open: boolean) => act(() => useKeyboardStore.getState().setSwitcherOpen(open))
const setAgents = (...names: string[]) => act(() => useTrackedDirsStore.setState({
  directories: ['/agents'], filesByDir: { '/agents': names.map((n) => ({ filePath: `/agents/${n}.adf`, fileName: `${n}.adf` })) },
} as never))

beforeEach(() => {
  vi.stubGlobal('window', { location: { search: '' }, adfApi: { platform: 'linux' } })
  vi.stubGlobal('document', { getElementById: () => null })
  vi.stubGlobal('requestAnimationFrame', () => 0)
  vi.stubGlobal('cancelAnimationFrame', () => {})
  setAgents('agent-1', 'agent-2', 'agent-3')
  setOpen(true)
  act(() => { ui = mount(<AgentSwitcher />) })
})
afterEach(() => { act(() => ui.unmount()); vi.unstubAllGlobals() })

describe('the switcher\'s highlighted row', () => {
  it('starts at the top and returns there when the query changes', () => {
    expect(active()).toBe(0)
    act(() => input().onKeyDown({ key: 'ArrowDown', nativeEvent: {}, preventDefault: () => {} }))
    expect(active()).toBe(1)
    type('agent')
    expect([input().value, rows().length, active()]).toEqual(['agent', 3, 0])
  })

  it('stays where it is when the list changes without typing, and on the last row of a shorter list', () => {
    hover(2)
    setAgents('agent-1', 'agent-2', 'agent-3', 'agent-4')
    expect([rows().length, active()]).toEqual([4, 2])
    setAgents('agent-1', 'agent-2')
    expect(active()).toBe(1)
  })

  it('reopens at the top with an empty query', () => {
    type('agent')
    hover(2)
    expect([input().value, active()]).toEqual(['agent', 2])
    setOpen(false)
    setOpen(true)
    expect([input().value, active()]).toEqual(['', 0])
  })
})
