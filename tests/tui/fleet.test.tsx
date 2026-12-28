import React from 'react'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Text } from 'ink'
import { App } from '../../src/main/tui/app/App'
import { createTheme } from '../../src/main/tui/app/theme'
import { DaemonClient } from '../../src/main/tui/api/client'
import { createTuiStore, type TuiStore } from '../../src/main/tui/state/store'
import { transcriptKey } from '../../src/main/tui/state/types'
import fleet from '../../src/main/tui/views/fleet/index'
import { readFleetData, refreshFleetData } from '../../src/main/tui/views/fleet/data'
import type { ViewDefinition } from '../../src/main/tui/views/types'
import { startMockDaemon, AGENT_1_ID, type MockDaemon } from './fixtures/mock-daemon'
import { createFleetFetch, AGENT_3_ID, type FleetMock } from './fixtures/fleet-mock'
import { renderTui, wrapped, type RenderedTui } from './fixtures/render'

const KEY = { tab: '\t', enter: '\r', esc: '\u001b', down: '\u001b[B', up: '\u001b[A', right: '\u001b[C', left: '\u001b[D' }

// Only the fleet view + a stub chat target, so the tests do not depend on
// other features' in-progress views.
const chatStub: ViewDefinition = {
  id: 'chat',
  title: 'Chat',
  key: '2',
  component: () => <Text>CHAT-STUB</Text>,
}

let mock: MockDaemon
let fleetMock: FleetMock
let store: TuiStore
let ui: RenderedTui | null = null
let tmp: string | null = null

beforeEach(async () => {
  mock = await startMockDaemon({ stepMs: 5 })
})

afterEach(async () => {
  ui?.unmount()
  ui = null
  store?.stop()
  await mock.close()
  if (tmp) rmSync(tmp, { recursive: true, force: true })
  tmp = null
})

async function mount(options: Parameters<typeof createFleetFetch>[1] = {}, size: { columns?: number; rows?: number } = {}) {
  fleetMock = createFleetFetch(mock, options)
  store = createTuiStore({ client: new DaemonClient({ baseUrl: mock.url, fetch: fleetMock.fetch }) })
  ui = renderTui(<App store={store} theme={createTheme({ mono: true })} views={[fleet, chatStub]} builtins={[]} />, { columns: 130, rows: 34, ...size })
  await store.start()
  await until(ui, f => f.includes('consolidator') && f.includes('pid 4242'))
  return ui
}

const NL = String.fromCharCode(10)

/** The text of the review dialog, as one line. */
function reviewText(frame: string, columns: number): string {
  const width = Math.min(columns - 4, 100)
  const left = (columns - width) / 2
  return frame.split(NL).filter(line => line[left] === '│' && line[left + width - 1] === '│').map(line => line.slice(left + 1, left + width - 1)).join(' ').replace(/\s+/g, ' ')
}

function until(tui: RenderedTui, test: string | RegExp | ((frame: string) => boolean), timeoutMs = 3000): Promise<string> {
  return tui.waitFor(test instanceof RegExp ? (f: string) => test.test(f) : test, timeoutMs)
}

/** The sidebar column of a frame (left of the divider). */
function sidebarOf(frame: string): string {
  return frame.split(NL).map(line => line.split('│')[0]).join(NL)
}

async function focusSidebar(tui: RenderedTui) {
  // Focus cycles main → prompt → sidebar.
  await tui.press(KEY.tab)
  await tui.press(KEY.tab)
  expect(store.getState().focus).toBe('sidebar')
}

async function typePrompt(tui: RenderedTui, text: string) {
  store.actions.setFocus('input')
  await new Promise(resolve => setTimeout(resolve, 50))
  await tui.type(text)
  await tui.press(KEY.enter)
}

