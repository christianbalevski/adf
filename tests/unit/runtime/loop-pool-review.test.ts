/**
 * The second half of the LoopPool contract: the parts that only show up under
 * concurrency, under a cold session, or when something fails.
 *
 * loop-pool.test.ts covers the happy shapes (create → derive → send → delete).
 * This file covers what the adversarial review found missing — dispatch routing
 * while a delete is archiving, config edits racing that archive, a woken loop
 * being shown its message twice, wakes discarded by a refusal, and errors that
 * would have handed the model raw SQL.
 */

import { AgentNetworks } from '../../../src/main/services/agent-network'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { join } from 'path'
import { tmpdir } from 'os'
import { mkdtempSync, rmSync } from 'fs'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { LoopPool } from '../../../src/main/runtime/loop-pool'
import { ToolRegistry } from '../../../src/main/tools/tool-registry'
import { registerBuiltInTools } from '../../../src/main/tools/built-in/register-built-in-tools'
import { AgentSession } from '../../../src/main/runtime/agent-session'
import { AgentExecutor } from '../../../src/main/runtime/agent-executor'
import { clearAllUmbilicalBuses } from '../../../src/main/runtime/umbilical-bus'
import type { AgentConfig, LoopConfig } from '../../../src/shared/types/adf-v02.types'
import type { AdfBatchDispatch, AdfEventDispatch } from '../../../src/shared/types/adf-event.types'
import type { LLMProvider } from '../../../src/main/providers/provider.interface'
import type { LLMResponse } from '../../../src/shared/types/provider.types'
import type { AgentExecutionEvent } from '../../../src/shared/types/ipc.types'

/** What a model request at this point records (AgentExecutor.getModelSeenSeq): the newest seq in the session. */
const maxSeq = (session: { getMessages: () => Array<{ seq?: number }> }) => session.getMessages().reduce((m, x) => Math.max(m, x.seq ?? 0), 0)
const markSeen = (executor: unknown, session: { getMessages: () => Array<{ seq?: number }> }) => { (executor as { modelSeenSeq: number }).modelSeenSeq = maxSeq(session) }


let rootDir: string
let filePath: string
let ws: AdfWorkspace
let pool: LoopPool
let events: AgentExecutionEvent[]
let mainSession: AgentSession
let mainBusy: boolean
let mainState: string
let mainDispatches: Array<AdfEventDispatch | AdfBatchDispatch>

/**
 * Most tests here never run a turn. The ones that DO — the delivery-duplication
 * tests, which are about what the model actually ends up being shown — set
 * `respond` first.
 */
let respond: (() => Promise<LLMResponse>) | null = null

const provider: LLMProvider = {
  name: 'stub',
  providerId: 'stub',
  modelId: 'stub-model',
  createMessage: async () => {
    if (!respond) throw new Error('no turns in this test')
    return respond()
  },
  validateConfig: async () => ({ valid: true }),
}

/** A turn that says one thing and stops. */
function replyOnce(text = 'noted'): () => Promise<LLMResponse> {
  return async () => ({
    id: 'reply',
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  })
}

/** How many times `needle` appears in the history the model would be sent. */
function occurrencesInSession(session: AgentSession, needle: string): number {
  let count = 0
  for (const message of session.getMessages()) {
    const text = typeof message.content === 'string'
      ? message.content
      : (message.content as { type: string; text?: string }[])
        .map(block => (block.type === 'text' ? block.text ?? '' : '')).join('')
    if (text.includes(needle)) count++
  }
  return count
}

function chatDispatch(id: string, text = 'hi'): AdfEventDispatch {
  return {
    event: {
      id, type: 'chat', source: 'test', time: '',
      data: {
        message: { seq: 0, role: 'user', content_json: [{ type: 'text', text }], created_at: Date.now() },
      } as never,
    },
    scope: 'agent',
  } as AdfEventDispatch
}

function buildPool(mutate?: (config: AgentConfig) => void): LoopPool {
  const config = ws.getAgentConfig()
  const fsRead = config.tools.find(t => t.name === 'fs_read')
  if (fsRead) fsRead.enabled = true
  // Provider-error auto-retry would schedule a second turn behind the one under
  // test and make the settle count nondeterministic.
  config.recovery = { ...(config.recovery ?? {}), auto_retry: false }
  // A real host provider: the default .adf ships `provider: ''`, and an unset
  // host provider is (correctly) no constraint on a loop's model override.
  config.model = { ...config.model, provider: 'anthropic', model_id: 'claude-test' }
  mutate?.(config)
  ws.setAgentConfig(config)

  const registry = new ToolRegistry()
  registerBuiltInTools(registry, new AgentNetworks())

  let live = ws.getAgentConfig()
  events = []
  return new LoopPool({ networks: new AgentNetworks(),
    workspace: ws,
    registry,
    getProvider: () => provider,
    resolveHilTask: () => false,
    basePrompt: '',
    toolPrompts: {},
    adfCallHandler: null,
    codeSandboxService: null,
    mcpManager: null,
    getHostConfig: () => live,
    saveConfig: (next) => {
      ws.setAgentConfig(next)
      live = next
      pool.reconcile(next)
    },
    onLoopEvent: (event) => { events.push(event) },
    main: {
      session: mainSession,
      isBusy: () => mainBusy,
      dispatch: async (value) => { mainDispatches.push(value) },
      getState: () => mainState,
      modelSeenSeq: () => 0,
    },
  })
}

