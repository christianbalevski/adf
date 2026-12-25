import { AgentNetworks } from '../src/main/services/agent-network'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { AdfWorkspace } from '../src/main/adf/adf-workspace'
import { AgentRuntimeBuilder } from '../src/main/runtime/agent-runtime-builder'
import { CodeSandboxService } from '../src/main/runtime/code-sandbox'
import { createHeadlessAgent, MockLLMProvider } from '../src/main/runtime/headless'
import type { PodmanService } from '../src/main/services/podman.service'
import { createDispatch, createEvent } from '../src/shared/types/adf-event.types'
import type { CreateMessageOptions, LLMProvider } from '../src/main/providers/provider.interface'
import type { LLMResponse } from '../src/shared/types/provider.types'
import { clearAllUmbilicalBuses, ensureUmbilicalBus } from '../src/main/runtime/umbilical-bus'

class ConfigHotReloadProvider implements LLMProvider {
  readonly name = 'config-hot-reload'
  readonly modelId = 'config-hot-reload-v1'
  readonly toolNamesByCall: string[][] = []

  async createMessage(opts: CreateMessageOptions): Promise<LLMResponse> {
    this.toolNamesByCall.push((opts.tools ?? []).map(t => t.name).sort())

    if (this.toolNamesByCall.length === 1) {
      return {
        id: 'enable-tool',
        content: [{
          type: 'tool_use',
          id: 'enable-fs-write',
          name: 'sys_update_config',
          input: { path: 'tools.fs_write', value: { name: 'fs_write', enabled: true, visible: true } },
        }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 10, output_tokens: 10 },
      }
    }

    return {
      id: 'done',
      content: [{ type: 'text', text: 'done' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 10 },
    }
  }

  async validateConfig(): Promise<{ valid: boolean; error?: string }> {
    return { valid: true }
  }
}

describe('AgentRuntimeBuilder', () => {
  it('reloads enabled tools on the next LLM step after sys_update_config', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-runtime-builder-hot-reload-'))
    const filePath = join(dir, 'hot-reload-agent.adf')
    const created = createHeadlessAgent({ networks: new AgentNetworks(),
      filePath,
      name: 'hot-reload-agent',
      provider: new MockLLMProvider(),
      createOptions: {
        tools: [
          { name: 'sys_update_config', enabled: true, visible: true, restricted: false },
          { name: 'fs_write', enabled: false, visible: false },
        ],
      },
    })
    created.dispose()

    const workspace = AdfWorkspace.open(filePath)
    const provider = new ConfigHotReloadProvider()
    const llmEvents: Array<Record<string, unknown>> = []
    ensureUmbilicalBus(workspace.getAgentConfig().id).subscribe(event => {
      if (event.event_type === 'llm.completed') llmEvents.push(event.payload)
    })
    const builder = new AgentRuntimeBuilder({ networks: new AgentNetworks() })
    const agent = await builder.build({
      workspace,
      filePath,
      config: workspace.getAgentConfig(),
      provider,
    })

    try {
      await agent.dispatch(createDispatch(
        createEvent({
          type: 'chat',
          source: 'test',
          data: {
            message: {
              seq: 0,
              role: 'user',
              content_json: [{ type: 'text', text: 'enable fs_write' }],
              created_at: Date.now(),
            },
          },
        }),
        { scope: 'agent' },
      ))

      expect(provider.toolNamesByCall).toHaveLength(2)
      expect(provider.toolNamesByCall[0]).not.toContain('fs_write')
      expect(provider.toolNamesByCall[1]).toContain('fs_write')
      expect(workspace.getAgentConfig().tools.find(t => t.name === 'fs_write')?.enabled).toBe(true)
      expect(llmEvents.map(event => event.call_source)).toEqual(['turn', 'turn'])
      expect(llmEvents[0]).toMatchObject({
        provider: 'config-hot-reload',
        model: 'config-hot-reload-v1',
        input_tokens: 10,
        output_tokens: 10,
      })
    } finally {
      await agent.disposeAsync()
      clearAllUmbilicalBuses()
    }
  })

  it('builds daemon agents with code and compute tools under plain Node', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-runtime-builder-'))
    const filePath = join(dir, 'builder-agent.adf')
    const created = createHeadlessAgent({ networks: new AgentNetworks(),
      filePath,
      name: 'builder-agent',
      provider: new MockLLMProvider(),
      createOptions: {
        tools: [
          { name: 'sys_code', enabled: true, visible: true },
          { name: 'compute_exec', enabled: true, visible: true },
        ],
      },
    })
    created.dispose()

    const workspace = AdfWorkspace.open(filePath)
    const config = workspace.getAgentConfig()
    const builder = new AgentRuntimeBuilder({ networks: new AgentNetworks(),
      codeSandboxService: new CodeSandboxService(),
      podmanService: null,
    })

    const agent = await builder.build({
      workspace,
      filePath,
      config,
      provider: new MockLLMProvider({ tokensPerResponse: 120 }),
      restoreLoop: true,
    })

    try {
      expect(agent.registry.get('sys_code')).toBeTruthy()
      expect(agent.registry.get('compute_exec')).toBeTruthy()
      expect(agent.registry.get('fs_transfer')).toBeTruthy()

      const updatedTools = workspace.getAgentConfig().tools.map(t => t.name)
      expect(updatedTools).toEqual(expect.arrayContaining(['msg_list', 'msg_read', 'msg_update']))
    } finally {
      await agent.disposeAsync()
    }
  })

