import { describe, expect, it } from 'vitest'
import { MAX_ACTIVITY, MAX_LAST_EVENTS, initialState, tuiReducer, type LiveFrame, type TuiAction } from '../../src/main/tui/state/reducer'
import { eventsAfter } from '../../src/main/tui/state/hooks'
import { historyToItems, mergeHistory, applyEventToItems, prependHistory } from '../../src/main/tui/state/transcript'
import { transcriptKey, type TranscriptItem, type TuiState } from '../../src/main/tui/state/types'
import type { DaemonEventFrame, LoopEntry, UmbilicalEvent } from '../../src/main/tui/api/types'

const AGENT = '6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f'

function reduce(state: TuiState, ...actions: TuiAction[]): TuiState {
  return actions.reduce(tuiReducer, state)
}

let seq = 0
function frame(event_type: string, payload: Record<string, unknown> = {}, loop?: string): DaemonEventFrame {
  seq += 1
  const event: UmbilicalEvent = { seq, event_type, timestamp: 1_000 + seq, source: 'agent:t1', agent_id: AGENT, payload, ...(loop ? { loop } : {}) }
  return { cursor: seq, event }
}

function loaded(): TuiState {
  return reduce(
    initialState('http://127.0.0.1:7385'),
    { type: 'agents/loaded', agents: [{ id: AGENT, filePath: null, name: 'agent-1', handle: 'agent-1', autostart: false }] },
    {
      type: 'loops/loaded',
      agentId: AGENT,
      loops: [
        { name: 'main', goal: '', status: 'idle', enabled: true, isMain: true, config: null, entryCount: 0, effectiveTools: null },
        { name: 'consolidator', goal: 'Consolidate memories.', status: 'idle', enabled: true, isMain: false, config: { name: 'consolidator', goal: 'Consolidate memories.', enabled: true }, entryCount: 0, effectiveTools: [] },
      ],
    },
  )
}

describe('transcript model', () => {
  it('builds items from persisted loop rows, labelling inter-loop deliveries', () => {
    const entries: LoopEntry[] = [
      { seq: 1, role: 'user', content_json: [{ type: 'text', text: 'hello' }], created_at: 1 },
      { seq: 2, role: 'assistant', content_json: [{ type: 'thinking', thinking: 'hmm' }, { type: 'tool_use', id: 'tu1', name: 'fs_read', input: { path: 'mind.md' } }], created_at: 2 },
      { seq: 3, role: 'user', content_json: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'facts' }], created_at: 3 },
      { seq: 4, role: 'user', content_json: [{ type: 'text', text: '[from loop:consolidator] mind.md updated' }], created_at: 4 },
      { seq: 5, role: 'assistant', content_json: [{ type: 'text', text: 'Done.' }], created_at: 5 },
    ]
    const items = historyToItems(entries)
    expect(items.map(i => i.kind)).toEqual(['user', 'thinking', 'tool', 'user', 'assistant'])
    expect(items[2]).toEqual(expect.objectContaining({ kind: 'tool', name: 'fs_read', status: 'ok', result: 'facts' }))
    expect(items[3]).toEqual(expect.objectContaining({ kind: 'user', origin: 'loop', from: 'consolidator', text: 'mind.md updated' }))
  })

  it('shows file references as lines, a deleted one as [deleted: name]', () => {
    const items = historyToItems([
      { seq: 1, role: 'user', content_json: [
        { type: 'text', text: 'look' },
        { type: 'file_ref', file_ref: { path: 'loop-upload/cat.png', mime_type: 'image/png', size: 10 } },
        { type: 'file_ref', file_ref: { path: 'loop-upload/old.png', mime_type: 'image/png', size: 10, deleted: true } },
      ], created_at: 1 },
    ] as LoopEntry[])
    expect(items).toEqual([expect.objectContaining({ kind: 'user', text: 'look\n[image: cat.png]\n[deleted: old.png]' })])
  })

  it('streams deltas into one assistant item and finalizes on turn.completed', () => {
    let items: TranscriptItem[] = []
    for (const text of ['Hel', 'lo']) items = applyEventToItems(items, frame('turn.delta', { kind: 'text', text }).event)
    expect(items).toHaveLength(1)
    expect(items[0]).toEqual(expect.objectContaining({ kind: 'assistant', text: 'Hello', streaming: true }))
    items = applyEventToItems(items, frame('turn.completed', { content: 'Hello' }).event)
    expect(items).toEqual([expect.objectContaining({ kind: 'assistant', text: 'Hello', streaming: false })])
  })

  it('reconciles history without dropping HIL items or unpersisted sends', () => {
    const local: TranscriptItem[] = [
      { id: 'l1', at: 10, local: true, kind: 'user', text: 'persisted', origin: 'owner', pending: true },
      { id: 'l2', at: 11, local: true, kind: 'hil', taskId: 't1', tool: 'msg_send', input: {}, status: 'pending' },
      { id: 'l3', at: 12, local: true, kind: 'user', text: 'still in flight', origin: 'owner', pending: true },
    ]
    const history = historyToItems([{ seq: 7, role: 'user', content_json: [{ type: 'text', text: 'persisted' }], created_at: 10 }])
    const merged = mergeHistory(local, history)
    expect(merged.map(i => i.id)).toEqual(['h:loop-7-0', 'l2', 'l3'])
  })
})