describe('fleet view', () => {
  it('shows the fleet tree with loops, schedules and badges, and the dashboard', async () => {
    const tui = await mount({ unread: { 'agent-2': 2 } })
    const frame = await until(tui, f => f.includes('in 1h') && f.includes('«2'))
    expect(frame).toContain('FLEET')
    // Tree: agents, their loops, the consolidator's next scheduled run.
    expect(frame).toMatch(/↻consolidator\s+in 1h/)
    expect(frame).toContain('↻researcher')
    expect(frame).toContain('!1')
    // Dashboard: headline, daemon summary, table columns and the selected agent's loops.
    expect(frame).toContain('Fleet  2 agents')
    expect(frame).toContain('pid 4242 up 3h12m')
    expect(frame).toContain('providers 1 (1 keyed)')
    expect(frame).toContain('mesh on :7295')
    for (const col of ['AGENT', 'STATE', 'LOOPS', 'HIL', 'MODEL', 'TIMERS']) expect(frame).toContain(col)
    expect(frame).toContain('mock/mock-model')
    expect(frame).toMatch(/every 1h in 1h/)
    expect(frame).toContain('talks to you (owner thread)')
  })

  it('keeps fleet counts from the current daemon when an old poll completes late', async () => {
    const other = await startMockDaemon()
    const old = createFleetFetch(mock, { unread: { 'agent-1': 8 } })
    const next = createFleetFetch(other, { unread: { 'agent-1': 2 } })
    const entered = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<void>()
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.origin === other.url) return next.fetch(input, init)
      if (url.pathname.endsWith('/inbox')) {
        entered.resolve()
        await pending.promise
      }
      return old.fetch(input, init)
    }
    store = createTuiStore({ client: new DaemonClient({ baseUrl: mock.url, fetch }), live: false })
    ui = renderTui(<App store={store} theme={createTheme({ mono: true })} views={[fleet, chatStub]} builtins={[]} />, { columns: 130, rows: 34 })
    try {
      await store.start()
      const oldRefresh = refreshFleetData(store, AGENT_1_ID)
      await entered.promise
      await store.actions.setDaemonUrl(other.url)
      await ui.waitFor(() => readFleetData(store).agents[AGENT_1_ID]?.unread === 2)
      pending.resolve()
      await oldRefresh
      expect(readFleetData(store).agents[AGENT_1_ID]?.unread).toBe(2)
    } finally {
      pending.resolve()
      await store.close()
      await other.close()
    }
  })

  it('reads token usage only while the fleet table is open, and keeps the last total', async () => {
    const tui = await mount()
    const usageCalls = () => fleetMock.calls.filter(c => c.endsWith('/usage') && c.includes('/agents/')).length
    await until(tui, () => Object.values(readFleetData(store).agents).filter(a => a.usageTotal !== undefined).length === 2)
    store.actions.setView('chat')
    await until(tui, 'CHAT-STUB')
    store.dispatch({ type: 'viewState/set', view: 'fleet.data', value: { ...readFleetData(store), agents: { [AGENT_1_ID]: { usageTotal: 4321, at: 1 } } } })
    const before = usageCalls()
    await refreshFleetData(store)
    expect(usageCalls()).toBe(before)
    expect(readFleetData(store).agents[AGENT_1_ID]).toMatchObject({ usageTotal: 4321, unread: 0 })
    store.actions.setView('fleet')
    await until(tui, () => usageCalls() >= before + 2)
  })

  it('shows a running inner loop with a spinner and counts it as busy', async () => {
    const tui = await mount()
    mock.emit({ event_type: 'agent.state.changed', agent_id: AGENT_1_ID, loop: 'researcher', payload: { state: 'thinking' } })
    const frame = await until(tui, f => f.includes('1 busy') && /↻researcher\s+thinking/.test(f))
    expect(frame).toMatch(/↻ 4 loops \(1 running\)/)
  })

  it('filters the tree by typing and opens a loop chat with Enter', async () => {
    const tui = await mount()
    await focusSidebar(tui)
    await tui.type('res')
    const frame = await until(tui, f => f.includes('› res'))
    expect(sidebarOf(frame)).toContain('↻researcher')
    expect(sidebarOf(frame)).not.toContain('↻consolidator')
    await tui.press(KEY.down)
    await tui.press(KEY.enter)
    await until(tui, 'CHAT-STUB')
    expect(store.getState().activeView).toBe('chat')
    expect(store.getState().selectedLoop[AGENT_1_ID]).toBe('researcher')
    expect(store.getState().focus).toBe('input')
  })

  it('collapses and expands an agent with Left/Right and Space', async () => {
    const tui = await mount()
    await focusSidebar(tui)
    await tui.press(KEY.left)
    let frame = await until(tui, f => !f.includes('↻researcher') || !/↻consolidator\s+in 1h/.test(f))
    // Collapsed agent-1 shows its inner-loop count as a badge.
    expect(frame).toMatch(/agent-1.*↻2/)
    await tui.press(' ')
    frame = await until(tui, f => /↻consolidator\s+in 1h/.test(f))
    expect(frame).toContain('↻researcher')
  })

  it('stops an agent only after confirming, and reports it', async () => {
    const tui = await mount()
    await tui.press('x')
    await until(tui, 'Stop agent')
    await tui.press('n')
    await until(tui, 'Kept agent-1 running')
    expect(fleetMock.calls.some(c => c.startsWith('POST /agents/') && c.endsWith('/stop'))).toBe(false)
    await tui.press('x')
    await until(tui, 'Stop agent')
    await tui.press('y')
    await until(tui, 'Stopped and unloaded agent-1')
    expect(fleetMock.calls).toContain(`POST /agents/${AGENT_1_ID}/stop`)
    const notices = store.getState().transcripts[transcriptKey(AGENT_1_ID, 'main')]?.items.filter(i => i.kind === 'notice') ?? []
    expect(notices.map(n => n.kind === 'notice' ? n.text : '')).toContain('Stopped and unloaded agent-1')
  })

  it('starts an agent and interrupts only the loop that is running', async () => {
    const tui = await mount()
    await tui.press('s')
    await until(tui, 'Started agent-1')
    mock.emit({ event_type: 'agent.state.changed', agent_id: AGENT_1_ID, loop: 'consolidator', payload: { state: 'tool_use' } })
    await until(tui, '1 busy')
    await tui.press('a')
    await until(tui, f => f.includes('Interrupt turn') && f.includes('consolidator? Work'))
    await tui.press('y')
    await until(tui, 'Turn interrupted by you (agent-1 consolidator)')
    expect(fleetMock.calls).toContain(`POST /agents/${AGENT_1_ID}/interrupt?loop=consolidator`)
    expect(fleetMock.calls.some(c => c.includes('/abort'))).toBe(false)
    const items = store.getState().transcripts[transcriptKey(AGENT_1_ID, 'consolidator')]?.items ?? []
    expect(items.some(i => i.kind === 'notice' && i.text.includes('Turn interrupted'))).toBe(true)
  })

  it('cycles the selected loop with Left/Right on the dashboard and opens it with Enter', async () => {
    const tui = await mount()
    await tui.press(KEY.right)
    await until(tui, f => /› ○ ↻consolidator/.test(f))
    expect(store.getState().selectedLoop[AGENT_1_ID]).toBe('consolidator')
    await tui.press(KEY.enter)
    await until(tui, 'CHAT-STUB')
    expect(store.getState().selectedLoop[AGENT_1_ID]).toBe('consolidator')
  })

  it('loads an .adf from the dialog with Tab completion', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'adf-fleet-'))
    mkdirSync(join(tmp, 'agents'))
    writeFileSync(join(tmp, 'agents', 'agent-3.adf'), '')
    const tui = await mount()
    await tui.press('o')
    await until(tui, 'Load agent file')
    // Replace the prefilled directory with the temp dir, then complete.
    await tui.press('\u0015')
    await tui.type(`${tmp}${sep}ag`)
    await tui.press(KEY.tab)
    await until(tui, wrapped(`agents${sep}`))
    await tui.press(KEY.tab)
    await until(tui, wrapped('agent-3.adf'))
    await tui.press('\u0013')
    await until(tui, 'start on')
    await tui.press(KEY.enter)
    await until(tui, 'Loaded agent-3')
    await until(tui, 'Started agent-3')
    expect(fleetMock.calls).toContain('POST /agents/load')
    expect(store.getState().selectedAgentId).toBe(AGENT_3_ID)
    await until(tui, f => f.includes('Fleet  3 agents'))
  }, 10000)

  it('asks before accepting a review when loading', async () => {
    const file = join(tmpdir(), 'agent-3.adf')
    const tui = await mount({ unreviewed: [file] })
    await typePrompt(tui, `/load ${file}`)
    await until(tui, 'Review required')
    await tui.press('y')
    await until(tui, 'Loaded agent-3')
    expect(fleetMock.reviewed.has(file)).toBe(true)
    expect(fleetMock.calls.filter(c => c === 'POST /agents/load').length).toBe(2)
  }, 10000)

  it('shows the review again when the file changed, and accepts only that one', async () => {
    const file = join(tmpdir(), 'agent-3.adf')
    const reviewIdentity = { scenario: 'foreign', needsClaim: true, filePasswordProtected: true }
    const tui = await mount({ unreviewed: [file], changesOnce: true, reviewIdentity })
    await typePrompt(tui, `/load ${file}`)
    await until(tui, f => f.includes('Version 1') && f.includes('It is protected with a file password. Open it in ADF'))
    await tui.press('y')
    await until(tui, f => f.includes('Version 2') && f.includes('after you saw its review'))
    expect(fleetMock.reviewed.has(file)).toBe(false)
    await tui.press('y')
    await until(tui, 'Loaded agent-3')
  }, 10000)

  it.each([
    ['as preselected for an agent to claim', true, [], true],
    ['as it is, when the owner turns it off', true, ['l'], undefined],
    ['off for an own agent', false, [], undefined],
    ['on for an own agent, when the owner turns it on', false, ['l'], true],
  ] as const)('accepts with limited access %s', async (_what, needsClaim, keys, limitAccess) => {
    const file = join(tmpdir(), 'agent-3.adf')
    const tui = await mount({ unreviewed: [file], reviewIdentity: { scenario: needsClaim ? 'foreign' : 'mine', needsClaim }, authorizedFiles: ['lib/job.ts'], limitChanges: ['No access to this computer'] })
    await typePrompt(tui, `/load ${file}`)
    await until(tui, f => f.includes('Authorized code: lib/job.ts') && f.includes('can use tools without asking you'))
    await until(tui, f => f.includes(needsClaim ? 'Limited access: on' : 'Limited access: off') && f.includes('- No access to this computer') === needsClaim)
    for (const key of keys) await tui.press(key)
    await until(tui, limitAccess ? 'Limited access: on' : 'Limited access: off')
    await tui.press('y')
    if (limitAccess) await until(tui, 'with limited access')
    await until(tui, 'Loaded agent-3')
    expect(fleetMock.sent).toEqual([{ filePath: file, digest: 'v1', ...(needsClaim ? { claim: true } : {}), ...(limitAccess ? { limitAccess } : {}) }])
  }, 10000)

  it.each([[80, 24], [60, 20], [50, 16]])('at %i x %i the first screen has the authorized code, the choice and every key', async (columns, rows) => {
    const file = join(tmpdir(), 'agent-3.adf')
    const tui = await mount({
      unreviewed: [file], reviewIdentity: { scenario: 'foreign', needsClaim: true, filePasswordProtected: true, credentialsLocked: true },
      authorizedFiles: Array.from({ length: 12 }, (_, i) => `lib/job-${i}.ts`), limitChanges: Array.from({ length: 40 }, (_, i) => `Change ${i}`),
    })
    await typePrompt(tui, `/load ${file}`)
    await until(tui, 'Review required')
    tui.resize(columns, rows)
    const shown = (frame: string) => reviewText(frame, columns)
    const frame = await until(tui, f => f.split(NL).length <= rows && ['Review required', 'Limited access: on', 'Authorized code: 12 files', 'accept + load', 'back', 'turn limited access off', 'all files', 'scroll'].every(t => shown(f).includes(t)))
    expect(frame.split(NL).at(-1)!.length).toBeLessThanOrEqual(columns)
    expect(frame).toMatch(/╰─+╯/)
    expect(frame).toMatch(/1-\d+ of \d+/)
    await tui.press('l')
    await until(tui, f => shown(f).includes('Limited access: off') && shown(f).includes('turn limited access on'))
  }, 10000)

  it('shows ten authorized files, and all of them on a key', async () => {
    const file = join(tmpdir(), 'agent-3.adf')
    const tui = await mount({ unreviewed: [file], authorizedFiles: Array.from({ length: 12 }, (_, i) => `lib/job-${i}.ts`), limitChanges: [] })
    await typePrompt(tui, `/load ${file}`)
    await until(tui, f => f.includes('and 2 more') && !f.includes('lib/job-11.ts'))
    await tui.press('a')
    await until(tui, f => f.includes('lib/job-11.ts') || f.includes('fewer files'))
    await tui.press('G')
    await until(tui, 'lib/job-11.ts')
  }, 10000)

  it('says when the daemon neither shows authorized code nor offers limited access', async () => {
    const file = join(tmpdir(), 'agent-3.adf')
    const tui = await mount({ unreviewed: [file] })
    await typePrompt(tui, `/load ${file}`)
    const frame = await until(tui, 'This runtime is older')
    expect(frame).not.toContain('turn limited access')
    expect(frame).not.toContain('Limited access: ')
  }, 10000)

  it('says that the choice was reset when the file changed', async () => {
    const file = join(tmpdir(), 'agent-3.adf')
    const tui = await mount({ unreviewed: [file], changesOnce: true, reviewIdentity: { scenario: 'foreign', needsClaim: true }, limitChanges: ['No access to this computer'] })
    await typePrompt(tui, `/load ${file}`)
    await until(tui, 'Limited access: on')
    await tui.press('l')
    await until(tui, 'Limited access: off')
    await tui.press('y')
    await until(tui, f => f.includes('Version 2') && reviewText(f, 130).includes('Your choice of limited access was for the earlier file and was reset.') && f.includes('Limited access: on'))
    expect(fleetMock.reviewed.has(file)).toBe(false)
  }, 10000)

  it('limits an accepted agent after it showed the changes, and stops it first', async () => {
    const tui = await mount({ limitChanges: ['No access to this computer'], limitRemaining: ['Still connects at each start: MCP server web'] })
    await typePrompt(tui, '/limit-access agent-1')
    await until(tui, f => f.includes('- No access to this computer') && f.includes('Still connects at each start: MCP server web') && f.includes('The agent stops first'))
    await tui.press('n')
    expect(fleetMock.sent).toEqual([])
    await typePrompt(tui, '/limit-access agent-1')
    await until(tui, 'stop + limit access')
    await tui.press('y')
    await until(tui, 'has limited access now')
    expect(fleetMock.sent).toHaveLength(1)
    const stopped = fleetMock.calls.findIndex(c => /^POST .*\/(stop|unload)/.test(c))
    expect(stopped).toBeGreaterThan(-1)
    expect(stopped).toBeLessThan(fleetMock.calls.indexOf('POST /agents/limit-access'))
  }, 10000)

  it('claims an accepted agent after it showed the changes, and stops it first', async () => {
    const tui = await mount({ reviewIdentity: { scenario: 'foreign', needsClaim: true }, claimChanges: ['Code no longer authorized: lib/job.ts'] })
    await typePrompt(tui, '/claim agent-1')
    await until(tui, f => f.includes('Claim: agent-1') && f.includes('- Code no longer authorized: lib/job.ts') && f.includes('The agent stops first') && f.includes('stop + claim'))
    await tui.press('n')
    expect(fleetMock.sent).toEqual([])
    await typePrompt(tui, '/claim agent-1')
    await until(tui, 'stop + claim')
    await tui.press('y')
    await until(tui, 'has a new identity under your ownership now')
    expect(fleetMock.sent).toHaveLength(1)
    const stopped = fleetMock.calls.findIndex(c => /^POST .*\/(stop|unload)/.test(c))
    expect(stopped).toBeGreaterThan(-1)
    expect(stopped).toBeLessThan(fleetMock.calls.indexOf('POST /agents/claim'))
  }, 10000)

  it.each([
    ['an own agent', { claimChanges: [] }, 'Nothing to claim: this agent is yours.'],
    ['no keys of a recorded previous owner', { claimChanges: [], reviewIdentity: { scenario: 'foreign', needsClaim: true } }, 'Nothing to claim: this agent has no keys of a recorded previous owner.'],
    ['an older daemon', { reviewIdentity: { scenario: 'foreign', needsClaim: true } }, 'This runtime is older'],
    ['a refusal known in advance', { claimChanges: ['a'], claimRefusal: 'Enter its password first.' }, 'Enter its password first.'],
  ])('/claim changes nothing and says why: %s', async (_what, options, text) => {
    const tui = await mount(options)
    await typePrompt(tui, '/claim agent-1')
    await until(tui, text)
    expect(fleetMock.sent).toEqual([])
    expect(fleetMock.calls.some(c => /^POST .*\/(stop|unload)/.test(c))).toBe(false)
  }, 10000)

  it.each([
    ['/claim', 'stop + claim', undefined, 'agent-1 was started again'],
    ['/limit-access', 'stop + limit access', undefined, 'agent-1 was started again'],
    ['/claim', 'stop + claim', 'No provider.', 'agent-1 is stopped. Starting it again failed: No provider.'],
  ])('%s refused after the stop starts the agent again, or says that it is stopped (%s, %s)', async (command, confirm, refuseStart, text) => {
    const tui = await mount({ claimChanges: ['a'], limitChanges: ['a'], refuseChange: 'Another program writes the file.', refuseStart })
    await typePrompt(tui, `${command} agent-1`)
    await until(tui, confirm)
    await tui.press('y')
    await until(tui, f => f.includes('Another program writes the file.') && f.replace(/\s+/g, ' ').includes(text))
    const order = fleetMock.calls.filter(c => /^POST .*\/(stop|claim|limit-access|start)$/.test(c)).map(c => c.split('/').at(-1))
    expect(order).toEqual(['stop', command.slice(1), 'start'])
  }, 10000)

  it.each([['aborted', { state: 'stopped' }], ['suspended', { state: 'suspended' }], ['in error', { state: 'error' }], ['loaded and not started', { started: false }]])('a claim refused after the stop leaves an agent stopped that was %s', async (_what, before) => {
    Object.assign(mock.agents.get(AGENT_1_ID)!, before)
    const tui = await mount({ claimChanges: ['a'], refuseChange: 'Another program writes the file.' })
    await typePrompt(tui, '/claim agent-1')
    await until(tui, 'stop + claim')
    await tui.press('y')
    await until(tui, f => f.includes('Another program writes the file.') && f.includes('agent-1 is stopped'))
    expect(fleetMock.calls.some(c => c.startsWith('POST') && c.endsWith('/start'))).toBe(false)
  }, 10000)

  it('claims a stopped agent without a stop or a start', async () => {
    mock.folderFiles.push({ filePath: '/agents/agent-9.adf', name: 'agent-9', autostart: false, reviewed: true })
    const tui = await mount({ claimChanges: ['Code no longer authorized: lib/job.ts'] })
    await typePrompt(tui, '/claim agent-9')
    await until(tui, f => f.includes('Claim: agent-9') && !f.includes('The agent stops first'))
    await tui.press('y')
    await until(tui, 'agent-9 has a new identity under your ownership now')
    expect(fleetMock.sent).toEqual([{ filePath: '/agents/agent-9.adf' }])
    expect(fleetMock.calls.some(c => /^POST .*\/(stop|start|unload|load)$/.test(c))).toBe(false)
  }, 10000)

  it.each([[60, 20], [50, 16]])('at %i x %i a review shown again fits, and starts with why', async (columns, rows) => {
    const file = join(tmpdir(), 'agent-3.adf')
    const tui = await mount({
      unreviewed: [file], changesOnce: true, reviewIdentity: { scenario: 'foreign', needsClaim: true },
      authorizedFiles: Array.from({ length: 12 }, (_, i) => `lib/job-${i}.ts`), limitChanges: ['No access to this computer'],
    })
    await typePrompt(tui, `/load ${file}`)
    await until(tui, 'Limited access: on')
    tui.resize(columns, rows)
    await tui.press('l')
    await tui.press('y')
    const frame = await until(tui, f => f.split(NL).length <= rows && ['It changed after you saw its review', 'Limited access: on', 'back', 'all files', 'scroll'].every(t => reviewText(f, columns).includes(t)))
    expect(frame).toMatch(/╰─+╯/)
  }, 10000)

  it.each([[80, 24], [60, 20], [50, 16]])('at %i x %i limiting an agent shows every key', async (columns, rows) => {
    const tui = await mount({ limitChanges: Array.from({ length: 40 }, (_, i) => `Change ${i}`) })
    await typePrompt(tui, '/limit-access agent-1')
    await until(tui, 'stop + limit access')
    tui.resize(columns, rows)
    const frame = await until(tui, f => f.split(NL).length <= rows && ['stop + limit access', 'cancel', 'scroll'].every(t => reviewText(f, columns).includes(t)))
    expect(frame).toMatch(/╰─+╯/)
  }, 10000)

  it('shows what remains when nothing is left to change, and asks nothing', async () => {
    const tui = await mount({ limitChanges: [], limitRemaining: ['Still connects at each start: MCP server web'] })
    await typePrompt(tui, '/limit-access agent-1')
    const frame = await until(tui, f => f.includes('Nothing to change') && f.includes('Still connects at each start: MCP server web') && f.includes('close'))
    expect(frame).not.toContain('stop + limit access')
    expect(frame).not.toContain('The agent stops first')
    await tui.press(KEY.enter)
    await until(tui, f => !f.includes('Nothing to change'))
    expect(fleetMock.sent).toEqual([])
    expect(fleetMock.calls.some(c => /^POST .*\/(stop|unload)/.test(c))).toBe(false)
  }, 10000)

  it('says that it waits when the daemon does', async () => {
    const tui = await mount({ limitChanges: ['No access to this computer'], limitDelayMs: 2500 })
    await typePrompt(tui, '/limit-access agent-1')
    await until(tui, 'stop + limit access')
    await tui.press('y')
    await until(tui, 'Waiting for agent-1')
    await until(tui, f => f.includes('has limited access now') && !f.includes('Waiting for agent-1'))
  }, 10000)

  it('says what claiming does before it accepts, and loads nothing when the daemon refuses', async () => {
    const file = join(tmpdir(), 'agent-3.adf')
    const reviewIdentity = { scenario: 'foreign', needsClaim: true, credentialsLocked: true, sharePasswordSet: false }
    const tui = await mount({ unreviewed: [file], reviewIdentity, refuseAccept: 'Set up your owner identity first.' })
    await typePrompt(tui, `/load ${file}`)
    const plain = (f: string) => f.replace(/[│\s]+/g, ' ')
    await until(tui, f => plain(f).includes('Claiming gives this agent a fresh identity under your ownership.') && plain(f).includes('claiming clears them'))
    await tui.press('y')
    await until(tui, f => plain(f).includes('Set up your owner identity first.'))
    expect(fleetMock.reviewed.has(file)).toBe(false)
    expect(fleetMock.calls.filter(c => c === 'POST /agents/load').length).toBe(1)
  }, 10000)

  it('switches to an agent loop with /switch (fuzzy) and runs autostart from tracked directories', async () => {
    const tui = await mount({ trackedDirectories: ['/agents'] })
    await typePrompt(tui, '/switch ag1/consolidator')
    await until(tui, 'CHAT-STUB')
    expect(store.getState().selectedAgentId).toBe(AGENT_1_ID)
    expect(store.getState().selectedLoop[AGENT_1_ID]).toBe('consolidator')

    store.actions.setView('fleet')
    await typePrompt(tui, '/switch agent-1/nope')
    await until(tui, 'has no loop "nope"')

    await typePrompt(tui, '/autostart')
    await until(tui, 'Autostart')
    await tui.press('y')
    await until(tui, 'Autostart: scanned 2, started 0')
  }, 15000)

  it('drops low-priority columns in a narrow terminal', async () => {
    const tui = await mount({}, { columns: 80, rows: 24 })
    const frame = tui.lastFrame()
    expect(frame).toContain('AGENT')
    expect(frame).not.toContain('MESH')
  })
})

void React
