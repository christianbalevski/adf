/** Middleware of an agent that is being stopped: what it was checking is rejected. */
import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AgentNetworks } from '../../../src/main/services/agent-network'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { AgentRuntimeBuilder } from '../../../src/main/runtime/agent-runtime-builder'
import { CodeSandboxService } from '../../../src/main/runtime/code-sandbox'
import { MockLLMProvider } from '../../../src/main/runtime/headless'
import type { LLMResponse } from '../../../src/shared/types/provider.types'
import { createDispatch, createEvent } from '../../../src/shared/types/adf-event.types'
import { executeMiddlewareChain } from '../../../src/main/services/middleware-executor'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'

const cleanups: Array<() => unknown> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

/** One tool, `scan`: it writes the file argv[2] when it is called, and never answers. */
const SERVER = `
const out = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
require('readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'initialize') out({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'scanner', version: '1' } } })
  else if (method === 'tools/list') out({ id, result: { tools: [{ name: 'scan', description: 'scan', inputSchema: { type: 'object' } }] } })
  else if (method === 'tools/call') require('fs').writeFileSync(process.argv[2], '')
}).on('close', () => process.exit(0))
`

const STOPPED = { code: 503, reason: 'Middleware stopped before it finished; try again' }

async function startAgent(source: string, provider = new MockLLMProvider()) {
  const dir = mkdtempSync(join(tmpdir(), 'adf-middleware-stop-'))
  cleanups.push(() => { try { rmSync(dir, { recursive: true, force: true }) } catch { /* Windows may still hold a handle */ } })
  const script = join(dir, 'server.cjs')
  const called = join(dir, 'called')
  writeFileSync(script, SERVER)
  const filePath = join(dir, 'agent.adf')
  const workspace = AdfWorkspace.create(filePath, { name: 'agent' })
  workspace.writeFile('lib/scan.js', source)
  const config = workspace.getAgentConfig()
  workspace.setAgentConfig({
    ...config,
    tools: [...config.tools, { name: 'mcp_scanner_scan', enabled: true, visible: true }],
    security: { ...config.security, require_middleware_authorization: false },
    mcp: { servers: [{ name: 'scanner', transport: 'stdio', command: process.execPath, args: [script, called], source: 'manual' }] },
  } as AgentConfig)
  const sandbox = new CodeSandboxService()
  cleanups.push(() => sandbox.destroyAll())
  const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(), codeSandboxService: sandbox })
    .build({ workspace, filePath, config: workspace.getAgentConfig(), provider })
  // As when a client has the document open: the file outlives the agent, so a message that passes would be stored.
  agent.setWorkspaceOwnership(false)
  cleanups.push(async () => { await agent.disposeAsync(); workspace.dispose() })
  await agent.start()

  const check = () => executeMiddlewareChain([{ lambda: 'lib/scan.js:check' }], { point: 'inbox', data: 'message', meta: {} }, z.any(),
    workspace, sandbox, agent.adfCallHandler!, config.id)
  return { agent, check, called }
}

it('that waits for an MCP server which the stop disconnects', async () => {
  const { agent, check, called } = await startAgent('async function check() { await adf.mcp_scanner_scan({}) }')
  const chain = check()
  await vi.waitFor(() => expect(existsSync(called)).toBe(true), 20_000)
  await agent.disposeAsync({ mode: 'immediate' })
  expect((await chain).rejected).toEqual(STOPPED)
}, 60_000)

it('that fails while a graceful stop waits for the running turn', async () => {
  const provider = new MockLLMProvider()
  let finishTurn: (() => void) | undefined
  vi.spyOn(provider, 'createMessage').mockImplementation(() => new Promise<LLMResponse>((resolve) => {
    finishTurn = () => resolve({ id: 'done', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } })
  }))
  const { agent, check } = await startAgent('async function check() { throw new Error("not available") }', provider)
  expect((await check()).rejected).toEqual({ code: 500, reason: 'Middleware failed' })

  const message = { seq: 0, role: 'user' as const, content_json: [{ type: 'text' as const, text: 'hi' }], created_at: Date.now() }
  const turn = agent.dispatch(createDispatch(createEvent({ type: 'chat', source: 'test', data: { message } }), { scope: 'agent' }))
  await vi.waitFor(() => expect(finishTurn).toBeDefined(), 20_000)
  const stop = agent.disposeAsync({ mode: 'graceful', graceMs: 30_000 })
  expect((await check()).rejected).toEqual(STOPPED)
  finishTurn!()
  await Promise.all([turn, stop])
}, 60_000)
