/**
 * Where the LLM loop offers `_async`: tools that wait on something external
 * (EXTERNAL_WAIT_TOOLS), MCP server tools, and any tool restricted for this
 * agent — a restricted call waits on the owner, so `_async` lets the agent keep
 * working until the owner decides. Elsewhere the flag is not offered and the
 * call runs in the turn. Code may still run any task-capable tool as a task.
 *
 * Task-backed approvals: the agent's own (unauthorized) code may deny one,
 * the outcome is reported once, and a restart reopens it instead of cancelling.
 */

import { AgentNetworks } from '../../../src/main/services/agent-network'
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { AgentRuntimeBuilder } from '../../../src/main/runtime/agent-runtime-builder'
import { CodeSandboxService } from '../../../src/main/runtime/code-sandbox'
import { createHeadlessAgent, MockLLMProvider } from '../../../src/main/runtime/headless'
import { EXTERNAL_WAIT_TOOLS } from '../../../src/main/tools/built-in/loop-reset-tools'
import { createDispatch, createEvent } from '../../../src/shared/types/adf-event.types'
import type { CreateMessageOptions, LLMProvider } from '../../../src/main/providers/provider.interface'
import type { LLMResponse } from '../../../src/shared/types/provider.types'
import type { AgentExecutionEvent } from '../../../src/shared/types/ipc.types'

const cleanupDirs: string[] = []
const sandboxes: CodeSandboxService[] = []
afterEach(() => {
  for (const sandbox of sandboxes.splice(0)) sandbox.destroyAll()
  for (const dir of cleanupDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* Windows file locks */ }
  }
})

const chatDispatch = () => createDispatch(
  createEvent({
    type: 'chat',
    source: 'test',
    data: { message: { seq: 0, role: 'user', content_json: [{ type: 'text', text: 'go' }], created_at: Date.now() } },
  }),
  { scope: 'agent' },
)

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/** Serves one tool_use, then an end_turn reply; records what it was offered. */
class ScriptedProvider implements LLMProvider {
  readonly name = 'scripted'
  readonly modelId = 'scripted-v1'
  offered: CreateMessageOptions['tools'] = []
  results: unknown[] = []
  private calls = 0
  constructor(private tool: string, private input: Record<string, unknown>) {}
  async createMessage(opts: CreateMessageOptions): Promise<LLMResponse> {
    this.calls++
    if (this.calls === 1) {
      this.offered = opts.tools
      return {
        id: 'r1',
        content: [{ type: 'tool_use', id: 'toolu_1', name: this.tool, input: this.input }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 1, output_tokens: 1 },
      }
    }
    this.results.push(opts.messages[opts.messages.length - 1]?.content)
    return { id: `r${this.calls}`, content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }
  }
  async validateConfig(): Promise<{ valid: boolean }> { return { valid: true } }
}

function newAgentFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'adf-async-offer-'))
  cleanupDirs.push(dir)
  const filePath = join(dir, 'agent-1.adf')
  createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'agent-1', provider: new MockLLMProvider() }).dispose()
  return filePath
}

async function open(filePath: string, provider: LLMProvider, opts: { restricted?: string[]; sandbox?: boolean; enable?: string[]; restrictedMethods?: string[] } = {}) {
  const workspace = AdfWorkspace.open(filePath)
  const config = workspace.getAgentConfig()
  // Enable the turn-bound tools so their schemas and refusals are exercised.
  const turnBound = ['ask', 'loop_clear', 'loop_compact', ...(opts.enable ?? [])]
  const restricted = new Set(opts.restricted ?? [])
  config.tools = [
    ...config.tools.filter(t => !turnBound.includes(t.name)),
    ...turnBound.map(name => ({ name, enabled: true, visible: true }) as never),
  ].map(t => (restricted.has(t.name) ? { ...t, enabled: true, restricted: true } : t))
  if (opts.restrictedMethods) config.code_execution = { ...config.code_execution!, restricted_methods: opts.restrictedMethods }
  workspace.setAgentConfig(config)
  let codeSandboxService: CodeSandboxService | undefined
  if (opts.sandbox) {
    codeSandboxService = new CodeSandboxService()
    sandboxes.push(codeSandboxService)
  }
  const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(), codeSandboxService })
    .build({ workspace, filePath, config: workspace.getAgentConfig(), provider })
  return { workspace, agent }
}

async function waitForTask(workspace: AdfWorkspace, tool: string, status: string) {
  const deadline = Date.now() + 2_000
  let task = workspace.getAllTasks().find(t => t.tool === tool)
  while (task?.status !== status && Date.now() < deadline) {
    await sleep(10)
    task = workspace.getAllTasks().find(t => t.tool === tool)
  }
  return task
}

