import { describe, expect, it } from 'vitest'
import { IPC } from '../../../src/shared/constants/ipc-channels'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'
import { embeddedBackend } from '../harness/backend'
import { defaultScript } from '../harness/mock-llm'
import { runScenario, type ParityScenario } from '../harness/scenario'

/**
 * A model change saved while Studio starts the foreground agent (AGENT_START
 * is held in its provider preflight) reaches the started agent: its first
 * model request names the saved model.
 */

type Res = Record<string, unknown>

let releasePreflight!: () => void
const preflightHeld = new Promise<void>((resolve) => { releasePreflight = resolve })
let preflightArrived = false
const observed: { models: string[]; save?: Res; start?: Res } = { models: [] }

const scenario: ParityScenario = {
  name: 'start-window-model-change',
  description: 'Open agent-1, start it with its preflight held, save a model change, release, chat.',
  fixtures: [{ name: 'agent-1' }],
  quietMs: 500,
  llm: (request) => {
    if (request.isPreflight && !preflightArrived) {
      preflightArrived = true
      return { text: 'ok', hold: preflightHeld }
    }
    return defaultScript(request)
  },
  async run(ctx) {
    const agent = ctx.agent('agent-1')
    await ctx.invoke(IPC.FILE_OPEN, { filePath: agent.filePath })
    const starting = ctx.invoke<Res>(IPC.AGENT_START, { filePath: agent.filePath, hasUserMessage: false })
    const started = Date.now()
    while (!preflightArrived && Date.now() - started < 10_000) await new Promise((r) => setTimeout(r, 20))
    const current = await ctx.invoke<AgentConfig>(IPC.DOC_GET_AGENT_CONFIG)
    observed.save = await ctx.invoke<Res>(IPC.DOC_SET_AGENT_CONFIG, { ...current, model: { ...current.model, model_id: 'model-saved-while-starting' } })
    releasePreflight()
    observed.start = await starting
    await ctx.invoke(IPC.AGENT_INVOKE, { userMessage: 'Which model?', filePath: agent.filePath })
    observed.models = ctx.llm.requests.filter((r) => !r.isPreflight).map((r) => r.model)
  },
}

describe('Studio: a config saved while the foreground agent starts', () => {
  it(scenario.name, async () => {
    await runScenario(scenario, embeddedBackend, { tolerant: true })
    expect(preflightArrived).toBe(true)
    expect(observed.save).toMatchObject({ success: true })
    expect(observed.start).toMatchObject({ success: true })
    expect(observed.models.length).toBeGreaterThan(0)
    expect(observed.models[0]).toBe('model-saved-while-starting')
  }, 120_000)
})
