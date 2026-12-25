/**
 * The Computer tab's display over noVNC's client: one RFB per connection, "Match
 * tab size" applied to the live client, a reconnect after a drop, a fresh
 * client on reload, and nothing left behind on unmount.
 *
 * No jsdom here: the shared test host (support/host-render) renders the
 * component, so refs, ref cleanups and state updates run as they do in the
 * browser, against plain objects instead of DOM nodes.
 */
import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { FakeRFB, instances } = vi.hoisted(() => {
  const instances: InstanceType<typeof FakeRFB>[] = []
  class FakeRFB extends EventTarget {
    scaleViewport = false
    resizeSession = false
    background = ''
    qualityLevel = 6
    compressionLevel = 2
    disconnects = 0
    constructor(public target: unknown, public url: string, public options?: { wsProtocols?: string[] }) {
      super()
      instances.push(this)
    }
    pasted: string[] = []
    disconnect() { this.disconnects++ }
    focuses = 0
    focus() { this.focuses++ }
    clipboardPasteFrom(text: string) { this.pasted.push(text) }
  }
  return { FakeRFB, instances }
})
vi.mock('@novnc/novnc', () => ({ default: FakeRFB }))

import DesktopView from '../../../src/renderer/components/editor/DesktopView'
import { connectDesktop } from '../../../src/desktop-frame/client'
import { CLIPBOARD_LIMIT, type DesktopState, type OpenDesktop } from '../../../src/shared/desktop-frame'
import { useDesktopClipboardActions } from '../../../src/renderer/components/editor/DesktopClipboard'
import { TabBar } from '../../../src/renderer/components/editor/TabBar'
import type { EditorTab } from '../../../src/renderer/stores/editor-tabs.store'
import { useAppStore } from '../../../src/renderer/stores/app.store'
import { mount as hostMount } from './support/host-render'

// Vitest compiles JSX with the classic runtime (the renderer build uses the automatic one).
;(globalThis as { React?: typeof React }).React = React
// act() flushes the renders the component's own timer and events schedule.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function mount(element: React.ReactElement) {
  let view!: ReturnType<typeof hostMount>
  act(() => { view = hostMount(element) })
  return { text: view.text, all: (type: string) => view.find((n) => n.type === type), render: (el: React.ReactElement) => act(() => view.rerender(el)), unmount: () => act(() => view.unmount()) }
}

// Only the component's timers are faked: React schedules its own work on setImmediate.
const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })
const drop = (rfb: { dispatchEvent(e: Event): boolean }) => act(() => { rfb.dispatchEvent(new Event('disconnect')) })

const URL = 'wss://studio.example/web/desktop/c1/websockify'
const open: OpenDesktop = (target, _stream, matchTab, onState) => connectDesktop(target, URL, { matchTab }, onState)
const onUnreachable = vi.fn(async () => {})
const view0 = { open, containerName: 'c1', hostPort: 1, onUnreachable }
const live = () => instances[instances.length - 1]

