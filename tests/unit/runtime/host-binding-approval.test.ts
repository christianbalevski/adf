/**
 * Every way an agent can start a host process (stream_bind in a turn, from
 * code, from the shell, as a task, or by declaring it) reaches the owner, on
 * the runtime as it is really assembled.
 */
import { AgentNetworks } from '../../../src/main/services/agent-network'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { AgentRuntimeBuilder } from '../../../src/main/runtime/agent-runtime-builder'
import type { AgentExecutor } from '../../../src/main/runtime/agent-executor'
import { withAuthorization } from '../../../src/main/runtime/authorization-context'
import { CodeSandboxService } from '../../../src/main/runtime/code-sandbox'
import { createHeadlessAgent, MockLLMProvider } from '../../../src/main/runtime/headless'
import { clearAllUmbilicalBuses, ensureUmbilicalBus } from '../../../src/main/runtime/umbilical-bus'
import { approvalHub } from '../../../src/main/runtime/approval-hub'
import type { StreamBindingManager } from '../../../src/main/runtime/stream-binding-manager'
import type { CreateMessageOptions, LLMProvider } from '../../../src/main/providers/provider.interface'
import { createDispatch, createEvent } from '../../../src/shared/types/adf-event.types'
import type { LLMResponse } from '../../../src/shared/types/provider.types'

