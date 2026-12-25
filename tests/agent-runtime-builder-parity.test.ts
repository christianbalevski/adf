import { AgentNetworks } from '../src/main/services/agent-network'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AdfWorkspace } from '../src/main/adf/adf-workspace'
import { AgentRuntimeBuilder } from '../src/main/runtime/agent-runtime-builder'
import { CodeSandboxService } from '../src/main/runtime/code-sandbox'
import { createHeadlessAgent, MockLLMProvider } from '../src/main/runtime/headless'
import { AGENT_PROFILES } from '../src/main/runtime/agent-capability-profiles'
import { TapManager } from '../src/main/runtime/tap-manager'
import { McpClientManager, type McpOAuthProviderFactory } from '../src/main/services/mcp-client-manager'
import { UvManager } from '../src/main/services/uv-manager'
import type { PodmanService } from '../src/main/services/podman.service'
import { ChannelAdapterManager } from '../src/main/services/channel-adapter-manager'
import { extractRawX25519PublicKey, generateX25519KeyPair } from '../src/main/crypto/envelope-crypto'
import { AgentKeystoreOAuthStore, DaemonAppOAuthStore, type McpAppOAuthStore } from '../src/main/services/mcp-oauth-store'
import { MCP_OAUTH_AUTHORIZE_APPROVAL, MCP_OAUTH_SIGNIN_APPROVAL } from '../src/main/services/mcp-oauth-connect'
import { currentAgentDerivedKey, subscribeAgentRuntimeSignals } from '../src/main/runtime/agent-runtime-signals'
import { approvalHub } from '../src/main/runtime/approval-hub'
import { mcpConnectorFor } from '../src/main/runtime/mcp-connectors'
import { hashMcpToolInfo } from '../src/main/services/mcp-tool-sync'
import { scratchDirForAgent } from '../src/main/utils/scratch-dir'
import { createDispatch, createEvent } from '../src/shared/types/adf-event.types'
import { accessContent, accessCovers } from '../src/main/services/mcp-access'
import { McpAccessGrants } from '../src/main/services/mcp-access-grants'
import type { runMcpHttpOAuthFlow } from '../src/main/services/mcp-http-oauth'
import type { McpOAuthRecord } from '../src/main/services/mcp-oauth.types'
import type { AgentConfig, McpServerConfig, McpToolInfo } from '../src/shared/types/adf-v02.types'
import type { McpServerRegistration } from '../src/shared/types/ipc.types'

// Design §6 rows owned by AgentRuntimeBuilder: each test is one row. No test
// spawns an MCP server, starts a real adapter or reaches the network: the MCP
// connect, the adapter start and the OAuth flow are replaced by fakes.

const PING_TOOL: McpToolInfo = { name: 'ping', description: 'ping', input_schema: { type: 'object', properties: {} } }

function makeAgentFile(name: string, patch: Partial<AgentConfig> = {}): { filePath: string; workspace: AdfWorkspace } {
  const dir = mkdtempSync(join(tmpdir(), 'adf-builder-parity-'))
  const filePath = join(dir, `${name}.adf`)
  createHeadlessAgent({ networks: new AgentNetworks(), filePath, name, provider: new MockLLMProvider() }).dispose()
  const workspace = AdfWorkspace.open(filePath)
  if (Object.keys(patch).length) workspace.setAgentConfig({ ...workspace.getAgentConfig(), ...patch })
  return { filePath, workspace }
}

/** Settings with these registrations, each allowed by the owner for this agent. */
function allowing(registrations: McpServerRegistration[], { filePath, workspace }: { filePath: string; workspace: AdfWorkspace }) {
  const data: Record<string, unknown> = { mcpServers: registrations }
  const settings = { get: (key: string): unknown => data[key], set: (key: string, value: unknown): void => { data[key] = value } }
  for (const registration of registrations) {
    McpAccessGrants.for(settings).allow({ agentId: workspace.getAgentConfig().id, filePath }, { server: registration.name, content: accessContent([]), covers: accessCovers(registration, false) })
  }
  return settings
}

function chat(text: string) {
  return createDispatch(
    createEvent({ type: 'chat', source: 'test', data: { message: { seq: 0, role: 'user', content_json: [{ type: 'text', text }], created_at: Date.now() } } }),
    { scope: 'agent' },
  )
}

function stdioServer(name: string, extra: Partial<McpServerConfig> = {}): McpServerConfig {
  return { name, transport: 'stdio', command: 'node', args: [`${name}.js`], source: 'custom', ...extra }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const startedAt = Date.now()
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('Timed out waiting for predicate')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('AgentRuntimeBuilder parity: MCP', () => {
  it('does not open a late MCP transport when the agent unloads during uv setup', async () => {
    const connect = vi.spyOn(McpClientManager.prototype, 'connect').mockResolvedValue([PING_TOOL])
    const uvManager = new UvManager()
    let release!: (uv: string) => void
    vi.spyOn(uvManager, 'ensureUv').mockImplementation(() => new Promise((resolve) => { release = resolve }))
    const { filePath, workspace } = makeAgentFile('agent-1')
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(), uvManager }).build({
      workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider(),
    })
    try {
      workspace.setAgentConfig({ ...workspace.getAgentConfig(), mcp: { servers: [stdioServer('srv', { command: 'uvx' })] } })
      const reconnect = mcpConnectorFor(agent.mcpManager)!
      const pending = reconnect('srv')
      await waitFor(() => typeof release === 'function')
      await agent.disposeAsync()
      release('/local/uv')
      expect(await pending).toMatchObject({ toolsDiscovered: 0, error: 'Agent stopped before MCP connection completed' })
      expect(await reconnect('srv')).toMatchObject({ toolsDiscovered: 0 })
      expect(connect).not.toHaveBeenCalled()
    } finally {
      await agent.disposeAsync()
    }
  })

  it('does not provision host uv for a server routed into Podman', async () => {
    const connect = vi.spyOn(McpClientManager.prototype, 'connect').mockResolvedValue([PING_TOOL])
    const uvManager = new UvManager()
    const ensureUv = vi.spyOn(uvManager, 'ensureUv').mockResolvedValue('/local/uv')
    const ensureRunning = vi.fn(async () => {})
    const podmanService = {
      ensureRunning,
      findPodman: async () => '/local/podman',
      ensureWorkspace: vi.fn(async () => {}),
      getBrowserRuntimeEnv: async () => ({}),
    } as unknown as PodmanService
    const { filePath, workspace } = makeAgentFile('agent-1', {
      mcp: { servers: [stdioServer('srv', { command: 'uvx', pypi_package: 'demo' })] },
    })
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(), uvManager, podmanService }).build({
      workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider(),
    })
    try {
      expect(ensureRunning).toHaveBeenCalledOnce()
      expect(ensureUv).not.toHaveBeenCalled()
      expect(podmanService.ensureWorkspace).toHaveBeenCalledExactlyOnceWith('adf-mcp', `/workspace/${workspace.getAgentConfig().id}/home`)
      expect(connect.mock.calls[0][1]?.externalTransport).toBeDefined()
    } finally {
      await agent.disposeAsync()
    }
  })

  it('connects a server added by a config write and disconnects a removed one (Studio reconcile)', async () => {
    const connect = vi.spyOn(McpClientManager.prototype, 'connect').mockResolvedValue([PING_TOOL])
    const disconnect = vi.spyOn(McpClientManager.prototype, 'disconnect').mockResolvedValue()
    const { filePath, workspace } = makeAgentFile('agent-1')
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks() }).build({ workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider() })
    try {
      expect(connect).not.toHaveBeenCalled()

      // A config write as RuntimeService.setAgentConfig makes it.
      const added = { ...workspace.getAgentConfig(), mcp: { servers: [stdioServer('srv')] } }
      workspace.setAgentConfig(added)
      agent.applyConfigChange(added)
      await waitFor(() => connect.mock.calls.length === 1)
      expect(connect.mock.calls[0][0]).toMatchObject({ name: 'srv' })
      await waitFor(() => !!agent.registry.get('mcp_srv_ping'))

      const removed = { ...workspace.getAgentConfig(), mcp: { servers: [] } }
      workspace.setAgentConfig(removed)
      agent.applyConfigChange(removed)
      await waitFor(() => disconnect.mock.calls.some(call => call[0] === 'srv'))
      await waitFor(() => !agent.registry.get('mcp_srv_ping'))
    } finally {
      await agent.disposeAsync()
    }
  })

  it('does not reconnect a server mcp_install already connected when a later write lists it as added', async () => {
    const connect = vi.spyOn(McpClientManager.prototype, 'connect').mockResolvedValue([PING_TOOL])
    vi.spyOn(McpClientManager.prototype, 'getServerState').mockImplementation((name: string) =>
      name === 'srv' ? { name, status: 'connected', restartCount: 0, toolCount: 1, logs: [] } as never : null)
    const { filePath, workspace } = makeAgentFile('agent-1')
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks() }).build({ workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider() })
    try {
      const next = { ...workspace.getAgentConfig(), mcp: { servers: [stdioServer('srv')] } }
      agent.applyConfigChange(next)
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(connect).not.toHaveBeenCalled()
    } finally {
      await agent.disposeAsync()
    }
  })

  it('keeps the MCP manager when setup fails, so mcp_install can still connect', async () => {
    vi.spyOn(McpClientManager.prototype, 'connect').mockResolvedValue(null)
    const { filePath, workspace } = makeAgentFile('agent-1', { mcp: { servers: [stdioServer('srv')] } })
    const settings = {
      get: (key: string) => {
        if (key === 'mcpServers') throw new Error('settings unreadable')
        return undefined
      },
    }
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(), settings }).build({ workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider() })
    try {
      expect(agent.mcpManager).toBeInstanceOf(McpClientManager)
      expect(existsSync(scratchDirForAgent(filePath))).toBe(true)
      const logs = workspace.getLogs?.() ?? []
      expect(JSON.stringify(logs)).toContain('setup_failed')
    } finally {
      await agent.disposeAsync()
    }
  })
})

