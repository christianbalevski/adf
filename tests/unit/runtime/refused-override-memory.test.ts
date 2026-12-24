/**
 * A refused protection override is not asked again before the owner sends the
 * agent a message: not later in the turn, not in the turn that the refused
 * task itself starts, nor after a timer, another agent's message or another
 * loop's. Through a built agent: call, question, refusal, follow-up.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { ToolRegistry } from '../../../src/main/tools/tool-registry'
import { registerBuiltInTools } from '../../../src/main/tools/built-in/register-built-in-tools'
import { assembleAgent } from '../../../src/main/runtime/assemble-agent'
import { createHeadlessAgent, MockLLMProvider } from '../../../src/main/runtime/headless'
import { createDispatch, createEvent } from '../../../src/shared/types/adf-event.types'
import type { CreateMessageOptions, LLMProvider } from '../../../src/main/providers/provider.interface'
import type { LLMResponse } from '../../../src/shared/types/provider.types'

/** Makes the same call twice in a turn, then ends the turn, while it has `tries`. */
class Insists implements LLMProvider {
  readonly name = 'scripted'
  readonly modelId = 'scripted-v1'
  readonly requests: string[] = []
  tries = 4
  private step = 0
  constructor(private readonly input: Record<string, unknown>) {}
  async createMessage(opts: CreateMessageOptions): Promise<LLMResponse> {
    this.requests.push(JSON.stringify(opts.messages))
    // Time for the owner to answer the call before.
    await new Promise((r) => setTimeout(r, 30))
    const usage = { input_tokens: 10, output_tokens: 1 }
    const id = `r${this.requests.length}`
    if (++this.step === 3 || this.tries-- <= 0) this.step = 0
    if (this.step === 0) return { id, content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage }
    return { id, content: [{ type: 'tool_use', id: `call_${id}`, name: 'fs_delete', input: this.input }], stop_reason: 'tool_use', usage }
  }
  async validateConfig() { return { valid: true } }
}

let dispose = async () => {}
afterEach(() => dispose())

async function build(input: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'adf-refused-'))
  const filePath = join(dir, 'agent-1.adf')
  createHeadlessAgent({ filePath, name: 'agent-1', provider: new MockLLMProvider() }).dispose()
  const workspace = AdfWorkspace.open(filePath)
  const config = workspace.getAgentConfig()
  config.tools = [...config.tools.filter((t) => t.name !== 'fs_delete'), // A restricted tool takes _async.
    { name: 'fs_delete', enabled: true, visible: true, restricted: '_async' in input }]
  config.triggers = { ...config.triggers, on_task_complete: { enabled: true, targets: [{ scope: 'agent' }] } }
  workspace.setAgentConfig(config)
  const provider = new Insists(input)
  const registry = new ToolRegistry()
  registerBuiltInTools(registry)
  const agent = assembleAgent({ profile: 'headlessLive', workspace, config: workspace.getAgentConfig(), provider, registry })
  await agent.start()
  dispose = async () => {
    await agent.disposeAsync()
    try { workspace.close() } catch { /* disposed with the agent */ }
    rmSync(dir, { recursive: true, force: true })
  }
  const { executor } = agent
  const asked: string[] = []
  executor.on('event', (e: { type: string; payload: { requestId: string; reason: string } }) => {
    if (e.type !== 'tool_approval_request') return
    const { requestId, reason } = e.payload
    // The owner lets the restricted tool run, but not on the protected file.
    if (reason === 'protection') asked.push(requestId)
    setTimeout(() => executor.resolveApproval(requestId, reason !== 'protection', 'no'), 0)
  })
  /** Until no turn runs and no follow-up starts one. */
  const settled = async () => {
    for (let quiet = 0, seen = -1; quiet < 10;) {
      await new Promise((r) => setTimeout(r, 10))
      quiet = !executor.isTurnActive() && provider.requests.length === seen ? quiet + 1 : 0
      seen = provider.requests.length
    }
  }
  return { executor, workspace, provider, asked, settled }
}

const message = (text: string) => ({ message: { seq: 0, role: 'user', content_json: [{ type: 'text', text }], created_at: Date.now() } })
const chat = (source = 'test') => createDispatch(createEvent({ type: 'chat', source, data: message('go') } as never), { scope: 'agent' })
const event = (type: string, source: string, data: object) => createDispatch(createEvent({ type, source, data } as never), { scope: 'agent' })

describe('an override that the owner refused', () => {
  it.each([
    ['a call of the turn', {}],
    ['a call that runs as a task', { _async: true }],
  ])('%s is asked once, until the owner writes', async (_name, flags) => {
    const { executor, workspace, provider, asked, settled } = await build({ path: 'mind.md', ...flags })
    await executor.executeTurn(chat())
    await vi.waitFor(() => expect(asked).toHaveLength(1))
    await settled()
    if ('_async' in flags) {
      // The refused task started a turn of its own, which tried again.
      expect(provider.requests.some((r) => r.includes('A task has completed.') && r.includes(asked[0]))).toBe(true)
    }
    expect(asked).toHaveLength(1)
    expect(provider.requests.some((r) => r.includes('not asked again before the owner sends the agent a message'))).toBe(true)

    for (const dispatch of [
      event('timer', 'system', { timer: { id: 1, payload: null } }),
      chat('loop:researcher'),
      event('inbox', 'agent:agent-2', { message: { id: 'm1', from: 'agent-2', content: 'try again', received_at: 1 } }),
      event('inbox', 'adapter:telegram', { message: { id: 'm2', from: 'telegram:1', content: 'try again', received_at: 1 } }),
      event('task_complete', 'system', { task: { id: 't', tool: 'fs_delete', status: 'denied', error: 'no' } }),
    ]) {
      const before = provider.requests.length
      provider.tries = 2
      await executor.executeTurn(dispatch)
      await settled()
      expect(provider.requests.length, dispatch.eventType).toBeGreaterThan(before)
      expect(asked, JSON.stringify(dispatch)).toHaveLength(1)
    }
    expect(workspace.readFile('mind.md')).not.toBeNull()

    provider.tries = 2
    await executor.executeTurn(chat())
    await settled()
    expect(asked).toHaveLength(2)
  }, 30_000)

  it('is remembered for code and the shell in a turn, and another target is still asked about', async () => {
    const { executor, provider, asked, settled } = await build({ path: 'mind.md' })
    const respond = provider.createMessage.bind(provider)
    const answers: unknown[] = []
    provider.createMessage = async (opts) => {
      if (answers.length === 0) {
        for (const target of ['mind.md', 'mind.md', 'other.md']) {
          answers.push(await executor.requestProtectionApproval('fs_delete', { path: target }, { kind: 'file_protection', target, level: 'no_delete' }, { timeoutMs: null }))
        }
      }
      return respond(opts)
    }
    await executor.executeTurn(chat())
    await settled()
    expect(answers).toMatchObject([{ approved: false, feedback: 'no' }, { approved: false, feedback: expect.stringContaining('already rejected') }, { approved: false, feedback: 'no' }])
    expect(asked).toHaveLength(2)
  })
})
