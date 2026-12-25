import { AgentNetworks } from '../../../src/main/services/agent-network'
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { AgentRuntimeBuilder } from '../../../src/main/runtime/agent-runtime-builder'
import { createHeadlessAgent } from '../../../src/main/runtime/headless'
import { INTERRUPTED_TOOL_RESULT } from '../../../src/main/runtime/agent-executor'
import { createDispatch, createEvent } from '../../../src/shared/types/adf-event.types'
import type { ToolDeclaration } from '../../../src/shared/types/adf-v02.types'
import type { CreateMessageOptions, LLMProvider } from '../../../src/main/providers/provider.interface'
import type { ContentBlock, LLMResponse } from '../../../src/shared/types/provider.types'

/**
 * `ask` runs in the executor, not the registry, but it passes the same gates
 * as any tool first: a disabled ask is refused, and a restricted ask needs
 * the owner's approval before its form opens.
 */

class ScriptedProvider implements LLMProvider {
  readonly name = 'ask-guard-provider'
  readonly modelId = 'ask-guard-model'
  readonly calls: CreateMessageOptions[] = []
  constructor(private readonly respond: (call: number) => LLMResponse) {}
  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    this.calls.push(options)
    return this.respond(this.calls.length)
  }
  async validateConfig(): Promise<{ valid: boolean }> { return { valid: true } }
}

const ASK_INPUT = { questions: [{ question: 'Proceed?' }] }

/** First response: `leading` tool calls, then the ask. Second: a plain reply. */
const responder = (leading: ContentBlock[]) => (call: number): LLMResponse => call === 1
  ? { id: 'r1', content: [...leading, { type: 'tool_use', id: 'tu-ask', name: 'ask', input: ASK_INPUT }], stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } }
  : { id: 'r2', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { while (cleanup.length) await cleanup.pop()!() })

async function start(tools: ToolDeclaration[], leading: ContentBlock[] = []) {
  const respond = responder(leading)
  const dir = mkdtempSync(join(tmpdir(), 'adf-ask-guard-'))
  const filePath = join(dir, 'agent-1.adf')
  createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'agent-1', provider: new ScriptedProvider(respond), createOptions: { tools } }).dispose()
  const workspace = AdfWorkspace.open(filePath)
  const config = workspace.getAgentConfig()
  config.tools = tools
  config.recovery = { ...(config.recovery ?? {}), auto_retry: false }
  workspace.setAgentConfig(config)
  const provider = new ScriptedProvider(respond)
  const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks() }).build({ workspace, filePath, config: workspace.getAgentConfig(), provider })
  cleanup.push(async () => {
    try { await agent.disposeAsync() } catch { /* cleanup */ }
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* cleanup */ }
  })
  // Event order as the UI sees it; the owner acts on the next tick, as a UI would.
  const seen: string[] = []
  const owner: { approve: boolean | 'stop'; onForm: 'answer' | 'interrupt' | 'stop'; approvalTask?: string } = { approve: true, onForm: 'answer' }
  const executor = agent.executor!
  executor.on('event', (event: { type: string; payload?: { requestId?: string } }) => {
    seen.push(event.type)
    const requestId = event.payload?.requestId ?? ''
    if (event.type === 'tool_approval_request') {
      owner.approvalTask = requestId
      setTimeout(() => owner.approve === 'stop' ? executor.abort() : executor.resolveHilTask(requestId, owner.approve), 0)
    }
    if (event.type === 'ask_request') setTimeout(() => {
      if (owner.onForm === 'answer') executor.resolveAsk(requestId, ['yes'])
      else if (owner.onForm === 'interrupt') executor.endTurnAndSetState('idle', { reason: 'interrupt' })
      else executor.abort()
    }, 0)
  })
  const chat = () => agent.dispatch(createDispatch(createEvent({
    type: 'chat',
    source: 'ask-guard-test',
    data: { message: { seq: 0, role: 'user', content_json: [{ type: 'text', text: 'hi' }], created_at: Date.now() } },
  }), { scope: 'agent' }))
  const askResult = () => {
    for (const m of agent.session.getMessages()) {
      if (!Array.isArray(m.content)) continue
      const block = m.content.find(b => b.type === 'tool_result' && b.tool_use_id === 'tu-ask')
      if (block?.type === 'tool_result') return { content: String(block.content), isError: block.is_error === true }
    }
    return undefined
  }
  return { agent, provider, seen, owner, chat, askResult, executor, workspace }
}

