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
