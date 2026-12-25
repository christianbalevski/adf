/**
 * A session's in-memory history can be released while the loop table keeps the
 * full history (the context-truncation incident of 2026-08-14 came from doing
 * that mid-turn). What must hold:
 * 1. dispatch() rehydrates an empty session from the loop AFTER host hooks and
 *    before the turn, so a released session never produces a truncated request.
 * 2. Re-entrant turns (interrupt restart, unconsumed interrupt, queued-trigger
 *    drain) are scheduled on process.nextTick and never pass through dispatch():
 *    the executor rehydrates the successor itself.
 * 3. State that lives ONLY in memory survives: undelivered loop_inject queue
 *    entries, and retry-buffered loop writes whose flush failed.
 */
import { AgentNetworks } from '../../../src/main/services/agent-network'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => {
  const dir = join(tmpdir(), `adf-sweep-test-${process.pid}`)
  return {
    app: {
      getPath: (_name: string) => dir,
      on: () => {},
      getName: () => 'adf-sweep-test',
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

import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { MockLLMProvider } from '../../../src/main/runtime/headless'
import { assembleAgent, type AssembledAgent } from '../../../src/main/runtime/assemble-agent'
import { AgentSession } from '../../../src/main/runtime/agent-session'
import { ToolRegistry } from '../../../src/main/tools/tool-registry'
import { registerBuiltInTools } from '../../../src/main/tools/built-in/register-built-in-tools'
import { createDispatch, createEvent } from '../../../src/shared/types/adf-event.types'
import type { CreateMessageOptions, LLMMessage } from '../../../src/main/providers/provider.interface'

// The token-usage service resolves its storage through defaultUserDataPath();
// without this override the test writes into the developer's live app profile.
const previousUserDataDir = process.env.ADF_USER_DATA_DIR

function chatDispatch(message: string) {
  return createDispatch(
    createEvent({
      type: 'chat',
      source: 'test:idle-sweep',
      data: {
        message: {
          seq: 0,
          role: 'user',
          content_json: [{ type: 'text' as const, text: message }],
          created_at: Date.now(),
        },
      },
    }),
    { scope: 'agent' },
  )
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((r) => { resolve = r })
  return { promise, resolve }
}

const agents: Array<AssembledAgent<'headlessLive'>> = []
const tempDirs: string[] = []

beforeAll(() => {
  process.env.ADF_USER_DATA_DIR = mkdtempSync(join(tmpdir(), 'adf-sweep-userdata-'))
})

afterAll(() => {
  if (previousUserDataDir === undefined) delete process.env.ADF_USER_DATA_DIR
  else process.env.ADF_USER_DATA_DIR = previousUserDataDir
})

afterEach(async () => {
  for (const agent of agents.splice(0)) {
    try { agent.dispose() } catch { /* best effort */ }
  }
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
  vi.restoreAllMocks()
})

describe('a session released between turns', () => {
  it('dispatch rehydrates a released session from the loop after host hooks, without inventing or duplicating content', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-sweep-rehydrate-'))
    tempDirs.push(dir)
    const workspace = AdfWorkspace.create(join(dir, 'agent.adf'), {
      name: 'sweep-rehydrate-test',
      autonomous: false,
      start_in_state: 'active',
    })

    let capturedMessages: LLMMessage[] | null = null
    const provider = new (class extends MockLLMProvider {
      override async createMessage(opts: CreateMessageOptions) {
        if (!capturedMessages) capturedMessages = opts.messages.map(m => ({ ...m }))
        return super.createMessage(opts)
      }
    })({ tokensPerResponse: 4 })

    const registry = new ToolRegistry()
    registerBuiltInTools(registry, new AgentNetworks())
    const agent = assembleAgent({ networks: new AgentNetworks(),
      profile: 'headlessLive',
      workspace,
      config: workspace.getAgentConfig(),
      provider,
      registry,
    })
    agents.push(agent)
    await agent.start()

    // Loop holds history the in-memory session no longer has — the exact
    // post-sweep state. Realistic content: plain turns, a paired tool
    // exchange, and a UI-only [Context: ...] row that must NOT reach the LLM.
    for (let i = 0; i < 60; i++) {
      const role = i % 2 === 0 ? 'user' as const : 'assistant' as const
      workspace.appendToLoop(role, [{ type: 'text', text: `history-${i}` }])
    }
    workspace.appendToLoop('user', [{ type: 'text', text: '[Context: system_prompt] ui-only row' }])
    workspace.appendToLoop('assistant', [{ type: 'tool_use', id: 'tu-1', name: 'fs_read', input: { path: 'x' } }])
    workspace.appendToLoop('user', [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'tool output' }])
    expect(agent.session.getMessages()).toHaveLength(0)

    // A host hook that empties the session mid-dispatch (a host-side release
    // racing the turn): the rehydrate must run AFTER hooks, or this dispatch
    // goes out truncated.
    agent.attachHost({ beforeDispatch: () => { agent.session.reset() } })

    await agent.dispatch(chatDispatch('are you still with me?'))

    // 60 text turns + 2 tool-exchange messages restored (context row filtered)
    // + the chat trigger. Exact count: double-loads and dropped rows both fail.
    expect(capturedMessages).not.toBeNull()
    const msgs = capturedMessages! as LLMMessage[]
    expect(msgs).toHaveLength(63)
    const textOf = (m: LLMMessage) =>
      Array.isArray(m.content) ? m.content.map(b => ('text' in b && b.text) || '').join('') : String(m.content)
    expect(textOf(msgs[0])).toBe('history-0')
    expect(textOf(msgs[59])).toBe('history-59')
    expect(textOf(msgs[62])).toContain('are you still with me?')
    expect(msgs.filter(m => textOf(m) === 'history-0')).toHaveLength(1)
    expect(msgs.some(m => textOf(m).includes('[Context:'))).toBe(false)
    // The paired tool exchange survives rehydrate repair untouched.
    expect(msgs.some(m => Array.isArray(m.content) && m.content.some(b => b.type === 'tool_use' && b.id === 'tu-1'))).toBe(true)
    expect(msgs.some(m => Array.isArray(m.content) && m.content.some(b => b.type === 'tool_result' && b.tool_use_id === 'tu-1'))).toBe(true)
  })
})

describe('a session released before a re-entrant turn', () => {
  it('rehydrates a re-entrant turn that starts on an already-released session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-sweep-reentrant-rehydrate-'))
    tempDirs.push(dir)
    const workspace = AdfWorkspace.create(join(dir, 'agent-2.adf'), {
      name: 'agent-2',
      autonomous: false,
      start_in_state: 'active',
    })
    for (let i = 0; i < 60; i++) {
      const role = i % 2 === 0 ? 'user' as const : 'assistant' as const
      workspace.appendToLoop(role, [{ type: 'text', text: `history-${i}` }])
    }

    const entered = [deferred(), deferred()]
    const seen: LLMMessage[][] = []
    let call = 0
    const provider = new (class extends MockLLMProvider {
      override async createMessage(opts: CreateMessageOptions) {
        const index = call++
        seen.push(opts.messages.map(m => ({ ...m })))
        entered[index]?.resolve()
        // Release the session exactly the way an idle sweep would, mid-turn, so
        // the successor scheduled by this turn starts on an empty session.
        if (index === 0) agent.session.reset()
        return super.createMessage(opts)
      }
    })({ tokensPerResponse: 4 })

    const registry = new ToolRegistry()
    registerBuiltInTools(registry, new AgentNetworks())
    const agent = assembleAgent({ networks: new AgentNetworks(),
      profile: 'headlessLive',
      workspace,
      config: workspace.getAgentConfig(),
      provider,
      registry,
      restoreLoop: true,
    })
    agents.push(agent)
    await agent.start()

    const turn1 = agent.dispatch(chatDispatch('first'))
    await entered[0].promise
    await agent.dispatch(createDispatch(
      createEvent({ type: 'file_change', source: 'test:idle-sweep', data: { path: 'notes.md', operation: 'modified' } }),
      { scope: 'agent' },
    ))
    await turn1

    await entered[1].promise
    const textOf = (m: LLMMessage) =>
      Array.isArray(m.content) ? m.content.map(b => ('text' in b && b.text) || '').join('') : String(m.content)
    // Without the executor-side rehydrate the drained trigger would run on a
    // one-message context; the loop table's history must be back.
    expect(seen[1].length).toBeGreaterThan(50)
    expect(textOf(seen[1][0])).toBe('history-0')
    await vi.waitFor(() => expect(agent.executor.isTurnActive()).toBe(false))
  })
})