describe('AgentRuntimeBuilder parity: start window (design §6.1 row 24)', () => {
  it('the MCP startup sync lands on a fresh read: a config write made while servers connect is kept', async () => {
    let release!: (tools: McpToolInfo[]) => void
    vi.spyOn(McpClientManager.prototype, 'connect').mockImplementation(() => new Promise((resolve) => { release = resolve as never }))
    const base = makeAgentFile('agent-1', { mcp: { servers: [stdioServer('srv')] } })
    const { workspace } = base
    const building = new AgentRuntimeBuilder({ networks: new AgentNetworks() }).build({ workspace, filePath: base.filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider() })
    await waitFor(() => typeof release === 'function')
    // A config write during the build (a client's save through the open document).
    workspace.setAgentConfig({ ...workspace.getAgentConfig(), description: 'written during the start' })
    release([PING_TOOL])
    const agent = await building
    try {
      const saved = workspace.getAgentConfig()
      expect(saved.description).toBe('written during the start')
      expect(saved.tools.find((t) => t.name === 'mcp_srv_ping')?.enabled).toBe(true)
    } finally {
      await agent.disposeAsync()
    }
  })
})

describe('AgentRuntimeBuilder parity: a connect after the start', () => {
  it('an owner restart applies the discovered tools to the running agent (characterization)', async () => {
    const connect = vi.spyOn(McpClientManager.prototype, 'connect').mockResolvedValue([PING_TOOL])
    const base = makeAgentFile('agent-1', { mcp: { servers: [stdioServer('srv')] } })
    const { workspace } = base
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks() }).build({ workspace, filePath: base.filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider() })
    try {
      connect.mockResolvedValue([PING_TOOL, { name: 'pong', description: 'pong', input_schema: { type: 'object', properties: {} } }])
      await mcpConnectorFor(agent.mcpManager)!('srv')
      expect(agent.executor.getConfig().tools.some((t) => t.name === 'mcp_srv_pong')).toBe(true)
      expect(workspace.getAgentConfig().tools.some((t) => t.name === 'mcp_srv_pong')).toBe(true)
    } finally {
      await agent.disposeAsync()
    }
  })

  it('a config saved while the restart connects stays on the running agent (review 4300792081)', async () => {
    const connect = vi.spyOn(McpClientManager.prototype, 'connect').mockResolvedValue([PING_TOOL])
    const base = makeAgentFile('agent-1', { mcp: { servers: [stdioServer('srv')] } })
    const { workspace } = base
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks() }).build({ workspace, filePath: base.filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider() })
    try {
      let release!: (tools: McpToolInfo[]) => void
      connect.mockImplementation(() => new Promise((resolve) => { release = resolve as never }))
      const restart = mcpConnectorFor(agent.mcpManager)!('srv')
      await waitFor(() => typeof release === 'function')
      // A client's save during the connect (RuntimeService.setAgentConfig: file, then the agent).
      const saved = { ...workspace.getAgentConfig(), description: 'saved during the restart' }
      workspace.setAgentConfig(saved)
      agent.applyConfigChange(saved)
      release([PING_TOOL, { name: 'pong', description: 'pong', input_schema: { type: 'object', properties: {} } }])
      await restart
      expect(agent.executor.getConfig().description).toBe('saved during the restart')
      expect(agent.executor.getConfig().tools.some((t) => t.name === 'mcp_srv_pong')).toBe(true)
      expect(workspace.getAgentConfig().description).toBe('saved during the restart')
    } finally {
      await agent.disposeAsync()
    }
  })
})

describe('AgentRuntimeBuilder parity: start window, tool toggles (review fix)', () => {
  it('a tool toggle saved while the server connects survives the startup tool sync', async () => {
    let release!: (tools: McpToolInfo[]) => void
    vi.spyOn(McpClientManager.prototype, 'connect').mockImplementation(() => new Promise((resolve) => { release = resolve as never }))
    const base = makeAgentFile('agent-1')
    const declared = { name: 'mcp_srv_ping', enabled: true, visible: true, restricted: false, mcp_tool_hash: hashMcpToolInfo(PING_TOOL) }
    base.workspace.setAgentConfig({
      ...base.workspace.getAgentConfig(),
      tools: [...(base.workspace.getAgentConfig().tools ?? []), declared],
      mcp: { servers: [stdioServer('srv', { available_tools: [PING_TOOL] })] },
    })
    const { workspace } = base
    const building = new AgentRuntimeBuilder({ networks: new AgentNetworks() }).build({ workspace, filePath: base.filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider() })
    await waitFor(() => typeof release === 'function')
    // The owner turns the tool off while the server is still connecting.
    const now = workspace.getAgentConfig()
    workspace.setAgentConfig({ ...now, tools: now.tools.map((t) => (t.name === 'mcp_srv_ping' ? { ...t, enabled: false } : t)) })
    release([PING_TOOL, { name: 'pong', description: 'pong', input_schema: { type: 'object', properties: {} } }])
    const agent = await building
    try {
      const saved = workspace.getAgentConfig()
      expect(saved.tools.find((t) => t.name === 'mcp_srv_ping')?.enabled).toBe(false)
      expect(saved.tools.some((t) => t.name === 'mcp_srv_pong')).toBe(true)
    } finally {
      await agent.disposeAsync()
    }
  })
})

