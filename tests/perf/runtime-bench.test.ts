import { AgentNetworks } from '../../src/main/services/agent-network'
import { describe, it, expect, vi, afterAll } from 'vitest'
import { performance } from 'perf_hooks'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), on: () => {}, getName: () => 't', getVersion: () => '0' },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() },
  shell: { openExternal: async () => {} },
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
  BrowserWindow: class {},
  dialog: {},
}))

import { AdfWorkspace } from '../../src/main/adf/adf-workspace'
import { AdfCallHandler } from '../../src/main/runtime/adf-call-handler'
import { CodeSandboxService } from '../../src/main/runtime/code-sandbox'
import { PreLlmHookRunner, type PreLlmHookRequest } from '../../src/main/runtime/pre-llm-hook'
import { TapManager } from '../../src/main/runtime/tap-manager'
import { UmbilicalBus } from '../../src/main/runtime/umbilical-bus'
import { TriggerEvaluator } from '../../src/main/runtime/trigger-evaluator'
import { ToolRegistry } from '../../src/main/tools/tool-registry'
import { convertMessages } from '../../src/main/providers/ai-sdk-provider'
import { buildAgentCard } from '../../src/main/services/mesh-server'
import type { AgentConfig } from '../../src/shared/types/adf-v02.types'
import type { LLMMessage } from '../../src/shared/types/provider.types'
import type { LLMProvider } from '../../src/main/providers/provider.interface'

/**
 * Runtime hot-path benchmarks (opt-in: RUN_BENCH=1). Every op goes through a
 * public API that exists on both sides of the lambda-call and diff changes,
 * so the same file compares any two revisions. "main ms" is main-thread busy
 * time (event-loop utilization) — sandbox workers run off it. Medians of RUNS.
 * Results go to BENCH_OUT as JSON when set.
 */

const RUN = process.env.RUN_BENCH === '1'
const RUNS = 7
const results: Record<string, number | boolean> = {}
const dir = mkdtempSync(join(tmpdir(), 'adf-runtime-bench-'))

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

function record(name: string, value: number | boolean): void {
  results[name] = typeof value === 'number' ? Number(value.toFixed(3)) : value
  console.log(`[bench] ${name}: ${results[name]}`)
}

/** Main-thread busy ms and wall ms of one awaited operation. */
async function measure<T>(fn: () => Promise<T>): Promise<{ main: number; wall: number; value: T }> {
  const elu = performance.eventLoopUtilization()
  const start = performance.now()
  const value = await fn()
  const wall = performance.now() - start
  return { main: performance.eventLoopUtilization(elu).active, wall, value }
}

function history(bytes: number): LLMMessage[] {
  const messages: LLMMessage[] = []
  const text = 'lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(40)
  for (let i = 0; messages.length * text.length < bytes; i++) {
    messages.push({ role: i % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: `${i} ${text}` }] })
  }
  return messages
}

function workspace(name: string): AdfWorkspace {
  return AdfWorkspace.create(join(dir, `${name}.adf`), { name })
}