beforeEach(() => {
  instances.length = 0
  onUnreachable.mockClear()
  vi.stubGlobal('document', { activeElement: null })
  useAppStore.setState({ computerMatchTab: false })
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('DesktopView', () => {
  it('mounting creates one RFB for the url, binary subprotocol, scale and resize from the store', () => {
    useAppStore.setState({ computerMatchTab: true })
    const view = mount(<DesktopView {...view0} />)
    expect(instances).toHaveLength(1)
    expect(live().url).toBe(URL)
    expect(live().options).toEqual({ wsProtocols: ['binary'] })
    expect(live().scaleViewport).toBe(false)
    expect(live().resizeSession).toBe(true)
    view.unmount()
  })

  it('"Match tab size" updates the live RFB without a new one', () => {
    const view = mount(<DesktopView {...view0} />)
    expect(live().scaleViewport).toBe(true)
    expect(live().resizeSession).toBe(false)
    act(() => useAppStore.setState({ computerMatchTab: true }))
    expect(instances).toHaveLength(1)
    expect(live().scaleViewport).toBe(false)
    expect(live().resizeSession).toBe(true)
    act(() => useAppStore.setState({ computerMatchTab: false }))
    expect(instances).toHaveLength(1)
    expect(live().scaleViewport).toBe(true)
    expect(live().resizeSession).toBe(false)
    view.unmount()
  })

  it('a dropped stream reconnects after 2 s; the dead client is not told to disconnect', async () => {
    fakeTimers()
    const view = mount(<DesktopView {...view0} />)
    const first = live()
    drop(first)
    advance(1999)
    expect(instances).toHaveLength(1)
    await act(async () => { vi.advanceTimersByTime(1) })
    expect(instances).toHaveLength(2)
    expect(first.disconnects).toBe(0)
    expect(live()).not.toBe(first)
    // The dead client no longer follows "Match tab size"; the live one does.
    act(() => useAppStore.setState({ computerMatchTab: true }))
    expect([first.scaleViewport, first.resizeSession]).toEqual([true, false])
    expect(live().resizeSession).toBe(true)
    view.unmount()
  })

  it('a reload disconnects the old RFB and creates a new one', () => {
    const view = mount(<DesktopView {...view0} reloadNonce={1} />)
    const first = live()
    view.render(<DesktopView {...view0} reloadNonce={2} />)
    expect(first.disconnects).toBe(1)
    expect(instances).toHaveLength(2)
    expect(live().disconnects).toBe(0)
    view.unmount()
  })

  it('a reloaded display waits for its new client and ignores late events from the old one', () => {
    fakeTimers()
    const view = mount(<DesktopView {...view0} reloadNonce={1} />)
    const first = live()
    act(() => first.dispatchEvent(new Event('connect')))
    expect(view.text()).toBe('')
    view.render(<DesktopView {...view0} reloadNonce={2} />)
    expect(view.text()).toBe('Connecting to the display…')
    act(() => live().dispatchEvent(new Event('connect')))
    drop(first)
    advance(2000)
    expect(view.text()).toBe('')
    expect(instances).toHaveLength(2)
    view.unmount()
  })

  it('noVNC keeps its default quality unless told that the best costs nothing', () => {
    const view = mount(<DesktopView {...view0} />)
    expect([live().qualityLevel, live().compressionLevel]).toEqual([6, 2])
    view.unmount()
    const local = mount(<DesktopView {...view0} open={(target, _stream, matchTab, onState) => connectDesktop(target, URL, { matchTab, bestQuality: true }, onState)} />)
    expect([live().qualityLevel, live().compressionLevel]).toEqual([9, 0])
    local.unmount()
  })

  it('an unrelated re-render keeps the same RFB', () => {
    const view = mount(<DesktopView {...view0} reloadNonce={1} />)
    view.render(<DesktopView {...view0} reloadNonce={1} />)
    expect(instances).toHaveLength(1)
    expect(live().disconnects).toBe(0)
    view.unmount()
  })

  it('unmounting disconnects the live RFB, and a pending retry never fires', () => {
    fakeTimers()
    const view = mount(<DesktopView {...view0} />)
    view.unmount()
    expect(instances).toHaveLength(1)
    expect(live().disconnects).toBe(1)

    const again = mount(<DesktopView {...view0} />)
    drop(live())
    again.unmount()
    expect(live().disconnects).toBe(0)
    advance(5000)
    expect(instances).toHaveLength(2)
  })
})

describe('a display that does not answer', () => {
  const opened: { onState: (state: DesktopState) => void; closed: boolean; focuses: number; port: number }[] = []
  const fake: OpenDesktop = (_target, stream, _matchTab, onState) => {
    const desktop = { onState, closed: false, focuses: 0, port: stream.hostPort }
    opened.push(desktop)
    return { setMatchTab() {}, paste() {}, copied: async () => null, focus: () => { desktop.focuses++ }, close: () => { desktop.closed = true } }
  }
  const last = () => opened[opened.length - 1]
  const say = (state: DesktopState) => act(() => last().onState(state))
  beforeEach(() => { opened.length = 0 })

  it('says so and offers Reload, which opens a new one and gives it the keyboard', () => {
    const view = mount(<DesktopView {...view0} open={fake} />)
    say('connected')
    expect(useDesktopClipboardActions.getState().actions).not.toBeNull()
    say('stalled')
    expect(view.text()).toContain('The display has stopped responding.')
    expect(useDesktopClipboardActions.getState().actions).toBeNull()
    act(() => (view.all('button')[0].props.onClick as () => void)())
    expect([opened.length, opened[0].closed]).toEqual([2, true])
    say('connected')
    expect([view.text(), last().focuses]).toEqual(['', 1])
    view.unmount()
  })

  it('Copy without an answer in time says that nothing was copied', async () => {
    const view = mount(<DesktopView {...view0} open={fake} />)
    say('connected')
    await act(async () => { await useDesktopClipboardActions.getState().actions!.copy() })
    expect(view.text()).toBe('The desktop did not answer. Nothing was copied.')
    view.unmount()
  })

  it('one that answers again goes on', () => {
    const view = mount(<DesktopView {...view0} open={fake} />)
    say('connected'); say('stalled'); say('connected')
    expect([view.text(), opened.length]).toEqual(['', 1])
    expect(useDesktopClipboardActions.getState().actions).not.toBeNull()
    view.unmount()
  })

  it('a connection that fails asks where the stream is, and takes the new port', async () => {
    fakeTimers()
    const view = mount(<DesktopView {...view0} open={fake} />)
    say('connected')
    say('disconnected')
    await act(async () => { vi.advanceTimersByTime(2000) })
    expect([opened.length, onUnreachable.mock.calls.length]).toEqual([2, 0])
    onUnreachable.mockImplementationOnce(async () => { view.render(<DesktopView {...view0} hostPort={2} open={fake} />) })
    say('disconnected')
    await act(async () => { vi.advanceTimersByTime(4000) })
    expect(onUnreachable).toHaveBeenCalledTimes(1)
    expect(last().port).toBe(2)
    view.unmount()
  })
})

describe('the clipboard', () => {
  const clipboard = { readText: vi.fn(async () => 'mine'), writeText: vi.fn(async (_text: string) => {}) }
  const connected = () => {
    const view = mount(<DesktopView {...view0} />)
    act(() => { live().dispatchEvent(new Event('connect')) })
    return view
  }
  const copyInDesktop = (text: string) => act(() => { live().dispatchEvent(new CustomEvent('clipboard', { detail: { text } })) })
  const click = (action: 'paste' | 'copy') => act(async () => { await useDesktopClipboardActions.getState().actions![action]() })
  beforeEach(() => {
    vi.stubGlobal('navigator', { clipboard })
    clipboard.readText.mockReset().mockResolvedValue('mine')
    clipboard.writeText.mockReset().mockResolvedValue(undefined)
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('nothing crosses in either direction without a click', () => {
    const view = connected()
    copyInDesktop('theirs')
    drop(live())
    expect(clipboard.readText).not.toHaveBeenCalled()
    expect(clipboard.writeText).not.toHaveBeenCalled()
    expect(live().pasted).toEqual([])
    view.unmount()
  })

  it('Paste sends the text once; Copy takes what was last copied', async () => {
    const view = connected()
    await click('copy')
    expect(clipboard.writeText).not.toHaveBeenCalled()
    expect(view.text()).toContain('Nothing was copied')
    await click('paste')
    expect(live().pasted).toEqual(['mine'])
    copyInDesktop('first')
    copyInDesktop('theirs')
    await click('copy')
    expect(clipboard.writeText.mock.calls).toEqual([['theirs']])
    view.unmount()
  })

  it('a long text is cut in both directions, not inside a character, and says so', async () => {
    const view = connected()
    const long = 'x'.repeat(CLIPBOARD_LIMIT - 1) + '\u{1F600}rest'
    clipboard.readText.mockResolvedValue(long)
    await click('paste')
    expect(live().pasted[0]).toHaveLength(CLIPBOARD_LIMIT)
    expect(() => encodeURIComponent(live().pasted[0])).not.toThrow()
    expect(view.text()).toContain('Only the first 64,000 characters were sent.')
    copyInDesktop(long)
    await click('copy')
    expect(clipboard.writeText.mock.calls[0][0]).toHaveLength(CLIPBOARD_LIMIT)
    expect(view.text()).toContain('Only the first 64,000 characters were copied.')
    view.unmount()
  })

  it.each([['refused', { clipboard: { readText: async () => { throw new Error('denied') }, writeText: async () => { throw new Error('denied') } } }], ['absent (http)', {}]])('clipboard %s: a text box instead', async (_name, navigator) => {
    vi.stubGlobal('navigator', navigator)
    const view = connected()
    await click('paste')
    expect(live().pasted).toEqual([])
    expect(view.all('textarea')[0].props).toMatchObject({ readOnly: false, defaultValue: '' })
    copyInDesktop('theirs')
    await click('copy')
    expect(view.all('textarea')[0].props).toMatchObject({ readOnly: true, defaultValue: 'theirs' })
    view.unmount()
  })

  it('the tab has Paste and Copy while its desktop is connected', () => {
    const tab = { path: 'computer', kind: 'browser' } as EditorTab
    const noop = () => {}
    const bar = mount(<TabBar tabs={[tab]} activeTabPath="computer" onSelect={noop} onClose={noop} />)
    expect(bar.text()).not.toContain('Paste')
    const actions = { paste: vi.fn(async () => {}), copy: vi.fn(async () => {}) }
    act(() => useDesktopClipboardActions.setState({ actions }))
    const button = (label: string) => bar.all('span').find((n) => n.children[0]?.text === label)!
    const press = (label: string) => act(() => (button(label).props.onClick as (e: object) => void)({ stopPropagation: noop }))
    press('Paste')
    expect([actions.paste, actions.copy].map((f) => f.mock.calls.length)).toEqual([1, 0])
    press('Copy')
    expect([actions.paste, actions.copy].map((f) => f.mock.calls.length)).toEqual([1, 1])
    act(() => useDesktopClipboardActions.setState({ actions: null }))
    bar.unmount()
  })

  it('text read while the desktop went away goes nowhere, not to the next one', async () => {
    fakeTimers()
    let answer!: (text: string) => void
    clipboard.readText.mockReturnValue(new Promise((r) => { answer = r }))
    const view = connected()
    const pasting = useDesktopClipboardActions.getState().actions!.paste()
    drop(live())
    expect(useDesktopClipboardActions.getState().actions).toBeNull()
    advance(2000)
    act(() => { live().dispatchEvent(new Event('connect')) })
    await act(async () => { answer('mine'); await pasting })
    expect(instances.flatMap((rfb) => rfb.pasted)).toEqual([])
    view.unmount()
    expect(useDesktopClipboardActions.getState().actions).toBeNull()
  })
})
