/**
 * An agent's model is chosen by its config, so a change to `model` by the
 * agent's own sys_update_config must reach the provider its requests go to,
 * exactly as an owner save does: at once, so the next model request (the
 * tool follow-up in the same turn included) runs on the new model. Proof is
 * the model each provider request is made with, recorded by the provider;
 * the config naming the new model proves nothing.
 */

import { AgentNetworks } from '../../../src/main/services/agent-network'
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { AgentRuntimeBuilder } from '../../../src/main/runtime/agent-runtime-builder'
import { subscribeAgentRuntimeSignals } from '../../../src/main/runtime/agent-runtime-signals'
import { CodeSandboxService } from '../../../src/main/runtime/code-sandbox'
import { createProvider, resolveAgentProviderConfig } from '../../../src/main/providers/provider-factory'
import { createHeadlessAgent } from '../../../src/main/runtime/headless'
import { createDispatch, createEvent, type AdfEventDispatch } from '../../../src/shared/types/adf-event.types'
import type { AgentConfig, ModelConfig } from '../../../src/shared/types/adf-v02.types'
import type { CreateMessageOptions, LLMProvider } from '../../../src/main/providers/provider.interface'
import type { ContentBlock, LLMMessage, LLMResponse } from '../../../src/shared/types/provider.types'
import type { AgentExecutionEvent } from '../../../src/shared/types/ipc.types'
import type { SandboxPackagesService } from '../../../src/main/services/sandbox-packages.service'

interface Request { model: string; messages: LLMMessage[] }
type Step = LLMResponse | (() => LLMResponse)

/** Every provider request, in order, across every provider instance. */
let requests: Request[] = []
/** What the next requests answer; past the end, "ok". A function runs while its request is in flight. */
let script: Step[] = []
/** `provider/model` of every provider the host factory built. */
let built: string[] = []
/** The factory fails for these model ids (a provider that cannot be built). */
let unbuildable = new Set<string>()
/** Replaces `factory` as the host's provider hook when set. */
let hostFactory: ((config: AgentConfig, workspace: AdfWorkspace) => LLMProvider) | null = null

const models = () => requests.map(r => r.model)

class RecordingProvider implements LLMProvider {
  readonly name = 'recording'
  constructor(readonly providerId: string, readonly modelId: string) {}
  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    requests.push({ model: `${this.providerId}/${this.modelId}`, messages: structuredClone(options.messages) })
    const step = script.shift()
    return typeof step === 'function' ? step() : step ?? text('ok')
  }
  async validateConfig(): Promise<{ valid: boolean }> {
    return { valid: true }
  }
}

function factory(model: ModelConfig): LLMProvider {
  built.push(`${model.provider}/${model.model_id}`)
  if (unbuildable.has(model.model_id)) throw new Error(`no API key is configured for ${model.provider}`)
  return new RecordingProvider(model.provider, model.model_id)
}

const text = (t: string): LLMResponse => ({
  id: `r-${Math.random()}`,
  content: [{ type: 'text', text: t }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 1, output_tokens: 1 },
})

const toolUse = (name: string, input: Record<string, unknown>): LLMResponse => ({
  id: `t-${Math.random()}`,
  content: [{ type: 'tool_use', id: `tu-${Math.random().toString(36).slice(2)}`, name, input }],
  stop_reason: 'tool_use',
  usage: { input_tokens: 1, output_tokens: 1 },
})

const updateConfig = (path: string, value: unknown) => toolUse('sys_update_config', { path, value })

