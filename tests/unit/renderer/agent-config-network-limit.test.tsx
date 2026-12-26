import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentConfig } from '../../../src/renderer/components/agent/AgentConfig'
import { useAgentStore } from '../../../src/renderer/stores/agent.store'
import { useDocumentStore } from '../../../src/renderer/stores/document.store'
import { DEFAULT_AGENT_CONFIG } from '../../../src/shared/constants/adf-defaults'
import { mount, type Mounted } from './support/host-render'
import { stubPanelWindow } from './support/panel-window'

;(globalThis as { React?: typeof React }).React = React

let form: Mounted
afterEach(() => {
  form?.unmount()
  useAgentStore.getState().reset()
  useDocumentStore.getState().reset()
  vi.unstubAllGlobals()
})

it.each([undefined, { mode: 'offline' }])('offers to run an MCP server on the host only without a network limit: %o', async activeNetwork => {
  stubPanelWindow({
    getSettings: async () => ({ compute: { hostAccessEnabled: false } }),
    computeSetup: async () => ({ success: true, availability: { available: true, prerequisites: [], installMethods: [] } }),
    computeListContainers: async () => ({ containers: [], agents: [{ id: 'ada', name: 'ada', targets: [], activeNetwork }] }),
  })
  const config = { ...structuredClone(DEFAULT_AGENT_CONFIG), id: 'ada', name: 'ada', handle: 'ada', metadata: { created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
    mcp: { servers: [{ name: 'files', transport: 'stdio', command: 'files', run_location: 'host' }] } }
  useDocumentStore.getState().setFilePath('/agents/ada.adf', 'local')
  useAgentStore.getState().setConfig(config as never)
  form = mount(<AgentConfig />)
  await new Promise(r => setTimeout(r, 50))
  const allow = form.find(n => n.type === 'button' && n.children.some(c => c.text === 'Allow'))
  expect(allow).toHaveLength(activeNetwork ? 0 : 1)
  if (activeNetwork) expect(form.text()).toContain('MCP servers run in the agent’s private workspace only')
})

it('offers limited access for an agent, and not in a template', async () => {
  for (const template of [false, true]) {
    stubPanelWindow({ getSettings: async () => ({}), computeSetup: async () => ({ success: false }), computeListContainers: async () => ({ containers: [], agents: [] }) })
    useDocumentStore.getState().setFilePath('/agents/ada.adf', 'local')
    const config = { ...structuredClone(DEFAULT_AGENT_CONFIG), id: 'ada', name: 'ada', handle: 'ada', metadata: { created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' } }
    useAgentStore.getState().setConfig(config as never)
    form = mount(<AgentConfig {...(template ? { template: { value: config, onChange: () => {} } } : {})} />)
    await new Promise(r => setTimeout(r, 50))
    expect(form.text()).toContain('Security level')
    expect(form.text().includes('Limited access Show changes…')).toBe(!template)
    form.unmount()
  }
})
