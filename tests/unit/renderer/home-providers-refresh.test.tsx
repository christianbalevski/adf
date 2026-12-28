import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { HomeProvidersProvider, useHomeProviders, type HomeProviders } from '../../../src/renderer/components/home/HomeProviders'
import { mount, type Mounted } from './support/host-render'
import { stubPanelWindow } from './support/panel-window'

;(globalThis as { React?: typeof React }).React = React

let ui: Mounted
let home: HomeProviders
const Probe = () => { home = useHomeProviders(); return null }

afterEach(() => {
  ui.unmount()
  vi.unstubAllGlobals()
})

const settings = { providers: [{ id: 'p', type: 'anthropic', name: 'A', apiKey: 'x', defaultModel: 'm' }], defaultProviderId: 'p' }

it('reports a failed first load, and keeps a loaded list when a refresh on focus fails', async () => {
  const getSettings = vi.fn(async (): Promise<unknown> => { throw new Error('no network') })
  const fire = stubPanelWindow({ getSettings, testProvider: async () => ({ status: 'ok' }) })
  ui = mount(<HomeProvidersProvider><Probe /></HomeProvidersProvider>)
  await vi.waitFor(() => expect(home.loadFailed).toBe(true))

  getSettings.mockResolvedValueOnce(settings)
  fire('focus')
  await vi.waitFor(() => expect(home.selectedReady).toBe(true))
  expect(home.loadFailed).toBe(false)

  const calls = getSettings.mock.calls.length
  fire('focus')
  await vi.waitFor(() => expect(getSettings.mock.calls.length).toBeGreaterThan(calls))
  await new Promise(done => setTimeout(done, 20))
  expect(home).toMatchObject({ loadFailed: false, selectedReady: true })
})
