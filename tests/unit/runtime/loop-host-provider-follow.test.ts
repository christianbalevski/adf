/**
 * A side loop with no model override runs on main's provider. When the owner
 * changes the agent's model, the Studio and runtime-service save paths apply
 * the config first (applyConfigChange re-derives the loops) and build main's
 * new provider after it. An inheriting loop must end up on the provider main ends up on,
 * not on the one main held while the loops were re-derived.
 */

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

/** What the runtime service and Studio's save do on a model change: apply the config, then rebuild main's provider. */
function switchAgentModel(modelId: string): MockLLMProvider {
  const config = workspace.getAgentConfig()
  config.model = { ...config.model, model_id: modelId }
  workspace.setAgentConfig(config)
  agent.applyConfigChange(config, { notifyHost: false })
  const next = withModel(modelId)
  agent.executor.updateProvider(next)
  return next
}

function loopProvider(name: string): MockLLMProvider {
  return agent.loopPool.getRuntime(name)!.executor.getProvider() as MockLLMProvider
}

function pin(modelId: string): Promise<unknown> {
  return agent.loopPool.updateLoop('inherits', { model: { provider: 'anthropic', model_id: modelId } as AgentConfig['model'] })
}

/** An agent on model-old with one loop, 'inherits'. Without a model factory the handler cannot build a loop its own provider. */
async function assemble(withFactory: boolean, hostFactory = false): Promise<void> {
  dir = mkdtempSync(join(tmpdir(), 'adf-loop-host-provider-'))
  workspace = AdfWorkspace.create(join(dir, 'agent.adf'), { name: 'follow', start_in_state: 'idle' })
  const initial = workspace.getAgentConfig()
  initial.model = { ...initial.model, provider: 'anthropic', model_id: 'model-old' }
  workspace.setAgentConfig(initial)
  const registry = new ToolRegistry()
  registerBuiltInTools(registry)
  const provider = withModel('model-old')
  built = new Map()
  const createProviderForModel = (model: AgentConfig['model']): MockLLMProvider => {
    const own = withModel(model.model_id)
    built.set(model.model_id, own)
    return own
  }
  const adfCallHandler = handler = new AdfCallHandler({
    workspace,
    config: workspace.getAgentConfig(),
    toolRegistry: registry,
    provider,
    ...(withFactory ? { createProviderForModel } : {}),
  })
  agent = assembleAgent({
    profile: 'headlessLive',
    workspace,
    config: workspace.getAgentConfig(),
    provider,
    registry,
    adfCallHandler,
    // A host that hands assembleAgent its factory: applyConfigChange rebuilds main itself.
    ...(hostFactory ? { createProvider: (forConfig: AgentConfig) => createProviderForModel(forConfig.model) } : {}),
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
  it('after the agent model changes, the loop runs main\'s new model', () => {
    expect(loopProvider('inherits').modelId).toBe('model-old')
    switchAgentModel('model-new')
    expect(agent.executor.getProvider()!.modelId).toBe('model-new')
    expect(loopProvider('inherits').modelId).toBe('model-new')
  })

  it('a loop pinned to the model main already switched to runs that model', async () => {
    switchAgentModel('model-new')
    await pin('model-new')
    expect(agent.loopPool.getRuntime('inherits')!.derived.model.model_id).toBe('model-new')
    expect(loopProvider('inherits').modelId).toBe('model-new')
  })

  it('main\'s provider rebuilt without a config change (e.g. after an unlock) reaches the loop', () => {
    const next = withModel('model-old')
    agent.executor.updateProvider(next)
    expect(loopProvider('inherits')).toBe(next)
  })

  it('a loop with its own model override keeps its own provider when main\'s changes', async () => {
    await pin('model-other')
    const own = built.get('model-other')
    expect(own).toBeDefined()
    expect(loopProvider('inherits')).toBe(own)
    switchAgentModel('model-new')
    expect(loopProvider('inherits')).toBe(own)
    expect(loopProvider('inherits').modelId).toBe('model-other')
  })

  it('a loop pinned to the model main is leaving keeps running that model', async () => {
    // Pinned to the host's current model, so it shares main's provider until main moves.
    await pin('model-old')
    expect(loopProvider('inherits')).toBe(agent.executor.getProvider())
    switchAgentModel('model-new')
    expect(loopProvider('inherits').modelId).toBe('model-old')
  })
})

describe('a pinned loop whose model cannot be built', () => {
  beforeEach(async () => {
    teardown()
    await assemble(false)
  })

  it('runs main\'s model when main leaves the pinned model, and logs that the override was ignored', async () => {
    await pin('model-old')
    switchAgentModel('model-new')
    expect(loopProvider('inherits').modelId).toBe('model-new')
    const ignored = workspace.getLogs().filter(l => l.event === 'loop_model_override_ignored' && l.target === 'inherits')
    expect(ignored).toHaveLength(1)
    expect(ignored[0].level).toBe('warn')
  })

  it('warns again when the loop falls back from a different model than the one it was warned about', async () => {
    await pin('model-x')
    await pin('model-old')
    switchAgentModel('model-new')
    expect(loopProvider('inherits').modelId).toBe('model-new')
    const ignored = workspace.getLogs().filter(l => l.event === 'loop_model_override_ignored' && l.target === 'inherits')
    expect(ignored.some(l => l.level === 'warn' && l.message.includes('"model-old"'))).toBe(true)
  })

  it('keeps the replaced provider, and logs why, when main moves to another provider', async () => {
    await pin('model-old')
    const config = workspace.getAgentConfig()
    config.model = { ...config.model, provider: 'openai', model_id: 'model-new' }
    workspace.setAgentConfig(config)
    agent.applyConfigChange(config, { notifyHost: false })
    agent.executor.updateProvider(withModel('model-new'))
    expect(loopProvider('inherits').modelId).toBe('model-old')
    const kept = workspace.getLogs().filter(l => l.event === 'loop_provider_kept' && l.target === 'inherits')
    expect(kept).toHaveLength(1)
    expect(kept[0].level).toBe('warn')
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

describe('a model change through the choke point alone', () => {
  it('rebuilds main and moves the inheriting loop with it, as an owner save did', async () => {
    teardown()
    await assemble(true, true)
    const config = workspace.getAgentConfig()
    config.model = { ...config.model, model_id: 'model-new' }
    workspace.setAgentConfig(config)
    expect(agent.applyConfigChange(config, { notifyHost: false })).toBeUndefined()
    expect(agent.executor.getProvider()!.modelId).toBe('model-new')
    expect(loopProvider('inherits')).toBe(agent.executor.getProvider())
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