describe('AgentRuntimeBuilder subsystem startup', () => {
  it('accepts input before boot connections settle and gives the first request the discovered tools', async () => {
    let releaseMcp!: (tools: McpToolInfo[]) => void
    let releaseAdapter!: (ok: boolean) => void
    vi.spyOn(McpClientManager.prototype, 'connect').mockImplementation(function (this: McpClientManager, server) {
      return new Promise<McpToolInfo[]>(resolve => {
        releaseMcp = tools => {
          this.emit('tools-discovered', server.name, tools)
          resolve(tools)
        }
      })
    })
    vi.spyOn(ChannelAdapterManager.prototype, 'startAdapter').mockReturnValue(new Promise(resolve => { releaseAdapter = resolve }))
    const { filePath, workspace } = makeAgentFile('early-input', {
      mcp: { servers: [stdioServer('srv')] },
      adapters: { telegram: { enabled: true, config: {} } },
    })
    const provider = new MockLLMProvider()
    const calls = vi.spyOn(provider, 'createMessage')
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks() }).build({
      workspace, filePath, config: workspace.getAgentConfig(), provider, autostart: true,
    })
    try {
      const turn = agent.dispatch(chat('boot message'))
      await waitFor(() => JSON.stringify(workspace.getLoopMessages()).includes('boot message'))
      const edited = { ...workspace.getAgentConfig(), description: 'saved after boot' }
      workspace.setAgentConfig(edited)
      agent.applyConfigChange(edited)
      const save = vi.spyOn(workspace, 'setAgentConfig')
      releaseMcp([PING_TOOL])
      await waitFor(() => !!agent.registry.get('mcp_srv_ping'))
      expect(save).toHaveBeenCalledOnce()
      expect(agent.executor.getConfig().description).toBe(edited.description)
      expect(calls).not.toHaveBeenCalled()
      releaseAdapter(true)
      await turn
      expect(calls.mock.calls[0][0].tools?.some(t => t.name === 'mcp_srv_ping')).toBe(true)
    } finally {
      releaseAdapter(true)
      await agent.disposeAsync()
    }
  })

  it('refreshes a first-turn tool snapshot after recovery even when stored schemas match', async () => {
    vi.spyOn(McpClientManager.prototype, 'connect').mockResolvedValue(null)
    const { filePath, workspace } = makeAgentFile('boot-retry', {
      mcp: { servers: [stdioServer('srv', { available_tools: [PING_TOOL] })] },
    })
    const config = workspace.getAgentConfig()
    config.tools.push({ name: 'mcp_srv_ping', enabled: true, visible: true, restricted: true, mcp_tool_hash: hashMcpToolInfo(PING_TOOL) })
    workspace.setAgentConfig(config)
    const provider = new MockLLMProvider()
    const calls = vi.spyOn(provider, 'createMessage')
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks() }).build({ workspace, filePath, config, provider, autostart: true })
    try {
      await agent.dispatch(chat('first'))
      expect(calls.mock.calls[0][0].tools?.some(t => t.name === 'mcp_srv_ping')).toBe(false)
      const save = vi.spyOn(workspace, 'setAgentConfig')
      agent.mcpManager!.emit('tools-discovered', 'srv', [PING_TOOL])
      expect(save).not.toHaveBeenCalled()
      await agent.dispatch(chat('second'))
      expect(calls.mock.calls.at(-1)![0].tools?.some(t => t.name === 'mcp_srv_ping')).toBe(true)
    } finally {
      await agent.disposeAsync()
    }
  })

  it('cancels queued starts and ignores a removed server completing after a boot-time edit', async () => {
    const releases = new Map<string, (tools: McpToolInfo[]) => void>()
    vi.spyOn(McpClientManager.prototype, 'connect').mockImplementation(server =>
      new Promise<McpToolInfo[]>(resolve => { releases.set(server.name, resolve) }))
    const servers = Array.from({ length: 9 }, (_, i) => stdioServer('s' + i))
    const { filePath, workspace } = makeAgentFile('boot-edit', { mcp: { servers } })
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks() }).build({
      workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider(), autostart: true,
    })
    try {
      await waitFor(() => releases.size === 6)
      const remaining = servers.slice(1, -1)
      const edited = { ...workspace.getAgentConfig(), mcp: { servers: remaining } }
      workspace.setAgentConfig(edited)
      agent.applyConfigChange(edited)
      releases.get('s0')!([PING_TOOL])
      await waitFor(() => releases.has('s6'))
      expect(agent.registry.get('mcp_s0_ping')).toBeUndefined()
      await agent.disposeAsync()
      for (const release of releases.values()) release([PING_TOOL])
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(releases.has('s7')).toBe(false)
      expect(releases.has('s8')).toBe(false)
    } finally {
      await agent.disposeAsync()
    }
  })

  it('stops an accepted turn without waiting for a hung boot connection', async () => {
    let release!: (tools: McpToolInfo[]) => void
    vi.spyOn(McpClientManager.prototype, 'connect').mockReturnValue(new Promise(resolve => { release = resolve }))
    const { filePath, workspace } = makeAgentFile('stop-early', { mcp: { servers: [stdioServer('srv')] } })
    const provider = new MockLLMProvider()
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks() }).build({
      workspace, filePath, config: workspace.getAgentConfig(), provider, autostart: true,
    })
    try {
      const turn = agent.dispatch(chat('early'))
      await waitFor(() => workspace.getLoopMessages().length > 0)
      agent.executor.endTurnAndSetState('idle')
      await turn
      expect(provider.getCallCount()).toBe(0)
    } finally {
      release([])
      await agent.disposeAsync()
    }
  })

  it('starts adapter I/O while MCP is still connecting and waits for both before assembly', async () => {
    let releaseMcp!: (tools: McpToolInfo[]) => void
    let releaseAdapter!: (started: boolean) => void
    const mcpReady = new Promise<McpToolInfo[]>((resolve) => { releaseMcp = resolve })
    const adapterReady = new Promise<boolean>((resolve) => { releaseAdapter = resolve })
    const connect = vi.spyOn(McpClientManager.prototype, 'connect').mockReturnValue(mcpReady)
    const startAdapter = vi.spyOn(ChannelAdapterManager.prototype, 'startAdapter').mockReturnValue(adapterReady)
    const { filePath, workspace } = makeAgentFile('parallel-start', {
      mcp: { servers: [stdioServer('srv')] },
      adapters: { telegram: { enabled: true, config: {} } },
    })
    let assembled = false
    const build = new AgentRuntimeBuilder({ networks: new AgentNetworks() }).build({
      workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider(),
    }).then((agent) => { assembled = true; return agent })

    try {
      await waitFor(() => connect.mock.calls.length === 1 && startAdapter.mock.calls.length === 1)
      releaseAdapter(true)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(assembled).toBe(false)
      releaseMcp([PING_TOOL])
      const agent = await build
      expect(agent.registry.get('mcp_srv_ping')).toBeDefined()
      expect(agent.adapterManager).not.toBeNull()
    } finally {
      releaseAdapter(true)
      releaseMcp([PING_TOOL])
      const agent = await build.catch(() => null)
      await agent?.disposeAsync()
    }
  })

  it('cleans up MCP startup when adapter setup rejects', async () => {
    const connect = vi.spyOn(McpClientManager.prototype, 'connect').mockResolvedValue([PING_TOOL])
    const disconnect = vi.spyOn(McpClientManager.prototype, 'disconnectAll')
    const failure = new Error('adapter registrations unavailable')
    const { filePath, workspace } = makeAgentFile('partial-start', {
      mcp: { servers: [stdioServer('srv')] },
    })
    const dispose = vi.spyOn(workspace, 'dispose')
    const builder = new AgentRuntimeBuilder({ networks: new AgentNetworks(),
      settings: {
        get: (key: string) => {
          if (key === 'adapters') throw failure
          return undefined
        },
      },
    })
    await expect(builder.build({
      workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider(),
    })).rejects.toBe(failure)
    expect(connect).toHaveBeenCalledOnce()
    expect(disconnect).toHaveBeenCalledOnce()
    expect(dispose).toHaveBeenCalledOnce()
    expect(existsSync(scratchDirForAgent(filePath))).toBe(false)
  })
})

describe('AgentRuntimeBuilder parity: derived key', () => {
  it('hands an unlock to MCP, adapters and the mesh, and restarts what needed the key', async () => {
    const mcpEnvs: Array<Record<string, string> | undefined> = []
    vi.spyOn(McpClientManager.prototype, 'connect').mockImplementation(async (cfg: McpServerConfig) => {
      mcpEnvs.push(cfg.env)
      return [PING_TOOL]
    })
    const adapterKeys: Array<Buffer | null | undefined> = []
    vi.spyOn(ChannelAdapterManager.prototype, 'startAdapter').mockImplementation(async (_type, _fn, _cfg, _ws, key) => {
      adapterKeys.push(key)
      return true
    })
    vi.spyOn(ChannelAdapterManager.prototype, 'stopAdapter').mockResolvedValue()

    const { filePath, workspace } = makeAgentFile('agent-1', {
      mcp: { servers: [stdioServer('srv', { env_keys: ['API_KEY'] })] },
      adapters: { telegram: { enabled: true, config: {} } } as AgentConfig['adapters'],
    })
    workspace.setIdentity('mcp:srv:API_KEY', 'mcp-secret')
    workspace.setIdentity('adapter:telegram:TELEGRAM_BOT_TOKEN', 'bot-secret')
    workspace.setIdentity('app:token', 'code-secret', true)
    const key = workspace.setPassword('pw')
    expect(workspace.getIdentityDecrypted('mcp:srv:API_KEY', null)).toBeNull()

    const sandbox = new CodeSandboxService()
    const builder = new AgentRuntimeBuilder({ networks: new AgentNetworks(), settings: { get: () => undefined }, codeSandboxService: sandbox })
    const agent = await builder.build({ workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider() })
    const meshKeys: Array<Buffer | null> = []
    const unsubscribe = subscribeAgentRuntimeSignals(workspace, { onDerivedKeyChanged: k => meshKeys.push(k) })
    try {
      expect(mcpEnvs).toHaveLength(1)
      expect(mcpEnvs[0]?.API_KEY).toBeUndefined()
      expect(adapterKeys).toEqual([null])
      const resolveIdentity = (agent.adfCallHandler as unknown as { resolveIdentity: (p: string) => string | null }).resolveIdentity
      expect(resolveIdentity('app:token')).toBeNull()

      const result = await builder.applyDerivedKey(agent, key)

      expect(result).toEqual({ applied: true, adaptersRestarted: ['telegram'], mcpReconnected: ['srv'] })
      expect(mcpEnvs[1]?.API_KEY).toBe('mcp-secret')
      expect(adapterKeys[1]).toBe(key)
      expect(meshKeys).toEqual([key])
      expect(currentAgentDerivedKey(workspace)).toBe(key)
      // AdfCallHandler identity reads (code get_identity) go through the same key.
      expect(resolveIdentity('app:token')).toBe('code-secret')

      // A second unlock with the same key opens nothing new: nothing restarts.
      const again = await builder.applyDerivedKey(agent, key)
      expect(again).toEqual({ applied: true, adaptersRestarted: [], mcpReconnected: [] })

      const locked = await builder.applyDerivedKey(agent, null)
      expect(locked.applied).toBe(true)
      expect(meshKeys).toEqual([key, key, null])
      expect(currentAgentDerivedKey(workspace)).toBeNull()
    } finally {
      unsubscribe()
      await agent.disposeAsync()
      sandbox.destroyAll()
    }
  })

  it('a key drop restarts only the running adapters that have stored credentials (W1-A follow-up)', async () => {
    vi.spyOn(ChannelAdapterManager.prototype, 'startAdapter').mockResolvedValue(true)
    const stop = vi.spyOn(ChannelAdapterManager.prototype, 'stopAdapter').mockResolvedValue()
    // telegram reads its token through the key; email has no stored credential.
    vi.spyOn(ChannelAdapterManager.prototype, 'getStates').mockReturnValue([
      { type: 'telegram', status: 'connected', restartCount: 0, logs: [] },
      { type: 'email', status: 'connected', restartCount: 0, logs: [] },
    ] as never)
    const { filePath, workspace } = makeAgentFile('agent-1', {
      adapters: { telegram: { enabled: true, config: {} } } as AgentConfig['adapters'],
    })
    workspace.setIdentity('adapter:telegram:TELEGRAM_BOT_TOKEN', 'bot-secret')
    const key = workspace.setPassword('pw')
    const sandbox = new CodeSandboxService()
    const builder = new AgentRuntimeBuilder({ networks: new AgentNetworks(), settings: { get: () => undefined }, codeSandboxService: sandbox })
    const agent = await builder.build({ workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider() })
    try {
      await builder.applyDerivedKey(agent, key)
      stop.mockClear()
      const dropped = await builder.applyDerivedKey(agent, null)
      expect(dropped).toEqual({ applied: true, adaptersRestarted: ['telegram'], mcpReconnected: [] })
      expect(stop.mock.calls.map((call) => call[0])).toEqual(['telegram'])
    } finally {
      await agent.disposeAsync()
      sandbox.destroyAll()
    }
  })

  it('reports applied:false for an agent it did not build', async () => {
    const result = await new AgentRuntimeBuilder({ networks: new AgentNetworks() }).applyDerivedKey({}, Buffer.alloc(32))
    expect(result).toEqual({ applied: false, adaptersRestarted: [], mcpReconnected: [] })
  })
})

