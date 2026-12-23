import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('electron', () => {
  const dir = join(tmpdir(), `adf-bam-test-${process.pid}`)
  return {
    app: {
      getPath: (_name: string) => dir,
      on: () => {},
      getName: () => 'adf-bam-test',
      getVersion: () => '0.0.0-test',
    },
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: (s: string) => Buffer.from(s, 'utf-8'),
      decryptString: (b: Buffer) => b.toString('utf-8'),
    },
    shell: { openExternal: async () => {} },
    ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
    BrowserWindow: class {},
    dialog: {},
  }
})

import { BackgroundAgentManager } from '../src/main/runtime/background-agent-manager'
import { RuntimeGate } from '../src/main/runtime/runtime-gate'
import { AdfWorkspace } from '../src/main/adf/adf-workspace'
import { createHeadlessAgent, MockLLMProvider } from '../src/main/runtime/headless'
import type { SettingsService } from '../src/main/services/settings.service'

function makeSettings(): SettingsService {
  return {
    get: (_key: string) => undefined,
    getProvider: (id: string) => ({
      id: id || 'mock',
      type: 'anthropic',
      name: 'mock-provider',
      apiKey: 'test-key',
    }),
  } as unknown as SettingsService
}

function createAdfFile(dir: string, name: string): string {
  const filePath = join(dir, `${name}.adf`)
  const created = createHeadlessAgent({
    filePath,
    name,
    provider: new MockLLMProvider(),
    // hibernate: no startup LLM turn, so the stub provider is never invoked
    createOptions: { start_in_state: 'hibernate' },
  })
  created.dispose()
  return filePath
}

const managers: BackgroundAgentManager[] = []

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    try { await manager.stopAll() } catch { /* best effort */ }
    manager.dispose()
  }
  RuntimeGate._resetForTests()
  vi.restoreAllMocks()
})

function makeManager(): BackgroundAgentManager {
  const manager = new BackgroundAgentManager(makeSettings(), '', {})
  managers.push(manager)
  return manager
}