const hasAsync = (t: NonNullable<CreateMessageOptions['tools']>[number]) =>
  Boolean(((t.input_schema as { properties?: Record<string, unknown> }).properties ?? {})._async)

describe('_async offer (LLM loop)', () => {
  it('offers _async only on external-wait tools and tools restricted for this agent', async () => {
    const provider = new ScriptedProvider('say', { text: 'hi' })
    const { workspace, agent } = await open(newAgentFile(), provider, { restricted: ['fs_write'] })
    try {
      await agent.executor.executeTurn(chatDispatch())
      const offered = provider.offered ?? []
      expect(offered.length).toBeGreaterThan(0)
      const restricted = new Set(workspace.getAgentConfig().tools.filter(t => t.enabled && t.restricted).map(t => t.name))
      const withAsync = offered.filter(hasAsync).map(t => t.name).sort()
      const expected = offered
        .map(t => t.name)
        .filter(n => EXTERNAL_WAIT_TOOLS.has(n) || restricted.has(n))
        .sort()
      expect(withAsync).toEqual(expected)
      expect(withAsync).toContain('fs_write')
      const names = new Set(offered.map(t => t.name))
      for (const local of ['fs_read', 'fs_list', 'db_query', 'mcp_install', 'mcp_uninstall']) {
        if (names.has(local)) expect(withAsync).not.toContain(local)
      }
    } finally {
      await agent.disposeAsync()
    }
  })

  it('runs a call in the turn when _async is not offered on its tool', async () => {
    const provider = new ScriptedProvider('fs_read', { path: 'notes.md', _async: true })
    const { workspace, agent } = await open(newAgentFile(), provider)
    try {
      workspace.writeFile('notes.md', 'hello')
      await agent.executor.executeTurn(chatDispatch())
      expect(workspace.getAllTasks().filter(t => t.tool === 'fs_read')).toHaveLength(0)
      expect(JSON.stringify(provider.results[0])).toContain('hello')
    } finally {
      await agent.disposeAsync()
    }
  })

  it.each(['loop_compact', 'loop_clear'])('refuses %s with _async instead of a reset that never completes', async (tool) => {
    const provider = new ScriptedProvider(tool, { _async: true })
    const { workspace, agent } = await open(newAgentFile(), provider, { restricted: [tool] })
    try {
      await agent.executor.executeTurn(chatDispatch())
      expect(workspace.getAllTasks().filter(t => t.tool === tool)).toHaveLength(0)
      const result = JSON.stringify(provider.results[0])
      expect(result).toContain(`${tool} only works as a direct tool call`)
      expect(result).not.toContain('Compaction initiated')
    } finally {
      await agent.disposeAsync()
    }
  })
})