const loop = (over: Partial<LoopConfig> = {}): LoopConfig => ({
  name: 'reflector',
  goal: 'Notice what main missed.',
  enabled: true,
  tools: [],
  ...over,
})

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'adf-loop-review-'))
  filePath = join(rootDir, 'agent.adf')
  ws = AdfWorkspace.create(filePath, { name: 'pooled' })
  mainSession = new AgentSession(ws)
  mainBusy = false
  mainState = 'idle'
  mainDispatches = []
  respond = null
  pool = buildPool()
})

afterEach(() => {
  vi.restoreAllMocks()
  try { pool.dispose() } catch { /* already disposed */ }
  try { ws.close() } catch { /* a test may have closed it */ }
  clearAllUmbilicalBuses()
  rmSync(rootDir, { recursive: true, force: true })
})

// ===========================================================================
// Refusals the pool owns
// ===========================================================================

describe('LoopPool — refusals the pool owns', () => {
  beforeEach(async () => {
    await pool.createLoop(loop())
  })

  it('refuses a self-send at the POOL, not just in the tool', async () => {
    // The tool checks too, for a better message — but the pool is the check
    // every non-tool caller also crosses, and a loop talking to itself is an
    // append plus a wake into the turn already running.
    await expect(pool.sendToLoop('reflector', 'reflector', 'hi', true))
      .rejects.toThrow(/that is the sending loop/)
    await expect(pool.sendToLoop('main', 'main', 'hi', true))
      .rejects.toThrow(/that is the sending loop/)
    expect(ws.forLoop('reflector').getLoop()).toHaveLength(0)
    expect(ws.getLoop()).toHaveLength(0)
  })

  it('never lets a raw driver message reach the model', async () => {
    // The loop tools surface error.message verbatim, so a better-sqlite3
    // sentence here would put SQL text and a file path into the context window.
    vi.spyOn(ws, 'appendToLoop').mockImplementation(() => {
      throw new Error(`SqliteError: no such table: main.adf_loop --- ${filePath}`)
    })

    const message = await pool.sendToLoop('main', 'reflector', 'hi', false)
      .then(() => 'did not throw', (error: Error) => error.message)

    expect(message).toMatch(/loop_send failed for an internal reason/)
    expect(message).not.toMatch(/sqlite|adf_loop|no such table/i)
    expect(message).not.toContain(filePath)
  })

  it('accepts a cross-provider model override on create AND update', async () => {
    // The per-loop provider is built from the override's own provider id, so a
    // loop may run on a different configured provider than its host (a grok
    // loop under a chatgpt host). The pool no longer rejects the mismatch.
    const host = ws.getAgentConfig()
    expect(host.model.provider).toBe('anthropic')
    const crossProvider = { provider: 'openai', model_id: 'gpt-whatever' } as never

    await pool.createLoop(loop({ name: 'critic', model: crossProvider }))
    expect(ws.getAgentConfig().loops?.map(l => l.name)).toEqual(['reflector', 'critic'])
    expect(ws.getAgentConfig().loops?.[1].model?.provider).toBe('openai')

    await pool.updateLoop('reflector', { model: crossProvider })
    expect(ws.getAgentConfig().loops?.[0].model?.provider).toBe('openai')

    // Same provider, different model id still works.
    await pool.updateLoop('reflector', {
      model: { provider: host.model.provider, model_id: 'a-cheaper-model' } as never,
    })
    expect(ws.getAgentConfig().loops?.[0].model?.model_id).toBe('a-cheaper-model')
  })
})

// ===========================================================================
// updateLoop against a running turn
// ===========================================================================

