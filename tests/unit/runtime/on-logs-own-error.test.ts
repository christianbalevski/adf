/**
 * An on_logs dispatch that is refused, dropped or fails logs its own error.
 * That row must not fire on_logs again: with no real async work in between,
 * the two chase each other in microtasks and the process hangs.
 */
import { AgentNetworks } from '../../../src/main/services/agent-network'
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { AgentRuntimeBuilder } from '../../../src/main/runtime/agent-runtime-builder'
import { CodeSandboxService } from '../../../src/main/runtime/code-sandbox'
import { createHeadlessAgent, MockLLMProvider } from '../../../src/main/runtime/headless'
import type { SystemScopeHandler } from '../../../src/main/runtime/system-scope-handler'
import { clearAllUmbilicalBuses } from '../../../src/main/runtime/umbilical-bus'

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/** Far above what any case here logs. */
const LOG_LIMIT = 1_000

const sandboxes: CodeSandboxService[] = []
afterEach(() => {
  for (const sandbox of sandboxes.splice(0)) sandbox.destroyAll()
  clearAllUmbilicalBuses()
})

async function build(target: Record<string, unknown>, patch: Record<string, unknown> = {}) {
  const filePath = join(mkdtempSync(join(tmpdir(), 'adf-on-logs-own-')), 'agent.adf')
  createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'agent', provider: new MockLLMProvider() }).dispose()
  const workspace = AdfWorkspace.open(filePath)
  workspace.setAgentConfig({
    ...workspace.getAgentConfig(),
    ...patch,
    triggers: { on_logs: { enabled: true, targets: [{ scope: 'system', ...target }] } },
  } as never)

  // Past the limit insertLog throws, which every writer here swallows: a
  // runaway ends as a failed expectation instead of hanging the test run.
  const rows: string[] = []
  const insertLog = workspace.insertLog.bind(workspace)
  workspace.insertLog = (level, origin, event, ...rest) => {
    rows.push(`${origin}/${event}`)
    if (rows.length > LOG_LIMIT) throw new Error('log runaway')
    insertLog(level, origin, event, ...rest)
  }

  const sandbox = new CodeSandboxService()
  sandboxes.push(sandbox)
  const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(), codeSandboxService: sandbox, podmanService: null }).build({
    workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider(),
  })
  return { agent, workspace, rows, count: (row: string) => rows.filter(r => r === row).length }
}

const ERRORS = { filter: { level: ['error'] } }

describe('on_logs does not fire for the errors of its own dispatches', () => {
  it('an error logged while the agent stops is written and dispatches nothing', async () => {
    const { agent, workspace, count } = await build({ lambda: 'lib/rec.ts:on', ...ERRORS })
    // A dispatch in flight: the graceful stop waits for it.
    agent.executor.setSystemScopeHandler({ execute: () => sleep(50) } as unknown as SystemScopeHandler)
    workspace.insertLog('error', 'test', 'first', null, 'before')
    await sleep(5)
    const stopping = agent.stop()
    workspace.insertLog('error', 'test', 'late', null, 'boom')
    await stopping
    expect(count('runtime/trigger_error')).toBe(0)
    expect(workspace.getLogs().map(l => l.message)).toContain('boom')
    await agent.disposeAsync()
  })

  it('an error logged while the agent starts is refused once', async () => {
    const { agent, count } = await build({ lambda: 'lib/rec.ts:on', ...ERRORS }, {
      umbilical_taps: [{ name: 't', lambda: 'lib/missing.ts:on', filter: { event_types: ['db.write'], allow_wildcard: false }, exclude_own_origin: true, max_rate_per_sec: 100 }],
    })
    expect(count('umbilical_tap/register_failed')).toBe(1)
    expect(count('runtime/trigger_error')).toBe(1)
    await agent.disposeAsync()
  })

  it('a lambda file that does not exist fails once per error', async () => {
    const { agent, workspace, count } = await build({ lambda: 'lib/missing.ts:on', ...ERRORS })
    workspace.insertLog('error', 'test', 'one', null, 'boom')
    await sleep(100)
    expect(count('lambda/on_logs')).toBe(1)
    await agent.disposeAsync()
  })

  it('a full lane drops the overflow once per error', async () => {
    const { agent, workspace, count } = await build({ lambda: 'lib/rec.ts:on', ...ERRORS })
    let runs = 0
    agent.executor.setSystemScopeHandler({
      execute: async () => { runs++; await sleep(1); return undefined },
    } as unknown as SystemScopeHandler)
    for (let i = 0; i < 70; i++) workspace.insertLog('error', 'test', 'burst', null, `boom ${i}`)
    await sleep(50)
    // 1 running and 64 waiting; the other 5 are dropped and reported.
    expect(count('runtime/trigger_error')).toBe(5)
    expect(count('lambda/on_logs')).toBe(5)
    for (let i = 0; i < 200 && runs < 65; i++) await sleep(10)
    expect(runs).toBe(65)
    await agent.disposeAsync()
  })

  it('a shell command target runs once per log row, at any level', async () => {
    const { agent, workspace, count } = await build({ command: 'echo hi' })
    await sleep(200)
    const before = count('lambda/on_logs')
    workspace.insertLog('info', 'test', 'one', null, 'hello')
    await sleep(300)
    expect(count('lambda/on_logs') - before).toBe(1)
    await agent.disposeAsync()
  })
})