function chat(message: string): AdfEventDispatch {
  return createDispatch(createEvent({
    type: 'chat',
    source: 'model-change-test',
    data: { message: { seq: 0, role: 'user', content_json: [{ type: 'text', text: message }], created_at: Date.now() } },
  }), { scope: 'agent' })
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

const blocks = (messages: LLMMessage[]): ContentBlock[] =>
  messages.flatMap(m => (Array.isArray(m.content) ? m.content : []))

/** The sys_update_config calls and their results in a request's history. */
function updateCalls(request: Request): { calls: ContentBlock[]; results: ContentBlock[] } {
  const all = blocks(request.messages)
  const calls = all.filter(b => b.type === 'tool_use' && b.name === 'sys_update_config')
  const ids = new Set(calls.map(c => c.id))
  return { calls, results: all.filter(b => b.type === 'tool_result' && ids.has(b.tool_use_id)) }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  requests = []
  script = []
  built = []
  unbuildable = new Set()
  hostFactory = null
})

/** A daemon-built agent on anthropic/model-old whose host builds providers with `factory`. */
async function startAgent(edit: (config: AgentConfig) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'adf-model-change-'))
  const filePath = join(dir, 'agent.adf')
  createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'model-change', provider: new RecordingProvider('anthropic', 'model-old') }).dispose()
  const workspace = AdfWorkspace.open(filePath)
  const config = workspace.getAgentConfig()
  config.model = { ...config.model, provider: 'anthropic', model_id: 'model-old' }
  config.recovery = { ...(config.recovery ?? {}), auto_retry: false }
  for (const t of config.tools) {
    if (t.name === 'sys_update_config' || t.name === 'sys_get_config') Object.assign(t, { enabled: true, visible: true, restricted: false })
  }
  edit(config)
  workspace.setAgentConfig(config)
  const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(),
    codeSandboxService: new CodeSandboxService(),
    sandboxPackagesService: {} as SandboxPackagesService,
  }).build({
    workspace, filePath, config,
    provider: new RecordingProvider('anthropic', 'model-old'),
    createProvider: (forConfig) => (hostFactory ?? ((c: AgentConfig) => factory(c.model)))(forConfig, workspace),
  })
  const events: AgentExecutionEvent[] = []
  agent.executor.on('event', (e: AgentExecutionEvent) => events.push(e))
  cleanups.push(async () => {
    try { await agent.disposeAsync() } catch { /* cleanup */ }
    rmSync(dir, { recursive: true, force: true })
  })
  /** What Studio's save handler and RuntimeService.setAgentConfig do: persist, then the choke point. */
  const ownerSave = (change: (config: AgentConfig) => void): Error | undefined => {
    const next = workspace.getAgentConfig()
    change(next)
    workspace.setAgentConfig(next)
    return agent.applyConfigChange(next, { notifyHost: false })
  }
  /** Run one chat turn to its end. */
  const turn = async (message: string, requestsAfter: number): Promise<void> => {
    await agent.dispatch(chat(message))
    await waitFor(() => requests.length >= requestsAfter && !agent.executor.isTurnActive())
  }
  return { agent, workspace, events, ownerSave, turn }
}

describe("an agent's own model change, mid-turn", () => {
  for (const [label, path, value, next] of [
    ['model only', 'model.model_id', 'model-new', 'anthropic/model-new'],
    ['model and provider', 'model', { provider: 'openai', model_id: 'gpt-new' }, 'openai/gpt-new'],
  ] as const) {
    it(`${label}: the tool follow-up in the same turn runs on the new model, with the call and its result once`, async () => {
      const { turn } = await startAgent()
      script = [updateConfig(path, value), text('switched')]
      await turn('switch', 2)
      await turn('hello', 3)
      // The request that made the change ran on the old model; every request after it on the new.
      expect(models()).toEqual(['anthropic/model-old', next, next])
      const followUp = updateCalls(requests[1])
      expect(followUp.calls).toHaveLength(1)
      expect(followUp.results).toHaveLength(1)
      expect(JSON.stringify(followUp.results[0].content)).toContain('Updated')
      expect(built).toEqual([next])
    })
  }

  it('gives the same request sequence as an owner save made at the same moment', async () => {
    const own = await startAgent()
    script = [updateConfig('model.model_id', 'model-new'), text('switched')]
    await own.turn('switch', 2)
    await own.turn('hello', 3)
    const ownSequence = models()

    requests = []
    built = []
    const owner = await startAgent()
    // The owner saves while the agent's first request is in flight; that
    // request then asks for a tool, so the turn has a follow-up request too.
    script = [
      () => {
        expect(owner.ownerSave(c => { c.model = { ...c.model, model_id: 'model-new' } })).toBeUndefined()
        return toolUse('sys_get_config', {})
      },
      text('done'),
    ]
    await owner.turn('work', 2)
    await owner.turn('hello', 3)
    expect(models()).toEqual(ownSequence)
    expect(ownSequence).toEqual(['anthropic/model-old', 'anthropic/model-new', 'anthropic/model-new'])
  })
})