describe('LoopPool — updateLoop against a running turn', () => {
  it('disables a RUNNING loop immediately: the turn is aborted, not finished first', async () => {
    await pool.createLoop(loop())
    const runtime = pool.getRuntime('reflector')!
    let release: () => void = () => {}
    const turn = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(runtime.executor, 'executeTurn').mockImplementationOnce(() => turn)
    // The real abort() rejects the in-flight provider call; the stub turn
    // stands in for that by settling when abort() is called.
    const abort = vi.spyOn(runtime.executor, 'abort').mockImplementation(() => release())
    const running = runtime.dispatch(chatDispatch('e1'))

    await pool.updateLoop('reflector', { enabled: false })

    // Main said stop: the turn is aborted now and nothing new starts on it.
    expect(abort).toHaveBeenCalled()
    expect(runtime.condemned).toBe('being disabled')
    expect(pool.getRuntime('reflector')).toBeUndefined()
    expect(pool.dispatchToLoop('reflector', chatDispatch('e2'))).toMatchObject({ ok: false })
    // Still a real, addressable loop: appends land, wakes do not.
    expect(await pool.sendToLoop('main', 'reflector', 'later', true))
      .toEqual({ delivered: true, woke: false, reason: 'loop "reflector" is disabled' })

    await running
    await settle()
    expect(pool.getRuntime('reflector')).toBeUndefined()
    expect(pool.hasLoop('reflector')).toBe(true)
    // Disabled is not deleted: the stream is untouched, nothing archived.
    expect(ws.listAudits().filter(a => a.source === 'loop:reflector')).toHaveLength(0)
  })

  it('a re-enable that lands while the stop is still settling rebuilds the loop afterwards', async () => {
    await pool.createLoop(loop())
    const runtime = pool.getRuntime('reflector')!
    let release: () => void = () => {}
    const turn = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(runtime.executor, 'executeTurn').mockImplementationOnce(() => turn)
    vi.spyOn(runtime.executor, 'abort').mockImplementation(() => { /* turn ignores the abort for a while */ })
    const running = runtime.dispatch(chatDispatch('e1'))

    await pool.updateLoop('reflector', { enabled: false })
    expect(pool.getRuntime('reflector')).toBeUndefined()
    // Mid-stop: not rebuilt yet — the old executor is still settling.
    await pool.updateLoop('reflector', { enabled: true })
    expect(pool.getRuntime('reflector')).toBeUndefined()
    expect(pool.dispatchToLoop('reflector', chatDispatch('e2')))
      .toMatchObject({ ok: false, reason: expect.stringMatching(/being disabled/) })

    release()
    await running
    await settle()
    // Stop over, config says enabled: a fresh runtime, not the disposed one.
    const rebuilt = pool.getRuntime('reflector')
    expect(rebuilt).toBeDefined()
    expect(rebuilt).not.toBe(runtime)
    expect(pool.dispatchToLoop('reflector', chatDispatch('e3'))).toMatchObject({ ok: true })
  })
})

/** Let fire-and-forget stop tails run to completion. */
async function settle(ticks = 10): Promise<void> {
  for (let i = 0; i < ticks; i++) await new Promise(resolve => setImmediate(resolve))
}