  it('requires both global and agent approval before exposing host compute', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-runtime-builder-host-gate-'))
    const filePath = join(dir, 'host-gate-agent.adf')
    const created = createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'host-gate-agent', provider: new MockLLMProvider() })
    created.dispose()
    const workspace = AdfWorkspace.open(filePath)
    workspace.setAgentConfig({ ...workspace.getAgentConfig(), compute: { enabled: false, host_access: true } })

    const builder = new AgentRuntimeBuilder({ networks: new AgentNetworks(),
      settings: { get: (key: string) => key === 'compute' ? { hostAccessEnabled: false } : undefined },
    })
    const agent = await builder.build({
      workspace,
      filePath,
      config: workspace.getAgentConfig(),
      provider: new MockLLMProvider(),
    })

    try {
      const tool = agent.registry.get('compute_exec') as unknown as { capabilities: { hasHost: boolean; hostInfo?: string } }
      expect(tool.capabilities.hasHost).toBe(false)
      expect(tool.capabilities.hostInfo).toBeUndefined()
    } finally {
      await agent.disposeAsync()
    }
  })

  it('skips unregistered MCP servers: their tools are not offered, and need approval from then on', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-runtime-builder-mcp-'))
    const filePath = join(dir, 'mcp-agent.adf')
    const created = createHeadlessAgent({ networks: new AgentNetworks(),
      filePath,
      name: 'mcp-agent',
      provider: new MockLLMProvider(),
      createOptions: {
        tools: [{ name: 'mcp_ghost_ping', enabled: true, visible: true }],
        mcp: {
          servers: [{
            name: 'ghost',
            transport: 'stdio',
            command: 'node',
            args: ['ghost.js'],
          }],
        },
      },
    })
    created.dispose()

    const workspace = AdfWorkspace.open(filePath)
    const builder = new AgentRuntimeBuilder({ networks: new AgentNetworks(),
      settings: { get: () => [] },
    })
    // A config write during the start is not overwritten.
    const config = workspace.getAgentConfig()
    workspace.setAgentConfig({ ...config, description: 'written during the start' })

    const agent = await builder.build({
      workspace,
      filePath,
      config,
      provider: new MockLLMProvider({ tokensPerResponse: 120 }),
    })

    try {
      expect(workspace.getAgentConfig().tools.find(t => t.name === 'mcp_ghost_ping')).toMatchObject({ enabled: true, restricted: true })
      expect(workspace.getAgentConfig().description).toBe('written during the start')
      expect(agent.registry.get('mcp_ghost_ping')).toBeUndefined()
    } finally {
      await agent.disposeAsync()
    }
  })

  it('loads and unloads a compute-enabled agent without starting a container', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-runtime-builder-compute-dispose-'))
    const filePath = join(dir, 'compute-agent.adf')
    const created = createHeadlessAgent({ networks: new AgentNetworks(),
      filePath,
      name: 'compute-agent',
      provider: new MockLLMProvider(),
      createOptions: {
        compute: { enabled: true },
      },
    })
    created.dispose()

    const calls: string[] = []
    const podmanService = {
      ensureIsolatedRunning: async () => { calls.push('start') },
      ensureWorkspace: async () => { calls.push('workspace') },
      releaseIsolated: async () => { calls.push('release') },
    } as unknown as PodmanService

    const workspace = AdfWorkspace.open(filePath)
    workspace.setAgentConfig({ ...workspace.getAgentConfig(), compute: { enabled: true } })
    const builder = new AgentRuntimeBuilder({ networks: new AgentNetworks(), podmanService })
    const agent = await builder.build({
      workspace,
      filePath,
      config: workspace.getAgentConfig(),
      provider: new MockLLMProvider({ tokensPerResponse: 120 }),
    })

    expect(calls).toEqual([])
    await agent.disposeAsync()
    expect(calls).toEqual(['release'])
  })

  it('skips unknown channel adapters without failing agent build', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-runtime-builder-adapter-'))
    const filePath = join(dir, 'adapter-agent.adf')
    const created = createHeadlessAgent({ networks: new AgentNetworks(),
      filePath,
      name: 'adapter-agent',
      provider: new MockLLMProvider(),
      createOptions: {
        adapters: {
          unknown_adapter: {
            enabled: true,
            config: {},
          },
        },
      },
    })
    created.dispose()

    const workspace = AdfWorkspace.open(filePath)
    const builder = new AgentRuntimeBuilder({ networks: new AgentNetworks(),
      settings: { get: () => [] },
    })

    const agent = await builder.build({
      workspace,
      filePath,
      config: workspace.getAgentConfig(),
      provider: new MockLLMProvider({ tokensPerResponse: 120 }),
    })

    try {
      expect(agent.executor.getState()).toBe('idle')
    } finally {
      await agent.disposeAsync()
    }
  })

  it('treats built-in channel adapters as registered by default', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-runtime-builder-builtin-adapter-'))
    const filePath = join(dir, 'builtin-adapter-agent.adf')
    const created = createHeadlessAgent({ networks: new AgentNetworks(),
      filePath,
      name: 'builtin-adapter-agent',
      provider: new MockLLMProvider(),
      createOptions: {
        adapters: {
          telegram: {
            enabled: true,
            config: {},
          },
        },
      },
    })
    created.dispose()

    const workspace = AdfWorkspace.open(filePath)
    const builder = new AgentRuntimeBuilder({ networks: new AgentNetworks(),
      settings: { get: () => [] },
    })

    const agent = await builder.build({
      workspace,
      filePath,
      config: workspace.getAgentConfig(),
      provider: new MockLLMProvider({ tokensPerResponse: 120 }),
    })

    try {
      expect(agent.adapterManager?.getStatus('telegram')).toBe('error')
      expect(agent.adapterManager?.getStates().find((s) => s.type === 'telegram')?.error).toContain('Missing TELEGRAM_BOT_TOKEN')
    } finally {
      await agent.disposeAsync()
    }
  })

  it('does not start globally registered adapters unless the agent enables them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-runtime-builder-adapter-opt-in-'))
    const filePath = join(dir, 'adapter-opt-in-agent.adf')
    const created = createHeadlessAgent({ networks: new AgentNetworks(),
      filePath,
      name: 'adapter-opt-in-agent',
      provider: new MockLLMProvider(),
    })
    created.dispose()

    const workspace = AdfWorkspace.open(filePath)
    const builder = new AgentRuntimeBuilder({ networks: new AgentNetworks(),
      settings: {
        get: (key: string) => key === 'adapters'
          ? [{ id: 'telegram', type: 'telegram', env: [{ key: 'TELEGRAM_BOT_TOKEN', value: 'fake-token' }] }]
          : undefined,
      },
    })

    const agent = await builder.build({
      workspace,
      filePath,
      config: workspace.getAgentConfig(),
      provider: new MockLLMProvider({ tokensPerResponse: 120 }),
    })

    try {
      expect(workspace.getAgentConfig().adapters).toEqual({})
      expect(agent.adapterManager?.getStates()).toEqual([])
    } finally {
      await agent.disposeAsync()
    }
  })

  it('wires daemon trigger evaluator so inbox messages wake the agent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-runtime-builder-trigger-'))
    const filePath = join(dir, 'trigger-agent.adf')
    const provider = new MockLLMProvider({ tokensPerResponse: 120 })
    const created = createHeadlessAgent({ networks: new AgentNetworks(),
      filePath,
      name: 'trigger-agent',
      provider,
      createOptions: {
        triggers: {
          on_inbox: {
            enabled: true,
            targets: [{ scope: 'agent' }],
          },
        },
      },
    })
    created.dispose()

    const workspace = AdfWorkspace.open(filePath)
    const builder = new AgentRuntimeBuilder({ networks: new AgentNetworks() })
    const agent = await builder.build({
      workspace,
      filePath,
      config: workspace.getAgentConfig(),
      provider,
      restoreLoop: true,
    })

    try {
      const inboxId = workspace.addToInbox({
        from: 'telegram:123',
        content: 'hello from telegram',
        source: 'telegram',
        received_at: Date.now(),
        status: 'unread',
      })
      agent.triggerEvaluator?.onInbox('telegram:123', 'hello from telegram', {
        source: 'telegram',
        messageId: inboxId,
      })

      await waitFor(() => provider.getCallCount() > 0)
      expect(provider.getCallCount()).toBeGreaterThan(0)
    } finally {
      await agent.disposeAsync()
    }
  })
})

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const startedAt = Date.now()
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('Timed out waiting for predicate')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}
