/**
 * The Claude subscription provider runs each request in a Claude Code session
 * pooled per process and keyed by its session config, model included
 * (claude-subscription/provider.ts sessionConfig/hashConfig). An agent's own
 * sys_update_config of model.model_id (provider id unchanged), made by a tool
 * call inside a running session, applies at the next model request as an
 * owner save does: the tool follow-up runs in a session started on the new
 * model from ADF's history, not in the session started on the old one. The
 * SDK is mocked: each query records the model it was started with, the
 * history it was seeded with, and whether it was closed. The session of an
 * idle agent stays for its next message, until the agent is unloaded or the
 * owner signs out of or into the subscription.
 */

import { AgentNetworks } from '../../../src/main/services/agent-network'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type QueryOptions = {
  model: string
  resume?: string
  sessionStore: { load: () => Promise<Array<{ message?: { content?: unknown } }> | null> }
  mcpServers: Record<string, { instance: { server: { _requestHandlers: Map<string, (req: unknown, extra: unknown) => Promise<unknown>> } } }>
}
/** `during` runs while the request that answers with this step is in flight. */
type Step = ({ tool: string; input: Record<string, unknown> } | { text: string }) & { during?: () => void }

interface MockSession { model: string; seed: Array<{ message?: { content?: unknown } }>; closed: boolean }

const sdk = vi.hoisted(() => ({
  /** Each Claude Code session (query): its model, the history it was seeded with, whether it was closed. */
  sessions: [] as MockSession[],
  /** For every response: the model of the session that sent it. */
  served: [] as string[],
  steps: [] as Step[],
}))

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: ({ prompt, options }: { prompt: AsyncIterable<unknown>; options: QueryOptions }) => {
    const session: MockSession = { model: options.model, seed: [], closed: false }
    sdk.sessions.push(session)
    const ev = (event: unknown) => ({ type: 'stream_event', parent_tool_use_id: null, event })
    const gen = (async function* () {
      if (options.resume) session.seed = (await options.sessionStore.load()) ?? []
      const inputs = prompt[Symbol.asyncIterator]()
      while (!(await inputs.next()).done) {
        // One prompt runs until a reply that is not a tool call, as in Claude Code.
        for (;;) {
          const step = sdk.steps.shift()
          if (!step) return
          step.during?.()
          sdk.served.push(options.model)
          const id = `msg-${Math.random().toString(36).slice(2)}`
          if ('tool' in step) {
            const toolUseId = `toolu_${Math.random().toString(36).slice(2)}`
            yield ev({ type: 'message_start', message: { id, usage: { input_tokens: 1 } } })
            yield ev({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: toolUseId, name: `mcp__adf__${step.tool}` } })
            yield ev({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(step.input) } })
            yield ev({ type: 'content_block_stop', index: 0 })
            yield ev({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } })
            yield ev({ type: 'message_stop' })
            // Claude Code calls the tool through the session's MCP server and waits for ADF's result.
            const call = options.mcpServers.adf.instance.server._requestHandlers.get('tools/call')!
            await call(
              { method: 'tools/call', params: { name: step.tool, arguments: step.input, _meta: { 'claudecode/toolUseId': toolUseId } } },
              { signal: new AbortController().signal, requestId: 1, sendNotification: async () => {}, sendRequest: async () => ({}) },
            )
            // A closed session's parked call is answered "Cancelled."; it sends nothing more.
            if (session.closed) return
            continue
          }
          yield ev({ type: 'message_start', message: { id, usage: { input_tokens: 1 } } })
          yield ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
          yield ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: step.text } })
          yield ev({ type: 'content_block_stop', index: 0 })
          yield ev({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } })
          yield ev({ type: 'message_stop' })
          yield { type: 'result', subtype: 'success', is_error: false, result: '' }
          break
        }
      }
    })()
    return Object.assign(gen, { close: () => { session.closed = true; void gen.return(undefined) } })
  },
}))

vi.mock('../../../src/main/providers/claude-subscription/claude-code', () => ({
  requireClaudeCode: async () => ({ path: '/fake/claude', version: '2.1.312' }),
  claudeCodeEnv: (extra?: Record<string, string>) => ({ ...extra }),
}))

vi.mock('../../../src/main/providers/claude-subscription/auth-manager', () => ({
  getClaudeAuthManager: () => ({
    getAuthStatus: async () => ({ authenticated: true, installed: true }),
    startAuthFlowDetached: async () => ({ completion: Promise.resolve() }),
    logout: async () => {},
  }),
}))

const { ClaudeSubscriptionProvider, closeAllClaudeSessions } = await import('../../../src/main/providers/claude-subscription/provider')
const { AdfWorkspace } = await import('../../../src/main/adf/adf-workspace')
const { AgentRuntimeBuilder } = await import('../../../src/main/runtime/agent-runtime-builder')
const { CodeSandboxService } = await import('../../../src/main/runtime/code-sandbox')
const { createHeadlessAgent, MockLLMProvider } = await import('../../../src/main/runtime/headless')
const { createDispatch, createEvent } = await import('../../../src/shared/types/adf-event.types')
const { createDaemonHttpApi } = await import('../../../src/main/daemon/http-api')
const { RuntimeService } = await import('../../../src/main/runtime/runtime-service')
const { SysUpdateConfigTool } = await import('../../../src/main/tools/built-in')

const PROVIDER_ID = 'claude-subscription'

function claude(modelId: string) {
  return new ClaudeSubscriptionProvider({ providerId: PROVIDER_ID, displayName: 'Claude', modelId })
}

function chat(message: string) {
  return createDispatch(createEvent({
    type: 'chat',
    source: 'model-change-claude-test',
    data: { message: { seq: 0, role: 'user', content_json: [{ type: 'text', text: message }], created_at: Date.now() } },
  }), { scope: 'agent' })
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  closeAllClaudeSessions()
  sdk.sessions = []
  sdk.served = []
  sdk.steps = []
})