/** Makes the same calls in one step, then ends the turn. */
class Calls implements LLMProvider {
  readonly name = 'scripted'
  readonly modelId = 'scripted-v1'
  results: unknown[] = []
  constructor(private readonly inputs: Array<Record<string, unknown>>) {}
  async createMessage(opts: CreateMessageOptions): Promise<LLMResponse> {
    const last = opts.messages.at(-1)
    const results = Array.isArray(last?.content) ? last.content.filter((b) => b.type === 'tool_result') : []
    this.results.push(...results)
    const base = { id: 'r', usage: { input_tokens: 1, output_tokens: 1 } }
    return results.length > 0
      ? { ...base, content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' }
      : { ...base, content: this.inputs.map((input, i) => ({ type: 'tool_use' as const, id: `call-${i}`, name: 'stream_bind', input })), stop_reason: 'tool_use' }
  }
  async validateConfig(): Promise<{ valid: boolean }> { return { valid: true } }
}

const chat = () => createDispatch(
  createEvent({ type: 'chat', source: 'test', data: { message: { seq: 0, role: 'user', content_json: [{ type: 'text', text: 'go' }], created_at: Date.now() } } }),
  { scope: 'agent' },
)

let dir: string
let port: number
let sink: net.Server
const sockets: net.Socket[] = []
let dispose: () => Promise<void>

beforeEach(async () => {
  clearAllUmbilicalBuses()
  dir = mkdtempSync(join(tmpdir(), 'adf-host-approval-'))
  sink = net.createServer(socket => { sockets.push(socket); socket.on('error', () => {}) })
  await new Promise<void>(resolve => sink.listen(0, '127.0.0.1', () => resolve()))
  port = (sink.address() as net.AddressInfo).port
})
afterEach(async () => {
  await dispose()
  for (const socket of sockets.splice(0)) socket.destroy()
  await new Promise(resolve => sink.close(resolve))
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

const marker = (name = 'ran') => join(dir, name)
const ran = (name = 'ran') => existsSync(marker(name))
const started = (name = 'ran') => vi.waitFor(() => expect(ran(name)).toBe(true), { timeout: 10_000, interval: 20 })
const settled = () => new Promise(resolve => setTimeout(resolve, 400))
const bind = (name = 'ran', env?: Record<string, string>) => ({
  a: { kind: 'process', isolation: 'host', command: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker(name))}, ''); setInterval(() => {}, 1000)`], ...(env && { env }) },
  b: { kind: 'tcp', host: '127.0.0.1', port },
})

async function build(provider: LLMProvider = new MockLLMProvider()) {
  const filePath = join(dir, 'agent.adf')
  if (!existsSync(filePath)) createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'agent-1', provider: new MockLLMProvider() }).dispose()
  const workspace = AdfWorkspace.open(filePath)
  const config = workspace.getAgentConfig()
  const names = ['stream_bind', 'adf_shell', 'sys_update_config']
  config.tools = [...config.tools.filter((t) => !names.includes(t.name)), ...names.map((name) => ({ name, visible: true, enabled: true }))]
  config.stream_bind = { host_process_bind: true, allow_tcp_bind: true, tcp_allowlist: [{ host: '127.0.0.1' }] } as never
  // Without task_resolve, so that the agent's own code can withdraw a request.
  config.code_execution = { ...config.code_execution!, restricted_methods: ['attestation_issue'] }
  workspace.setAgentConfig(config)
  const codeSandboxService = new CodeSandboxService()
  const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(), codeSandboxService, settings: { get: () => undefined } as never })
    .build({ workspace, filePath, config: workspace.getAgentConfig(), provider })
  dispose = async () => {
    await agent.dispose?.()
    codeSandboxService.destroyAll()
    try { workspace.close() } catch { /* disposed with the agent */ }
  }
  const manager = (agent.registry.get('stream_bind') as unknown as { manager: StreamBindingManager }).manager
  return { agent, workspace, manager }
}

async function question(executor: AgentExecutor, not?: string) {
  await vi.waitFor(() => { const open = executor.getPendingApprovals(); expect(open).toHaveLength(1); expect(open[0].requestId).not.toBe(not) })
  return executor.getPendingApprovals()[0]
}

describe('a question that is still open after a restart', () => {
  it('is announced without environment values, and a yes to it asks again', async () => {
    const { agent, workspace } = await build()
    const args = bind('ran', { API_KEY: 's3cret-value' })
    const protection = { kind: 'host_process', target: 'x', level: 'x', description: 'Command: something harmless', request: 'from-before' }
    workspace.insertTask('task_1', 'stream_bind', JSON.stringify(args), 'test', true, true, JSON.stringify({ reason: 'protection', protection }))
    workspace.updateTaskStatus('task_1', 'pending_approval')
    workspace.appendToLoop('user', [{ type: 'tool_result', tool_use_id: 'c', content: '{"task_id":"task_1","status":"pending_approval"}' }])
    const events: unknown[] = []
    ensureUmbilicalBus(workspace.getAgentConfig().id).subscribe(event => { events.push(event) })
    expect(agent.executor.reconcileOrphanedTasks()).toMatchObject({ reopened: 1 })
    expect(JSON.stringify(events)).toContain('hil.requested')
    expect(JSON.stringify(events)).toContain('API_KEY')
    expect(JSON.stringify(events)).not.toContain('s3cret-value')
    const [open] = agent.executor.getPendingApprovals()
    agent.executor.resolveApproval(open.requestId, true)
    // The words saved in the file do not count: the new question is written from what would run.
    await vi.waitFor(() => expect(agent.executor.getPendingApprovals()[0]?.protection?.description).toContain('writeFileSync'))
    await settled()
    expect(ran()).toBe(false)
  })
})

describe('stream_bind with a host process, called in a turn', () => {
  it('asks with the whole command and no secret, and starts after a yes', async () => {
    const { agent, manager, workspace } = await build(new Calls([bind('ran', { API_KEY: 's3cret-value' })]))
    const turn = agent.executor.executeTurn(chat())
    const asked = await question(agent.executor)
    expect(asked).toMatchObject({ name: 'stream_bind', reason: 'protection', canAlwaysApprove: false })
    expect(asked.protection).toMatchObject({ kind: 'host_process' })
    for (const part of ['Command: ', 'Folder: ', `Sends to: TCP 127.0.0.1:${port}`, 'Environment: API_KEY=(hidden, 12 characters, the name looks like a secret; shown by adf task AGENT TASK --json)']) expect(asked.protection?.description).toContain(part)
    expect(JSON.stringify([asked.protection, approvalHub.snapshot(), approvalHub.getApprovalInput(workspace.getFilePath(), approvalHub.snapshot()[0].id)])).not.toContain('s3cret-value')
    await settled()
    expect(ran()).toBe(false)
    agent.executor.resolveApproval(asked.requestId, true)
    await turn
    await started()
    expect(manager.bindingsSummary()).toHaveLength(1)
  })

  it('starts nothing after a no', async () => {
    const { agent } = await build(new Calls([bind()]))
    const turn = agent.executor.executeTurn(chat())
    agent.executor.resolveApproval((await question(agent.executor)).requestId, false)
    await turn
    await settled()
    expect(ran()).toBe(false)
  })

  it('asks for each of two identical calls', async () => {
    const { agent, manager } = await build(new Calls([bind(), bind()]))
    const turn = agent.executor.executeTurn(chat())
    const first = await question(agent.executor)
    agent.executor.resolveApproval(first.requestId, true)
    const second = await question(agent.executor, first.requestId)
    agent.executor.resolveApproval(second.requestId, false)
    await turn
    expect(manager.bindingsSummary()).toHaveLength(1)
  })

  it('does not ask again after a no, on any path, before the owner starts a turn', async () => {
    const script = `require("fs").writeFileSync(${JSON.stringify(marker())}, ""); setInterval(() => {}, 1000)`
    const request = { ...bind(), a: { ...bind().a, command: [process.execPath, '-e', script] } }
    const { agent, workspace } = await build(new Calls([request]))
    const { executor, registry, adfCallHandler } = agent
    const loopTurn = () => createDispatch(
      createEvent({ type: 'chat', source: 'loop:other', data: { message: { seq: 0, role: 'user', content_json: [{ type: 'text', text: 'again' }], created_at: Date.now() } } }),
      { scope: 'agent' },
    )
    const first = executor.executeTurn(chat())
    executor.resolveApproval((await question(executor)).requestId, false)
    await first

    let asked = 0
    executor.on('event', (event: { type: string }) => { if (event.type === 'tool_approval_request') asked++ })
    await executor.executeTurn(loopTurn())
    expect((await adfCallHandler!.handleCall('stream_bind', request)).error).toContain('The owner refused this exact request')
    expect((await registry.executeTool('adf_shell', { command: `adf stream_bind '${JSON.stringify(request)}'` }, workspace)).content).toContain('The owner refused this exact request')
    const { result } = await adfCallHandler!.handleCall('stream_bind', { ...request, _async: true })
    const { task_id } = JSON.parse(String(result)) as { task_id: string }
    await vi.waitFor(() => expect(workspace.getTask(task_id)?.status).toBe('failed'))
    expect(asked).toBe(0)
    expect(executor.getPendingApprovals()).toEqual([])

    // Another request is asked about.
    const other = adfCallHandler!.handleCall('stream_bind', bind('other'))
    executor.resolveApproval((await question(executor)).requestId, false)
    await other

    // So is this one, in a turn the owner starts.
    const next = executor.executeTurn(chat())
    executor.resolveApproval((await question(executor)).requestId, true)
    await next
    await started()
  })

  it('asks nothing more after three refusals, whatever changes, before the owner writes', async () => {
    const { agent, workspace } = await build()
    const { executor, adfCallHandler } = agent
    const ask = (name: string) => adfCallHandler!.handleCall('stream_bind', bind(name))
    const refuse = async (name: string) => { const call = ask(name); executor.resolveApproval((await question(executor)).requestId, false); await call }
    await refuse('one')
    await refuse('two')
    // As a task, answered over the daemon.
    const { result } = await adfCallHandler!.handleCall('stream_bind', { ...bind('three'), _async: true })
    const { task_id } = JSON.parse(String(result)) as { task_id: string }
    await vi.waitFor(() => expect(workspace.getTask(task_id)?.status).toBe('pending_approval'))
    await adfCallHandler!.resolveTask({ task_id, action: 'deny' })

    const { error } = await ask('four')
    for (const part of ['The owner refused 3 requests', 'new message', 'settings (Stream Bindings)']) expect(error).toContain(part)
    expect(executor.getPendingApprovals()).toEqual([])
    await executor.executeTurn(chat())
    await refuse('four')
  })

  it('asks a corrected call after a no with a text, but not the same call', async () => {
    const { agent } = await build()
    const { executor, adfCallHandler } = agent
    const refuse = async (name: string, text?: string) => {
      const call = adfCallHandler!.handleCall('stream_bind', bind(name))
      executor.resolveApproval((await question(executor)).requestId, false, text)
      await call
    }
    await refuse('one')
    await refuse('two')
    await refuse('three', 'use another folder')
    for (const name of ['one', 'three']) expect((await adfCallHandler!.handleCall('stream_bind', bind(name))).error).toContain('The owner refused this exact request')
    // The count starts again at the owner's text.
    for (const name of ['four', 'five', 'six']) await refuse(name)
    expect((await adfCallHandler!.handleCall('stream_bind', bind('seven'))).error).toContain('The owner refused 3 requests')
  })

  it('starts the count again at a no with a text to a call that runs as a task', async () => {
    const { agent, workspace } = await build()
    const { executor, adfCallHandler } = agent
    const refuse = async (name: string) => {
      const call = adfCallHandler!.handleCall('stream_bind', bind(name))
      executor.resolveApproval((await question(executor)).requestId, false)
      await call
    }
    await refuse('one')
    await refuse('two')
    const { result } = await adfCallHandler!.handleCall('stream_bind', { ...bind('three'), _async: true })
    const { task_id } = JSON.parse(String(result)) as { task_id: string }
    await vi.waitFor(() => expect(workspace.getTask(task_id)?.status).toBe('pending_approval'))
    await adfCallHandler!.resolveTask({ task_id, action: 'deny', reason: 'use another folder' })
    expect((await adfCallHandler!.handleCall('stream_bind', bind('three'))).error).toContain('The owner refused this exact request')
    for (const name of ['four', 'five', 'six']) await refuse(name)
    expect((await adfCallHandler!.handleCall('stream_bind', bind('seven'))).error).toContain('The owner refused 3 requests')
  })

  it.each([
    ['another loop', () => createEvent({ type: 'chat', source: 'loop:other', data: { message: { seq: 0, role: 'user', content_json: [{ type: 'text', text: 'again' }], created_at: 1 } } } as never)],
    ['another agent', () => createEvent({ type: 'inbox', source: 'agent:agent-2', data: { message: { id: 'm1', from: 'agent-2', content: 'again', received_at: 1 } } } as never)],
    ['Telegram', () => createEvent({ type: 'inbox', source: 'adapter:telegram', data: { message: { id: 'm2', from: 'telegram:1', content: 'again', received_at: 1 } } } as never)],
    ['a timer', () => createEvent({ type: 'timer', source: 'system', data: { timer: { id: 1, payload: null } } } as never)],
  ])('keeps the refusals after a turn of %s', async (_what, event) => {
    const { agent } = await build()
    const { executor, adfCallHandler } = agent
    const call = adfCallHandler!.handleCall('stream_bind', bind())
    executor.resolveApproval((await question(executor)).requestId, false)
    await call
    await executor.executeTurn(createDispatch(event(), { scope: 'agent' }))
    expect((await adfCallHandler!.handleCall('stream_bind', bind())).error).toContain('The owner refused this exact request')
  })

  it('knows a refused request with another `_reason`', async () => {
    const calls = new Calls([{ ...bind(), _reason: 'one' }, { ...bind(), _reason: 'two' }, { _reason: 'three', b: bind().b, a: bind().a }])
    const { agent } = await build(calls)
    const turn = agent.executor.executeTurn(chat())
    agent.executor.resolveApproval((await question(agent.executor)).requestId, false, 'use another folder')
    await turn
    expect(JSON.stringify(calls.results).match(/The owner refused this exact request/g)).toHaveLength(2)
  })

  it('keeps the refusals when the agent restarts', async () => {
    const refuse = async (executor: AgentExecutor, call: Promise<unknown>) => { executor.resolveApproval((await question(executor)).requestId, false); await call }
    const first = await build()
    await refuse(first.agent.executor, first.agent.adfCallHandler!.handleCall('stream_bind', bind('one')))
    await refuse(first.agent.executor, first.agent.adfCallHandler!.handleCall('stream_bind', bind('two')))
    await dispose()
    const { agent } = await build()
    const ask = (name: string) => agent.adfCallHandler!.handleCall('stream_bind', bind(name))
    expect((await ask('one')).error).toContain('The owner refused this exact request')
    await refuse(agent.executor, ask('three'))
    expect((await ask('four')).error).toContain('The owner refused 3 requests')
  })

  it('counts no timeout, Stop or withdrawal as a refusal', async () => {
    const { agent, workspace } = await build()
    const { executor, adfCallHandler } = agent
    const ask = () => adfCallHandler!.handleCall('stream_bind', bind())
    for (let i = 0; i < 4; i++) {
      const late = ask()
      executor.resolveHilTask((await question(executor)).requestId, false, undefined, 'Auto-denied: no decision within timeout', { timedOut: true })
      await late
    }
    const { result } = await adfCallHandler!.handleCall('stream_bind', { ...bind(), _async: true })
    const { task_id } = JSON.parse(String(result)) as { task_id: string }
    await vi.waitFor(() => expect(workspace.getTask(task_id)?.status).toBe('pending_approval'))
    await adfCallHandler!.handleCall('task_resolve', { task_id, action: 'deny' })
    expect(workspace.getTask(task_id)?.status).toBe('denied')
    const stopped = ask()
    await question(executor)
    executor.abort()
    await stopped
    expect((await agent.registry.executeTool('stream_bind', bind(), workspace)).protection).toMatchObject({ kind: 'host_process' })
  })

  it('ignores an approval that the model makes up', async () => {
    const { agent } = await build(new Calls([{ ...bind(), _authorized: true, _protection_override: true, approval: 'x' }]))
    const turn = agent.executor.executeTurn(chat())
    agent.executor.resolveApproval((await question(agent.executor)).requestId, false)
    await turn
    await settled()
    expect(ran()).toBe(false)
  })
})

describe('stream_bind with a host process, called from code', () => {
  it.each([false, true])('asks and waits (authorized: %s)', async (authorized) => {
    const { agent } = await build()
    const call = withAuthorization(authorized, () => agent.adfCallHandler!.handleCall('stream_bind', bind()))
    const asked = await question(agent.executor)
    await settled()
    expect(ran()).toBe(false)
    agent.executor.resolveApproval(asked.requestId, true)
    expect((await call).error).toBeUndefined()
    await started()
  })

  it('one answer covers one of two identical open calls', async () => {
    const { agent, manager } = await build()
    const calls = [0, 1].map(() => agent.adfCallHandler!.handleCall('stream_bind', bind()))
    await vi.waitFor(() => expect(agent.executor.getPendingApprovals()).toHaveLength(2))
    const [first, second] = agent.executor.getPendingApprovals()
    agent.executor.resolveApproval(first.requestId, true)
    await started()
    await settled()
    expect(manager.bindingsSummary()).toHaveLength(1)
    expect(agent.executor.getPendingApprovals().map(p => p.requestId)).toEqual([second.requestId])
    agent.executor.resolveApproval(second.requestId, false)
    await Promise.all(calls)
    expect(manager.bindingsSummary()).toHaveLength(1)
  })

  it('code cannot answer with the ID of an open question', async () => {
    const { agent } = await build()
    const handler = agent.adfCallHandler!
    const call = handler.handleCall('stream_bind', bind())
    const open = await question(agent.executor)
    const forged = withAuthorization(true, () => handler.handleCall('stream_bind', { ...bind(), _protection_override: open.protection?.request }))
    await vi.waitFor(() => expect(agent.executor.getPendingApprovals()).toHaveLength(2))
    for (const { requestId } of agent.executor.getPendingApprovals()) agent.executor.resolveApproval(requestId, false)
    await Promise.all([call, forged])
    await settled()
    expect(ran()).toBe(false)
  })

  it('as a task, only the owner can approve it, not authorized code', async () => {
    const { agent, workspace } = await build()
    const handler = agent.adfCallHandler!
    const { result } = await handler.handleCall('stream_bind', { ...bind(), _async: true })
    const { task_id } = JSON.parse(String(result)) as { task_id: string }
    await vi.waitFor(() => expect(workspace.getTask(task_id)?.status).toBe('pending_approval'))
    const approve = { task_id, action: 'approve' }
    expect((await withAuthorization(true, () => handler.handleCall('task_resolve', approve))).errorCode).toBe('OWNER_APPROVAL_REQUIRED')
    await settled()
    expect(ran()).toBe(false)
    await handler.resolveTask(approve)
    await started()
  })

  it('is asked from the shell too', async () => {
    const { agent, workspace } = await build()
    const call = agent.registry.executeTool('adf_shell', { command: `adf stream_bind '${JSON.stringify({ ...bind(), a: { ...bind().a, command: [process.execPath, '-v'] } })}'` }, workspace)
    const asked = await question(agent.executor)
    expect(asked.protection?.kind).toBe('host_process')
    agent.executor.resolveApproval(asked.requestId, false)
    await call
  })
})

describe('a host binding that the agent declares itself', () => {
  it('waits for the owner', async () => {
    const { agent, workspace, manager } = await build()
    const result = await agent.registry.executeTool('sys_update_config', { path: 'stream_bindings', value: [{ id: 'mine', ...bind() }] }, workspace)
    expect(result.isError).toBe(false)
    await vi.waitFor(() => expect(manager.bindingsSummary()[0]).toMatchObject({ declaration_id: 'mine', status: 'pending', last_error: expect.stringContaining('not allowed on this computer') }))
    await settled()
    expect(ran()).toBe(false)
  })

  it('cannot be allowed through the config', async () => {
    const { agent, workspace, manager } = await build()
    const update = (path: string, value: unknown) => agent.registry.executeTool('sys_update_config', { path, value }, workspace)
    await update('stream_bindings', [{ id: 'mine', ...bind() }])
    const grant = [{ agentId: workspace.getAgentConfig().id, file: join(dir, 'agent.adf'), bindingId: 'mine', salt: '0'.repeat(64), digest: '0'.repeat(64) }]
    for (const path of ['hostStreamBindings', 'stream_bind.hostStreamBindings', 'compute.hostStreamBindings']) await update(path, grant)
    await settled()
    expect(manager.bindingsSummary()[0]).toMatchObject({ status: 'pending' })
    expect(ran()).toBe(false)
  })
})