describe.skipIf(!RUN)('runtime bench', () => {
  const sandbox = new CodeSandboxService()

  afterAll(() => {
    sandbox.destroyAll()
    if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, JSON.stringify(results, null, 2))
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* open handles on Windows */ }
  })

  it('pre-LLM hook on a 0.5 MB history', async () => {
    const ws = workspace('hook')
    ws.writeFile('lib/hook.js', 'export function main({ request }) { return request }')
    const config: AgentConfig = { ...ws.getAgentConfig(), pre_llm_hook: { source: 'lib/hook.js:main' } }
    const handler = new AdfCallHandler({ networks: new AgentNetworks(), toolRegistry: new ToolRegistry(), workspace: ws, config, provider: {} as LLMProvider })
    const runner = new PreLlmHookRunner(ws, sandbox, handler, config.id)
    const messages = history(512 * 1024)
    const request = (): PreLlmHookRequest => ({ system: 'system', messages, tools: [], options: {} })

    const main: number[] = []
    const wall: number[] = []
    const convert: number[] = []
    let previous = (await runner.transform(config, request())).messages
    convertMessages(previous)
    for (let i = 0; i < RUNS + 1; i++) {
      // A step appends to the history, as a tool round does.
      messages.push({ role: i % 2 ? 'user' : 'assistant', content: [{ type: 'text', text: `step ${i}` }] })
      const step = await measure(() => runner.transform(config, request()))
      const start = performance.now()
      convertMessages(step.value.messages)
      if (i === 0) continue
      main.push(step.main)
      wall.push(step.wall)
      convert.push(performance.now() - start)
      previous = step.value.messages
    }
    expect(previous.length).toBe(messages.length)
    record('hook_transform_main_ms', median(main))
    record('hook_transform_wall_ms', median(wall))
    record('hook_step_provider_convert_ms', median(convert))
    ws.dispose()
  }, 120_000)

  it('umbilical tap dispatch', async () => {
    const ws = workspace('tap')
    // A tap lambda of library size: the per-event cost scales with it.
    const helpers = Array.from({ length: 400 }, (_, i) => `function helper${i}(x) { return x + ${i} }`).join('\n')
    ws.writeFile('lib/tap.js', `${helpers}\nexport async function onEvent(event) { return event.seq }`)
    const config = ws.getAgentConfig()
    const handler = new AdfCallHandler({ networks: new AgentNetworks(), toolRegistry: new ToolRegistry(), workspace: ws, config, provider: {} as LLMProvider })
    const bus = new UmbilicalBus(config.id)
    const taps = new TapManager(config.id, ws, bus, sandbox, handler)
    await taps.register([{
      name: 'bench', lambda: 'lib/tap.js:onEvent', filter: { event_types: ['bench.event'], allow_wildcard: false },
      exclude_own_origin: true, max_rate_per_sec: 10_000,
    }])
    const execute = sandbox.execute.bind(sandbox)
    let left = 0
    let allDone = (): void => {}
    sandbox.execute = async (...args: Parameters<CodeSandboxService['execute']>) => {
      try { return await execute(...args) } finally { if (--left === 0) allDone() }
    }
    const payload = { rows: Array.from({ length: 20 }, (_, i) => ({ id: i, name: `row-${i}` })) }
    const publish = (n: number): Promise<void> => new Promise(resolve => {
      left = n
      allDone = resolve
      for (let i = 0; i < n; i++) bus.publish({ event_type: 'bench.event', agentId: config.id, source: 'bench', timestamp: Date.now(), payload } as never)
    })
    await publish(5)
    const perEvent: number[] = []
    for (let i = 0; i < RUNS; i++) {
      const run = await measure(() => publish(20))
      perEvent.push(run.main / 20)
    }
    sandbox.execute = execute
    record('tap_dispatch_main_ms', median(perEvent))
    taps.dispose()
    ws.dispose()
  }, 120_000)

  it('file-change diff of a 999-line file with one changed line', () => {
    const evaluator = new TriggerEvaluator({
      id: 'agent-1', name: 'agent-1',
      triggers: { on_file_change: { enabled: true, targets: [{ scope: 'system' }] } },
    } as unknown as AgentConfig)
    evaluator.on('trigger', () => {})
    const before = Array.from({ length: 999 }, (_, i) => `line number ${i} with some text`)
    const after = before.slice()
    after[500] = 'changed'
    const times: number[] = []
    for (let i = 0; i < RUNS + 2; i++) {
      const start = performance.now()
      evaluator.onFileChange('notes.txt', 'modified', after.join('\n'), before.join('\n'))
      times.push(performance.now() - start)
    }
    record('file_change_diff_999_lines_ms', median(times.slice(2)))
    evaluator.dispose()
  })

  it('agent card build and signature stability', () => {
    const ws = workspace('card')
    ws.generateIdentityKeys(null)
    const agent = {
      handle: 'agent-1', filePath: ws.getFilePath(), config: ws.getAgentConfig(), workspace: ws,
      triggerEvaluator: null, adfCallHandler: null, codeSandboxService: null,
      getSigningKey: () => ws.getSigningKeys(null)?.privateKey ?? null,
    }
    const first = buildAgentCard(agent, '127.0.0.1', 7295)
    const times: number[] = []
    let last = first
    for (let i = 0; i < 50; i++) {
      const start = performance.now()
      last = buildAgentCard(agent, '127.0.0.1', 7295)
      times.push(performance.now() - start)
    }
    record('agent_card_build_ms', median(times))
    // A stable signature lets peers' verification memo hit on every refresh.
    record('agent_card_signature_stable', last.signature === first.signature)
    ws.dispose()
  })
})