describe('AgentRuntimeBuilder parity: umbilical taps', () => {
  it('the daemon profile enables taps and the built agent exposes its TapManager', async () => {
    expect(AGENT_PROFILES.daemon.umbilicalTaps).toBe(true)
    const { filePath, workspace } = makeAgentFile('agent-1', {
      umbilical_taps: [{
        name: 'tap-1',
        lambda: 'lib/tap.ts:onEvent',
        filter: { event_types: ['agent.loaded'], allow_wildcard: false },
        exclude_own_origin: false,
        max_rate_per_sec: 10,
      }],
    })
    workspace.writeFile('lib/tap.ts', 'export async function onEvent() { return null }')
    const sandbox = new CodeSandboxService()
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(), codeSandboxService: sandbox }).build({ workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider() })
    try {
      expect(agent.tapManager).toBeInstanceOf(TapManager)
    } finally {
      await agent.disposeAsync()
      sandbox.destroyAll()
    }
  })
})

describe('AgentRuntimeBuilder parity: interactive MCP OAuth', () => {
  function oauthServer(): McpServerConfig {
    return { name: 'remote', transport: 'http', url: 'https://mcp.example.test/mcp', oauth: true, source: 'http:https://mcp.example.test/mcp' }
  }

  function fakeAgentStore(): Map<string, McpOAuthRecord> {
    const records = new Map<string, McpOAuthRecord>()
    vi.spyOn(AgentKeystoreOAuthStore.prototype, 'get').mockImplementation(async (url: string) => records.get(url))
    vi.spyOn(AgentKeystoreOAuthStore.prototype, 'save').mockImplementation(async (url: string, record: McpOAuthRecord) => { records.set(url, record) })
    return records
  }

  async function setup(flow: typeof runMcpHttpOAuthFlow) {
    const connect = vi.spyOn(McpClientManager.prototype, 'connect').mockResolvedValue(null)
    const { filePath, workspace } = makeAgentFile('agent-1', { mcp: { servers: [oauthServer()] } })
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(), mcpHttpOAuthFlow: flow }).build({ workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider() })
    return { agent, workspace, connect }
  }

  it('never prompts on the initial connect', async () => {
    fakeAgentStore()
    const flow = vi.fn<typeof runMcpHttpOAuthFlow>()
    const { agent, connect } = await setup(flow)
    try {
      expect(connect).toHaveBeenCalledTimes(1)
      expect(agent.executor.getPendingApprovals()).toEqual([])
      expect(flow).not.toHaveBeenCalled()
    } finally {
      await agent.disposeAsync()
    }
  })

  it('passes the client id and scopes of the MCP registration to the sign-in flow', async () => {
    fakeAgentStore()
    vi.spyOn(McpClientManager.prototype, 'connect').mockResolvedValue(null)
    const flow = vi.fn<typeof runMcpHttpOAuthFlow>(async (url, store) => {
      await store.save(url, { tokens: { access_token: 'r', token_type: 'Bearer' }, updatedAt: Date.now() } as McpOAuthRecord)
      return { authorized: true }
    })
    const registration = { id: 'reg-1', name: 'remote', type: 'http', url: 'https://mcp.example.test/mcp', oauth: true, oauthClientId: 'client-123', oauthScopes: ['read', 'write'] }
    const { filePath, workspace } = makeAgentFile('agent-1', { mcp: { servers: [oauthServer()] } })
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(),
      mcpHttpOAuthFlow: flow,
      settings: allowing([registration as McpServerRegistration], { filePath, workspace }),
    }).build({ workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider() })
    try {
      const result = agent.registry.get('mcp_restart')!.execute({ name: 'remote' }, workspace)
      await waitFor(() => agent.executor.getPendingApprovals().length === 1)
      agent.executor.resolveHilTask(agent.executor.getPendingApprovals()[0].requestId, true)
      await result
      expect(flow).toHaveBeenCalledTimes(1)
      expect(flow.mock.calls[0][0]).toBe('https://mcp.example.test/mcp')
      expect(flow.mock.calls[0][3]).toMatchObject({ clientId: 'client-123', scopes: ['read', 'write'] })
    } finally {
      await agent.disposeAsync()
    }
  })

  it('raises the Studio consent request, then a request carrying the authorize URL that settles on the callback', async () => {
    const records = fakeAgentStore()
    let completeCallback!: () => void
    const flow = vi.fn<typeof runMcpHttpOAuthFlow>(async (url, store, io) => {
      await io.openUrl('https://auth.example.test/authorize?client_id=c&state=s')
      await new Promise<void>(resolve => { completeCallback = resolve })
      await store.save(url, { tokens: { access_token: 'a', token_type: 'Bearer' }, updatedAt: Date.now() } as McpOAuthRecord)
      return { authorized: true }
    })
    const { agent, workspace, connect } = await setup(flow)
    try {
      const restart = agent.registry.get('mcp_restart')!
      const result = restart.execute({ name: 'remote' }, workspace)

      await waitFor(() => agent.executor.getPendingApprovals().length === 1)
      const consent = agent.executor.getPendingApprovals()[0]
      expect(consent).toMatchObject({ name: MCP_OAUTH_SIGNIN_APPROVAL, input: { server: 'remote', url: 'https://mcp.example.test/mcp' }, canAlwaysApprove: false })
      agent.executor.resolveHilTask(consent.requestId, true)

      await waitFor(() => agent.executor.getPendingApprovals().some(a => a.name === MCP_OAUTH_AUTHORIZE_APPROVAL))
      const authorize = agent.executor.getPendingApprovals().find(a => a.name === MCP_OAUTH_AUTHORIZE_APPROVAL)!
      expect(authorize.input).toEqual({
        server: 'remote',
        url: 'https://mcp.example.test/mcp',
        authorize_url: 'https://auth.example.test/authorize?client_id=c&state=s',
      })
      expect(authorize.canAlwaysApprove).toBe(false)

      // Approve = "opened": the flow keeps waiting and the URL stays pending.
      agent.executor.resolveHilTask(authorize.requestId, true)
      await waitFor(() => agent.executor.getPendingApprovals().some(a => a.name === MCP_OAUTH_AUTHORIZE_APPROVAL && a.requestId !== authorize.requestId))
      const reopened = agent.executor.getPendingApprovals().find(a => a.name === MCP_OAUTH_AUTHORIZE_APPROVAL)!
      expect(reopened.input).toEqual(authorize.input)
      expect(flow).toHaveBeenCalledTimes(1)

      completeCallback()
      await result
      expect(agent.executor.getPendingApprovals()).toEqual([])
      expect(records.get('https://mcp.example.test/mcp')?.tokens?.access_token).toBe('a')
      // Connected after the sign-in (initial connect + this one).
      expect(connect).toHaveBeenCalledTimes(2)
      // The runtime ends the request as `completed`, never as a human approval.
      expect(workspace.getTask(reopened.requestId)).toMatchObject({ status: 'completed', result: 'Authorization completed' })
      const history = approvalHub.historySnapshot().find(h => h.requestId === reopened.requestId)
      expect(history?.outcome).toBe('completed')
    } finally {
      await agent.disposeAsync()
    }
  })

  it('a repeated redirect replaces the authorize request without cancelling the flow', async () => {
    const records = fakeAgentStore()
    let aborted = false
    const flow = vi.fn<typeof runMcpHttpOAuthFlow>(async (url, store, io, opts) => {
      opts?.signal?.addEventListener('abort', () => { aborted = true })
      await io.openUrl('https://auth.example.test/authorize?state=first')
      await io.openUrl('https://auth.example.test/authorize?state=second')
      await new Promise(resolve => setTimeout(resolve, 20))
      await store.save(url, { tokens: { access_token: 'b', token_type: 'Bearer' }, updatedAt: Date.now() } as McpOAuthRecord)
      return { authorized: true }
    })
    const { agent, workspace } = await setup(flow)
    try {
      const result = agent.registry.get('mcp_restart')!.execute({ name: 'remote' }, workspace)
      await waitFor(() => agent.executor.getPendingApprovals().length === 1)
      agent.executor.resolveHilTask(agent.executor.getPendingApprovals()[0].requestId, true)
      await waitFor(() => agent.executor.getPendingApprovals().some(a => (a.input as { authorize_url?: string }).authorize_url?.endsWith('second')))
      expect(agent.executor.getPendingApprovals()).toHaveLength(1)

      await result
      expect(aborted).toBe(false)
      expect(records.get('https://mcp.example.test/mcp')?.tokens?.access_token).toBe('b')
      expect(agent.executor.getPendingApprovals()).toEqual([])
    } finally {
      await agent.disposeAsync()
    }
  })

  it('a config write to an idle agent never prompts and leaves its state alone', async () => {
    fakeAgentStore()
    const flow = vi.fn<typeof runMcpHttpOAuthFlow>()
    const connect = vi.spyOn(McpClientManager.prototype, 'connect').mockResolvedValue(null)
    const { filePath, workspace } = makeAgentFile('agent-1')
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(), mcpHttpOAuthFlow: flow }).build({ workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider() })
    try {
      const before = agent.executor.getState()
      const next = { ...workspace.getAgentConfig(), mcp: { servers: [oauthServer()] } }
      workspace.setAgentConfig(next)
      agent.applyConfigChange(next)
      await waitFor(() => connect.mock.calls.length === 1)
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(agent.executor.getPendingApprovals()).toEqual([])
      expect(agent.executor.getState()).toBe(before)
      expect(flow).not.toHaveBeenCalled()
    } finally {
      await agent.disposeAsync()
    }
  })

  it('defers the sign-in of a server added to an idle agent to its next turn, visibly', async () => {
    const records = fakeAgentStore()
    let completeCallback!: () => void
    const flow = vi.fn<typeof runMcpHttpOAuthFlow>(async (url, store, io) => {
      await io.openUrl('https://auth.example.test/authorize?state=s')
      await new Promise<void>(resolve => { completeCallback = resolve })
      await store.save(url, { tokens: { access_token: 'd', token_type: 'Bearer' }, updatedAt: Date.now() } as McpOAuthRecord)
      return { authorized: true }
    })
    const connect = vi.spyOn(McpClientManager.prototype, 'connect').mockResolvedValue(null)
    const provider = new MockLLMProvider()
    const { filePath, workspace } = makeAgentFile('agent-1')
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(), mcpHttpOAuthFlow: flow }).build({ workspace, filePath, config: workspace.getAgentConfig(), provider })
    try {
      const next = { ...workspace.getAgentConfig(), mcp: { servers: [oauthServer()] } }
      workspace.setAgentConfig(next)
      agent.applyConfigChange(next)
      await waitFor(() => agent.mcpManager?.getServerState('remote')?.status === 'needs_sign_in')
      expect(agent.mcpManager?.getServerState('remote')?.error).toContain('next turn')
      expect(JSON.stringify(workspace.getLogs())).toContain('oauth_signin_pending')
      expect(flow).not.toHaveBeenCalled()

      // A system-scope timer never raises it and is never held by it.
      await agent.dispatch(createDispatch(
        createEvent({ type: 'timer', source: 'test', data: {} } as never),
        { scope: 'system', lambda: 'lib/none.ts:tick' },
      )).catch(() => { /* no sandbox in this test: the lambda itself fails */ })
      expect(agent.executor.getPendingApprovals()).toEqual([])

      // The next LLM turn raises the sign-in and runs without waiting for it.
      await agent.dispatch(chat('hi'))
      await waitFor(() => provider.getCallCount() > 0 && !agent.executor.isTurnActive())
      await waitFor(() => agent.executor.getPendingApprovals().some(a => a.name === MCP_OAUTH_SIGNIN_APPROVAL))
      expect(agent.mcpManager?.getServerState('remote')?.status).toBe('needs_sign_in')
      // The turn is over; the agent shows it waits on the owner while the request is open.
      expect(agent.executor.getState()).toBe('awaiting_approval')
      agent.executor.resolveHilTask(agent.executor.getPendingApprovals()[0].requestId, true)
      await waitFor(() => agent.executor.getPendingApprovals().some(a => a.name === MCP_OAUTH_AUTHORIZE_APPROVAL))
      completeCallback()
      // Write-time connect + the one after the sign-in.
      await waitFor(() => connect.mock.calls.length === 2)
      expect(records.get('https://mcp.example.test/mcp')?.tokens?.access_token).toBe('d')
      expect(agent.executor.getPendingApprovals()).toEqual([])
      expect(agent.executor.getState()).toBe('idle')
    } finally {
      await agent.disposeAsync()
    }
  })

  it('a second "opened" approve acknowledges without raising the request again', async () => {
    fakeAgentStore()
    let completeCallback!: () => void
    let aborted = false
    const flow = vi.fn<typeof runMcpHttpOAuthFlow>(async (url, store, io, opts) => {
      opts?.signal?.addEventListener('abort', () => { aborted = true })
      await io.openUrl('https://auth.example.test/authorize?state=s')
      await new Promise<void>(resolve => { completeCallback = resolve })
      await store.save(url, { tokens: { access_token: 'e', token_type: 'Bearer' }, updatedAt: Date.now() } as McpOAuthRecord)
      return { authorized: true }
    })
    const { agent, workspace } = await setup(flow)
    try {
      const result = agent.registry.get('mcp_restart')!.execute({ name: 'remote' }, workspace)
      await waitFor(() => agent.executor.getPendingApprovals().length === 1)
      agent.executor.resolveHilTask(agent.executor.getPendingApprovals()[0].requestId, true)
      const authorizeIds = new Set<string>()
      for (let i = 0; i < 2; i++) {
        await waitFor(() => agent.executor.getPendingApprovals().some(a => a.name === MCP_OAUTH_AUTHORIZE_APPROVAL && !authorizeIds.has(a.requestId)))
        const request = agent.executor.getPendingApprovals().find(a => a.name === MCP_OAUTH_AUTHORIZE_APPROVAL)!
        authorizeIds.add(request.requestId)
        agent.executor.resolveHilTask(request.requestId, true)
      }
      await new Promise(resolve => setTimeout(resolve, 30))
      // One re-raise at most: two requests in all, none pending, flow still waiting.
      expect(authorizeIds.size).toBe(2)
      expect(agent.executor.getPendingApprovals()).toEqual([])
      expect(aborted).toBe(false)
      completeCallback()
      await result
      expect(aborted).toBe(false)
    } finally {
      await agent.disposeAsync()
    }
  })

  it('an owner restart during an interactive sign-in does not wait for it', async () => {
    fakeAgentStore()
    const flow = vi.fn<typeof runMcpHttpOAuthFlow>()
    const { agent, workspace, connect } = await setup(flow)
    try {
      const interactive = agent.registry.get('mcp_restart')!.execute({ name: 'remote' }, workspace)
      await waitFor(() => agent.executor.getPendingApprovals().length === 1)

      const ownerRestart = mcpConnectorFor(agent.mcpManager)!('remote')
      const outcome = await Promise.race([ownerRestart, new Promise(resolve => setTimeout(() => resolve('hung'), 1000))])
      expect(outcome).not.toBe('hung')
      expect(agent.executor.getPendingApprovals()).toHaveLength(1)

      agent.executor.resolveHilTask(agent.executor.getPendingApprovals()[0].requestId, false)
      await interactive
      expect(flow).not.toHaveBeenCalled()
      expect(connect).toHaveBeenCalledTimes(3)
    } finally {
      await agent.disposeAsync()
    }
  })

  it('runs one sign-in per server when two calls race', async () => {
    const records = fakeAgentStore()
    let completeCallback!: () => void
    const flow = vi.fn<typeof runMcpHttpOAuthFlow>(async (url, store, io) => {
      await io.openUrl('https://auth.example.test/authorize?state=s')
      await new Promise<void>(resolve => { completeCallback = resolve })
      await store.save(url, { tokens: { access_token: 'c', token_type: 'Bearer' }, updatedAt: Date.now() } as McpOAuthRecord)
      return { authorized: true }
    })
    const { agent, workspace, connect } = await setup(flow)
    try {
      const restart = agent.registry.get('mcp_restart')!
      const first = restart.execute({ name: 'remote' }, workspace)
      const second = restart.execute({ name: 'remote' }, workspace)
      await waitFor(() => agent.executor.getPendingApprovals().length === 1)
      agent.executor.resolveHilTask(agent.executor.getPendingApprovals()[0].requestId, true)
      await waitFor(() => agent.executor.getPendingApprovals().some(a => a.name === MCP_OAUTH_AUTHORIZE_APPROVAL))
      // Only the first call prompts; the second waits on it.
      expect(agent.executor.getPendingApprovals()).toHaveLength(1)
      completeCallback()
      await Promise.all([first, second])
      expect(flow).toHaveBeenCalledTimes(1)
      expect(records.get('https://mcp.example.test/mcp')?.tokens?.access_token).toBe('c')
      // Initial connect + one connect per call.
      expect(connect).toHaveBeenCalledTimes(3)
    } finally {
      await agent.disposeAsync()
    }
  })

  it('denying the authorize request cancels the flow', async () => {
    const records = fakeAgentStore()
    let aborted = false
    const flow = vi.fn<typeof runMcpHttpOAuthFlow>(async (_url, _store, io, opts) => {
      await io.openUrl('https://auth.example.test/authorize?state=s')
      await new Promise<void>(resolve => opts?.signal?.addEventListener('abort', () => { aborted = true; resolve() }))
      return { authorized: false, error: 'OAuth authorization was cancelled' }
    })
    const { agent, workspace } = await setup(flow)
    try {
      const result = agent.registry.get('mcp_restart')!.execute({ name: 'remote' }, workspace)
      await waitFor(() => agent.executor.getPendingApprovals().length === 1)
      agent.executor.resolveHilTask(agent.executor.getPendingApprovals()[0].requestId, true)
      await waitFor(() => agent.executor.getPendingApprovals().some(a => a.name === MCP_OAUTH_AUTHORIZE_APPROVAL))
      const authorize = agent.executor.getPendingApprovals().find(a => a.name === MCP_OAUTH_AUTHORIZE_APPROVAL)!
      agent.executor.resolveHilTask(authorize.requestId, false)

      await result
      expect(aborted).toBe(true)
      expect(records.size).toBe(0)
      expect(agent.executor.getPendingApprovals()).toEqual([])
    } finally {
      await agent.disposeAsync()
    }
  })

  it('agent teardown during the sign-in drains the request and cancels the flow', async () => {
    fakeAgentStore()
    let aborted = false
    const flow = vi.fn<typeof runMcpHttpOAuthFlow>(async (_url, _store, io, opts) => {
      await io.openUrl('https://auth.example.test/authorize?state=s')
      await new Promise<void>(resolve => opts?.signal?.addEventListener('abort', () => { aborted = true; resolve() }))
      return { authorized: false, error: 'OAuth authorization was cancelled' }
    })
    const { agent, workspace } = await setup(flow)
    const result = agent.registry.get('mcp_restart')!.execute({ name: 'remote' }, workspace)
    await waitFor(() => agent.executor.getPendingApprovals().length === 1)
    agent.executor.resolveHilTask(agent.executor.getPendingApprovals()[0].requestId, true)
    await waitFor(() => agent.executor.getPendingApprovals().some(a => a.name === MCP_OAUTH_AUTHORIZE_APPROVAL))

    await agent.disposeAsync()
    await result
    expect(aborted).toBe(true)
  })
})

