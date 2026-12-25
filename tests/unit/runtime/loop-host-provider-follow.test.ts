/**
 * A side loop with no model override runs on main's provider. A model change
 * goes through applyConfigChange, which builds main's new provider before the
 * loops are re-derived: an inheriting loop ends up on main's new provider, a
 * pinned loop keeps its pinned model.
 */

import { AgentNetworks } from '../../../src/main/services/agent-network'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { MockLLMProvider } from '../../../src/main/runtime/headless'
import { assembleAgent, type AssembledAgent } from '../../../src/main/runtime/assemble-agent'
import { AdfCallHandler } from '../../../src/main/runtime/adf-call-handler'
import { ToolRegistry } from '../../../src/main/tools/tool-registry'
import { registerBuiltInTools } from '../../../src/main/tools/built-in/register-built-in-tools'
import { clearAllUmbilicalBuses } from '../../../src/main/runtime/umbilical-bus'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'

let dir: string
let workspace: AdfWorkspace
let agent: AssembledAgent<'headlessLive'>
/** Providers the model factory built, by model id (a loop override's own provider). */
let built: Map<string, MockLLMProvider>
let handler: AdfCallHandler

/** A mock provider that reports `modelId` as its model. */
function withModel(modelId: string): MockLLMProvider {
  const p = new MockLLMProvider()
  Object.defineProperty(p, 'modelId', { value: modelId })
  return p
}

/** An owner save or the agent's own change: persist, then the choke point. Returns main's provider after it. */
function switchAgentModel(modelId: string, provider = 'anthropic'): MockLLMProvider {
  const config = workspace.getAgentConfig()
  config.model = { ...config.model, provider, model_id: modelId }
  workspace.setAgentConfig(config)
  expect(agent.applyConfigChange(config, { notifyHost: false })).toBeUndefined()
  return agent.executor.getProvider() as MockLLMProvider
}

function loopProvider(name: string): MockLLMProvider {
  return agent.loopPool.getRuntime(name)!.executor.getProvider() as MockLLMProvider
}

function pin(modelId: string): Promise<unknown> {
  return agent.loopPool.updateLoop('inherits', { model: { provider: 'anthropic', model_id: modelId } as AgentConfig['model'] })
}

/** Every config the factory was handed, in order. */
let configs: AgentConfig[]
/** Models the factory refuses to build. */
let unbuildable: Set<string>

/**
 * An agent on model-old with one loop, 'inherits'. The host always hands
 * assembleAgent its factory, so applyConfigChange rebuilds main itself; the
 * call handler gets the same factory only when `withFactory` (without it a
 * loop cannot be built a provider of its own).
 */
async function assemble(withFactory: boolean): Promise<void> {
  dir = mkdtempSync(join(tmpdir(), 'adf-loop-host-provider-'))
  workspace = AdfWorkspace.create(join(dir, 'agent.adf'), { name: 'follow', start_in_state: 'idle' })
  const initial = workspace.getAgentConfig()
  initial.model = { ...initial.model, provider: 'anthropic', model_id: 'model-old' }
  workspace.setAgentConfig(initial)
  const registry = new ToolRegistry()
  registerBuiltInTools(registry, new AgentNetworks())
  const provider = withModel('model-old')
  built = new Map()
  configs = []
  unbuildable = new Set()
  const createProvider = (forConfig: AgentConfig): MockLLMProvider => {
    configs.push(forConfig)
    if (unbuildable.has(forConfig.model.model_id)) throw new Error('no API key')
    const own = withModel(forConfig.model.model_id)
    built.set(forConfig.model.model_id, own)
    return own
  }
  const adfCallHandler = handler = new AdfCallHandler({ networks: new AgentNetworks(),
    workspace,
    config: workspace.getAgentConfig(),
    toolRegistry: registry,
    provider,
    ...(withFactory ? { createProvider } : {}),
  })
  agent = assembleAgent({ networks: new AgentNetworks(),
    profile: 'headlessLive',
    workspace,
    config: workspace.getAgentConfig(),
    provider,
    registry,
    adfCallHandler,
    createProvider,
  })
  await agent.loopPool.createLoop({ name: 'inherits', goal: 'Follow main.', enabled: true, tools: [] })
}