/** Poll until `cond` holds — for tails that do real DB I/O. */
async function waitFor(cond: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor: condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

// ===========================================================================
// deleteLoop under concurrency (review M3)
// ===========================================================================

describe('LoopPool — deleteLoop under concurrency', () => {
  beforeEach(async () => {
    await pool.createLoop(loop())
  })

  it('condemns the runtime BEFORE the archive and keeps concurrent config edits', async () => {
    ws.forLoop('reflector').appendToLoop('user', [{ type: 'text', text: 'a thought' }])

    let releaseClear: () => void = () => {}
    const clearing = new Promise<void>(resolve => { releaseClear = resolve })
    vi.spyOn(ws, 'clearLoop').mockImplementation(async () => {
      await clearing
      return { archivedEntries: 1 } as never
    })

    const deleting = pool.deleteLoop('reflector')
    await new Promise(resolve => setImmediate(resolve))

    // Nothing may start a turn on a loop whose stream is being archived — the
    // archive would wipe that turn's writes.
    expect(pool.dispatchToLoop('reflector', chatDispatch('e1')))
      .toMatchObject({ ok: false, reason: expect.stringMatching(/being deleted/) })

    // A config change lands DURING the multi-second archive. Writing back the
    // snapshot taken before it would silently revert this.
    await pool.createLoop(loop({ name: 'critic', goal: 'Disagree usefully.' }))

    releaseClear()
    await deleting

    expect(ws.getAgentConfig().loops?.map(l => l.name)).toEqual(['critic'])
    expect(pool.getRuntime('reflector')).toBeUndefined()
    expect(pool.getRuntime('critic')).toBeDefined()
  })

  it('archives what an aborted turn wrote up to the abort — nothing is lost', async () => {
    const runtime = pool.getRuntime('reflector')!
    const view = ws.forLoop('reflector')
    view.appendToLoop('user', [{ type: 'text', text: 'before the turn' }])

    let release: () => void = () => {}
    const turn = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(runtime.executor, 'executeTurn').mockImplementationOnce(() => turn)
    // The turn gets its abort, writes its last row on the way out (as the real
    // finally-block flush does), then settles.
    vi.spyOn(runtime.executor, 'abort').mockImplementation(() => {
      view.appendToLoop('assistant', [{ type: 'text', text: 'partial, then aborted' }])
      release()
    })
    const running = runtime.dispatch(chatDispatch('e1'))

    const result = await pool.deleteLoop('reflector')
    await running

    expect(result.interruptedTurn).toBe(true)
    expect(result.archivedEntries).toBe(2)
    const audits = ws.listAudits().filter(a => a.source === 'loop:reflector')
    expect(audits).toHaveLength(1)
    expect(audits[0].entry_count).toBe(2)
    expect(view.getLoop()).toHaveLength(0)
    expect(pool.getRuntime('reflector')).toBeUndefined()
    expect(ws.getAgentConfig().loops ?? []).toHaveLength(0)
  })

  it('a failed delete rebuilds the runtime so the loop can take work again', async () => {
    const runtime = pool.getRuntime('reflector')!
    vi.spyOn(ws, 'clearLoop').mockRejectedValueOnce(new Error('disk on fire'))

    await expect(pool.deleteLoop('reflector')).rejects.toThrow(/loop delete failed/)

    expect(ws.getAgentConfig().loops?.map(l => l.name)).toEqual(['reflector'])
    const rebuilt = pool.getRuntime('reflector')
    expect(rebuilt).toBeDefined()
    expect(rebuilt).not.toBe(runtime)
    expect(pool.dispatchToLoop('reflector', chatDispatch('e2'))).toMatchObject({ ok: true })
  })
})

// ===========================================================================
// A loop that takes no work: stopping, removed, disabled or not started
// ===========================================================================

describe('LoopPool — a loop that takes no work', () => {
  const texts = (name = 'reflector') => JSON.stringify(ws.forLoop(name).getLoop())
  /** Save the config with these loops, as Studio or sys_update_config does. */
  const saveLoops = (...loops: LoopConfig[]) => (pool as unknown as { deps: { saveConfig: (c: AgentConfig) => void } })
    .deps.saveConfig({ ...ws.getAgentConfig(), loops })

  /** Hold every stream clear until the returned function runs. */
  function holdArchive(): () => void {
    let release: () => void = () => {}
    const held = new Promise<void>(resolve => { release = resolve })
    const clearLoop = AdfWorkspace.prototype.clearLoop
    vi.spyOn(AdfWorkspace.prototype, 'clearLoop').mockImplementation(async function (this: AdfWorkspace, opts) {
      await held
      return clearLoop.call(this, opts)
    })
    return release
  }

  /** Start a turn on `reflector` that ends only when the returned function runs, whatever aborts it. */
  function holdTurn(): () => void {
    const runtime = pool.getRuntime('reflector')!
    let release: () => void = () => {}
    vi.spyOn(runtime.executor, 'executeTurn').mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve }))
    vi.spyOn(runtime.executor, 'abort').mockImplementation(() => {})
    void runtime.dispatch(chatDispatch('held'))
    return () => release()
  }

  it.each([true, false])('refuses a message to a loop that is being deleted (enabled: %s)', async (enabled) => {
    await pool.createLoop(loop({ enabled }))
    const release = holdArchive()
    const deleting = pool.deleteLoop('reflector')

    await expect(pool.sendToLoop('main', 'reflector', 'lost', true)).rejects.toThrow('Loop "reflector" is being deleted.')
    await expect(pool.updateLoop('reflector', { goal: 'Other.' })).rejects.toThrow('Loop "reflector" is being deleted.')
    release()
    expect((await deleting).archivedEntries).toBe(0)
  })

  it('refuses a message to a loop removed and added again while its old stream is archived', async () => {
    await pool.createLoop(loop())
    const release = holdArchive()
    saveLoops()
    saveLoops(loop())

    await expect(pool.sendToLoop('main', 'reflector', 'lost', true)).rejects.toThrow('Loop "reflector" is being removed. Try again in a moment.')
    release()
    await waitFor(() => !pool.notRunning('reflector'))
    vi.spyOn(pool.getRuntime('reflector')!.executor, 'executeTurn').mockResolvedValue()
    expect(await pool.sendToLoop('main', 'reflector', 'kept', true)).toEqual({ delivered: true, woke: true })
  })

  it('keeps a message to a loop that is being disabled', async () => {
    await pool.createLoop(loop())
    const release = holdTurn()
    await pool.updateLoop('reflector', { enabled: false })
    expect(await pool.sendToLoop('main', 'reflector', 'first', true))
      .toEqual({ delivered: true, woke: false, reason: 'loop "reflector" is disabled' })
    await pool.updateLoop('reflector', { enabled: true })
    expect(await pool.sendToLoop('main', 'reflector', 'second', true))
      .toEqual({ delivered: true, woke: false, reason: 'loop "reflector" is being disabled' })
    expect(pool.notRunningText('reflector')).toBe('Loop "reflector" is being disabled. It starts again in a moment.')
    release()
    await waitFor(() => !pool.notRunning('reflector'))
    expect(texts()).toMatch(/first.*second/)
  })

  it.each([true, false])('refuses to create a loop while the one of that name is being removed (enabled: %s)', async (enabled) => {
    await pool.createLoop(loop({ enabled }))
    ws.forLoop('reflector').appendToLoop('user', [{ type: 'text', text: 'old' }])
    const release = holdArchive()
    saveLoops()

    await expect(pool.createLoop(loop())).rejects.toThrow('The old loop "reflector" is still being removed. Try again in a moment.')
    release()
    await waitFor(() => !pool.notRunning('reflector')?.reason.includes('being removed'))
    await pool.createLoop(loop())
    vi.spyOn(pool.getRuntime('reflector')!.executor, 'executeTurn').mockResolvedValue()
    expect(await pool.sendToLoop('main', 'reflector', 'kickoff', true)).toEqual({ delivered: true, woke: true })
    await settle()
    expect(texts()).toContain('kickoff')
  })

  it('a delete waits for the turn that a disable is still stopping', async () => {
    await pool.createLoop(loop())
    const release = holdTurn()
    await pool.updateLoop('reflector', { enabled: false })
    let deleted = false
    const deleting = pool.deleteLoop('reflector').then(result => { deleted = true; return result })
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(deleted).toBe(false)
    await expect(pool.sendToLoop('main', 'reflector', 'lost', true)).rejects.toThrow(/being deleted/)

    ws.forLoop('reflector').appendToLoop('assistant', [{ type: 'text', text: 'last words' }])
    release()
    expect(await deleting).toEqual({ archivedEntries: 1, interruptedTurn: true })
    await pool.createLoop(loop())
    expect(pool.notRunning('reflector')).toBeUndefined()
  })

  it('a disable that ends does not lift the mark of the delete that took over', async () => {
    await pool.createLoop(loop())
    const releaseTurn = holdTurn()
    await pool.updateLoop('reflector', { enabled: false })
    await pool.updateLoop('reflector', { enabled: true })
    const releaseArchive = holdArchive()
    const deleting = pool.deleteLoop('reflector')
    releaseTurn()
    await waitFor(() => vi.mocked(AdfWorkspace.prototype.clearLoop).mock.calls.length > 0)
    await settle()

    expect(pool.notRunning('reflector')?.reason).toBe('loop "reflector" is being deleted')
    expect(pool.getRuntime('reflector')).toBeUndefined()
    releaseArchive()
    await deleting
    expect(pool.hasLoop('reflector')).toBe(false)
  })

  it('a delete does not drop the loop that config edits put in its place meanwhile', async () => {
    await pool.createLoop(loop())
    const release = holdArchive()
    const deleting = pool.deleteLoop('reflector')
    saveLoops()
    saveLoops(loop({ goal: 'The new one.' }))
    const timer = ws.forLoop('reflector').addTimer({ mode: 'interval', every_ms: 60_000 }, Date.now() + 60_000, undefined, ['agent'])
    release()
    await deleting
    await waitFor(() => !pool.notRunning('reflector'))
    expect(ws.getAgentConfig().loops).toEqual([expect.objectContaining({ name: 'reflector', goal: 'The new one.' })])
    expect(ws.getTimers().map(t => t.id)).toContain(timer)
  })

  it('a loop whose executor was stopped takes no work until it is started again', async () => {
    await pool.createLoop(loop())
    expect(pool.canReceive('reflector')).toBe(true)
    pool.getRuntime('reflector')!.executor.abort()

    const reason = 'loop "reflector" was stopped'
    expect(pool.notRunningText('reflector')).toBe('Loop "reflector" was stopped. Disable and enable it, or stop the agent and start it again.')
    expect(pool.canReceive('reflector')).toBe(false)
    expect(pool.dispatchToLoop('reflector', chatDispatch('e1'))).toEqual({ ok: false, reason })
    expect(await pool.sendToLoop('main', 'reflector', 'kept', true)).toEqual({ delivered: true, woke: false, reason })
    mainState = 'suspended'
    expect(pool.dispatchToLoop('reflector', chatDispatch('e2'))).toEqual({ ok: false, reason: 'the agent is suspended' })
    mainState = 'idle'

    await pool.updateLoop('reflector', { enabled: false })
    await pool.updateLoop('reflector', { enabled: true })
    await waitFor(() => !pool.notRunning('reflector'))
    respond = replyOnce('read it')
    expect(await pool.sendToLoop('main', 'reflector', 'go', true)).toEqual({ delivered: true, woke: true })
    await waitFor(() => texts().includes('read it'))
  })

  it('names the cause: disabled, its model, or a failed start', async () => {
    await pool.createLoop(loop({ enabled: false }))
    expect(pool.notRunningText('reflector')).toBe('Loop "reflector" is disabled. It has to be enabled first.')
    await pool.createLoop(loop({ name: 'critic', model: { provider: 'openai', model_id: 'gpt' } as never }))
    const byModel = pool.notRunningText('critic')
    expect(byModel).toMatch(/^The saved model gpt .*of loop critic is not in use: .* The loop does not run\. /)
    expect(byModel).toMatch(/needs code execution, which is off\. The loop does not run\. Remove its own model, and it runs on the agent's\.$/)
    expect(pool.dispatchToLoop('critic', chatDispatch('e1'))).toMatchObject({ ok: false, reason: expect.stringContaining('The loop does not run') })
    expect(await pool.sendToLoop('main', 'critic', 'hi', false)).toMatchObject({ delivered: true, reason: expect.stringContaining('The loop does not run') })
    for (let i = 0; i < 100; i++) ws.forLoop('critic').appendToLoop('user', [{ type: 'text', text: 'x' }])
    const full = await pool.sendToLoop('main', 'critic', 'hi', false).then(() => '', (e: Error) => e.message)
    expect(full).toMatch(/buffer is full/)
    expect(full).not.toMatch(/disabled|Re-enable/)
    await pool.updateLoop('critic', { model: undefined })
    expect(pool.notRunning('critic')).toBeUndefined()

    vi.spyOn(ToolRegistry.prototype, 'getAll').mockImplementation(() => { throw new Error('boom') })
    await pool.createLoop(loop({ name: 'broken' }))
    expect(pool.notRunningText('broken')).toBe('Loop "broken" could not start (the agent\'s log says why). Restart the agent to try again.')
  })
})