describe('AgentRuntimeBuilder parity: app-level MCP sign-in', () => {
  const PURPOSE = 'mcp:remote:oauth'
  // Not in canonical form: upper-case scheme and host, and a query.
  const SERVER_URL = 'HTTPS://MCP.Example.test/mcp?team=1'
  const CANONICAL_URL = 'https://mcp.example.test/mcp'

  function appStore(): DaemonAppOAuthStore {
    const secrets = new Map<string, string>()
    return new DaemonAppOAuthStore({
      isUnlocked: () => true,
      get: (account) => secrets.get(account) ?? null,
      set: (account, value) => { secrets.set(account, value) },
      delete: (account) => { secrets.delete(account) },
    }, 'mcp-oauth-credentials:test')
  }

  /** A record with no serverUrl, as an older Studio's handover imports it: only the copy can stamp one. */
  function appRecord(token: string): McpOAuthRecord {
    return { tokens: { access_token: token, token_type: 'Bearer', refresh_token: 'rt' }, updatedAt: 1000 } as McpOAuthRecord
  }

  /** A sign-in flow that gets token-1, then token-2, … */
  function signsIn() {
    const flow = vi.fn<typeof runMcpHttpOAuthFlow>(async (url, target) => {
      await target.save(url, { tokens: { access_token: `token-${flow.mock.calls.length}`, token_type: 'Bearer' }, serverUrl: url, updatedAt: Date.now() } as McpOAuthRecord)
      return { authorized: true }
    })
    return flow
  }

  /** Calls mcp_restart and answers its sign-in requests; returns how many there were. */
  async function restart(agent: Awaited<ReturnType<AgentRuntimeBuilder['build']>>, workspace: AdfWorkspace, approve = true): Promise<number> {
    let asked = 0
    let done = false
    const call = agent.registry.get('mcp_restart')!.execute({ name: 'remote' }, workspace).finally(() => { done = true })
    await waitFor(() => {
      for (const { requestId, name } of agent.executor.getPendingApprovals()) {
        expect(name).toBe(MCP_OAUTH_SIGNIN_APPROVAL)
        asked++
        agent.executor.resolveHilTask(requestId, approve)
      }
      return done
    })
    await call
    return asked
  }

  /**
   * Build an agent whose credentials envelope is unlocked. At each connect it notes the agent's sealed
   * row, and the token the connection's own OAuth provider sends (also the one that stores a refresh).
   */
  async function buildWith(mcpOAuthAppStore: DaemonAppOAuthStore, { inSettings = true, name = 'agent-1', flow = vi.fn<typeof runMcpHttpOAuthFlow>() } = {}) {
    const { filePath, workspace } = makeAgentFile(name, {
      mcp: { servers: [{ name: 'remote', transport: 'http', url: SERVER_URL, oauth: true, source: `http:${SERVER_URL}` }] },
    })
    workspace.provisionEnvelopes({
      ownerDid: 'did:key:owner',
      ownerEncPublicKey: extractRawX25519PublicKey(generateX25519KeyPair().publicKey),
      runtimeDid: 'did:key:runtime',
      runtimeEncPublicKey: extractRawX25519PublicKey(generateX25519KeyPair().publicKey),
    })
    const atConnect: Array<string | null> = []
    const used: Array<string | undefined> = []
    let provider!: () => NonNullable<ReturnType<McpOAuthProviderFactory>>
    vi.spyOn(McpClientManager.prototype, 'connect').mockImplementation(async function (this: McpClientManager, cfg: McpServerConfig) {
      provider = () => (this as unknown as { oauthProviderFactory: McpOAuthProviderFactory }).oauthProviderFactory(cfg)!
      atConnect.push(workspace.getIdentityDecrypted(PURPOSE, null))
      used.push((await provider().tokens())?.access_token)
      return [PING_TOOL]
    })
    const registrations = inSettings ? [{ id: 'r', name: 'remote', type: 'http', url: SERVER_URL, oauth: true } as McpServerRegistration] : []
    const settings = allowing(registrations, { filePath, workspace })
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(), settings, mcpOAuthAppStore, mcpHttpOAuthFlow: flow }).build({
      workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider(),
    })
    return { agent, workspace, atConnect, used, provider: () => provider(), filePath, settings }
  }

  it('is sealed into the agent before its first connect, bound to the canonical server URL', async () => {
    const store = appStore()
    // With an owner's own OAuth client: its secret is sealed with the tokens.
    const record = { ...appRecord('at-app'), clientInformation: { client_id: 'owner-id', client_secret: 'owner-secret' } } as McpOAuthRecord
    store.importBlob({ remote: record })
    const { agent, workspace, atConnect } = await buildWith(store)
    try {
      expect(atConnect).toHaveLength(1)
      expect(JSON.parse(atConnect[0]!)).toEqual({ ...record, serverUrl: CANONICAL_URL, fromSettings: true })
      // Sealed, and not readable by the agent's code.
      const row = workspace.getIdentityRow(PURPOSE)
      expect(row?.encryption_algo).toBe('env:credentials')
      expect(row?.code_access).toBeFalsy()
      // Bound: for another endpoint it reads as signed out.
      expect(await new AgentKeystoreOAuthStore(workspace, 'remote').get('https://evil.example.test/mcp')).toBeUndefined()
    } finally {
      await agent.disposeAsync()
    }
  })

  it('writes nothing to the agent when there is no sign-in for that server', async () => {
    const store = appStore()
    store.importBlob({ another: appRecord('at-other') })
    const { agent, workspace, atConnect } = await buildWith(store)
    try {
      expect(atConnect).toEqual([null])
      expect(workspace.getIdentityRow(PURPOSE)).toBeNull()
    } finally {
      await agent.disposeAsync()
    }
  })

  it('is not given to an agent whose own server only has the same name and URL', async () => {
    const store = appStore()
    store.importBlob({ remote: appRecord('at-app') })
    const { agent, workspace, atConnect } = await buildWith(store, { inSettings: false })
    try {
      expect(atConnect).toEqual([null])
      expect(workspace.getIdentityRow(PURPOSE)).toBeNull()
    } finally {
      await agent.disposeAsync()
    }
  })

  // Of their own: an app-wide sign-in under the same name, left by an earlier version, is neither used nor changed.
  it.each([
    { server: 'in Settings', inSettings: true, stored: undefined, asked: [1, 0], tokens: [[undefined, 'token-1', 'token-1'], ['token-1', 'token-1', 'token-1']], shared: 'token-1' },
    { server: 'of their own', inSettings: false, stored: 'at-old', asked: [1, 1], tokens: [[undefined, 'token-1', 'token-1'], [undefined, 'token-2', 'token-2']], shared: 'at-old' },
  ])('two agents that sign in to the same server, $server', async ({ inSettings, stored, asked, tokens, shared }) => {
    const store = appStore()
    if (stored) store.importBlob({ remote: appRecord(stored) })
    const flow = signsIn()
    const seen: Array<{ asked: number[]; tokens: Array<string | undefined>; afterRefresh: string }> = []
    for (const name of ['agent-1', 'agent-2']) {
      const { agent, workspace, used, provider } = await buildWith(store, { inSettings, name, flow })
      try {
        // The second restart checks that a stored sign-in is not asked for again.
        const count = [await restart(agent, workspace), await restart(agent, workspace)]
        // A refresh during the connection is stored in this agent only.
        await provider().saveTokens({ access_token: `refreshed-${name}`, token_type: 'Bearer' })
        seen.push({ asked: count, tokens: used, afterRefresh: JSON.parse(workspace.getIdentityDecrypted(PURPOSE, null)!).tokens.access_token })
      } finally {
        await agent.disposeAsync()
      }
    }
    expect(seen).toEqual(['agent-1', 'agent-2'].map((name, i) => ({ asked: [asked[i], 0], tokens: tokens[i], afterRefresh: `refreshed-${name}` })))
    expect((await store.forServer('remote').get(SERVER_URL))?.tokens?.access_token).toBe(shared)
  }, 20_000)

  it('a sign-in that ends after a revoke is not copied into the agent', async () => {
    const store = appStore()
    let revoke!: () => void
    const flow = vi.fn<typeof runMcpHttpOAuthFlow>(async (url, target) => {
      await target.save(url, appRecord('late'))
      revoke()
      await new Promise(resolve => setTimeout(resolve, 100))
      return { authorized: true }
    })
    const { agent, workspace, filePath, settings } = await buildWith(store, { flow })
    revoke = () => McpAccessGrants.for(settings).revoke({ agentId: workspace.getAgentConfig().id, filePath }, 'remote')
    try {
      await restart(agent, workspace)
      expect(flow).toHaveBeenCalledTimes(1)
      expect((await store.forServer('remote').get(SERVER_URL))?.tokens?.access_token).toBe('late')
      expect(workspace.getIdentityRow(PURPOSE)).toBeNull()
    } finally {
      await agent.disposeAsync()
    }
  })

  it('mcp_uninstall removes the agent\'s sign-in but not the owner\'s keys, so the server added again asks to sign in', async () => {
    const flow = signsIn()
    const { agent, workspace, used } = await buildWith(appStore(), { inSettings: false, flow })
    try {
      const withServer = workspace.getAgentConfig()
      expect(await restart(agent, workspace)).toBe(1)
      workspace.setIdentity('mcp:remote:API_KEY', 'owner-key')
      await agent.registry.get('mcp_uninstall')!.execute({ name: 'remote' }, workspace)
      expect(workspace.getIdentityRow(PURPOSE)).toBeNull()
      expect(workspace.getIdentityRow('mcp:remote:API_KEY')).not.toBeNull()

      workspace.setAgentConfig(withServer)
      expect(await restart(agent, workspace)).toBe(1)
      expect(used).toEqual([undefined, 'token-1', 'token-2'])
    } finally {
      await agent.disposeAsync()
    }
  })

  it('after the server\'s address changed, the agent is asked to sign in and the old token is not used', async () => {
    const { agent, workspace, used } = await buildWith(appStore(), { inSettings: false, flow: signsIn() })
    try {
      expect(await restart(agent, workspace)).toBe(1)
      const config = workspace.getAgentConfig()
      config.mcp!.servers[0].url = 'https://moved.example.test/mcp'
      workspace.setAgentConfig(config)
      // Declined: the connect has no token, not the old one.
      expect(await restart(agent, workspace, false)).toBe(1)
      expect(await restart(agent, workspace)).toBe(1)
      expect(used).toEqual([undefined, 'token-1', undefined, 'token-2'])
    } finally {
      await agent.disposeAsync()
    }
  })

  it.each([
    { server: 'in Settings', inSettings: true, error: 'Authorization required — sign in from Settings' },
    { server: 'of its own', inSettings: false, error: 'Authorization required — turn on the tool mcp_restart in this agent\'s settings (Tools), then ask the agent to restart "remote". You are then asked to sign in.' },
  ])('without a sign-in, the error for a server $server says how to sign in', async ({ inSettings, error }) => {
    // The real connect, against a server that answers 401.
    vi.spyOn(McpClientManager.prototype as unknown as { createHttpTransport: () => unknown }, 'createHttpTransport')
      .mockImplementation(() => ({ start: async () => { throw new Error('401 Unauthorized') }, close: async () => {}, send: async () => {} }))
    const server = { name: 'remote', transport: 'http', url: SERVER_URL, oauth: true, source: `http:${SERVER_URL}` } as McpServerConfig
    const registrations = inSettings ? [{ id: 'r', name: 'remote', type: 'http', url: SERVER_URL, oauth: true } as McpServerRegistration] : []
    const { filePath, workspace } = makeAgentFile('agent-1', { mcp: { servers: [server] } })
    const settings = allowing(registrations, { filePath, workspace })
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(), settings: allowing(settings.get('mcpServers')!, { filePath, workspace }), mcpOAuthAppStore: appStore(), mcpHttpOAuthFlow: vi.fn<typeof runMcpHttpOAuthFlow>() })
      .build({ workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider() })
    try {
      expect(agent.mcpManager?.getServerState('remote')?.error).toBe(error)

      // mcp_restart does ask; declined, it reports the same error.
      const restart = agent.registry.get('mcp_restart')!.execute({ name: 'remote' }, workspace)
      await waitFor(() => agent.executor.getPendingApprovals().some(a => a.name === MCP_OAUTH_SIGNIN_APPROVAL))
      agent.executor.resolveHilTask(agent.executor.getPendingApprovals()[0].requestId, false)
      expect(JSON.parse(String((await restart).content)).connection_error).toBe(error)
    } finally {
      await agent.disposeAsync()
    }
  })

  it('daemon/index.ts gives its agents the app-level sign-ins (ownerIdentity.mcpOAuth)', () => {
    const source = readFileSync(join(__dirname, '../src/main/daemon/index.ts'), 'utf-8')
    const options = /new AgentRuntimeBuilder\(\{([\s\S]*?)\r?\n\}\)/.exec(source)?.[1]
    expect(options).toMatch(/^ *mcpOAuthAppStore: ownerIdentity\.mcpOAuth,/m)
  })
})