function teardown(): void {
  try { agent.dispose() } catch { /* already disposed */ }
  clearAllUmbilicalBuses()
  rmSync(dir, { recursive: true, force: true })
}

beforeEach(() => assemble(true))
afterEach(teardown)

describe('an inheriting loop follows main\'s provider', () => {
  it('after the agent model changes, the loop runs main\'s new provider', () => {
    expect(loopProvider('inherits').modelId).toBe('model-old')
    const next = switchAgentModel('model-new')
    expect(next.modelId).toBe('model-new')
    expect(loopProvider('inherits')).toBe(next)
  })

  it('a loop pinned to the model main already switched to runs that model', async () => {
    switchAgentModel('model-new')
    await pin('model-new')
    expect(agent.loopPool.getRuntime('inherits')!.derived.model.model_id).toBe('model-new')
    expect(loopProvider('inherits').modelId).toBe('model-new')
  })
})

for (const withFactory of [true, false]) {
  describe(`a pinned loop keeps its pinned model (${withFactory ? 'with' : 'without'} a model factory)`, () => {
    beforeEach(async () => {
      teardown()
      await assemble(withFactory)
    })

    it('when main leaves the pinned model', async () => {
      await pin('model-old')
      const pinned = loopProvider('inherits')
      expect(pinned).toBe(agent.executor.getProvider())
      switchAgentModel('model-new')
      expect(loopProvider('inherits')).toBe(pinned)
      expect(loopProvider('inherits').modelId).toBe('model-old')
      expect(workspace.getLogs().filter(l => l.event === 'loop_model_override_ignored')).toHaveLength(0)
    })

    it('when main moves to another provider', async () => {
      await pin('model-old')
      const pinned = loopProvider('inherits')
      switchAgentModel('model-new', 'openai')
      expect(loopProvider('inherits')).toBe(pinned)
      expect(loopProvider('inherits').modelId).toBe('model-old')
    })
  })
}

describe('a model change whose provider failed to build, saved again once it builds', () => {
  it('moves main and the inheriting loop to the new provider', () => {
    unbuildable.add('model-new')
    const config = workspace.getAgentConfig()
    config.model = { ...config.model, model_id: 'model-new' }
    workspace.setAgentConfig(config)
    expect(agent.applyConfigChange(config, { notifyHost: false })).toMatchObject({ loop: 'main', text: expect.stringContaining('The saved model model-new ') })
    expect(loopProvider('inherits').modelId).toBe('model-old')
    unbuildable.clear()
    expect(agent.applyConfigChange(workspace.getAgentConfig(), { notifyHost: false })).toBeUndefined()
    expect(agent.executor.getProvider()!.modelId).toBe('model-new')
    expect(loopProvider('inherits')).toBe(agent.executor.getProvider())
  })

  it('a loop whose override is removed in the same save runs main\'s provider', async () => {
    await pin('model-other')
    const config = workspace.getAgentConfig()
    config.model = { ...config.model, model_id: 'model-new' }
    const loop = config.loops!.find(l => l.name === 'inherits')!
    delete loop.model
    workspace.setAgentConfig(config)
    expect(agent.applyConfigChange(config, { notifyHost: false })).toBeUndefined()
    expect(loopProvider('inherits')).toBe(agent.executor.getProvider())
  })

  it('a loop whose override is added in the same save runs its own provider', async () => {
    const config = workspace.getAgentConfig()
    config.model = { ...config.model, model_id: 'model-new' }
    config.loops!.find(l => l.name === 'inherits')!.model = { provider: 'anthropic', model_id: 'model-other' } as AgentConfig['model']
    workspace.setAgentConfig(config)
    expect(agent.applyConfigChange(config, { notifyHost: false })).toBeUndefined()
    expect(loopProvider('inherits').modelId).toBe('model-other')
    expect(loopProvider('inherits')).not.toBe(agent.executor.getProvider())
  })
})

