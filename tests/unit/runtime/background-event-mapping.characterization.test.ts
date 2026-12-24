/**
 * What a recorded runtime event sequence becomes for the renderer:
 * `applyBackgroundEvent` (used by the daemon's RuntimeService and by Studio's
 * event bridge), then Studio's batcher. The recording is reviewed by hand.
 */
import { describe, expect, it } from 'vitest'
import { applyBackgroundEvent, type BackgroundMappingState } from '../../../src/main/runtime/background-event-mapping'
import { BackgroundEventBatcher } from '../../../src/main/runtime/background-event-batch'
import type { BackgroundAgentEvent, RendererBackgroundAgentEvent } from '../../../src/shared/types/ipc.types'
import { CHILD_PATH, RECORDED_EVENTS, type RecordedEvent } from './background-event-mapping.fixture'

const NOW = 1_700_000_000_000
const AGENT = '/agents/agent-1.adf'

/** JSON with key order kept and `undefined` made visible. */
export function render(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (v === undefined ? '<undefined>' : v))
}

interface Recording {
  text: string
  emitted: BackgroundAgentEvent[]
  batches: RendererBackgroundAgentEvent[][]
}

function record(events: RecordedEvent[]): Recording {
  const target: BackgroundMappingState = { state: 'hibernate', activeLoops: 0, loopStates: new Map(), accumulatedText: '' }
  const lines: string[] = []
  const emitted: BackgroundAgentEvent[] = []
  const batches: RendererBackgroundAgentEvent[][] = []
  const batcher = new BackgroundEventBatcher((batch) => batches.push(batch), 60_000)
  const scrub = (s: string): string => s.split(AGENT).join('<AGENT>')
  events.forEach((event, i) => {
    lines.push(`> #${i} ${render(event)}`)
    applyBackgroundEvent(target, AGENT, event as never, (mapped) => {
      emitted.push(mapped as BackgroundAgentEvent)
      lines.push(`  emit ${scrub(render(mapped))}`)
      batcher.push(mapped as BackgroundAgentEvent)
    }, () => NOW)
    lines.push(`  state ${target.state} activeLoops ${target.activeLoops} loops ${render([...target.loopStates])} text ${render(target.accumulatedText)}`)
  })
  batcher.dispose()
  lines.push('--- renderer batches')
  for (const batch of batches) lines.push(scrub(render(batch)))
  return { text: lines.join('\n') + '\n', emitted, batches }
}

describe('background event mapping: characterization', () => {
  it('maps the recorded sequence as recorded', async () => {
    const { text } = record(RECORDED_EVENTS)
    await expect(text).toMatchFileSnapshot('./__snapshots__/background-event-mapping.txt')
  })

  it('passes nested payload objects through by reference (shallow spread only)', () => {
    const result = { content: 'r', isError: false }
    const input = { path: 'a.md' }
    const content = [{ type: 'text', text: 't' }]
    const { emitted } = record([
      { type: 'tool_call_start', payload: { name: 'fs_read', input, id: 't1' }, timestamp: 1 },
      { type: 'tool_call_result', payload: { name: 'fs_read', id: 't1', result }, timestamp: 2 },
      { type: 'turn_complete', payload: { content }, timestamp: 3 },
    ])
    expect(emitted[0].payload.input).toBe(input)
    expect(emitted[1].payload.result).toBe(result)
    expect(emitted[2].payload.content).toBe(content)
  })

  it('a child created event keys the batcher on the child path', () => {
    const { batches } = record([
      { type: 'adf_file_created', payload: { filePath: CHILD_PATH }, timestamp: 1 },
    ])
    expect(batches.flat().map(e => e.payload.filePath)).toEqual([CHILD_PATH])
  })
})
