/**
 * Through the daemon's own host (RuntimeService with the AgentRuntimeBuilder,
 * as src/main/daemon/index.ts wires it, and its HTTP API): an agent's
 * sys_update_config of its model reaches the next model request, an owner
 * save (PUT /agents/:id/config) builds the provider once, and a save whose
 * provider cannot be built still fails after saving, as it did before the
 * rebuild moved into applyConfigChange. The provider is the headless mock,
 * built per model by the daemon's providerFactory.
 */

import { AgentNetworks } from '../src/main/services/agent-network'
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
import { AdfWorkspace } from '../src/main/adf/adf-workspace'
import { FsWriteTool } from '../src/main/tools/built-in/fs-write.tool'
import { createHeadlessAgent, MockLLMProvider } from '../src/main/runtime/headless'
import { clearAllUmbilicalBuses } from '../src/main/runtime/umbilical-bus'
import { subscribeAgentRuntimeSignals } from '../src/main/runtime/agent-runtime-signals'
import type { ModelNotInEffect } from '../src/shared/utils/model-not-in-effect'
import type { AgentConfig } from '../src/shared/types/adf-v02.types'
import { ProviderNotFoundError } from '../src/main/providers/provider-selection'
import type { CreateMessageOptions } from '../src/main/providers/provider.interface'
import type { LLMResponse } from '../src/shared/types/provider.types'

/** The model of every provider request, in order. */
let requests: string[] = []
let script: LLMResponse[] = []
/** Models the daemon's providerFactory built. */
let built: string[] = []
let unbuildable = new Set<string>()
/** The tool results in each request's history, in order. */
let toolResults: Array<{ content: unknown; is_error?: boolean }> = []
/** Every config the daemon's providerFactory was handed. */
let configs: AgentConfig[] = []

