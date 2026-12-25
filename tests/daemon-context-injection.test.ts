/**
 * Context written by code (`loop_inject`) and by the skill catalog reaches the
 * clients of the daemon live: one executor frame per row, in the row's loop,
 * reading as the row reads from history, and nothing on the umbilical.
 */
import { AgentNetworks } from '../src/main/services/agent-network'
import { mkdtempSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => {
  const dir = join(process.env.ADF_USER_DATA_DIR ?? '.', 'electron')
  return {
    app: { getPath: () => dir, on: () => {}, getName: () => 'adf-context-injection', getVersion: () => '0.0.0-test' },
    safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s, 'utf-8'), decryptString: (b: Buffer) => b.toString('utf-8') },
    shell: { openExternal: async () => {} },
    ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
    BrowserWindow: class {},
    dialog: {},
  }
})

import { ClientSessionRegistry, wireRuntimeToClientSessions, type ClientFrame, type ClientStreamSink } from '../src/main/daemon/client-sessions'
import { DaemonEventBus } from '../src/main/daemon/event-bus'
import { AgentRuntimeBuilder } from '../src/main/runtime/agent-runtime-builder'
import type { AssembledAgent } from '../src/main/runtime/assemble-agent'
import { CodeSandboxService } from '../src/main/runtime/code-sandbox'
import { registerDaemonEventBus } from '../src/main/runtime/emit-umbilical'
import { createHeadlessAgent, MockLLMProvider } from '../src/main/runtime/headless'
import { RuntimeService } from '../src/main/runtime/runtime-service'
import type { LLMProvider } from '../src/main/providers/provider.interface'
import type { AgentConfig } from '../src/shared/types/adf-v02.types'
import { createDispatch, createEvent } from '../src/shared/types/adf-event.types'
import { classifyInjectedText } from '../src/shared/utils/loop-parser'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

const tick = () => new Promise((resolve) => setTimeout(resolve, 20))

interface Injected { loop: string; seq: number; content: string; stripped: string | undefined }

async function setup(opts: { config?: (c: AgentConfig) => AgentConfig; files?: Record<string, string>; onModelCall?: () => Promise<void> } = {}) {
  const dir = realpathSync.native(mkdtempSync(join(process.env.ADF_USER_DATA_DIR!, 'ctx-')))
  const seeded = createHeadlessAgent({ networks: new AgentNetworks(), filePath: join(dir, 'agent-1.adf'), name: 'agent-1', provider: new MockLLMProvider() })
  const config = seeded.workspace.getAgentConfig()
  for (const [path, text] of Object.entries(opts.files ?? {})) seeded.workspace.writeFile(path, text)
  seeded.workspace.setAgentConfig(opts.config ? opts.config(config) : config)
  seeded.dispose()

  const provider: LLMProvider = {
    name: 'stub', modelId: 'stub-model',
    createMessage: async () => {
      await opts.onModelCall?.()
      return { id: 'r', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }
    },
    validateConfig: async () => ({ valid: true }),
  }
  const bus = new DaemonEventBus(2000)
  registerDaemonEventBus(bus)
  const umbilical: string[] = []
  bus.subscribe((e) => umbilical.push(JSON.stringify(e.event)))

  const sandbox = new CodeSandboxService()
  const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false, providerFactory: () => provider, agentRuntimeBuilder: new AgentRuntimeBuilder({ networks: new AgentNetworks(), codeSandboxService: sandbox }) })
  let agent!: AssembledAgent<'daemon'>
  runtime.on('agent-loaded', (e) => { agent = e.agent as AssembledAgent<'daemon'> })
  const sessions = new ClientSessionRegistry({ log: () => {} })
  const unwire = wireRuntimeToClientSessions(sessions, runtime)
  const ref = await runtime.loadAgent(join(dir, 'agent-1.adf'))
  cleanups.push(async () => {
    await runtime.unloadAgent(ref.id, { mode: 'immediate' })
    unwire()
    sessions.dispose()
  })
  await runtime.createAgentLoop(ref.id, { name: 'critic', goal: 'review', tools: [] } as never)

  let text = ''
  const sink = { write: (chunk: string) => { text += chunk; return true }, destroy: () => {}, on: () => sink, once: () => sink, off: () => sink, removeListener: () => sink } as unknown as ClientStreamSink
  const { sessionId } = sessions.create({ client: 'test', version: '1' })
  sessions.setFocus(sessionId, ref.id)
  sessions.attach(sessionId, sink, {})

  /** The loop_inject frames the focused client got, in order. */
  const live = async (): Promise<Injected[]> => {
    await tick()
    return text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)) as ClientFrame)
      .filter((f): f is Extract<ClientFrame, { kind: 'executor' }> => f.kind === 'executor' && f.event.type === 'context_injected')
      .map((f) => ({ loop: f.event.loop ?? 'main', stripped: f.stripped, ...(f.event.payload as { seq: number; content: string }) }))
      .filter((p) => p.content.includes('loop_inject=v2'))
      .map(({ loop, seq, content, stripped }) => ({ loop, seq, content, stripped }))
  }
  /** What a reload of `loop` shows for the injected rows. */
  const history = (loop: string) => (runtime.getAgentChat(ref.id, 200, loop).chatHistory!.uiLog as Array<{ content: string; metadata: Record<string, unknown> }>)
    .filter((e) => e.metadata?.category === 'injected').map((e) => ({ content: e.content, metadata: e.metadata }))
  const asCards = (rows: Injected[]) => rows.map((r) => {
    const read = classifyInjectedText(r.content)!
    return { content: read.content, metadata: { seq: r.seq, ...read.metadata } }
  })
  const chat = () => agent.dispatch(createDispatch(
    createEvent({ type: 'chat', source: 'test', data: { message: { seq: 0, role: 'user', content_json: [{ type: 'text', text: 'hi' }], created_at: Date.now() } } }), { scope: 'agent' }))
  return { runtime, ref, agent, live, history, asCards, chat, umbilical }
}

