/** Settings > Agent templates: what a re-read of the open template does to an edit. */
import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentTemplatesTab } from '../../../src/renderer/components/settings/AgentTemplatesTab'
import { mount, settle, type HostNode, type Mounted } from './support/host-render'
import { stubPanelWindow } from './support/panel-window'

;(globalThis as { React?: typeof React }).React = React

// The template's agent settings have their own tests.
vi.mock('../../../src/renderer/components/agent/AgentConfig', () => ({ AgentConfig: () => null }))
vi.mock('../../../src/renderer/components/settings/AgentNetworkEditor', () => ({ AgentNetworkEditor: () => null }))

let ui: Mounted
afterEach(() => { ui?.unmount(); vi.unstubAllGlobals() })

const textOf = (node: HostNode): string => (node.text ?? '') + node.children.map(textOf).join('')
const soul = () => ui.find((n) => n.props['aria-label'] === 'soul.md')[0]

/** The page with a template open, its soul.md reading "one"; `change` reports a change made elsewhere, `answer` the next read. */
async function openTemplate() {
  const changed: Array<() => void> = []
  const reads: Array<(answer: unknown) => void> = []
  stubPanelWindow({
    listTemplates: async () => ({ templates: [{ id: 'team', name: 'Team', reviewed: true }], folder: '/templates', defaultId: 'team', migrated: null }),
    getTemplateContents: () => new Promise((resolve) => { reads.push(resolve) }),
    onTemplatesChanged: (cb: () => void) => { changed.push(cb); return () => {} },
  })
  ui = mount(<AgentTemplatesTab providers={[]} defaultProviderId={undefined} onOpenProviders={() => {}} />)
  await settle()
  const [row] = ui.find((n) => n.type === 'button' && textOf(n).includes('Team'))
  ;(row.props.onClick as () => void)()
  const answer = async (text: string) => {
    expect(reads).toHaveLength(1)
    reads.shift()!({ success: true, contents: { config: {}, files: { readme: '', mind: '', soul: text }, extra: [], network: { mode: 'unlimited' } } })
    await settle()
  }
  await answer('one')
  return { answer, change: () => { for (const cb of changed) cb() } }
}

it('shows a change made elsewhere', async () => {
  const { answer, change } = await openTemplate()
  change()
  await answer('two')
  expect(soul().props.value).toBe('two')
  expect(ui.errors).toEqual([])
})

it('keeps text typed while a change made elsewhere is read', async () => {
  const { answer, change } = await openTemplate()
  change()
  ;(soul().props.onChange as (e: unknown) => void)({ target: { value: 'one, edited' } })
  await answer('two')
  expect(soul().props.value).toBe('one, edited')
})
