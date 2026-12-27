import { afterEach, describe, expect, it, vi } from 'vitest'
import { statusHandlers } from '../../../src/main/tools/shell/commands/status'
import type { CommandContext } from '../../../src/main/tools/shell/commands/types'

/**
 * `status` promised "token usage, budget remaining" but printed neither: the
 * only extra line read `limits.token_budget`, a field that has never existed.
 * It now reports the current loop's token usage, counted the same way as the
 * daemon's /agents/:id/usage.
 */

const status = statusHandlers.find((h) => h.name === 'status')!

function run(loop: () => unknown[], limits: Record<string, unknown> = {}) {
  const ctx = {
    stdin: '',
    args: [],
    flags: {},
    config: {
      name: 'agent-1',
      state: 'active',
      model: { provider: 'anthropic', model_id: 'claude-x' },
      autonomous: false,
      limits,
    },
    workspace: { getLoopUsageRows: loop },
  } as unknown as CommandContext
  return status.execute(ctx)
}

describe('shell status', () => {
  it('reports token usage summed over the current loop', async () => {
    const r = await run(() => [
      { role: 'user', content_json: [] },
      { role: 'assistant', model: 'claude-x', tokens: { input: 10_000, output: 1_200, cache_read: 8_000 } },
      { role: 'assistant', model: 'claude-y', tokens: { input: 2_500, output: 300, cache_read: 0 } },
    ])
    expect(r.exit_code).toBe(0)
    expect(r.stdout).toContain('Model:     anthropic/claude-x')
    expect(r.stdout).toContain(
      'Tokens:    14,000 total: 12,500 in (8,000 cached), 1,500 out; 2 calls in the current loop',
    )
  })

  it('counts cache inside input, never on top of it', async () => {
    const r = await run(() => [
      { role: 'assistant', tokens: { input: 10_000, output: 500, cache_read: 6_000, cache_write: 3_000 } },
    ])
    expect(r.stdout).toContain('Tokens:    10,500 total: 10,000 in (6,000 cached), 500 out; 1 call in the current loop')
  })

  it('flags rows the provider reported no usage for, as the context breakdown does', async () => {
    const r = await run(() => [
      { role: 'assistant', tokens: { input: 1_000, output: 100, cache_read: 0 } },
      { role: 'assistant', tokens: { input: 900, output: 50, estimated: true } },
      { role: 'assistant', tokens: { input: 800, output: 40 } },
    ])
    expect(r.stdout).toContain('Tokens:    2,890 total: 2,700 in, 190 out; 3 calls (2 estimated) in the current loop')
  })

  it('says so when the loop has no usage yet', async () => {
    const r = await run(() => [{ role: 'user', content_json: [] }])
    expect(r.stdout).toContain('Tokens:    none recorded in the current loop')
  })

  it('still prints the rest when the loop cannot be read', async () => {
    const r = await run(() => { throw new Error('locked') })
    expect(r.exit_code).toBe(0)
    expect(r.stdout).toContain('State:     active')
    expect(r.stdout).toContain('Tokens:    unavailable')
  })

  it('no longer prints a budget line for a field the runtime never had', async () => {
    const r = await run(() => [], { token_budget: 50_000 })
    expect(r.stdout).not.toContain('Budget')
  })

  it('describes what it prints', () => {
    expect(status.helpText).toContain('token usage')
    expect(status.helpText).not.toContain('budget')
  })
})

describe('shell wait', () => {
  afterEach(() => { vi.useRealTimers() })
  const wait = statusHandlers.find((h) => h.name === 'wait')!
  const waitFor = async (status: string) => {
    vi.useFakeTimers()
    const executeTool = vi.fn(async () => ({ content: JSON.stringify([{ status }]), isError: false }))
    const waiting = wait.execute({ args: ['task_1'], toolRegistry: { executeTool } } as unknown as CommandContext)
    await vi.advanceTimersByTimeAsync(31_000)
    return { result: await waiting, reads: executeTool.mock.calls.length }
  }

  it.each(['completed', 'failed', 'denied', 'cancelled'])('ends at once for a task that is %s', async (status) => {
    const { result, reads } = await waitFor(status)
    expect(result).toMatchObject({ exit_code: 0, stdout: `Task task_1: ${status}` })
    expect(reads).toBe(1)
  })

  it('waits for one that is not', async () => {
    expect((await waitFor('pending_approval')).result.stderr).toContain('timed out')
  })
})
