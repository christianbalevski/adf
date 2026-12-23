// TUI hot paths (opt-in: RUN_BENCH=1). Public APIs only, so the same file
// gives before/after numbers on any branch:
//   - a streamed, expanded thinking block (Ink render per frame + heap growth:
//     Ink's text caches keep every distinct string they measure)
//   - the chat's per-render height of a long streaming answer
//   - the reducer applying one batch of events onto a full event log
//   - store change notifications while the daemon floods the event stream
import { EventEmitter } from 'node:events'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import React from 'react'
import { Box, render } from 'ink'
import { afterAll, describe, it } from 'vitest'
import { ThemeContext, createTheme } from '../../src/main/tui/app/theme'
import { TranscriptItemView } from '../../src/main/tui/views/chat/Transcript'
import { itemHeight } from '../../src/main/tui/views/chat/model'
import { parseBlocks } from '../../src/main/tui/ui/Markdown'
import { initialState, tuiReducer } from '../../src/main/tui/state/reducer'
import { createTuiStore } from '../../src/main/tui/state/store'
import { DaemonClient } from '../../src/main/tui/api/client'
import type { AgentSummary, DaemonEventFrame } from '../../src/main/tui/api/types'
import type { AssistantItem, ThinkingItem, TuiState } from '../../src/main/tui/state/types'
import { AGENT_1_ID, startMockDaemon } from '../tui/fixtures/mock-daemon'

const RUN = process.env.RUN_BENCH === '1'
const results: Record<string, number> = {}
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]
const report = (name: string, value: number) => {
  results[name] = Number(value.toFixed(3))
  process.stderr.write(`[tui bench] ${name}: ${value.toFixed(3)}\n`)
}

setFlagsFromString('--expose-gc')
const gc = runInNewContext('gc') as () => void
const heapMb = () => { gc(); gc(); return process.memoryUsage().heapUsed / 1e6 }

class Output extends EventEmitter {
  isTTY = true
  columns = 120
  rows = 34
  write = () => true
}
class Input extends EventEmitter {
  isTTY = true
  setEncoding() {}
  setRawMode() {}
  resume() {}
  pause() {}
  ref() {}
  unref() {}
  read = () => null
}

const paragraph = (i: number) => `Step ${i}: weigh the options, check the file it named, and note what the result implies for the next call. `.repeat(3)

describe.skipIf(!RUN)('tui bench', () => {
  afterAll(() => { process.stderr.write(`[tui bench] ${JSON.stringify(results)}\n`) })

  it('streams an expanded thinking block', async () => {
    const theme = createTheme({ mono: true })
    const view = (text: string) => {
      const item: ThinkingItem = { id: 'live', at: 1, kind: 'thinking', text, streaming: true }
      return <ThemeContext.Provider value={theme}><Box width={120} height={30} overflow="hidden" justifyContent="flex-end" flexDirection="column"><Box flexDirection="column" flexShrink={0}><TranscriptItemView item={item} width={120} selected={false} expanded={false} showThinking queued={false} viewportHeight={30} clipBottom={0} /></Box></Box></ThemeContext.Provider>
    }
    const instance = render(view(''), { stdout: new Output() as unknown as NodeJS.WriteStream, stdin: new Input() as unknown as NodeJS.ReadStream, stderr: new Output() as unknown as NodeJS.WriteStream, debug: true, interactive: true, exitOnCtrlC: false, patchConsole: false })
    await instance.waitUntilRenderFlush()
    const heapBefore = heapMb()
    // ~60K chars in 200 frames, a line break per paragraph as models write.
    let text = ''
    const ms: number[] = []
    for (let i = 0; i < 200; i++) {
      text += paragraph(i) + (i % 2 ? '\n' : '')
      const start = performance.now()
      instance.rerender(view(text))
      await instance.waitUntilRenderFlush()
      ms.push(performance.now() - start)
    }
    report('thinking_60k_frame_ms_last50_median', median(ms.slice(-50)))
    report('thinking_60k_heap_growth_mb', heapMb() - heapBefore)
    instance.unmount()
    instance.cleanup()
  }, 120_000)

  it('measures a long streaming answer for the chat window', () => {
    let text = ''
    for (let i = 0; text.length < 52_000; i++) text += (i % 10 === 0 ? '\n## Heading\n' : '') + (i % 7 === 0 ? '- item ' : '') + 'Some **bold** text with `code` and a [link](http://x.y) that goes on to fill the line. ' + (i % 3 === 0 ? '\n\n' : '\n')
    const ms: number[] = []
    const both: number[] = []
    for (let i = 0; i < 200; i++) {
      const item: AssistantItem = { id: 'live', at: 1, kind: 'assistant', text: text + i, streaming: true }
      const start = performance.now()
      itemHeight(item, 120, { expanded: false, showThinking: false })
      ms.push(performance.now() - start)
      // The frame's render parses the same text again.
      parseBlocks(item.text)
      both.push(performance.now() - start)
    }
    report('answer_52k_item_height_ms_median', median(ms.slice(20)))
    report('answer_52k_measure_and_parse_ms_median', median(both.slice(20)))
  })

  it('applies a batch of 20 events onto a full event log', () => {
    const agents: AgentSummary[] = [{ id: 'agent-1', filePath: null, name: 'agent-1', handle: 'agent-1', autostart: false }]
    let state: TuiState = tuiReducer(initialState('http://127.0.0.1:9'), { type: 'agents/loaded', agents })
    let seq = 0
    const frame = (): DaemonEventFrame => ({ cursor: ++seq, event: { seq, event_type: seq % 4 ? 'turn.delta' : 'tool.started', timestamp: seq, source: 'bench', agent_id: 'agent-2', payload: { kind: 'text', text: 'x' } } })
    for (let i = 0; i < 300; i++) state = tuiReducer(state, { type: 'events', frames: Array.from({ length: 20 }, frame) })
    const ms: number[] = []
    for (let i = 0; i < 300; i++) {
      const frames = Array.from({ length: 20 }, frame)
      const start = performance.now()
      state = tuiReducer(state, { type: 'events', frames })
      ms.push(performance.now() - start)
    }
    report('reducer_batch20_full_log_ms_median', median(ms))
  })

  it('notifies subscribers at a bounded rate while events flood in', async () => {
    const mock = await startMockDaemon({ stepMs: 5 })
    const store = createTuiStore({ client: new DaemonClient({ baseUrl: mock.url }), clientSessions: false })
    try {
      await store.start()
      let notifications = 0
      const unsubscribe = store.subscribe(() => { notifications++ })
      const before = store.getState().lastEvents.length
      const started = performance.now()
      // Bursts of 20 events for 2 s, as a busy daemon writes them.
      while (performance.now() - started < 2000) {
        for (let i = 0; i < 20; i++) mock.emit({ event_type: 'turn.delta', agent_id: AGENT_1_ID, payload: { kind: 'text', text: 'token ' } })
        await new Promise(r => setTimeout(r, 2))
      }
      await new Promise(r => setTimeout(r, 200))
      const seconds = (performance.now() - started) / 1000
      unsubscribe()
      report('flood_notifications_per_s', notifications / seconds)
      report('flood_events_per_s', (store.getState().lastEvents.length - before) / seconds)
    } finally {
      await store.close()
      await mock.close()
    }
  }, 30_000)
})
