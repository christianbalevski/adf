// Compute gap routes (W1-D) against a fake compute service: no PodmanService
// is constructed and no container is touched.
import { AgentNetworks } from '../src/main/services/agent-network'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MockLLMProvider } from '../src/main/runtime/headless'
import { createDaemonHttpApi, type DaemonHttpApiOptions } from '../src/main/daemon/http-api'
import { FileSettingsStore } from '../src/main/daemon/file-settings-store'
import { RuntimeService } from '../src/main/runtime/runtime-service'
import { RuntimeGate } from '../src/main/runtime/runtime-gate'
import { getComputeBrowserInfo } from '../src/main/services/compute-browser-info'

const cleanups: Array<() => Promise<unknown> | unknown> = []
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn() })

function fakeCompute() {
  return {
    getStatus: () => ({ status: 'running' }) as never,
    listContainers: async () => [],
    ensureRunning: async () => {},
    stop: async () => {},
    rebuildContainer: vi.fn(async (name: string) => {
      if (name === 'adf-broken') throw new Error('image pull failed')
      return { recreated: true }
    }),
    containerPhase: vi.fn(async () => ({ phase: 'ready' as const })),
    browserReady: vi.fn(async () => {}),
    getNovncHostPort: vi.fn(async () => 6081),
  }
}

function setup(opts: Partial<DaemonHttpApiOptions> = {}) {
  const server = createDaemonHttpApi(new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false }), opts)
  cleanups.push(() => server.close())
  return server
}

describe('compute gap routes', () => {
  it('rebuild answers { success, recreated } or the error, as Studio', async () => {
    const compute = fakeCompute()
    const server = setup({ computeService: compute })
    expect((await server.inject({ method: 'POST', url: '/compute/containers/adf-agent-1/rebuild' })).json()).toEqual({ success: true, recreated: true })
    expect(compute.rebuildContainer).toHaveBeenCalledWith('adf-agent-1')
    expect((await server.inject({ method: 'POST', url: '/compute/containers/adf-broken/rebuild' })).json()).toEqual({ success: false, error: 'image pull failed' })
    expect((await setup().inject({ method: 'POST', url: '/compute/containers/x/rebuild' })).json()).toEqual({ success: false, error: 'Compute is not configured on this daemon' })
  })

  it('browser-info is the shared lookup on the daemon compute service', async () => {
    const compute = fakeCompute()
    const server = setup({ computeService: compute })
    const res = await server.inject({ method: 'GET', url: '/compute/browser-info?agentName=agent-1&agentId=abc123' })
    expect(res.json()).toEqual(JSON.parse(JSON.stringify(await getComputeBrowserInfo(compute, { agentName: 'agent-1', agentId: 'abc123' }))))
    expect(res.json()).toMatchObject({ hostPort: 6081, phase: 'ready' })
    expect((await server.inject({ method: 'GET', url: '/compute/browser-info?agentName=agent-1' })).statusCode).toBe(400)
    expect((await setup().inject({ method: 'GET', url: '/compute/browser-info?agentName=a&agentId=b' })).statusCode).toBe(503)
  })

  it('execution target test passes the body to the probe', async () => {
    const probe = vi.fn(async () => ({ success: true, engine: 'docker', version: '27.0' }))
    const server = setup({ routes: { gaps: { externalExecution: { probe } } } })
    const target = { id: 't1', engine: 'docker', container: 'dev' }
    expect((await server.inject({ method: 'POST', url: '/compute/execution-targets/test', payload: target })).json()).toEqual({ success: true, engine: 'docker', version: '27.0' })
    expect(probe).toHaveBeenCalledWith(target)
  })
})