describe('the gap between a turn and the trigger queued behind it', () => {
  it('isTurnActive is true there, though the state is idle and no dispatch is in flight', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-sweep-turn-gap-'))
    tempDirs.push(dir)
    const workspace = AdfWorkspace.create(join(dir, 'agent-1.adf'), {
      name: 'agent-1',
      autonomous: false,
      start_in_state: 'active',
    })

    // Each model call waits for the test, so the turn boundary is not raced.
    const entered = [deferred(), deferred()]
    const gate = [deferred(), deferred()]
    let calls = 0
    const provider = new (class extends MockLLMProvider {
      override async createMessage(opts: CreateMessageOptions) {
        const index = calls++
        entered[index]?.resolve()
        await gate[index]?.promise
        return super.createMessage(opts)
      }
    })({ tokensPerResponse: 4 })

    const registry = new ToolRegistry()
    registerBuiltInTools(registry, new AgentNetworks())
    const agent = assembleAgent({ networks: new AgentNetworks(),
      profile: 'headlessLive',
      workspace,
      config: workspace.getAgentConfig(),
      provider,
      registry,
    })
    agents.push(agent)
    await agent.start()

    const turn1 = agent.dispatch(chatDispatch('first'))
    await entered[0].promise
    // The executor queues this one: its dispatch ends now, its turn runs later.
    await agent.dispatch(createDispatch(
      createEvent({ type: 'file_change', source: 'test:idle-sweep', data: { path: 'notes.md', operation: 'modified' } }),
      { scope: 'agent' },
    ))
    gate[0].resolve()
    await turn1

    // The queued turn is scheduled with process.nextTick and has not started.
    expect(calls).toBe(1)
    expect(agent.executor.getState()).toBe('idle')
    expect(agent.hasInFlightDispatch()).toBe(false)
    expect(agent.executor.isTurnActive()).toBe(true)

    await entered[1].promise
    gate[1].resolve()
    await vi.waitFor(() => expect(agent.executor.isTurnActive()).toBe(false))
    expect(calls).toBe(2)
  })
})