// ===========================================================================
// reconcile completes a removal (review m8)
// ===========================================================================

describe('LoopPool — reconcile removes a loop completely', () => {
  it('drops the timers of a loop deleted by a config edit, not just by loop_manage', async () => {
    await pool.createLoop(loop())
    const mainTimer = ws.addTimer({ mode: 'interval', every_ms: 60_000 }, Date.now() + 60_000, undefined, ['agent'])
    const loopTimer = ws.forLoop('reflector').addTimer(
      { mode: 'interval', every_ms: 60_000 }, Date.now() + 60_000, undefined, ['agent']
    )

    // Studio (or a hand edit) removes the loop: no loop_manage, no deleteLoop,
    // just a reconcile.
    const next: AgentConfig = { ...ws.getAgentConfig(), loops: [] }
    ws.setAgentConfig(next)
    pool.reconcile(next)

    const remaining = ws.getTimers().map(t => t.id)
    expect(remaining).toContain(mainTimer)
    // A surviving orphan re-points at main the moment the router cannot find
    // its loop, and a loop later recreated under the same name inherits it.
    expect(remaining).not.toContain(loopTimer)
  })

  it('drops the timers of a DISABLED loop too — it has no runtime to find it by', async () => {
    await pool.createLoop(loop({ enabled: false }))
    const loopTimer = ws.forLoop('reflector').addTimer(
      { mode: 'interval', every_ms: 60_000 }, Date.now() + 60_000, undefined, ['agent']
    )

    const next: AgentConfig = { ...ws.getAgentConfig(), loops: [] }
    ws.setAgentConfig(next)
    pool.reconcile(next)

    expect(ws.getTimers().map(t => t.id)).not.toContain(loopTimer)
  })

  it('archives the stream to adf_audit on a config-edit removal, mid-turn included', async () => {
    await pool.createLoop(loop())
    const runtime = pool.getRuntime('reflector')!
    const view = ws.forLoop('reflector')
    view.appendToLoop('user', [{ type: 'text', text: 'a thought' }])

    let release: () => void = () => {}
    const turn = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(runtime.executor, 'executeTurn').mockImplementationOnce(() => turn)
    const abort = vi.spyOn(runtime.executor, 'abort').mockImplementation(() => release())
    const running = runtime.dispatch(chatDispatch('e1'))

    // Studio removes the loop while it is running.
    const next: AgentConfig = { ...ws.getAgentConfig(), loops: [] }
    ws.setAgentConfig(next)
    pool.reconcile(next)

    expect(abort).toHaveBeenCalled()
    expect(pool.getRuntime('reflector')).toBeUndefined()
    await running
    // The archive runs in reconcile's fire-and-forget tail (real DB I/O).
    await waitFor(() => ws.listAudits().some(a => a.source === 'loop:reflector'))

    // Same teardown as loop_manage delete: the history is archived, not dropped.
    const audits = ws.listAudits().filter(a => a.source === 'loop:reflector')
    expect(audits).toHaveLength(1)
    expect(audits[0].entry_count).toBe(1)
    expect(view.getLoop()).toHaveLength(0)
  })
})

