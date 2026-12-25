// A restricted MCP server restricts each of its tools, also a declared one: in the turn, from code and in the shell.
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AgentNetworks } from '../../../src/main/services/agent-network'
import { createHeadlessAgent, MockLLMProvider } from '../../../src/main/runtime/headless'
import { AdfCallHandler } from '../../../src/main/runtime/adf-call-handler'
import { RuntimeService } from '../../../src/main/runtime/runtime-service'
import { createDaemonHttpApi } from '../../../src/main/daemon/http-api'
import { evaluateToolNames } from '../../../src/main/tools/shell/executor/preflight'
import { buildToolDiscovery } from '../../../src/main/tools/built-in/sys-get-config.tool'
import { createDispatch, createEvent } from '../../../src/shared/types/adf-event.types'
import { approvalText } from '../../../src/shared/utils/approval-text'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'
import type { CreateMessageOptions } from '../../../src/main/providers/provider.interface'
import type { AgentExecutionEvent } from '../../../src/shared/types/ipc.types'

const TOOL = 'mcp_git_hub_push'
const cleanups: Array<() => unknown> = []
afterEach(async () => { for (const stop of cleanups.splice(0).reverse()) await stop() })

/** An agent whose server is restricted and whose tool declares nothing itself. */
function setup(restricted = 'git_hub') {
  const ran: string[] = []
  const offered: string[][] = []
  let calls = 0
  const provider = new MockLLMProvider()
  provider.createMessage = async (opts: CreateMessageOptions) => {
    const schema = opts.tools?.find((t) => t.name === TOOL)?.input_schema as { properties?: object } | undefined
    offered.push(Object.keys(schema?.properties ?? {}))
    const usage = { input_tokens: 1, output_tokens: 1 }
    return ++calls === 1
      ? { id: '1', content: [{ type: 'tool_use', id: 'c1', name: TOOL, input: {} }], stop_reason: 'tool_use', usage }
      : { id: '2', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage }
  }
  const agent = createHeadlessAgent({ networks: new AgentNetworks(), name: 'agent-1', provider })
  cleanups.push(() => agent.dispose())
  agent.registry.register({
    name: TOOL, description: '', inputSchema: z.object({}), category: 'external',
    toProviderFormat: () => ({ name: TOOL, description: '', input_schema: { type: 'object', properties: {} } }),
    execute: async () => { ran.push(TOOL); return { content: 'ok', isError: false } },
  } as never)
  const config = agent.workspace.getAgentConfig()
  config.tools.push({ name: TOOL, enabled: true, visible: true })
  config.mcp = { servers: ['git', 'git_hub'].map((name) => ({ name, transport: 'stdio', restricted: name === restricted })) } as AgentConfig['mcp']
  agent.workspace.setAgentConfig(config)
  agent.executor.updateConfig(config)
  const code = new AdfCallHandler({ networks: new AgentNetworks(), toolRegistry: agent.registry, workspace: agent.workspace, config, provider })
  return { agent, code, config, ran, offered }
}

describe('a tool of a restricted server', () => {
  // `mcp_git_hub_x` can be a tool of either server.
  it.each(['git_hub', 'git'])('asks the owner in the turn, each time (%s)', async (server) => {
    const { agent, ran, offered } = setup(server)
    const asked: unknown[] = []
    agent.executor.on('event', (event: AgentExecutionEvent) => {
      if (event.type !== 'tool_approval_request') return
      const payload = event.payload as { requestId: string }
      asked.push(event.payload)
      expect(ran).toEqual([])
      queueMicrotask(() => agent.executor.resolveApproval(payload.requestId, true))
    })
    await agent.executor.executeTurn(createDispatch(
      createEvent({ type: 'chat', source: 'test', data: { message: { seq: 0, role: 'user', content_json: [{ type: 'text', text: 'go' }], created_at: 0 } } }),
      { scope: 'agent' },
    ))
    expect(asked).toEqual([expect.objectContaining({ name: TOOL, canAlwaysApprove: false, alwaysApproveBlockedReason: `The MCP server "${server}" needs approval as a whole` })])
    expect(approvalText(asked[0])).toMatch(new RegExp(`^The MCP server "${server}" needs your approval as a whole, .*named mcp_${server}_… asks, .*Change it on the server: .*MCP Servers.*/tools.*adf mcp <agent> approval ${server} off\\.$`))
    expect(ran).toEqual([TOOL])
    expect(offered[0]).toContain('_async')
  })

  it.each(['git_hub', 'git'])('is refused to code that is not authorized (%s)', async (server) => {
    const { code, ran } = setup(server)
    expect(code.getHilToolNames()).toContain(TOOL)
    expect((await code.handleCall(TOOL, {})).errorCode).toBe('REQUIRES_AUTHORIZED_CODE')
    expect(ran).toEqual([])
  })

  it('needs approval in the shell, and is listed as restricted', () => {
    const { agent, config } = setup()
    expect(evaluateToolNames([TOOL], config).approvalRequired).toEqual([TOOL])
    expect(buildToolDiscovery(config, agent.registry).find((t) => t.name === TOOL)?.restricted).toBe(true)
  })
})

it('the owner can lift every restriction: Studio, the CLI and the TUI save through this route', async () => {
  const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
  const { id } = runtime.createAgent({ name: 'agent-1', provider: new MockLLMProvider() })
  const server = createDaemonHttpApi(runtime)
  cleanups.push(() => server.close())
  const save = async (change: (config: AgentConfig) => void) => {
    const { config } = (await server.inject({ method: 'GET', url: `/agents/${id}/config` })).json() as { config: AgentConfig }
    change(config)
    const saved = await server.inject({ method: 'PUT', url: `/agents/${id}/config`, payload: config })
    expect(saved.statusCode, saved.body).toBe(200)
    return ((await server.inject({ method: 'GET', url: `/agents/${id}/config` })).json() as { config: AgentConfig }).config
  }
  const self = (config: AgentConfig) => config.tools.find((t) => t.name === 'sys_update_config')
  const before = await save((config) => {
    config.tools.push({ name: TOOL, enabled: true, visible: true, restricted: true })
    config.mcp = { servers: [{ name: 'git_hub', transport: 'stdio', command: 'x', restricted: true }] } as AgentConfig['mcp']
  })
  expect(self(before)?.restricted).toBe(true)
  const after = await save((config) => {
    self(config)!.restricted = false
    config.tools = config.tools.filter((t) => t.name !== TOOL)
    config.mcp!.servers[0].restricted = false
  })
  expect(self(after)?.restricted).toBe(false)
  expect(after.tools.some((t) => t.name === TOOL)).toBe(false)
  expect(after.mcp?.servers[0].restricted).toBe(false)
})
