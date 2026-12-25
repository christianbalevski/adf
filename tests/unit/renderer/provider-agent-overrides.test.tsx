import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { mount, type HostNode, type Mounted } from './support/host-render'

;(globalThis as { React?: typeof React }).React = React

const problem = "ADF can't show this agent's settings for the provider: one of them has the wrong type."
const provider = { id: 'p', type: 'openai', name: 'P', baseUrl: '', apiKey: '', defaultModel: 'm' }
const file = (name: string, more: object) => ({ filePath: `/agents/${name}.adf`, fileName: `${name}.adf`, hasCredentials: false, populatedKeys: [], ...more })

let ui: Mounted | undefined
afterEach(() => { ui?.unmount(); ui = undefined; vi.unstubAllGlobals() })

const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 0)) }
const textOf = (n: HostNode): string => n.type === '#text' ? n.text ?? '' : n.children.map(textOf).join('')
const row = async (name: string) => {
  const button = ui!.find(n => n.type === 'button' && textOf(n).includes(name))[0]
  ;(button.props.onClick as () => void)()
  await settle()
}

it('a copy that cannot be shown cannot be edited or saved over either', async () => {
  const api = {
    listProviderCredentialFiles: async () => ({ files: [file('odd', { problem }), file('good', { providerConfig: { defaultModel: 'own' } })] }),
    getProviderCredentials: vi.fn(async () => ({ credentials: {}, providerConfig: { defaultModel: 'own' } })),
    getTrackedDirectories: async () => ({ directories: [] }),
  }
  vi.stubGlobal('window', { location: { search: '' }, adfApi: api, addEventListener() {}, removeEventListener() {} })
  const { ProviderAgentOverrides } = await import('../../../src/renderer/components/providers/ProviderAgentOverrides')
  ui = mount(<ProviderAgentOverrides provider={provider as never} />)
  await settle()
  expect(ui.text()).toContain("Can't be shown")
  expect(ui.text()).not.toContain(problem)

  await row('odd')
  expect(ui.text().split(problem)).toHaveLength(2)
  expect(api.getProviderCredentials).not.toHaveBeenCalled()
  expect(ui.find(n => n.type === 'input')).toEqual([])
  expect(ui.find(n => n.type === 'button' && textOf(n) === 'Save to agent')).toEqual([])

  await row('good')
  expect(api.getProviderCredentials).toHaveBeenCalledWith({ filePath: '/agents/good.adf', providerId: 'p' })
  expect(ui.find(n => n.type === 'button' && textOf(n) === 'Save to agent')).toHaveLength(1)
})
