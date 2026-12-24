/**
 * Daemon-mode registration against the channel map (design D2, §12 item 1):
 * every invoke and send channel has a handler, and every push channel has a
 * bridge mapping.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('electron', async () => (await import('./daemon-mode-electron')).electronStub.module)

import { electronStub, helpLabels } from './daemon-mode-electron'
import { createFakeClientSession, createFakeDaemon } from './daemon-mode-fakes'
import { CHANNEL_MAP, type ChannelEntry, type MappedChannel } from '../../src/main/backend/channel-map'
import { IPC } from '../../src/shared/constants/ipc-channels'
import { REGISTERED_OUTSIDE, registerDaemonModeHandlers, type DaemonModeHandle } from '../../src/main/backend/daemon-mode'
import { DAEMON_MODE_HANDLERS, DAEMON_MODE_SEND_HANDLERS } from '../../src/main/backend/daemon-mode/handlers'
import { FRAME_CHANNELS, PUSH_TOPICS } from '../../src/main/backend/daemon-mode/event-bridge'

const entries = Object.entries(CHANNEL_MAP) as Array<[MappedChannel, ChannelEntry]>
const BASE = 'http://127.0.0.1:47385'
const TOKEN = 'a'.repeat(43)

let dir: string
let handle: DaemonModeHandle
const daemon = createFakeDaemon(BASE)
const session = createFakeClientSession()
const logs: string[] = []
// Boot records Studio as a lease-registry client (not a runtime host), so `adf daemon start` does not refuse it.
const clientRegistrations: unknown[][] = []
const log = { log: (m: string) => { logs.push(m) }, warn: (m: string) => { logs.push(m) }, error: (m: string) => { logs.push(m) } }

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'adf-daemon-mode-'))
  daemon.routes.set('GET /agents', () => [])
  daemon.routes.set('GET /approvals', () => ({ pending: [], history: [] }))
  handle = registerDaemonModeHandlers({
    mode: 'local',
    userDataDir: dir,
    connect: async () => ({ baseUrl: BASE, logFile: join(dir, 'logs', 'adf-daemon.log'), description: 'the fake daemon', source: { token: () => TOKEN } }),
    leases: { registerClient: async (...args) => { clientRegistrations.push(args) } },
    fetch: daemon.fetch,
    createSession: () => session,
    log,
  })
  expect(await handle.ready).toBe(true)
})

afterAll(async () => {
  await handle.shutdown()
  rmSync(dir, { recursive: true, force: true })
})

describe('daemon-mode boot', () => {
  it('registers Studio as a local lease-registry client, not a runtime host; the daemon URL once connected (W4-A)', () => {
    expect(clientRegistrations[0]).toEqual(['local', expect.objectContaining({ settingsPath: join(dir, 'adf-settings.json') })])
    expect(clientRegistrations[0][1]).not.toHaveProperty('controlUrl')
    expect(clientRegistrations.at(-1)).toEqual(['local', expect.objectContaining({ settingsPath: join(dir, 'adf-settings.json'), controlUrl: BASE })])
  })
})

describe('daemon-mode handler registration (D2)', () => {
  it('registers every invoke and send channel except those registered outside the backend', () => {
    const missing: string[] = []
    for (const [channel, entry] of entries) {
      const outside = REGISTERED_OUTSIDE.includes(channel)
      if (entry.kind === 'invoke') {
        if (outside) expect(electronStub.handlers.has(channel), `${channel} is registered in main/index.ts`).toBe(false)
        else if (!electronStub.handlers.has(channel)) missing.push(channel)
      }
      if (entry.kind === 'send' && !electronStub.listeners.has(channel)) missing.push(channel)
    }
    expect(missing).toEqual([])
    // Every proxied and remote-variant channel in particular.
    for (const [channel, entry] of entries) {
      if ((entry.class === 'proxied' || entry.class === 'remote-variant' || entry.class === 'remote-unsupported') && entry.kind === 'invoke') {
        expect(electronStub.handlers.has(channel), channel).toBe(true)
      }
    }
  })

  it('every REGISTERED_OUTSIDE channel is a local invoke channel', () => {
    for (const channel of REGISTERED_OUTSIDE) {
      expect(CHANNEL_MAP[channel].class).toBe('local')
      expect(CHANNEL_MAP[channel].kind).toBe('invoke')
    }
  })

  it('has a handler for every invoke and send channel, and only for those', () => {
    // A channel without a handler is not registered: a call of it would only reject.
    const wanted = entries.filter(([channel, e]) => (e.kind === 'invoke' || e.kind === 'send') && !REGISTERED_OUTSIDE.includes(channel)).map(([channel]) => channel)
    const missing = wanted.filter((channel) => !(CHANNEL_MAP[channel].kind === 'invoke' ? DAEMON_MODE_HANDLERS : DAEMON_MODE_SEND_HANDLERS)[channel])
    expect(missing).toEqual([])
    expect([...handle.registered].sort()).toEqual([...wanted].sort())
    for (const channel of Object.keys(DAEMON_MODE_HANDLERS) as MappedChannel[]) {
      expect(CHANNEL_MAP[channel].kind, channel).toBe('invoke')
      expect(REGISTERED_OUTSIDE.includes(channel), channel).toBe(false)
    }
    for (const channel of Object.keys(DAEMON_MODE_SEND_HANDLERS) as MappedChannel[]) {
      expect(CHANNEL_MAP[channel].kind, channel).toBe('send')
    }
  })

  it('every push channel the map feeds from the client stream has a bridge mapping', () => {
    const topicChannels = new Map(Object.entries(PUSH_TOPICS).map(([topic, route]) => [`push:${topic}`, route.channel]))
    for (const [channel, entry] of entries) {
      if (entry.kind !== 'push' || entry.class === 'local') continue
      expect(entry.frame, channel).toBeTruthy()
      if (entry.frame === 'executor' || entry.frame === 'host') {
        expect((FRAME_CHANNELS as readonly string[]).includes(channel), channel).toBe(true)
      } else {
        expect(topicChannels.get(entry.frame!), `${channel} ← ${entry.frame}`).toBe(channel)
      }
    }
    // And every topic route names a push channel of the map with that frame.
    for (const [topic, route] of Object.entries(PUSH_TOPICS)) {
      if (route.focusedAgentEvent) continue
      // Topics with no Studio push run an action or name why there is none.
      if (route.channel === null) {
        expect(route.action ?? route.none, topic).toBeTruthy()
        continue
      }
      const entry = CHANNEL_MAP[route.channel as MappedChannel]
      expect(entry.kind, topic).toBe('push')
      expect(entry.frame, topic).toBe(`push:${topic}`)
    }
  })

  it('adds "Open Daemon Log" to the Help menu', () => {
    expect(helpLabels(electronStub)).toEqual(['Keyboard Shortcuts', 'ADF Studio Documentation', '<separator>', 'Open Daemon Log'])
  })

  it('local handlers answer without the daemon', async () => {
    expect(electronStub.handlers.get(IPC.APP_GET_VERSION)!({})).toBe('9.9.9')
    electronStub.handlers.get(IPC.APP_SET_BADGE_COUNT)!({}, -2)
    expect(electronStub.calls.at(-1)).toEqual({ api: 'app.setBadgeCount', args: [0] })
    expect(await electronStub.handlers.get(IPC.DOC_SET_CHAT)!({})).toEqual({ success: true })
    expect(await electronStub.handlers.get(IPC.IDENTITY_PASSWORD_SET)!({})).toMatchObject({ success: false })
  })

  it('sends the daemon token in requests and never logs it', async () => {
    await electronStub.handlers.get(IPC.APPROVALS_LIST)!({})
    const approvals = daemon.requests.filter((r) => r.path === '/approvals')
    expect(approvals.length).toBeGreaterThan(0)
    expect(approvals.every((r) => r.auth === `Bearer ${TOKEN}`)).toBe(true)
    expect(logs.join('\n')).not.toContain(TOKEN)
  })

  it('SETTINGS_SET splits the patch: backend keys to PATCH /settings, client keys to studio-client-settings.json', async () => {
    daemon.routes.set('PATCH /settings', ({ body }) => ({ settings: body }))
    daemon.routes.set('GET /settings', () => ({ filePath: 'x', settings: { meshEnabled: true, theme: 'light', providers: [] } }))
    expect(await electronStub.handlers.get(IPC.SETTINGS_SET)!({}, { theme: 'dark', meshEnabled: true })).toEqual({ success: true })
    const patch = daemon.requests.filter((r) => r.method === 'PATCH' && r.path === '/settings').at(-1)
    expect(patch?.body).toEqual({ meshEnabled: true })
    await handle.clientSettings.flush()
    const view = await electronStub.handlers.get(IPC.SETTINGS_GET)!({}) as Record<string, unknown>
    expect(view.theme).toBe('dark')
    expect(view.meshEnabled).toBe(true)
  })

  it('SETTINGS_SET fails when an older runtime ignored a revoke or an approval', async () => {
    const stored = { hostApproved: ['a'] }
    daemon.routes.set('PATCH /settings', ({ body }) => ({ settings: { compute: { ...stored, ...(body as { compute: object }).compute } } }))
    const set = (hostApprovals: object) => electronStub.handlers.get(IPC.SETTINGS_SET)!({}, { compute: { hostApprovals } })
    expect(await set({ a: null })).toEqual({ success: false, error: expect.stringMatching(/^Still approved for the host: a\..*older version/) })
    expect(await set({ b: { source: 'npm:b' } })).toEqual({ success: false, error: expect.stringMatching(/^Not approved for the host: b\./) })
    expect(await set({ gone: null })).toEqual({ success: true })
  })

  it('SETTINGS_SET merges runtimeFleet per runtime and per field: an entry main moved, and fields not saved, stay (multi-runtime.md §17)', async () => {
    handle.clientSettings.set('runtimeFleet', {
      'remote:host-1': { fleetGroups: { team: ['/srv/agent-1.adf'] } },
      'remote:host-2': { fleetGroups: { ops: ['/srv/agent-2.adf'] }, fleetMapState: { savedAt: 1 } },
    })
    expect(await electronStub.handlers.get(IPC.SETTINGS_SET)!({}, { runtimeFleet: { 'remote:host-2': { fleetGroups: {} } } })).toEqual({ success: true })
    expect(handle.clientSettings.get('runtimeFleet')).toEqual({
      'remote:host-1': { fleetGroups: { team: ['/srv/agent-1.adf'] } },
      'remote:host-2': { fleetGroups: {}, fleetMapState: { savedAt: 1 } },
    })
    await handle.clientSettings.flush()
  })

  it('subscription usage on a runtime that predates the routes answers nothing to show, not an IPC error', async () => {
    // The fake daemon has no subscription-usage routes: the framework 404 an older remote sends.
    expect(await electronStub.handlers.get(IPC.SUBSCRIPTION_USAGE_GET)!({})).toBeNull()
    expect(await electronStub.handlers.get(IPC.SUBSCRIPTION_USAGE_REFRESH)!({}, { auto: true })).toBeNull()
    expect(await electronStub.handlers.get(IPC.SUBSCRIPTION_USAGE_HISTORY)!({}, {})).toEqual([])
  })

  it('TOOLS_DESCRIPTIONS folds the tools of the open agent into the daemon catalog', async () => {
    const AGENT = '5f1d7a3e-2c4b-4e8a-9b6d-0a1b2c3d4e01'
    daemon.routes.set('GET /agents', () => [{ id: AGENT, filePath: join(dir, 'agent-1.adf'), name: 'agent-1', autostart: false }])
    daemon.routes.set(`GET /agents/${AGENT}/status`, () => ({ id: AGENT, filePath: join(dir, 'agent-1.adf'), name: 'agent-1', autostart: false, runtimeState: 'idle', targetState: null, loopCount: 0 }))
    daemon.routes.set('GET /files/agent', () => ({ filePath: join(dir, 'agent-1.adf'), agentId: AGENT, loaded: true, tracked: false }))
    daemon.routes.set(`GET /agents/${AGENT}/identity/password`, () => ({ agentId: AGENT, needsPassword: false, unlocked: false }))
    daemon.routes.set('GET /runtime/tools/descriptions', () => ({ fs_read: { name: 'fs_read', description: 'built-in', input_schema: {} } }))
    daemon.routes.set(`GET /agents/${AGENT}/tools`, () => ({ agentId: AGENT, tools: [
      { name: 'fs_read', description: 'agent copy', schema: { type: 'object' } },
      { name: 'mcp_acme_search', description: 'Search', schema: { type: 'object', properties: { q: { type: 'string' } } } },
      { name: 'declared_only', description: '', schema: {} },
    ] }))
    expect(await electronStub.handlers.get(IPC.FILE_OPEN)!({}, { filePath: join(dir, 'agent-1.adf') })).toEqual({ success: true, filePath: join(dir, 'agent-1.adf'), agentWasRunning: true })
    expect(await electronStub.handlers.get(IPC.TOOLS_DESCRIPTIONS)!({})).toEqual({
      fs_read: { name: 'fs_read', description: 'built-in', input_schema: {} },
      mcp_acme_search: { name: 'mcp_acme_search', description: 'Search', input_schema: { type: 'object', properties: { q: { type: 'string' } } } },
    })
    await electronStub.handlers.get(IPC.FILE_CLOSE)!({})
  })
})

describe('daemon-mode handlers: review fixes', () => {
  const AGENT = '5f1d7a3e-2c4b-4e8a-9b6d-0a1b2c3d4e01'

  it('AGENT_INVOKE ends with a visible error when the daemon does not come back', async () => {
    daemon.routes.set('GET /files/agent', () => ({ filePath: join(dir, 'agent-1.adf'), agentId: AGENT, loaded: true, tracked: false }))
    daemon.routes.set(`GET /agents/${AGENT}/status`, () => ({ id: AGENT, filePath: join(dir, 'agent-1.adf'), name: 'agent-1', autostart: false, runtimeState: 'idle', targetState: null, loopCount: 0 }))
    daemon.routes.set(`GET /agents/${AGENT}/identity/password`, () => ({ agentId: AGENT, needsPassword: false, unlocked: false }))
    daemon.routes.set(`POST /agents/${AGENT}/chat`, () => ({ status: 202, body: { accepted: true, turnId: 'turn_lost' } }))
    await electronStub.handlers.get(IPC.FILE_OPEN)!({}, { filePath: join(dir, 'agent-1.adf') })
    const result = Promise.resolve(electronStub.handlers.get(IPC.AGENT_INVOKE)!({}, { userMessage: 'hi' }))
    await new Promise((r) => setTimeout(r, 20))
    handle.bridge.failTurns('disconnected')
    expect(await result).toEqual({ success: false, accepted: true, error: expect.stringContaining('connection to the ADF daemon was lost') })
    await electronStub.handlers.get(IPC.FILE_CLOSE)!({})
  })

  it('AGENT_INVOKE: a chat the daemon took and lost ends in the chat; a refused one is only answered', async () => {
    daemon.routes.set('GET /files/agent', () => ({ filePath: join(dir, 'agent-1.adf'), agentId: AGENT, loaded: true, tracked: false }))
    daemon.routes.set(`GET /agents/${AGENT}/status`, () => ({ id: AGENT, filePath: join(dir, 'agent-1.adf'), name: 'agent-1', autostart: false, runtimeState: 'idle', targetState: null, loopCount: 0 }))
    daemon.routes.set(`GET /agents/${AGENT}/identity/password`, () => ({ agentId: AGENT, needsPassword: false, unlocked: false }))
    await electronStub.handlers.get(IPC.FILE_OPEN)!({}, { filePath: join(dir, 'agent-1.adf') })
    const agentEvents = () => electronStub.pushes.filter((p) => p.channel === IPC.AGENT_EVENT).map((p) => p.args[0] as { type: string; payload: { error?: string; state?: string }; loop?: string })

    // The stream away past the grace period, the daemon alive: no error; on reconnect the agent's real state ends the spinner.
    daemon.routes.set(`POST /agents/${AGENT}/chat`, () => ({ status: 202, body: { accepted: true, turnId: 'turn_lost' } }))
    electronStub.pushes.length = 0
    const lost = Promise.resolve(electronStub.handlers.get(IPC.AGENT_INVOKE)!({}, { userMessage: 'hi' }))
    await new Promise((r) => setTimeout(r, 20))
    handle.bridge.failTurns('disconnected')
    // The chat route took it: accepted, so the renderer's queue never sends it again.
    expect(await lost).toEqual({ success: false, accepted: true, error: expect.stringContaining('connection to the ADF daemon was lost') })
    expect(agentEvents()).toEqual([])
    handle.connection.markDisconnected('stream ended')
    handle.connection.markConnected()
    await vi.waitFor(() => expect(agentEvents()).toEqual([{ type: 'state_changed', payload: { state: 'idle' }, timestamp: expect.any(Number) }]))

    // A busy agent at the reconnect: nothing pushed (its own events end the chat).
    daemon.routes.set(`GET /agents/${AGENT}/status`, () => ({ id: AGENT, filePath: join(dir, 'agent-1.adf'), name: 'agent-1', autostart: false, runtimeState: 'thinking', targetState: null, loopCount: 0 }))
    electronStub.pushes.length = 0
    const busy = Promise.resolve(electronStub.handlers.get(IPC.AGENT_INVOKE)!({}, { userMessage: 'hi' }))
    await new Promise((r) => setTimeout(r, 20))
    handle.bridge.failTurns('disconnected')
    await busy
    handle.connection.markDisconnected('stream ended')
    handle.connection.markConnected()
    await new Promise((r) => setTimeout(r, 30))
    expect(agentEvents()).toEqual([])
    daemon.routes.set(`GET /agents/${AGENT}/status`, () => ({ id: AGENT, filePath: join(dir, 'agent-1.adf'), name: 'agent-1', autostart: false, runtimeState: 'idle', targetState: null, loopCount: 0 }))

    // The daemon's process exited (local mode exit path): exactly one error, then idle.
    electronStub.pushes.length = 0
    const exited = Promise.resolve(electronStub.handlers.get(IPC.AGENT_INVOKE)!({}, { userMessage: 'hi' }))
    await new Promise((r) => setTimeout(r, 20))
    handle.bridge.failTurns('exited')
    expect(await exited).toEqual({ success: false, accepted: true, code: 'daemon_exited', error: expect.stringContaining('The ADF daemon exited while the message waited') })
    expect(agentEvents()).toEqual([
      { type: 'error', payload: { error: expect.stringContaining('The ADF daemon exited while the message waited') }, timestamp: expect.any(Number) },
      { type: 'state_changed', payload: { state: 'idle' }, timestamp: expect.any(Number) },
    ])

    // Over the chat route's body limit (a daemon of another build): the error names the limit; on a side loop, the loop's events.
    daemon.routes.set(`POST /agents/${AGENT}/chat`, () => ({ status: 413, body: { statusCode: 413, code: 'FST_ERR_CTP_BODY_TOO_LARGE', error: 'Payload Too Large', message: 'Request body is too large' } }))
    electronStub.pushes.length = 0
    const content = [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }]
    const big = await electronStub.handlers.get(IPC.AGENT_INVOKE)!({}, { content, loop: 'reflection' }) as { success: boolean; error: string }
    expect(big.success).toBe(false)
    expect(big.error).toMatch(/^This message is too large to send: 0\.0 MB encoded; the ADF daemon accepts at most 128 MB per chat message/)
    // Refused: answered only (the renderer shows it; no idle that a queue would read as a turn end).
    expect(agentEvents()).toEqual([])

    // Not running: refused before anything is sent, shown the same way.
    daemon.routes.set(`GET /agents/${AGENT}/status`, () => ({ status: 404, body: { error: 'Unknown agent' } }))
    electronStub.pushes.length = 0
    expect(await electronStub.handlers.get(IPC.AGENT_INVOKE)!({}, { userMessage: 'hi' })).toEqual({ success: false, error: 'Agent not running' })
    expect(agentEvents()).toEqual([])
    await electronStub.handlers.get(IPC.FILE_CLOSE)!({})
  })

  it('W2-A routes: DOC_GET_BATCH and DOC_GET_HEADER in the renderer\'s shape; AGENT_INVOKE sends content blocks as they are', async () => {
    daemon.routes.set('GET /files/agent', () => ({ filePath: join(dir, 'agent-1.adf'), agentId: AGENT, loaded: true, tracked: false }))
    daemon.routes.set(`GET /agents/${AGENT}/status`, () => ({ id: AGENT, filePath: join(dir, 'agent-1.adf'), name: 'agent-1', autostart: false, runtimeState: 'idle', targetState: null, loopCount: 0 }))
    daemon.routes.set(`GET /agents/${AGENT}/identity/password`, () => ({ agentId: AGENT, needsPassword: false, unlocked: false }))
    const header = { agentId: AGENT, document: '# doc', agentConfig: { id: AGENT, name: 'agent-1' }, statusText: 'busy' }
    daemon.routes.set(`GET /agents/${AGENT}/header`, () => header)
    daemon.routes.set(`GET /agents/${AGENT}/batch`, () => ({ ...header, lastTokens: { input: 5 }, contextBaseline: 42, chat: { version: 1, uiLog: [{ role: 'user' }], llmMessages: [], earlierCount: 3, total: 4 } }))
    daemon.routes.set(`POST /agents/${AGENT}/chat`, () => ({ status: 202, body: { accepted: true, turnId: 'turn_blocks' } }))
    await electronStub.handlers.get(IPC.FILE_OPEN)!({}, { filePath: join(dir, 'agent-1.adf') })
    expect(await electronStub.handlers.get(IPC.DOC_GET_HEADER)!({})).toEqual({ document: '# doc', agentConfig: header.agentConfig, statusText: 'busy' })
    expect(await electronStub.handlers.get(IPC.DOC_GET_BATCH)!({})).toEqual({
      document: '# doc', agentConfig: header.agentConfig, lastTokens: { input: 5 }, contextBaseline: 42, statusText: 'busy',
      chat: { version: 1, uiLog: [{ role: 'user' }], llmMessages: [], earlierCount: 3 },
    })
    const content = [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }]
    const result = Promise.resolve(electronStub.handlers.get(IPC.AGENT_INVOKE)!({}, { content, userMessage: 'ignored' }))
    await new Promise((r) => setTimeout(r, 20))
    expect(daemon.requests.filter((r) => r.path === `/agents/${AGENT}/chat` && r.method === 'POST').at(-1)?.body).toEqual({ content, echoed: true })
    handle.bridge.failTurns('disconnected')
    await result
    await electronStub.handlers.get(IPC.FILE_CLOSE)!({})
  })

  it('BACKGROUND_AGENT_STATUS lists the running agents but the open one', async () => {
    const ID9 = '5f1d7a3e-2c4b-4e8a-9b6d-0a1b2c3d4e09'
    daemon.routes.set('GET /agents', () => [{ id: ID9, filePath: join(dir, 'agent-9.adf'), name: 'agent-9', handle: 'agent-9', autostart: false }])
    daemon.routes.set(`GET /agents/${ID9}/status`, () => ({ id: ID9, filePath: join(dir, 'agent-9.adf'), name: 'agent-9', handle: 'agent-9', autostart: false, runtimeState: 'idle', targetState: null, loopCount: 0, running: true }))
    electronStub.pushes.length = 0
    expect(await electronStub.handlers.get(IPC.BACKGROUND_AGENT_STATUS)!({})).toEqual({
      agents: [{ filePath: join(dir, 'agent-9.adf'), handle: 'agent-9', state: 'idle', activeLoops: 0 }],
      starting: [],
    })
    // Listed by the answer: no agent_started batch is pushed for it.
    await new Promise((r) => setTimeout(r, 10))
    expect(electronStub.pushes.find((p) => p.channel === IPC.BACKGROUND_AGENT_EVENT_BATCH)).toBeUndefined()
  })
})