/** A daemon-built agent on the Claude subscription, model claude-old. */
async function startAgent() {
  const dir = mkdtempSync(join(tmpdir(), 'adf-model-change-claude-'))
  const filePath = join(dir, 'agent.adf')
  createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'model-change', provider: new MockLLMProvider() }).dispose()
  const workspace = AdfWorkspace.open(filePath)
  const config = workspace.getAgentConfig()
  config.model = { ...config.model, provider: PROVIDER_ID, model_id: 'claude-old' }
  config.recovery = { ...(config.recovery ?? {}), auto_retry: false }
  for (const t of config.tools) {
    if (t.name === 'sys_update_config' || t.name === 'sys_get_config') Object.assign(t, { enabled: true, visible: true, restricted: false })
  }
  workspace.setAgentConfig(config)
  const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(),
    codeSandboxService: new CodeSandboxService(),
    sandboxPackagesService: {} as never,
  }).build({
    workspace, filePath, config,
    provider: claude('claude-old'),
    createProvider: (forConfig) => claude(forConfig.model.model_id),
  })
  cleanups.push(async () => {
    try { await agent.disposeAsync() } catch { /* cleanup */ }
    rmSync(dir, { recursive: true, force: true })
  })
  const turn = async (message: string, served: number) => {
    await agent.dispatch(chat(message))
    await waitFor(() => sdk.served.length >= served && !agent.executor.isTurnActive())
  }
  return { agent, workspace, turn }
}

/** The content blocks a session was seeded with. */
const seeded = (session: MockSession) =>
  session.seed.flatMap(e => (Array.isArray(e.message?.content) ? e.message!.content as Array<Record<string, unknown>> : []))

describe('Claude subscription: a model id change inside a running session', () => {
  it("the agent's own change: the tool follow-up runs in a session started on the new model from ADF's history", async () => {
    const { turn } = await startAgent()
    const runs = vi.spyOn(SysUpdateConfigTool.prototype, 'execute')
    sdk.steps = [
      { tool: 'sys_update_config', input: { path: 'model.model_id', value: 'claude-new' } },
      { text: 'switched' },
      { text: 'hello back' },
    ]
    await turn('switch to claude-new', 2)
    await turn('hello', 3)

    // The request that made the change on the old model; the tool follow-up
    // in the same turn, and the next turn, on the new one.
    expect(sdk.served).toEqual(['claude-old', 'claude-new', 'claude-new'])
    // Two sessions: the old one, and one started on the new model for the follow-up.
    expect(sdk.sessions.map(x => x.model)).toEqual(['claude-old', 'claude-new'])
    // Seeded from ADF's history, holding the change's call and its result once each.
    const seed = seeded(sdk.sessions[1])
    const calls = seed.filter(b => b.type === 'tool_use' && b.name === 'mcp__adf__sys_update_config')
    expect(calls).toHaveLength(1)
    expect(seed.filter(b => b.type === 'tool_result' && b.tool_use_id === calls[0].id)).toHaveLength(1)
    // The tool ran once.
    expect(runs).toHaveBeenCalledTimes(1)
  })

  it('an owner save at the same moment gives the same sessions and requests', async () => {
    const { agent, workspace, turn } = await startAgent()
    sdk.steps = [
      {
        tool: 'sys_get_config', input: {},
        during: () => {
          const next = workspace.getAgentConfig()
          next.model = { ...next.model, model_id: 'claude-new' }
          workspace.setAgentConfig(next)
          expect(agent.applyConfigChange(next, { notifyHost: false })).toBeUndefined()
        },
      },
      { text: 'done' },
      { text: 'hello back' },
    ]
    await turn('work', 2)
    await turn('hello', 3)
    expect(sdk.served).toEqual(['claude-old', 'claude-new', 'claude-new'])
    expect(sdk.sessions.map(x => x.model)).toEqual(['claude-old', 'claude-new'])
    expect(seeded(sdk.sessions[1]).filter(b => b.type === 'tool_use' && b.name === 'mcp__adf__sys_get_config')).toHaveLength(1)
  })
})

describe('Claude subscription: the session an idle agent keeps', () => {
  it('ends when the agent is unloaded', async () => {
    const { agent, turn } = await startAgent()
    sdk.steps = [{ text: 'hello' }]
    await turn('hi', 1)
    expect(sdk.sessions).toMatchObject([{ closed: false }])
    await agent.disposeAsync()
    expect(sdk.sessions).toMatchObject([{ closed: true }])
  })

  it('ends when the agent changes to another provider, not to another model of this one', async () => {
    const { agent, turn } = await startAgent()
    sdk.steps = [{ text: 'hello' }]
    await turn('hi', 1)
    agent.executor.updateProvider(claude('claude-new'))
    expect(sdk.sessions).toMatchObject([{ closed: false }])
    agent.executor.updateProvider(new MockLLMProvider())
    expect(sdk.sessions).toMatchObject([{ closed: true }])
  })

  it.each(['logout', 'start'])('ends at /auth/claude/%s; the next message starts one on the new account', async (route) => {
    const { turn } = await startAgent()
    const server = createDaemonHttpApi(new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false }))
    cleanups.push(async () => { await server.close() })
    sdk.steps = [{ text: 'hello' }, { text: 'hello again' }]
    await turn('hi', 1)
    expect((await server.inject({ method: 'POST', url: `/auth/claude/${route}` })).statusCode).toBe(200)
    await waitFor(() => sdk.sessions[0].closed)
    await turn('hi again', 2)
    expect(sdk.sessions).toMatchObject([{ closed: true }, { closed: false }])
  })
})
