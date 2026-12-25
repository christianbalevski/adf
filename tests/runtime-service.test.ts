import { AgentNetworks } from '../src/main/services/agent-network'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

vi.mock('electron', () => {
  const dir = join(tmpdir(), `adf-runtime-service-${process.pid}`)
  return {
    app: {
      getPath: (_name: string) => dir,
      on: () => {},
      getName: () => 'adf-runtime-service-test',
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

import { RuntimeReviewRequiredError, RuntimeService } from '../src/main/runtime/runtime-service'
import { AgentRuntimeBuilder } from '../src/main/runtime/agent-runtime-builder'
import { AdfWorkspace } from '../src/main/adf/adf-workspace'
import { AdfDatabase } from '../src/main/adf/adf-database'
import { RuntimeGate } from '../src/main/runtime/runtime-gate'
import { createHeadlessAgent, MockLLMProvider } from '../src/main/runtime/headless'
import type { CreateAgentOptions } from '../src/shared/types/adf-v02.types'
import { AgentReviews } from '../src/main/services/agent-review'
import { resolveAgentProviderConfig } from '../src/main/providers/provider-factory'
import type { ProviderConfig } from '../src/shared/types/ipc.types'
import type { Tool } from '../src/main/tools/tool.interface'

function createTempAgent(dir: string, name: string, createOptions?: Partial<CreateAgentOptions>) {
  const filePath = join(dir, `${name}.adf`)
  const agent = createHeadlessAgent({ networks: new AgentNetworks(),
    filePath,
    name,
    provider: new MockLLMProvider(),
    createOptions,
  })
  const agentId = agent.workspace.getAgentConfig().id
  agent.dispose()
  return { filePath, agentId }
}

describe('RuntimeService', () => {
  afterEach(() => {
    RuntimeGate._resetForTests()
  })

  it('delegates the compatibility fallback to the headlessLive profile', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-runtime-fallback-'))
    const filePath = join(dir, 'fallback.adf')
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const ref = runtime.createAgent({
      filePath,
      name: 'fallback',
      provider: new MockLLMProvider(),
    })

    const managed = (runtime as unknown as {
      requireAgent(agentId: string): { agent: { profile: string } }
    }).requireAgent(ref.id)
    expect(managed.agent.profile).toBe('headlessLive')

    await runtime.unloadAgent(ref.id)
  })

  it("hands the provider factory the loaded file so the agent's own provider entry wins", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-runtime-provider-ctx-'))
    const filePath = join(dir, 'agent-1.adf')
    const created = createHeadlessAgent({ networks: new AgentNetworks(), filePath, name: 'agent-1', provider: new MockLLMProvider() })
    const cfg = created.workspace.getAgentConfig()
    created.workspace.setAgentConfig({
      ...cfg,
      model: { ...cfg.model, provider: 'custom:own' },
      providers: [{ id: 'custom:own', type: 'openai-compatible', name: 'Own', baseUrl: 'https://own.example/v1' }],
    })
    const agentId = cfg.id
    created.dispose()

    const appProvider: ProviderConfig = {
      id: 'custom:own', type: 'openai-compatible', name: 'App', baseUrl: 'https://app.example/v1', apiKey: 'app-key',
    }
    const settings = {
      get(key: string): unknown {
        if (key === 'reviewedAgents') return [agentId]
        if (key === 'providers') return [appProvider]
        return undefined
      },
      getProvider: (id: string) => (id === appProvider.id ? appProvider : undefined),
    }
    const seen: Array<ProviderConfig | undefined> = []
    const runtime = new RuntimeService({ networks: new AgentNetworks(),
      settings,
      providerFactory: (config, _filePath, context) => {
        seen.push(context ? resolveAgentProviderConfig(config, context.workspace, context.derivedKey, settings) : undefined)
        return new MockLLMProvider()
      },
    })

    const ref = await runtime.loadAgent(filePath)
    // The file's entry wins. Its base URL differs from the runtime's provider
    // of the same id, so the runtime's key is NOT lent to it.
    expect(seen[0]).toMatchObject({ baseUrl: 'https://own.example/v1', name: 'Own', apiKey: '' })

    // Correcting the entry to the runtime's endpoint rebuilds the provider
    // (providers[] edits count as a provider change) and the key is lent.
    const current = runtime.getAgent(ref.id)!.config
    await runtime.setAgentConfig(ref.id, {
      ...current,
      providers: [{ id: 'custom:own', type: 'openai-compatible', name: 'Own', baseUrl: 'https://app.example/v1/' }],
    })
    expect(seen.at(-1)).toMatchObject({ baseUrl: 'https://app.example/v1/', apiKey: 'app-key' })
    await runtime.unloadAgent(ref.id)
  })

  it('a running agent\'s config read follows a write its own tool made to the file (mcp_install)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-runtime-config-sync-'))
    const { filePath, agentId } = createTempAgent(dir, 'installer')
    const runtime = new RuntimeService({ networks: new AgentNetworks(),
      settings: { get: (key: string) => (key === 'reviewedAgents' ? [agentId] : undefined) },
      providerFactory: () => new MockLLMProvider(),
    })
    const ref = await runtime.loadAgent(filePath)
    const before = runtime.getAgentConfig(ref.id)

    // mcp_install writes the agent's workspace directly, not through setAgentConfig.
    const workspace = (runtime as unknown as { resolveAgent(id: string): { agent: { workspace: { getAgentConfig(): typeof before.config; setAgentConfig(c: typeof before.config): void } } } }).resolveAgent(ref.id).agent.workspace
    const installed = workspace.getAgentConfig()
    installed.mcp = { ...installed.mcp, servers: [...(installed.mcp?.servers ?? []), { name: 'playwright', transport: 'stdio', command: 'npx', args: ['@playwright/mcp'] }] } as typeof installed.mcp
    workspace.setAgentConfig(installed)

    const after = runtime.getAgentConfig(ref.id)
    expect(after.revision).not.toBe(before.revision)
    expect(after.config.mcp?.servers?.map((s) => s.name)).toContain('playwright')
    // A client editing what it read saves over the install, not over the server.
    await runtime.setAgentConfig(ref.id, { ...after.config, description: 'edited' }, { baseRevision: after.revision })
    expect(workspace.getAgentConfig().mcp?.servers?.map((s) => s.name)).toContain('playwright')
    await runtime.unloadAgent(ref.id)
  })

  it('a running agent\'s config read with no config write in between does no SQLite read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-runtime-config-cache-'))
    const { filePath, agentId } = createTempAgent(dir, 'agent-1')
    const runtime = new RuntimeService({ networks: new AgentNetworks(),
      settings: { get: (key: string) => (key === 'reviewedAgents' ? [agentId] : undefined) },
      providerFactory: () => new MockLLMProvider(),
    })
    const ref = await runtime.loadAgent(filePath)
    type Workspace = { getAgentConfig(): { description?: string }; setAgentConfig(c: unknown): void; db: { getConfig(): unknown } }
    const internals = runtime as unknown as {
      resolveAgent(id: string): { agent: { workspace: Workspace } }
      runningTarget(managed: unknown): { config: { description?: string } }
    }
    const managed = internals.resolveAgent(ref.id)
    const workspace = managed.agent.workspace
    const target = internals.runningTarget(managed)
    void target.config // the first check reads the file once
    const reads = vi.spyOn(workspace.db, 'getConfig')

    for (let i = 0; i < 5; i++) void target.config
    expect(reads).not.toHaveBeenCalled()

    // A tool's own write (mcp_install, npm_install): the next read follows it, once.
    workspace.setAgentConfig({ ...workspace.getAgentConfig(), description: 'written by a tool' })
    reads.mockClear()
    expect(target.config.description).toBe('written by a tool')
    expect(target.config.description).toBe('written by a tool')
    expect(reads).toHaveBeenCalledTimes(1)
    reads.mockRestore()
    await runtime.unloadAgent(ref.id)
  })

  it('a running agent\'s config read follows a write from another connection, with that content\'s revision', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-runtime-config-other-'))
    const { filePath, agentId } = createTempAgent(dir, 'agent-1')
    const runtime = new RuntimeService({ networks: new AgentNetworks(),
      settings: { get: (key: string) => (key === 'reviewedAgents' ? [agentId] : undefined) },
      providerFactory: () => new MockLLMProvider(),
    })
    const ref = await runtime.loadAgent(filePath)
    const internals = runtime as unknown as {
      resolveAgent(id: string): unknown
      runningTarget(managed: unknown): { config: { description?: string } }
    }
    const target = internals.runningTarget(internals.resolveAgent(ref.id))
    const before = runtime.getAgentConfig(ref.id)
    void target.config

    // Another process (the CLI) writes the file through its own connection.
    const other = new Database(filePath)
    try {
      const row = other.prepare('SELECT config_json FROM adf_config WHERE id = 1').get() as { config_json: string }
      const config = { ...JSON.parse(row.config_json), description: 'written elsewhere' }
      other.prepare('INSERT OR REPLACE INTO adf_config (id, config_json, updated_at) VALUES (1, ?, ?)').run(JSON.stringify(config), new Date().toISOString())
    } finally { other.close() }

    expect(target.config.description).toBe('written elsewhere')
    const after = runtime.getAgentConfig(ref.id)
    expect(after.config.description).toBe('written elsewhere')
    expect(after.revision).not.toBe(before.revision)
    // The revision is that of the content handed out: a save over it keeps the change.
    await runtime.setAgentConfig(ref.id, { ...after.config, name: after.config.name }, { baseRevision: after.revision })
    expect(runtime.getAgentConfig(ref.id).config.description).toBe('written elsewhere')
    // A stale base is refused.
    await expect(runtime.setAgentConfig(ref.id, before.config, { baseRevision: before.revision })).rejects.toThrow()
    await runtime.unloadAgent(ref.id)
  })

  it('enforces reviewedAgents when loading an existing .adf file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-runtime-service-'))
    const filePath = join(dir, 'review-gated.adf')
    const created = createHeadlessAgent({ networks: new AgentNetworks(),
      filePath,
      name: 'review-gated',
      provider: new MockLLMProvider(),
    })
    const config = created.workspace.getAgentConfig()
    const agentId = config.id
    created.dispose()

    const reviewed = { [agentId]: 'accepted' }
    const covers = (stored: unknown, of = config) => new AgentReviews({ get: () => stored }).covers(of, filePath)
    expect(covers(reviewed)).toBe(true)
    expect(covers(Object.create(reviewed))).toBe(false)
    expect(covers(Object.defineProperty({}, agentId, { value: 'accepted' }))).toBe(false)
    expect(covers({}, { ...config, id: 'constructor' })).toBe(false)
    expect(new AgentReviews(undefined).covers(config, filePath)).toBe(false)

    const settings = {
      reviewedAgents: [] as string[],
      get(key: string): unknown {
        return key === 'reviewedAgents' ? this.reviewedAgents : undefined
      },
    }
    const runtime = new RuntimeService({ networks: new AgentNetworks(),
      settings,
      providerFactory: () => new MockLLMProvider(),
    })

    await expect(runtime.loadAgent(filePath)).rejects.toBeInstanceOf(RuntimeReviewRequiredError)

    settings.reviewedAgents = [agentId]
    const ref = await runtime.loadAgent(filePath)
    expect(ref.id).toBe(agentId)

    await runtime.unloadAgent(ref.id)
  })

  it('reviews what a load opened when the boot peek could not read the file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-runtime-service-'))
    const { filePath, agentId } = createTempAgent(dir, 'agent-1')
    const settings = { reviewed: [] as string[], get(key: string): unknown { return key === 'reviewedAgents' ? this.reviewed : undefined } }
    const runtime = new RuntimeService({ networks: new AgentNetworks(), settings, providerFactory: () => new MockLLMProvider() })
    const peek = vi.spyOn(AdfDatabase, 'peekBootStatus').mockReturnValue(null)
    try {
      await expect(runtime.loadAgent(filePath)).rejects.toBeInstanceOf(RuntimeReviewRequiredError)
      await expect(runtime.preflightProvider(filePath)).rejects.toBeInstanceOf(RuntimeReviewRequiredError)
      expect(runtime.listAgents()).toEqual([])

      settings.reviewed = [agentId]
      const ref = await runtime.loadAgent(filePath)
      expect(ref.id).toBe(agentId)
      await runtime.unloadAgent(ref.id)
    } finally {
      peek.mockRestore()
    }
  })

  it('autostarts reviewed agents and reports skipped files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-runtime-autostart-'))
    const active = createTempAgent(dir, 'active-reviewed', { autostart: true })
    const hibernate = createTempAgent(dir, 'hibernate-reviewed', {
      autostart: true,
      start_in_state: 'hibernate',
    })
    const unreviewed = createTempAgent(dir, 'unreviewed', { autostart: true })
    const notAutostart = createTempAgent(dir, 'not-autostart', { autostart: false })

    const settings = {
      reviewedAgents: [active.agentId, hibernate.agentId],
      get(key: string): unknown {
        return key === 'reviewedAgents' ? this.reviewedAgents : undefined
      },
    }
    const providers = new Map<string, MockLLMProvider>()
    const runtime = new RuntimeService({ networks: new AgentNetworks(),
      settings,
      providerFactory: (_config, filePath) => {
        const provider = new MockLLMProvider({ tokensPerResponse: 120 })
        if (filePath) providers.set(filePath, provider)
        return provider
      },
    })

    const report = await runtime.autostartFromDirectories([dir], { maxDepth: 0 })

    expect(report.scanned).toBe(4)
    expect(report.failed).toEqual([])
    expect(report.started).toHaveLength(2)
    const activeStarted = report.started.find(s => s.agentId === active.agentId)
    const hibernateStarted = report.started.find(s => s.agentId === hibernate.agentId)
    expect(activeStarted?.startupTriggered).toBe(true)
    expect(hibernateStarted?.startupTriggered).toBe(false)

    expect(report.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({
        agentId: unreviewed.agentId,
        reason: 'unreviewed',
      }),
      expect.objectContaining({
        agentId: notAutostart.agentId,
        reason: 'not_autostart',
      }),
    ]))

    expect(providers.get(activeStarted!.filePath)?.getCallCount()).toBe(1)
    expect(providers.get(hibernateStarted!.filePath)?.getCallCount()).toBe(0)

    await Promise.all(runtime.listAgents().map(agent => runtime.unloadAgent(agent.id)))
  })

  it.each(['clean', 'interrupted', 'corrupt'])('restores idle daemon history once on restart (checkpoint %s)', async (shutdown) => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-cold-agent-'))
    const { agentId, filePath } = createTempAgent(dir, 'cold', { autostart: true, start_in_state: 'idle' })
    const workspace = AdfWorkspace.open(filePath)
    workspace.appendToLoop('user', [{ type: 'text', text: 'before restart' }])
    if (shutdown !== 'clean') {
      const now = Date.now()
      workspace.setMeta('adf_runtime_turn_checkpoint', shutdown === 'corrupt' ? '{' : JSON.stringify({
        id: 'test-turn', status: 'in_progress', started_at: now, updated_at: now, event_type: 'chat', scope: 'agent',
      }), 'readonly')
    }
    workspace.close()
    const provider = new MockLLMProvider()
    const calls = vi.spyOn(provider, 'createMessage')
    const runtime = new RuntimeService({ networks: new AgentNetworks(),
      settings: { get: key => key === 'reviewedAgents' ? [agentId] : undefined },
      providerFactory: () => provider,
      agentRuntimeBuilder: new AgentRuntimeBuilder({ networks: new AgentNetworks() }),
    })
    const read = vi.spyOn(AdfWorkspace.prototype, 'getLoopMessages')
    try {
      const report = await runtime.autostartFromDirectories([dir], { maxDepth: 0 })
      expect(report.started).toHaveLength(1)
      if (shutdown === 'clean') expect(read).not.toHaveBeenCalled()
      await runtime.sendChat(agentId, 'after restart')
      await vi.waitFor(() => expect(calls).toHaveBeenCalled())
      const messages = JSON.stringify(calls.mock.calls[0][0].messages)
      expect(messages.match(/before restart/g)).toHaveLength(1)
      expect(messages.match(/after restart/g)).toHaveLength(1)
      if (shutdown !== 'clean') expect(messages).toContain('System notice:')
    } finally {
      read.mockRestore()
      await runtime.unloadAgent(agentId)
    }
  })

  it('can start an unloaded tracked agent by handle', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-runtime-start-tracked-'))
    const tracked = createTempAgent(dir, 'agent-1', { handle: 'agent-1', autostart: true })

    const settings = {
      get(key: string): unknown {
        if (key === 'reviewedAgents') return [tracked.agentId]
        if (key === 'trackedDirectories') return [dir]
        if (key === 'maxDirectoryScanDepth') return 0
        return undefined
      },
    }
    const providers = new Map<string, MockLLMProvider>()
    const runtime = new RuntimeService({ networks: new AgentNetworks(),
      settings,
      providerFactory: (_config, filePath) => {
        const provider = new MockLLMProvider({ tokensPerResponse: 120 })
        if (filePath) providers.set(filePath, provider)
        return provider
      },
    })

    const loaded = await runtime.loadAgent(tracked.filePath)
    await runtime.unloadAgent(loaded.id)
    expect(runtime.getAgent('agent-1')).toBeUndefined()

    const restarted = await runtime.startOrLoadAgent('agent-1')

    expect(restarted.loaded).toBe(true)
    expect(restarted.startupTriggered).toBe(true)
    expect(restarted.ref.id).toBe(tracked.agentId)
    expect(runtime.getAgent('agent-1')).toBeDefined()
    expect(Array.from(providers.values()).some(provider => provider.getCallCount() === 1)).toBe(true)

    await runtime.unloadAgent(tracked.agentId)
  })

  it('autostarts agents created by sys_create_adf without Studio background agents', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-runtime-create-child-'))
    const parentPath = join(dir, 'parent.adf')
    const reviewedState: Record<string, unknown> = { reviewedAgents: [] }
    const settings = {
      get(key: string): unknown {
        return reviewedState[key]
      },
      set(key: string, value: unknown): void {
        reviewedState[key] = value
      },
    }
    const childProvider = new MockLLMProvider({ tokensPerResponse: 120 })
    const runtime = new RuntimeService({ networks: new AgentNetworks(),
      settings,
      providerFactory: () => childProvider,
    })
    const parent = runtime.createAgent({
      filePath: parentPath,
      name: 'parent-agent',
      provider: new MockLLMProvider(),
      createOptions: {
        tools: [{ name: 'sys_create_adf', enabled: true, visible: true }],
      },
    })

    const managed = (runtime as unknown as {
      requireAgent(agentId: string): { agent: ReturnType<typeof createHeadlessAgent> }
    }).requireAgent(parent.id)
    const createAdfTool = managed.agent.registry.get('sys_create_adf') as Tool
    const result = await createAdfTool.execute({
      name: 'child-agent',
      autostart: true,
      start_in_state: 'active',
      instructions: 'Child agent instructions.',
    }, managed.agent.workspace)
    expect(result.isError).toBe(false)

    const child = runtime.getAgent('child-agent')
    expect(child).toBeDefined()
    expect(child?.filePath ? basename(child.filePath) : null).toBe('child-agent.adf')
    expect(childProvider.getCallCount()).toBe(1)
    expect(new AgentReviews({ get: key => reviewedState[key] }).covers(child!.config, child!.filePath!)).toBe(true)

    await Promise.all(runtime.listAgents().map(agent => runtime.unloadAgent(agent.id)))
  })

  it('coalesces concurrent loadAgent calls for one file into a single instance', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-runtime-load-race-'))
    const agent = createTempAgent(dir, 'load-race', { start_in_state: 'hibernate' })
    const settings = {
      get: (key: string): unknown => (key === 'reviewedAgents' ? [agent.agentId] : undefined),
    }
    let providerBuilds = 0
    const runtime = new RuntimeService({ networks: new AgentNetworks(),
      settings,
      providerFactory: () => {
        providerBuilds++
        return new MockLLMProvider()
      },
    })

    const [first, second] = await Promise.all([
      runtime.loadAgent(agent.filePath),
      runtime.loadAgent(agent.filePath),
    ])

    expect(first.id).toBe(agent.agentId)
    expect(second.id).toBe(agent.agentId)
    // One provider build == one agent build; without the in-flight memo the
    // second caller would construct a second full instance.
    expect(providerBuilds).toBe(1)
    expect(runtime.listAgents()).toHaveLength(1)

    await runtime.unloadAgent(first.id)
  })

  it('disposes an agent whose load finishes during shutdown and keeps the gate closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-runtime-shutdown-race-'))
    const agent = createTempAgent(dir, 'shutdown-race', { start_in_state: 'hibernate' })
    const settings = {
      get: (key: string): unknown => (key === 'reviewedAgents' ? [agent.agentId] : undefined),
    }
    let release!: () => void
    const providerGate = new Promise<void>(resolve => { release = resolve })
    const runtime = new RuntimeService({ networks: new AgentNetworks(),
      settings,
      providerFactory: async () => {
        await providerGate
        return new MockLLMProvider()
      },
    })

    // Load suspends inside the provider factory; shutdown begins teardown
    // synchronously and then awaits the in-flight load.
    const loadPromise = runtime.loadAgent(agent.filePath)
    const shutdownPromise = runtime.shutdownAll()
    release()

    await expect(loadPromise).rejects.toThrow(/teardown in progress/)
    await shutdownPromise

    expect(runtime.listAgents()).toEqual([])
    // The gate stays closed for good: resume() (autostart / user click) no-ops.
    expect(RuntimeGate.stopped).toBe(true)
    RuntimeGate.resume()
    expect(RuntimeGate.stopped).toBe(true)
  })

  it('emits agent-unloaded only after dispose has settled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-runtime-unload-order-'))
    const filePath = join(dir, 'unload-order.adf')
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const ref = runtime.createAgent({
      filePath,
      name: 'unload-order',
      provider: new MockLLMProvider(),
    })

    const managed = (runtime as unknown as {
      requireAgent(agentId: string): { agent: { disposeAsync?: (opts?: { mode?: string }) => Promise<void> } }
    }).requireAgent(ref.id)
    let disposeSettled = false
    const originalDispose = managed.agent.disposeAsync!.bind(managed.agent)
    managed.agent.disposeAsync = async (opts) => {
      await new Promise(resolve => setTimeout(resolve, 20))
      await originalDispose(opts)
      disposeSettled = true
    }

    let disposeSettledAtEmit: boolean | null = null
    runtime.on('agent-unloaded', () => {
      disposeSettledAtEmit = disposeSettled
    })

    await runtime.unloadAgent(ref.id)
    expect(disposeSettledAtEmit).toBe(true)
  })
})