describe('POST /agents/:id/compute/transfer', () => {
  type Transfer = NonNullable<NonNullable<DaemonHttpApiOptions['routes']>['computeTransfer']>

  async function withAgent(computeTransfer?: Transfer) {
    const { MockLLMProvider } = await import('../src/main/runtime/headless')
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const ref = runtime.createAgent({ name: 'research', provider: new MockLLMProvider() })
    const server = createDaemonHttpApi(runtime, {
      computeService: fakeCompute(), routes: { ...(computeTransfer && { computeTransfer }) },
      settingsStore: { get: key => key === 'compute' ? { executionTargets: [
        { kind: 'local-container', engine: 'docker', containerRef: 'box', workdir: '/w', name: 'Box', id: 'target-box' },
      ] } : undefined },
    })
    cleanups.push(() => RuntimeGate._resetForTests(), () => runtime.shutdownAll(), () => server.close())
    const post = (payload: object | undefined, id = ref.id) => server.inject({ method: 'POST', url: '/agents/' + id + '/compute/transfer', ...(payload && { payload }) })
    return { ref, server, post }
  }

  it('runs the injected copy for the resolved agent and answers its result', async () => {
    const transfer = vi.fn<Transfer>(async () => ({ content: JSON.stringify({ from: 'vfs', dest_path: 'b' }), isError: false }))
    const { ref, post } = await withAgent(transfer)
    const res = await post({ from: 'vfs', to: 'docker-box', path: 'a', save_as: 'b', _authorized: true }, 'research')
    expect(res.json()).toEqual({ success: true, transfer: { from: 'vfs', dest_path: 'b' } })
    // Only the four named fields: a caller cannot set the tool's internal flags.
    expect(transfer.mock.calls).toEqual([[ref.id, { from: 'vfs', to: 'docker-box', path: 'a', save_as: 'b' }, { signal: expect.any(AbortSignal) }]])
  })

  it('answers the tool’s refusal, and the reason when the copy throws', async () => {
    const refused = await withAgent(async () => ({ content: 'host is not allowed', isError: true }))
    expect((await refused.post({ from: 'vfs', to: 'host', path: 'a' })).json()).toEqual({ success: false, error: 'host is not allowed' })
    const thrown = await withAgent(async () => { throw new Error('disk full') })
    const res = await thrown.post({ from: 'vfs', to: 'host', path: 'a' })
    expect([res.statusCode, res.json().error]).toEqual([200, 'disk full'])
  })

  it('answers 400, 404 and 503 without copying', async () => {
    const transfer = vi.fn<Transfer>(async () => ({ content: '{}', isError: false }))
    const { post } = await withAgent(transfer)
    const good = { from: 'vfs', to: 'host', path: 'a' }
    for (const bad of [undefined, {}, { ...good, path: '' }, { ...good, from: 1 }, { ...good, save_as: '' }, { ...good, save_as: 5 }]) {
      expect((await post(bad)).statusCode, JSON.stringify(bad)).toBe(400)
    }
    expect((await post(good, 'nobody')).statusCode).toBe(404)
    expect(transfer).not.toHaveBeenCalled()
    expect((await (await withAgent()).post(good)).statusCode).toBe(503)
  })

  it('is what adf compute cp calls', async () => {
    const { runCompute } = await import('../src/main/cli/compute')
    const transfer = vi.fn<Transfer>(async () => ({ content: '{"dest_path":"in/a.md"}', isError: false }))
    const { ref, server } = await withAgent(transfer)
    const result = await runCompute(['cp', 'research', 'vfs:a.md', 'Box:in/'], async (method, url, body) =>
      (await server.inject({ method, url, ...(body !== undefined && { payload: body as object }) })).json())
    expect(result).toEqual({ transfer: { dest_path: 'in/a.md' } })
    expect(transfer).toHaveBeenCalledWith(ref.id, { from: 'vfs', to: 'docker-box', path: 'a.md', save_as: 'in/a.md' }, expect.anything())
  })
})

it('answers 400 to an invalid compute policy, on PUT and PATCH, and changes nothing', async () => {
  const store = new FileSettingsStore()
  const server = setup({ computeService: fakeCompute(), settingsStore: store })
  store.set('compute', { policy: { workspace: 'private', idleMinutes: 30 } })
  const before = JSON.stringify(store.getAll())
  const seal = vi.spyOn(store as unknown as { sealProviderKeys(value: unknown): unknown }, 'sealProviderKeys')
  for (const policy of [{ warm: 99 }, 'shared', []]) {
    const put = await server.inject({ method: 'PUT', url: '/settings/compute', payload: { value: { policy } } })
    const patch = await server.inject({ method: 'PATCH', url: '/settings', payload: { theme: 'zz', providers: [], compute: { policy } } })
    for (const response of [put, patch]) {
      expect(response.statusCode).toBe(400)
      expect(response.json().code).toBe('invalid_setting')
    }
  }
  expect(JSON.stringify(store.getAll())).toBe(before)
  expect(seal).not.toHaveBeenCalled()
  expect((await server.inject({ method: 'PUT', url: '/settings/compute', payload: { value: { policy: { warm: 1 } } } })).statusCode).toBe(200)
  expect(store.get('compute')).toMatchObject({ policy: { workspace: 'private', idleMinutes: 30, warm: 1 } })
})