describe('task-backed approvals (_async on a restricted tool)', () => {
  it('does not hold the turn; approval runs the task, shaped like the sync path', async () => {
    // 1x1 PNG
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

    const sync = new ScriptedProvider('fs_read', { path: 'pic.png' })
    const a = await open(newAgentFile(), sync)
    let syncContent: string
    try {
      a.workspace.writeFileBuffer('pic.png', png, 'image/png')
      await a.agent.executor.executeTurn(chatDispatch())
      const blocks = sync.results[0] as Array<{ type: string; content?: string }>
      syncContent = blocks.find(b => b.type === 'tool_result')!.content!
    } finally {
      await a.agent.disposeAsync()
    }
    expect(syncContent).toContain('[image: pic.png (image/png)]')

    const asyncProvider = new ScriptedProvider('fs_read', { path: 'pic.png', _async: true })
    const b = await open(newAgentFile(), asyncProvider, { restricted: ['fs_read'] })
    try {
      b.workspace.writeFileBuffer('pic.png', png, 'image/png')
      await b.agent.executor.executeTurn(chatDispatch())
      // The turn finished while the approval is still open.
      const pending = b.workspace.getAllTasks().find(t => t.tool === 'fs_read')
      expect(pending?.status).toBe('pending_approval')
      expect(JSON.stringify(asyncProvider.results[0])).toContain(pending!.id)
      expect(b.agent.executor.getState()).toBe('awaiting_approval')

      b.agent.executor.resolveHilTask(pending!.id, true)
      const task = await waitForTask(b.workspace, 'fs_read', 'completed')
      expect(task?.status).toBe('completed')
      expect(b.agent.executor.getState()).toBe('idle')
      const shape = (json: string) => {
        const row = JSON.parse(json) as Record<string, unknown>
        delete row.created_at
        delete row.updated_at
        return row
      }
      expect(shape(task!.result!)).toEqual(shape(syncContent))
      expect(task!.result).not.toContain(png.toString('base64'))
    } finally {
      await b.agent.disposeAsync()
    }
  })

  it('applies sys_set_state approved as a task, like the sandbox path does', async () => {
    const provider = new ScriptedProvider('sys_set_state', { state: 'hibernate', _async: true })
    const { workspace, agent } = await open(newAgentFile(), provider, { restricted: ['sys_set_state'] })
    const states: string[] = []
    agent.executor.on('event', (e: AgentExecutionEvent) => {
      if (e.type === 'state_changed') states.push((e.payload as { state: string }).state)
    })
    try {
      await agent.executor.executeTurn(chatDispatch())
      const pending = workspace.getAllTasks().find(t => t.tool === 'sys_set_state')
      expect(pending?.status).toBe('pending_approval')
      agent.executor.resolveHilTask(pending!.id, true)
      await waitForTask(workspace, 'sys_set_state', 'completed')
      const deadline = Date.now() + 2_000
      while (!states.includes('hibernate') && Date.now() < deadline) await sleep(10)
      expect(states).toContain('hibernate')
    } finally {
      await agent.disposeAsync()
    }
  })

  it("lets the agent's own (unauthorized) code deny it when restricted_methods omits task_resolve, reporting the outcome once", async () => {
    const provider = new ScriptedProvider('fs_write', { path: 'out.md', content: 'x', _async: true })
    const { workspace, agent } = await open(newAgentFile(), provider, { restricted: ['fs_write'], sandbox: true, restrictedMethods: ['attestation_issue'] })
    const completions: string[] = []
    const count = <T extends unknown[]>(fn: ((...a: T) => void) | undefined) => (...a: T) => {
      completions.push(String(a[0]))
      fn?.(...a)
    }
    agent.executor.onTaskCompleted = count(agent.executor.onTaskCompleted)
    agent.adfCallHandler!.onTaskCompleted = count(agent.adfCallHandler!.onTaskCompleted)
    try {
      await agent.executor.executeTurn(chatDispatch())
      const pending = workspace.getAllTasks().find(t => t.tool === 'fs_write')
      expect(pending?.status).toBe('pending_approval')

      // Approve stays authorized-only.
      const approve = await agent.adfCallHandler!.handleCall('task_resolve', { task_id: pending!.id, action: 'approve' })
      expect(approve.errorCode).toBe('REQUIRES_AUTHORIZED_CODE')

      const deny = await agent.adfCallHandler!.handleCall('task_resolve', { task_id: pending!.id, action: 'deny', reason: 'no longer needed' })
      expect(deny.error).toBeUndefined()
      expect(workspace.getTask(pending!.id)?.status).toBe('denied')
      expect(workspace.readFile('out.md')).toBeNull()
      expect(completions.filter(id => id === pending!.id)).toHaveLength(1)
      // The denial wakes the agent (on_task_complete); the approval no longer holds the state.
      expect(agent.executor.getState()).not.toBe('awaiting_approval')
    } finally {
      await agent.disposeAsync()
    }
  })
})

describe('tasks started from code', () => {
  it('reports a lambda _async task as created (on_task_create), as the LLM loop does', async () => {
    const { workspace, agent } = await open(newAgentFile(), new MockLLMProvider(), { sandbox: true })
    const wired = agent.adfCallHandler!.onTaskCreated
    expect(wired).toBeTypeOf('function')
    const created: string[] = []
    agent.adfCallHandler!.onTaskCreated = (task) => {
      created.push(task.id)
      wired!(task)
    }
    try {
      workspace.writeFile('notes.md', 'hi')
      const res = await agent.adfCallHandler!.handleCall('fs_read', { path: 'notes.md', _async: true })
      const { task_id } = JSON.parse(res.result!) as { task_id: string }
      expect(created).toEqual([task_id])
      expect(workspace.getTask(task_id)?.origin).toBe('lambda')
    } finally {
      await agent.disposeAsync()
    }
  })
})

