/** File changes queued during a turn are one entry: one turn that names each file, with the newest change of each. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentNetworks } from '../../../src/main/services/agent-network'
import { createHeadlessAgent, MockLLMProvider, type HeadlessAgent } from '../../../src/main/runtime/headless'
import { clearAllUmbilicalBuses, ensureUmbilicalBus } from '../../../src/main/runtime/umbilical-bus'
import { MAX_QUEUE_DEPTH } from '../../../src/main/runtime/system-dispatch-limits'
import { createDispatch, createEvent, type AdfBatchDispatch, type AdfEvent, type AdfEventDispatch } from '../../../src/shared/types/adf-event.types'
import { detectTriggerType, parseLoopToDisplay } from '../../../src/shared/utils/loop-parser'
import type { CreateMessageOptions } from '../../../src/main/providers/provider.interface'
import type { LLMResponse } from '../../../src/shared/types/provider.types'

/** Records what each call was sent; fails the second one on request. */
class RecordingProvider extends MockLLMProvider {
  calls: string[] = []
  failNext = false
  failed = false
  override async createMessage(opts: CreateMessageOptions): Promise<LLMResponse> {
    this.calls.push(JSON.stringify(opts.messages))
    if (this.failNext && this.calls.length === 2) {
      this.failed = true
      throw Object.assign(new Error('503 service unavailable'), { status: 503 })
    }
    return super.createMessage(opts)
  }
}

let dir: string
let provider: RecordingProvider
let turnIds: string[]
let agent: HeadlessAgent
let dropped: Array<Record<string, unknown>>

const change = (path: string, diff = ''): AdfEvent<'file_change'> => createEvent({
  type: 'file_change',
  source: 'system:studio',
  data: { path, mime_type: 'text/plain', size: 1, protection: 'none', authorized: false, created_at: '', updated_at: '', operation: 'modified', diff },
})
const single = (path: string, diff?: string) => createDispatch(change(path, diff), { scope: 'agent' })
const batch = (...paths: string[]): AdfBatchDispatch => ({ events: paths.map(p => change(p)), count: paths.length, scope: 'agent' })
const timer = () => createDispatch(createEvent({
  type: 'timer', source: 'test',
  data: { timer: { id: 1, schedule: { mode: 'once', at: 0 }, payload: 'tick', scope: ['agent'], run_count: 0, created_at: 0 } as never },
}), { scope: 'agent' })
const chat = () => createDispatch(createEvent({
  type: 'chat', source: 'test',
  data: { message: { seq: 0, role: 'user', content_json: [{ type: 'text', text: 'work' }], created_at: Date.now() } },
}), { scope: 'agent' })

/** Queue these while a turn runs, and return the trigger texts of the turns that follow it. */
async function duringATurn(...dispatches: Array<AdfEventDispatch | AdfBatchDispatch>): Promise<string[]> {
  const turn = agent.executor.executeTurn(chat())
  for (const dispatch of dispatches) void agent.executor.executeTurn(dispatch)
  await turn
  await waitFor(() => !agent.executor.isTurnActive())
  return wakes()
}

