import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it, vi } from 'vitest'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import type { BackgroundAgentManager } from '../../../src/main/runtime/background-agent-manager'
import { IPC } from '../../../src/shared/constants/ipc-channels'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'
import { embeddedBackend, srcPath } from '../harness/backend'
import { runScenario, type ParityScenario } from '../harness/scenario'

/**
 * A file with a whole-file password (another owner's, so unlock does not
 * convert it), its key cached by an unlock; the agent runs in the background,
 * started without the key; Studio opens the file and takes the running agent
 * over; the owner saves a model change to a provider whose key is stored in
 * the file under that password. Which key reaches that provider?
 */

type Res = Record<string, unknown>

/** The provider the save selects: records the bearer key of each request. */
async function keyRecorder(): Promise<{ baseUrl: string; port: number; keys: string[]; close: () => Promise<void> }> {
  const keys: string[] = []
  const server = createServer((req, res) => {
    keys.push(String(req.headers.authorization ?? '(none)'))
    req.resume()
    req.on('end', () => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'recorder' } }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return { baseUrl: `http://127.0.0.1:${port}/v1`, port, keys, close: () => new Promise((resolve) => server.close(() => resolve())) }
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<boolean> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) return false
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return true
}

const observed: { keys: string[]; steps: Record<string, unknown> } = { keys: [], steps: {} }

const scenario: ParityScenario = {
  name: 'f2-password-key-takeover-save',
  description: 'Password file, key cached; background start without the key; take over; save a model change to a provider keyed in the file.',
  fixtures: [{ name: 'agent-1' }, { name: 'agent-2' }],
  quietMs: 500,
  async run(ctx) {
    const recorder = await keyRecorder()
    ctx.env.allowPort(recorder.port)
    try {
      const agent = ctx.agent('agent-1')
      const ws = AdfWorkspace.open(agent.filePath)
      try {
        const config = ws.getAgentConfig()
        config.providers = [...(config.providers ?? []), { id: 'keyed', type: 'openai-compatible', name: 'Keyed', baseUrl: recorder.baseUrl }]
        config.start_in_state = 'idle'
        ws.setAgentConfig(config)
        ws.setIdentity('provider:keyed:apiKey', 'file-key-under-password')
        ;(ws as unknown as { db: { setMeta(k: string, v: string, p: string): void } }).db.setMeta('adf_owner_did', 'did:key:z6MkParityOtherOwner', 'readonly')
        ws.setPassword('pw-1')
      } finally {
        ws.close()
      }

      observed.steps.open1 = await ctx.invoke<Res>(IPC.FILE_OPEN, { filePath: agent.filePath })
      observed.steps.unlock = await ctx.invoke<Res>(IPC.IDENTITY_PASSWORD_UNLOCK, { password: 'pw-1' })
      observed.steps.openOther = await ctx.invoke<Res>(IPC.FILE_OPEN, { filePath: ctx.agent('agent-2').filePath })

      // SIMULATED STEP: the autostart-child start, startAgent(path) with no
      // key (ipc/index.ts onAutostartChild). The gated start handler is used
      // with its key argument dropped.
      // The backend's own module graph (vi.resetModules at boot), not this file's import.
      const manager = (await import(/* @vite-ignore */ srcPath('main/runtime/background-agent-manager.ts'))) as { BackgroundAgentManager: typeof BackgroundAgentManager }
      const original = manager.BackgroundAgentManager.prototype.startAgent
      const spy = vi.spyOn(manager.BackgroundAgentManager.prototype, 'startAgent').mockImplementation(function (this: BackgroundAgentManager, filePath: string) {
        return original.call(this, filePath)
      })
      observed.steps.bgStart = await ctx.invoke<Res>(IPC.BACKGROUND_AGENT_START, { filePath: agent.filePath })
      observed.steps.bgStartCalls = spy.mock.calls.length
      spy.mockRestore()

      observed.steps.takeover = await ctx.invoke<Res>(IPC.FILE_OPEN, { filePath: agent.filePath })
      const current = await ctx.invoke<AgentConfig>(IPC.DOC_GET_AGENT_CONFIG)
      observed.steps.save = await ctx.invoke<Res>(IPC.DOC_SET_AGENT_CONFIG, { ...current, model: { ...current.model, provider: 'keyed', model_id: 'keyed-model' } })
      observed.steps.chat = await ctx.invoke<Res>(IPC.AGENT_INVOKE, { userMessage: 'Which key?', filePath: agent.filePath })
      observed.steps.reachedRecorder = await waitFor(() => recorder.keys.length > 0)
      observed.steps.mockLlmModels = ctx.llm.requests.filter((r) => !r.isPreflight).map((r) => r.model)
      observed.keys = [...recorder.keys]
      await ctx.invoke(IPC.AGENT_STOP, { filePath: agent.filePath }).catch(() => {})
    } finally {
      await recorder.close()
    }
  },
}

describe('F2: the key a taken-over background agent saves with', () => {
  it(scenario.name, async () => {
    await runScenario(scenario, embeddedBackend, { tolerant: true })
    expect(observed.steps).toMatchObject({
      unlock: { success: true, converted: false }, bgStart: { success: true }, bgStartCalls: 1,
      takeover: { success: true, agentWasRunning: true }, save: { success: true }, reachedRecorder: true,
    })
    expect(observed.keys.length).toBeGreaterThan(0)
    expect(new Set(observed.keys)).toEqual(new Set(['Bearer file-key-under-password']))
  }, 120_000)
})
