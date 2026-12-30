import { AgentNetworks } from '../../../src/main/services/agent-network'
import { describe, it, expect, afterAll, afterEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { z } from 'zod'
import { SysFetchTool } from '../../../src/main/tools/built-in/sys-fetch.tool'
import { ToolRegistry, stopToolCalls, stoppedToolCallsRunning } from '../../../src/main/tools/tool-registry'
import type { Tool } from '../../../src/main/tools/tool.interface'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { runTask } from '../../../src/main/runtime/task-run'

/**
 * Kill aborts every tool call in flight, whoever made it, and reports the stop
 * incomplete while any of them has not returned. A tool that ignores the
 * abort is not reported stopped (and its task not cancelled) until it returns.
 */

const servers: Server[] = []
const files: string[] = []
afterAll(() => {
  for (const s of servers) { s.closeAllConnections(); s.close() }
  for (const f of files) for (const suffix of ['', '-shm', '-wal']) if (existsSync(f + suffix)) unlinkSync(f + suffix)
})

/** A server that accepts requests and never answers them. */
async function hangingServer(): Promise<string> {
  const server = createServer(() => { /* never responds */ })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/`
}

/** A tool that ignores its signal and returns only when `finish` is called. */
function ignoringTool(): { tool: Tool; finish: () => void; aborted: () => boolean } {
  let finish!: () => void
  let signal: AbortSignal | undefined
  const tool: Tool = {
    name: 'ignores_abort',
    description: 'test tool',
    inputSchema: z.object({}),
    category: 'general',
    execute: (_input, _ws, context) => {
      signal = context?.signal
      return new Promise((resolve) => { finish = () => resolve({ content: 'finished anyway', isError: false }) })
    },
    toProviderFormat: () => ({ name: 'ignores_abort', description: 'test tool', input_schema: {} }),
  }
  return { tool, finish: () => finish(), aborted: () => signal?.aborted === true }
}

function newWorkspace(): AdfWorkspace {
  const path = join(tmpdir(), `adf-kill-tools-${Date.now()}-${files.length}.adf`)
  files.push(path)
  return AdfWorkspace.create(path, { name: 'killed' })
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

afterEach(async () => {
  // Nothing from one test may linger into the next one's Kill.
  expect(await stopToolCalls(1_000)).toEqual([])
})

describe('Kill stops tool calls in flight', () => {
  it('aborts a hanging sys_fetch made with no turn or task signal (a trigger lambda), and the stop is complete', async () => {
    const url = await hangingServer()
    const registry = new ToolRegistry()
    registry.register(new SysFetchTool(new AgentNetworks()))
    const ws = { getAgentConfig: () => ({ id: 'agent-1' }), insertLog: () => {} } as unknown as AdfWorkspace
    const started = Date.now()
    const call = registry.executeTool('sys_fetch', { url, timeout_ms: 60_000 }, ws)
    await tick(100)

    expect(await stopToolCalls(5_000)).toEqual([])
    const result = await call
    expect(Date.now() - started).toBeLessThan(3_000)
    expect(result.isError).toBe(true)
    expect(result.content).toContain('Request stopped')
    expect(stoppedToolCallsRunning()).toEqual([])
  })

  it('a turn interrupt aborts a hanging sys_fetch through the call signal', async () => {
    const url = await hangingServer()
    const registry = new ToolRegistry()
    registry.register(new SysFetchTool(new AgentNetworks()))
    const ws = { getAgentConfig: () => ({ id: 'agent-1' }), insertLog: () => {} } as unknown as AdfWorkspace
    const turn = new AbortController()
    const call = registry.executeTool('sys_fetch', { url, timeout_ms: 60_000 }, ws, { signal: turn.signal })
    await tick(100)
    turn.abort()
    const result = await call
    expect(result.content).toContain('Request stopped')
  })

  it('a tool that ignores the abort keeps the stop incomplete until it returns', async () => {
    const registry = new ToolRegistry()
    const ignoring = ignoringTool()
    registry.register(ignoring.tool)
    const ws = newWorkspace()
    const call = registry.executeTool('ignores_abort', {}, ws)

    const running = await stopToolCalls(50)
    expect(ignoring.aborted()).toBe(true)
    expect(running).toEqual([`ignores_abort (${basename(ws.getFilePath())})`])
    expect(stoppedToolCallsRunning()).toEqual(running)

    ignoring.finish()
    await call
    expect(stoppedToolCallsRunning()).toEqual([])
    ws.close()
  })

  it("its task reads running until the run returns, then cancelled; the agent's stop reports nothing", async () => {
    const registry = new ToolRegistry()
    const ignoring = ignoringTool()
    registry.register(ignoring.tool)
    const ws = newWorkspace()
    ws.insertTask('task_k', 'ignores_abort', '{}', 'agent')
    const reports: string[] = []
    const outcome = runTask(ws, 'task_k', 'ignores_abort', (_id, _tool, status) => { reports.push(status) },
      (signal) => registry.executeTool('ignores_abort', {}, ws, { signal, taskId: 'task_k' }))

    // Kill: the agent stops (its task runs are aborted), then the tool calls.
    ws.abortTaskRuns()
    expect(await stopToolCalls(50)).toHaveLength(1)
    expect(ignoring.aborted()).toBe(true)
    await tick()
    expect(ws.getTask('task_k')?.status).toBe('running')

    ignoring.finish()
    await outcome
    expect(ws.getTask('task_k')).toMatchObject({ status: 'cancelled', error: 'Agent stopped before the task finished', result: null })
    expect(reports).toEqual([])
    expect(stoppedToolCallsRunning()).toEqual([])
    ws.close()
  })

  it('a call that returns on its own before the Kill is not reported', async () => {
    const registry = new ToolRegistry()
    const ignoring = ignoringTool()
    registry.register(ignoring.tool)
    const ws = newWorkspace()
    const call = registry.executeTool('ignores_abort', {}, ws)
    ignoring.finish()
    await call
    expect(await stopToolCalls(50)).toEqual([])
    ws.close()
  })
})