describe('session state that lives only in memory', () => {
  it('restoreMessages preserves undelivered injections and does not double-deliver keyed ones', () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-sweep-injections-'))
    tempDirs.push(dir)
    const workspace = AdfWorkspace.create(join(dir, 'agent-1.adf'), {
      name: 'agent-1',
      autonomous: false,
      start_in_state: 'active',
    })

    const session = new AgentSession(workspace)
    // Mirrors loop_inject: the row is persisted first, then queued in memory.
    const keyedText = '[Context: state | loop_inject=v2 | origin=code:test | key=budget] remaining=3'
    const unkeyedText = '[Context: notice | loop_inject=v2 | origin=code:test] one-shot notice'
    workspace.appendToLoop('user', [{ type: 'text', text: keyedText }])
    workspace.appendToLoop('user', [{ type: 'text', text: unkeyedText }])
    session.queueContextInjection({ role: 'user', text: keyedText, category: 'state', origin: 'code:test', key: 'budget' })
    session.queueContextInjection({ role: 'user', text: unkeyedText, category: 'notice', origin: 'code:test' })
    expect(session.hasPendingContextInjections()).toBe(true)

    // The idle-sweep rehydrate path: rebuild from the loop while the queue is
    // still undelivered.
    session.restoreMessages(workspace.getLoop().map(entry => ({
      role: entry.role, content: entry.content_json, created_at: entry.created_at, seq: entry.seq,
    })))
    expect(session.hasPendingContextInjections()).toBe(true)

    const delivered = session.drainContextInjections()
    // Keyed entry survives once (loop replay coalesced with the queued one);
    // the unkeyed entry — which the loop deliberately never replays — is intact.
    expect(delivered.map(d => d.text)).toEqual([keyedText, unkeyedText])
    expect(session.hasPendingContextInjections()).toBe(false)
    // Delivered exactly once each, and the raw [Context: ...] rows themselves
    // never re-enter history as ordinary messages.
    const texts = session.getMessages().map(m =>
      Array.isArray(m.content) ? m.content.map(b => ('text' in b && b.text) || '').join('') : String(m.content))
    expect(texts.filter(t => t === keyedText)).toHaveLength(1)
    expect(texts.filter(t => t === unkeyedText)).toHaveLength(1)
  })

  it('flags a retry buffer that outlived its flush so the sweep can skip the release', () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-sweep-pending-writes-'))
    tempDirs.push(dir)
    const workspace = AdfWorkspace.create(join(dir, 'agent-1.adf'), {
      name: 'agent-1',
      autonomous: false,
      start_in_state: 'active',
    })

    const session = new AgentSession(workspace)
    expect(session.hasPendingWrites()).toBe(false)

    // Immediate write-through fails → the entry falls back to the retry buffer.
    const appendSpy = vi.spyOn(workspace, 'appendToLoop').mockImplementation(() => { throw new Error('db busy') })
    session.addMessage({ role: 'user', content: [{ type: 'text', text: 'unflushable' }] })
    expect(session.hasPendingWrites()).toBe(true)

    // A failing flush keeps the buffer by contract — reset() would destroy it.
    session.flushToLoop()
    expect(session.hasPendingWrites()).toBe(true)

    appendSpy.mockRestore()
    session.flushToLoop()
    expect(session.hasPendingWrites()).toBe(false)
  })
})
