import React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BrowserPushStatus } from '../../../src/shared/push-alerts'
import { BrowserNotifications } from '../../../src/renderer/components/settings/BrowserNotifications'
import { installBrowserSessionControls } from '../../../src/renderer/utils/browser-session'
import { mount, type Mounted } from './support/host-render'

;(globalThis as { React?: typeof React }).React = React

const off: BrowserPushStatus = { publicKey: 'BA', enabled: false, approvals: true, questions: true, finished: true, previews: false }
let mounted: Mounted | undefined
let uninstall = () => {}
beforeEach(() => {
  vi.stubGlobal('window', { adfApi: { platform: 'web' }, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), addEventListener() {}, removeEventListener() {} })
})
afterEach(() => { mounted?.unmount(); mounted = undefined; uninstall(); vi.unstubAllGlobals() })

const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 0)) }
const switches = () => mounted!.find(n => n.props.role === 'switch')
const labels = () => switches().map(n => n.props['aria-label'])

it('shows one switch per alert kind while push is on, and changes only that one', async () => {
  let status = off
  const push = vi.fn(async (action: string, choices?: object) => {
    status = { ...status, ...choices, ...(action === 'enable' ? { enabled: true } : {}) }
    return status
  })
  uninstall = installBrowserSessionControls({ busy: false, signOut: async () => {}, push })
  mounted = mount(<BrowserNotifications />)
  await settle()
  expect(labels()).toEqual([])
  const enable = mounted.find(n => n.type === 'button')[0]
  ;(enable.props.onClick as () => void)()
  await settle()
  expect(labels()).toEqual(['Approvals', 'Questions', 'Finished turns', 'Lock screen previews'])
  ;(switches()[1].props.onClick as () => void)()
  await settle()
  expect(push).toHaveBeenLastCalledWith('choose', { questions: false })
  expect(switches().map(n => n.props['aria-checked'])).toEqual([true, false, true, false])
})

it('answers a tap at once, keeps a quick second tap and takes back a change that was not saved', async () => {
  const waiting: { choices: object; done: (value: BrowserPushStatus) => void; fail: (cause: Error) => void }[] = []
  const push = vi.fn((action: string, choices?: object) => action === 'choose'
    ? new Promise<BrowserPushStatus>((done, fail) => waiting.push({ choices: choices!, done, fail }))
    : Promise.resolve({ ...off, enabled: true }))
  uninstall = installBrowserSessionControls({ busy: false, signOut: async () => {}, push })
  mounted = mount(<BrowserNotifications />)
  await settle()
  const states = () => switches().map(n => n.props['aria-checked'])
  const tap = (index: number) => (switches()[index].props.onClick as () => void)()
  tap(0); tap(1)
  await settle()
  expect(states()).toEqual([false, false, true, false])
  expect(switches().some(n => n.props.disabled)).toBe(false)
  waiting[0].fail(new Error('Offline'))
  await settle()
  waiting[1].done({ ...off, enabled: true, questions: false })
  await settle()
  expect(waiting.map(w => w.choices)).toEqual([{ approvals: false }, { questions: false }])
  expect(states()).toEqual([true, false, true, false])
  expect(mounted.text()).toContain('Offline')
  // The same switch twice: saved in tap order, and nothing saved shows what the daemon still has.
  tap(0); await settle(); tap(0)
  await settle()
  expect(states()[0]).toBe(true)
  expect(waiting).toHaveLength(3)
  waiting[2].fail(new Error('Offline'))
  await settle()
  expect(waiting[3].choices).toEqual({ approvals: true })
  waiting[3].fail(new Error('Offline'))
  await settle()
  expect(states()).toEqual([true, false, true, false])
  // Push was turned off in another tab.
  tap(2)
  await settle()
  waiting[4].done(off)
  await settle()
  expect(states()).toEqual([])
})
