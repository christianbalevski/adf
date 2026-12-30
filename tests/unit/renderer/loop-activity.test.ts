import { describe, expect, it } from 'vitest'
import { getLiveStep, getLoopActivity, isSystemNotice, type LoopStep } from '../../../src/renderer/utils/loop-activity'
import type { AgentLogEntry } from '../../../src/renderer/stores/agent.store'

const active = { active: true, starting: false, waiting: false }
const none = { entryId: null, step: null }
const thinking = { entryId: null, step: { kind: 'thinking' } }
const entry = (id: string, type: AgentLogEntry['type'], metadata?: AgentLogEntry['metadata']): AgentLogEntry => ({
  id, type, content: id, timestamp: 1, metadata,
})
const writing = { entryId: null, step: { kind: 'writing' } }
const user = entry('user', 'user')
const call = entry('call', 'tool_call', { name: 'loop_manage', tool_id: 'call' })
/** Without the time, which has its own test. */
const activityOf = (...args: Parameters<typeof getLoopActivity>) => {
  const { entryId, step } = getLoopActivity(...args)
  const timeless: Partial<LoopStep> | null = step && { ...step }
  delete timeless?.since
  return { entryId, step: timeless }
}
const on = (entryId: string, step: object = { kind: 'thinking' }) => ({ entryId, step })
const running = (tool: string) => ({ kind: 'tool', tool })
const result = entry('result', 'tool_result', { tool_use_id: 'call', isError: false })

describe('loop activity', () => {
  it('keeps the latest call active after its result arrives and during context updates', () => {
    expect(activityOf([user, call], active)).toEqual(on('call', running('loop_manage')))
    expect(activityOf([user, call, result], active)).toEqual(on('call'))
    expect(activityOf([user, call, result, entry('context', 'context')], active)).toEqual(on('call'))
  })

  it('moves to the next call, even when an earlier parallel call finishes later', () => {
    const nextCall = entry('next', 'tool_call', { name: 'loop_send' })
    expect(activityOf([user, call, nextCall], active)).toEqual(on('next', running('loop_send')))
    expect(activityOf([user, call, nextCall, result], active)).toEqual(on('next'))
  })

  it('moves to explicit reasoning and then to the following tool call', () => {
    const reasoning = entry('reasoning', 'thinking')
    const log = [user, call, result, reasoning]
    expect(activityOf(log, active)).toEqual(on('reasoning'))
    const nextCall = entry('next', 'tool_call', { name: 'fs_read' })
    expect(activityOf([...log, nextCall], active)).toEqual(on('next', running('fs_read')))
  })

  it('uses an inline thinking phase before the first step', () => {
    expect(activityOf([], active)).toEqual(thinking)
    expect(activityOf([user, entry('context', 'context')], active)).toEqual(thinking)
  })

  it.each(['user', 'trigger'] as const)('does not animate the previous turn after a new %s', (type) => {
    expect(activityOf([user, call, result, entry('new turn', type)], active)).toEqual(thinking)
  })

  it('stops immediately at turn completion even before the active state changes', () => {
    expect(activityOf([user, call, result, entry('Turn complete', 'system')], active)).toEqual(none)
  })

  it('stops when the agent finishes, yields, stops, or waits for input', () => {
    const log = [user, call, result]
    expect(activityOf(log, { ...active, active: false })).toEqual(none)
    expect(activityOf(log, { ...active, waiting: true })).toEqual(none)
  })

  it('says Writing while a reply streams, without marking its prose', () => {
    expect(activityOf([user, call, result, entry('Reply', 'text')], active)).toEqual(writing)
  })

  it('shows the thinking phase after say, without animating its prose', () => {
    const say = entry('say', 'tool_call', { name: 'say', tool_id: 'say' })
    const sayResult = entry('say result', 'tool_result', { tool_use_id: 'say', isError: false })
    expect(activityOf([user, call, result, say], active)).toEqual(thinking)
    expect(activityOf([user, say, sayResult], active)).toEqual(thinking)
    expect(activityOf([user, say, sayResult, entry('Turn complete', 'system')], active)).toEqual(none)
  })

  it('shows the thinking phase after a finished reply in autonomous mode', () => {
    const autonomous = { ...active, autonomous: true }
    const streaming = entry('Reply', 'text')
    const closed = entry('Reply', 'text', { seq: 7 })
    const quiet = entry('', 'text', { quietTurn: true })
    expect(activityOf([user, streaming], autonomous)).toEqual(writing)
    expect(activityOf([user, closed], autonomous)).toEqual(thinking)
    expect(activityOf([user, quiet], autonomous)).toEqual(thinking)
    expect(activityOf([user, closed], active)).toEqual(none)
    expect(activityOf([user, closed], { ...autonomous, active: false })).toEqual(none)
  })

  it('stops on errors and quiet endings', () => {
    expect(activityOf([user, call, entry('Failed', 'error')], active)).toEqual(none)
    expect(activityOf([user, call, entry('', 'text', { quietTurn: true })], active)).toEqual(none)
  })

  it('keeps working after a tool error when the agent is still processing it', () => {
    expect(activityOf([user, call, { ...result, metadata: { isError: true } }], active))
      .toEqual(on('call'))
  })

  it('shows startup without animating a stale step', () => {
    expect(activityOf([user, call, result], { ...active, starting: true }))
      .toEqual({ entryId: null, step: { kind: 'starting' } })
  })

  it('names the call the model writes after say, prose, reasoning or a result', () => {
    const say = entry('say', 'tool_call', { name: 'say', tool_id: 'say' })
    const writingCall = { tool: 'fs_write', since: 50 }
    for (const log of [[user], [user, say], [user, entry('Reply', 'text')], [user, entry('reasoning', 'thinking')], [user, call, result]]) {
      expect(getLoopActivity(log, { ...active, writingCall }).step).toEqual({ kind: 'call', ...writingCall })
    }
    expect(getLoopActivity([user], { ...active, active: false, writingCall }).step).toBeNull()
  })

  it('times each step from the row that began it', () => {
    const at = (e: AgentLogEntry, timestamp: number) => ({ ...e, timestamp })
    const log = [at(user, 100), at(call, 200), at(result, 300), at(entry('Reply', 'text'), 400)]
    expect([1, 2, 3, 4].map(n => getLoopActivity(log.slice(0, n), active).step?.since)).toEqual([100, 200, 300, 400])
  })
})

