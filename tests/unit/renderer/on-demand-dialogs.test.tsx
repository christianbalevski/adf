/**
 * AppShell's rarely used dialogs load when they are asked for. The review of
 * an agent is a safety gate: while its code loads, and if it never does, a
 * modal blocks the window and nothing is accepted, claimed or started.
 */
import React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentConfigSummary } from '../../../src/shared/types/ipc.types'
import { ELEMENT_METHODS, mount, type HostNode, type Mounted } from './support/host-render'
import { stubPanelWindow } from './support/panel-window'

;(globalThis as { React?: typeof React }).React = React

const summary: AgentConfigSummary = {
  name: 'agent-1', description: '', computeTier: 'host', autostart: false,
  identity: { agentDid: null, fileOwnerDid: null, ownerIsYou: true, scenario: 'mine', needsClaim: false, sharePasswordSet: false, credentialsLocked: false, filePasswordProtected: false, seedUnavailable: false },
  tools: [], mcpServers: [], triggers: [], codeExecution: false, messaging: { mode: 'proactive' },
  network: { wsConnections: [], serving: null, adapters: [] }, security: { tableProtections: [] },
}
const COMMON = '../../../src/renderer/components/common'
const NAMES = ['AgentReviewDialog', 'OwnerMismatchDialog', 'ProviderSetupDialog', 'ShareAgentDialog'] as const
const settle = () => new Promise((r) => setTimeout(r, 20))
let asked: string[]
let calls: string[]
let accepted: unknown[]
let shown: number
let ui: Mounted

/** Mount the dialogs; each chunk arrives when `arrive` is called, or fails when `fail` is. */
async function page() {
  vi.resetModules()
  let arrive!: () => void
  let fail!: () => void
  let network!: Promise<void>
  const connect = () => {
    network = new Promise<void>((resolve, reject) => { arrive = resolve; fail = () => reject(new Error('Failed to fetch dynamically imported module')) })
    network.catch(() => {})
  }
  connect()
  for (const name of NAMES) {
    vi.doMock(`${COMMON}/${name}`, async (importOriginal) => { asked.push(name); await network; return importOriginal() })
  }
  const { OnDemandDialogs } = await import('../../../src/renderer/components/common/OnDemandDialogs')
  const { useAppStore } = await import('../../../src/renderer/stores/app.store')
  const { useDocumentStore } = await import('../../../src/renderer/stores/document.store')
  useDocumentStore.getState().setFilePath('/agents/agent-1.adf', 'local')
  ui = mount(<OnDemandDialogs />)
  return { app: useAppStore, doc: useDocumentStore, arrive: () => arrive(), fail: () => fail(), connect }
}
const dialogs = () => ui.find((n) => n.type === 'dialog')
const close = (dialog: HostNode) => (dialog.props.onClose as () => void)()
const textOf = (n: HostNode): string => n.text ?? n.children.map(textOf).join('')
const button = (label: string) => ui.find((n) => n.type === 'button' && textOf(n).includes(label))[0]