it.each(['PUT', 'PATCH'] as const)('a %s of the compute settings stops, in every agent, the servers whose approval is gone, before it answers', async (method) => {
  const store = new FileSettingsStore()
  store.set('compute', { hostApprovals: { files: { source: 'npm:files' } } })
  const seen: unknown[] = []
  const agent = { agent: { mcpManager: { stopRevokedServers: async () => { await Promise.resolve(); seen.push((store.get('compute') as { hostApproved: string[] }).hostApproved) } } } }
  const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
  const server = createDaemonHttpApi(runtime, { settingsStore: store })
  Object.assign(runtime, { agents: new Map([['a', agent], ['b', agent], ['c', { agent: {} }]]) })
  const write = (key: string, value: unknown) => server.inject({ method, ...(method === 'PUT' ? { url: `/settings/${key}`, payload: { value } } : { url: '/settings', payload: { [key]: value } }) })
  await write('theme', 'dark')
  expect(seen).toEqual([])
  expect((await write('compute', { hostApprovals: { files: null } })).statusCode).toBe(200)
  expect(seen).toEqual([[], []])
  Object.assign(runtime, { agents: new Map() })
  await server.close()
})

describe('Studio and terminal inventory', () => {
  it('checks a network limit without saving it', async () => {
    const server = setup()
    const check = async (payload: object) => (await server.inject({ method: 'POST', url: '/compute/network/check', payload })).json()
    expect(await check({ mode: 'allowlist', domains: ['B.org', 'a.org'] })).toEqual({ mode: 'allowlist', domains: ['a.org', 'b.org'] })
    expect(await check({ mode: 'allowlist', domains: ['*.github.io'] })).toMatchObject({ error: expect.stringContaining('sites of many owners') })
  })

  it('keeps the legacy response, serves policy on request and forwards the inspector tab', async () => {
    const getContainerDetail = vi.fn(async () => ({ processes: 'pid 1' }))
    const server = setup({ computeService: { ...fakeCompute(), getContainerDetail } })
    expect((await server.inject('/compute/containers')).json()).toEqual({ containers: [] })
    expect((await server.inject('/compute/containers?inventory=1')).json()).toMatchObject({
      containers: [], agents: [], policy: { workspace: 'shared', backend: 'podman' },
    })
    await server.inject('/compute/containers/adf-mcp?tab=processes')
    expect(getContainerDetail).toHaveBeenCalledWith('adf-mcp', 'processes')
  })

  it('says when a loaded agent has a provider key or address of its own, not for a copy of the owner’s provider', async () => {
    const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
    const dir = mkdtempSync(join(tmpdir(), 'adf-own-key-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const ref = await runtime.createAgent({ filePath: join(dir, 'a.adf'), name: 'a', provider: new MockLLMProvider() })
    const { workspace } = runtime.listLiveAgents()[0]
    const provider = { id: 'p', type: 'openai-compatible', name: 'P', baseUrl: 'https://models.example.org/v1' } as const
    workspace.setAgentConfig({ ...workspace.getAgentConfig(), providers: [provider] })
    let owner = { ...provider, apiKey: 'owner-key' }
    const server = createDaemonHttpApi(runtime, {
      computeService: fakeCompute(), settingsStore: { get: (key: string) => key === 'providers' ? [owner] : undefined },
    } as never)
    const own = async () => (await server.inject('/compute/containers?inventory=1')).json().agents[0].ownModelSetup
    expect(await own()).toBeUndefined()
    workspace.setIdentity('provider:p:apiKey', 'key')
    expect(await own()).toBe(true)
    workspace.deleteIdentity('provider:p:apiKey')
    owner = { ...owner, baseUrl: 'https://other.example.org/v1' }
    expect(await own()).toBe(true)
    await server.close()
    await runtime.unloadAgent(ref.id, { mode: 'immediate' })
  })

  it('registers a remote container, requires confirmation for host grants and preserves sibling settings', async () => {
    const { runCompute } = await import('../src/main/cli/compute')
    const { mergeSettingsValue } = await import('../src/shared/utils/settings-migrations')
    let compute: unknown = { hostApproved: ['mail'], executionTargets: [] }
    const server = setup({
      computeService: fakeCompute(),
      settingsStore: { get: () => compute, set: (k, v) => { compute = mergeSettingsValue(compute, k, v) } },
      routes: { gaps: { externalExecution: { probe: async () => ({ success: true, containerId: 'b'.repeat(64) }) } } },
    })
    const run = (...args: string[]) => runCompute(args, async (method, url, body) => {
      const response = await server.inject({ method, url, ...(body !== undefined && { payload: body as object }) })
      if (response.statusCode !== 200) throw new Error(response.body)
      return response.json()
    })
    await expect(run('settings', 'hostAccessEnabled=on')).rejects.toThrow('--yes')
    await run('settings', 'warm=2')
    await run('add', 'Build', 'docker', 'builder', '/work', 'farm')
    expect(compute).toMatchObject({
      hostApproved: ['mail'], policy: { warm: 2 },
      executionTargets: [{ kind: 'remote-container', connection: 'farm', expectedContainerId: 'b'.repeat(64) }],
    })
    await expect(run('list', 'Build')).resolves.toMatchObject([{ name: 'docker-build', managed: false }])
    await expect(run('stop', 'docker-build', '--yes')).rejects.toThrow('managed')
  })
})

it('round trips an agent assignment through the terminal and daemon config revision guard', async () => {
  const { MockLLMProvider } = await import('../src/main/runtime/headless')
  const { runCompute } = await import('../src/main/cli/compute')
  const runtime = new RuntimeService({ networks: new AgentNetworks(), enforceReviewGate: false })
  const ref = runtime.createAgent({ name: 'research', provider: new MockLLMProvider() })
  const server = createDaemonHttpApi(runtime, {
    computeService: fakeCompute(),
    settingsStore: { get: key => key === 'compute' ? { executionTargets: [
      { kind: 'remote-vm', engine: 'ssh', connection: 'lab', workdir: '/tmp', name: 'Lab', id: 'target-stable' },
    ] } : undefined },
  })
  cleanups.push(() => runtime.shutdownAll(), () => server.close())
  const request = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown) => {
    const response = await server.inject({ method, url, ...(body !== undefined && { payload: body as object }) })
    if (response.statusCode !== 200) throw new Error(response.body)
    return response.json()
  }
  await runCompute(['agent', ref.id, 'access=locked', 'targets=isolated,ssh-lab', 'default=ssh-lab'], request)
  const { config } = runtime.getAgentConfig(ref.id)
  expect(config.compute).toMatchObject({ enabled: true, allowed_targets: ['isolated', 'target-stable'], default_target: 'target-stable' })
  expect(config.locked_fields).toContain('compute')
  await expect(runCompute(['agents'], request)).resolves.toMatchObject([{ name: 'research', locked: true, state: 'absent' }])
  await expect(runCompute(['agent', ref.id, 'host=on'], request)).rejects.toThrow('--yes')
  await runCompute(['agent', ref.id, 'access=self-managed', 'desktop=off'], request)
  expect(runtime.getAgentConfig(ref.id).config.compute?.browser).toBe(false)
  // Choosing a registered directory assigns the endpoint it needs.
  await runCompute(['agent', ref.id, 'targets=shared,target-stable'], request)
  const assigned = runtime.getAgentConfig(ref.id)
  await runtime.setAgentConfig(ref.id, { ...assigned.config, compute: { enabled: false, allowed_targets: ['target-stable', 'target-stable#logs:/logs'] } }, { baseRevision: assigned.revision })
  await runCompute(['agent', ref.id, 'targets=shared,ssh-lab--logs'], request)
  expect(runtime.getAgentConfig(ref.id).config.compute?.allowed_targets).toEqual(['shared', 'target-stable', 'target-stable#logs:/logs'])

  // The private MCP workspace and a host grant can exist independently of command routing.
  const prior = runtime.getAgentConfig(ref.id)
  await runtime.setAgentConfig(ref.id, {
    ...prior.config,
    compute: { enabled: true, host_access: true, allowed_targets: ['shared', 'target-stable'], default_target: 'shared' },
  }, { baseRevision: prior.revision })
  await runCompute(['agent', ref.id, 'default=ssh-lab'], request)
  expect(runtime.getAgentConfig(ref.id).config.compute).toMatchObject({
    enabled: true, host_access: true, allowed_targets: ['shared', 'target-stable'], default_target: 'target-stable',
  })
})