describe('a model change whose provider cannot be built', () => {
  it('keeps the agent on its old provider and says so in the sys_update_config result', async () => {
    unbuildable.add('model-broken')
    const { agent, workspace, turn } = await startAgent()
    script = [updateConfig('model.model_id', 'model-broken'), text('noted')]
    await turn('switch', 2)
    await turn('hello', 3)
    expect(models()).toEqual(['anthropic/model-old', 'anthropic/model-old', 'anthropic/model-old'])
    expect(agent.executor.getProvider()!.modelId).toBe('model-old')
    // The change is saved, as an owner save's is.
    expect(workspace.getAgentConfig().model.model_id).toBe('model-broken')
    const result = updateCalls(requests[1]).results[0]
    expect(result.is_error).toBe(true)
    expect(result.content).toContain('Saved model.model_id. The saved model model-broken (recording) is not in use: no API key is configured for anthropic. Requests still go to model-old (recording).')
  })
})

describe('a failed build result with keys set', () => {
  it('names no key: the real provider factory, keys in the settings and in the file', async () => {
    const appKey = 'sk-ant-app-key-must-not-leak-1234'
    const fileKey = 'sk-ant-file-key-must-not-leak-5678'
    const settings = { getProvider: (id: string) => (id === 'anthropic' ? { id, type: 'anthropic', name: 'Anthropic', baseUrl: '', apiKey: appKey } as never : undefined) }
    // As the daemon's providerFactory (daemon/index.ts): the agent's entry and key, then the settings.
    hostFactory = (c, ws) => createProvider(c, settings, resolveAgentProviderConfig(c, ws, null, settings))
    const { workspace, turn } = await startAgent(c => {
      c.providers = [{ id: 'anthropic', type: 'anthropic', name: 'Anthropic', baseUrl: '' }, { id: 'elsewhere', type: 'openai-compatible', name: 'Elsewhere', baseUrl: 'http://127.0.0.1:9/v1' }] as never
    })
    workspace.setIdentity('provider:anthropic:apiKey', fileKey)
    workspace.setIdentity('provider:elsewhere:apiKey', fileKey)
    script = [updateConfig('model.provider', 'nowhere'), text('noted')]
    await turn('switch', 2)
    const result = updateCalls(requests[1]).results[0]
    expect(result.is_error).toBe(true)
    expect(String(result.content)).toContain('The saved model model-old (nowhere) is not in use: the provider does not exist. Requests still go to model-old (recording).')
    expect(JSON.stringify(result)).not.toContain(appKey)
    expect(JSON.stringify(result)).not.toContain(fileKey)
    expect(JSON.stringify(result)).not.toMatch(/sk-ant-/)
  })
})

describe('a provider that exists but cannot be built', () => {
  it('is named as the app\'s settings name it, by the real provider factory', async () => {
    const broken = { id: 'custom:ddd333', type: 'openai-compatible', name: 'Delta', baseUrl: 'http://127.0.0.1:9/v1', params: 7 }
    hostFactory = (c) => createProvider(c, { getProvider: (id: string) => (id === broken.id ? broken as never : undefined) })
    const { ownerSave } = await startAgent()
    const failed = ownerSave(c => { c.model = { provider: broken.id, model_id: 'gamma-2' } as never })
    expect(failed).toMatchObject({ fix: 'retry', text: expect.stringMatching(/^The saved model gamma-2 \(Delta\) is not in use: .* is not iterable\. /) })
  })
})