describe('AgentRuntimeBuilder parity: owner OAuth client file', () => {
  const URL_ = 'https://mcp.example.test/mcp'
  const server: McpServerConfig = { name: 'remote', transport: 'http', url: URL_, oauth: true, source: `http:${URL_}` }
  const settings = {
    get: (key: string) => key === 'mcpServers'
      ? [{ id: 'r', name: 'remote', type: 'http', url: URL_, oauth: true, credentialFiles: [{ path: 'client.json', required: true }] } as McpServerRegistration]
      : undefined,
  }

  function fakeAgentStore(record?: McpOAuthRecord): void {
    const records = new Map<string, McpOAuthRecord>(record ? [[URL_, record]] : [])
    vi.spyOn(AgentKeystoreOAuthStore.prototype, 'get').mockImplementation(async (url: string) => records.get(url))
    vi.spyOn(AgentKeystoreOAuthStore.prototype, 'save').mockImplementation(async (url: string, record: McpOAuthRecord) => { records.set(url, record) })
  }

  /** An app store holding `record` for the server, or nothing. */
  function appStore(record?: McpOAuthRecord): McpAppOAuthStore {
    const records = new Map<string, McpOAuthRecord>(record ? [[URL_, record]] : [])
    return { forServer: () => ({ get: async (url: string) => records.get(url), save: async (url: string, r: McpOAuthRecord) => { records.set(url, r) }, invalidate: async () => {} }) }
  }

  async function build(mcpOAuthAppStore: McpAppOAuthStore | null, flow = vi.fn<typeof runMcpHttpOAuthFlow>(), s: typeof settings = settings) {
    vi.spyOn(McpClientManager.prototype, 'connect').mockResolvedValue(null)
    const { filePath, workspace } = makeAgentFile('agent-1', { mcp: { servers: [server] } })
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(), settings: allowing(s.get('mcpServers') ?? [], { filePath, workspace }), mcpOAuthAppStore, mcpHttpOAuthFlow: flow }).build({ workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider() })
    return { agent, workspace, flow }
  }

  it('gives the connect provider the registration\'s client file, so a missing client fails instead of registering one', async () => {
    fakeAgentStore()
    const { agent } = await build(null)
    try {
      const factory = (agent.mcpManager as unknown as { oauthProviderFactory: McpOAuthProviderFactory }).oauthProviderFactory
      await expect(factory(server)!.clientInformation()).rejects.toThrow('client.json is not stored. Choose it again in ADF Studio Settings → MCP Servers.')
    } finally {
      await agent.disposeAsync()
    }
  })

  it('with the client in the app store and none in the agent store, mcp_restart still asks to sign in', async () => {
    fakeAgentStore()
    const { agent, workspace, flow } = await build(appStore({ clientInformation: { client_id: 'c', client_secret: 's' } as never, updatedAt: Date.now() }))
    try {
      const result = agent.registry.get('mcp_restart')!.execute({ name: 'remote' }, workspace)
      await waitFor(() => agent.executor.getPendingApprovals().some(a => a.name === MCP_OAUTH_SIGNIN_APPROVAL))
      agent.executor.resolveHilTask(agent.executor.getPendingApprovals()[0].requestId, false)
      await result
      expect(flow).not.toHaveBeenCalled()
    } finally {
      await agent.disposeAsync()
    }
  })

  it('with no client in either store, mcp_restart does not ask to sign in and logs why', async () => {
    fakeAgentStore()
    const { agent, workspace, flow } = await build(appStore())
    try {
      const result = agent.registry.get('mcp_restart')!.execute({ name: 'remote' }, workspace)
      const outcome = await Promise.race([result.then(() => 'done'), new Promise(resolve => setTimeout(() => resolve('waiting'), 1000))])
      expect(agent.executor.getPendingApprovals()).toEqual([])
      expect(outcome).toBe('done')
      expect(flow).not.toHaveBeenCalled()
      expect(JSON.stringify(workspace.getLogs())).toContain('is not stored. Choose it again in ADF Studio Settings')
    } finally {
      await agent.disposeAsync()
    }
  })

  it('a config write to an idle agent keeps the "is not stored" error when no client is stored', async () => {
    fakeAgentStore()
    // The state the connect manager's terminal branch leaves for a missing client.
    const connect = vi.spyOn(McpClientManager.prototype, 'connect').mockImplementation(async function (this: McpClientManager, cfg: McpServerConfig) {
      this.markFailed(cfg, 'client.json is not stored. Choose it again in ADF Studio Settings → MCP Servers.')
      return null
    })
    const { filePath, workspace } = makeAgentFile('agent-1')
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(), settings: allowing(settings.get('mcpServers')!, { filePath, workspace }), mcpOAuthAppStore: appStore(), mcpHttpOAuthFlow: vi.fn<typeof runMcpHttpOAuthFlow>() })
      .build({ workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider() })
    try {
      const next = { ...workspace.getAgentConfig(), mcp: { servers: [server] } }
      workspace.setAgentConfig(next)
      agent.applyConfigChange(next)
      await waitFor(() => connect.mock.calls.length === 1)
      await new Promise(resolve => setTimeout(resolve, 20))
      const state = agent.mcpManager?.getServerState('remote')
      expect(state?.status).not.toBe('needs_sign_in')
      expect(state?.error).toContain('is not stored')
    } finally {
      await agent.disposeAsync()
    }
  })

  it('after Settings Sign out, an agent keeping its sealed client but no tokens is not told to call mcp_restart', async () => {
    // Sign out cleared the app record; a 401 then dropped the agent's tokens and kept its client.
    fakeAgentStore({ clientInformation: { client_id: 'c', client_secret: 's' } as never, updatedAt: Date.now() })
    // The real connect provider still finds the agent's client and no tokens, so the SDK asks to
    // redirect and the manager reports its UnauthorizedError message.
    const connect = vi.spyOn(McpClientManager.prototype, 'connect').mockImplementation(async function (this: McpClientManager, cfg: McpServerConfig) {
      this.markFailed(cfg, 'Authorization required — sign in from Settings')
      return null
    })
    const flow = vi.fn<typeof runMcpHttpOAuthFlow>()
    const { filePath, workspace } = makeAgentFile('agent-1')
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(), settings: allowing(settings.get('mcpServers')!, { filePath, workspace }), mcpOAuthAppStore: appStore(), mcpHttpOAuthFlow: flow })
      .build({ workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider() })
    try {
      const next = { ...workspace.getAgentConfig(), mcp: { servers: [server] } }
      workspace.setAgentConfig(next)
      agent.applyConfigChange(next)
      await waitFor(() => connect.mock.calls.length === 1)
      await new Promise(resolve => setTimeout(resolve, 20))
      const state = agent.mcpManager?.getServerState('remote')
      expect(state?.status).not.toBe('needs_sign_in')
      expect(state?.error).toBe('Authorization required — sign in from Settings')

      const result = agent.registry.get('mcp_restart')!.execute({ name: 'remote' }, workspace)
      const outcome = await Promise.race([result.then(() => 'done'), new Promise(resolve => setTimeout(() => resolve('waiting'), 1000))])
      expect(outcome).toBe('done')
      expect(agent.executor.getPendingApprovals()).toEqual([])
      expect(flow).not.toHaveBeenCalled()
    } finally {
      await agent.disposeAsync()
    }
  })

  it('with the client and tokens only in the agent store (a moved file), the connect uses them and asks nothing', async () => {
    const tokens = { access_token: 'at', token_type: 'Bearer' }
    fakeAgentStore({ clientInformation: { client_id: 'c', client_secret: 's' } as never, tokens: tokens as never, updatedAt: Date.now() })
    let connectTokens: unknown
    const connect = vi.spyOn(McpClientManager.prototype, 'connect').mockImplementation(async function (this: McpClientManager, cfg: McpServerConfig) {
      const factory = (this as unknown as { oauthProviderFactory: McpOAuthProviderFactory }).oauthProviderFactory
      connectTokens = await factory(cfg)!.tokens()
      return [PING_TOOL]
    })
    const flow = vi.fn<typeof runMcpHttpOAuthFlow>()
    const { filePath, workspace } = makeAgentFile('agent-1')
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks(), settings: allowing(settings.get('mcpServers')!, { filePath, workspace }), mcpOAuthAppStore: appStore(), mcpHttpOAuthFlow: flow })
      .build({ workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider() })
    try {
      const next = { ...workspace.getAgentConfig(), mcp: { servers: [server] } }
      workspace.setAgentConfig(next)
      agent.applyConfigChange(next)
      await waitFor(() => connect.mock.calls.length === 1)
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(await connect.mock.results[0].value).toEqual([PING_TOOL])
      expect(connectTokens).toEqual(tokens)
      expect(agent.mcpManager?.getServerState('remote')?.status).not.toBe('needs_sign_in')
      expect(JSON.stringify(workspace.getLogs())).not.toContain('oauth_signin_pending')
      expect(agent.executor.getPendingApprovals()).toEqual([])
      expect(flow).not.toHaveBeenCalled()
    } finally {
      await agent.disposeAsync()
    }
  })

  it('with an oauthClientId as well as a client file, mcp_restart asks to sign in although no client is stored', async () => {
    fakeAgentStore()
    const withClientId = {
      get: (key: string) => key === 'mcpServers'
        ? [{ id: 'r', name: 'remote', type: 'http', url: URL_, oauth: true, oauthClientId: 'cid', credentialFiles: [{ path: 'client.json', required: true }] } as McpServerRegistration]
        : undefined,
    }
    const { agent, workspace, flow } = await build(appStore(), undefined, withClientId)
    try {
      const result = agent.registry.get('mcp_restart')!.execute({ name: 'remote' }, workspace)
      await waitFor(() => agent.executor.getPendingApprovals().some(a => a.name === MCP_OAUTH_SIGNIN_APPROVAL))
      agent.executor.resolveHilTask(agent.executor.getPendingApprovals()[0].requestId, false)
      await result
      expect(flow).not.toHaveBeenCalled()
    } finally {
      await agent.disposeAsync()
    }
  })
})