async function waitFor(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 20_000
  while (!done()) {
    if (Date.now() > deadline) throw new Error('timed out')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

function wakes(): string[] {
  return agent.workspace.getLoop().filter(e => e.role === 'user')
    .map(e => e.content_json.map(b => ('text' in b ? b.text : '')).join(''))
    .filter(text => detectTriggerType(text) !== null)
}

beforeEach(() => {
  clearAllUmbilicalBuses()
  provider = new RecordingProvider()
  dir = mkdtempSync(join(tmpdir(), 'adf-queued-files-'))
  agent = createHeadlessAgent({ networks: new AgentNetworks(), filePath: join(dir, 'a.adf'), name: 'a', provider })
  dropped = []
  turnIds = []
  ensureUmbilicalBus(agent.workspace.getAgentConfig().id).subscribe((e) => {
    if (e.event_type === 'turn.completed' && e.turn_id?.startsWith('req-')) turnIds.push(e.turn_id)
    if (e.event_type === 'trigger.dropped') dropped.push(e.payload as Record<string, unknown>)
  })
})
afterEach(() => {
  agent.dispose()
  rmSync(dir, { recursive: true, force: true })
})

describe('file changes queued during a turn', () => {
  it('delivers the changes of different paths in one turn, at the place of the first', async () => {
    const texts = await duringATurn(single('a.md', '+one'), timer(), single('b.md', '+two'))
    expect(texts).toHaveLength(2)
    expect(texts[0]).toBe('A batch of 2 events fired: file_change.\n\n- modified: a.md\n- modified: b.md\n\nChanges:\n\n+one\n+two\n\nUse fs_read to see the full files if you need more context.')
    expect(texts[1]).toContain('A scheduled timer has fired')
    expect(dropped).toEqual([])
  })

  it('keeps the newest change of a path', async () => {
    const texts = await duringATurn(single('a.md', '+FIRST'), single('b.md'), single('a.md', '+SECOND'))
    expect(texts).toHaveLength(1)
    expect(texts[0]).toContain('- modified: b.md\n- modified: a.md')
    expect(texts[0]).toContain('+SECOND')
    expect(texts[0]).not.toContain('+FIRST')
    expect(dropped).toEqual([{ trigger_type: 'file_change', reason: 'superseded' }])
  })

  it('stays a single change when only one path changed', async () => {
    expect(await duringATurn(single('a.md'), single('a.md', '+x')))
      .toEqual(['A file has been modified: a.md\n\nChanges:\n\n+x\n\nUse fs_read to see the full file if you need more context.'])
  })

  it('merges the batches of a batch_ms target', async () => {
    const texts = await duringATurn(batch('a.md', 'b.md'), batch('b.md', 'c.md'))
    expect(texts).toHaveLength(1)
    expect(texts[0]).toContain('- modified: a.md\n- modified: b.md\n- modified: c.md')
  })

  it('keeps at most MAX_QUEUE_DEPTH paths, the newest ones', async () => {
    const texts = await duringATurn(...Array.from({ length: MAX_QUEUE_DEPTH + 2 }, (_, i) => single(`f-${i}.md`)))
    expect(texts).toHaveLength(1)
    expect(texts[0].match(/^- modified: /gm)).toHaveLength(MAX_QUEUE_DEPTH)
    expect(texts[0]).toContain('- modified: f-2.md')
    expect(texts[0]).not.toMatch(/f-[01]\.md/)
    expect(dropped).toEqual(Array(2).fill({ trigger_type: 'file_change', reason: 'superseded' }))
  })

  it('answers each API request with a turn of its own', async () => {
    const texts = await duringATurn({ ...single('a.md'), turnId: 'req-1' }, { ...single('b.md'), turnId: 'req-2' }, single('c.md'))
    expect(texts).toHaveLength(2)
    expect(texts[0]).toContain('- modified: a.md\n- modified: c.md')
    expect(texts[1]).toBe('A file has been modified: b.md')
    expect(new Set(turnIds)).toEqual(new Set(['req-1', 'req-2']))
  })

  it('is one wake in the loop on disk, also after a provider error and its retry', async () => {
    const config = agent.workspace.getAgentConfig()
    config.recovery = { auto_retry: true, max_attempts: 2, base_delay_ms: 1, max_delay_ms: 5 }
    agent.workspace.setAgentConfig(config)
    agent.executor.updateConfig(config)
    provider.failNext = true
    const texts = await duringATurn(single('a.md'), single('b.md'))
    await waitFor(() => provider.failed && provider.calls.length >= 3 && !agent.executor.isTurnActive())
    expect(texts).toHaveLength(1)
    expect(wakes()).toEqual(texts)
    expect(provider.calls.at(-1)).toContain('- modified: b.md')
    const [row] = parseLoopToDisplay(agent.workspace.getLoop()).filter(e => e.type === 'trigger')
    expect(row).toMatchObject({ content: texts[0], metadata: { triggerType: 'batch' } })
    const checkpoint = JSON.parse(agent.workspace.getMeta('adf_runtime_turn_checkpoint')!)
    expect(checkpoint).toMatchObject({ event_type: 'file_change', status: 'completed' })
  })
})