describe('reducer: loop-aware event ingestion', () => {
  it('routes events by envelope loop into per-(agent, loop) transcripts', () => {
    const state = reduce(
      loaded(),
      { type: 'event', frame: frame('turn.delta', { kind: 'text', text: 'main says hi' }) },
      { type: 'event', frame: frame('turn.delta', { kind: 'text', text: 'consolidating' }, 'consolidator') },
    )
    expect(state.transcripts[transcriptKey(AGENT, 'main')].items).toEqual([expect.objectContaining({ text: 'main says hi' })])
    expect(state.transcripts[transcriptKey(AGENT, 'consolidator')].items).toEqual([expect.objectContaining({ text: 'consolidating' })])
    expect(state.activity.map(a => a.loop)).toEqual(['main', 'consolidator'])
  })

  it('applies a loop-stamped state change to that loop, not to the agent', () => {
    const state = reduce(loaded(), { type: 'event', frame: frame('agent.state.changed', { state: 'thinking' }, 'consolidator') })
    const agent = state.agents[AGENT]
    expect(agent.executorState).toBeUndefined()
    expect(agent.loops?.[1]).toEqual(expect.objectContaining({ executorState: 'thinking', info: expect.objectContaining({ status: 'running' }) }))
  })

  it('tracks pending approvals and asks from HIL events', () => {
    let state = reduce(
      loaded(),
      { type: 'event', frame: frame('hil.requested', { request_id: 't9', task_id: 't9', tool: 'msg_send', input: { to: 'agent-2' }, reason: 'restricted' }) },
      { type: 'event', frame: frame('ask.requested', { request_id: 'q1', question: 'Proceed?', questions: [{ question: 'Proceed?' }] }, 'consolidator') },
    )
    expect(state.agents[AGENT].pendingTasks.map(t => t.id)).toEqual(['t9'])
    expect(state.agents[AGENT].pendingAsks.map(a => a.requestId)).toEqual(['q1'])
    expect(state.transcripts[transcriptKey(AGENT, 'consolidator')].items[0]).toEqual(expect.objectContaining({ kind: 'ask', questions: [{ question: 'Proceed?' }] }))
    state = reduce(state, { type: 'event', frame: frame('hil.resolved', { request_id: 't9', task_id: 't9', approved: true }) })
    expect(state.agents[AGENT].pendingTasks).toEqual([])
    expect(state.transcripts[transcriptKey(AGENT, 'main')].items[0]).toEqual(expect.objectContaining({ kind: 'hil', status: 'approved' }))
  })

  it('shows a request the runtime settled as completed, not denied', () => {
    let state = reduce(
      loaded(),
      { type: 'event', frame: frame('hil.requested', { request_id: 't10', task_id: 't10', tool: 'mcp_oauth_authorize', input: { server: 'remote' }, reason: 'restricted' }) },
    )
    state = reduce(state, { type: 'event', frame: frame('hil.resolved', { request_id: 't10', task_id: 't10', approved: false, settled: true, feedback: 'Authorization completed' }) })
    expect(state.agents[AGENT].pendingTasks).toEqual([])
    expect(state.transcripts[transcriptKey(AGENT, 'main')].items[0]).toEqual(expect.objectContaining({ kind: 'hil', status: 'completed', feedback: 'Authorization completed' }))
  })

  it('falls back to main when the selected loop disappears', () => {
    let state = reduce(loaded(), { type: 'select/loop', agentId: AGENT, loop: 'consolidator' })
    expect(state.selectedLoop[AGENT]).toBe('consolidator')
    state = reduce(state, { type: 'loops/loaded', agentId: AGENT, loops: [state.agents[AGENT].loops![0].info] })
    expect(state.selectedLoop[AGENT]).toBeUndefined()
  })
})

