/** /compute through the mounted terminal app: the same commands as `adf compute`. */
import React from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { App } from '../../src/main/tui/app/App'
import { createTheme } from '../../src/main/tui/app/theme'
import { DaemonClient } from '../../src/main/tui/api/client'
import { createTuiStore, type TuiStore } from '../../src/main/tui/state/store'
import { readRuntimeState } from '../../src/main/tui/views/runtime/state'
import { REPORTS } from '../../src/main/tui/commands/builtin/reports'
import { runtimeCommands } from '../../src/main/tui/views/runtime/commands'
import { COMPUTE_COMMANDS, COMPUTE_HELP } from '../../src/main/cli/compute'
import { enteredNetwork } from '../../src/main/services/network-rules'
import { POLICY_DEFAULTS } from '../../src/shared/utils/compute-policy'
import { AGENT_1_ID, startMockDaemon, type MockDaemon } from './fixtures/mock-daemon'
import { createInspectFixture } from './fixtures/inspect-daemon'
import { renderTui, wrapped, type RenderedTui } from './fixtures/render'

const PROBLEM = "This agent's config can't be read: it is nested more than 200 levels deep."
let mock: MockDaemon
let store: TuiStore
let tui: RenderedTui
let writes: Array<{ path: string; body: unknown }>
let names: { agent: string }
let limit: { mode: 'offline' } | undefined
let unreadable: Array<{ name: string; filePath: string; problem: string }> | undefined
const INSTALL = 'winget install --exact --id RedHat.Podman --accept-package-agreements --accept-source-agreements'

beforeEach(async () => {
  mock = await startMockDaemon({ stepMs: 5 })
  writes = []
  limit = undefined
  unreadable = undefined
  names = { agent: 'agent-1' }
  const next = createInspectFixture(mock.url).fetch
  const answers: Record<string, unknown> = {
    '/compute/status': { status: 'running', containerName: 'adf-mcp' },
    '/compute/users': { users: { 'adf-mcp': ['Studio pid 42'] } },
    '/settings/compute': { value: { executionTargets: [{ id: 't1', name: 'Build box', alias: 'docker-build', engine: 'docker', kind: 'local-container', containerRef: 'build', workdir: '/w' }] } },
    '/compute/containers': {
      containers: [{ id: 'c1', name: 'adf-mcp', scope: 'shared', managed: true, running: true, status: 'Up', state: 'running', image: 'node' }],
      agents: [{ id: AGENT_1_ID, get name() { return names.agent }, get templateNetwork() { return limit }, ownModelSetup: true, workspace: 'adf-mcp', targets: ['shared', 't1'], locked: false, host: false, closed: false }], policy: POLICY_DEFAULTS,
      get unreadableAgents() { return unreadable },
    },
  }
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input)
    const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } })
    if (init?.method === 'PUT' && pathname === '/settings/compute') {
      const body = JSON.parse(String(init.body))
      writes.push({ path: pathname, body })
      return json(body)
    }
    if (pathname === '/compute/network/check') {
      try { return json(enteredNetwork(JSON.parse(String(init!.body)))) } catch (err) { return new Response(JSON.stringify({ error: (err as Error).message }), { status: 400 }) }
    }
    if (init?.method === 'POST' && pathname.includes('/compute/')) {
      const body = JSON.parse(String(init.body)) as { step?: string }
      if (body.step !== 'check') writes.push({ path: pathname, body })
      return json(pathname === '/compute/setup'
        ? { success: true, availability: { available: false, prerequisites: [], installMethods: [{ label: 'winget', command: INSTALL, autoRunnable: true }] } }
        : { success: true, transfer: { from: 'vfs', to: 'docker-build', dest_path: 'in/a b.md' } })
    }
    return pathname in answers ? json(answers[pathname]) : next(input, init)
  }
  store = createTuiStore({ client: new DaemonClient({ baseUrl: mock.url, fetch }) })
  tui = renderTui(<App store={store} theme={createTheme({ mono: true })} />, { columns: 80, rows: 30 })
  await store.start()
  await tui.waitFor(() => store.getState().agentOrder.length > 0)
})

afterEach(async () => { tui.unmount(); store.stop(); await mock.close() })

async function slash(command: string) {
  store.actions.prefillPrompt('')
  await tui.waitFor(() => store.getState().focus === 'input')
  await tui.type(command)
  await tui.press('\r')
}
const output = () => readRuntimeState(store.getState()).computeOutput

