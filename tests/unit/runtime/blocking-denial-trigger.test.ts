/**
 * docs/guides/tasks.md: denying a blocking approval does not fire
 * on_task_complete, because the agent reads the rejection as the result of its
 * tool call. Denying an `_async` one fires it once, also after a restart.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AgentNetworks } from '../../../src/main/services/agent-network'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { AdfCallHandler } from '../../../src/main/runtime/adf-call-handler'
import { assembleAgent } from '../../../src/main/runtime/assemble-agent'
import { withAuthorization } from '../../../src/main/runtime/authorization-context'
import { registerBuiltInTools } from '../../../src/main/tools/built-in/register-built-in-tools'
import { ToolRegistry } from '../../../src/main/tools/tool-registry'
import { createDispatch, createEvent } from '../../../src/shared/types/adf-event.types'
import type { CreateMessageOptions, LLMProvider } from '../../../src/main/providers/provider.interface'
import type { LLMResponse } from '../../../src/shared/types/provider.types'

/** One fs_write call, then the end of the turn. */
class OneCall implements LLMProvider {
  readonly name = 'scripted'
  readonly modelId = 'scripted-v1'
  readonly requests: string[] = []
  constructor(private readonly flags: Record<string, unknown>) {}
  async createMessage(opts: CreateMessageOptions): Promise<LLMResponse> {
    this.requests.push(JSON.stringify(opts.messages))
    const usage = { input_tokens: 1, output_tokens: 1 }
    if (this.requests.length > 1) return { id: 'r', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage }
    const input = { mode: 'write', path: 'a.md', content: 'x', ...this.flags }
    return { id: 'r1', content: [{ type: 'tool_use', id: 'call_1', name: 'fs_write', input }], stop_reason: 'tool_use', usage }
  }
  async validateConfig() { return { valid: true } }
}

let cleanup = async () => {}
afterEach(() => cleanup())

describe('a denied approval and on_task_complete', () => {
  type Handler = AdfCallHandler
  const deny = (task_id: string) => ({ task_id, action: 'deny', reason: 'not this file' })
  const DENIALS: Array<[string, (h: Handler, id: string) => Promise<unknown>]> = [
    ['the owner', (h, id) => h.resolveTask(deny(id))],
    ['authorized code', (h, id) => withAuthorization(true, () => h.handleCall('task_resolve', deny(id)))],
  ]

  const dirs: string[] = []
  const agents: Array<{ disposeAsync(): Promise<void> }> = []
  cleanup = async () => {
    for (const agent of agents.splice(0)) await agent.disposeAsync()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  }

  function newFile(): string {
    const dir = mkdtempSync(join(tmpdir(), 'adf-blocking-denial-'))
    dirs.push(dir)
    const file = join(dir, 'agent.adf')
    const workspace = AdfWorkspace.create(file, { name: 'agent-1', start_in_state: 'idle' })
    const config = workspace.getAgentConfig()
    config.tools = [...config.tools.filter(t => t.name !== 'fs_write'), { name: 'fs_write', enabled: true, visible: true, restricted: true }]
    workspace.setAgentConfig(config)
    workspace.close()
    return file
  }

  async function load(file: string, provider: LLMProvider) {
    const workspace = AdfWorkspace.open(file)
    const config = workspace.getAgentConfig()
    const registry = new ToolRegistry()
    registerBuiltInTools(registry, new AgentNetworks())
    const handler = new AdfCallHandler({ networks: new AgentNetworks(), toolRegistry: registry, workspace, config, provider })
    const agent = assembleAgent({ networks: new AgentNetworks(), profile: 'headlessLive', workspace, config, provider, registry, adfCallHandler: handler })
    agents.push(agent)
    await agent.start()
    const completed = vi.spyOn(agent.triggerEvaluator, 'onTaskComplete')
    return { agent, workspace, handler, reports: (id: string) => completed.mock.calls.filter(([task]) => task === id) }
  }

  /** Starts a turn that raises the approval. Returns its task id. */
  async function raise({ agent }: Awaited<ReturnType<typeof load>>) {
    const turn = agent.executor.executeTurn(createDispatch(createEvent({
      type: 'chat', source: 'user',
      data: { message: { seq: 0, role: 'user', content_json: [{ type: 'text', text: 'go' }], created_at: Date.now() } },
    }), { scope: 'agent' }))
    await vi.waitFor(() => expect(agent.executor.getPendingApprovals()).toHaveLength(1))
    return { turn, id: agent.executor.getPendingApprovals()[0].requestId }
  }

  it.each(DENIALS)('a blocking one, denied by %s, does not fire it: the agent reads the reason in its turn', async (_who, by) => {
    const provider = new OneCall({})
    const a = await load(newFile(), provider)
    const { turn, id } = await raise(a)
    await by(a.handler, id)
    await turn
    expect(a.workspace.getTask(id)?.status).toBe('denied')
    expect(a.reports(id)).toHaveLength(0)
    expect(provider.requests[1]).toContain('not this file')
  })

  it.each(DENIALS)('an `_async` one, denied by %s, fires it once', async (_who, by) => {
    const a = await load(newFile(), new OneCall({ _async: true }))
    const { turn, id } = await raise(a)
    await turn
    await by(a.handler, id)
    expect(a.workspace.getTask(id)).toMatchObject({ status: 'denied', error: 'not this file' })
    expect(a.reports(id)).toHaveLength(1)
  })

  it.each(DENIALS)('an `_async` one from before a restart, denied by %s, fires it once', async (_who, by) => {
    const file = newFile()
    const first = await load(file, new OneCall({ _async: true }))
    const { turn, id } = await raise(first)
    await turn
    await agents.pop()!.disposeAsync()
    // A clean stop denies open approvals; the row of a crash is still open.
    const crashed = AdfWorkspace.open(file)
    crashed.updateTaskStatus(id, 'pending_approval')
    crashed.close()

    const a = await load(file, new OneCall({ _async: true }))
    expect(a.workspace.getTask(id)?.status).toBe('pending_approval')
    await by(a.handler, id)
    expect(a.workspace.getTask(id)?.status).toBe('denied')
    expect(a.reports(id)).toHaveLength(1)
  })

  it.each(DENIALS)('one that no executor holds, denied by %s, fires it once', async (_who, by) => {
    const a = await load(newFile(), new OneCall({}))
    a.workspace.insertTask('task_unheld', 'fs_write', '{}', 'hil:agent-1:x', true, true)
    a.workspace.updateTaskStatus('task_unheld', 'pending_approval')
    await by(a.handler, 'task_unheld')
    expect(a.workspace.getTask('task_unheld')?.status).toBe('denied')
    expect(a.reports('task_unheld')).toHaveLength(1)
  })
})