const skill = (name: string) => `---\nname: ${name}\ndescription: The ${name} skill.\n---\n\n# ${name}\n`

describe('live context injections', () => {
  it('idle agent: main and side loop rows arrive once, in their loop, as history shows them', async () => {
    const f = await setup()
    await f.agent.adfCallHandler!.handleCall('loop_inject', { content: 'PRIVATE one', category: 'notes', key: 'k' })
    await f.agent.adfCallHandler!.handleCall('loop_inject', { content: 'PRIVATE two', category: 'notes', key: 'k' })
    expect(await f.agent.loopPool.getRuntime('critic')!.callHandler!.handleCall('loop_inject', { content: 'PRIVATE side', category: 'notes' })).not.toHaveProperty('error')
    const rows = await f.live()
    expect(rows.map((r) => r.loop)).toEqual(['main', 'main', 'critic'])
    expect(f.asCards(rows.filter((r) => r.loop === 'main'))).toEqual(f.history('main'))
    expect(f.asCards(rows.filter((r) => r.loop === 'critic'))).toEqual(f.history('critic'))
    // The session is empty here; the next turn delivers the queue and emits nothing more.
    await f.chat()
    expect(await f.live()).toHaveLength(3)
    // External subscribers get neither the content nor a new event.
    expect(f.umbilical.filter((e) => e.includes('PRIVATE') || (e.includes('context.injected') && e.includes('notes')))).toEqual([])
  })

  it('a skill catalog update is shown live', async () => {
    const f = await setup()
    f.agent.workspace.writeFile('skills/alpha/SKILL.md', skill('alpha'))
    f.agent.workspace.refreshSkillIndex()
    const rows = await f.live()
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.at(-1)!.content).toContain('alpha')
    expect(f.asCards(rows)).toEqual(f.history('main'))
    expect(f.umbilical.filter((e) => e.includes('context.injected') && e.includes('skills_registry'))).toEqual([])
  })

  it('mid-turn: one event, before the turn ends, and none when the queue drains', async () => {
    let inject: (() => Promise<unknown>) | null = null
    const f = await setup({ onModelCall: async () => { const run = inject; inject = null; await run?.() } })
    inject = () => f.agent.adfCallHandler!.handleCall('loop_inject', { content: 'mid', category: 'notes' })
    await f.chat()
    expect(await f.live()).toHaveLength(1)
    await f.chat()
    expect(await f.live()).toHaveLength(1)
    expect(f.asCards(await f.live())).toEqual(f.history('main'))
  })

  it('a pre-LLM hook\'s injection is shown', async () => {
    const f = await setup({
      files: { 'lib/hook.js': 'export async function run(input) { await adf.loop_inject({ content: "from hook", category: "notes" }); return input.request }' },
      config: (c) => ({ ...c, pre_llm_hook: { source: 'lib/hook.js:run', scope: 'main' } }) as AgentConfig,
    })
    await f.chat()
    const rows = await f.live()
    expect(rows.map((r) => r.content)).toEqual([expect.stringContaining('from hook')])
    expect(f.asCards(rows)).toEqual(f.history('main'))
  }, 30_000)

  it('a client that throws on the event does not fail the injection', async () => {
    const f = await setup()
    f.runtime.on('agent-event', ({ event }) => { if (event.type === 'context_injected') throw new Error('listener failed') })
    const result = await f.agent.adfCallHandler!.handleCall('loop_inject', { content: 'kept' })
    expect(result.error).toBeUndefined()
    f.agent.workspace.writeFile('skills/beta/SKILL.md', skill('beta'))
    f.agent.workspace.refreshSkillIndex()
    expect(f.history('main').some((e) => e.content.includes('beta'))).toBe(true)
    expect(f.agent.session.peekPendingContextInjections().map((i) => i.category)).toEqual(['loop_inject', 'skills_registry'])
    f.runtime.removeAllListeners('agent-event')
  })
})
