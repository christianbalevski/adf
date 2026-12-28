import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HomeComposer } from '../../../src/renderer/components/home/HomeComposer'
import { HomeStatusLine } from '../../../src/renderer/components/home/HomeStatusLine'
import { useDocumentStore } from '../../../src/renderer/stores/document.store'
import { useRerollQuips } from '../../../src/renderer/components/home/HomeExplainer'
import { SuggestionRow } from '../../../src/renderer/components/home/SuggestionRows'
import { useAppStore } from '../../../src/renderer/stores/app.store'
import { ELEMENT_METHODS, mount, type Mounted } from './support/host-render'
import { stubPanelWindow } from './support/panel-window'

;(globalThis as { React?: typeof React }).React = React

const create = vi.fn(async () => ({ success: false, error: 'Test stop' }))
const connect = vi.fn(async () => 'provider')
let ready = false
let loadFailed = false
const reload = vi.fn()
vi.mock('../../../src/renderer/hooks/useAdfFile', () => ({ useAdfFile: () => ({ createQuickAgent: create }) }))
vi.mock('../../../src/renderer/components/home/HomeProviders', () => ({
  useHomeProviders: () => ({ loaded: !loadFailed, loadFailed, reload, selectedReady: ready, selectedId: ready ? 'provider' : null, openPicker: connect })
}))

const settle = async () => {
  await new Promise(resolve => setTimeout(resolve, 10))
  await new Promise(resolve => setImmediate(resolve))
}
let ui: Mounted
const row = () => ui.find(n => n.props['aria-label'] === 'Suggestions')[0]
const labels = () => ui.find(n => n.type === 'button' && String(n.props.className).startsWith('home-idea ')).map(n => n.children[0].children[0].text)
const tick = async () => { vi.advanceTimersByTime(12_000); await settle() }

beforeEach(() => {
  stubPanelWindow({})
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
})

afterEach(() => {
  ui.unmount()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  useAppStore.setState(useAppStore.getInitialState())
  useDocumentStore.setState(useDocumentStore.getInitialState())
  expect(ui.errors).toEqual([])
})

describe('Home ideas', () => {
  const ideas = (paused = false, disabled = false, compact = false) => (
    <SuggestionRow compact={compact} paused={paused} disabled={disabled} onPick={vi.fn()} onHide={vi.fn()} />
  )

  it('rotates one target at a time, holding still during pointer and keyboard interaction, editing and creation', async () => {
    ui = mount(ideas())
    const first = labels()
    expect(first).toEqual(['Organize my notes', 'Plan my week', 'Build a tracker'])
    await tick()
    const second = labels()
    expect(second[0]).not.toBe(first[0])
    expect(second.slice(1)).toEqual(first.slice(1))

    for (const [enter, leave] of [['onPointerEnter', 'onPointerLeave'], ['onFocus', 'onBlur']]) {
      ;(row().props[enter] as () => void)()
      await settle()
      await tick()
      expect(labels()).toEqual(second)
      ;(row().props[leave] as () => void)()
      await settle()
    }

    ui.rerender(ideas(true))
    await tick()
    ui.rerender(ideas(false, true))
    await tick()
    expect(labels()).toEqual(second)
    ui.rerender(ideas())
    await tick()
    expect(labels()[1]).not.toBe(second[1])
  })

  it('waits a full interval on return to a visible page', async () => {
    const doc = Object.assign(new EventTarget(), { hidden: true })
    vi.stubGlobal('document', doc)
    ui = mount(ideas())
    const initial = labels()
    await tick()
    expect(labels()).toEqual(initial)
    doc.hidden = false
    doc.dispatchEvent(new Event('visibilitychange'))
    await tick()
    expect(labels()).not.toEqual(initial)
    doc.hidden = true
    doc.dispatchEvent(new Event('visibilitychange'))
    const last = labels()
    await tick()
    expect(labels()).toEqual(last)
  })

  it('keeps two phone ideas still with reduced motion, with more ideas on request', async () => {
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true, addEventListener() {}, removeEventListener() {} } as MediaQueryList)
    ui = mount(ideas(false, false, true))
    const first = labels()
    expect(first).toHaveLength(2)
    await tick()
    expect(labels()).toEqual(first)
    const more = ui.find(n => n.props['aria-haspopup'] === 'dialog')[0]
    ;(more.props.onClick as () => void)()
    await settle()
    expect(ui.text()).toContain('Choose an idea to add it to your draft.')
  })
})

