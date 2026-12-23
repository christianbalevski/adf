/**
 * Through the daemon's own host (RuntimeService with the AgentRuntimeBuilder,
 * as src/main/daemon/index.ts wires it, and its HTTP API): an agent's
 * sys_update_config of its model reaches the next model request, an owner
 * save (PUT /agents/:id/config) builds the provider once, and a save whose
 * provider cannot be built still fails after saving, as it did before the
 * rebuild moved into applyConfigChange. The provider is the headless mock,
 * built per model by the daemon's providerFactory.
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => {
  const dir = join(tmpdir(), `adf-daemon-model-change-${process.pid}`)
  return {
    app: { getPath: () => dir, on: () => {}, getName: () => 'adf-daemon-model-change', getVersion: () => '0.0.0-test' },
    safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s, 'utf-8'), decryptString: (b: Buffer) => b.toString('utf-8') },
    shell: { openExternal: async () => {} },
    ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
    BrowserWindow: class {},
    dialog: {},
  }
})

import { createDaemonHttpApi } from '../src/main/daemon/http-api'
import { RuntimeService } from '../src/main/runtime/runtime-service'
import { AgentRuntimeBuilder } from '../src/main/runtime/agent-runtime-builder'
import { CodeSandboxService } from '../src/main/runtime/code-sandbox'
import { createHeadlessAgent, MockLLMProvider } from '../src/main/runtime/headless'
import { clearAllUmbilicalBuses } from '../src/main/runtime/umbilical-bus'
import type { AgentConfig } from '../src/shared/types/adf-v02.types'
import type { CreateMessageOptions } from '../src/main/providers/provider.interface'
import type { LLMResponse } from '../src/shared/types/provider.types'

/** The model of every provider request, in order. */
let requests: string[] = []
let script: LLMResponse[] = []
/** Models the daemon's providerFactory built. */
let built: string[] = []
let unbuildable = new Set<string>()
/** Every config the daemon's providerFactory was handed. */
let configs: AgentConfig[] = []

/** The headless mock, reporting its model and answering from `script`. */
class ModelMock extends MockLLMProvider {
  constructor(private readonly model: string) {
    super()
    Object.defineProperty(this, 'modelId', { value: model })
  }
  override async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    requests.push(this.model)
    return script.shift() ?? super.createMessage(options)
  }
}

const toolUse = (name: string, input: Record<string, unknown>): LLMResponse => ({
  id: `t-${Math.random()}`,
  content: [{ type: 'tool_use', id: `tu-${Math.random().toString(36).slice(2)}`, name, input }],
  stop_reason: 'tool_use',
  usage: { input_tokens: 1, output_tokens: 1 },
})

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  clearAllUmbilicalBuses()
  requests = []
  script = []
  built = []
  unbuildable = new Set()
  configs = []
})

async function daemon() {
  const dir = mkdtempSync(join(tmpdir(), 'adf-daemon-model-change-'))
  const filePath = join(dir, 'agent.adf')
  const seed = createHeadlessAgent({ filePath, name: 'model-change', provider: new MockLLMProvider() })
  const config = seed.workspace.getAgentConfig()
  config.model = { ...config.model, provider: 'anthropic', model_id: 'model-old' }
  config.recovery = { ...(config.recovery ?? {}), auto_retry: false }
  for (const t of config.tools) if (t.name === 'sys_update_config') Object.assign(t, { enabled: true, visible: true, restricted: false })
  seed.workspace.setAgentConfig(config)
  seed.dispose()
  const runtime = new RuntimeService({
    settings: { get: (k: string) => (k === 'reviewedAgents' ? [config.id] : undefined) },
    providerFactory: (c: AgentConfig) => {
      built.push(c.model.model_id)
      configs.push(c)
      if (unbuildable.has(c.model.model_id)) throw new Error(`Provider "${c.model.provider}" has no API key. Configure it in Settings → Providers.`)
      return new ModelMock(c.model.model_id)
    },
    agentRuntimeBuilder: new AgentRuntimeBuilder({ codeSandboxService: new CodeSandboxService(), sandboxPackagesService: {} as never }),
  })
  cleanups.push(async () => { for (const agent of runtime.listAgents()) await runtime.unloadAgent(agent.id, { mode: 'immediate' }).catch(() => {}) })
  const server = createDaemonHttpApi(runtime, {})
  cleanups.push(() => server.close())
  const ref = await runtime.loadAgent(filePath)
  built = [] // the start's own build
  const executor = runtime.getLoadedAgent(ref.id)!.agent.executor
  const chat = async (text: string, requestsAfter: number) => {
    await runtime.sendChat(ref.id, text)
    await waitFor(() => requests.length >= requestsAfter && !executor.isTurnActive())
  }
  const putModel = async (modelId: string) => {
    const current = runtime.getAgentConfig(ref.id)
    return server.inject({
      method: 'PUT', url: `/agents/${ref.id}/config`,
      payload: { ...current.config, model: { ...current.config.model, model_id: modelId } },
    })
  }
  return { runtime, ref, server, executor, chat, putModel }
}