describe('a pinned loop with a model factory', () => {
  it('keeps its own provider when main\'s changes', async () => {
    await pin('model-other')
    const own = built.get('model-other')
    expect(own).toBeDefined()
    expect(loopProvider('inherits')).toBe(own)
    switchAgentModel('model-new')
    expect(loopProvider('inherits')).toBe(own)
  })

  it('an owner edit of its provider\'s entry reaches the loop', async () => {
    await pin('model-other')
    const before = loopProvider('inherits')
    const config = workspace.getAgentConfig()
    config.providers = [{ id: 'anthropic', type: 'anthropic', name: 'Anthropic', baseUrl: 'https://edited.invalid' } as never]
    workspace.setAgentConfig(config)
    configs = []
    expect(agent.applyConfigChange(config, { notifyHost: false })).toBeUndefined()
    expect(loopProvider('inherits')).not.toBe(before)
    const forLoop = configs.find(c => c.model.model_id === 'model-other')
    expect(forLoop?.providers?.[0]?.baseUrl).toBe('https://edited.invalid')
  })
})

describe('a pinned loop whose model cannot be built', () => {
  beforeEach(async () => {
    teardown()
    await assemble(false)
  })

  it('runs main\'s model, and logs once per saved model that the override was ignored', async () => {
    await pin('model-x')
    expect(loopProvider('inherits')).toBe(agent.executor.getProvider())
    agent.applyConfigChange(workspace.getAgentConfig(), { notifyHost: false })
    await pin('model-y')
    const ignored = workspace.getLogs().filter(l => l.event === 'loop_model_override_ignored' && l.target === 'inherits')
    expect(ignored).toHaveLength(2)
    expect(ignored[0].level).toBe('warn')
    expect(agent.modelNotInEffect()).toMatchObject([{ loop: 'inherits', inUse: { model_id: agent.executor.getProvider()!.modelId }, text: expect.stringMatching(/model-y .* its own model needs code execution, which is off\./) }])
    // Saving again would not help.
    expect(agent.modelNotInEffect()![0].fix).toBeUndefined()
  })
})

describe('model_invoke runs on the provider of the executor it serves', () => {
  const invoke = (h: AdfCallHandler, model?: string) =>
    h.handleCall('model_invoke', { ...(model ? { model } : {}), messages: [{ role: 'user', content: 'hi' }] })

  it('main: after the agent model changes, with or without naming the new model', async () => {
    const old = agent.executor.getProvider()!
    const next = switchAgentModel('model-new')
    const onOld = vi.spyOn(old, 'createMessage')
    const onNext = vi.spyOn(next, 'createMessage')
    await invoke(handler)
    await invoke(handler, 'model-new')
    expect(onOld).not.toHaveBeenCalled()
    expect(onNext).toHaveBeenCalledTimes(2)
  })

  it('a loop with its own model override: its own provider, not main\'s', async () => {
    await agent.loopPool.updateLoop('inherits', { model: { provider: 'anthropic', model_id: 'model-other' } as AgentConfig['model'] })
    const runtime = agent.loopPool.getRuntime('inherits')!
    const own = built.get('model-other')!
    const onOwn = vi.spyOn(own, 'createMessage')
    const onMain = vi.spyOn(agent.executor.getProvider()!, 'createMessage')
    await invoke(runtime.callHandler!)
    expect(onOwn).toHaveBeenCalledTimes(1)
    expect(onMain).not.toHaveBeenCalled()
  })
})

describe('a pinned loop whose model params change', () => {
  it('gets a provider built for the new params, as main does', async () => {
    await pin('model-other')
    const before = loopProvider('inherits')
    expect(before).toBe(built.get('model-other'))
    await agent.loopPool.updateLoop('inherits', {
      model: { provider: 'anthropic', model_id: 'model-other', params: [{ key: 'seed', value: '7' }] } as AgentConfig['model'],
    })
    expect(loopProvider('inherits')).not.toBe(before)
    expect(loopProvider('inherits')).toBe(built.get('model-other'))
  })
})