describe('approval tasks at load', () => {
  function seedApproval(filePath: string, taskId: string, opts: { handedOut: boolean }) {
    const workspace = AdfWorkspace.open(filePath)
    try {
      workspace.writeFile('notes.md', 'hello')
      workspace.insertTask(taskId, 'fs_read', JSON.stringify({ path: 'notes.md' }), 'hil:agent-1', true, true, JSON.stringify({ reason: 'restricted' }))
      workspace.updateTaskStatus(taskId, 'pending_approval')
      if (opts.handedOut) {
        workspace.appendToLoop('assistant', [{ type: 'tool_use', id: 'toolu_seed', name: 'fs_read', input: { path: 'notes.md', _async: true } }] as never)
        workspace.appendToLoop('user', [{
          type: 'tool_result', tool_use_id: 'toolu_seed',
          content: JSON.stringify({ task_id: taskId, status: 'pending_approval', tool: 'fs_read' }),
        }] as never)
      }
    } finally {
      workspace.close()
    }
  }

  it('reopens an _async approval the agent holds the task id of, and runs it on approval', async () => {
    const filePath = newAgentFile()
    seedApproval(filePath, 'task_async_seed', { handedOut: true })
    const { workspace, agent } = await open(filePath, new MockLLMProvider(), { restricted: ['fs_read'] })
    try {
      expect(workspace.getTask('task_async_seed')?.status).toBe('pending_approval')
      expect(agent.executor.getState()).toBe('awaiting_approval')
      agent.executor.resolveHilTask('task_async_seed', true)
      const task = await waitForTask(workspace, 'fs_read', 'completed')
      expect(task?.status).toBe('completed')
      expect(task?.result).toContain('hello')
    } finally {
      await agent.disposeAsync()
    }
  })

  it('still cancels a blocking approval whose turn died with the process', async () => {
    const filePath = newAgentFile()
    seedApproval(filePath, 'task_blocking_seed', { handedOut: false })
    const { workspace, agent } = await open(filePath, new MockLLMProvider(), { restricted: ['fs_read'] })
    try {
      expect(workspace.getTask('task_blocking_seed')?.status).toBe('cancelled')
    } finally {
      await agent.disposeAsync()
    }
  })
})