describe('daemon: model changes on a running agent', () => {
  it("the agent's own sys_update_config reaches the next model request", async () => {
    const { chat } = await daemon()
    script = [toolUse('sys_update_config', { path: 'model.model_id', value: 'model-new' })]
    await chat('switch', 2)
    await chat('hello', 3)
    expect(requests).toEqual(['model-old', 'model-new', 'model-new'])
    expect(built).toEqual(['model-new'])
  })

  it('an owner save builds the provider once', async () => {
    const { putModel, chat } = await daemon()
    const res = await putModel('model-new')
    expect(res.statusCode).toBe(200)
    expect(built).toEqual(['model-new'])
    await chat('hello', 1)
    expect(requests).toEqual(['model-new'])
  })

  it('an owner save whose provider cannot be built fails, saved, with the old provider kept', async () => {
    unbuildable.add('model-broken')
    const { runtime, ref, executor, putModel } = await daemon()
    const res = await putModel('model-broken')
    expect(res.statusCode).toBeGreaterThanOrEqual(400)
    expect(JSON.stringify(res.json())).toContain('has no API key')
    expect(runtime.getAgentConfig(ref.id).config.model.model_id).toBe('model-broken')
    expect(executor.getProvider()!.modelId).toBe('model-old')
  })

  it('the same unbuildable save made again is tried again and fails again', async () => {
    unbuildable.add('model-broken')
    const { executor, putModel } = await daemon()
    expect((await putModel('model-broken')).statusCode).toBeGreaterThanOrEqual(400)
    const again = await putModel('model-broken')
    expect(again.statusCode).toBeGreaterThanOrEqual(400)
    expect(JSON.stringify(again.json())).toContain('has no API key')
    expect(built).toEqual(['model-broken', 'model-broken'])
    expect(executor.getProvider()!.modelId).toBe('model-old')
  })

  it("an owner edit of the provider's entry reaches a model_invoke override", async () => {
    const { runtime, ref, server } = await daemon()
    const current = runtime.getAgentConfig(ref.id).config
    const entry = { id: 'anthropic', type: 'anthropic', name: 'Anthropic', baseUrl: 'https://edited.invalid' }
    const res = await server.inject({
      method: 'PUT', url: `/agents/${ref.id}/config`,
      payload: { ...current, providers: [entry] },
    })
    expect(res.statusCode).toBe(200)
    configs = []
    const handler = runtime.getLoadedAgent(ref.id)!.agent.adfCallHandler!
    await handler.handleCall('model_invoke', { model: 'model-x', messages: [{ role: 'user', content: 'hi' }] })
    expect(configs.map(c => c.model.model_id)).toEqual(['model-x'])
    expect(configs[0].providers?.find(p => p.id === 'anthropic')?.baseUrl).toBe('https://edited.invalid')
  })
})