describe('ask passes the tool gates', () => {
  it('a disabled ask is not offered, and a call to it is refused without opening a form', async () => {
    const { provider, seen, chat, askResult } = await start([{ name: 'ask', enabled: false, visible: true }])
    // Without the guard the ask would block on an owner answer.
    await chat()

    expect(provider.calls[0].tools?.map(t => t.name) ?? []).not.toContain('ask')
    expect(provider.calls).toHaveLength(2)
    expect(seen).not.toContain('ask_request')
    expect(askResult()).toEqual({ content: 'Tool "ask" is not enabled. Check your agent configuration to enable it.', isError: true })
  }, 10_000)

  it('a restricted ask asks for approval first; a rejection never opens the form', async () => {
    const { provider, seen, owner, chat, askResult } = await start([{ name: 'ask', enabled: true, visible: true, restricted: true }])
    owner.approve = false
    await chat()

    expect(provider.calls).toHaveLength(2)
    expect(seen).toContain('tool_approval_request')
    expect(seen).not.toContain('ask_request')
    expect(askResult()?.isError).toBe(true)
    expect(askResult()?.content).toContain('Tool call "ask" was rejected by authorizer.')
  }, 10_000)

  it('an approved restricted ask opens its form after the approval and returns the answer', async () => {
    const { seen, chat, askResult } = await start([{ name: 'ask', enabled: true, visible: true, restricted: true }])
    await chat()

    expect(seen.indexOf('tool_approval_request')).toBeGreaterThanOrEqual(0)
    expect(seen.indexOf('ask_request')).toBeGreaterThan(seen.indexOf('tool_approval_request'))
    expect(askResult()?.isError).toBe(false)
    expect(askResult()?.content).toContain('yes')
  }, 10_000)

  it('an approved ask cut off by an interrupt ends its approval task', async () => {
    const { owner, chat, askResult, workspace } = await start([{ name: 'ask', enabled: true, visible: true, restricted: true }])
    owner.onForm = 'interrupt'
    await chat()

    expect(askResult()).toEqual({ content: INTERRUPTED_TOOL_RESULT, isError: true })
    expect(workspace.getTask(owner.approvalTask!)).toMatchObject({ status: 'failed', error: 'Turn interrupted' })
  }, 10_000)

  it('a Stop while the form is open leaves the agent stopped, with the ask interrupted', async () => {
    const { provider, owner, chat, askResult, executor } = await start([{ name: 'ask', enabled: true, visible: true }])
    owner.onForm = 'stop'
    await chat()

    expect(executor.getState()).toBe('stopped')
    expect(provider.calls).toHaveLength(1)
    expect(askResult()).toEqual({ content: INTERRUPTED_TOOL_RESULT, isError: true })
  }, 10_000)

  it('a Stop during an earlier approval in the batch never opens the ask form', async () => {
    const { provider, seen, owner, chat, askResult, executor, workspace } = await start(
      [{ name: 'fs_list', enabled: true, visible: true, restricted: true }, { name: 'ask', enabled: true, visible: true }],
      [{ type: 'tool_use', id: 'tu-list', name: 'fs_list', input: {} }],
    )
    owner.approve = 'stop'
    await chat()

    expect(executor.getState()).toBe('stopped')
    expect(provider.calls).toHaveLength(1)
    expect(seen).not.toContain('ask_request')
    expect(askResult()).toEqual({ content: INTERRUPTED_TOOL_RESULT, isError: true })
    expect(workspace.getTask(owner.approvalTask!)).toMatchObject({ status: 'denied', error: 'Turn interrupted' })
  }, 10_000)
})
