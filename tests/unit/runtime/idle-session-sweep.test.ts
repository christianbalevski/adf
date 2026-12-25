/**
 * RuntimeService drops the in-memory messages of idle loops on a timer; the
 * adf_loop stream keeps them. A release that loses anything truncates the next
 * request without an error, so these tests compare what the model is sent.
 */
import { AgentNetworks } from '../../../src/main/services/agent-network'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { MockLLMProvider } from '../../../src/main/runtime/headless'
import { RuntimeGate } from '../../../src/main/runtime/runtime-gate'
import { RuntimeService } from '../../../src/main/runtime/runtime-service'
import type { LoopPool } from '../../../src/main/runtime/loop-pool'
import type { AgentExecutor } from '../../../src/main/runtime/agent-executor'
import type { AgentSession } from '../../../src/main/runtime/agent-session'
import type { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import type { CreateMessageOptions, LLMMessage } from '../../../src/main/providers/provider.interface'

const MINUTE = 60_000
const HISTORY = 60

const previousUserDataDir = process.env.ADF_USER_DATA_DIR
let userDataDir: string
let runtime: RuntimeService

class RecordingProvider extends MockLLMProvider {
  requests: LLMMessage[][] = []
  gate: Promise<void> | null = null
  override async createMessage(opts: CreateMessageOptions) {
    this.requests.push(opts.messages.map(m => ({ ...m })))
    await this.gate
    return super.createMessage(opts)
  }
}

interface Loaded { id: string; provider: RecordingProvider; pool: LoopPool; session: AgentSession; executor: AgentExecutor; workspace: AdfWorkspace }

function load(name: string): Loaded {
  const provider = new RecordingProvider({ tokensPerResponse: 4 })
  const { id } = runtime.createAgent({ name, provider })
  const { agent } = (runtime as unknown as { agents: Map<string, { agent: { loopPool: LoopPool; session: AgentSession; executor: AgentExecutor; workspace: AdfWorkspace } }> }).agents.get(id)!
  return { id, provider, pool: agent.loopPool, session: agent.session, executor: agent.executor, workspace: agent.workspace }
}

const agentOf = (session: AgentSession): { executor: AgentExecutor } =>
  [...(runtime as unknown as { agents: Map<string, { agent: { session: AgentSession; executor: AgentExecutor } }> }).agents.values()].find(a => a.agent.session === session)!.agent

function fill(session: AgentSession, count = HISTORY): void {
  for (let i = 0; i < count; i++) {
    session.addMessage({ role: i % 2 === 0 ? 'user' : 'assistant', content: [{ type: 'text', text: `history-${i}` }] })
  }
}

const textOf = (m: LLMMessage): string =>
  Array.isArray(m.content) ? m.content.map(b => ('text' in b && b.text) || '').join('') : String(m.content)

/** Minute by minute: with several agents a pass yields between two of them. */
async function pass(minutes: number): Promise<void> {
  for (let i = 0; i < minutes; i++) {
    vi.advanceTimersByTime(MINUTE)
    for (let j = 0; j < 5; j++) await new Promise(resolve => setImmediate(resolve))
  }
}

const idleSweep = (): unknown => (runtime as unknown as { idleSweep: unknown }).idleSweep

beforeAll(() => {
  userDataDir = mkdtempSync(join(tmpdir(), 'adf-idle-sweep-'))
  process.env.ADF_USER_DATA_DIR = userDataDir
})

afterAll(() => {
  if (previousUserDataDir === undefined) delete process.env.ADF_USER_DATA_DIR
  else process.env.ADF_USER_DATA_DIR = previousUserDataDir
  try { rmSync(userDataDir, { recursive: true, force: true }) } catch { /* best effort */ }
})

beforeEach(() => {
  RuntimeGate._resetForTests()
  // Only the sweep's clock: turns and teardown keep real timeouts.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
  runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false, agentLeases: null })
})