beforeEach(() => {
  asked = []
  calls = []
  accepted = []
  shown = 0
  const call = (name: string, answer: unknown) => async (arg: unknown) => { calls.push(name); if (name === 'accept') accepted.push(arg); return answer }
  stubPanelWindow({
    acceptAgentReview: call('accept', { success: false, error: 'refused' }), acceptTemplateReview: call('accept template', { success: false }),
    claimAgent: call('claim', { success: false }), startAgent: call('start', { success: false }), closeFile: call('close', undefined),
    checkAgentReview: async () => ({ needsReview: true, configSummary: summary }), getSettings: async () => ({ providers: [] }),
  })
  vi.spyOn(ELEMENT_METHODS, 'showModal').mockImplementation(() => { shown++ })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { ui.unmount(); for (const name of NAMES) vi.doUnmock(`${COMMON}/${name}`); vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('loads no dialog before one is asked for, and only that one', async () => {
  const { app, arrive } = await page()
  await settle()
  expect(asked).toEqual([])
  expect(dialogs()).toEqual([])
  app.getState().openShareDialog('/agents/agent-1.adf')
  arrive()
  await vi.waitFor(() => expect(ui.text()).toContain('Agent only'), 10_000)
  expect(asked).toEqual(['ShareAgentDialog'])
  expect(ui.errors).toEqual([])
}, 30_000)

it('blocks the window while the review loads, then reviews the file it was opened for', async () => {
  const { app, doc, arrive } = await page()
  app.getState().setAgentReviewDialog(true, summary)
  await vi.waitFor(() => expect(ui.text()).toContain('Loading…'))
  // An effect makes the dialog modal, after its text is there.
  await vi.waitFor(() => expect(shown).toBe(1))
  expect(dialogs()).toHaveLength(1)
  expect(button('Accept')).toBeUndefined()
  // Another file takes its place while the code is on its way.
  doc.getState().setFilePath('/agents/agent-2.adf', 'local')
  arrive()
  await vi.waitFor(() => expect(ui.text()).toContain('Reject & Close'), 10_000)
  expect(dialogs()).toHaveLength(1)
  await vi.waitFor(() => expect(shown).toBe(2))
  expect(calls).toEqual([])
  ;(button('Accept').props.onClick as (e: unknown) => void)({ detail: 1 })
  await vi.waitFor(() => expect(accepted).toHaveLength(1))
  expect(accepted[0]).toMatchObject({ expectedPath: '/agents/agent-1.adf' })
  expect(ui.errors).toEqual([])
}, 30_000)

it('accepts and starts nothing when the review cannot load', async () => {
  const { app, fail } = await page()
  fail()
  app.getState().setAgentReviewDialog(true, summary)
  await vi.waitFor(() => expect(ui.text()).toContain('could not load'))
  expect(dialogs()).toHaveLength(1)
  // Closing it and loading it again are the only controls there are.
  expect(ui.find((n) => n.type === 'button').map((n) => n.props['aria-label'] ?? textOf(n))).toEqual(['Close', 'Retry'])
  close(dialogs()[0])
  await settle()
  expect(app.getState()).toMatchObject({ agentReviewDialogOpen: false, agentNeedsReview: true })

  const done = vi.fn()
  app.getState().openTemplateReview('template-1', summary, done)
  await settle()
  expect(ui.text()).toContain('could not load')
  close(dialogs()[0])
  // The element's close event after the store closed it.
  close(dialogs()[0])
  expect(done.mock.calls).toEqual([[false]])
  expect(calls).toEqual([])
}, 30_000)

it('an owner question and a provider request that cannot load end as a cancel', async () => {
  const { app, fail } = await page()
  fail()
  app.getState().setOwnerMismatchDialogOpen(true, 'did:key:other')
  await vi.waitFor(() => expect(ui.text()).toContain('could not load'))
  close(dialogs()[0])
  close(dialogs()[0])
  await vi.waitFor(() => expect(calls).toEqual(['close']))
  expect(app.getState().ownerMismatchDialogOpen).toBe(false)

  const provider = app.getState().connectProvider('no_provider', null)
  await vi.waitFor(() => expect(dialogs()).toHaveLength(2))
  close(dialogs()[1])
  expect(await provider).toBeNull()
  expect(calls).toEqual(['close'])
}, 30_000)

it('a review that could not load loads on Retry, and only then can be accepted', async () => {
  const { app, arrive, fail, connect } = await page()
  fail()
  app.getState().setAgentReviewDialog(true, summary)
  await vi.waitFor(() => expect(ui.text()).toContain('could not load'))
  connect()
  ;(button('Retry').props.onClick as () => void)()
  await vi.waitFor(() => expect(ui.text()).toContain('Loading…'))
  expect(button('Accept')).toBeUndefined()
  arrive()
  await vi.waitFor(() => expect(ui.text()).toContain('Reject & Close'), 10_000)
  expect(calls).toEqual([])
  ;(button('Accept').props.onClick as (e: unknown) => void)({ detail: 1 })
  await vi.waitFor(() => expect(accepted).toHaveLength(1))
  expect(accepted[0]).toMatchObject({ expectedPath: '/agents/agent-1.adf' })
}, 30_000)