// ===========================================================================
// Pending wakes survive a refusal (review m10)
// ===========================================================================

describe('LoopPool — a refused wake is not a lost wake', () => {
  it('re-queues a wake the router refused at the turn boundary', async () => {
    await pool.createLoop(loop())
    const runtime = pool.getRuntime('reflector')!
    let release: () => void = () => {}
    const turn = new Promise<void>(resolve => { release = resolve })
    const executeTurn = vi.spyOn(runtime.executor, 'executeTurn')
      .mockImplementationOnce(() => turn)
      // a later turn puts its session to the model, as a real turn does
      .mockImplementation(async () => { markSeen(runtime.executor, runtime.session) })

    const running = runtime.dispatch(chatDispatch('e1'))
    await pool.sendToLoop('main', 'reflector', 'read me', true)
    expect(runtime.hasPendingWake()).toBe(true)

    // Suspended between the turn boundary and the drain: the router refuses,
    // and the wake must NOT be discarded — nothing else would ever wake the
    // loop on that row.
    mainState = 'suspended'
    release()
    await running
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))

    expect(executeTurn).toHaveBeenCalledTimes(1)
    expect(runtime.hasPendingWake()).toBe(true)

    // Resumed: the next turn delivers it. That turn starts from an empty
    // session and rehydrates from the stream, which holds the row, so it reads
    // the row itself and the queued kick owes nothing (no extra turn with no
    // new input). The wake is consumed either way.
    mainState = 'idle'
    await runtime.dispatch(chatDispatch('e2'))
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    expect(runtime.session.getMessages().filter(m => JSON.stringify(m.content).includes('read me'))).toHaveLength(1)
    expect(executeTurn).toHaveBeenCalledTimes(2)
    expect(runtime.hasPendingWake()).toBe(false)
  })
})