describe('cancelling a task', () => {
  // Would write late.md after 1.5s; a cancelled run must never get there.
  const slowScript = "await new Promise(r => setTimeout(r, 1500)); await adf.fs_write({ path: 'late.md', content: 'x' }); return 'finished'"

  function countCompletions(agent: Awaited<ReturnType<typeof open>>['agent']) {
    const seen: Array<[string, string]> = []
    const wrap = <F extends ((...a: never[]) => void) | undefined>(fn: F) =>
      ((taskId: string, tool: string, status: string, ...rest: unknown[]) => {
        seen.push([taskId, status])
        ;(fn as ((...a: unknown[]) => void) | undefined)?.(taskId, tool, status, ...rest)
      }) as NonNullable<F>
    agent.executor.onTaskCompleted = wrap(agent.executor.onTaskCompleted)
    agent.adfCallHandler!.onTaskCompleted = wrap(agent.adfCallHandler!.onTaskCompleted)
    return seen
  }

  it("kill stops an async sys_code run and leaves the agent's sandbox state alone", async () => {
    const provider = new ScriptedProvider('sys_code', { code: slowScript, _async: true })
    const { workspace, agent } = await open(newAgentFile(), provider, { sandbox: true, enable: ['sys_code', 'adf_shell'] })
    const completions = countCompletions(agent)
    const shell = (command: string) => agent.registry.executeTool('adf_shell', { command }, workspace)
    try {
      const kept = await agent.registry.executeTool('sys_code', { code: 'globalThis.kept = 42; return kept', clear_state: false }, workspace)
      expect(kept.content).toContain('42')

      await agent.executor.executeTurn(chatDispatch())
      const task = await waitForTask(workspace, 'sys_code', 'running')
      expect(task?.status).toBe('running')

      const killed = await shell(`kill ${task!.id}`)
      expect(killed.isError).toBeFalsy()
      expect(killed.content).toContain(`Task ${task!.id} is stopping; it reads cancelled once its run has returned.`)

      await sleep(2_000)
      expect(workspace.getTask(task!.id)?.status).toBe('cancelled')
      expect(workspace.readFile('late.md')).toBeNull()
      expect(completions.filter(([id]) => id === task!.id)).toEqual([[task!.id, 'cancelled']])

      // The agent's persistent sandbox was neither used nor torn down.
      const after = await agent.registry.executeTool('sys_code', { code: 'return globalThis.kept', clear_state: false }, workspace)
      expect(after.content).toContain('42')

      // Nothing left to cancel: the command says why.
      const again = await shell(`kill ${task!.id}`)
      expect(again.content).toContain('is cancelled; only pending or running tasks can be cancelled')
      const unknown = await shell('kill task_nope')
      expect(unknown.content).toContain('no task task_nope')
    } finally {
      await agent.disposeAsync()
    }
  }, 15_000)

  it('cancelling an async sys_lambda run terminates it; the warm file worker keeps serving', async () => {
    const provider = new ScriptedProvider('sys_lambda', { source: 'slow.js', _async: true })
    const { workspace, agent } = await open(newAgentFile(), provider, { sandbox: true, enable: ['sys_lambda'] })
    const completions = countCompletions(agent)
    try {
      workspace.writeFile('slow.js', `async function main() { ${slowScript} }\nfunction ping() { return 'pong' }`)
      await agent.executor.executeTurn(chatDispatch())
      const task = await waitForTask(workspace, 'sys_lambda', 'running')
      expect(task?.status).toBe('running')

      expect(workspace.cancelTask(task!.id)).toBe(true)
      const ping = await agent.registry.executeTool('sys_lambda', { source: 'slow.js:ping' }, workspace)
      expect(ping.content).toContain('pong')

      await sleep(2_000)
      expect(workspace.getTask(task!.id)?.status).toBe('cancelled')
      expect(workspace.readFile('late.md')).toBeNull()
      expect(completions.filter(([id]) => id === task!.id)).toEqual([[task!.id, 'cancelled']])
    } finally {
      await agent.disposeAsync()
    }
  }, 15_000)

  it("cancels a task code started with _async, reporting it once through the code path's callback", async () => {
    const { workspace, agent } = await open(newAgentFile(), new MockLLMProvider(), { sandbox: true, enable: ['sys_code'] })
    const completions = countCompletions(agent)
    try {
      const res = await agent.adfCallHandler!.handleCall('sys_code', { code: slowScript, _async: true })
      const { task_id } = JSON.parse(res.result!) as { task_id: string }
      expect(workspace.getTask(task_id)?.status).toBe('running')
      expect(workspace.cancelTask(task_id)).toBe(true)

      await sleep(2_000)
      expect(workspace.getTask(task_id)?.status).toBe('cancelled')
      expect(workspace.readFile('late.md')).toBeNull()
      expect(completions.filter(([id]) => id === task_id)).toEqual([[task_id, 'cancelled']])
    } finally {
      await agent.disposeAsync()
    }
  }, 15_000)

  it('turning the agent off stops its task runs, though the workspace stays open', async () => {
    const { workspace, agent } = await open(newAgentFile(), new MockLLMProvider(), { sandbox: true, enable: ['sys_code'] })
    const completions = countCompletions(agent)
    agent.setWorkspaceOwnership(false) // as with an open document: the file stays open after Off
    try {
      const res = await agent.adfCallHandler!.handleCall('sys_code', { code: slowScript, _async: true })
      const { task_id } = JSON.parse(res.result!) as { task_id: string }
      expect(workspace.getTask(task_id)?.status).toBe('running')
      await agent.disposeAsync({ mode: 'owner-off' })

      await sleep(2_000)
      expect(workspace.readFile('late.md')).toBeNull()
      // The row says so; nothing is reported to the stopped agent.
      expect(workspace.getTask(task_id)).toMatchObject({ status: 'cancelled', error: 'Agent stopped before the task finished' })
      expect(completions.filter(([id]) => id === task_id)).toEqual([])
    } finally {
      workspace.close()
    }
  }, 15_000)

  it('refuses sys_code clear_state: false as a task: it cannot see saved state', async () => {
    const { workspace, agent } = await open(newAgentFile(), new MockLLMProvider(), { sandbox: true, enable: ['sys_code'] })
    try {
      const res = await agent.adfCallHandler!.handleCall('sys_code', { code: 'return 1', clear_state: false, _async: true })
      const { task_id } = JSON.parse(res.result!) as { task_id: string }
      const deadline = Date.now() + 2_000
      while (workspace.getTask(task_id)?.status === 'running' && Date.now() < deadline) await sleep(10)
      expect(workspace.getTask(task_id)).toMatchObject({ status: 'failed' })
      expect(workspace.getTask(task_id)?.error).toContain('cannot run as a task (_async)')
    } finally {
      await agent.disposeAsync()
    }
  })

  it("refuses sys_code from code unless it runs as a task: it would wipe the agent's saved state", async () => {
    const { agent } = await open(newAgentFile(), new MockLLMProvider(), { sandbox: true, enable: ['sys_code'] })
    try {
      await agent.registry.executeTool('sys_code', { code: 'globalThis.kept = 42', clear_state: false }, agent.workspace)
      const res = await agent.adfCallHandler!.handleCall('sys_code', { code: 'return 1' })
      expect(res).toMatchObject({ errorCode: 'EXCLUDED_TOOL' })
      expect(res.error).toContain('pass _async: true')
      const after = await agent.registry.executeTool('sys_code', { code: 'return globalThis.kept', clear_state: false }, agent.workspace)
      expect(after.content).toBe('Result: 42')
    } finally {
      await agent.disposeAsync()
    }
  })
})