it('keeps every orbital quip in order, once per agent, and starts over after creation', async () => {
  let quips!: ReturnType<typeof useRerollQuips>
  function Greeting() {
    quips = useRerollQuips()
    return null
  }
  ui = mount(<Greeting />)
  let spins = 0
  let last: string | undefined
  for (const [roll, line] of [
    [3, undefined], [4, 'You can rename it later.'],
    [8, "Can't find what you're looking for? Maybe the next spin will be it"],
    [12, 'I guess not lol'], [15, "Ok chill! This thing was vibe coded, don't break it!"],
  ] as const) {
    while (spins < roll) {
      quips.spin()
      spins++
      await settle()
      expect(quips.quip?.text).toBe(spins === roll ? line : last)
    }
    last = line
  }
  quips.spin()
  await settle()
  expect(quips.quip?.id).toBe(4)
  quips.reset()
  await settle()
  expect(quips.quip).toBeNull()
  for (let n = 0; n < 4; n++) quips.spin()
  await settle()
  expect(quips.quip).toEqual({ id: 1, text: 'You can rename it later.' })
})

it('shows ideas on first run and never sends on provider setup, preserving the draft and options until an explicit Send', async () => {
  ready = false
  const draft = { homeName: 'Atlas', homeDraft: 'My notes', homeFiles: [{ name: 'notes.txt' } as File], homeFolder: '/chosen', homeTemplateId: 'template', homeModelId: 'model' }
  useAppStore.setState(draft)
  vi.stubGlobal('getComputedStyle', () => ({ lineHeight: '22px' }))
  const methods = Object.assign(ELEMENT_METHODS, { value: draft.homeDraft, style: {}, setSelectionRange() {} })
  const composer = () => <HomeComposer runtime="local" identity={{ draft: null, current: () => null, renew() {} }} nameSlot={null} onReroll={() => {}} />
  try {
    loadFailed = true
    ui = mount(composer())
    const retry = ui.find(n => n.type === 'button' && n.children.some(c => c.text === 'Retry provider settings'))[0]
    ;(retry.props.onClick as () => void)()
    expect(reload).toHaveBeenCalledOnce()
    loadFailed = false
    ui.rerender(composer())
    expect(ui.text()).toContain('Connect a provider')
    const first = labels()
    await tick()
    expect(labels()).toEqual(first)
    const hide = ui.find(n => n.props['aria-label'] === 'Hide suggestions')[0]
    ;(hide.props.onClick as () => void)()
    await settle()
    expect(labels()).toHaveLength(0)
    const show = ui.find(n => n.type === 'button' && n.children.some(c => c.text === 'Show suggestions'))[0]
    ;(show.props.onClick as () => void)()
    await settle()
    expect(labels()).toEqual(first)
    const input = ui.find(n => n.type === 'textarea')[0]
    ;(input.props.onKeyDown as (e: unknown) => void)({ key: 'Enter', nativeEvent: {}, preventDefault() {} })
    await settle()
    expect(connect).toHaveBeenCalledOnce()
    ready = true
    ui.rerender(composer())
    expect(useAppStore.getState()).toMatchObject(draft)
    expect(create).not.toHaveBeenCalled()

    const idea = ui.find(n => n.type === 'button' && String(n.props.className).startsWith('home-idea '))[0]
    ;(idea.props.onClick as () => void)()
    await settle()
    expect(useAppStore.getState().homeDraft).toMatch(/^My notes\nKeep an index/)
    expect(create).not.toHaveBeenCalled()
    const send = ui.find(n => n.props['aria-label'] === 'Send')[0]
    ;(send.props.onClick as () => void)()
    await settle()
    expect(create).toHaveBeenCalledWith(useAppStore.getState().homeDraft, expect.objectContaining({
      name: 'Atlas', files: draft.homeFiles, folder: '/chosen', modelId: 'model', templateId: 'template', providerId: 'provider'
    }))
  } finally {
    Reflect.deleteProperty(methods, 'value')
    Reflect.deleteProperty(methods, 'style')
    Reflect.deleteProperty(methods, 'setSelectionRange')
  }
})

it('reveals the same open agent without waiting for stats or reopening its file', () => {
  useAppStore.setState({ showHome: true })
  useDocumentStore.getState().setFilePath('/agents/Astrid.adf', 'remote:test')
  const before = useDocumentStore.getState()
  ui = mount(<HomeStatusLine data={{
    quick: null, providerTests: null, agentStats: null, refresh: vi.fn(),
    loading: { quick: true, providerTests: true, agentStats: true, any: true }
  }} />)
  expect(ui.text()).toBe('Back to Astrid')
  ;(ui.find(n => n.type === 'button')[0].props.onClick as () => void)()
  expect(useAppStore.getState().showHome).toBe(false)
  expect(useDocumentStore.getState()).toBe(before)
})