/** The headless mock, reporting its model and answering from `script`. */
class ModelMock extends MockLLMProvider {
  constructor(private readonly model: string) {
    super()
    Object.defineProperty(this, 'modelId', { value: model })
    Object.defineProperty(this, 'name', { value: 'Anthropic' })
  }
  readonly providerId = 'anthropic'
  override async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    requests.push(this.model)
    toolResults = options.messages.flatMap(m => (Array.isArray(m.content) ? m.content : []))
      .filter((b): b is { type: 'tool_result'; content: unknown; is_error?: boolean } & typeof b => b.type === 'tool_result') as never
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

async function daemon(edit: (config: AgentConfig) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'adf-daemon-model-change-'))
  const filePath = join(dir, 'agent.adf')
  const seed = createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'model-change', provider: new MockLLMProvider() })
  const config = seed.workspace.getAgentConfig()
  config.model = { ...config.model, provider: 'anthropic', model_id: 'model-old' }
  config.recovery = { ...(config.recovery ?? {}), auto_retry: false }
  for (const t of config.tools) if (t.name === 'sys_update_config') Object.assign(t, { enabled: true, visible: true, restricted: false })
  edit(config)
  seed.workspace.setAgentConfig(config)
  seed.dispose()
  const runtime = new RuntimeService({ networks: new AgentNetworks(),
    settings: { get: (k: string) => (k === 'reviewedAgents' ? [config.id] : undefined) },
    providerFactory: (c: AgentConfig) => {
      built.push(c.model.model_id)
      configs.push(c)
      if (c.model.provider.startsWith('custom:')) throw new ProviderNotFoundError(c.model.provider)
      if (unbuildable.has(c.model.model_id)) throw new Error('no API key.')
      return new ModelMock(c.model.model_id || 'model-old')
    },
    agentRuntimeBuilder: new AgentRuntimeBuilder({ networks: new AgentNetworks(), codeSandboxService: new CodeSandboxService(), sandboxPackagesService: {} as never }),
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

/** What the daemon says while main cannot switch from model-old to model-broken. */
const BROKEN: ModelNotInEffect = {
  loop: 'main', fix: 'retry', inUse: { provider: 'anthropic', model_id: 'model-old' },
  text: 'The saved model model-broken (Anthropic) is not in use: no API key. Requests still go to model-old (Anthropic).',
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
    expect(res.statusCode).toBe(422)
    expect(res.json()).toMatchObject({
      code: 'saved_not_in_effect',
      error: BROKEN.text,
      revision: runtime.getAgentConfig(ref.id).revision,
      modelNotInEffect: [BROKEN],
    })
    expect(runtime.getAgentConfig(ref.id).config.model.model_id).toBe('model-broken')
    expect(executor.getProvider()!.modelId).toBe('model-old')
  })

  it.each<[string, string, (c: AgentConfig) => AgentConfig]>([
    ['only the params', 'model-old', c => ({ ...c, model: { ...c.model, params: [{ key: 'seed', value: '7' }] } })],
    ['only the provider entry', 'model-old', c => ({ ...c, providers: [{ id: 'anthropic', type: 'anthropic', name: 'Anthropic', baseUrl: 'https://edited.invalid' }] })],
    ['only the params, on the default model', '', c => ({ ...c, model: { ...c.model, params: [{ key: 'seed', value: '7' }] } })],
    ['the id of the default model it runs', '', c => ({ ...c, model: { ...c.model, model_id: 'model-old' } })],
  ])('a save of %s that cannot be built says the old settings are in use', async (_what, modelId, edit) => {
    const { runtime, ref, server } = await daemon(c => { c.model.model_id = modelId })
    unbuildable.add('model-old').add('')
    const res = await server.inject({ method: 'PUT', url: `/agents/${ref.id}/config`, payload: edit(runtime.getAgentConfig(ref.id).config) })
    expect(res.statusCode).toBe(422)
    expect(res.json().error).toBe('The changed model settings are not in use: no API key. Requests still go to model-old (Anthropic).')
  })

  it('a provider that does not exist: named as the agent\'s config has it, or not at all, and another has to be chosen', async () => {
    const { runtime, ref, server } = await daemon()
    const { config } = runtime.getAgentConfig(ref.id)
    const put = async (extra: Partial<AgentConfig>) => (await server.inject({ method: 'PUT', url: `/agents/${ref.id}/config`, payload: { ...config, ...extra } })).json().modelNotInEffect
    expect(await put({ model: { ...config.model, provider: 'custom:gone', model_id: 'beta-2' } })).toEqual([{
      ...BROKEN, fix: 'provider', text: 'The saved model beta-2 is not in use: the provider does not exist. Requests still go to model-old (Anthropic).',
    }])
    const providers = [{ id: 'custom:gone', type: 'openai-compatible', name: 'Beta', baseUrl: 'http://127.0.0.1:9' }] as AgentConfig['providers']
    expect((await put({ providers, model: { ...config.model, provider: 'custom:gone', model_id: '' } }))[0].text).toMatch(/^The saved model default \(Beta\) is not in use: /)
  })

  it('a model without a provider is said not to be in use, as any other', async () => {
    const { runtime, ref, server } = await daemon()
    const { config } = runtime.getAgentConfig(ref.id)
    unbuildable.add('model-broken')
    const res = await server.inject({ method: 'PUT', url: `/agents/${ref.id}/config`, payload: { ...config, model: { ...config.model, provider: undefined, model_id: 'model-broken' } } })
    expect(res.statusCode).toBe(422)
    expect(res.json().error).toMatch(/^The saved model model-broken is not in use: /)
  })

  it('the same unbuildable save made again builds again, keeps the old provider and succeeds, saying so', async () => {
    unbuildable.add('model-broken')
    const { executor, putModel } = await daemon()
    expect((await putModel('model-broken')).statusCode).toBeGreaterThanOrEqual(400)
    const again = await putModel('model-broken')
    expect(again.statusCode).toBe(200)
    expect(again.json().modelNotInEffect).toEqual([BROKEN])
    expect(built).toEqual(['model-broken', 'model-broken'])
    expect(executor.getProvider()!.modelId).toBe('model-old')
  })

  it('once the provider builds, the next save of any field moves requests to the new model', async () => {
    unbuildable.add('model-broken')
    const { runtime, ref, server, executor, putModel, chat } = await daemon()
    expect((await putModel('model-broken')).statusCode).toBeGreaterThanOrEqual(400)
    unbuildable.clear()
    const current = runtime.getAgentConfig(ref.id).config
    const res = await server.inject({ method: 'PUT', url: `/agents/${ref.id}/config`, payload: { ...current, instructions: 'Any field.' } })
    expect(res.statusCode).toBe(200)
    expect(res.json()).not.toHaveProperty('modelNotInEffect')
    expect(executor.getProvider()!.modelId).toBe('model-broken')
    await chat('hello', 1)
    expect(requests).toEqual(['model-broken'])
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

describe('daemon: modelNotInEffect says what is so now, to every client', () => {
  /** Every answer that carries it. */
  async function said({ server, ref }: Awaited<ReturnType<typeof daemon>>): Promise<unknown[]> {
    const answers = await Promise.all(['config', 'status', 'batch'].map(route => server.inject({ method: 'GET', url: `/agents/${ref.id}/${route}` })))
    return answers.map(a => a.json().modelNotInEffect)
  }
  const everywhere = (state: unknown) => [state, state, state]

  it('config, status and batch: absent, then the state, then absent again once another client\'s save applied it', async () => {
    unbuildable.add('model-broken')
    const d = await daemon()
    expect(await said(d)).toEqual(everywhere(undefined))
    await d.putModel('model-broken')
    expect(await said(d)).toEqual(everywhere([BROKEN]))
    unbuildable.clear()
    const res = await d.server.inject({ method: 'PUT', url: `/agents/${d.ref.id}/config`, headers: { 'X-ADF-Client-Session': 'other' }, payload: d.runtime.getAgentConfig(d.ref.id).config })
    expect(res.statusCode).toBe(200)
    expect(await said(d)).toEqual(everywhere(undefined))
    expect(d.executor.getProvider()!.modelId).toBe('model-broken')
  })

  it('saving the model it runs again ends it', async () => {
    unbuildable.add('model-broken')
    const d = await daemon()
    await d.putModel('model-broken')
    expect((await d.putModel('model-old')).json()).not.toHaveProperty('modelNotInEffect')
    expect(await said(d)).toEqual(everywhere(undefined))
  })

  it('is gone when the agent stops, and with the next start', async () => {
    unbuildable.add('model-broken')
    const d = await daemon()
    await d.putModel('model-broken')
    unbuildable.clear()
    await d.runtime.unloadAgent(d.ref.id, { mode: 'immediate' })
    const again = await d.runtime.loadAgent(d.ref.filePath!)
    expect(await said({ ...d, ref: again })).toEqual(everywhere(undefined))
  })

  it('an unlock, which saves nothing, sends the config again when it ends it', async () => {
    unbuildable.add('model-broken')
    const d = await daemon()
    const { workspace } = d.runtime.getLoadedAgent(d.ref.id)!.agent
    workspace.setIdentity('provider:own:apiKey', 'own-key')
    workspace.generateIdentityKeys(null)
    workspace.setPassword('pw-1')
    await d.putModel('model-broken')
    unbuildable.clear()
    const sent: unknown[] = []
    cleanups.push(async () => stop())
    const stop = subscribeAgentRuntimeSignals(workspace, { onConfigChanged: () => { sent.push(d.runtime.getAgentConfig(d.ref.id).modelNotInEffect) } })
    d.runtime.unlockAgentIdentityPassword(d.ref.id, 'pw-1')
    await waitFor(() => sent.length > 0)
    expect(sent.at(-1)).toBeUndefined()
  })
})

describe('daemon: a loop with its own model that cannot be built', () => {
  const LOOP: ModelNotInEffect = {
    ...BROKEN, loop: 'inner', text: BROKEN.text.replace(' is not', ' of loop inner is not'),
  }

  it('a loop change answers 200, and the config and status name the loop until a save applies it', async () => {
    unbuildable.add('model-broken')
    const { runtime, ref, server } = await daemon(c => { c.loops = [innerLoop()] })
    const patched = await server.inject({ method: 'PATCH', url: `/agents/${ref.id}/loops/inner`, payload: { model: { provider: 'anthropic', model_id: 'model-broken' } } })
    expect(patched.statusCode).toBe(200)
    expect(runtime.getAgentConfig(ref.id).modelNotInEffect).toEqual([LOOP])
    expect(runtime.getAgentStatus(ref.id).modelNotInEffect).toEqual([LOOP])

    const same = () => server.inject({ method: 'PUT', url: `/agents/${ref.id}/config`, payload: runtime.getAgentConfig(ref.id).config })
    const stillBroken = await same()
    expect(stillBroken.statusCode).toBe(200)
    expect(stillBroken.json().modelNotInEffect).toEqual([LOOP])
    unbuildable.clear()
    expect((await same()).json()).not.toHaveProperty('modelNotInEffect')
    expect(runtime.getLoadedAgent(ref.id)!.agent.loopPool.getRuntime('inner')!.executor.getProvider()!.modelId).toBe('model-broken')
  })

  it('is known from the start of the agent', async () => {
    unbuildable.add('model-broken')
    const { runtime, ref } = await daemon(c => { c.loops = [innerLoop({ model: { provider: 'anthropic', model_id: 'model-broken' } })] })
    expect(runtime.getAgentConfig(ref.id).modelNotInEffect).toEqual([LOOP])
  })

  it('is gone once the loop runs main\'s model again, or is switched off', async () => {
    unbuildable.add('model-broken')
    const model = { provider: 'anthropic', model_id: 'model-broken' }
    const { runtime, ref, server } = await daemon(c => { c.loops = [innerLoop({ model })] })
    const said = async (payload: object) => {
      expect((await server.inject({ method: 'PATCH', url: `/agents/${ref.id}/loops/inner`, payload })).statusCode).toBe(200)
      return runtime.getAgentConfig(ref.id).modelNotInEffect
    }
    expect(await said({ model: null })).toBeUndefined()
    expect(await said({ model })).toEqual([LOOP])
    expect(await said({ enabled: false })).toBeUndefined()
  })

  it('switched off and on at once, it is said when the loop starts again', async () => {
    const { runtime, ref } = await daemon(c => { c.loops = [innerLoop()] })
    const { agent } = runtime.getLoadedAgent(ref.id)!
    const save = (loop: object) => runtime.setAgentConfig(ref.id, { ...runtime.getAgentConfig(ref.id).config, loops: [innerLoop(loop)] as never })
    const sent: unknown[] = []
    const stop = subscribeAgentRuntimeSignals(agent.workspace, { onConfigChanged: () => { sent.push(runtime.getAgentConfig(ref.id).modelNotInEffect) } })
    cleanups.push(async () => stop())
    unbuildable.add('model-broken')
    await Promise.all([save({ enabled: false }), save({ model: { provider: 'anthropic', model_id: 'model-broken' } })])
    await waitFor(() => !!agent.loopPool.getRuntime('inner'))
    expect(sent.at(-1)).toEqual([LOOP])
  })

  it('an aborted loop runs again after the agent is stopped and started', async () => {
    const { runtime, ref } = await daemon(c => { c.loops = [innerLoop()] })
    const pool = () => runtime.getLoadedAgent(ref.id)!.agent.loopPool
    const filePath = runtime.getLoadedAgent(ref.id)!.agent.workspace.getFilePath()
    await runtime.abortAgent(ref.id, 'inner')
    expect(pool().notRunning('inner')?.reason).toBe('loop "inner" was stopped')
    await runtime.stopAgent(ref.id)
    await runtime.loadAgent(filePath)
    expect(pool().notRunning('inner')).toBeUndefined()
  })

  it('text from the file reaches the reason without control or invisible characters', async () => {
    const { runtime, ref } = await daemon(c => {
      c.providers = [{ id: 'custom:gone', type: 'openai-compatible', name: 'Good\u202e\u001b[31m', baseUrl: 'http://127.0.0.1:1' }] as never
      c.loops = [innerLoop({ model: { provider: 'custom:gone', model_id: 'loop\u200b-model\n' } })]
    })
    const [{ text }] = runtime.getAgentConfig(ref.id).modelNotInEffect!
    expect(text).toBe('The saved model loop\uFFFD-model\uFFFD (Good\uFFFD\uFFFD[31m) of loop inner is not in use: the provider does not exist. The loop does not run.')
  })

  it('with another provider that does not exist, the loop does not start and is said to be so until it does or is removed', async () => {
    const model = { provider: 'custom:gone', model_id: 'loop-model' }
    const { runtime, ref, server } = await daemon(c => { c.loops = [innerLoop({ model })] })
    const said = () => runtime.getAgentConfig(ref.id).modelNotInEffect
    const save = (loops: unknown[]) => runtime.setAgentConfig(ref.id, { ...runtime.getAgentConfig(ref.id).config, loops: loops as never })
    const DOWN = [{ loop: 'inner', fix: 'provider', text: 'The saved model loop-model of loop inner is not in use: the provider does not exist. The loop does not run.' }]
    expect(runtime.getLoadedAgent(ref.id)!.agent.loopPool.getRuntime('inner')).toBeUndefined()
    expect(said()).toEqual(DOWN)
    const refused = `${DOWN[0].text} It needs another model, or its provider fixed and the config saved again.`
    for (const path of ['interrupt?loop=inner', 'abort?loop=inner', 'compact?loop=inner', 'tasks/approve-all?loop=inner', 'chat']) {
      const res = await server.inject({ method: 'POST', url: `/agents/${ref.id}/${path}`, payload: path === 'chat' ? { text: 'hi', loop: 'inner' } : {} })
      expect([path, res.statusCode, res.json()]).toEqual([path, 409, { error: refused, code: 'conflict' }])
    }
    await expect(runtime.runAgentCommand(ref.id, 'any', { args: '', loop: 'inner' })).rejects.toThrow(refused)
    await save([innerLoop({ model: { ...model, provider: 'anthropic' } })])
    expect(runtime.getLoadedAgent(ref.id)!.agent.loopPool.getRuntime('inner')).toBeDefined()
    expect(said()).toBeUndefined()
    await save([])
    await waitFor(() => !runtime.getLoadedAgent(ref.id)!.agent.loopPool.getRuntime('inner'))
    await save([innerLoop({ model })])
    await waitFor(() => !!said())
    expect(said()).toEqual(DOWN)
    await save([])
    expect(said()).toBeUndefined()
  })
})

describe('daemon: owner saves while the agent\'s own model cannot be built', () => {
  /** The agent switches itself to a model whose provider cannot be built. */
  async function brokenByAgent(edit?: (config: AgentConfig) => void) {
    unbuildable.add('model-broken')
    const d = await daemon(edit)
    script = [toolUse('sys_update_config', { path: 'model.model_id', value: 'model-broken' })]
    await d.chat('switch', 2)
    expect(d.runtime.getAgentConfig(d.ref.id).config.model.model_id).toBe('model-broken')
    expect(d.executor.getProvider()!.modelId).toBe('model-old')
    return d
  }
  const put = (d: Awaited<ReturnType<typeof daemon>>, edit: (c: AgentConfig) => AgentConfig) =>
    d.server.inject({ method: 'PUT', url: `/agents/${d.ref.id}/config`, payload: edit(d.runtime.getAgentConfig(d.ref.id).config) })

  it("the agent's own change of an unrelated field reports that requests still go to model-old", async () => {
    const d = await brokenByAgent()
    script = [toolUse('sys_update_config', { path: 'instructions', value: 'Own edit.' })]
    await d.chat('edit', 4)
    expect(d.runtime.getAgentConfig(d.ref.id).config.instructions).toBe('Own edit.')
    const last = toolResults.at(-1)!
    expect(last.is_error).toBe(false)
    expect(String(last.content)).toMatch(/^The saved model model-broken \(Anthropic\) is not in use: no API key\. Requests still go to model-old \(Anthropic\)\. Updated instructions\.$/)
  })

  it("the agent's append to a list succeeds once and reports where requests still go", async () => {
    const d = await brokenByAgent()
    script = [toolUse('sys_update_config', { path: 'messaging.block_list', action: 'append', value: 'did:key:z6MkBlockedOnce' })]
    await d.chat('tag', 4)
    const last = toolResults.at(-1)!
    expect(last.is_error).toBe(false)
    expect(String(last.content)).toMatch(/^The saved model .* Requests still go to model-old \(Anthropic\)\. Appended to messaging\.block_list\.$/)
    expect(d.runtime.getAgentConfig(d.ref.id).config.messaging.block_list?.filter(t => t === 'did:key:z6MkBlockedOnce')).toEqual(['did:key:z6MkBlockedOnce'])
  })

  it("the agent's append to model.params succeeds once and reports where requests still go", async () => {
    const d = await brokenByAgent()
    script = [toolUse('sys_update_config', { path: 'model.params', action: 'append', value: { key: 'seed', value: '7' } })]
    await d.chat('param', 4)
    const last = toolResults.at(-1)!
    expect(last.is_error).toBe(false)
    expect(String(last.content)).toMatch(/^The saved model .* Requests still go to model-old \(Anthropic\)\. Appended to model\.params\.$/)
    expect(d.runtime.getAgentConfig(d.ref.id).config.model.params?.filter(p => p.key === 'seed')).toEqual([{ key: 'seed', value: '7' }])
  })

  it("the agent's change of model.temperature succeeds and reports where requests still go", async () => {
    const d = await brokenByAgent()
    script = [toolUse('sys_update_config', { path: 'model.temperature', value: 0.3 })]
    await d.chat('temperature', 4)
    expect(d.runtime.getAgentConfig(d.ref.id).config.model.temperature).toBe(0.3)
    const last = toolResults.at(-1)!
    expect(String(last.content)).toMatch(/^The saved model .* Requests still go to model-old \(Anthropic\)\. Updated model\.temperature\.$/)
    expect(last.is_error).toBe(false)
  })

  it.each([
    ['model', (c: AgentConfig) => ({ ...c.model, temperature: 0.3 })],
    ['model.params', () => [{ key: 'seed', value: '7' }]],
  ])('setting %s, which names what is not in effect, is an error', async (path, value) => {
    const d = await brokenByAgent()
    script = [toolUse('sys_update_config', { path, value: value(d.runtime.getAgentConfig(d.ref.id).config) })]
    await d.chat('set', 4)
    const last = toolResults.at(-1)!
    expect(last.is_error).toBe(true)
    expect(String(last.content)).toContain(`Saved ${path}. The saved model model-broken (Anthropic) is not in use`)
  })

  it('setting the same unbuildable model again is an error both times', async () => {
    const d = await brokenByAgent()
    const first = toolResults.at(-1)!
    expect(first.is_error).toBe(true)
    expect(String(first.content)).toContain('Saved model.model_id. The saved model model-broken (Anthropic) is not in use')
    script = [toolUse('sys_update_config', { path: 'model.model_id', value: 'model-broken' })]
    await d.chat('again', 4)
    const again = toolResults.at(-1)!
    expect(again.is_error).toBe(true)
    expect(String(again.content)).toContain('Saved model.model_id. The saved model model-broken (Anthropic) is not in use')
  })

  it('a save of an unrelated field succeeds and says requests still go to model-old', async () => {
    const d = await brokenByAgent()
    const res = await put(d, c => ({ ...c, instructions: 'Unrelated edit.' }))
    expect(res.statusCode).toBe(200)
    expect(res.json().modelNotInEffect).toEqual([BROKEN])
    expect(d.runtime.getAgentConfig(d.ref.id).config.instructions).toBe('Unrelated edit.')
    expect(d.executor.getProvider()!.modelId).toBe('model-old')
  })

  it('always-approve of a pending restricted call approves it and the tool runs once', async () => {
    const d = await brokenByAgent(c => {
      for (const t of c.tools) if (t.name === 'fs_write') Object.assign(t, { enabled: true, visible: true, restricted: true })
    })
    script = [toolUse('fs_write', { mode: 'write', path: 'note.md', content: 'written once' })]
    const runs = vi.spyOn(FsWriteTool.prototype, 'execute')
    // Not awaited: the turn waits on the approval.
    const writing = d.runtime.sendChat(d.ref.id, 'write')
    let taskId = ''
    await waitFor(() => {
      const tasks = d.runtime.getLoadedAgent(d.ref.id)!.agent.executor.getPendingApprovals()
      taskId = tasks[0]?.requestId ?? ''
      return !!taskId
    })
    const res = await d.server.inject({ method: 'POST', url: `/agents/${d.ref.id}/tasks/${taskId}/always-approve` })
    expect(res.statusCode).toBe(200)
    await writing
    await waitFor(() => requests.length >= 4 && !d.executor.isTurnActive())
    expect(d.runtime.getLoadedAgent(d.ref.id)!.agent.workspace.readFile('note.md')).toBe('written once')
    expect(runs).toHaveBeenCalledTimes(1)
    runs.mockRestore()
  })
})

const ownEntry = { id: 'own', type: 'openai-compatible', name: 'Own', baseUrl: 'http://own.invalid' } as never
const innerLoop = (extra: Record<string, unknown> = {}) =>
  ({ name: 'inner', goal: 'Work.', enabled: true, autostart: false, tools: [], ...extra }) as never

describe('daemon: an inner loop whose own provider stops building', () => {
  it('still gets every later save: a revoked tool is refused, the failure is logged once, and the provider is retried', async () => {
    const { runtime, ref } = await daemon(c => {
      c.providers = [ownEntry]
      for (const t of c.tools) if (t.name === 'fs_write') Object.assign(t, { enabled: true, restricted: false })
      c.loops = [innerLoop({ tools: ['fs_write'], model: { provider: 'own', model_id: 'loop-model' } })]
    })
    const agent = runtime.getLoadedAgent(ref.id)!.agent
    const loop = agent.loopPool.getRuntime('inner')!
    const provider = loop.executor.getProvider()
    expect(provider!.modelId).toBe('loop-model')
    const write = (path: string) => loop.callHandler!.handleCall('fs_write', { mode: 'write', path, content: 'x' })
    expect(await write('before.md')).not.toHaveProperty('error')

    unbuildable.add('loop-model')
    await runtime.detachAgentProvider(ref.id, 'own')
    const save = async (edit: (c: AgentConfig) => AgentConfig) => runtime.setAgentConfig(ref.id, edit(runtime.getAgentConfig(ref.id).config))
    await save(c => ({ ...c, tools: c.tools.map(t => (t.name === 'fs_write' ? { ...t, enabled: false } : t)) }))

    expect(await write('revoked.md')).toMatchObject({ errorCode: 'DISABLED' })
    expect(agent.workspace.readFile('revoked.md')).toBeNull()
    expect(loop.executor.getConfig().tools.some(t => t.name === 'fs_write' && t.enabled)).toBe(false)
    expect(loop.executor.getProvider()).toBe(provider)
    const failures = agent.workspace.getLogs().filter(l => l.event === 'loop_provider_failed')
    expect(failures).toHaveLength(1)
    expect(failures[0]).toMatchObject({ level: 'error', target: 'inner' })

    unbuildable.clear()
    await save(c => ({ ...c, description: 'Any field.' }))
    expect(loop.executor.getProvider()).not.toBe(provider)
    expect(loop.executor.getProvider()!.modelId).toBe('loop-model')
  })
})

describe('daemon: the loop tools say when a loop does not run its saved model', () => {
  const own = (model_id: string, provider = 'anthropic') => ({ model: { provider, model_id } })
  const notInUse = (model: string, loop: string, why: string) => `The saved model ${model} of loop ${loop} is not in use: ${why}`
  const ON_OLD = 'no API key. Requests still go to model-old (Anthropic).'
  const DOWN = 'the provider does not exist. The loop does not run.'

  /** The agent's own tools on its live loop pool. */
  async function tools(loops: unknown[] = []) {
    unbuildable.add('model-broken')
    const { runtime, ref } = await daemon(c => { c.loops = loops as never })
    const { registry, workspace, loopPool } = runtime.getLoadedAgent(ref.id)!.agent
    const call = async (name: string, input: Record<string, unknown> = {}) => {
      const { content, isError } = await registry.get(name)!.execute(input, workspace)
      expect(isError).toBe(false)
      return content as string
    }
    const create = async (config: Record<string, unknown>) => {
      const lines = (await call('loop_manage', { action: 'create', config: { name: 'inner', goal: 'Work.', ...config } })).split('\n')
      expect(lines[0]).toBe(`Created loop "${config.name ?? 'inner'}".`)
      return lines.at(-1)
    }
    return { call, create, loopPool, workspace }
  }

  it('create: a loop that runs on the agent\'s model instead', async () => {
    const WAITING = 'It is waiting: give it work by targeting it from a trigger or timer, or with loop_send.'
    const { create } = await tools()
    expect(await create({ autostart: false, ...own('model-broken') })).toBe(`${notInUse('model-broken (Anthropic)', 'inner', ON_OLD)} ${WAITING}`)
    expect(await create({ name: 'second', ...own('model-broken') })).toBe(
      `${notInUse('model-broken (Anthropic)', 'second', ON_OLD)} It is running its first turn on its goal now, and it will run a first turn again whenever this agent starts.`)
    expect(await create({ name: 'good', autostart: false, ...own('model-ok') })).toBe(WAITING)
  })

  it('create: a loop that does not run is not said to run, wait or be disabled', async () => {
    const { call, create, loopPool, workspace } = await tools()
    expect(await create({ autostart: false, ...own('m', 'custom:gone') })).toBe(notInUse('m', 'inner', DOWN))
    expect(await create({ name: 'second', ...own('m', 'custom:gone') })).toBe(
      `${notInUse('m', 'second', DOWN)} Its kickoff message waits: once it has a model that works, wake it with loop_send.`)
    expect(loopPool.getRuntime('second')).toBeUndefined()
    expect(workspace.forLoop('second').getLoopCount()).toBe(1)
    expect(await call('loop_send', { to_loop: 'second', content: 'Go.', wake: true })).toMatch(/The loop does not run\. It needs another model, .* The message waits in its stream\.$/)
    expect(await call('loop_send', { to_loop: 'second', content: 'Go.' })).not.toContain('next run')
    await call('loop_manage', { action: 'update', name: 'second', config: own('model-ok') })
    expect(await call('loop_send', { to_loop: 'second', content: 'Go.', wake: true })).not.toContain('Not woken')
  })

  it('update: any change says it, until one applies the model', async () => {
    const { call } = await tools([innerLoop()])
    const update = (config: Record<string, unknown>) => call('loop_manage', { action: 'update', name: 'inner', config })
    const BROKEN_INNER = notInUse('model-broken (Anthropic)', 'inner', ON_OLD)
    expect(await update(own('model-broken'))).toBe(`Updated loop "inner": model. ${BROKEN_INNER}`)
    expect(await update({ goal: 'Other.' })).toBe(`Updated loop "inner": goal. ${BROKEN_INNER}`)
    unbuildable.clear()
    expect(await update({ goal: 'Third.' })).toBe('Updated loop "inner": goal.')
    expect(await update({ enabled: false })).toBe('Updated loop "inner": enabled.')
  })

  it('loop_list and get carry it for that loop only, and only while it is so', async () => {
    const { call } = await tools([innerLoop(own('m', 'custom:gone')), innerLoop({ name: 'good' })])
    const listed = async () => JSON.parse(await call('loop_list')).loops.map((l: Record<string, unknown>) => [l.name, l.model_not_in_effect])
    const got = async (name: string) => JSON.parse(await call('loop_manage', { action: 'get', name }))
    expect(await listed()).toEqual([['main', undefined], ['inner', notInUse('m', 'inner', DOWN)], ['good', undefined]])
    expect((await got('inner')).model_not_in_effect).toBe(notInUse('m', 'inner', DOWN))
    expect(await got('good')).not.toHaveProperty('model_not_in_effect')
    await call('loop_manage', { action: 'update', name: 'inner', config: own('model-ok') })
    expect(await listed()).toEqual([['main', undefined], ['inner', undefined], ['good', undefined]])
  })
})

describe('daemon: a loop pinned to the model main could not switch to', () => {
  it('moves to that model with main once it builds', async () => {
    unbuildable.add('model-broken')
    const { runtime, ref, executor, putModel } = await daemon(c => { c.loops = [innerLoop({ model: { provider: 'anthropic', model_id: 'loop-model' } })] })
    const { config } = runtime.getAgentConfig(ref.id)
    const model = { ...config.model, model_id: 'model-broken' }
    await expect(runtime.setAgentConfig(ref.id, { ...config, model, loops: [innerLoop({ model })] })).rejects.toThrow('no API key')
    const loop = runtime.getLoadedAgent(ref.id)!.agent.loopPool.getRuntime('inner')!
    unbuildable.clear()
    expect((await putModel('model-broken')).statusCode).toBe(200)
    expect(executor.getProvider()!.modelId).toBe('model-broken')
    expect(loop.executor.getProvider()!.modelId).toBe('model-broken')
  })
})

describe('daemon: provider keys locked by the file password', () => {
  /** Lock the file with a password; `own`'s key is stored under it. */
  function lock(workspace: { setIdentity(p: string, v: string): unknown; generateIdentityKeys(k: null): unknown; setPassword(p: string): unknown }): void {
    workspace.setIdentity('provider:own:apiKey', 'own-key')
    workspace.generateIdentityKeys(null)
    workspace.setPassword('pw-1')
  }
  const onReal = (provider: unknown, model: string): boolean => provider instanceof ModelMock && provider.modelId === model

  it('switching main to a locked provider fails requests plainly; the unlock moves main and its loop to the real one', async () => {
    const { runtime, ref, executor, chat } = await daemon(c => { c.loops = [innerLoop()] })
    const agent = runtime.getLoadedAgent(ref.id)!.agent
    lock(agent.workspace)
    const { config } = runtime.getAgentConfig(ref.id)
    await runtime.setAgentConfig(ref.id, { ...config, providers: [ownEntry], model: { ...config.model, provider: 'own', model_id: 'own-model' } })
    const loop = agent.loopPool.getRuntime('inner')!
    await expect(executor.getProvider()!.createMessage({} as never)).rejects.toMatchObject({ code: 'credentials_locked' })
    expect(loop.executor.getProvider()).toBe(executor.getProvider())
    expect(built).toEqual([])

    runtime.unlockAgentIdentityPassword(ref.id, 'pw-1')
    await waitFor(() => onReal(executor.getProvider(), 'own-model'))
    await waitFor(() => loop.executor.getProvider() === executor.getProvider())
    await chat('hello', 1)
    expect(requests).toEqual(['own-model'])
  })

  it('an agent started locked: the unlock reaches a loop on main\'s provider and a loop with its own', async () => {
    const { runtime, ref } = await daemon()
    const filePath = ref.filePath!
    await runtime.unloadAgent(ref.id, { mode: 'immediate' })
    const ws = AdfWorkspace.open(filePath)
    const config = ws.getAgentConfig()
    config.providers = [ownEntry]
    config.model = { ...config.model, provider: 'own', model_id: 'own-model' }
    config.loops = [innerLoop(), innerLoop({ name: 'pinned', model: { provider: 'own', model_id: 'loop-model' } })]
    ws.setAgentConfig(config)
    lock(ws)
    ws.close()

    const again = await runtime.loadAgent(filePath)
    const agent = runtime.getLoadedAgent(again.id)!.agent
    const loopProvider = (name: string) => agent.loopPool.getRuntime(name)!.executor.getProvider()!
    for (const name of ['inner', 'pinned']) {
      await expect(loopProvider(name).createMessage({} as never)).rejects.toMatchObject({ code: 'credentials_locked' })
    }
    runtime.unlockAgentIdentityPassword(again.id, 'pw-1')
    await waitFor(() => onReal(agent.executor.getProvider(), 'own-model'))
    await waitFor(() => loopProvider('inner') === agent.executor.getProvider())
    await waitFor(() => onReal(loopProvider('pinned'), 'loop-model'))
  })

  it('after a failed switch that the unlock completed, switching back moves requests back', async () => {
    unbuildable.add('model-broken')
    const { runtime, ref, executor, putModel, chat } = await daemon()
    lock(runtime.getLoadedAgent(ref.id)!.agent.workspace)
    expect((await putModel('model-broken')).statusCode).toBeGreaterThanOrEqual(400)
    unbuildable.clear()
    runtime.unlockAgentIdentityPassword(ref.id, 'pw-1')
    await waitFor(() => executor.getProvider()!.modelId === 'model-broken')
    expect((await putModel('model-old')).statusCode).toBe(200)
    await chat('hello', 1)
    expect(requests).toEqual(['model-old'])
  })
})