// ===========================================================================
// Idle sweep vs. pending injections (review m11)
// ===========================================================================

describe('LoopPool — idle sweep and pending injections', () => {
  beforeEach(async () => {
    await pool.createLoop(loop())
  })

  it('releases a session whose only pending injection is a durable loop_send row', async () => {
    const runtime = pool.getRuntime('reflector')!
    runtime.session.addMessage({ role: 'user', content: [{ type: 'text', text: 'earlier' }] })

    await pool.sendToLoop('main', 'reflector', 'no rush', false)
    expect(runtime.session.hasPendingContextInjections()).toBe(true)

    // wake:false would otherwise pin this session open indefinitely. The row
    // was appended at send time, so even a restart replays it.
    expect(pool.sweepIdle(0, 0)).toBe(1)
    expect(runtime.session.getMessages()).toHaveLength(0)
    expect(ws.forLoop('reflector').getLoop()
      .some(r => r.content_json[0]?.text === '[from loop:main] no rush')).toBe(true)
  })

  it('still refuses to release when a non-replayable injection is queued', async () => {
    const runtime = pool.getRuntime('reflector')!
    runtime.session.addMessage({ role: 'user', content: [{ type: 'text', text: 'earlier' }] })
    // An unkeyed one-shot notice lives ONLY in the queue — its loop row is
    // audit-only and is deliberately never replayed.
    runtime.session.queueContextInjection({
      role: 'user', text: 'one-shot notice', category: 'note', origin: 'code',
    })

    expect(pool.sweepIdle(0, 0)).toBe(0)
    expect(runtime.session.getMessages()).toHaveLength(1)
  })
})

// ===========================================================================
// Bound-tool rebinding (review m7)
// ===========================================================================

describe('LoopPool — a tool the loop is granted but the pool cannot build', () => {
  it("unregisters main's bound instance instead of leaving it in the loop registry", async () => {
    // sys_code is granted, but this pool has no sandbox, so the per-loop
    // instance cannot be built. Main's instance — bound to MAIN's call handler
    // — must not be what the loop finds under that name.
    pool.dispose()
    pool = buildPool(config => {
      const sysCode = config.tools.find(t => t.name === 'sys_code')
      if (sysCode) sysCode.enabled = true
    })
    await pool.createLoop(loop({ tools: ['sys_code'] }))

    const runtime = pool.getRuntime('reflector')!
    expect(runtime.derived.tools.find(t => t.name === 'sys_code')?.enabled).toBe(true)
    expect(runtime.registry.get('sys_code')).toBeUndefined()
    // loop_manage never reaches a loop registry either — loops do not nest.
    expect(runtime.registry.get('loop_manage')).toBeUndefined()
  })
})

// ===========================================================================
// What the model actually sees (review M6 / RT-F6)
// ===========================================================================

