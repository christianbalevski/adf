/** debounce_ms on on_file_change: one delivery after the quiet period, with the newest change of each path. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TriggerEvaluator } from '../../../src/main/runtime/trigger-evaluator'
import { MAX_QUEUE_DEPTH } from '../../../src/main/runtime/system-dispatch-limits'
import { DEFAULT_AGENT_CONFIG } from '../../../src/shared/constants/adf-defaults'
import type { AgentConfig, TriggerTarget } from '../../../src/shared/types/adf-v02.types'

let evaluator: TriggerEvaluator
let fired: unknown[]
let text: Record<string, string>

function watch(target: TriggerTarget): void {
  const config = structuredClone(DEFAULT_AGENT_CONFIG) as AgentConfig
  config.triggers = { on_file_change: { enabled: true, targets: [{ debounce_ms: 100, ...target }] } }
  evaluator = new TriggerEvaluator(config)
  evaluator.setWorkspace({ readFile: (path: string) => text[path] ?? null, getFileMeta: () => null } as never)
  evaluator.on('trigger', d => fired.push(d))
}
function save(path: string, content: string): void {
  const before = text[path] ?? ''
  text[path] = content
  evaluator.onFileChange(path, 'modified', content, before, { source: 'system:studio' })
}
const change = (path: string, diff: string) => ({ type: 'file_change', data: { path, diff: expect.stringContaining(diff) } })

beforeEach(() => { vi.useFakeTimers(); fired = []; text = { 'a.md': 'a0', 'b.md': 'b0' } })
afterEach(() => { evaluator.dispose(); vi.useRealTimers() })

it('delivers every path once, each with the diff of the whole window', () => {
  watch({ scope: 'agent', loop: 'side' })
  save('a.md', 'a1'); save('b.md', 'b1'); save('a.md', 'a2')
  vi.advanceTimersByTime(100)
  expect(fired).toMatchObject([{ scope: 'agent', loop: 'side', count: 2, events: [change('b.md', '-b0\n+b1'), change('a.md', '-a0\n+a2')] }])
})

it('delivers one path as a single event, and starts empty after a delivery', () => {
  watch({ scope: 'agent' })
  save('a.md', 'a1'); save('a.md', 'a2')
  vi.advanceTimersByTime(100)
  save('b.md', 'b1')
  vi.advanceTimersByTime(100)
  expect(fired).toMatchObject([{ event: change('a.md', '-a0\n+a2') }, { event: change('b.md', '-b0\n+b1') }])
})

it('holds at most MAX_QUEUE_DEPTH paths, the newest ones', () => {
  watch({ scope: 'agent' })
  for (let i = 0; i < MAX_QUEUE_DEPTH + 1; i++) save(`f-${i}.md`, 'x')
  vi.advanceTimersByTime(100)
  expect(fired).toMatchObject([{ count: MAX_QUEUE_DEPTH }])
  expect((fired[0] as { events: Array<{ data: { path: string } }> }).events[0].data.path).toBe('f-1.md')
})

it('a system target still gets one event, the last', () => {
  watch({ scope: 'system', lambda: 'lib/x.ts:run' })
  save('a.md', 'a1'); save('b.md', 'b1')
  vi.advanceTimersByTime(100)
  expect(fired).toMatchObject([{ scope: 'system', event: change('b.md', '-b0\n+b1') }])
})