describe('BackgroundAgentManager start races', () => {
  it('coalesces two concurrent startAgent calls on one path into a single instance', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-bam-race-'))
    const filePath = createAdfFile(dir, 'race-agent')
    const manager = makeManager()

    const openSpy = vi.spyOn(AdfWorkspace, 'open')
    let startedEvents = 0
    manager.on('background_agent_event', (event: { type: string }) => {
      if (event.type === 'agent_started') startedEvents++
    })

    // Both calls issued synchronously — the second must join the first's
    // in-flight promise instead of building a second full instance.
    const [first, second] = await Promise.all([
      manager.startAgent(filePath),
      manager.startAgent(filePath),
    ])

    expect(first).toBe(true)
    expect(second).toBe(true)
    expect(manager.getAgentCount()).toBe(1)
    expect(startedEvents).toBe(1)
    // Exactly one workspace open for the agent being started (a second open
    // would mean a second SQLite handle on the same file).
    const agentOpens = openSpy.mock.calls.filter(([p]) => String(p).endsWith('race-agent.adf'))
    expect(agentOpens).toHaveLength(1)

    await manager.stopAgent(filePath)
    expect(manager.getAgentCount()).toBe(0)
  })

  it('a start that finishes during final-teardown stopAll is disposed, not registered, and cannot reopen the gate', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-bam-shutdown-'))
    const filePath = createAdfFile(dir, 'shutdown-agent')
    const manager = makeManager()

    let startedEvents = 0
    manager.on('background_agent_event', (event: { type: string }) => {
      if (event.type === 'agent_started') startedEvents++
    })

    // Start is in flight (suspended at its first await) when stopAll begins
    // teardown synchronously. The finishing start must observe the teardown
    // flag and dispose its just-built agent instead of registering it.
    const startPromise = manager.startAgent(filePath)
    const stopPromise = manager.stopAll({ finalTeardown: true })

    const started = await startPromise
    await stopPromise

    expect(started).toBe(false)
    expect(manager.getAgentCount()).toBe(0)
    expect(manager.hasAgent(filePath)).toBe(false)
    expect(startedEvents).toBe(0)

    // RuntimeGate must stay closed: deliberate-start resume() paths no-op
    // after final teardown, so the killed runtime cannot be reopened mid-quit.
    expect(RuntimeGate.stopped).toBe(true)
    RuntimeGate.resume()
    expect(RuntimeGate.stopped).toBe(true)

    // The agent file remains reopenable (workspace was disposed cleanly).
    const reopened = AdfWorkspace.open(filePath)
    expect(reopened.getAgentConfig().name).toBe('shutdown-agent')
    reopened.dispose()
  })

  it('emergency-stop stopAll (no finalTeardown) disposes racing starts but leaves the gate resumable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-bam-emergency-'))
    const filePath = createAdfFile(dir, 'emergency-agent')
    const manager = makeManager()

    // Same escape race as the final-teardown case: the in-flight start must
    // be disposed instead of registered even without the terminal latch.
    const startPromise = manager.startAgent(filePath)
    const stopPromise = manager.stopAll()

    const started = await startPromise
    await stopPromise

    expect(started).toBe(false)
    expect(manager.getAgentCount()).toBe(0)

    // EMERGENCY_STOP is resumable: the gate is stopped but NOT latched, so a
    // deliberate start re-opens it and agents can start without an app restart.
    expect(RuntimeGate.stopped).toBe(true)
    RuntimeGate.resume()
    expect(RuntimeGate.stopped).toBe(false)

    const restarted = await manager.startAgent(filePath)
    expect(restarted).toBe(true)
    expect(manager.getAgentCount()).toBe(1)
    await manager.stopAgent(filePath)
  })

  // The Kill race: a click that opens a background agent mid-stopAll would
  // take it to the foreground, out of the stop's reach.
  it('a background agent cannot be extracted for the foreground while stopAll stops it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-bam-extract-'))
    const filePath = createAdfFile(dir, 'extract-agent')
    const manager = makeManager()
    expect(await manager.startAgent(filePath)).toBe(true)

    // A start in flight makes stopAll wait before it clears its agents: the
    // window in which extract-agent is still listed but already being stopped.
    const racing = manager.startAgent(createAdfFile(dir, 'racing-agent'))
    const stopPromise = manager.stopAll()
    expect(manager.hasAgent(filePath)).toBe(true)
    expect(manager.extractBackgroundAgent(filePath)).toBeNull()
    await stopPromise
    await racing
    expect(manager.getAgentCount()).toBe(0)
  })

  it('a start that lands during a Kill, after stopAll finished, is refused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-bam-kill-'))
    const filePath = createAdfFile(dir, 'late-agent')
    const manager = makeManager()
    await manager.stopAll()
    const release = RuntimeGate.beginKill()
    try {
      expect(await manager.startAgent(filePath)).toBe(false)
    } finally {
      release()
    }
    expect(manager.getAgentCount()).toBe(0)
  })
})

describe('RuntimeGate during a Kill', () => {
  it('resume() is refused until the Kill releases; the gate then stays stopped until a deliberate start', async () => {
    const release = RuntimeGate.beginKill()
    expect(RuntimeGate.stopped).toBe(true)
    expect(RuntimeGate.killing).toBe(true)
    let settled = false
    void RuntimeGate.whenKillSettled().then(() => { settled = true })

    RuntimeGate.resume()
    expect(RuntimeGate.stopped).toBe(true)

    release()
    release() // a second release is a no-op
    await Promise.resolve()
    expect(settled).toBe(true)
    expect(RuntimeGate.killing).toBe(false)
    expect(RuntimeGate.stopped).toBe(true)

    RuntimeGate.resume()
    expect(RuntimeGate.stopped).toBe(false)
  })

  it('overlapping Kills hold the gate until the last one releases', async () => {
    const first = RuntimeGate.beginKill()
    const second = RuntimeGate.beginKill()
    let settled = false
    void RuntimeGate.whenKillSettled().then(() => { settled = true })
    first()
    await Promise.resolve()
    expect(RuntimeGate.killing).toBe(true)
    expect(settled).toBe(false)
    second()
    await Promise.resolve()
    expect(RuntimeGate.killing).toBe(false)
    expect(settled).toBe(true)
  })

  it('killedSince: a Kill begun after the epoch was taken, even one already over', () => {
    const epoch = RuntimeGate.killEpoch
    expect(RuntimeGate.killedSince(epoch)).toBe(false)
    RuntimeGate.beginKill()()
    expect(RuntimeGate.killedSince(epoch)).toBe(true)
    expect(RuntimeGate.killedSince(RuntimeGate.killEpoch)).toBe(false)
  })
})