it('keeps the view state on another daemon, without what was read from the one before', () => {
  const before = { ...loaded(), viewState: { files: { pane: 'viewer' }, 'local-models.data': { models: [] }, 'fleet.data': { agents: {} } } }
  expect(reduce(before, { type: 'daemon/switch', url: 'http://127.0.0.1:7386' }).viewState).toEqual({ files: { pane: 'viewer' } })
})

describe('event log', () => {
  it('logs a batch once, in order, bounded, without the app\'s own frames', () => {
    let state = loaded()
    const batch = Array.from({ length: MAX_LAST_EVENTS + 10 }, (_, i) => frame(i % 2 ? 'tool.started' : 'turn.delta', { id: `tu${i}` }))
    const synthetic: LiveFrame = { ...frame('turn.delta', { text: 'local' }), synthetic: true }
    state = reduce(state, { type: 'events', frames: [...batch, synthetic] })
    expect(state.lastEvents).toHaveLength(MAX_LAST_EVENTS)
    expect(state.lastEvents.at(-1)).toBe(batch.at(-1)!.event)
    expect(state.lastEvents[0]).toBe(batch[10].event)
    expect(state.activity).toHaveLength(MAX_ACTIVITY)
    expect(state.activity.at(-1)!.type).toBe('tool.started')
    const before = state.lastEvents
    state = reduce(state, { type: 'events', frames: [synthetic] })
    expect(state.lastEvents).toBe(before)
  })

  it('reads the events after the last one seen', () => {
    const events = [frame('a').event, frame('b').event, frame('c').event]
    expect(eventsAfter(events, events[0])).toEqual(events.slice(1))
    expect(eventsAfter(events, events[2])).toEqual([])
    expect(eventsAfter(events, undefined)).toEqual(events)
    expect(eventsAfter(events, frame('gone').event)).toEqual(events)
  })
})

describe('ask forms', () => {
  const questions = [
    { question: 'Which region?', options: [{ label: 'us-east' }, { label: 'eu-west', description: 'closer to the team' }] },
    { question: 'Anything else?' },
  ]

  it('keeps the form from ask.requested', () => {
    const state = reduce(loaded(), { type: 'event', frame: frame('ask.requested', { request_id: 'ask_2', question: 'Which region? (+1 more)', questions }) })
    expect(state.agents[AGENT].pendingAsks[0]).toEqual({ requestId: 'ask_2', question: 'Which region? (+1 more)', questions, loop: 'main' })
    expect(state.transcripts[transcriptKey(AGENT, 'main')].items[0]).toEqual(expect.objectContaining({ kind: 'ask', questions }))
  })

  it('turns the live card into the answered call, for forms and the old { question } shape', () => {
    for (const input of [{ questions }, { question: 'Proceed?' }]) {
      const form = 'questions' in input ? input.questions : [{ question: input.question }]
      let items = applyEventToItems([], { seq: 1, event_type: 'ask.requested', timestamp: 1, agent_id: AGENT, payload: { request_id: 'ask_1', question: '', questions: form } } as UmbilicalEvent)
      items = applyEventToItems(items, { seq: 2, event_type: 'tool.started', timestamp: 2, agent_id: AGENT, payload: { id: 'tu_ask', name: 'ask', input } } as UmbilicalEvent)
      expect(items).toHaveLength(1)
      expect(items[0]).toEqual(expect.objectContaining({ kind: 'tool', name: 'ask', toolUseId: 'tu_ask' }))
    }
  })
})