afterEach(async () => {
  await runtime.shutdownAll({ mode: 'immediate' })
  RuntimeGate._resetForTests()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('RuntimeService idle session sweep', () => {
  it('releases main after five idle minutes, keeps the chat readable, and sends full context next turn', async () => {
    const agent = load('idle')
    fill(agent.session)
    const chatBefore = runtime.getAgentChat(agent.id)
    const statusBefore = runtime.getAgentStatus(agent.id)

    vi.advanceTimersByTime(4 * MINUTE)
    expect(agent.session.getMessages()).toHaveLength(HISTORY)
    vi.advanceTimersByTime(2 * MINUTE)
    expect(agent.session.getMessages()).toHaveLength(0)

    // Clients read the stream, not the session.
    expect(runtime.getAgentChat(agent.id)).toEqual(chatBefore)
    expect(runtime.getAgentStatus(agent.id)).toEqual(statusBefore)

    await runtime.sendChat(agent.id, 'still there?')
    const sent = agent.provider.requests[0].map(textOf)
    expect(sent.slice(0, HISTORY)).toEqual(Array.from({ length: HISTORY }, (_, i) => `history-${i}`))
    expect(sent).toHaveLength(HISTORY + 1)
    expect(sent[HISTORY]).toContain('still there?')
  })

  it('releases an idle side loop, and a busy main does not hold it back', async () => {
    const agent = load('side')
    await agent.pool.createLoop({ name: 'reflector', goal: 'Reflect', enabled: true, tools: [] })
    const side = agent.pool.getRuntime('reflector')!
    fill(side.session)
    fill(agent.session)
    vi.spyOn(agent.executor, 'isTurnActive').mockReturnValue(true)

    vi.advanceTimersByTime(6 * MINUTE)
    expect(side.session.getMessages()).toHaveLength(0)
    expect(agent.session.getMessages()).toHaveLength(HISTORY)
  })

  it('does not release main during a turn, and restarts the idle clock when it ends', async () => {
    const agent = load('busy')
    fill(agent.session)
    let open!: () => void
    agent.provider.gate = new Promise<void>(resolve => { open = resolve })
    const turn = runtime.sendChat(agent.id, 'long call')
    await vi.waitFor(() => expect(agent.provider.requests).toHaveLength(1))

    vi.advanceTimersByTime(20 * MINUTE)
    expect(agent.session.getMessages()).toHaveLength(HISTORY + 1)

    open()
    await turn
    vi.advanceTimersByTime(2 * MINUTE)
    expect(agent.session.getMessages().length).toBeGreaterThan(HISTORY)
    vi.advanceTimersByTime(5 * MINUTE)
    expect(agent.session.getMessages()).toHaveLength(0)
  })

  it('keeps a session whose queued context or unwritten rows exist only in memory', async () => {
    const notice = load('notice')
    fill(notice.session)
    // loop_inject accepts category 'loop'; its row is never replayed.
    const text = '[Context: loop | loop_inject=v2 | origin=code:test] one-shot'
    const seq = notice.workspace.appendToLoop('user', [{ type: 'text', text }])
    notice.session.queueContextInjection({ role: 'user', text, category: 'loop', origin: 'code:test', seq })

    const unwritten = load('unwritten')
    fill(unwritten.session)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const append = vi.spyOn(unwritten.workspace, 'appendToLoop').mockImplementation(() => { throw new Error('db busy') })
    unwritten.session.addMessage({ role: 'user', content: [{ type: 'text', text: 'not on disk' }] })

    await pass(6)
    expect(notice.session.getMessages()).toHaveLength(HISTORY)
    expect(notice.session.hasPendingContextInjections()).toBe(true)
    expect(unwritten.session.getMessages()).toHaveLength(HISTORY + 1)

    // Once the write succeeds the session can go.
    append.mockRestore()
    await pass(1)
    expect(unwritten.session.getMessages()).toHaveLength(0)
    expect(textOf(unwritten.workspace.getLoopMessages().at(-1)!)).toBe('not on disk')
  })

  it('keeps main while a loop_send wake is owed to it', async () => {
    const agent = load('owed')
    await agent.pool.createLoop({ name: 'reflector', goal: 'Reflect', enabled: true, tools: [] })
    fill(agent.session)
    const active = vi.spyOn(agent.executor, 'isTurnActive').mockReturnValue(true)
    await agent.pool.sendToLoop('reflector', 'main', 'wake up', true)
    active.mockRestore()
    // Read mid-turn, so the queued kick is the only thing left.
    agent.session.drainContextInjections()

    vi.advanceTimersByTime(6 * MINUTE)
    expect(agent.session.getMessages()).toHaveLength(HISTORY + 1)
  })

  it('reads a released history back for the context breakdown and for a manual compaction', async () => {
    const agent = load('readers')
    fill(agent.session)
    vi.advanceTimersByTime(6 * MINUTE)
    expect(agent.session.getMessages()).toHaveLength(0)
    expect(runtime.getAgentContextBreakdown(agent.id).breakdown).not.toBeNull()
    expect(agent.session.getMessages()).toHaveLength(HISTORY)

    vi.advanceTimersByTime(6 * MINUTE)
    expect(agent.session.getMessages()).toHaveLength(0)
    await runtime.compactAgentLoop(agent.id)
    const summarized = agent.provider.requests.flat().map(textOf).join('\n')
    expect(summarized).toContain('history-0')
    expect(summarized).toContain(`history-${HISTORY - 1}`)
  })

  it('queues loop_inject on a released session and delivers it after the history', async () => {
    const agent = load('inject')
    fill(agent.session)
    vi.advanceTimersByTime(6 * MINUTE)
    const text = '[Context: note | loop_inject=v2 | origin=code:test] fresh notice'
    const seq = agent.workspace.appendToLoop('user', [{ type: 'text', text }])
    agent.session.queueContextInjection({ role: 'user', text, category: 'note', origin: 'code:test', seq })

    await runtime.sendChat(agent.id, 'next')
    const sent = agent.provider.requests[0].map(textOf)
    expect(sent[0]).toBe('history-0')
    expect(sent).toHaveLength(HISTORY + 2)
    expect(sent.filter(t => t === text)).toHaveLength(1)
  })

  it('logs the release without firing on_logs', () => {
    const agent = load('logged')
    fill(agent.session)
    const onLog = vi.fn()
    agent.workspace.setOnLogCallback(onLog)
    vi.advanceTimersByTime(6 * MINUTE)
    expect(agent.session.getMessages()).toHaveLength(0)
    expect(runtime.getAgentLogs(agent.id).filter(l => l.event === 'session_released')).toHaveLength(1)
    expect(onLog.mock.calls.filter(c => c[2] === 'session_released')).toHaveLength(0)
  })

  it('sweeps the other agents when one throws', async () => {
    const broken = load('broken')
    const fine = load('fine')
    fill(fine.session)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(broken.pool, 'sweepIdle').mockImplementation(() => { throw new Error('boom') })
    await pass(6)
    expect(fine.session.getMessages()).toHaveLength(0)
    expect(error).toHaveBeenCalled()
  })

  it('releases one agent at a time, and looks at each again when its turn comes', async () => {
    const [first, busy, gone, last] = ['first', 'busy', 'gone', 'last'].map(load)
    for (const agent of [first, busy, gone, last]) fill(agent.session)
    await pass(4)
    const sweepGone = vi.spyOn(gone.pool, 'sweepIdle')

    const order: string[] = []
    const { sweepIdle } = first.pool
    vi.spyOn(first.pool, 'sweepIdle').mockImplementation((...args) => {
      // Queued before the sweep yields, so it runs before the next agent's turn.
      setImmediate(() => {
        order.push('other work')
        expect(last.session.getMessages()).toHaveLength(HISTORY)
        vi.spyOn(busy.executor, 'isTurnActive').mockReturnValue(true)
        void runtime.unloadAgent(gone.id, { mode: 'immediate' })
        // A second tick does not start a second pass.
        vi.advanceTimersByTime(MINUTE)
      })
      const released = sweepIdle.apply(first.pool, args)
      order.push(`first ${released}`)
      return released
    })
    vi.advanceTimersByTime(MINUTE)
    expect(first.session.getMessages()).toHaveLength(0)
    await vi.waitFor(() => expect(last.session.getMessages()).toHaveLength(0))
    expect(order).toEqual(['first 1', 'other work'])
    expect(busy.session.getMessages()).toHaveLength(HISTORY)
    expect(sweepGone).not.toHaveBeenCalled()
  })

  it('stops a pass that shutdown interrupts', async () => {
    const [first, second] = ['first', 'second'].map(load)
    for (const agent of [first, second]) fill(agent.session)
    await pass(4)
    const sweep = vi.spyOn(second.pool, 'sweepIdle')
    vi.advanceTimersByTime(MINUTE)
    expect(first.session.getMessages()).toHaveLength(0)
    const stopped = runtime.shutdownAll({ mode: 'immediate' })
    await stopped
    expect(sweep).not.toHaveBeenCalled()
  })

  it('runs its timer only while an agent is loaded, and clears it on shutdown', async () => {
    expect(idleSweep()).toBeNull()
    const first = load('first')
    expect(idleSweep()).not.toBeNull()
    await runtime.unloadAgent(first.id, { mode: 'immediate' })
    expect(idleSweep()).toBeNull()

    const second = load('second')
    const sweep = vi.spyOn(second.pool, 'sweepIdle')
    vi.advanceTimersByTime(MINUTE)
    expect(sweep).toHaveBeenCalledTimes(1)
    await runtime.shutdownAll({ mode: 'immediate' })
    expect(idleSweep()).toBeNull()
    vi.advanceTimersByTime(5 * MINUTE)
    expect(sweep).toHaveBeenCalledTimes(1)
  })
})

describe('AgentSession.release', () => {
  const block = (text: string) => [{ type: 'text' as const, text }]
  /** As loop_inject does: the row first, then the queue. */
  function inject(session: AgentSession, workspace: AdfWorkspace, body: string, key?: string): string {
    const text = `[Context: note | loop_inject=v2 | origin=code:test${key ? ` | key=${key}` : ''}] ${body}`
    const seq = workspace.appendToLoop('user', block(text))
    session.queueContextInjection({ role: 'user', text, category: 'note', origin: 'code:test', ...(key ? { key } : {}), seq })
    return text
  }
  const imageRow = (path: string, note: string) => [{ type: 'text' as const, text: note }, { type: 'file_ref' as const, file_ref: { path, mime_type: 'image/png' } }]

  it('brings back the messages, their order and their timestamps exactly', async () => {
    const { session, workspace } = load('exact')
    // A compaction: the summary row is written last and ordered first.
    fill(session, 4)
    const kept = session.getMessages().at(-1)!.seq!
    await workspace.compactLoop([kept], { content: block('[Loop Compacted] summary') })
    session.reset()
    session.restoreFromLoop()
    session.appendContextEntry('system_prompt', 'shown in the chat only')
    vi.advanceTimersByTime(MINUTE)

    session.addMessage({ role: 'user', content: imageRow('photo.png', 'look') })
    session.addMessage({ role: 'assistant', content: [{ type: 'tool_use', id: 'call-1', name: 'fs_read', input: { path: 'a.md' } }] })
    // Written during the call, delivered after its result.
    const status = inject(session, workspace, 'status one', 'status')
    const once = inject(session, workspace, 'one-shot')
    vi.advanceTimersByTime(1000)
    session.addMessage({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'text' }] })
    session.drainContextInjections()
    session.addMessage({ role: 'assistant', content: block('reply') })
    inject(session, workspace, 'status two', 'status')
    session.drainContextInjections()
    session.addMessage({ role: 'assistant', content: block('reply two') })

    const before = structuredClone(session.getMessages())
    expect(before.map(textOf)).toEqual(expect.arrayContaining([status, once]))
    for (let i = 0; i < 2; i++) {
      session.release()
      expect(session.getMessages()).toHaveLength(0)
      vi.advanceTimersByTime(10 * MINUTE)
      session.restoreFromLoop()
      expect(session.getMessages()).toEqual(before)
      expect(session.hasPendingContextInjections()).toBe(false)
    }
  })

  it('still queues what was not delivered, and follows what happens to the stream meanwhile', async () => {
    const { session, workspace } = load('meanwhile')
    fill(session, 4)
    inject(session, workspace, 'delivered', 'status')
    session.drainContextInjections()
    const before = structuredClone(session.getMessages())
    const waiting = inject(session, workspace, 'waiting')
    session.release()
    const newer = inject(session, workspace, 'newer', 'status')
    const seq = workspace.appendToLoop('user', block('timer fired'))
    session.restoreFromLoop()
    expect(session.getMessages()).toEqual([...before, expect.objectContaining({ content: block('timer fired'), seq })])
    expect(session.drainContextInjections().map(i => i.text)).toEqual(expect.arrayContaining([waiting, newer]))
    expect(session.getMessages().map(textOf).filter(t => t === waiting || t === newer)).toHaveLength(2)

    // Rows gone: the stream decides, as after a restart.
    session.release()
    await workspace.compactLoop([seq], { content: block('[Loop Compacted] summary') })
    session.restoreFromLoop()
    expect(session.getMessages().map(textOf)).toEqual(['[Loop Compacted] summary', 'timer fired'])
  })

  it('a restart still queues keyed notes again and drops one-shot notes', () => {
    const { session, workspace } = load('restart')
    fill(session, 2)
    const status = inject(session, workspace, 'status one', 'status')
    inject(session, workspace, 'one-shot')
    session.drainContextInjections()
    session.reset() // no release: a new process has only the rows
    session.restoreFromLoop()
    expect(session.getMessages().map(textOf)).toEqual(['history-0', 'history-1'])
    expect(session.peekPendingContextInjections().map(i => i.text)).toEqual([status])
  })

  it('does not bring back images that a provider error removed from memory', () => {
    const { session, workspace } = load('images')
    fill(session, 2)
    workspace.writeFileBuffer('kept.pdf', Buffer.from('x'), 'application/pdf')
    const pdf = (path: string) => ({ type: 'file_ref' as const, file_ref: { path, mime_type: 'application/pdf' } })
    session.addMessage({ role: 'user', content: imageRow('bad.png', 'look') })
    session.addMessage({ role: 'user', content: imageRow('bad.png', 'only here') })
    session.addMessage({ role: 'user', content: [...imageRow('bad.png', 'both'), pdf('kept.pdf')] })
    const { executor } = agentOf(session)
    const strip = (executor as unknown as { stripImageBlocks(m: LLMMessage[]): LLMMessage[] }).stripImageBlocks.bind(executor)
    session.restoreMessages(strip(session.getMessages()))
    session.addMessage({ role: 'user', content: imageRow('good.png', 'a later, good one') })
    const before = structuredClone(session.getMessages())
    session.release()
    session.restoreFromLoop()
    expect(session.getMessages()).toEqual(before)
    expect(JSON.stringify(session.getMessages())).not.toContain('"bad.png","mime_type"')
    // A rename while released reaches both the rows and what stayed in memory.
    session.release()
    workspace.renameInternalFile('kept.pdf', 'renamed.pdf')
    session.restoreFromLoop()
    expect(session.getMessages().at(-2)!.content).toContainEqual(pdf('renamed.pdf'))
  })

  it('reads the history back before a message is added to a released session', () => {
    const { session, workspace } = load('direct')
    fill(session, 4)
    session.release()
    const seq = workspace.appendToLoop('user', [{ type: 'text', text: 'pre-appended' }])
    session.addMessage({ role: 'user', content: [{ type: 'text', text: 'pre-appended' }] }, undefined, { skipLoop: true, seq })
    session.addMessage({ role: 'user', content: [{ type: 'text', text: 'late' }] })
    expect(session.getMessages().map(textOf)).toEqual(['history-0', 'history-1', 'history-2', 'history-3', 'pre-appended', 'late'])
  })

  it('does not bring back a history that was cleared after the release', async () => {
    const agent = load('cleared')
    fill(agent.session, 4)
    agent.session.release()
    await runtime.clearAgentChat(agent.id)
    agent.session.addMessage({ role: 'user', content: [{ type: 'text', text: 'new' }] })
    expect(agent.session.getMessages().map(textOf)).toEqual(['new'])
  })
})