describe('BackgroundAgentManager adapter inbound', () => {
  it('announces the inbound without reading the inbox (Studio rereads it on the data-change signal)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-bam-inbound-'))
    const filePath = createAdfFile(dir, 'agent-1')
    const manager = makeManager()
    expect(await manager.startAgent(filePath)).toBe(true)
    const agent = manager.getAgent(filePath)!
    const messageId = agent.workspace.addToInbox({ from: 'telegram:123', content: 'hello team', source: 'telegram', received_at: 1234, status: 'unread' })
    const getInbox = vi.spyOn(agent.workspace, 'getInbox')
    const readInbox = vi.spyOn(agent.workspace, 'readInbox')
    const events: unknown[] = []
    manager.on('adapter_inbound', (event: unknown) => events.push(event))
    agent.adapterManager!.emit('inbound', 'telegram', { sender: '123', payload: 'hello team' }, { inboxId: messageId })
    expect(events).toEqual([expect.objectContaining({ type: 'telegram' })])
    expect(getInbox).not.toHaveBeenCalled()
    expect(readInbox).not.toHaveBeenCalled()
  })
})

describe('BackgroundAgentManager lambda events', () => {
  it('a system-scope lambda and a sys_lambda chain reach the agent bus with its config id', async () => {
    const { CodeSandboxService } = await import('../src/main/runtime/code-sandbox')
    const { getUmbilicalBus } = await import('../src/main/runtime/umbilical-bus')
    const { createDispatch, createEvent } = await import('../src/shared/types/adf-event.types')
    const dir = mkdtempSync(join(tmpdir(), 'adf-bam-bus-'))
    const filePath = createAdfFile(dir, 'bus-agent')
    const ws = AdfWorkspace.open(filePath)
    const config = ws.getAgentConfig()
    for (const name of ['sys_lambda', 'db_execute']) {
      const tool = config.tools.find(t => t.name === name)
      if (tool) Object.assign(tool, { enabled: true, visible: true, restricted: false })
      else config.tools.push({ name, enabled: true, visible: true })
    }
    ws.setAgentConfig(config)
    ws.writeFile('lib/outer.ts', "export async function run() { return await adf.sys_lambda({ source: 'lib/inner.ts:run' }) }")
    ws.writeFile('lib/inner.ts', "export async function run() { await adf.db_execute({ sql: 'CREATE TABLE IF NOT EXISTS local_t (v INTEGER)' }); return 'ok' }")
    const id = config.id
    ws.close()

    const manager = makeManager()
    const sandbox = new CodeSandboxService()
    manager.setCodeSandboxService(sandbox)
    try {
      expect(await manager.startAgent(filePath)).toBe(true)
      const agent = manager.getAgent(filePath)!
      const events: Array<{ type: string; agent_id: string | null; turn_id?: string }> = []
      const unsubscribe = getUmbilicalBus(id)!.subscribe(e => {
        if (e.event_type.startsWith('lambda.') || e.event_type === 'db.write') events.push({ type: e.event_type, agent_id: e.agent_id, turn_id: e.turn_id })
      })
      await agent.assembledAgent.dispatch(createDispatch(createEvent({ type: 'timer', source: 'test', data: {} as never }), { scope: 'system', lambda: 'lib/inner.ts:run' }))
      let calls = 0
      agent.executor.updateProvider({
        name: 'script', modelId: 'script-v1',
        createMessage: async () => (calls++ === 0
          ? { id: 'a', content: [{ type: 'tool_use', id: 'tu1', name: 'sys_lambda', input: { source: 'lib/outer.ts:run' } }], stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } }
          : { id: 'b', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }),
        validateConfig: async () => ({ valid: true }),
      } as never)
      await agent.assembledAgent.dispatch(createDispatch(createEvent({ type: 'chat', source: 'test', data: { message: { seq: 0, role: 'user', content_json: [{ type: 'text', text: 'go' }], created_at: Date.now() } } }), { scope: 'agent' }))
      unsubscribe()
      expect(events.map(e => e.type)).toEqual([
        'lambda.started', 'db.write', 'lambda.completed',
        'lambda.started', 'lambda.started', 'db.write', 'lambda.completed', 'lambda.completed',
      ])
      expect(new Set(events.map(e => e.agent_id))).toEqual(new Set([id]))
      expect(new Set(events.slice(3).map(e => e.turn_id)).size).toBe(1)
      expect(events[3].turn_id).toEqual(expect.any(String))
    } finally {
      sandbox.destroyAll()
    }
  }, 60_000)
})