describe('loop-aware robustness', () => {
  it('keeps asks with the same id apart per loop', () => {
    let state = loaded()
    state = reduce(state,
      { type: 'event', frame: frame('ask.requested', { request_id: 'ask_1', question: 'main question?', questions: [{ question: 'main question?' }] }) },
      { type: 'event', frame: frame('ask.requested', { request_id: 'ask_1', question: 'researcher question?', questions: [{ question: 'researcher question?' }] }, 'consolidator') },
    )
    const researcher = { requestId: 'ask_1', question: 'researcher question?', questions: [{ question: 'researcher question?' }], loop: 'consolidator' }
    expect(state.agents[AGENT].pendingAsks).toEqual([
      { requestId: 'ask_1', question: 'main question?', questions: [{ question: 'main question?' }], loop: 'main' },
      researcher,
    ])
    state = reduce(state, { type: 'event', frame: frame('ask.resolved', { request_id: 'ask_1' }) })
    expect(state.agents[AGENT].pendingAsks).toEqual([researcher])
  })

  it('clears a stale running flag when the loop goes idle or stops without turn.completed', () => {
    const key = transcriptKey(AGENT, 'main')
    let state = reduce(loaded(),
      { type: 'event', frame: frame('turn.delta', { kind: 'text', text: 'partial' }) },
      { type: 'event', frame: frame('tool.started', { id: 'tu1', name: 'fs_read' }) },
    )
    expect(state.transcripts[key].live).toBe(true)
    state = reduce(state, { type: 'event', frame: frame('agent.state.changed', { state: 'stopped' }) })
    expect(state.transcripts[key].live).toBe(false)
    expect(state.transcripts[key].items.some(i => (i.kind === 'assistant' || i.kind === 'thinking') && i.streaming)).toBe(false)

    state = reduce(state, { type: 'event', frame: frame('turn.delta', { kind: 'text', text: 'again' }, 'consolidator') })
    expect(state.transcripts[transcriptKey(AGENT, 'consolidator')].live).toBe(true)
    state = reduce(state, { type: 'transcript/idle', key: transcriptKey(AGENT, 'consolidator') })
    expect(state.transcripts[transcriptKey(AGENT, 'consolidator')].live).toBe(false)
  })

  it('folds a tool result on a newer page back into its call on an older page', () => {
    const older = historyToItems([
      { seq: 1, role: 'assistant', content_json: [{ type: 'tool_use', id: 'tu1', name: 'fs_read', input: { path: 'mind.md' } }], created_at: 1 },
    ])
    const newer = historyToItems([
      { seq: 2, role: 'user', content_json: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'facts' }], created_at: 2 },
      { seq: 3, role: 'assistant', content_json: [{ type: 'text', text: 'done' }], created_at: 3 },
    ])
    expect(newer.filter(i => i.kind === 'tool')).toHaveLength(1)
    const merged = prependHistory(newer, older)
    const tools = merged.filter(i => i.kind === 'tool')
    expect(tools).toHaveLength(1)
    expect(tools[0]).toMatchObject({ kind: 'tool', toolUseId: 'tu1', status: 'ok', result: 'facts', input: { path: 'mind.md' } })
  })
})