describe('/compute', () => {
  it('lists an agent whose config cannot be read, with the reason, next to the others', async () => {
    unreadable = [{ name: 'deep', filePath: '/agents/deep.adf', problem: PROBLEM }]
    await slash('/compute agents')
    await tui.waitFor(() => !!output()?.includes('deep'))
    expect(output()).toContain('agent-1')
    expect(output()).toContain(`deep  ${PROBLEM}`)
    const { lines } = await REPORTS.compute.load(store.client, store.getState())
    expect(JSON.stringify(lines)).toContain(`deep: ${PROBLEM}`)
  }, 15000)

  it('confirms an agent allowlist and shows when it takes effect', async () => {
    const command = `/compute network ${AGENT_1_ID} allowlist example.org`
    await slash(command)
    await tui.waitFor('--yes')
    expect(writes).toEqual([])
    await slash(command + ' --yes')
    await tui.waitFor('restartRequired')
    expect(output()).toContain('This agent has its own provider key or parameters; they keep working.')
    expect(writes).toEqual([{ path: '/settings/compute', body: { value: { networkEdit: {
      agentId: AGENT_1_ID, rule: { mode: 'allowlist', domains: ['example.org'] },
    } } } }])
  }, 15000)

  it('names a wrong site before it asks for --yes', async () => {
    await slash(`/compute network ${AGENT_1_ID} allowlist https://example.org`)
    await tui.waitFor('is not a site')
    expect(output()).not.toContain('--yes')
    expect(writes).toEqual([])
  }, 15000)

  it('lifts a limit only after saying what that allows', async () => {
    limit = { mode: 'offline' }
    await slash(`/compute network ${AGENT_1_ID} unlimited`)
    await tui.waitFor('--yes')
    expect(output()).toContain('agent-1 will have no network limit. This opens any address that this runtime allows')
    expect(writes).toEqual([])
    await slash(`/compute network ${AGENT_1_ID} unlimited --yes`)
    await tui.waitFor('restartRequired')
    expect(writes).toEqual([{ path: '/settings/compute', body: { value: { networkEdit: { agentId: AGENT_1_ID, rule: { mode: 'unlimited' } } } } }])
  }, 15000)

  it('copies a file to a named target, with quoted names', async () => {
    await slash('/compute cp agent-1 "vfs:notes/a b.md" "Build box:in/"')
    await tui.waitFor('dest_path')
    expect(writes).toEqual([{ path: `/agents/${AGENT_1_ID}/compute/transfer`, body: { from: 'vfs', to: 'docker-build', path: 'notes/a b.md', save_as: 'in/a b.md' } }])
  }, 15000)

  it('shows the whole install command at 80 columns, and runs it only with --yes', async () => {
    await slash('/compute setup install')
    // Without the fleet list, which stands left of each wrapped line.
    await tui.waitFor((frame) => wrapped('--accept-source-agreements')(frame.replace(/^[^│\n]*│/gm, '')))
    await tui.waitFor('Repeat with --yes to confirm.')
    expect(output()).toContain(INSTALL)
    expect(writes).toEqual([])
    await slash('/compute setup install --yes')
    await tui.waitFor(() => writes.length > 0)
    expect(writes).toEqual([{ path: '/compute/setup', body: { step: 'install', installCommand: INSTALL } }])
  }, 15000)

  it('names the command as typed here in help and refusals', async () => {
    await slash('/compute cp agent-1 vfs:a')
    await tui.waitFor('Use /compute cp AGENT')
    await slash('/compute help')
    await tui.waitFor('/compute status')
    expect(output()).toBe(COMPUTE_HELP.replaceAll('adf compute', '/compute'))
    // Wrapped, not cut: the end of a line longer than the terminal is there.
    await tui.waitFor(wrapped('or leave it empty to keep the path.'))
  }, 15000)

  it('the Compute page lists environments with their agents and other users', async () => {
    tui.resize(130, 36)
    await slash('/compute')
    const frame = await tui.waitFor('Environments (2)')
    expect(frame).toMatch(/adf-mcp\s+running\s+agent-1\s+Studio pid 42/)
    expect(frame).toContain('Bridge')
    expect(frame).toMatch(/docker-build\s+unknown\s+agent-1/)
  }, 15000)

  it('prints no terminal sequence from a stored name, on the page or in a result', async () => {
    tui.resize(130, 36)
    names.agent = 'agent-1\u001b]0;x\u0007\u009b31m\u202e'
    await slash('/compute')
    expect(await tui.waitFor('Environments (2)')).toMatch(/adf-mcp\s+running\s+agent-1\s+Studio pid 42/)
    expect(JSON.stringify(readRuntimeState(store.getState()))).not.toMatch(/\\u001b|\\u0007|[\u009b\u202e]/)
    await slash('/compute agents')
    await tui.waitFor(() => !!output()?.includes('agent-1'))
    expect(output()).toBe('agent-1  ' + AGENT_1_ID + '  running  adf-mcp  shared, docker-build')
  }, 15000)

  it('completes its first word', () => {
    const command = runtimeCommands.commands?.find(c => c.name === 'compute')
    expect(command?.complete?.('st', {} as never)).toEqual(['status', 'start', 'stop'])
    expect(command?.args).toBe(`[${COMPUTE_COMMANDS.join('|')}]`)
  })
})