describe('AgentExecutor.requestApproval restoreState', () => {
  class GatedProvider extends MockLLMProvider {
    release!: () => void
    private gate = new Promise<void>(resolve => { this.release = resolve })
    override async createMessage(...args: Parameters<MockLLMProvider['createMessage']>) {
      await this.gate
      return super.createMessage(...args)
    }
  }

  it('raised and settled during an active turn, it never changes the state', async () => {
    const provider = new GatedProvider()
    const { filePath, workspace } = makeAgentFile('agent-1')
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks() }).build({ workspace, filePath, config: workspace.getAgentConfig(), provider })
    try {
      const turn = agent.dispatch(chat('hi'))
      await waitFor(() => agent.executor.isTurnActive() && agent.executor.getState() === 'thinking')
      const decision = agent.executor.requestApproval('mcp_oauth_authorize', { server: 'remote' }, { canAlwaysApprove: false, restoreState: true })
      expect(agent.executor.getState()).toBe('thinking')
      const pending = agent.executor.getPendingApprovals()[0]
      agent.executor.settleHilTask(pending.requestId, 'Authorization completed')
      expect(await decision).toBe(false)
      expect(agent.executor.getState()).toBe('thinking')
      provider.release()
      await turn
      await waitFor(() => agent.executor.getState() === 'idle')
    } finally {
      await agent.disposeAsync()
    }
  })

  it('raised with no turn running, it shows awaiting_approval and restores the prior state', async () => {
    const { filePath, workspace } = makeAgentFile('agent-1')
    const agent = await new AgentRuntimeBuilder({ networks: new AgentNetworks() }).build({ workspace, filePath, config: workspace.getAgentConfig(), provider: new MockLLMProvider() })
    try {
      const before = agent.executor.getState()
      const decision = agent.executor.requestApproval('mcp_oauth_signin', { server: 'remote' }, { canAlwaysApprove: false, restoreState: true })
      expect(agent.executor.getState()).toBe('awaiting_approval')
      agent.executor.resolveHilTask(agent.executor.getPendingApprovals()[0].requestId, true)
      expect(await decision).toBe(true)
      expect(agent.executor.getState()).toBe(before)
    } finally {
      await agent.disposeAsync()
    }
  })
})