describe('a model change that needs owner approval', () => {
  it('changes neither the config nor the provider until approved, then applies at once', async () => {
    const { agent, workspace, events, turn } = await startAgent(c => { c.locked_fields = [...(c.locked_fields ?? []), 'model'] })
    script = [updateConfig('model.model_id', 'model-new'), text('switched')]
    // dispatch settles with the turn, which waits on the approval.
    const switching = agent.dispatch(chat('switch'))
    await waitFor(() => events.some(e => e.type === 'tool_approval_request'))
    expect(workspace.getAgentConfig().model.model_id).toBe('model-old')
    expect(agent.executor.getProvider()!.modelId).toBe('model-old')
    expect(built).toEqual([])

    const request = events.find(e => e.type === 'tool_approval_request')!
    agent.executor.resolveHilTask((request.payload as { requestId: string }).requestId, true)
    await switching
    await turn('hello', 3)
    expect(built).toEqual(['anthropic/model-new'])
    expect(models()).toEqual(['anthropic/model-old', 'anthropic/model-new', 'anthropic/model-new'])
  })

  it('denied: nothing changes', async () => {
    const { agent, workspace, events, turn } = await startAgent(c => { c.locked_fields = [...(c.locked_fields ?? []), 'model'] })
    script = [updateConfig('model.model_id', 'model-new'), text('ok')]
    // dispatch settles with the turn, which waits on the approval.
    const switching = agent.dispatch(chat('switch'))
    await waitFor(() => events.some(e => e.type === 'tool_approval_request'))
    const request = events.find(e => e.type === 'tool_approval_request')!
    agent.executor.resolveHilTask((request.payload as { requestId: string }).requestId, false)
    await switching
    await turn('hello', 3)
    expect(workspace.getAgentConfig().model.model_id).toBe('model-old')
    expect(built).toEqual([])
    expect(models()).toEqual(['anthropic/model-old', 'anthropic/model-old', 'anthropic/model-old'])
  })
})

describe('owner saves through the choke point', () => {
  it('rebuild once for a model change and not at all for an unrelated change', async () => {
    const { ownerSave } = await startAgent()
    ownerSave(c => { c.instructions = 'Be brief.' })
    expect(built).toEqual([])
    ownerSave(c => { c.model = { ...c.model, model_id: 'model-new' } })
    expect(built).toEqual(['anthropic/model-new'])
  })

  it('applying the config again tells the clients only when a model came into effect, or no longer is', async () => {
    unbuildable.add('model-new')
    const { agent, workspace } = await startAgent()
    let told = 0
    subscribeAgentRuntimeSignals(workspace, { onConfigChanged: () => { told++ } })
    // As an MCP server's reconnect does.
    const again = () => agent.applyConfigChange(workspace.getAgentConfig(), { notifyHost: false })
    again()
    expect(told).toBe(0)
    const config = workspace.getAgentConfig()
    workspace.setAgentConfig({ ...config, model: { ...config.model, model_id: 'model-new' } })
    told = 0
    again()
    again()
    expect(told).toBe(1)
    unbuildable.clear()
    again()
    again()
    expect(told).toBe(2)
  })

  it('return the build error, leaving the old provider in place', async () => {
    unbuildable.add('model-broken')
    const { agent, ownerSave } = await startAgent()
    const failed = ownerSave(c => { c.model = { ...c.model, model_id: 'model-broken' } })
    expect(failed).toMatchObject({ loop: 'main', fix: 'retry', inUse: { provider: 'anthropic', model_id: 'model-old' } })
    expect(agent.executor.getProvider()!.modelId).toBe('model-old')
  })
})