describe('live step', () => {
  const reasoned = entry('reasoned', 'tool_call', { name: 'fs_read', input: { path: 'a.md', _reason: 'Read the draft' } })
  const done = entry('done', 'system')
  done.content = 'Turn complete'

  it('shows the latest call by its reason, falling back to the tool name', () => {
    expect(getLiveStep([user, reasoned])).toEqual({ text: 'Read the draft', running: true })
    expect(getLiveStep([user, call])).toEqual({ text: 'Managing a loop', running: true })
  })

  it('stops running once a result, thinking or prose follows the call', () => {
    expect(getLiveStep([user, reasoned, result])).toEqual({ text: 'Read the draft', running: false })
    expect(getLiveStep([user, reasoned, entry('t', 'thinking')])).toEqual({ text: 'Read the draft', running: false })
  })

  it('never carries a call over from an earlier turn', () => {
    expect(getLiveStep([user])).toBeNull()
    expect(getLiveStep([reasoned, done])).toBeNull()
    expect(getLiveStep([reasoned, user])).toBeNull()
    expect(getLiveStep([reasoned, entry('trigger', 'trigger')])).toBeNull()
  })
})

describe('compaction phase', () => {
  const notice = (id: string, content: string): AgentLogEntry => ({
    id, type: 'context', content, timestamp: 1, metadata: { category: 'status' },
  })
  const compacting = { entryId: null, step: { kind: 'compacting' } }
  const trigger = entry('trigger', 'trigger')

  it('reads a status or runtime context entry as a notice, and only that', () => {
    expect(isSystemNotice(notice('n', 'Auto-compacting conversation history...'))).toBe(true)
    expect(isSystemNotice(entry('context', 'context', { category: 'system_prompt' }))).toBe(false)
  })

  it('shows Compacting… instead of Thinking… while a compaction runs', () => {
    expect(activityOf([trigger, notice('n', 'Auto-compacting conversation history...')], active)).toEqual(compacting)
    expect(activityOf([user, call, result, notice('n', 'Compacting conversation history (context limit reached)…')], active)).toEqual(compacting)
  })

  it('covers the agent\'s own compaction from its call to the end, timed from the call', () => {
    const compact = { ...entry('compact', 'tool_call', { name: 'loop_compact', tool_id: 'compact' }), timestamp: 20 }
    const asked = entry('asked', 'tool_result', { tool_use_id: 'compact', isError: false })
    const started = { ...notice('n', 'Compacting conversation history...'), timestamp: 30 }
    expect(getLoopActivity([user], { ...active, writingCall: { tool: 'loop_compact', since: 10 } }).step).toEqual({ kind: 'compacting', since: 10 })
    expect(getLoopActivity([user, compact], active).step).toEqual({ kind: 'compacting', since: 20 })
    expect(getLoopActivity([user, compact, asked, started], active).step).toEqual({ kind: 'compacting', since: 20 })
    expect(getLiveStep([user, compact])).toEqual({ text: 'Compacting…', running: true })
    expect(getLiveStep([user], { tool: 'loop_compact', since: 10 })).toEqual({ text: 'Compacting…', running: true })
    // The compacted log keeps the call and its result, and the next compaction has its own time.
    const compacted = [entry('summary', 'compaction'), compact, asked]
    expect(getLoopActivity(compacted, active).step?.kind).toBe('thinking')
    const auto = { ...notice('a', 'Auto-compacting conversation history...'), timestamp: 90 }
    expect(getLoopActivity([...compacted, auto], active).step).toEqual({ kind: 'compacting', since: 90 })
  })

  it('ends the phase once compaction failed or the compacted log arrived', () => {
    const started = notice('n', 'Compacting conversation history (manual)...')
    const failed = notice('f', 'Compaction failed — history preserved, will retry. (timeout)')
    expect(activityOf([trigger, started, failed], active)).toEqual(thinking)
    expect(activityOf([entry('summary', 'compaction'), started], active)).toEqual(compacting)
    expect(activityOf([started, entry('summary', 'compaction')], active)).toEqual(thinking)
  })

  it('takes the live line of the title bar', () => {
    const started = notice('n', 'Compacting conversation history...')
    expect(getLiveStep([user, call, result, started])).toEqual({ text: 'Compacting…', running: true })
    expect(getLiveStep([user, call, result, started, notice('f', 'Compaction failed: x')])).toEqual({ text: 'Managed a loop', running: false })
  })

  it('does not read the memory-flush grace notice as compacting', () => {
    const grace = notice('g', 'Compaction threshold reached — memory-flush grace turn before compacting.')
    expect(activityOf([trigger, grace], active)).toEqual(thinking)
  })

  it('shows a manual /compact between turns while its notice is the last row', () => {
    const idle = { ...active, active: false }
    const started = notice('n', 'Compacting conversation history (manual)...')
    const failed = notice('f', 'Compaction failed — history preserved, will retry. (x)')
    expect(activityOf([user, started], idle)).toEqual(compacting)
    expect(activityOf([user, started, failed], idle)).toEqual(none)
    expect(activityOf([user, started], { ...idle, waiting: true })).toEqual(none)
  })
})
