/** Middleware of an agent that is stopped while the middleware waits for a real MCP server. */
import { afterEach, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AgentNetworks } from '../../../src/main/services/agent-network'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { AgentRuntimeBuilder } from '../../../src/main/runtime/agent-runtime-builder'
import { CodeSandboxService } from '../../../src/main/runtime/code-sandbox'
import { MockLLMProvider } from '../../../src/main/runtime/headless'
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

it.each(['immediate', 'graceful'] as const)('rejects what it was checking (%s stop)', async (mode) => {
  const dir = mkdtempSync(join(tmpdir(), 'adf-middleware-stop-'))
  cleanups.push(() => { try { rmSync(dir, { recursive: true, force: true }) } catch { /* Windows may still hold a handle */ } })
  const script = join(dir, 'server.cjs')
  const called = join(dir, 'called')
  writeFileSync(script, SERVER)
  const filePath = join(dir, 'agent.adf')
  const workspace = AdfWorkspace.create(filePath, { name: 'agent' })
  workspace.writeFile('lib/scan.js', 'async function check() { await adf.mcp_scanner_scan({}) }')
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
    .build({ workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider() })
  cleanups.push(() => agent.disposeAsync())
  await agent.start()

  const chain = executeMiddlewareChain([{ lambda: 'lib/scan.js:check' }], { point: 'inbox', data: 'message', meta: {} },
    workspace, sandbox, agent.adfCallHandler!, config.id)
  await vi.waitFor(() => expect(existsSync(called)).toBe(true), 20_000)
  await agent.disposeAsync({ mode })
  expect((await chain).rejected).toEqual({ code: 503, reason: 'Middleware stopped before it finished; try again' })
}, 60_000)
