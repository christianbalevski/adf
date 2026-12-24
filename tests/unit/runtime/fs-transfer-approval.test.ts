/**
 * Every way an agent can call fs_transfer on an external target asks the owner
 * when compute_exec is restricted, on the runtime as it is really assembled.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { AgentRuntimeBuilder } from '../../../src/main/runtime/agent-runtime-builder'
import type { AgentExecutor } from '../../../src/main/runtime/agent-executor'
import { CodeSandboxService } from '../../../src/main/runtime/code-sandbox'
import { withAuthorization } from '../../../src/main/runtime/authorization-context'
import { createHeadlessAgent, MockLLMProvider } from '../../../src/main/runtime/headless'
import { clearAllUmbilicalBuses } from '../../../src/main/runtime/umbilical-bus'
import { ExternalExecutionService } from '../../../src/main/services/external-execution.service'
import { createDispatch, createEvent } from '../../../src/shared/types/adf-event.types'
import type { CreateMessageOptions, LLMProvider } from '../../../src/main/providers/provider.interface'
import type { LLMResponse } from '../../../src/shared/types/provider.types'

const settings = {
  compute: {
    executionTargets: [{ id: 'web', name: 'web', kind: 'local-container', engine: 'docker', containerRef: 'web', workdir: '/app' }],
  },
}
const DOWN = { from: 'docker-web', to: 'vfs', path: 'a.txt' }
const QUESTION = 'Copy from docker-web to vfs: "/app/a.txt" to "a.txt"'

/** Calls the tool once, then ends the turn. */
class OneCall implements LLMProvider {
  readonly name = 'scripted'
  readonly modelId = 'scripted-v1'
  results: unknown[] = []
  constructor(private readonly input: Record<string, unknown>) {}
  async createMessage(opts: CreateMessageOptions): Promise<LLMResponse> {
    const last = opts.messages.at(-1)
    const results = Array.isArray(last?.content) ? last.content.filter((b) => b.type === 'tool_result') : []
    this.results.push(...results)
    const base = { id: 'r', usage: { input_tokens: 1, output_tokens: 1 } }
    return results.length > 0
      ? { ...base, content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' }
      : { ...base, content: [{ type: 'tool_use', id: 'call-1', name: 'fs_transfer', input: this.input }], stop_reason: 'tool_use' }
  }
  async validateConfig(): Promise<{ valid: boolean }> { return { valid: true } }
}

const chat = () => createDispatch(
  createEvent({ type: 'chat', source: 'test', data: { message: { seq: 0, role: 'user', content_json: [{ type: 'text', text: 'go' }], created_at: Date.now() } } }),
  { scope: 'agent' },
)

const service = ExternalExecutionService.prototype as unknown as Record<string, unknown>
const real = { copyTo: service.copyTo, copyFrom: service.copyFrom }
const copyFrom = vi.fn(async (_target: unknown, _rel: string, hostPath: string) => { writeFileSync(hostPath, 'from web'); return { skipped: [], skippedCount: 0 } })

let dispose: () => Promise<void>
beforeEach(() => {
  clearAllUmbilicalBuses()
  copyFrom.mockClear()
  service.copyFrom = copyFrom
  service.copyTo = vi.fn(async () => {})
})
afterEach(async () => {
  await dispose()
  for (const [name, method] of Object.entries(real)) {
    if (method) service[name] = method
    else delete service[name]
  }
})

type Declaration = { enabled: boolean; restricted?: boolean }

async function build(tools: Record<string, Declaration>, provider: LLMProvider = new MockLLMProvider()) {
  const dir = mkdtempSync(join(tmpdir(), 'adf-transfer-approval-'))
  const filePath = join(dir, 'agent-1.adf')
  createHeadlessAgent({ filePath, name: 'agent-1', provider: new MockLLMProvider() }).dispose()
  const workspace = AdfWorkspace.open(filePath)
  const config = workspace.getAgentConfig()
  const declared = { fs_transfer: { enabled: true }, adf_shell: { enabled: true }, ...tools }
  config.tools = [
    ...config.tools.filter((t) => !(t.name in declared)),
    ...Object.entries(declared).map(([name, d]) => ({ name, visible: true, ...d })),
  ]
  config.compute = { ...config.compute, enabled: false, allowed_targets: ['web'] }
  workspace.setAgentConfig(config)
  const codeSandboxService = new CodeSandboxService()
  const agent = await new AgentRuntimeBuilder({ codeSandboxService, settings: { get: (key: string) => settings[key as keyof typeof settings] } as never })
    .build({ workspace, filePath, config: workspace.getAgentConfig(), provider })
  dispose = async () => {
    await agent.dispose?.()
    codeSandboxService.destroyAll()
    try { workspace.close() } catch { /* disposed with the agent */ }
    rmSync(dir, { recursive: true, force: true })
  }
  return { agent, workspace }
}

/** The one open question, once it is asked. */
async function question(executor: AgentExecutor) {
  await vi.waitFor(() => expect(executor.getPendingApprovals()).toHaveLength(1))
  return executor.getPendingApprovals()[0]
}

const restricted = { compute_exec: { enabled: true, restricted: true } }
const unrestricted = { compute_exec: { enabled: true, restricted: false } }

describe('fs_transfer on an external target, called in a turn', () => {
  it('asks, names both ends and the path, and copies after a yes', async () => {
    const provider = new OneCall(DOWN)
    const { agent, workspace } = await build(restricted, provider)
    const turn = agent.executor.executeTurn(chat())
    const asked = await question(agent.executor)
    expect(asked).toMatchObject({ name: 'fs_transfer', reason: 'protection', canAlwaysApprove: false })
    expect(asked.protection?.description).toBe(QUESTION)
    expect(copyFrom).not.toHaveBeenCalled()
    agent.executor.resolveApproval(asked.requestId, true)
    await turn
    expect(workspace.readFile('a.txt')).toBe('from web')
  })

  it('copies nothing after a no, and tells the agent', async () => {
    const provider = new OneCall(DOWN)
    const { agent, workspace } = await build(restricted, provider)
    const turn = agent.executor.executeTurn(chat())
    agent.executor.resolveApproval((await question(agent.executor)).requestId, false, 'not from there')
    await turn
    expect(copyFrom).not.toHaveBeenCalled()
    expect(workspace.readFile('a.txt')).toBeNull()
    expect(JSON.stringify(provider.results)).toContain('not from there')
  })

  it('ignores a flag the model makes up', async () => {
    const { agent } = await build(restricted, new OneCall({ ...DOWN, _authorized: true, _protection_override: true }))
    const turn = agent.executor.executeTurn(chat())
    agent.executor.resolveApproval((await question(agent.executor)).requestId, false)
    await turn
    expect(copyFrom).not.toHaveBeenCalled()
  })

  it('does not ask when the owner made compute_exec unrestricted', async () => {
    const { agent, workspace } = await build(unrestricted, new OneCall(DOWN))
    await agent.executor.executeTurn(chat())
    expect(workspace.readFile('a.txt')).toBe('from web')
    expect(workspace.getAllTasks()).toHaveLength(0)
  })

  it('is refused without a question when compute_exec is disabled', async () => {
    const provider = new OneCall(DOWN)
    const { agent, workspace } = await build({ compute_exec: { enabled: false, restricted: true } }, provider)
    await agent.executor.executeTurn(chat())
    expect(JSON.stringify(provider.results)).toContain('compute_exec is disabled')
    expect(workspace.getAllTasks()).toHaveLength(0)
    expect(copyFrom).not.toHaveBeenCalled()
  })
})

describe('fs_transfer on an external target, called from code', () => {
  it('asks for unauthorized code and waits', async () => {
    const { agent, workspace } = await build(restricted)
    const call = agent.adfCallHandler!.handleCall('fs_transfer', { ...DOWN, _authorized: true })
    const asked = await question(agent.executor)
    expect(asked.protection?.description).toBe(QUESTION)
    agent.executor.resolveApproval(asked.requestId, true)
    expect((await call).error).toBeUndefined()
    expect(workspace.readFile('a.txt')).toBe('from web')
  })

  it('does not ask for authorized code', async () => {
    const { agent, workspace } = await build(restricted)
    const result = await withAuthorization(true, () => agent.adfCallHandler!.handleCall('fs_transfer', { ...DOWN }))
    expect(result.error).toBeUndefined()
    expect(workspace.getAllTasks()).toHaveLength(0)
  })

  it('as a task, waits for an approval that the same code cannot give', async () => {
    const { agent, workspace } = await build(restricted)
    const handler = agent.adfCallHandler!
    const { result } = await handler.handleCall('fs_transfer', { ...DOWN, _async: true })
    const { task_id } = JSON.parse(String(result)) as { task_id: string }
    await vi.waitFor(() => expect(workspace.getTask(task_id)?.status).toBe('pending_approval'))
    expect(workspace.getTask(task_id)?.approval_meta?.protection?.description).toBe(QUESTION)
    const approve = { task_id, action: 'approve' }
    expect((await handler.handleCall('task_resolve', approve)).errorCode).toBe('REQUIRES_AUTHORIZED_CODE')
    expect(copyFrom).not.toHaveBeenCalled()
    await withAuthorization(true, () => handler.handleCall('task_resolve', approve))
    expect(workspace.getTask(task_id)?.status).toBe('completed')
    expect(workspace.readFile('a.txt')).toBe('from web')
  })
})

describe('fs_transfer on an external target, called from the shell', () => {
  it('asks', async () => {
    const { agent, workspace } = await build(restricted)
    const call = agent.registry.executeTool('adf_shell', { command: `adf fs_transfer '${JSON.stringify(DOWN)}'` }, workspace)
    const asked = await question(agent.executor)
    expect(asked.protection?.description).toBe(QUESTION)
    agent.executor.resolveApproval(asked.requestId, true)
    expect(JSON.parse((await call).content)).toMatchObject({ exit_code: 0 })
    expect(workspace.readFile('a.txt')).toBe('from web')
  })
})

describe('fs_transfer on an external target, called by a side loop', () => {
  async function loop(tools: string[], main = restricted) {
    const built = await build(main)
    await built.agent.loopPool.createLoop({ name: 'side', goal: 'g', enabled: true, tools })
    return { ...built, side: built.agent.loopPool.getRuntime('side')! }
  }

  it('asks in that loop', async () => {
    const { agent, workspace, side } = await loop(['fs_transfer', 'compute_exec'])
    const call = side.callHandler!.handleCall('fs_transfer', { ...DOWN })
    const asked = await question(side.executor)
    expect(agent.executor.getPendingApprovals()).toHaveLength(0)
    side.executor.resolveApproval(asked.requestId, true)
    expect((await call).error).toBeUndefined()
    expect(workspace.readFile('a.txt')).toBe('from web')
  })

  it('is refused in a loop that was not given compute_exec, also when main may use it freely', async () => {
    const { side } = await loop(['fs_transfer'], unrestricted)
    const result = await side.callHandler!.handleCall('fs_transfer', { ...DOWN })
    expect(result.error).toContain('compute_exec is disabled')
    expect(copyFrom).not.toHaveBeenCalled()
  })
})
