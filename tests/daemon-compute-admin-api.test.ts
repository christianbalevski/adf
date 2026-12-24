// Compute gap routes (W1-D) against a fake compute service: no PodmanService
// is constructed and no container is touched.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDaemonHttpApi, type DaemonHttpApiOptions } from '../src/main/daemon/http-api'
import { FileSettingsStore } from '../src/main/daemon/file-settings-store'
import { RuntimeService } from '../src/main/runtime/runtime-service'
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
  const server = createDaemonHttpApi(new RuntimeService({ enforceReviewGate: false }), opts)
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
  const runtime = new RuntimeService({ enforceReviewGate: false })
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
  const runtime = new RuntimeService({ enforceReviewGate: false })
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
  await runCompute(['agent', ref.id, 'targets=shared,logs'], request)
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
