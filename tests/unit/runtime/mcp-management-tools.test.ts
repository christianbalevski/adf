import { AgentNetworks } from '../../../src/main/services/agent-network'
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Shared services import electron (safeStorage / app paths); a minimal mock is enough.
vi.mock('electron', () => {
  const dir = join(tmpdir(), `adf-mcp-mgmt-test-${process.pid}`)
  return {
    app: {
      getPath: (_name: string) => dir,
      on: () => {},
      getName: () => 'adf-mcp-mgmt-test',
      getVersion: () => '0.0.0-test',
    },
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: (s: string) => Buffer.from(s, 'utf-8'),
      decryptString: (b: Buffer) => b.toString('utf-8'),
    },
    shell: { openExternal: async () => {} },
    ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeAllListeners: () => {} },
    BrowserWindow: class {},
    dialog: {},
  }
})

import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { AgentRuntimeBuilder } from '../../../src/main/runtime/agent-runtime-builder'
import { createHeadlessAgent, MockLLMProvider } from '../../../src/main/runtime/headless'
import type { ToolResult } from '../../../src/shared/types/tool.types'

const MCP_MANAGEMENT_TOOLS = ['mcp_install', 'mcp_restart', 'mcp_uninstall'] as const
/**
 * Sentinel the stub preflight throws after recording its invocation: proves
 * mcp_install routed through the injected runner (instead of failing outright
 * as the old hardcoded headless guard did) without letting the test proceed
 * into a real npx connect.
 */
const PREFLIGHT_STUB_MARKER = 'preflight-stub-invoked'

function seedAdf(dir: string, name: string, createOptions: Record<string, unknown> = {}): string {
  const filePath = join(dir, `${name}.adf`)
  const created = createHeadlessAgent({ networks: new AgentNetworks(),
    filePath,
    name,
    provider: new MockLLMProvider(),
    // hibernate: no startup LLM turn, so the stub provider is never invoked
    createOptions: { start_in_state: 'hibernate', ...createOptions },
  })
  created.dispose()
  return filePath
}

describe('MCP management tool registration (non-foreground runtimes)', () => {
  it('daemon builder registers mcp_install/mcp_restart/mcp_uninstall even with no configured servers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-mcp-mgmt-daemon-'))
    // Declare mcp_install enabled+visible but configure NO servers — the exact
    // shape that previously produced a "Tool not available" error headless.
    const filePath = seedAdf(dir, 'daemon-mcp-agent', {
      tools: [{ name: 'mcp_install', enabled: true, visible: true }],
    })

    const workspace = AdfWorkspace.open(filePath)
    const builder = new AgentRuntimeBuilder({ networks: new AgentNetworks(), settings: { get: () => [] } })
    const agent = await builder.build({
      workspace,
      filePath,
      config: workspace.getAgentConfig(),
      provider: new MockLLMProvider({ tokensPerResponse: 120 }),
    })

    try {
      for (const toolName of MCP_MANAGEMENT_TOOLS) {
        expect(agent.registry.get(toolName), `expected ${toolName} registered`).toBeTruthy()
      }
    } finally {
      await agent.disposeAsync()
    }
  })

  it('daemon builder mcp_install with auth:true runs the injected auth preflight', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-mcp-mgmt-daemon-auth-'))
    const filePath = seedAdf(dir, 'daemon-auth-agent', {
      tools: [{ name: 'mcp_install', enabled: true, visible: true }],
    })

    const preflightCalls: Array<{ serverName: string; authArgs?: string[] }> = []
    const workspace = AdfWorkspace.open(filePath)
    const builder = new AgentRuntimeBuilder({ networks: new AgentNetworks(),
      settings: { get: () => [] },
      mcpAuthPreflight: async (serverCfg, opts) => {
        preflightCalls.push({ serverName: serverCfg.name, authArgs: opts.authArgs })
        throw new Error(PREFLIGHT_STUB_MARKER)
      },
    })
    const agent = await builder.build({
      workspace,
      filePath,
      config: workspace.getAgentConfig(),
      provider: new MockLLMProvider({ tokensPerResponse: 120 }),
    })

    try {
      const tool = agent.registry.get('mcp_install')!
      const result = (await tool.execute(
        { package: '@example/needs-auth', type: 'npm', auth: true, auth_args: ['auth'] },
        workspace,
      )) as ToolResult
      expect(preflightCalls).toEqual([{ serverName: 'needs_auth', authArgs: ['auth'] }])
      // The stub rejects, so the install reports the preflight error plainly.
      expect(result.isError).toBe(true)
      expect(result.content).toContain(PREFLIGHT_STUB_MARKER)
      // The server is still persisted so a later mcp_restart can recover.
      expect(workspace.getAgentConfig().mcp?.servers?.some(s => s.name === 'needs_auth')).toBe(true)
    } finally {
      await agent.disposeAsync()
    }
  })
})