describe('LoopPool — what the model actually sees', () => {
  beforeEach(async () => {
    await pool.createLoop(loop())
    respond = replyOnce()
  })

  it('shows a woken COLD loop the message exactly once', async () => {
    const runtime = pool.getRuntime('reflector')!
    // Cold: the idle sweep released the session while the stream kept the
    // history. This is the normal case after an idle agent wakes, not an
    // exotic one.
    expect(runtime.session.getMessages()).toHaveLength(0)

    await pool.sendToLoop('main', 'reflector', 'ping', true)
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))

    // Once in the stream...
    expect(ws.forLoop('reflector').getLoop()
      .filter(r => r.content_json[0]?.text === '[from loop:main] ping')).toHaveLength(1)
    // ...and once in the context. The dispatch rehydrated the row; inlining it
    // again on top is what made a woken loop read every message twice.
    expect(occurrencesInSession(runtime.session, '[from loop:main] ping')).toBe(1)
  })

  it('shows a woken WARM loop the message exactly once', async () => {
    const runtime = pool.getRuntime('reflector')!
    runtime.session.addMessage({ role: 'user', content: [{ type: 'text', text: 'earlier' }] })

    await pool.sendToLoop('main', 'reflector', 'ping', true)
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))

    expect(ws.forLoop('reflector').getLoop()
      .filter(r => r.content_json[0]?.text === '[from loop:main] ping')).toHaveLength(1)
    // A live session never re-reads the stream, so here the inline IS the
    // delivery — and it must still happen exactly once.
    expect(occurrencesInSession(runtime.session, '[from loop:main] ping')).toBe(1)
  })

  it('shows a woken COLD main the message exactly once', async () => {
    // The same bug on main's ingest path: loop_send to main after a sweep.
    expect(mainSession.getMessages()).toHaveLength(0)
    await pool.sendToLoop('reflector', 'main', 'ping', true)
    expect(mainDispatches).toHaveLength(1)

    // Replay what the host's dispatch choke point does: rehydrate the released
    // session from the stream, then run the turn.
    mainSession.restoreMessages(ws.getLoop().map(entry => ({
      role: entry.role, content: entry.content_json, created_at: entry.created_at, seq: entry.seq,
    })))
    const mainExecutor = new AgentExecutor(
      ws.getAgentConfig(), provider, new ToolRegistry(), mainSession, '', {}, undefined, undefined, new AgentNetworks(),
    )
    await mainExecutor.executeTurn(mainDispatches[0] as AdfEventDispatch)

    expect(ws.getLoop()
      .filter(r => r.content_json[0]?.text === '[from loop:reflector] ping')).toHaveLength(1)
    expect(occurrencesInSession(mainSession, '[from loop:reflector] ping')).toBe(1)
  })

  it('stamps every forwarded executor event with the loop that produced it', async () => {
    const runtime = pool.getRuntime('reflector')!
    await runtime.dispatch(chatDispatch('e1'))

    expect(events.length).toBeGreaterThan(0)
    // Without the stamp the renderer keys every loop's stream into main's tab.
    expect(events.every(e => e.loop === 'reflector')).toBe(true)
    expect(events.some(e => e.type === 'turn_complete')).toBe(true)
  })

  it("forwards a side loop's state transitions, stamped with that loop", async () => {
    const runtime = pool.getRuntime('reflector')!
    await runtime.dispatch(chatDispatch('e1'))

    // The loop tab's status dot has exactly one data source: `state_changed`
    // events carrying a loop stamp. Filtering them here (to keep a side loop
    // from moving the agent-level state) would leave every side-loop tab
    // permanently grey — the isolation lives in the RENDERER's per-loop slice,
    // not in a dropped event.
    const states = events
      .filter(e => e.type === 'state_changed')
      .map(e => [(e.payload as { state?: string }).state, e.loop])
    expect(states).toContainEqual(['thinking', 'reflector'])
    expect(states).toContainEqual(['idle', 'reflector'])
    // Never unstamped: an unstamped state_changed is routed to `main` by the
    // renderer, which is the agent-level state a side loop must not move.
    expect(states.every(([, loopName]) => loopName === 'reflector')).toBe(true)
  })

  it("writes its turn checkpoint under a per-loop key, never over main's", async () => {
    const runtime = pool.getRuntime('reflector')!
    await runtime.dispatch(chatDispatch('e1'))

    expect(ws.getMeta('adf_runtime_turn_checkpoint:reflector')).toBeTruthy()
    // Main's record is the one crash recovery actually reads; a side loop's
    // turn must not be what it finds there.
    expect(ws.getMeta('adf_runtime_turn_checkpoint')).toBeFalsy()
  })

  it("fires the executor's turn-settled hook once per settled turn, error path included", async () => {
    const runtime = pool.getRuntime('reflector')!
    const poolHook = runtime.executor.onTurnSettled
    let settled = 0
    runtime.executor.onTurnSettled = () => { settled++; poolHook?.() }

    await runtime.dispatch(chatDispatch('e1'))
    expect(settled).toBe(1)

    // The error path settles too. A turn that died without settling would
    // strand every queued wake behind it forever.
    respond = async () => { throw new Error('provider is down') }
    await runtime.dispatch(chatDispatch('e2')).catch(() => {})
    expect(settled).toBe(2)
  })
})

// ===========================================================================
// Cross-provider loop models never downgrade to the host's client
// ===========================================================================

describe('LoopPool — cross-provider model override', () => {
  it('refuses to start a cross-provider loop when no provider can be built, instead of running it on the host client', async () => {
    // No model factory on this host (adfCallHandler: null). A same-provider
    // override falls back to the host provider with a logged warning; a
    // cross-provider one must NOT — that is exactly how a grok model id ended
    // up on a ChatGPT client. The loop stays declared but gets no runtime.
    await pool.createLoop(loop({ name: 'cheaper', model: { provider: 'anthropic', model_id: 'a-cheaper-model' } as never }))
    expect(pool.getRuntime('cheaper')).toBeDefined()

    await pool.createLoop(loop({ name: 'grokker', model: { provider: 'grok-subscription', model_id: 'grok-4.6' } as never }))
    expect(ws.getAgentConfig().loops?.map(l => l.name)).toContain('grokker')
    expect(pool.getRuntime('grokker')).toBeUndefined()
    const failed = ws.getLogs(50).find(l => l.event === 'loop_start_failed' && l.message.includes('grokker'))
    expect(failed?.message).toMatch(/grok-4\.6 \(grok-subscription\)/)
  })
})
